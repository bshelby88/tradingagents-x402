"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");

test("Docker runtime includes every service startup module", () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, "Dockerfile"), "utf8");
  const serviceCopy = dockerfile
    .split(/\r?\n/)
    .find((line) => line.startsWith("COPY index.js "));

  assert.ok(serviceCopy, "Dockerfile must have a service-code COPY instruction");
  for (const runtimeFile of [
    "index.js",
    "toon_middleware.js",
    "public-discovery.js",
    "runtime-config.js",
    "analysis-contract.js",
    "delivery-guard.js",
    "settlement-telemetry.cjs",
    "analyze.py",
    "blockrun-arbitrage.js",
  ]) {
    assert.match(serviceCopy, new RegExp(`(?:^|\\s)${runtimeFile.replace(".", "\\.")}(?:\\s|$)`));
  }
});

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

test("paid route returns 503 until facilitator is ready and 402 afterward", async (t) => {
  let releaseSupported;
  let supportedRequested = false;
  const supportedGate = new Promise((resolve) => (releaseSupported = resolve));
  const facilitator = http.createServer(async (req, res) => {
    if (req.url !== "/supported") return res.writeHead(404).end();
    supportedRequested = true;
    await supportedGate;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
      extensions: [],
      signers: {},
    }));
  });
  await new Promise((resolve) => facilitator.listen(0, "127.0.0.1", resolve));
  t.after(() => facilitator.close());

  const port = await availablePort();
  const facilitatorPort = facilitator.address().port;
  const child = spawn(process.execPath, [path.join(__dirname, "index.js")], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      X402_PAY_TO: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
      X402_FACILITATOR_URL: `http://127.0.0.1:${facilitatorPort}`,
      CDP_API_KEY_ID: "",
      CDP_API_KEY_SECRET: "",
      CDP_API_KEY_SECRET_B64: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  await waitUntil(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok, "service did not start");

  // Fly healthcheck target: GET /health must be 200 with an honest body even in
  // synthetic mode and even while the facilitator is still initializing — the
  // 503-unless-real rule applies only to PAID routes, never to the probe path.
  // (Deploy incident 2026-11-15: machine never passed [http_service.checks] and
  // the release was rolled back.)
  const probe = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(probe.status, 200);
  const probeBody = await probe.json();
  assert.equal(probeBody.ok, true);
  assert.equal(probeBody.outputMode, "synthetic-degraded");
  assert.equal(probeBody.delivered, undefined, "probe must not claim a delivery");

  const cold = await fetch(`http://127.0.0.1:${port}/api/analyze-ticker`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticker: "NVDA" }),
  });
  assert.equal(cold.status, 503);
  assert.equal(cold.headers.get("payment-required"), null);
  assert.equal(cold.headers.get("x-payment"), null);
  assert.match(cold.headers.get("retry-after") || "", /^\d+$/);
  assert.deepEqual(await cold.json(), {
    ok: false,
    error: "payment facilitator is still initializing; retry shortly",
  });

  await waitUntil(() => supportedRequested, "service never initialized the configured facilitator");
  releaseSupported();
  await waitUntil(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/analyze-ticker`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticker: "NVDA" }),
    });
    return response.status === 402;
  }, "paid route did not begin issuing payment challenges after facilitator readiness");

  // EXEC-41 (402-first): an unpaid request with an invalid analysts list meets
  // the 402 challenge, never a 400. On a paid retry (payment header present)
  // the analysts contract rejects it with 400 before settlement.
  for (const analysts of [
    ["market", "invalid"],
    "market,",
    ",market",
    "market,,social",
    "market, ,social",
  ]) {
    const unpaidRoles = await fetch(`http://127.0.0.1:${port}/api/analyze-ticker`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticker: "NVDA", analysts }),
    });
    assert.equal(unpaidRoles.status, 402, `${JSON.stringify(analysts)} unpaid must get 402`);
    assert.ok(
      unpaidRoles.headers.get("payment-required"),
      `${JSON.stringify(analysts)} unpaid 402 must carry payment-required`,
    );

    const paidRoles = await fetch(`http://127.0.0.1:${port}/api/analyze-ticker`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-payment": "invalid-payment-proof" },
      body: JSON.stringify({ ticker: "NVDA", analysts }),
    });
    assert.equal(paidRoles.status, 400, JSON.stringify(analysts));
    assert.equal(paidRoles.headers.get("payment-required"), null);
    assert.equal(paidRoles.headers.get("x-payment"), null);
    const invalidPayload = await paidRoles.json();
    assert.equal(invalidPayload.ok, false);
    assert.equal(invalidPayload.error, "request body does not match the published schema");
    assert.ok(Array.isArray(invalidPayload.details));
    assert.ok(invalidPayload.details.length > 0);
  }
});
