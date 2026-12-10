import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import fixturesRouter from "./routes/fixtures.js";
import analyzeRouter from "./routes/analyze.js";
import predictRouter, { warmTeamIndex } from "./routes/predict.js";
import seoRouter, { notFoundPage } from "./routes/seo.js";
import telegramRouter from "./routes/telegram.js";
import agentReportRouter from "./routes/agentReport.js";
import { cacheStats } from "./services/cache.js";
import { waitUntil } from "@vercel/functions";
import { loadSnapshot, saveSnapshot, claimOnce } from "./services/snapshot.js";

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
// The store is Vercel's Runtime Cache (services/snapshot.js), so it survives deploys.
const SNAPSHOT_PATHS = new Set(["/counts"]); // /today has its own stale-while-revalidate (routes/fixtures.js)
const SNAPSHOT_TTL = 60 * 60; // 1h — the hourly warm cron rebuilds it from the league-day snapshots
app.use("/api", async (req, res, next) => {
  if (req.method !== "GET" || !SNAPSHOT_PATHS.has(req.path)) return next();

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

// Warm everything once per deployment, right after it goes live: the first request
// any instance of a new deployment serves claims a marker in the shared store and
// kicks off the full warm in the background (in the long-running agent function),
// so the new deploy's edge cache fills before visitors find it cold.
let deployWarmChecked = false;
app.use((req, res, next) => {
  const deployId = process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA;
  if (deployWarmChecked || !process.env.VERCEL || !deployId || req.path.startsWith("/api/cron/")) return next();
  deployWarmChecked = true;
  const base = `https://${req.headers.host}`;
  waitUntil(
    claimOnce(`deploy-warm:${deployId}`, 7 * 24 * 3600)
      .then((mine) => mine && fetch(`${base}/api/cron/warm?bg=1`, {
        headers: process.env.CRON_SECRET ? { authorization: `Bearer ${process.env.CRON_SECRET}` } : {},
      }))
      .then((r) => r && console.log(`[deploy-warm] ${deployId} triggered → ${r.status}`))
      .catch((e) => console.warn(`[deploy-warm] ${e.message}`))
  );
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

// Cache warming: an hourly Vercel Cron (and once after every deploy, above) walks
// every heavy section the way a visitor would, so the shared store, the edge and
// the instances stay hot and nobody waits on a cold cross-league build. Runs in the
// 800s agent function (vercel.json rewrite). ?bg=1 answers at once and warms in the
// background (used by the post-deploy trigger).
//
// Requests carry a unique `_w` param so they skip the edge's stale copy and really
// reach the origin, and they run ONE AT A TIME — each heavy build saturates the
// upstream 450 req/min gate on its own. A day that comes back `partial` (still
// filling in under /today's time budget) is re-requested until complete.
//
// WARM_TZS (comma-separated IANA zones) defaults to America/Toronto.
const WARM_BUDGET_MS = 720000;
async function runWarm(base) {
  const tzs = (process.env.WARM_TZS || "America/Toronto").split(",").map((s) => s.trim()).filter(Boolean);
  const ymdInTz = (tz, addDays) => new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now() + addDays * 86400000));
  const hourInTz = (tz) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date()));

  const jobs = []; // [path, untilComplete]
  for (const tz of tzs) {
    const z = encodeURIComponent(tz);
    const d0 = ymdInTz(tz, 0), d1 = ymdInTz(tz, 1), dm1 = ymdInTz(tz, -1);
    jobs.push([`/api/today?date=${d0}&tz=${z}`, true], [`/api/counts?date=${d0}&tz=${z}`]);
    // Daily slates freeze when first built, so don't freeze them in the small hours
    // before the day's odds settle — from 06:00 local the warm builds them if no
    // visitor has yet. (Europe Strongest has always been generated by the warm.)
    jobs.push([`/api/europe-strongest?tz=${z}`]);
    if (hourInTz(tz) >= 6) jobs.push([`/api/vip?tz=${z}`], [`/api/accumulators?tz=${z}`]);
    jobs.push(
      [`/api/results?date=${d0}&tz=${z}`],
      [`/api/results?date=${dm1}&tz=${z}`],
      [`/api/standouts?tz=${z}&from=${d0}&days=3`, true],
      [`/api/euro-domestic?tz=${z}&from=${d0}&days=3`, true],
      [`/api/today?date=${d1}&tz=${z}`, true],
      [`/api/counts?date=${d1}&tz=${z}`],
    );
  }

  const REQ_TIMEOUT_MS = Number(process.env.WARM_REQ_TIMEOUT_MS || 200000);
  const started = Date.now();
  const warmed = [];
  for (const [path, untilComplete] of jobs) {
    for (let attempt = 0; attempt < (untilComplete ? 4 : 1); attempt++) {
      if (Date.now() - started > WARM_BUDGET_MS) { warmed.push({ path, status: "skipped (budget)" }); break; }
      const t0 = Date.now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), REQ_TIMEOUT_MS);
      let partial = false;
      try {
        const r = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}_w=${Date.now()}`, { signal: ac.signal });
        const body = await r.json().catch(() => null);
        partial = Boolean(body?.partial);
        warmed.push({ path, status: r.status, ms: Date.now() - t0, ...(partial ? { partial: true } : {}) });
      } catch {
        warmed.push({ path, status: "error", ms: Date.now() - t0 });
      } finally {
        clearTimeout(timer);
      }
      if (!partial) break;
    }
  }
  // /predict type-ahead team index (shared store, rebuilt daily) — built in-process.
  const t0 = Date.now();
  const teams = await warmTeamIndex().catch(() => "error");
  warmed.push({ path: "predict team index", status: teams, ms: Date.now() - t0 });
  const ms = Date.now() - started;
  console.log(`[warm] ${warmed.length} requests in ${ms}ms: ${warmed.map((w) => `${w.path.split("?")[0]}=${w.status}/${w.ms}`).join(" ")}`);
  return { warmed, ms };
}

app.get("/api/cron/warm", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const host = req.headers.host || "";
  // Vercel always sets x-forwarded-proto (https in prod); fall back by host so a
  // local dev run (http://localhost) warms correctly too.
  const proto = req.headers["x-forwarded-proto"] || (host.startsWith("localhost") ? "http" : "https");
  const base = `${proto}://${host}`;
  res.set("Cache-Control", "no-store");
  if (req.query.bg === "1") {
    waitUntil(runWarm(base).catch((e) => console.error(`[warm] ${e.message}`)));
    return res.status(202).json({ started: true });
  }
  res.json(await runWarm(base));
});

// Anything unmatched: JSON 404 for the API, a real HTML 404 page otherwise.
app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found" });
  notFoundPage(req, res);
});

app.use((err, req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: "Internal server error" });
});

export default app;
