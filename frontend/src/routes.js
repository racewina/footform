// Shareable URLs for every in-app view. The app is a single page, but each view
// (and each league's fixtures on a given day, and a focused match) has its own
// address, so links from the SEO pages, the Telegram bot or a friend open the
// right thing — and a reload (e.g. when the service worker updates) stays put.
//
// Keep VIEW_PATHS in step with the rewrites in vercel.json: any path not listed
// there falls through to the server's 404 page.

export const VIEW_PATHS = {
  today: "/",
  live: "/live",
  ask: "/ask",
  results: "/track-record",
  safebets: "/safe-bets",
  vip: "/vip",
  "props-finder": "/props-finder",
  "odds-gen": "/odds-generator",
  "corner-gen": "/corner-generator",
  "event-gen": "/event-generator",
  "europe-strongest": "/europe-strongest",
  "euro-domestic": "/europe-domestic",
  standouts: "/standout-teams",
  "team2plus-scan": "/2plus-scan",
  "team2plus-all": "/team-2plus",
  "team2plus-eng": "/england-2plus",
  "blend-bets": "/blend-bets",
  "blend-high": "/blend-bets-high",
  "blend-england": "/england-blend",
  "blend-england-high": "/england-blend-high",
  roi: "/roi",
};
const PATH_TO_VIEW = Object.fromEntries(Object.entries(VIEW_PATHS).map(([v, p]) => [p, v]));

// Views driven by the app-wide date: their URL carries ?date= when it isn't today.
const DATED_VIEWS = new Set(["today", "odds-gen", "corner-gen", "event-gen"]);
const isLeague = (view) => /^\d+$/.test(String(view));

const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// A single match page is the view "match-<fixtureId>", at /match/<fixtureId>.
export const matchView = (id) => `match-${id}`;
export const matchIdOf = (view) => (/^match-(\d+)$/.exec(String(view)) || [])[1] || null;

export function pathFor(view, date, match) {
  const mid = matchIdOf(view);
  if (mid) return `/match/${mid}`;
  const base = VIEW_PATHS[view] ?? (isLeague(view) ? `/matches/${view}` : "/");
  const q = new URLSearchParams();
  if (date && (DATED_VIEWS.has(view) || isLeague(view)) && ymd(date) !== ymd(new Date())) q.set("date", ymd(date));
  if (match) q.set("match", String(match));
  const qs = q.toString();
  return qs ? `${base}?${qs}` : base;
}

// { view, date, match } from the address bar. Also reads the older
// /?league=<id>&date=…&match=… links already out in the wild.
export function parseLocation(loc = window.location) {
  const path = loc.pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(loc.search);
  let view = PATH_TO_VIEW[path] || null;
  const m = /^\/matches\/(\d+)$/.exec(path);
  if (m) view = m[1];
  const mm = /^\/match\/(\d+)$/.exec(path);
  if (mm) view = matchView(mm[1]);
  const legacy = q.get("league");
  if (legacy && (path === "/" || !view)) view = legacy;

  let date = null;
  const dt = q.get("date");
  if (dt && /^\d{4}-\d{2}-\d{2}$/.test(dt)) {
    const [y, mo, d] = dt.split("-").map(Number);
    date = new Date(y, mo - 1, d);
    date.setHours(0, 0, 0, 0);
  }
  const match = q.get("match") || null;
  return { view: view || "today", date, match };
}
