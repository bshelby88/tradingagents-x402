# tradingagents-x402

Paid x402 endpoint associated with [TauricResearch/TradingAgents](https://github.com/TauricResearch/TradingAgents). **The current `POST /api/analyze-ticker` implementation returns a canned synthetic, degraded demonstration payload. It does not execute TradingAgents, retrieve live market data, or provide agent transcripts.**

- **Price:** `$0.05` USDC per request by default, overridable by `X402_PRICE` as a positive integer in atomic micro-USDC units (`50000` = `$0.05`; 1 USDC = 1,000,000 units). `fly.toml` does not set `X402_PRICE`, and the live production challenge serves the `$0.05` (`50000`) default (verified 2026-09-17 via `POST /api/analyze-ticker` HTTP 402) — always verify the live HTTP 402 challenge before signing. Payment settles before downstream completion. Invalid, fractional, or non-finite values stop startup.
- **Network:** production uses Base mainnet (`eip155:8453`) with the Coinbase CDP facilitator
- **Configured synthetic report roles:** `market`, `social`, `news`, `fundamentals`. The optional `analysts` array controls which synthetic role report fields are returned; the current path does not run those roles.
- **Live at:** https://tradingagents-x402.fly.dev

**Evaluate before paying:** inspect the [landing page](https://tradingagents-x402.fly.dev/), [OpenAPI document](https://tradingagents-x402.fly.dev/openapi.json), [machine-readable pricing](https://tradingagents-x402.fly.dev/pricing.md), and [live x402 manifest](https://tradingagents-x402.fly.dev/.well-known/x402.json). Output is a synthetic demonstration, not research or financial advice.

## Vendor

The TradingAgents source is vendored into `engine/` at build time (not committed):

```bash
cp -r ../TradingAgents engine
rm -rf engine/.git engine/.venv
```

`Dockerfile` runs `pip install -e /app/TradingAgents` against this copy.

## Build + deploy

Production deployments run through the repository's reviewed GitHub Actions
workflow. Re-vendor and test on a feature branch, open a pull request, and let
the scoped Fly deployment workflow deploy the merged `main` branch. Do not
manually deploy from a workstation.

## Secrets

```bash
fly secrets set \
  ANTHROPIC_API_KEY=... \
  CDP_API_KEY_ID=fdab6c4e-1b5c-4299-8a7c-65d31fb91a57 \
  CDP_API_KEY_SECRET=<base64-ed25519> \
  X402_PAY_TO=0x9b8a27e03ceba490953cda8ab1291c0e13baf72f \
  -a tradingagents-x402
```

CDP **v2** key required (bare UUID + Ed25519 base64). v1 SEC1 PEM keys fail with `Invalid key format`.

## Request shape

```bash
# 402 challenge
curl -X POST https://tradingagents-x402.fly.dev/api/analyze-ticker \
  -H 'content-type: application/json' \
  -d '{"ticker":"NVDA"}'

# Real call (signed x402 payment header required; maximum charge $0.05 USDC)
# Body: { ticker: string, date?: "YYYY-MM-DD", analysts?: ["market","social","news","fundamentals"] }
# Current result is synthetic and degraded; no live analysis is performed.
```

## Long-running analysis: async jobs (default)

A real TradingAgents run takes 2-6 minutes, which exceeds typical agent HTTP timeouts, so a paid `POST /api/analyze-ticker` is answered **202** and the report is fetched separately:

```
POST /api/analyze-ticker   (with PAYMENT-SIGNATURE / X-PAYMENT)
  202 {"ok":true,"status":"accepted","job_id":"<uuid>","poll_url":"/api/jobs/<uuid>","retry_after_seconds":30,...}

GET /api/jobs/<uuid>       (free, no payment)
  200 {"status":"running","job_id":...,"poll_url":...,"retry_after_seconds":30}
  200 {"ok":true,"status":"done","receipt":{...},"ticker":...,"decision":...,"reports":{...},...}
  200 {"ok":false,"status":"failed","delivered":false,"error":"...","job_id":...}
  404 {"ok":false,"status":"unknown","error":"unknown or expired job id"}
```

- The payment settles when the job is accepted (202). The report is delivered through `GET /api/jobs/<job_id>`; jobs are kept in memory for 2 hours and are lost on a restart.
- `Prefer: wait` on the POST (or `{"wait": true}` in the body) keeps the synchronous single-request response (200 report or honest 503), for clients that can hold a connection for up to 6 minutes.
- If the client disconnects before the response ends, the analysis is cancelled and the route answers 499 so the payment is NOT settled.
- `maxTimeoutSeconds` in the 402 challenge is 900 (15 min) instead of the 300s default, so a synchronous call cannot outlive its own authorization.
- Delivery telemetry: the 202 accept is reported as `settled`, and the `delivery` event (with the sha256 of the report payload) is emitted when the job completes — never for the 202 body.

## Revenue ledger

Every successful 200 emits `[LEDGER] {...}` to stdout. Captured by `fly logs`. Tail across all 7 x402 apps with `~/bin/x402-revenue-tail.sh`.

## License

ISC for this wrapper. TradingAgents itself ships under its own license — see `engine/LICENSE` after vendoring.

---

Part of the [Royal Agentic x402 portfolio](https://bshelby88.github.io/x402-portfolio/) — seven paid x402 APIs on Base mainnet.

## Delivery guard (2026-10-12)

`POST /api/analyze-ticker` answers **503** (payment not settled) unless `TRADINGAGENTS_FORCE_REAL_ANALYSIS=1` is set **and** the analyzer returns non-synthetic output. The bundled `analyze.py` is synthetic, so the paid route does not sell it. `POST /api/analyze-arbitrage` answers 502 when upstream data is unavailable. Do not promote this service until a real analyzer is wired in.
