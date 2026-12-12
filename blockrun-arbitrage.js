// Market-consensus synthesis for POST /api/analyze-arbitrage.
//
// Earlier versions shelled out to `npx agentcash fetch` from inside the container:
// there is no AgentCash wallet there and no timeout, so a paid request hung until
// the buyer's client gave up. This version talks plain HTTPS with a hard timeout,
// tries the BlockRun gateway first, and falls back to free Yahoo Finance chart data
// so the route can still deliver a real, labelled readout.

const UPSTREAM_TIMEOUT_MS = Number(process.env.ARBITRAGE_UPSTREAM_TIMEOUT_MS) || 6000;

async function httpJson(url) {
  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "Mozilla/5.0 (compatible; RAEN-tradingagents/1.0)",
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`upstream ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function consensusFrom(closes) {
  const last = closes[closes.length - 1];
  const sma20 =
    closes.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, closes.length);
  const momentum = closes.length > 5 ? last / closes[closes.length - 6] - 1 : 0;
  let consensus = "HOLD";
  let confidence = "medium";
  if (last > sma20 && momentum > 0.01) {
    consensus = "BUY";
    confidence = "high";
  } else if (last < sma20 && momentum < -0.01) {
    consensus = "SELL";
    confidence = "high";
  }
  return {
    lastClose: last,
    sma20: Number(sma20.toFixed(4)),
    momentum5dPct: Number((momentum * 100).toFixed(2)),
    consensus,
    confidence,
  };
}

async function yahooSnapshot(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?range=3mo&interval=1d`;
  const data = await httpJson(url);
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  if (!result) throw new Error("yahoo: no data");
  const quote =
    result.indicators && result.indicators.quote && result.indicators.quote[0];
  const closes = ((quote && quote.close) || []).filter(
    (n) => typeof n === "number"
  );
  if (closes.length < 2) throw new Error("yahoo: insufficient history");
  const meta = result.meta || {};
  return {
    source: "yahoo-finance",
    currency: meta.currency || "USD",
    ...consensusFrom(closes),
  };
}

async function blockrunSnapshot(ticker) {
  const polyUrl = `https://blockrun.ai/api/polymarket/search?query=${encodeURIComponent(
    ticker
  )}`;
  const grokUrl = `https://blockrun.ai/api/grok/search?q=${encodeURIComponent(
    ticker + " market sentiment price predictions"
  )}`;
  const [polyData, grokData] = await Promise.all([
    httpJson(polyUrl),
    httpJson(grokUrl).catch(() => ({})),
  ]);
  if (!polyData || (!polyData.markets && !grokData.answer)) {
    throw new Error("blockrun: empty response");
  }
  return {
    source: "blockrun",
    polymarket_sentiment: polyData.markets
      ? polyData.markets.slice(0, 3)
      : "No direct markets found",
    grok_analysis: grokData.answer || "N/A",
  };
}

// Main function to run the arbitrage synthesis
async function synthesizeMarketReport(ticker) {
  const symbol = String(ticker || "").toUpperCase();
  console.log(`[Arbitrage] Starting synthesis for ${symbol}...`);

  let blockrun = null;
  try {
    blockrun = await blockrunSnapshot(symbol);
  } catch (e) {
    console.log(`[Arbitrage] BlockRun unavailable (${e.message}); falling back`);
  }

  let yahoo = null;
  try {
    yahoo = await yahooSnapshot(symbol);
  } catch (e) {
    console.log(`[Arbitrage] Yahoo unavailable (${e.message})`);
  }

  if (!blockrun && !yahoo) {
    return { ok: false, error: "no market data source available" };
  }

  const report = {
    timestamp: new Date().toISOString(),
    ticker: symbol,
    sources: [blockrun && blockrun.source, yahoo && yahoo.source].filter(
      Boolean
    ),
    market: yahoo
      ? {
          currency: yahoo.currency,
          lastClose: yahoo.lastClose,
          sma20: yahoo.sma20,
          momentum5dPct: yahoo.momentum5dPct,
        }
      : null,
    polymarket_sentiment:
      (blockrun && blockrun.polymarket_sentiment) || "No direct markets found",
    grok_analysis: (blockrun && blockrun.grok_analysis) || "N/A",
    consensus: (yahoo && yahoo.consensus) || "HOLD",
    confidence: (yahoo && yahoo.confidence) || "low",
    disclaimer: "Not financial advice.",
  };

  // BlockRun sentiment, when present, overrides the price-based read.
  if (blockrun && blockrun.grok_analysis) {
    const text = String(blockrun.grok_analysis).toLowerCase();
    if (text.includes("bullish")) {
      report.consensus = "BUY";
      report.confidence = "high";
    } else if (text.includes("bearish")) {
      report.consensus = "SELL";
      report.confidence = "high";
    }
  }

  return { ok: true, report };
}

module.exports = { synthesizeMarketReport };
