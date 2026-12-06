// Persisted snapshot store — the thing that makes a COLD open instant.
//
// The in-memory cache only lives as long as one serverless instance, and the
// edge cache is per-deployment and wiped by every deploy. So the "first request
// through the door" (new instance, or right after a deploy) had to rebuild the
// whole cross-league slate — 30-60s+. This stores finished builds somewhere every
// instance can read, so any such request just reads them back instantly.
//
// Backends, in order:
//   1. A Redis REST API (Vercel KV / Upstash) when KV_REST_API_* / UPSTASH_* are set.
//   2. Otherwise Vercel's Runtime Cache (getCache from @vercel/functions) — free,
//      shared by every function instance in the region, and it SURVIVES deploys.
//      Outside Vercel it falls back to an in-process memory cache (local dev).
//
// A store failure must never break a request: every path here swallows errors and
// behaves like a miss.

import { getCache, waitUntil } from "@vercel/functions";
import { cacheGet, cacheSet } from "./cache.js";

const REST_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const REST_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const useRedis = () => Boolean(REST_URL && REST_TOKEN);

// Bump to discard every stored build at once (e.g. after a model change that must
// show immediately rather than as the old snapshots expire).
const SNAP_VERSION = process.env.SNAP_VERSION || "v1";
// Runtime Cache items are capped at 2 MB; stay under it.
const MAX_BYTES = 1_900_000;

// ---- Redis REST backend ----------------------------------------------------------
async function command(args, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(REST_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${REST_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json?.result ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// ---- Runtime Cache backend -------------------------------------------------------
let runtime = null;
const rc = () => (runtime ||= getCache({ namespace: `snap-${SNAP_VERSION}` }));

// Race a store call against a timeout, so a slow store degrades to a miss.
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(undefined), ms))]);

// Read a snapshot back. Returns the stored value, or null when missing.
export async function loadSnapshot(key) {
  try {
    if (useRedis()) {
      const raw = await command(["GET", `${SNAP_VERSION}:${key}`]);
      return raw ? JSON.parse(raw) : null;
    }
    const v = await within(rc().get(key), 2500);
    return v ?? null;
  } catch {
    return null;
  }
}

// Store a snapshot with a TTL. Fire-and-forget at the call site.
export async function saveSnapshot(key, value, ttlSeconds) {
  try {
    const body = JSON.stringify(value);
    if (body.length > MAX_BYTES) {
      console.warn(`[snapshot] skip ${key}: ${(body.length / 1e6).toFixed(1)} MB`);
      return false;
    }
    const ttl = Math.max(60, ttlSeconds | 0);
    if (useRedis()) return (await command(["SETEX", `${SNAP_VERSION}:${key}`, String(ttl), body], 8000)) !== null;
    await within(rc().set(key, JSON.parse(body), { ttl, name: key.split(":").slice(0, 2).join(":") }), 5000);
    return true;
  } catch (e) {
    console.warn(`[snapshot] save ${key}: ${e.message}`);
    return false;
  }
}

// Two-tier read: this instance's memory first, then the shared store (copied back
// into memory for the rest of its TTL). For builds every instance should share —
// frozen daily slates, graded results, league days.
export async function sharedGet(key, memTtl) {
  const mem = cacheGet(key);
  if (mem) return mem;
  const snap = await loadSnapshot(key);
  if (snap) cacheSet(key, snap, memTtl);
  return snap;
}

// Write to memory and (in the background) the shared store.
export function sharedSet(key, value, ttlSeconds) {
  cacheSet(key, value, ttlSeconds);
  saveSnapshot(key, value, ttlSeconds).catch(() => {});
}

// Remember a one-off marker in the shared store (used to run something once per
// deployment). Returns true when THIS call set it.
export async function claimOnce(key, ttlSeconds) {
  if (await loadSnapshot(key)) return false;
  await saveSnapshot(key, { at: Date.now() }, ttlSeconds);
  return true;
}

// ---- Stale-while-revalidate ------------------------------------------------------
// The FotMob pattern: a visitor should read something that's already built, never
// wait for a build. swrGet returns the stored build (memory → shared store) and,
// when it's getting old, refreshes it in the BACKGROUND (waitUntil) so the next
// visitor gets the newer one. Only a missing build — or, for strict callers, one
// older than `limitMs` — is built while the caller waits. Concurrent builds of the
// same key in one instance share a single promise.
//
// opts:
//   build()        → the value (null/undefined = nothing to store)
//   limitMs        → max age a STRICT caller accepts (number, or fn(value) → number)
//   refreshAfterMs → age past which an allowStale read triggers a background refresh
//                    (default: limitMs)
//   allowStale     → serve anything still stored (up to keepS) and refresh behind it
//   keepS / memS   → shared-store / memory lifetimes (seconds)
//   save(value)    → false to skip storing a value (e.g. a partial slate)
const inflight = new Map();
const ageOf = (v) => (v && v.savedAt ? Date.now() - v.savedAt : Infinity);
const limitOf = (opts, v) => (typeof opts.limitMs === "function" ? opts.limitMs(v) : opts.limitMs);

function swrBuild(key, opts) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const v = await opts.build();
    if (v && typeof v === "object" && (!opts.save || opts.save(v))) {
      v.savedAt = Date.now();
      cacheSet(key, v, opts.memS);
      saveSnapshot(key, v, opts.keepS).catch(() => {});
    }
    return v;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function refreshInBackground(key, opts) {
  if (inflight.has(key)) return;
  const p = swrBuild(key, opts).catch((e) => console.warn(`[swr] refresh ${key}: ${e.message}`));
  try { waitUntil(p); } catch { /* not on Vercel — the promise still runs */ }
}

async function readStored(key, memS) {
  let v = cacheGet(key);
  if (!v) {
    v = await loadSnapshot(key);
    if (v) cacheSet(key, v, memS);
  }
  return v || null;
}

// Usable stored value for this caller, scheduling a refresh when due; else null.
function usable(key, v, opts) {
  if (!v) return null;
  // A build stored before timestamps existed: of unknown age, so a visitor list may
  // still show it (refreshed behind), but a strict caller rebuilds.
  if (!v.savedAt) {
    if (!opts.allowStale) return null;
    refreshInBackground(key, opts);
    return v;
  }
  const age = ageOf(v);
  const limit = limitOf(opts, v);
  const maxAge = opts.allowStale ? Math.max(limit, opts.keepS * 1000) : limit;
  if (age > maxAge) return null;
  const refreshAt = opts.allowStale ? Math.min(opts.refreshAfterMs ?? limit, limit) : limit;
  if (age > refreshAt) refreshInBackground(key, opts);
  return v;
}

export async function swrGet(key, opts) {
  const v = usable(key, await readStored(key, opts.memS), opts);
  return v || swrBuild(key, opts);
}

// Like swrGet but never builds while the caller waits: the stored value (stale ok,
// refreshed behind it) or null — kicking off a background build when missing.
export async function swrPeek(key, opts) {
  const v = usable(key, await readStored(key, opts.memS), { ...opts, allowStale: true });
  if (!v) refreshInBackground(key, opts);
  return v;
}
