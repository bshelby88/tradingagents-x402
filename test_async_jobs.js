"use strict";
// Long-running analyze jobs: the paid POST /api/analyze-ticker answers 202 {job_id,
// poll_url} by default and the report is fetched from GET /api/jobs/:id (free).
// `Prefer: wait` keeps the synchronous single-request response. A client disconnect
// cancels the analysis and answers 499 so @x402/express does not settle the payment.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");

const { createAnalyzeTickerHandler, prefersSync } = require("./delivery-guard");
const { createJobStore, publicView } = require("./job-store");

const REAL = { synthetic: false, degraded: false, decision: "BUY", ticker: "NVDA", reports: { market: "x" } };
const quiet = (fn) => async () => {
  const e = console.error, l = console.log;
  console.error = () => {}; console.log = () => {};
  try { await fn(); } finally { console.error = e; console.log = l; }
};

function mockReq({ body = { ticker: "nvda" }, headers = {}, roles = ["market"] } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    body,
    headers: lower,
    configuredRoles: roles,
    get: (n) => lower[String(n).toLowerCase()] || "",
  };
}

function mockRes() {
  const listeners = {};
  return {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.writableEnded = true; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    getHeader(k) { return this.headers[k]; },
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return this; },
    once(ev, fn) { return this.on(ev, fn); },
    emit(ev) { for (const fn of listeners[ev] || []) fn(); },
  };
}

function mk({ runAnalyze, jobs = null, ledger = null, delivery = null } = {}) {
  const recorded = [];
  const receipts = {
    lookup: () => null,
    record: (...a) => { recorded.push(a); return { payload: { ok: true }, signature: "sig" }; },
  };
  const h = createAnalyzeTickerHandler({
    runAnalyze,
    receipts,
    receiptSecret: "x",
    env: { TRADINGAGENTS_FORCE_REAL_ANALYSIS: "1" },
    jobs,
    ledger,
    delivery,
  });
  return { h, recorded };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------- job store ----------------

test("job store: create -> running -> complete -> done; fail path; TTL expiry", () => {
  let t = 1000;
  const store = createJobStore({ ttlMs: 500, max: 10, now: () => t });
  const job = store.create({ ticker: "NVDA", date: "2026-12-31" });
  assert.equal(job.status, "running");
  assert.equal(store.get(job.id).status, "running");
  assert.equal(publicView(store.get(job.id)).retry_after_seconds, 30);
  store.complete(job.id, { ok: true, decision: "BUY" });
  const done = publicView(store.get(job.id), 500);
  assert.equal(done.status, "done");
  assert.equal(done.decision, "BUY");
  assert.ok(done.expires_in_seconds >= 0);
  t += 501;
  assert.equal(store.get(job.id), null, "finished job must expire after ttl");

  const bad = store.create({ ticker: "TSLA" });
  store.fail(bad.id, "analyzer error");
  const view = publicView(store.get(bad.id), 500);
  assert.equal(view.status, "failed");
  assert.equal(view.ok, false);
  assert.equal(view.delivered, false);
  assert.match(view.error, /no output delivered/);

  assert.deepEqual(publicView(null), { ok: false, status: "unknown", error: "unknown or expired job id" });
});

test("job store: capacity eviction drops only finished jobs, never a running one", () => {
  let t = 1;
  const store = createJobStore({ ttlMs: 1e9, max: 2, now: () => t++ });
  const a = store.create({ ticker: "A" });
  store.complete(a.id, { ok: true });
  const b = store.create({ ticker: "B" });
  store.complete(b.id, { ok: true });
  const running = store.create({ ticker: "C" });
  const extra = store.create({ ticker: "D" });
  assert.ok(store.get(running.id), "running job must never be evicted");
  assert.ok(store.get(extra.id));
  assert.equal(store.get(a.id), null, "oldest finished job is evicted first");
});

// ---------------- content negotiation ----------------

test("prefersSync: async by default; Prefer: wait or body {wait:true} -> sync; respond-async wins", () => {
  assert.equal(prefersSync(mockReq(), {}), false);
  assert.equal(prefersSync(mockReq({ headers: { Prefer: "wait" } }), {}), true);
  assert.equal(prefersSync(mockReq({ headers: { Prefer: "respond-async" } }), { wait: true }), false);
  assert.equal(prefersSync(mockReq(), { wait: true }), true);
  assert.equal(prefersSync(mockReq({ headers: { Prefer: "return=minimal, wait=5" } }), {}), true);
});

// ---------------- handler: async default ----------------

test("paid analyze-ticker defaults to 202 + job_id; the job completes in the background with a receipt", quiet(async () => {
  const jobs = createJobStore();
  const ledger = [];
  const deliveries = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const { h, recorded } = mk({
    runAnalyze: async ({ signal }) => { assert.ok(signal, "abort signal must be passed to runAnalyze"); await gate; return REAL; },
    jobs,
    ledger: (f) => ledger.push(f),
    delivery: (d) => deliveries.push(d),
  });
  const res = mockRes();
  await h(mockReq({ headers: { "PAYMENT-SIGNATURE": "sig1" } }), res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.status, "accepted");
  assert.match(res.body.poll_url, /^\/api\/jobs\/[0-9a-f-]{36}$/);
  assert.ok(res.body.job_id);

  // settlement receipt lands in the 202 headers right before finish
  const receipt = Buffer.from(JSON.stringify({ successResponse: { txHash: "0xtx", payer: "0xPaYeR" } })).toString("base64");
  res.headers["PAYMENT-RESPONSE"] = receipt;
  res.emit("finish");

  // still running while the analyzer holds the gate
  assert.equal(publicView(jobs.get(res.body.job_id)).status, "running");
  release();
  await tick(5);
  const job = jobs.get(res.body.job_id);
  assert.equal(job.status, "done");
  assert.equal(job.response.decision, "BUY");
  assert.equal(job.response.receipt.signature, "sig");
  assert.equal(recorded.length, 1);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].async, true);
  assert.equal(ledger[0].job_id, res.body.job_id);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].payer, "0xpayer");
  assert.equal(deliveries[0].tx, "0xtx");
  assert.match(deliveries[0].product_digest, /^sha256:[0-9a-f]{64}$/);
}));

test("async job: analyzer returning synthetic/degraded output fails the job honestly (no receipt)", quiet(async () => {
  const jobs = createJobStore();
  const { h, recorded } = mk({
    runAnalyze: async () => ({ synthetic: true, degraded: true }),
    jobs,
  });
  const res = mockRes();
  await h(mockReq(), res);
  assert.equal(res.statusCode, 202);
  await tick(5);
  const view = publicView(jobs.get(res.body.job_id));
  assert.equal(view.status, "failed");
  assert.equal(view.delivered, false);
  assert.equal(recorded.length, 0);
}));

test("async job: analyzer error fails the job honestly (no crash, no receipt)", quiet(async () => {
  const jobs = createJobStore();
  const { h, recorded } = mk({
    runAnalyze: async () => { throw new Error("engine exploded"); },
    jobs,
  });
  const res = mockRes();
  await h(mockReq(), res);
  assert.equal(res.statusCode, 202);
  await tick(5);
  assert.equal(publicView(jobs.get(res.body.job_id)).status, "failed");
  assert.equal(recorded.length, 0);
}));

test("async job: flag unset still answers 503 and creates no job", quiet(async () => {
  const jobs = createJobStore();
  const receipts = { lookup: () => null, record: () => ({}) };
  const h = createAnalyzeTickerHandler({
    runAnalyze: async () => REAL,
    receipts,
    receiptSecret: "x",
    env: {},
    jobs,
  });
  const res = mockRes();
  await h(mockReq(), res);
  assert.equal(res.statusCode, 503);
  assert.equal(jobs.size(), 0);
}));

// ---------------- handler: synchronous opt-in ----------------

test("Prefer: wait keeps the synchronous 200 report (and bypasses the job store)", quiet(async () => {
  const jobs = createJobStore();
  const { h } = mk({ runAnalyze: async () => REAL, jobs });
  const res = mockRes();
  await h(mockReq({ headers: { Prefer: "wait" } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.decision, "BUY");
  assert.equal(res.body.receipt.signature, "sig");
  assert.equal(jobs.size(), 0);
}));

test("body {wait:true} keeps the synchronous 200 report", quiet(async () => {
  const { h } = mk({ runAnalyze: async () => REAL, jobs: createJobStore() });
  const res = mockRes();
  await h(mockReq({ body: { ticker: "NVDA", wait: true } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.decision, "BUY");
}));

// ---------------- client disconnect ----------------

test("sync call: client disconnect aborts the analyzer and answers 499 (never settles a payment)", quiet(async () => {
  let sawAbort = false;
  const { h, recorded } = mk({
    jobs: createJobStore(),
    runAnalyze: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { sawAbort = true; reject(new Error("analysis cancelled: client disconnected")); });
    }),
  });
  const res = mockRes();
  const pending = h(mockReq({ headers: { Prefer: "wait" } }), res);
  await tick(5);
  res.emit("close"); // res.writableEnded is false -> client went away
  await pending;
  assert.equal(sawAbort, true);
  assert.equal(res.statusCode, 499);
  assert.equal(res.body.delivered, false);
  assert.match(res.body.error, /payment not settled/);
  assert.equal(recorded.length, 0);
}));

test("sync call: normal res close after end is not mistaken for a disconnect", quiet(async () => {
  const { h } = mk({ jobs: createJobStore(), runAnalyze: async () => REAL });
  const res = mockRes();
  await h(mockReq({ headers: { Prefer: "wait" } }), res);
  assert.equal(res.writableEnded, true);
  res.emit("close");
  assert.equal(res.statusCode, 200);
}));

test("sync call: analyzer error with no disconnect still answers 503 (payment not settled)", quiet(async () => {
  const { h } = mk({ jobs: createJobStore(), runAnalyze: async () => { throw new Error("boom"); } });
  const res = mockRes();
  await h(mockReq({ headers: { Prefer: "wait" } }), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.delivered, false);
}));

// ---------------- live server integration ----------------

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
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(message);
}

test("live app: free job poll route, 202 in openapi, 900s authorization, async docs", async (t) => {
  const facilitator = http.createServer((req, res) => {
    if (req.url !== "/supported") return res.writeHead(404).end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
      extensions: [],
      signers: {},
    }));
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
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
  const base = `http://127.0.0.1:${port}`;
  await waitUntil(async () => (await fetch(`${base}/health`)).ok, "service did not start");

  // free poll route: unknown job -> 404 JSON (never a payment gate)
  const unknown = await fetch(`${base}/api/jobs/does-not-exist`);
  assert.equal(unknown.status, 404);
  const unknownBody = await unknown.json();
  assert.equal(unknownBody.status, "unknown");
  assert.equal(unknown.headers.get("payment-required"), null);

  // unpaid paid route still answers a genuine 402 challenge with maxTimeoutSeconds 900
  const unpaid = await fetch(`${base}/api/analyze-ticker`, {
    method: "POST",
    headers: { "content-type": "application/json", Prefer: "wait" },
    body: JSON.stringify({ ticker: "NVDA" }),
  });
  assert.equal(unpaid.status, 402);
  const challenge = JSON.parse(Buffer.from(unpaid.headers.get("payment-required"), "base64").toString("utf-8"));
  assert.equal(challenge.accepts[0].maxTimeoutSeconds, 900);
  assert.equal(challenge.accepts[0].amount, "50000");

  // openapi documents the 202 job contract
  const openapi = await (await fetch(`${base}/openapi.json`)).json();
  const op = openapi.paths["/api/analyze-ticker"].post;
  assert.ok(op.responses["202"], "202 response missing from openapi");
  assert.match(op.responses["202"].description, /api\/jobs/);
  assert.match(op.description, /Prefer: wait/);

  // docs surfaces mention the async job
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  assert.match(llms, /Long-running paid calls:.*\/api\/jobs\/\{job_id\}/);
  const pricing = await (await fetch(`${base}/pricing.md`)).text();
  assert.match(pricing, /Long-running paid calls:.*Prefer: wait/);

  // root machine index lists the free poll route
  const root = await (await fetch(`${base}/`, { headers: { Accept: "application/json" } })).json();
  assert.ok(root.endpoints.some((e) => e.path === "/api/jobs/{job_id}" && e.free === true));
});
