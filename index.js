const crypto = require("crypto");
const express = require("express");
const Ajv = require("ajv");
const { toonMiddleware } = require("./toon_middleware");
const { spawn } = require("node:child_process");
const { paymentMiddleware } = require("@x402/express");
const { withReadMethodGates } = require("./method-gates.cjs");
const { createAnalyzeTickerHandler, createArbitrageHandler, forceRealEnabled } = require("./delivery-guard");
const { createJobStore, publicView: jobPublicView } = require("./job-store");
const { postDeliveryEvent } = require("./settlement-telemetry.cjs");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { declareDiscoveryExtension } = require("@x402/extensions/bazaar");
const { configuredPrice } = require("./runtime-config");
const {
  ALLOWED_ROLES: CONFIGURED_ROLES,
  fallbackAnalysis,
  normalizeAnalysts,
} = require("./analysis-contract");

const PAY_TO = process.env.X402_PAY_TO || "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
// Canonical treasury assert (lingua-hardening pattern, POWER-PACK-BUY-1 /
// ROYALRUBY-BUY-1 2026-09-15): a mis-set X402_PAY_TO silently misroutes every sale —
// the presence-check alone let the 2026-09-15 fleet live-402 audit find seven walls
// shipping the payer/test wallet 0xfbc0eb78 undetected. Tests boot with the canonical
// treasury so this stays a single unconditional rule.
// Canonical treasury only (Coinbase Wallet). The legacy treasury entry was
// retired; any other X402_PAY_TO aborts boot.
const CANONICAL_PAY_TO = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
if (!/^0x[a-fA-F0-9]{40}$/.test(PAY_TO || "") ||
    PAY_TO.toLowerCase() !== CANONICAL_PAY_TO) {
  console.error("FATAL: canonical X402_PAY_TO required");
  process.exit(1);
}

// x402 v2 challenges must name a facilitator: spec-following buyers look in
// accepts[0].extra.facilitator (first), accepts[0].facilitator, then the doc root.
// Without it a buyer cannot settle to RAE (2026-09-12 AgentPay report; fleet live 402
// decode 2026-09-15T20:10Z on this service: extra carried only {name,version}, no
// facilitator, no serviceName). x402.org/facilitator is NOT usable: its /supported
// lists no eip155:8453 exact kind (probed 2026-09-15). AgentPay names Base-mainnet
// exact (v1+v2); its /verify is free and open to any seller (operator-confirmed
// 2026-09-12). Buyer-facing metadata only; server-side verify/settle still uses the
// CDP facilitatorClient. Mirrors shipped fleet pattern: lingua a3d49da /
// nft-alpha aa9c86c / dispute-forge a782277 / power-pack 36ee216 / royal-ruby b23de44.
const FACILITATOR_URL = "https://raen-facilitator.fly.dev/facilitator";
const SERVICE_NAME = "tradingagents";

const TRADINGAGENTS_DIR = process.env.TRADINGAGENTS_DIR || "/app/TradingAgents";
const PYTHON = process.env.PYTHON_BIN || "python3";
const ANALYZE_SCRIPT = process.env.ANALYZE_SCRIPT || "/app/analyze.py";
const ANALYSIS_TIMEOUT_MS = Number(process.env.ANALYSIS_TIMEOUT_MS || 90000);
const PRICE = configuredPrice(process.env.X402_PRICE);

// CDP secret base64 hop
if (process.env.CDP_API_KEY_SECRET_B64) {
  process.env.CDP_API_KEY_SECRET = Buffer.from(process.env.CDP_API_KEY_SECRET_B64, "base64").toString("utf-8");
}

const HAS_CDP = Boolean(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET);
const NETWORK = HAS_CDP ? "eip155:8453" : "eip155:84532";
const SYNTHETIC_DESCRIPTION =
  "Without real mode enabled this route serves a synthetic degraded demo payload; when real mode is enabled it returns a live multi-agent TradingAgents report. Never financial advice.";

// Server-side verify/settle MUST use the same canonical facilitator
// advertised to buyers. Fleet live-402 audit 2026-09-25: walls
// advertised x402-agent-pay.com to buyers but verified server-side
// via Coinbase CDP facilitator (api.cdp.coinbase.com) — mismatch
// caused valid payments to 402. Unify on canonical facilitator.
const FACILITATOR_BASE = process.env.X402_FACILITATOR_URL || FACILITATOR_URL;
facilitatorClient = new HTTPFacilitatorClient({ url: FACILITATOR_BASE });
console.log(`→ using canonical facilitator {FACILITATOR_BASE} (Base mainnet)`);const x402Server = new x402ResourceServer(facilitatorClient);
x402Server.register(NETWORK, new ExactEvmScheme());

// Boot-resilient facilitator init (fix 2026-06-13): eager sync-on-start is disabled in
// paymentMiddleware (5th arg false); pre-warm supported-kinds here with retry/backoff so a
// transient facilitator blip can never crash boot. Previously the eager initialize() promise
// rejected unhandled -> Node exit 1 -> Fly restart loop -> machine death after 10 tries.
let facilitatorReady = false;
(async () => {
  for (let i = 1; i <= 12; i++) {
    try {
      await x402Server.initialize();
      facilitatorReady = true;
      console.log(`→ x402 facilitator ready (attempt ${i})`);
      return;
    } catch (e) {
      console.warn(`x402 facilitator init attempt ${i}/12 failed: ${e?.message || e}`);
      await new Promise((r) => setTimeout(r, Math.min(2000 * i, 15000)));
    }
  }
  console.warn("x402 facilitator not ready after retries; will init lazily on first paid request");
})();

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));
app.use((error, _req, res, next) => {
  if (error instanceof SyntaxError && error.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "request body must contain valid JSON" });
  }
  return next(error);
});
app.use(toonMiddleware);

// ------------------ x402 compliance hardenings (PR #381) ------------------
app.use((req, res, next) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Payment, PAYMENT-SIGNATURE, Authorization, X-Credit-Token");
  res.setHeader("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, X-Payment, PAYMENT-SIGNATURE, Cache-Control");
  if (req.method === "OPTIONS") return res.sendStatus(204);

  const originalWriteHead = res.writeHead;
  res.writeHead = function(statusCode, ...args) {
    const actualStatus = statusCode || res.statusCode;
    if (actualStatus === 402) {
      res.setHeader("Cache-Control", "private, no-store");
    }
    return originalWriteHead.call(this, statusCode, ...args);
  };
  next();
});

function registerDiscoveryEndpoints(serverApp, routes, serviceInfo) {
  const x402Manifest = {
    version: "2.0.0",
    openapi: "/openapi.json",
    documentation: "/openapi.json",
    service: {
      name: serviceInfo.name,
      description: serviceInfo.description,
      contact: serviceInfo.contact || "jadedfocus@gmail.com",
      operator: serviceInfo.operator || "Royal Agentic Enterprises"
    },
    endpoints: {}
  };

  const openapi = {
    openapi: "3.1.0",
    info: {
      title: serviceInfo.title || serviceInfo.name,
      description: serviceInfo.description,
      version: "1.0.0",
      contact: {
        email: serviceInfo.contact || "jadedfocus@gmail.com"
      },
      "x-guidance": "Pay per call in USDC on Base via x402. Call any paid endpoint without payment to receive a 402 challenge, sign a USDC EIP-3009 transferWithAuthorization for the quoted amount, then resend with the X-PAYMENT header. Prices are listed per operation in x-payment-info; the live 402 challenge is authoritative."
    },
    paths: {}
  };

  for (const [routeKey, routeVal] of Object.entries(routes)) {
    const parts = routeKey.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const method = parts[0].toLowerCase();
    const path = parts[1];

    x402Manifest.endpoints[path] = {
      method: method.toUpperCase(),
      accepts: routeVal.accepts,
      description: routeVal.description,
      mimeType: routeVal.mimeType,
      // manifestOnlyExtensions stay server-side (/.well-known/x402.json + /openapi.json)
      // and are deliberately NOT inlined into the 402 challenge header, which must fit
      // under the 4 KB default proxy buffer (W1-3 header trim 2026-09-15; x-analysis-
      // contract alone was 1,347 B in-band).
      ...((routeVal.extensions || routeVal.manifestOnlyExtensions)
        ? { extensions: { ...(routeVal.extensions || {}), ...(routeVal.manifestOnlyExtensions || {}) } }
        : {})
    };

    const inputSchema = routeVal.inputSchema || {
      type: "object",
      properties: { ticker: { type: "string" } },
      required: ["ticker"]
    };
    const outputSchema = routeVal.outputSchema;

    const opObj = {
      summary: routeVal.description ? routeVal.description.split(".")[0] : `Endpoint ${path}`,
      description: routeVal.description,
      "x-payment-info": {
        price: { mode: "fixed", currency: "USD", amount: routeVal.accepts && routeVal.accepts.price ? String(routeVal.accepts.price).replace("$","") + "0000" : "0.050000" },
        protocols: [{ x402: {} }],
      },
      responses: {
        "200": {
          description: "Successful response",
          content: outputSchema ? { "application/json": { schema: outputSchema } } : {
            "application/json": {
              schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }
            }
          }
        },
        "402": {
          description: "Payment Required"
        }
      }
    };

    if (method === "post" && path === "/api/analyze-ticker") {
      opObj.description += " PAID CALLS ARE ASYNC BY DEFAULT: the paid POST answers 202 {ok, status:'accepted', job_id, poll_url, retry_after_seconds} and the report is fetched with the free GET /api/jobs/{job_id} (poll every 30s; real runs take 2-6 minutes). Send `Prefer: wait` (or body {\"wait\": true}) for a synchronous single-request response.";
      opObj.responses["202"] = {
        description: "Accepted (async job): poll GET /api/jobs/{job_id} (free) for the report; jobs are retained 2 hours",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                status: { type: "string", const: "accepted" },
                job_id: { type: "string" },
                poll_url: { type: "string" },
                retry_after_seconds: { type: "number" },
                ticker: { type: "string" },
                note: { type: "string" }
              },
              required: ["ok", "status", "job_id", "poll_url"]
            }
          }
        }
      };
    }

    if (method === "post" || method === "put" || method === "patch") {
      opObj.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: inputSchema
          }
        }
      };
    }

    if (!openapi.paths[path]) {
      openapi.paths[path] = {};
    }
    openapi.paths[path][method] = opObj;
  }

  serverApp.get("/.well-known/x402.json", (req, res) => res.json(x402Manifest));
  serverApp.get("/.well-known/x402", (req, res) => res.json(x402Manifest));
  // ERC-8257 agent-tool manifests (OpenSea tool registry); free routes, before paymentMiddleware.
  require("./ai-tool-manifests.cjs").mountAiToolRoutes(serverApp, "tradingagents-x402");
  serverApp.get("/.well-known/x402/services", (req, res) => res.json({
    services: [
      {
        name: serviceInfo.name,
        description: serviceInfo.description,
        endpoints: Object.keys(x402Manifest.endpoints)
      }
    ]
  }));
  serverApp.get("/openapi.json", (req, res) => res.json(openapi));
}
// --------------------------------------------------------------------------

function outputMode() {
  // Truthful mode label; /health must stay 200 in every mode (Fly probe path).
  try {
    if (forceRealEnabled() && Boolean(process.env.ANTHROPIC_API_KEY)) return "real";
  } catch (_) { /* stay honest-degraded on any probing error */ }
  return "synthetic-degraded";
}

app.get("/health", (_req, res) =>
  res.status(200).json({
    ok: true,
    status: "ok",
    service: "tradingagents-x402",
    outputMode: outputMode(),
    configuredRoles: CONFIGURED_ROLES,
    facilitatorReady,
  }),
);

require("./public-discovery").registerPublicDiscovery(app, {
  name: "TradingAgents x402",
  summary: `Buy a synthetic, degraded demonstration payload. ${SYNTHETIC_DESCRIPTION}`,
  baseUrl: "https://tradingagents-x402.fly.dev",
  endpoint: "/api/analyze-ticker",
  price: PRICE,
  network: NETWORK,
  audience: "integrators evaluating the current x402 response shape, not buyers seeking live market research",
  roles: CONFIGURED_ROLES,
  longRunning: "POST /api/analyze-ticker answers 202 {ok, status, job_id, poll_url} once the payment is accepted, then the report is fetched with the free GET /api/jobs/{job_id} (poll every 30s; real runs take 2-6 minutes; jobs kept 2 hours). Send `Prefer: wait` (or body {\"wait\": true}) for a synchronous single-request response.",
  disclaimer: "Synthetic demonstration only; not financial advice or a live trading signal.",
  homepage: false,
});

app.get("/about", (_req, res) =>
  res.json({
    service: "TradingAgents x402 — synthetic degraded ticker demonstration",
    operator: "Royal Agentic Enterprises",
    description:
      `Pay ${PRICE} USDC per request for the current synthetic degraded demonstration payload. ${SYNTHETIC_DESCRIPTION} Configured report roles: ${CONFIGURED_ROLES.join(", ")}. The response contains canned BUY/HOLD/SELL-shaped fields and must not be treated as market research.`,
    docs: "https://github.com/TauricResearch/TradingAgents",
    contact: "jadedfocus@gmail.com",
  }),
);

function tickerSymbolSchema() {
  return {
    type: "string",
    minLength: 1,
    maxLength: 10,
    pattern: "^[A-Za-z0-9.\\-]+$",
    description: "Public equity or crypto ticker symbol, for example NVDA",
  };
}

function analyzeTickerRequestSchema() {
  return {
    type: "object",
    properties: {
      ticker: tickerSymbolSchema(),
      date: {
        type: "string",
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "Optional analysis date in YYYY-MM-DD format; defaults to today",
      },
      analysts: {
        type: "array",
        items: {
          type: "string",
          enum: CONFIGURED_ROLES,
        },
        default: CONFIGURED_ROLES,
        minItems: 1,
        uniqueItems: true,
        description: "Optional exact subset of synthetic report roles to return",
      },
    },
    required: ["ticker"],
    additionalProperties: false,
  };
}

function analyzeArbitrageRequestSchema() {
  return {
    type: "object",
    properties: { ticker: tickerSymbolSchema() },
    required: ["ticker"],
    additionalProperties: false,
  };
}

function analyzeTickerOutputSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      ok: { type: "boolean" },
      ticker: { type: "string" },
      date: { type: "string" },
      decision: { type: "string", enum: ["BUY", "HOLD", "SELL"] },
      confidence: { type: "string" },
      summary: { type: "string" },
      synthetic: { type: "boolean" },
      degraded: { type: "boolean" },
      configured_roles: {
        type: "array",
        minItems: 1,
        uniqueItems: true,
        items: { type: "string", enum: CONFIGURED_ROLES },
      },
      reports: { type: "object" },
      error: { type: "string" },
    },
    required: [
      "ok",
      "ticker",
      "date",
      "decision",
      "confidence",
      "summary",
      "synthetic",
      "degraded",
      "configured_roles",
      "reports",
    ],
  };
}

const RECEIPT_SECRET = process.env.RECEIPT_SECRET || "tradingagents-dev";
// Simple in-memory receipt store
function createReceiptStore(maxEntries = 5000) {
  const map = new Map();
  return {
    lookup(nonce) {
      return map.get(nonce);
    },
    record(nonce, response, secret) {
      const responseJson = JSON.stringify(response);
      const responseHash = crypto.createHash("sha256").update(responseJson).digest("hex");
      const receipt = {
        paymentNonce: nonce,
        responseHash,
        deliveredAt: new Date().toISOString(),
        hmac: crypto
          .createHmac("sha256", secret || "staci-dev")
          .update(nonce + responseHash)
          .digest("hex"),
      };
      map.set(nonce, { responseHash, response, receipt, ts: Date.now() });
      if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return receipt;
    },
    verify(receipt, secret) {
      if (!receipt || !receipt.paymentNonce || !receipt.responseHash) return false;
      const expect = crypto
        .createHmac("sha256", secret || "staci-dev")
        .update(receipt.paymentNonce + receipt.responseHash)
        .digest("hex");
      try {
        return crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(String(receipt.hmac || "")));
      } catch {
        return false;
      }
    },
    size() {
      return map.size;
    },
  };
}

const receipts = createReceiptStore();
// duplicate RECEIPT_SECRET removed

const ANALYZE_ARBITRAGE_INPUT_SCHEMA = analyzeArbitrageRequestSchema();
const ANALYZE_TICKER_INPUT_SCHEMA = analyzeTickerRequestSchema();
const ANALYZE_TICKER_OUTPUT_SCHEMA = analyzeTickerOutputSchema();

const routesConfig = {
  "POST /api/analyze-arbitrage": {
    accepts: {
      scheme: "exact",
      price: PRICE,
      network: NETWORK,
      payTo: PAY_TO,
      // 15 min instead of the 300s default: a real multi-agent run can take 2-6 min,
      // and a synchronous (`Prefer: wait`) call must not outlive its own authorization.
      maxTimeoutSeconds: 900,
      extra: { facilitator: FACILITATOR_URL },
    },
    serviceName: SERVICE_NAME,
    description: `Request a synthetic BlockRun arbitrage-consensus demo for a ticker. POST {ticker}, receive a synthetic degraded payload; no live market data, not financial advice. $0.05 per call, Base USDC x402.`,
    mimeType: "application/json",
    inputSchema: ANALYZE_ARBITRAGE_INPUT_SCHEMA,
    // Bazaar discovery metadata (WR-20260918-HERMES-3): input schema/example
    // in-band; keeps this route indexable with call metadata alongside
    // /api/analyze-ticker (audit: route-2 was 0/1 bazaar-ext).
    extensions: {
      ...declareDiscoveryExtension({
        method: "POST",
        bodyType: "json",
        inputSchema: ANALYZE_ARBITRAGE_INPUT_SCHEMA,
        input: { ticker: "NVDA" },
      }),
    },
  },
  "POST /api/analyze-ticker": {
    accepts: {
      scheme: "exact",
      price: PRICE,
      network: NETWORK,
      payTo: PAY_TO,
      // 15 min instead of the 300s default: a real multi-agent run can take 2-6 min,
      // and a synchronous (`Prefer: wait`) call must not outlive its own authorization.
      maxTimeoutSeconds: 900,
      extra: { facilitator: FACILITATOR_URL },
    },
    serviceName: SERVICE_NAME,
    description:
      `Request a ticker market-consensus report. POST {ticker, date?, analysts?}, receive a multi-agent TradingAgents report (real mode) or an honest 503 when real analysis is unavailable — synthetic output is never sold. Not financial advice. $0.05 per call, Base USDC x402.`,
    mimeType: "application/json",
    inputSchema: ANALYZE_TICKER_INPUT_SCHEMA,
    outputSchema: ANALYZE_TICKER_OUTPUT_SCHEMA,
    // Server-side contract (exposed via /.well-known/x402.json, asserted by
    // test_public_surfaces) — kept OUT of the in-band 402 challenge to hold the
    // header under the 4 KB proxy buffer.
    manifestOnlyExtensions: {
      "x-analysis-contract": {
        inputSchema: ANALYZE_TICKER_INPUT_SCHEMA,
        outputSchema: ANALYZE_TICKER_OUTPUT_SCHEMA,
      },
    },
    extensions: {
      // Challenge header must stay under the 4 KB default proxy buffer
      // (fleet-wide trim pattern POWER-PACK-BUY-1 / ROYALRUBY-BUY-1 2026-09-15;
      // this wall was already at 3,956 B pre-fix). The in-band bazaar extension
      // carries the INPUT schema/example only; the output schema+example remain
      // server-side via /openapi.json and /.well-known/x402.json.
      ...declareDiscoveryExtension({
        method: "POST",
        bodyType: "json",
        input: {
          ticker: "NVDA",
          analysts: ["market", "news", "fundamentals"],
        },
        inputSchema: ANALYZE_TICKER_INPUT_SCHEMA,
      }),
    },
  },
};

registerDiscoveryEndpoints(app, routesConfig, {
  name: "tradingagents",
  title: "TradingAgents x402 — synthetic degraded ticker demonstration",
  description: `Pay ${PRICE} USDC per request for the current synthetic degraded demonstration payload. ${SYNTHETIC_DESCRIPTION} The response is not market research.`,
  contact: "jadedfocus@gmail.com",
  operator: "Royal Agentic Enterprises"
});

function buyerDocsHtml() {
  const route = routesConfig["POST /api/analyze-ticker"];
  const roles = route.inputSchema.properties.analysts.items.enum;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TradingAgents x402 buyer documentation</title></head><body>
<main><h1>TradingAgents x402 buyer documentation</h1>
<p><strong>Synthetic, degraded demonstration only.</strong> The response uses canned data: no live market data or TradingAgents execution. It is not market research and not financial advice.</p>
<h2>Paid endpoint</h2>
<p><code>POST /api/analyze-ticker</code> costs <code>${route.accepts.price}</code> USDC per request on <code>${route.accepts.network}</code>.</p>
<pre>{ "ticker": "NVDA", "analysts": [${roles.map((role) => `"${role}"`).join(", ")}] }</pre>
<p>The optional <code>analysts</code> array selects synthetic report fields; it does not run analyst agents.</p>
<h2>Evaluate before paying</h2><ul>
<li><a href="/sample">Free synthetic sample</a></li>
<li><a href="/openapi.json">OpenAPI contract</a></li>
<li><a href="/.well-known/x402.json">x402 manifest</a></li>
<li><a href="https://raen-api-docs.vercel.app/">Fleet API Docs (OpenAPI)</a></li>
<li><a href="https://bshelby88.github.io/raen-postman/">Run in Postman</a></li>
</ul></main></body></html>`;
}

app.get("/docs", (_req, res) => res.type("html").send(buyerDocsHtml()));
app.get("/sample", (_req, res) => res.json({
  ok: true,
  ...fallbackAnalysis(
    { ticker: "NVDA", date: "2026-05-15", analysts: CONFIGURED_ROLES },
    "free canned sample; no analyzer was run",
  ),
  summary: "Free canned synthetic degraded HOLD example; no live market data or TradingAgents execution was used.",
}));

function originOf(req) {
  return `${req.protocol}://${req.get("host")}`;
}

function landingHtml(req) {
  const origin = originOf(req);
  const title = "TradingAgents x402 - Synthetic degraded ticker demonstration";
  const desc = `Paid x402 endpoint. Pay ${PRICE} USDC per request on Base and POST /api/analyze-ticker for a multi-agent TradingAgents consensus report (real mode) — when real analysis is unavailable the route answers 503 rather than serving the synthetic degraded demo. Configured request roles: market, social, news, fundamentals. Not financial advice.`;
  const favicon =
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0a0a0a"/><path d="M14 46 L26 22 L34 38 L42 18 L50 46" fill="none" stroke="#4ade80" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/></svg>',
    );
  const jsonld = {
    "@context": "https://schema.org",
    "@type": "WebService",
    name: "TradingAgents x402",
    description: desc,
    provider: { "@type": "Organization", name: "Royal Agentic Enterprises" },
    documentation: `${origin}/openapi.json`,
    termsOfService: `${origin}/about`,
  };
  const esc = (s) => s.replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${esc(desc)}">
<link rel="icon" href="${favicon}">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${origin}/">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${esc(desc)}">
<link rel="alternate" type="application/json" href="/openapi.json" title="OpenAPI 3.0">
<link rel="alternate" type="application/json" href="/.well-known/x402" title="x402 discovery">
<script type="application/ld+json">${JSON.stringify(jsonld)}</script>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #0a0a0a; color: #e6e6e6; }
  main { max-width: 760px; margin: 0 auto; padding: 48px 24px 80px; }
  h1 { font-size: 1.8rem; line-height: 1.2; margin: 0 0 8px; }
  h2 { font-size: 1.15rem; margin: 28px 0 8px; }
  .price { color: #4ade80; font-weight: 700; }
  code { background: #1a1a1a; padding: 1px 6px; border-radius: 4px; }
  pre { background: #141414; padding: 16px; border-radius: 8px; overflow: auto; }
  a { color: #6cb6ff; }
  ul { padding-left: 1.1em; }
  .tag { display: inline-block; font-size: .8rem; background: #1a1a1a; border: 1px solid #2a2a2a; padding: 2px 10px; border-radius: 999px; }
</style>
</head>
<body>
<main>
  <span class="tag">x402 &middot; Base USDC</span>
  <h1>TradingAgents x402</h1>
  <p>Pay <span class="price">${PRICE} USDC per request</span> on Base and <code>POST /api/analyze-ticker</code> for the current synthetic, degraded demonstration payload. It uses canned data: no live market data, TradingAgents execution, or agent transcripts.</p>
  <p>Configured synthetic report roles: <code>market</code>, <code>social</code>, <code>news</code>, and <code>fundamentals</code>. The optional <code>analysts</code> array controls which synthetic role report fields are returned; it does not run those roles.</p>
  <h2>Endpoint</h2>
  <pre>POST ${origin}/api/analyze-ticker
Content-Type: application/json
X-Payment: &lt;x402 payment&gt;

{ "ticker": "NVDA" }</pre>
  <p>Optional: <code>{ "ticker": "NVDA", "date": "2026-05-15", "analysts": ["market","social","news","fundamentals"] }</code>.</p>
  <h2>Discovery</h2>
  <ul>
    <li><a href="/docs">Buyer documentation</a> &middot; <a href="/sample">Free synthetic sample</a></li>
    <li><a href="/openapi.json">OpenAPI 3.1 spec</a></li>
    <li><a href="/.well-known/x402">x402 well-known manifest</a></li>
    <li><a href="/about">About</a> &middot; <a href="/health">Health</a></li>
    <li><a href="https://raen-api-docs.vercel.app/">Fleet API Docs (OpenAPI)</a> &middot; <a href="https://bshelby88.github.io/raen-postman/">Run in Postman</a></li>
  </ul>
  <p>Network: <code>${NETWORK}</code> &middot; Operator: Royal Agentic Enterprises</p>
  <p style="opacity:.7">Not financial advice. Synthetic degraded demonstration only; do not treat it as a trading signal.</p>
</main>
</body>
</html>`;
}

// Fleet law (f) / ROOT_HTML (BEAN 2026-11-22 shared pattern, path-scoped
// 2026-11-23): the root path answers Accept: application/json with a
// machine-readable index — the front-door handshake for agents. Browsers
// keep the HTML landing (middleware calls next() for them).
app.use(
  require("./root-json-index.cjs")({
    service: SERVICE_NAME,
    description: `Pay ${PRICE} USDC per request on Base for a multi-agent TradingAgents consensus report (real mode; honest 503 when real analysis is unavailable — synthetic output is never sold). Not financial advice.`,
    endpoints: [
      { path: "/api/analyze-ticker", method: "POST", price: `$${PRICE}` },
      { path: "/api/analyze-arbitrage", method: "POST", price: `$${PRICE}` },
      { path: "/api/jobs/{job_id}", method: "GET", free: true },
      { path: "/api/receipts/verify", method: "GET", free: true },
      { path: "/sample", method: "GET", free: true },
      { path: "/docs", method: "GET", free: true },
    ],
    payment: { network: NETWORK, asset: "USDC", payTo: PAY_TO, facilitator: FACILITATOR_URL },
    docs: "/docs",
    recovery: "https://settlement-collector.fly.dev/storefront/claims",
  })
);
app.get("/", (req, res) => res.type("html").send(landingHtml(req)));
const ajv = new Ajv({ allErrors: true, strict: false });
// ---------------------------------------------------------------------------
// AGENSTRY-W1 cycle-9 replication (recO9y9mCEnExkp3W, 2026-09-28) — A2A v1.0
// agent card + free JSON-RPC SendMessage surface for tradingagents-x402.
// Exact shape validated on the eight A2A surfaces of this workstream (c6-c8).
// Registered BEFORE the request-contract/facilitator/payment gates so free
// JSON-RPC discovery never touches paid-route validation or the 402 gate.
// Zero money paths touched: prices, network, payTo and facilitator are derived
// from the authoritative routesConfig accepts objects — the card cannot drift
// from the live gate. Truthfulness carried: the ticker route is a SYNTHETIC
// degraded demonstration (never market research); the arbitrage route is a
// BlockRun market-consensus readout; neither is financial advice.
// ---------------------------------------------------------------------------
function taCardUrl(req) {
  // Production is TLS-only behind Fly; advertise https even on local http probes.
  return `https://${req.get("host") || "tradingagents-x402.fly.dev"}/a2a`;
}
const taTickerAccepts = routesConfig["POST /api/analyze-ticker"].accepts;
const taArbAccepts = routesConfig["POST /api/analyze-arbitrage"].accepts;
function taAgentCard(req) {
  return {
    name: "TradingAgents — Ticker Consensus + Arbitrage Signals (RAEN x402)",
    description: `Two paid x402 endpoints on ${taTickerAccepts.network}: POST /api/analyze-ticker (${taTickerAccepts.price} USDC) returns a SYNTHETIC degraded demonstration consensus report for { ticker, date?, analysts? } — canned BUY/HOLD/SELL-shaped fields, no live market data or TradingAgents execution, never market research; POST /api/analyze-arbitrage (${taArbAccepts.price} USDC) returns a BlockRun arbitrage market-consensus readout for { ticker }. Neither is financial advice. Pay per call via x402 — no API keys, no subscription. Free surfaces: GET /sample (synthetic output shape), GET /openapi.json, GET /docs, GET /pricing.md, GET /llms.txt, GET /about, GET /health, GET /.well-known/x402.json.`,
    version: "1.0.0",
    protocolVersion: "1.0",
    url: taCardUrl(req),
    supportedInterfaces: [{ url: taCardUrl(req), transport: "JSONRPC", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    preferredTransport: "JSONRPC",
    provider: { organization: "Royal Agentic Enterprises", url: "https://tradingagents-x402.fly.dev" },
    documentationUrl: "https://tradingagents-x402.fly.dev/pricing.md",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        { uri: "https://x402.org", description: `x402 v2 payment gating: USDC on ${taTickerAccepts.network}, scheme exact, ${taTickerAccepts.price} (/api/analyze-ticker) and ${taArbAccepts.price} (/api/analyze-arbitrage) per call, facilitator ${FACILITATOR_URL}, payTo treasury ${PAY_TO}. The live 402 challenge is authoritative.`, required: false },
      ],
    },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: [
      {
        id: "ticker-consensus-guide",
        name: "Paid synthetic ticker consensus guide",
        description: `Explains how to buy POST /api/analyze-ticker (${taTickerAccepts.price} USDC on ${taTickerAccepts.network}): body { ticker (1-5 uppercase letters), date?, analysts? }; unpaid POST → decode the 402 PAYMENT-REQUIRED header → sign a USDC EIP-3009 transferWithAuthorization → resend with PAYMENT-SIGNATURE. Output is a SYNTHETIC degraded demonstration payload (canned multi-analyst shapes): no live market data, no TradingAgents execution, not market research, not financial advice.`,
        tags: ["trading", "consensus", "synthetic", "demo", "x402", "usdc"],
        examples: ["How do I pay for a multi-analyst ticker consensus demo response?"],
      },
      {
        id: "arbitrage-signal-guide",
        name: "Paid BlockRun arbitrage consensus guide",
        description: `Explains how to buy POST /api/analyze-arbitrage (${taArbAccepts.price} USDC on ${taArbAccepts.network}): body { ticker }; returns a BlockRun arbitrage market-consensus readout. Not financial advice. Same x402 flow: unpaid POST → decode the 402 challenge → EIP-3009 transferWithAuthorization → PAYMENT-SIGNATURE.`,
        tags: ["arbitrage", "blockrun", "signals", "x402", "usdc"],
        examples: ["Can an agent buy an arbitrage consensus readout for NVDA?"],
      },
      {
        id: "free-sample-preview",
        name: "Free sample + schema preview",
        description: "Points to the free validation surfaces before any payment: GET /sample returns the synthetic output shape, GET /openapi.json and GET /docs carry the full contracts, GET /pricing.md and GET /llms.txt describe endpoints and prices.",
        tags: ["sample", "openapi", "free", "pricing", "preview"],
        examples: ["Can I see the response shape before paying?"],
      },
      {
        id: "machine-readable-surfaces",
        name: "Machine-readable discovery surfaces",
        description: "Guides agents to this wall's free machine surfaces: /pricing.md, /llms.txt, /openapi.json, /about, /.well-known/x402.json (live 402 accepts), /.well-known/agent-card.json (this card), POST /a2a (A2A v1 JSON-RPC).",
        tags: ["discovery", "openapi", "x402", "a2a", "json"],
        examples: ["Where is the machine-readable pricing manifest for this service?"],
      },
    ],
    securitySchemes: {},
    security: [],
  };
}
function a2aTradingAgentsAnswer(lower) {
  const base = `TradingAgents x402 (Royal Agentic Enterprises): POST /api/analyze-ticker (${taTickerAccepts.price} USDC on ${taTickerAccepts.network}) buys a SYNTHETIC degraded demonstration consensus report for { ticker, date?, analysts? } — canned multi-analyst shapes, no live market data or TradingAgents execution, never market research. POST /api/analyze-arbitrage (${taArbAccepts.price}) returns a BlockRun arbitrage market-consensus readout for { ticker }. Neither endpoint is financial advice. Buy flow: POST unpaid → decode the 402 challenge → sign a USDC EIP-3009 transferWithAuthorization → resend with PAYMENT-SIGNATURE; facilitator ${FACILITATOR_URL}; treasury ${PAY_TO}. Free before you pay: GET /sample (exact output shape), GET /openapi.json + /docs (contracts), GET /pricing.md, GET /.well-known/x402.json. The live 402 challenge is authoritative.`;
  let extra = "";
  if (/sample|preview|free|schema|openapi|docs/.test(lower)) extra = "\n\nNo payment needed to validate your pipeline: GET /sample returns the synthetic output shape and GET /openapi.json + GET /docs carry the full contracts.";
  else if (/real|live|market data|trading agents|genuine/i.test(lower) && !/synthetic/.test(lower)) extra = "\n\nImportant honesty note: the ticker report is a SYNTHETIC degraded demonstration — canned BUY/HOLD/SELL-shaped fields with no live market data. Do not treat it as market research.";
  else if (/arbitrage|blockrun/.test(lower)) extra = "\n\nThe arbitrage endpoint is a BlockRun market-consensus readout for a single { ticker } body — still not financial advice.";
  else if (/pay|price|usdc|x402|signature|eip/.test(lower)) extra = "\n\nPayment is per call, no account: the 402 challenge names the exact amount, network, payTo and facilitator — sign a USDC EIP-3009 transferWithAuthorization and resend with the PAYMENT-SIGNATURE header.";
  return base + extra;
}
app.get(["/.well-known/agent-card.json", "/.well-known/agent.json"], (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(taAgentCard(req));
});
app.post("/a2a", (req, res) => {
  const b = req.body || {};
  const id = b.id !== undefined ? b.id : null;
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string") {
    return res.json({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 with a method string" } });
  }
  if (b.method === "SendMessage" || b.method === "message/send" || b.method === "tasks/send") {
    // Wire-format negotiation by the method the caller used (validated on the
    // eight A2A surfaces of this workstream before this replication): A2A v1.0
    // SendMessage is protojson — result is the SendMessageResponse oneof
    // wrapper {message:{...}} with role ROLE_AGENT and bare oneof parts
    // ({"text":...}, no "kind"). v0.3 message/send/tasks/send keeps the flat
    // kinded Message. Inbound parts are accepted in BOTH shapes.
    const v1 = b.method === "SendMessage";
    const userText = (((b.params || {}).message || {}).parts || [])
      .filter((p) => p && typeof p.text === "string")
      .map((p) => p.text).join(" ").slice(0, 500);
    const answer = a2aTradingAgentsAnswer(userText.toLowerCase());
    const metadata = { free: true, x402: { network: taTickerAccepts.network, price: taTickerAccepts.price, payTo: PAY_TO, facilitator: FACILITATOR_URL, manifest: "/.well-known/x402.json" } };
    const messageId = `ta-${Date.now()}`;
    const message = { messageId, role: "ROLE_AGENT", parts: [{ text: answer }], metadata };
    const result = v1
      ? { message }
      : { kind: "message", role: "agent", messageId, parts: [{ kind: "text", text: answer }], metadata };
    return res.json({ jsonrpc: "2.0", id, result });
  }
  if (b.method === "GetAgentCard") {
    return res.json({ jsonrpc: "2.0", id, result: taAgentCard(req) });
  }
  return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: supported are SendMessage (v1), message/send (v0.3), GetAgentCard" } });
});

const requestValidators = new Map(
  Object.entries(routesConfig).map(([routeKey, route]) => [routeKey, ajv.compile(route.inputSchema)]),
);
app.use((req, res, next) => {
  const validate = requestValidators.get(`${req.method} ${req.path}`);
  // EXEC-41 (fleet doctrine, 2026-11-22 wave / rae-fleet-router f617fa0): the
  // x402 payment gate runs BEFORE body validation — an unpaid probe meets the
  // 402 challenge, never a 400. Validation runs only on the paid retry
  // (payment header present), which still sits ahead of settlement, so a
  // buyer can never be charged for a request the schema would reject.
  const hasPaymentHeader = !!(
    req.headers["payment-signature"] || req.headers["x-payment"]
  );
  if (!validate || !hasPaymentHeader) return next();
  if (validate(req.body)) return next();
  return res.status(400).json({
    ok: false,
    error: "request body does not match the published schema",
    details: validate.errors,
  });
});
app.use((req, res, next) => {
  const paidRoute = Object.keys(routesConfig).some((routeKey) => {
    const [method, path] = routeKey.split(" ");
    return req.method === method && req.path === path;
  });
  if (!paidRoute || facilitatorReady) return next();
  res.setHeader("Retry-After", "1");
  return res.status(503).json({
    ok: false,
    error: "payment facilitator is still initializing; retry shortly",
  });
});
app.use((req, res, next) => {
  if (req.method !== "POST" || req.path !== "/api/analyze-ticker") return next();
  // EXEC-41 (402-first): an unpaid probe meets the 402 challenge, never a 400.
  // Normalize analysts only on a paid retry (payment header present) — same rule
  // as the schema validator above; it still runs before settlement, so a buyer
  // is never charged for an invalid analysts list.
  const hasPaymentHeader = !!(
    req.headers["payment-signature"] || req.headers["x-payment"]
  );
  if (!hasPaymentHeader) return next();
  try {
    req.configuredRoles = normalizeAnalysts(req.body && req.body.analysts);
    return next();
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
});
// EXEC-140 (2026-10-11): Bazaar validate_endpoint probes paid routes with
// GET/HEAD; @x402/express >=2.23 matches routes by exact verb so "POST /api/x"
// only gated POST and GET fell through to Express 404 ("returns_402 failed").
// Gate every method: same config under exact POST keys (manifest contract
// unchanged) plus "* " all-method aliases.
const taGateRoutes = Object.fromEntries(
  Object.entries(routesConfig).flatMap(([key, cfg]) =>
    key.startsWith("POST ") ? [[key, cfg], [`*${key.slice(4)}`, cfg]] : [[key, cfg]],
  ),
);
// STACI settlement telemetry (Nov 2026): funnel events -> settlement-collector
app.use(require("./settlement-telemetry.cjs")({
  service: "tradingagents",
  priceMap: { "/api/analyze-ticker": 0.05, "/api/analyze-arbitrage": 0.05 },
}));

// [QUOTE-FIX] Third-party trust checkers (e.g. Lumi) and body-parsing agents read
// the 402 BODY for price info. @x402/express returns an empty `{}` body and puts
// the challenge only in the payment-required header. Enrich every 402: decode the
// header challenge into the response body (single source of truth = the header).
app.use((req, res, next) => {
  const origEnd = res.end.bind(res);
  res.end = function (chunk, encoding, cb) {
    if (res.statusCode === 402) {
      const text = chunk == null ? "" : String(chunk).trim();
      // [REVIEW-FIX] @x402/express can emit {"error":"Payment required"} (28 B) instead of {}; treat
      // any 402 body lacking `accepts` as empty so the header challenge is decoded into the body.
      let hasBody = text !== "" && text !== "{}";
      if (hasBody) { try { const j = JSON.parse(text); if (j && typeof j === "object" && !j.accepts && !j.x402Version) hasBody = false; } catch (_) {} }
      const tok = res.getHeader("payment-required");
      if (!hasBody && tok) {
        try {
          let b64 = String(tok).replace(/-/g, "+").replace(/_/g, "/");
          while (b64.length % 4) b64 += "=";
          const challenge = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
          const body = JSON.stringify(challenge);
          if (!res.headersSent) {
            if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
            const cl = res.getHeader("content-length");
            if (cl) res.setHeader("content-length", Buffer.byteLength(body));
          }
          chunk = body;
          if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
          else if (typeof chunk === "string" && encoding == null) encoding = "utf8";
        } catch (_) { /* keep original body on any decode failure */ }
      }
    }
    return origEnd(chunk, encoding, cb);
  };
  next();
});

// [402-INSTRUCTIONS] Bean 2026-11-15 (TEN-PLANS Plan 1): every 402 body must tell
// the buyer how to complete the settle -> retry -> claim flow. Root cause: the only
// external payer settled on-chain and never retried - the 402 body told them nothing.
// Registered BEFORE paymentMiddleware (and after the quote-fix header-decode wrapper)
// so this res.end hook runs LAST on every 402, incl. the middleware's own emission.
const PAYMENT_INSTRUCTIONS_402 = {
  step_1: "Settle on-chain: send the exact USDC amount to payTo on eip155:8453 (EIP-3009 transferWithAuthorization, x402 'exact' scheme).",
  step_2: "REPEAT your original request with header 'x-payment' set to the base64 settlement payload from your x402 client. You will then receive the paid response.",
  already_settled: "If you already settled on-chain but never got your result, claim it at https://settlement-collector.fly.dev/storefront/claims with your tx hash.",
  docs: "https://bshelby88.github.io/x402-cookbook/",
};
app.use((req, res, next) => {
  const origEnd = res.end.bind(res);
  res.end = function (chunk, encoding, cb) {
    if (res.statusCode === 402) {
      try {
        let text = chunk == null ? "" : String(chunk).trim();
        const tok = res.getHeader("payment-required");
        if ((text === "" || text === "{}") && tok) {
          let b64 = String(tok).replace(/-/g, "+").replace(/_/g, "/");
          while (b64.length % 4) b64 += "=";
          text = JSON.stringify(JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
        }
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !parsed.payment_instructions) {
          parsed.payment_instructions = PAYMENT_INSTRUCTIONS_402;
          const body = JSON.stringify(parsed);
          if (!res.headersSent) {
            if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
            const cl = res.getHeader("content-length");
            if (cl) res.setHeader("content-length", Buffer.byteLength(body));
          }
          chunk = body;
          if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
          else if (encoding == null) encoding = "utf8";
        }
      } catch (_) { /* non-JSON or headerless 402: leave untouched */ }
    }
    return origEnd(chunk, encoding, cb);
  };
  next();
});

// [QUOTE-FIX] GET on a paid route must return a machine-readable 402 quote, not a
// 404 HTML "Cannot GET" (agents and trust checkers probe resources with GET first).
// Registered BEFORE paymentMiddleware: never settles, never emits a challenge header.


// X-RAEN-CREDIT gate (Bean, 2026-11-16) — BEFORE paymentMiddleware. A prepaid
// Market Intel Pack buyer ($29 via the settlement-collector storefront) redeems
// here instead of paying per call. The collector is the credit authority:
// POST /redeem burns the one-time credit. TRUTH: an invalid/exhausted credit
// gets an explicit 402 body, never a silent paywall. Authority unreachable ->
// fail safe to the normal x402 payment path.
const CREDIT_AUTHORITY = process.env.CREDIT_AUTHORITY_URL || "https://settlement-collector.fly.dev";
const CREDIT_ROUTES = ["/api/analyze-ticker"];
const jobStore = createJobStore();
function emitLedger(fields) {
  console.log(`[LEDGER] ${JSON.stringify({
    ts: new Date().toISOString(),
    app: "tradingagents-x402",
    price_usdc: PRICE,
    network: NETWORK,
    pay_to: PAY_TO,
    ...fields,
  })}`);
}
const analyzeTickerHandler = createAnalyzeTickerHandler({
  runAnalyze,
  receipts,
  receiptSecret: RECEIPT_SECRET,
  jobs: jobStore,
  ledger: emitLedger,
  delivery: (fields) => postDeliveryEvent({
    service: SERVICE_NAME,
    price_usd: PRICE,
    ...fields,
  }),
});
app.use(async (req, res, next) => {
  const credit = String(req.headers["x-raen-credit"] || "").trim();
  if (req.method !== "POST" || !credit || !CREDIT_ROUTES.includes(req.path)) return next();
  try {
    const r = await fetch(`${CREDIT_AUTHORITY}/storefront/credits/${encodeURIComponent(credit)}/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: "tradingagents-credit-gate" }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) {
      console.log(`[CREDIT] redeemed ${credit} (${j.product_name || j.product}) for ${req.path}`);
      res.set("X-RAEN-CREDIT-REDEEMED", credit);
      return analyzeTickerHandler(req, res);
    }
    return res.status(402).json({
      ok: false,
      error: `X-RAEN-CREDIT rejected: ${j.error || `HTTP ${r.status}`}`,
      credit: credit,
      how_to_pay: "Pay per call via x402 instead: POST without this header to receive the 402 challenge, or purchase a pack at https://settlement-collector.fly.dev/storefront/catalog and redeem the delivered code.",
      manifest: "/.well-known/x402",
    });
  } catch (e) {
    console.error(`[CREDIT] authority error (${e.message}); falling back to x402`);
    return next();
  }
});

app.use(paymentMiddleware(withReadMethodGates(taGateRoutes), x402Server, undefined, undefined, false));

function runAnalyze({ ticker, date, analysts, signal }) {
  return new Promise((resolve, reject) => {
    const args = [ANALYZE_SCRIPT, "--ticker", ticker];
    if (date) args.push("--date", date);
    if (analysts && analysts.length) args.push("--analysts", analysts.join(","));

    const env = { ...process.env, PYTHONUNBUFFERED: "1" };
    const child = spawn(PYTHON, args, { env, cwd: TRADINGAGENTS_DIR });

    let stdout = "";
    let stderr = "";
    let done = false;
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const killChild = () => {
      try { child.kill("SIGTERM"); } catch (_) {}
      const hard = setTimeout(() => { try { child.kill("SIGKILL"); } catch (_) {} }, 5000);
      if (hard.unref) hard.unref();
    };

    const timer = setTimeout(() => {
      killChild();
      if (done) return;
      done = true;
      reject(new Error(`analysis timed out after ${Math.round(ANALYSIS_TIMEOUT_MS / 1000)}s`));
    }, ANALYSIS_TIMEOUT_MS);

    // Client disconnect (or job cancellation): stop the LLM spend, settle nothing.
    const onAbort = () => {
      clearTimeout(timer);
      killChild();
      if (done) return;
      done = true;
      reject(new Error("analysis cancelled: client disconnected"));
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (done) return;
      done = true;
      if (code !== 0) {
        return reject(new Error(`analyze.py exit ${code}: ${stderr.slice(-2000)}`));
      }
      try {
        const lines = stdout.trim().split("\n");
        const lastJson = lines.reverse().find((l) => l.trim().startsWith("{"));
        if (!lastJson) return reject(new Error("no JSON output from analyzer"));
        resolve(JSON.parse(lastJson));
      } catch (e) {
        reject(new Error(`bad JSON from analyzer: ${e.message}`));
      }
    });
  });
}

// Ledger: emit one [LEDGER] line to stdout per successful paid call (captured by fly logs)
app.use((req, res, next) => {
  if (req.method !== "POST" || !req.path.startsWith("/api/")) return next();
  const t0 = Date.now();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 200) {
      try {
        emitLedger({
          endpoint: req.path,
          ok: Boolean(body && body.ok),
          latency_ms: Date.now() - t0,
        });
      } catch (_) {}
    }
    return origJson(body);
  };
  next();
});

app.post("/api/analyze-ticker", analyzeTickerHandler);

const { synthesizeMarketReport } = require("./blockrun-arbitrage");

app.post("/api/analyze-arbitrage", createArbitrageHandler({ synthesizeMarketReport, receipts, receiptSecret: RECEIPT_SECRET }));

const PORT = Number(process.env.PORT) || 3000;
// Free poll surface for the async analyze job accepted with 202 on POST /api/analyze-ticker.
app.get("/api/jobs/:id", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const job = jobStore.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, status: "unknown", error: "unknown or expired job id" });
  return res.json(jobPublicView(job, jobStore.ttlMs));
});
app.get("/api/receipts/verify", (req, res) => {
  try {
    const receipt = JSON.parse(req.query.receipt || "{}");
    res.json({ valid: receipts.verify(receipt, RECEIPT_SECRET) });
  } catch {
    res.json({ valid: false });
  }
});
app.listen(PORT, "0.0.0.0", () => {
  console.log(`tradingagents-x402 listening on :${PORT} (network=${NETWORK}, price=${PRICE})`);
});
