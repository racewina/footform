import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import fixturesRouter from "./routes/fixtures.js";
import analyzeRouter from "./routes/analyze.js";
import predictRouter from "./routes/predict.js";
import seoRouter from "./routes/seo.js";
import telegramRouter from "./routes/telegram.js";
import agentReportRouter from "./routes/agentReport.js";
import { cacheStats } from "./services/cache.js";
import { snapshotEnabled, loadSnapshot, saveSnapshot } from "./services/snapshot.js";

const app = express();

// Behind Vercel's edge/proxy in production; required so express-rate-limit can
// read the real client IP from X-Forwarded-For without throwing.
app.set("trust proxy", 1);

// Code-gated tools must NEVER land in the shared CDN cache. Vercel caches by URL,
// so once an unlocked browser (or the Telegram bot) fetched a gated URL, a public
// copy was served to anyone hitting that URL without the code. Every gated path
// is forced to private/no-store here — whatever the route sets later — so the
// gate can't be bypassed through the cache. Public pages keep their edge caching.
const GATED_PATH_RX = /^\/(?:api\/(?:blend-bets|team-2plus|corner-board|odds-generator|predict)(?:\/|$)|api\/match\/[^/]+\/event-board(?:\/|$)|predict(?:\/|$)|scan(?:\/|$))/;
app.use((req, res, next) => {
  if (!GATED_PATH_RX.test(req.path)) return next();
  const setHeader = res.setHeader.bind(res);
  res.setHeader = (name, value) => setHeader(name, String(name).toLowerCase() === "cache-control" ? "private, no-store" : value);
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

app.use(
  cors({
    // Same-origin in production (frontend + API share the Vercel domain);
    // FRONTEND_URL lets a separate dev origin connect. `true` reflects origin.
    origin: process.env.FRONTEND_URL || true,
    methods: ["GET"],
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: false })); // the /predict unlock form posts urlencoded

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: "Too many requests, slow down" },
});
app.use("/api", limiter);

// Edge-cache read-only API responses on Vercel's CDN. The heavy cross-league
// aggregations (e.g. /today across 26 leagues) take ~20s to build on a cold
// cache; caching the RESPONSE at the edge means that cost is paid once and
// shared by everyone, and stale-while-revalidate serves the cached copy
// instantly while a fresh one rebuilds in the background — so users stop hitting
// the cold path. Only successful (2xx) GETs are cached; errors are never stored.
//
// s-maxage=180 → the edge copy is "fresh" for 3 min (data revalidates often, so
//   predictions/fixtures stay current); the heavy rebuild mostly reuses already-
//   cached sub-data (team form, events, odds), so the extra revalidations are cheap.
// stale-while-revalidate=86400 → after that, the edge keeps serving the cached
//   copy for up to a day while it refreshes in the background. This is the key to
//   fast opens: a visitor after a quiet stretch gets an INSTANT stale response
//   instead of waiting for a cold function + cold cache to rebuild.
app.use("/api", (req, res, next) => {
  // /live sets its own short cache (scores must stay fresh); /health + every cron
  // trigger (warm, telegram push) are uncached (they must run, never serve a cached body).
  if (req.method !== "GET" || req.path === "/health" || req.path === "/live" || req.path.startsWith("/cron/")) return next();
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    // A partial slate (a heavy day still filling in) must not be cached at the
    // edge, or it would be served as if complete until it expired. Keep it
    // uncached so the client's refetch reaches the origin and gets more leagues.
    const ok = res.statusCode >= 200 && res.statusCode < 300 && !(body && body.partial);
    res.set(
      "Cache-Control",
      ok ? "public, s-maxage=180, stale-while-revalidate=86400" : "no-store"
    );
    return sendJson(body);
  };
  next();
});

// Persisted-snapshot layer for the two heavy cross-league aggregates. The edge
// cache handles repeat visitors, but a request that actually REACHES this origin
// (new serverless instance, a region that hasn't cached yet, or the first hit
// after a deploy wiped the edge) used to pay the full 1-2 minute rebuild. Here we
// serve the last finished slate from the persistent store instead — instantly —
// and save every freshly-built slate back for the next cold path.
//
// Runs AFTER the Cache-Control wrapper above so hits still get the right headers,
// and no-ops entirely when the store isn't configured.
const SNAPSHOT_PATHS = new Set(["/today", "/counts"]);
const SNAPSHOT_TTL = 3 * 60 * 60; // ~3h: comfortably spans the 2-hourly warm cron
app.use("/api", async (req, res, next) => {
  if (req.method !== "GET" || !SNAPSHOT_PATHS.has(req.path) || !snapshotEnabled()) return next();

  const key = `snap:${req.path}:${req.query.date || ""}:${req.query.tz || ""}`;
  const hit = await loadSnapshot(key).catch(() => null);
  if (hit) {
    res.set("X-Snapshot", "hit");
    return res.json({ ...hit, fromSnapshot: true });
  }

  // Miss: let the route build it, then persist the result for the next cold path.
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    // Persist only a COMPLETE, successful slate. A partial (heavy day still
    // filling in) is skipped so it can't be served back as the finished view;
    // per-league snapshots carry the progress until the slate completes.
    if (res.statusCode >= 200 && res.statusCode < 300 && body && !body.error && !body.partial) {
      saveSnapshot(key, body, SNAPSHOT_TTL).catch(() => {});
    }
    res.set("X-Snapshot", "miss");
    return sendJson(body);
  };
  next();
});

app.use("/api", analyzeRouter);
app.use("/api", predictRouter);
app.use("/api", fixturesRouter);
app.use("/api", telegramRouter);
app.use("/api", agentReportRouter);

// Server-rendered, crawlable SEO pages (/leagues, /league/:slug). Mounted outside
// /api so it isn't rate-limited or wrapped by the API cache middleware; it sets
// its own edge cache headers. vercel.json rewrites these paths to this function.
app.use("/", seoRouter);

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    cache: cacheStats(),
    env: process.env.NODE_ENV,
    time: new Date().toISOString(),
  });
});

// Cache-warming trigger, hit by a Vercel Cron (see vercel.json `crons`). It
// requests the heavy cross-league aggregates THROUGH the edge for the audience
// timezone(s), today through WARM_AHEAD_DAYS out (default 2) — so the edge/
// serverless caches stay hot and real users never trigger the cold cross-league
// build. Warming two days ahead means the local-midnight date rollover, and the
// weekend's heaviest slate, are already built before anyone opens them.
//
// WARM_TZS (comma-separated IANA zones) defaults to America/Toronto. Set
// CRON_SECRET in the Vercel project and the trigger requires Vercel's
// `Authorization: Bearer <CRON_SECRET>` header; without it the endpoint is open
// (harmless — it only warms caches — but setting the secret is recommended).
app.get("/api/cron/warm", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }

  const tzs = (process.env.WARM_TZS || "America/Toronto")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const host = req.headers.host || "";
  // Vercel always sets x-forwarded-proto (https in prod); fall back by host so a
  // local dev run (http://localhost) warms correctly too.
  const proto = req.headers["x-forwarded-proto"] || (host.startsWith("localhost") ? "http" : "https");
  const base = `${proto}://${host}`;
  const ymdInTz = (tz, addDays) => {
    const d = new Date(Date.now() + addDays * 86400000);
    // en-CA formats as YYYY-MM-DD; timeZone buckets to that zone's local date.
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(d);
  };

  // Warm today plus the next two days. Two-ahead matters on a Friday: the
  // weekend's heaviest slate (Sunday) is then already pre-built before anyone
  // opens it, instead of only being warmed once it becomes "tomorrow" on
  // Saturday. Safe within the function budget because each /today now returns in
  // ~45s (time-budgeted, PR #4) rather than a full cold ~110-130s build, and a
  // heavy day that comes back partial is completed by later 2-hourly runs.
  const WARM_AHEAD_DAYS = Number(process.env.WARM_AHEAD_DAYS || 2);
  const urls = [];
  for (const tz of tzs) {
    for (let addDays = 0; addDays <= WARM_AHEAD_DAYS; addDays++) {
      const q = `date=${ymdInTz(tz, addDays)}&tz=${encodeURIComponent(tz)}`;
      urls.push(`${base}/api/today?${q}`);
      urls.push(`${base}/api/counts?${q}`);
      // Generate + freeze today's Europe Strongest slate early, so it captures the
      // full upcoming European card before games kick off (not an empty evening slate).
      if (addDays === 0) urls.push(`${base}/api/europe-strongest?${q}`);
    }
  }

  // Warm SEQUENTIALLY, not concurrently. Each heavy /today build saturates the
  // upstream 450 req/min rate gate on its own, so firing them in parallel makes
  // them fight for slots and the whole cron overran maxDuration — leaving later
  // days perpetually cold. One at a time, each /today now returns in ~45s (it's
  // time-budgeted, PR #4) and the /counts calls between them are ~1s, so three
  // days finish inside the 300s function budget; a day that comes back partial
  // is finished by later runs. A per-request timeout keeps one wedged build from
  // starving the rest.
  const REQ_TIMEOUT_MS = Number(process.env.WARM_REQ_TIMEOUT_MS || 200000);
  const started = Date.now();
  const warmed = [];
  for (const u of urls) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), REQ_TIMEOUT_MS);
    try {
      const r = await fetch(u, { signal: ac.signal });
      warmed.push({ url: u, status: r.status });
    } catch {
      warmed.push({ url: u, status: "error" });
    } finally {
      clearTimeout(t);
    }
  }
  res.set("Cache-Control", "no-store");
  res.json({ warmed, ms: Date.now() - started });
});

app.use((err, req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: "Internal server error" });
});

export default app;
