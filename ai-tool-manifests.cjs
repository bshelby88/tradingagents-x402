// ERC-8257 AI-tool manifests for RAEN paid x402 endpoints.
// Served at /.well-known/ai-tool/<slug>.json on the SAME origin as the endpoint
// (origin binding is enforced at registration time by the registry).
// Registration is onchain (ToolRegistry 0x265BB2DBFC0A8165C9A1941Eb1372F349baD2cf1
// on Base) and needs a signing wallet + gas: owner-gated. This file only serves
// the manifests; hashing + registration live in ops/opensea/erc8257/build-register.mjs.

const TYPE = "https://ercs.ethereum.org/ERCS/erc-8257#tool-manifest-v1";
const PAY_TO = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const USDC_CAIP19 = "eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const RECIPIENT_CAIP10 = "eip155:8453:" + PAY_TO;

// Tool-card artwork (1:1 icon + 16:9 featured image) served from GitHub Pages.
const IMAGE_BASE = "https://bshelby88.github.io/raen-live-badges/ai-tool";
function cardImages(serviceKey, slug) {
  const base = `${IMAGE_BASE}/${serviceKey}-${slug}`;
  return { image: `${base}-1x1.png`, featuredImage: `${base}-16x9.png` };
}

function pricing(amountAtoms) {
  return [
    {
      amount: String(amountAtoms),
      asset: USDC_CAIP19,
      recipient: RECIPIENT_CAIP10,
      protocol: "x402",
    },
  ];
}

// One tool = one endpoint. Keep each entry focused on a single REST operation.
const TOOLS = {

  "tradingagents-x402": [
    {
      slug: "analyze-arbitrage",
      manifest: {
        type: TYPE,
        name: "raen-tradingagents-arbitrage",
        description: "Synthetic BlockRun arbitrage-consensus demo for a ticker. POST {ticker}. Synthetic degraded payload; no live market data; not financial advice.",
        endpoint: "https://tradingagents-x402.fly.dev/api/analyze-arbitrage",
        inputs: {
                  "type": "object",
                  "properties": {
                            "ticker": {
                                      "type": "string",
                                      "description": "Ticker symbol"
                            }
                  },
                  "required": [
                            "ticker"
                  ]
        },
        outputs: {
                  "type": "object",
                  "description": "Synthetic consensus payload"
        },
        version: "1.0.0",
        tags: ["ai", "markets", "demo"],
        pricing: pricing(50000),
        creatorAddress: PAY_TO,
      },
    },

    {
      slug: "analyze-ticker",
      manifest: {
        type: TYPE,
        name: "raen-tradingagents-analyze-ticker",
        description: "Ticker market-consensus report via multi-agent TradingAgents. POST {ticker, date?, analysts?}. Real mode returns the report; honest 503 when real analysis is unavailable. Not financial advice.",
        endpoint: "https://tradingagents-x402.fly.dev/api/analyze-ticker",
        inputs: {
                  "type": "object",
                  "properties": {
                            "ticker": {
                                      "type": "string",
                                      "description": "Ticker symbol"
                            },
                            "date": {
                                      "type": "string",
                                      "description": "Optional analysis date"
                            },
                            "analysts": {
                                      "type": "array",
                                      "items": {
                                                "type": "string"
                                      }
                            }
                  }
        },
        outputs: {
                  "type": "object",
                  "properties": {
                            "report": {
                                      "type": "object"
                            }
                  }
        },
        version: "1.0.0",
        tags: ["ai", "markets", "analysis"],
        pricing: pricing(50000),
        creatorAddress: PAY_TO,
      },
    },

  ],
};

// Register one free GET route per tool. Call this BEFORE paymentMiddleware so the
// manifest is never 402'd. Returns the mounted slugs.
function mountAiToolRoutes(app, serviceKey) {
  const tools = TOOLS[serviceKey] || [];
  for (const tool of tools) {
    app.get(`/.well-known/ai-tool/${tool.slug}.json`, (_req, res) =>
      res.json({ ...tool.manifest, ...cardImages(serviceKey, tool.slug) }),
    );
  }
  return tools.map((t) => t.slug);
}

module.exports = { TOOLS, mountAiToolRoutes, PAY_TO, USDC_CAIP19 };
