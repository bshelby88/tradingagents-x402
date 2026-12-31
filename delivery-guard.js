"use strict";
// Delivery guard for the paid routes. @x402/express settles on any status < 400, so a
// route that cannot produce real output must answer 5xx. Synthetic output is never sold
// silently: the paid analyze route needs TRADINGAGENTS_FORCE_REAL_ANALYSIS=1 AND a
// non-synthetic analyzer result; anything else -> 503 {ok:false, delivered:false}.
//
// Long-running analyses (a real TradingAgents run takes 2-6 minutes) exceed typical
// agent HTTP timeouts and the default 5-minute payment authorization window, so a paid
// POST /api/analyze-ticker is answered 202 {job_id, poll_url} by default and the report
// is fetched from GET /api/jobs/:id (free). `Prefer: wait` (or body {"wait": true})
// keeps the classic single-request synchronous response.
//
// Client disconnect: if the caller goes away mid-analysis the child process is killed
// and the route answers 499, so the x402 middleware cancels settlement instead of
// charging for an undelivered report.

const crypto = require("crypto");
const { decodeSettlementReceipt } = require("./settlement-telemetry.cjs");

function forceRealEnabled(env = process.env) {
  return env.TRADINGAGENTS_FORCE_REAL_ANALYSIS === "1";
}

function unavailable(res, reason) {
  return res.status(503).json({
    ok: false,
    delivered: false,
    error: "real analysis unavailable; no output delivered, payment not settled",
    reason,
    retryable: false,
  });
}

function headerValue(req, name) {
  if (!req) return "";
  const h = req.headers;
  if (h) {
    const v = h[name.toLowerCase()];
    if (Array.isArray(v)) return v.join(",");
    if (v !== undefined && v !== null) return String(v);
  }
  if (typeof req.get === "function") {
    try {
      return String(req.get(name) || "");
    } catch (_) { /* mock req without get */ }
  }
  return "";
}

// RFC 7240 content negotiation: the default is the async job; `Prefer: wait` (or
// `{"wait": true}` in the body) asks for the synchronous single-request response.
function prefersSync(req, body) {
  const prefer = headerValue(req, "prefer");
  if (/\brespond-async\b/i.test(prefer)) return false;
  if (/\bwait\b/i.test(prefer)) return true;
  return Boolean(body && body.wait === true);
}

// AbortController that fires when the client disconnects before the response ended.
function clientAbortController(res) {
  const ac = new AbortController();
  if (res && typeof res.on === "function") {
    res.on("close", () => {
      if (!res.writableEnded && !ac.signal.aborted) ac.abort();
    });
  }
  return ac;
}

// 499: client closed request. Status >= 400 makes @x402/express cancel settlement.
function clientGone(res) {
  try {
    if (res && typeof res.on === "function") res.on("error", () => {});
    return res.status(499).json({
      ok: false,
      delivered: false,
      error: "client disconnected before the analysis finished; no output delivered, payment not settled",
    });
  } catch (_) {
    return undefined;
  }
}

function receiptPayload(req, result, sig, receipts, receiptSecret) {
  const cached = sig ? receipts.lookup(sig) : null;
  if (cached) {
    return {
      ok: true,
      replay: true,
      receipt: {
        payload: cached.payload,
        signature: receipts.record(sig, cached.response, receiptSecret).signature,
      },
      ...cached.response,
    };
  }
  const receipt = receipts.record(sig, result, receiptSecret);
  return { ok: true, receipt, ...result };
}

function createAnalyzeTickerHandler({
  runAnalyze,
  receipts,
  receiptSecret,
  env = process.env,
  jobs = null,
  ledger = null,
  delivery = null,
}) {
  return async function analyzeTicker(req, res) {
    if (!forceRealEnabled(env)) {
      return unavailable(res, "TRADINGAGENTS_FORCE_REAL_ANALYSIS is not enabled; this service only has a synthetic analyzer");
    }
    const body = req.body || {};
    const ticker = String(body.ticker).toUpperCase();
    const date = body.date;
    const analysts = req.configuredRoles;
    const sig = (typeof req.get === "function" ? req.get("PAYMENT-SIGNATURE") || req.get("X-Payment") : "") || "";
    const ac = clientAbortController(res);

    // ---- async job path (default) ----
    if (jobs && !prefersSync(req, body)) {
      const job = jobs.create({ ticker, date: date || null });
      const startedAt = Date.now();
      // The settlement receipt (tx/payer) lands in the response headers right before
      // the 202 is written; read it once the response finishes.
      const settlement = new Promise((resolve) => {
        if (!res || typeof res.once !== "function") return resolve({ payer: "", tx: "" });
        res.once("finish", () => setImmediate(() => resolve(decodeSettlementReceipt(res))));
        res.once("close", () => {
          if (!res.writableEnded) resolve({ payer: "", tx: "" });
        });
      });
      (async () => {
        try {
          const result = await runAnalyze({ ticker, date, analysts, signal: ac.signal });
          if (!result || result.synthetic === true || result.degraded === true || result.error) {
            jobs.fail(job.id, "analyzer returned synthetic or degraded output");
            return;
          }
          const payload = receiptPayload(req, result, sig, receipts, receiptSecret);
          jobs.complete(job.id, payload);
          const elapsed = Date.now() - startedAt;
          if (typeof ledger === "function") {
            try {
              ledger({ endpoint: req.path, ok: Boolean(payload && payload.ok), latency_ms: elapsed, async: true, job_id: job.id });
            } catch (_) { /* logging must never break a job */ }
          }
          if (typeof delivery === "function") {
            settlement.then(({ payer, tx }) => {
              let digest = "";
              try {
                digest = "sha256:" + crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
              } catch (_) { /* digest is best effort */ }
              try {
                delivery({ route: req.path, latency_ms: elapsed, tx, payer, product_digest: digest });
              } catch (_) { /* telemetry must never break a job */ }
            });
          }
        } catch (e) {
          console.error("analyze failure:", e && e.message);
          jobs.fail(job.id, "analyzer error");
        }
      })();
      return res.status(202).json({
        ok: true,
        status: "accepted",
        job_id: job.id,
        poll_url: `/api/jobs/${job.id}`,
        retry_after_seconds: 30,
        ticker,
        note: "Long-running analysis accepted (real runs typically take 2-6 minutes). Poll GET poll_url for the report; polling is free. Send Prefer: wait to get a synchronous response instead.",
      });
    }

    // ---- synchronous path (Prefer: wait) ----
    let result;
    try {
      result = await runAnalyze({ ticker, date, analysts, signal: ac.signal });
    } catch (e) {
      if (ac.signal.aborted) return clientGone(res);
      console.error("analyze failure:", e && e.message);
      return unavailable(res, "analyzer error");
    }
    if (ac.signal.aborted) return clientGone(res);
    if (!result || result.synthetic === true || result.degraded === true || result.error) {
      return unavailable(res, "analyzer returned synthetic or degraded output");
    }
    return res.json(receiptPayload(req, result, sig, receipts, receiptSecret));
  };
}

function createArbitrageHandler({ synthesizeMarketReport, receipts, receiptSecret }) {
  return async function analyzeArbitrage(req, res) {
    const { ticker } = req.body || {};
    const sig = req.get("PAYMENT-SIGNATURE") || req.get("X-Payment") || "";
    const cached = sig && receipts.lookup(sig);
    if (cached) return res.json({ ok: true, replay: true, receipt: cached.receipt, ...cached.response });
    try {
      const result = await synthesizeMarketReport(ticker);
      if (!result || !result.ok || !result.report) {
        return res.status(502).json({ ok: false, delivered: false, error: "upstream market data unavailable; no output delivered, payment not settled" });
      }
      const receipt = sig ? receipts.record(sig, result.report, receiptSecret) : undefined;
      return res.json({ ok: true, receipt, ...result.report });
    } catch (e) {
      console.error("arbitrage failure:", e && e.message);
      return res.status(502).json({ ok: false, delivered: false, error: "upstream error; no output delivered, payment not settled" });
    }
  };
}

module.exports = {
  forceRealEnabled,
  createAnalyzeTickerHandler,
  createArbitrageHandler,
  prefersSync,
  headerValue,
};
