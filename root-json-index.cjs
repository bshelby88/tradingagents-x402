/**
 * root-json-index.cjs — RAEN fleet root content-negotiation middleware
 * (BEAN fix wave 2026-11-22; lint class ROOT_HTML).
 *
 * Fleet law (f): the root path must answer `Accept: application/json` with a
 * machine-readable JSON index — the front-door handshake for agents. Humans
 * keep whatever HTML root the service already serves (this middleware calls
 * next() for them, so mount it BEFORE the HTML handler).
 *
 * Copy-paste shared module: one file, `require` it in each service:
 *   const rootJsonIndex = require("./root-json-index.cjs");
 *   app.use(rootJsonIndex({ service: "my-app", description: "...",
 *     endpoints: [{ path: "/api/x", method: "POST", price: "$0.05" }],
 *     payment: { network: "eip155:8453", asset: "USDC", payTo: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f" } }));
 *
 * ESM services: const { createRequire } = await import("module");
 *               const rootJsonIndex = createRequire(import.meta.url)("./root-json-index.cjs");
 */
"use strict";

module.exports = function rootJsonIndex(opts) {
  const o = opts || {};
  const service = o.service || "unknown-service";
  const index = {
    ok: true,
    service,
    description: o.description || "",
    handshake: "root-machine-index",
    ...(o.manifestPath === null ? {} : { manifest: o.manifestPath || "/.well-known/x402.json" }),
    openapi: o.openapiPath || "/openapi.json",
    llms_txt: "/llms.txt",
    pricing: "/pricing.md",
    health: "/health",
    endpoints: o.endpoints || [],
    docs: o.docs || null,
    recovery: o.recovery || null,
    ...(o.payment ? { payment: o.payment } : {}),
    ...(o.extra || {}),
  };
  return function rootJsonIndexMiddleware(req, res, next) {
    // Root front door: GET/HEAD negotiate (browsers keep the HTML landing);
    // any other method on the root is a machine probe and gets the JSON index
    // instead of an Express 404 (dispute-forge root fix pattern, Dec 2026).
    const isRead = req.method === "GET" || req.method === "HEAD";
    // [PATH-SCOPE FIX] BEAN 2026-11-23: the root handshake belongs to the ROOT path
    // only. Without this check, any app.use() mount shadows EVERY machine GET
    // (Accept: application/json) on EVERY route — paid-route GET twins answered
    // 200 with the root index instead of the 402 quote, and the collector's
    // claims desk would serve the index to machine readers instead of claims.
    if (req.path !== "/" && req.path !== "") return next();
    const accept = String(req.headers.accept || "");
    // Machine clients send Accept: application/json. Browsers send
    // text/html first — they fall through to the HTML root untouched.
    const firstToken = accept.split(",")[0].trim();
    const wantsJson = /application\/json/.test(accept) && !/^text\/html/i.test(firstToken);
    if (isRead && !wantsJson) return next();
    res.set("Cache-Control", "public, max-age=60");
    res.json(index);
  };
};
