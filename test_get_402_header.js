"use strict";

// Regression for Q-20261212114329-2: GET (and HEAD) on the paid routes must
// return a 402 carrying the base64 PAYMENT-REQUIRED x402 v2 challenge, exactly
// like POST. The real @x402 middleware is exercised; only the facilitator
// transport (/supported) is stubbed locally. No payment, no network spend.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const CANON = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const RETIRED = "0x" + "7861db4efc14a1ed5dd8c96c528a3796560f1393";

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

function decodeChallenge(header) {
  return JSON.parse(Buffer.from(header, "base64").toString("utf-8"));
}

async function waitUntil(check, message) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
}

async function boot(t) {
  const facilitator = http.createServer((req, res) => {
    if (req.url !== "/supported") return res.writeHead(404).end();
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
  const child = spawn(process.execPath, [path.join(__dirname, "index.js")], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      X402_PAY_TO: CANON,
      X402_FACILITATOR_URL: `http://127.0.0.1:${facilitator.address().port}`,
      CDP_API_KEY_ID: "",
      CDP_API_KEY_SECRET: "",
      CDP_API_KEY_SECRET_B64: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  await waitUntil(
    async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok,
    "service did not start",
  );
  await waitUntil(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/api/analyze-ticker`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ticker: "NVDA" }),
    });
    return r.status === 402;
  }, "paid routes did not begin issuing payment challenges");
  return `http://127.0.0.1:${port}`;
}

for (const route of ["/api/analyze-ticker", "/api/analyze-arbitrage"]) {
  for (const method of ["GET", "HEAD"]) {
    test(`unpaid ${method} ${route} returns 402 with a decodable PAYMENT-REQUIRED x402 v2 challenge`, async (t) => {
      const base = await boot(t);
      const response = await fetch(base + route, { method });
      assert.equal(response.status, 402, `${method} ${route} status`);
      const header = response.headers.get("payment-required");
      assert.ok(header, `${method} ${route} PAYMENT-REQUIRED header present`);
      const challenge = decodeChallenge(header);
      assert.equal(challenge.x402Version, 2);
      assert.ok(Array.isArray(challenge.accepts) && challenge.accepts.length === 1);
      assert.equal(challenge.accepts[0].payTo.toLowerCase(), CANON);
      assert.equal(challenge.accepts[0].scheme, "exact");
      assert.equal(challenge.accepts[0].amount, "50000");
      assert.equal(challenge.resource.serviceName, "tradingagents");
    });
  }
}

test("POST / is answered with a machine-readable index (not 404)", async (t) => {
  const base = await boot(t);
  const response = await fetch(base + "/", { method: "POST" });
  assert.notEqual(response.status, 404);
  assert.match(response.headers.get("content-type") || "", /application\/json/);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "tradingagents");
  assert.ok(Array.isArray(body.endpoints) && body.endpoints.length > 0);
});

test("retired treasury is absent from source and rejected at boot", async () => {
  const src = fs.readFileSync(path.join(__dirname, "index.js"), "utf8");
  assert.ok(!src.toLowerCase().includes(RETIRED));
  assert.match(src, /0x9b8a27e03ceba490953cda8ab1291c0e13baf72f/);

  const port = await availablePort();
  const child = spawn(process.execPath, [path.join(__dirname, "index.js")], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      X402_PAY_TO: RETIRED,
      CDP_API_KEY_ID: "",
      CDP_API_KEY_SECRET: "",
      CDP_API_KEY_SECRET_B64: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = await new Promise((resolve) => {
    let err = "";
    child.stderr.on("data", (c) => (err += c));
    child.on("exit", (code) => resolve({ code, err }));
    setTimeout(() => {
      child.kill();
      resolve({ code: null, err });
    }, 10_000);
  });
  assert.notEqual(result.code, 0, "retired treasury must abort boot");
  assert.match(result.err, /canonical X402_PAY_TO required/);
  child.kill();
});
