"use strict";
// In-memory job registry for long-running paid analyses.
//
// A real TradingAgents run takes 2-6 minutes, which exceeds typical agent HTTP
// timeouts (and the 5-minute default payment authorization window). A paid call is
// therefore accepted with 202 + job_id and the report is fetched from
// GET /api/jobs/:id (free). Jobs live in process memory: retained 2 hours, lost on
// restart. No payment data is stored here — the report and its receipt are.
const crypto = require("crypto");

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX = 500;

function createJobStore({ ttlMs = DEFAULT_TTL_MS, max = DEFAULT_MAX, now = () => Date.now() } = {}) {
  const jobs = new Map();

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [id, j] of jobs) {
      if (j.finishedAt !== null && j.finishedAt <= cutoff) jobs.delete(id);
    }
    if (jobs.size >= max) {
      // Drop the oldest FINISHED jobs first; a running job is never evicted.
      const finished = [...jobs.values()]
        .filter((j) => j.finishedAt !== null)
        .sort((a, b) => a.finishedAt - b.finishedAt);
      let excess = jobs.size - max + 1;
      for (const j of finished) {
        if (excess <= 0) break;
        jobs.delete(j.id);
        excess -= 1;
      }
    }
  }

  function create({ ticker = null, date = null } = {}) {
    prune();
    const job = {
      id: crypto.randomUUID(),
      status: "running",
      ticker: ticker === null || ticker === undefined ? null : String(ticker),
      date: date || null,
      createdAt: now(),
      finishedAt: null,
      response: null,
    };
    jobs.set(job.id, job);
    return job;
  }

  function get(id) {
    const job = jobs.get(String(id || ""));
    if (!job) return null;
    if (job.finishedAt !== null && job.finishedAt + ttlMs <= now()) {
      jobs.delete(job.id);
      return null;
    }
    return job;
  }

  function complete(id, response) {
    const job = jobs.get(id);
    if (!job) return null;
    job.status = "done";
    job.response = response;
    job.finishedAt = now();
    return job;
  }

  function fail(id, reason) {
    const job = jobs.get(id);
    if (!job) return null;
    job.status = "failed";
    job.response = {
      ok: false,
      delivered: false,
      error: "real analysis unavailable; no output delivered",
      reason: reason || "analyzer error",
    };
    job.finishedAt = now();
    return job;
  }

  function size() {
    return jobs.size;
  }

  return { create, get, complete, fail, size, ttlMs, max };
}

// Public, poll-safe view of a job. Never echoes payment headers.
function publicView(job, ttlMs = DEFAULT_TTL_MS) {
  if (!job) {
    return { ok: false, status: "unknown", error: "unknown or expired job id" };
  }
  const head = {
    job_id: job.id,
    status: job.status,
    ticker: job.ticker,
    poll_url: `/api/jobs/${job.id}`,
  };
  if (job.status === "running") {
    return {
      ...head,
      ok: true,
      retry_after_seconds: 30,
      note: "Analysis still running (real TradingAgents runs typically take 2-6 minutes). Poll poll_url; polling is free. Add Prefer: wait to the paid POST for a synchronous response instead.",
    };
  }
  const body = job.response || {};
  const tail = job.finishedAt !== null
    ? { expires_in_seconds: Math.max(0, Math.round((job.finishedAt + ttlMs - Date.now()) / 1000)) }
    : {};
  return { ...body, ...head, ...tail };
}

module.exports = { createJobStore, publicView, DEFAULT_TTL_MS, DEFAULT_MAX };
