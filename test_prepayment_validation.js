"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");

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

async function post(baseUrl, route, body, extraHeaders = {}) {
  return fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

function assertNoPaymentHeaders(response, label) {
  for (const header of ["payment-required", "x-payment", "payment-signature"]) {
    assert.equal(response.headers.get(header), null, `${label} unexpectedly included ${header}`);
  }
}

// EXEC-41 (402-first, 2026-11-22 wave): the x402 gate runs BEFORE body
// validation. An unpaid probe with an invalid body meets the 402 challenge;
// the published schema is enforced on the paid retry (payment header present),
// before settlement, so no buyer is ever charged for a body the schema rejects.
test("invalid paid-route bodies meet the 402 challenge unpaid and are rejected (400) on the paid retry", async (t) => {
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
      X402_PAY_TO: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
      X402_FACILITATOR_URL: `http://127.0.0.1:${facilitator.address().port}`,
      CDP_API_KEY_ID: "",
      CDP_API_KEY_SECRET: "",
      CDP_API_KEY_SECRET_B64: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  const baseUrl = `http://127.0.0.1:${port}`;

  await waitUntil(async () => (await fetch(`${baseUrl}/health`)).ok, "service did not start");
  await waitUntil(async () => (await post(baseUrl, "/api/analyze-ticker", { ticker: "NVDA" })).status === 402,
    "valid ticker request did not reach payment middleware");

  const invalidByRoute = {
    "/api/analyze-ticker": [
      undefined,
      null,
      [],
      "NVDA",
      {},
      { ticker: 42 },
      { ticker: "" },
      { ticker: "TOO-LONG-SYMBOL" },
      { ticker: "BAD/TICKER" },
      { ticker: "NVDA", date: 20260826 },
      { ticker: "NVDA", date: null },
      { ticker: "NVDA", date: "08/26/2026" },
      { ticker: "NVDA", analysts: [] },
      { ticker: "NVDA", analysts: "market" },
      { ticker: "NVDA", analysts: [42] },
      { ticker: "NVDA", analysts: ["market", "market"] },
      { ticker: "NVDA", analysts: ["unknown"] },
      { ticker: "NVDA", extra: true },
    ],
    "/api/analyze-arbitrage": [
      undefined,
      null,
      [],
      "NVDA",
      {},
      { ticker: 42 },
      { ticker: "" },
      { ticker: "TOO-LONG-SYMBOL" },
      { ticker: "BAD/TICKER" },
      { ticker: "NVDA", extra: true },
    ],
  };

  for (const [route, bodies] of Object.entries(invalidByRoute)) {
    await t.test(route, async () => {
      for (const body of bodies) {
        const label = `${route} ${JSON.stringify(body)}`;
        const raw = JSON.stringify(body);
        // undefined = no body at all (parsed as {}), {} / [] = strict JSON:
        // these reach the payment gate. JSON primitives (null, "NVDA") are
        // rejected by the JSON body parser before the gate.
        const passesJsonParser = raw === undefined || raw.startsWith("{") || raw.startsWith("[");

        if (!passesJsonParser) {
          // Rejected by the JSON body parser before the payment gate:
          // 400 "request body must contain valid JSON", same with or without
          // a payment header, never a 402 challenge.
          for (const extraHeaders of [{}, { "x-payment": "invalid-payment-proof" }]) {
            const malformed = await post(baseUrl, route, body, extraHeaders);
            assert.equal(malformed.status, 400, `${label} (non-object JSON)`);
            assert.match(malformed.headers.get("content-type") || "", /^application\/json\b/, label);
            assertNoPaymentHeaders(malformed, label);
            const payload = await malformed.json();
            assert.equal(payload.ok, false, label);
            assert.equal(payload.error, "request body must contain valid JSON", label);
          }
          continue;
        }

        // Unpaid probe: 402 challenge, never a 400.
        const unpaid = await post(baseUrl, route, body);
        assert.equal(unpaid.status, 402, `${label} (unpaid must meet the 402 challenge)`);
        assert.ok(
          unpaid.headers.get("payment-required"),
          `${label} (unpaid 402 must carry payment-required)`,
        );

        // Paid retry: schema rejects the body with 400 before settlement.
        const paid = await post(baseUrl, route, body, { "x-payment": "invalid-payment-proof" });
        assert.equal(paid.status, 400, `${label} (paid retry must be schema-rejected)`);
        assert.match(paid.headers.get("content-type") || "", /^application\/json\b/, label);
        assertNoPaymentHeaders(paid, label);
        const payload = await paid.json();
        assert.equal(payload.ok, false, label);
        assert.equal(payload.error, "request body does not match the published schema", label);
        assert.ok(Array.isArray(payload.details) && payload.details.length > 0, label);
      }

      const valid = await post(baseUrl, route, { ticker: "NVDA" });
      assert.equal(valid.status, 402, `${route} valid request must still require payment`);
      assert.ok(valid.headers.get("payment-required"), `${route} valid request must include payment challenge`);
    });
  }
});
