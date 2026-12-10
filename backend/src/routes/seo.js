// Server-rendered, crawlable SEO pages for search engines and AI answer engines.
//
// The app itself is a client-rendered SPA (bots see an empty shell), so these
// routes emit real HTML — a per-league page and an index hub — with the day's
// fixtures + predictions as TEXT, structured data, and internal links. They pull
// data by self-fetching the existing /api endpoints (so they reuse the same
// cache), and they're edge-cached themselves. They link into the live app; they
// are not the app.
import { Router } from "express";
import { waitUntil } from "@vercel/functions";
import { LEAGUES, LEAGUES_BY_ID } from "../data/leagues.js";

const router = Router();

const SITE = "FootForm";
// The one public address. Canonical / Open Graph / sitemap URLs always use it,
// whichever host served the request (the old *.vercel.app address redirects here).
export const SITE_URL = (process.env.SITE_URL || "https://footform.app").replace(/\/+$/, "");
// "120+" — one league count everywhere (rounded down to the ten).
export const LEAGUE_COUNT_LABEL = `${Math.floor(LEAGUES.length / 10) * 10}+`;

// slug helpers ---------------------------------------------------------------
export function slugify(s) {
  return String(s)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
// country+name keeps it unique (several leagues share a name).
export function leagueSlug(l) {
  return `${slugify(l.country)}-${slugify(l.name)}`;
}
const SLUG_TO_ID = Object.fromEntries(LEAGUES.map((l) => [leagueSlug(l), l.id]));

// Match page slug: "home-vs-away-<fixtureId>" — the trailing id is what we parse
// back out to look the fixture up.
export function matchSlug(fx) {
  return `${slugify(fx.homeTeam?.name || "home")}-vs-${slugify(fx.awayTeam?.name || "away")}-${fx.id}`;
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function baseUrl(req) {
  const host = req.headers.host || "footform.app";
  const proto = req.headers["x-forwarded-proto"] || (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

function ymdUTC(d = new Date()) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// Shared <head> + shell styling (minimal, self-contained, theme-matched).
function page({ title, description, canonical, jsonLd, body, base, noindex = false }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<link rel="canonical" href="${esc(canonical)}" />
<meta name="robots" content="${noindex ? "noindex, follow" : "index, follow"}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="${SITE}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:url" content="${esc(canonical)}" />
<meta property="og:image" content="${SITE_URL}/og-image.jpg" />
<meta name="twitter:card" content="summary_large_image" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
${jsonLd ? `<script type="application/ld+json">${jsonLd}</script>` : ""}
<style>
:root{color-scheme:dark}
body{margin:0;background:#060F1C;color:#e6edf3;font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.wrap{max-width:820px;margin:0 auto;padding:24px 20px 64px}
a{color:#2ecc71;text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;gap:8px;padding:16px 20px;border-bottom:1px solid #16222f}
header .brand{font-weight:800;font-size:20px;color:#fff}
h1{font-size:26px;margin:24px 0 6px}
.sub{color:#9fb3c8;margin:0 0 20px}
.m{background:#0c1622;border:1px solid #16222f;border-radius:12px;padding:14px 16px;margin:10px 0}
.m .t{font-weight:700;color:#fff}
.m .p{color:#9fb3c8;font-size:14px;margin-top:6px}
.m .p b{color:#e6edf3}
.cta{display:inline-block;margin:20px 0;background:#2ecc71;color:#04121f;font-weight:700;padding:10px 16px;border-radius:8px}
.grid{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.chip{background:#0c1622;border:1px solid #16222f;border-radius:8px;padding:6px 10px;font-size:14px}
.foot{color:#6b8299;font-size:12px;margin-top:32px;border-top:1px solid #16222f;padding-top:16px}
.foot nav{display:flex;flex-wrap:wrap;gap:6px 14px;margin-bottom:10px;font-size:13px}
.foot p{margin:6px 0}
.doc h2{font-size:18px;margin:26px 0 6px}.doc p,.doc li{color:#c5d3e0}.doc ul{padding-left:20px}
.ac-wrap{position:relative}
.ac{position:absolute;left:0;right:0;top:100%;margin-top:-10px;z-index:5;background:#0c1622;border:1px solid #23384d;border-radius:10px;max-height:360px;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,.45)}
.ac-row{display:flex;align-items:center;gap:10px;padding:9px 12px;color:#e6edf3;border-bottom:1px solid #16222f}
.ac-row:hover{background:#13202e;text-decoration:none}
.ac-row img{width:24px;height:24px;object-fit:contain;flex-shrink:0}
.ac-row small{display:block;color:#6b8299;font-size:12px}
.ac-msg{padding:10px 12px;color:#9fb3c8;font-size:14px}
a.m{display:block;color:inherit}
a.m:hover{border-color:#2ecc71;text-decoration:none}
</style>
</head>
<body>
<header><a class="brand" href="/">⚽ ${SITE}</a> <span style="color:#6b8299">· Football predictions</span></header>
<div class="wrap">
${body}
${siteFooter()}
</div>
<script>document.querySelectorAll("time[data-ts]").forEach(function(e){e.textContent=new Date(+e.dataset.ts*1000).toLocaleString(undefined,{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"})})</script>
</body>
</html>`;
}

// Site-wide footer: trust pages + the responsible-gambling notice. Mirrored in the
// app's sidebar (Sidebar.jsx) — keep the wording in step.
export const RG_NOTICE = "18+ only — or the legal age where you live. FootForm gives model estimates, not tips or guarantees: most bets lose. Never stake more than you can afford to lose.";
const RG_HELP = 'Need help? <a href="https://www.gamblingtherapy.org/" rel="noopener" target="_blank">GamblingTherapy.org</a> offers free, confidential support worldwide.';
function siteFooter() {
  return `<footer class="foot">
<nav><a href="/about">About</a><a href="/how-it-works">How the model works</a><a href="/terms">Terms of Use</a><a href="/privacy">Privacy Policy</a><a href="/contact">Contact</a><a href="/leagues">All leagues</a></nav>
<p>Predictions are model estimates, updated continuously and may change up to ~30 minutes before kickoff. Estimates only — not betting advice.</p>
<p>${esc(RG_NOTICE)} ${RG_HELP}</p>
</footer>`;
}

// A team-vs-team line with the model's read, as plain crawlable text, linking to
// the dedicated match page.
function fixtureLine(fx, leagueSlugStr) {
  const p = fx.prediction;
  const h = esc(fx.homeTeam?.name || "Home");
  const a = esc(fx.awayTeam?.name || "Away");
  const href = leagueSlugStr ? `/league/${leagueSlugStr}/${matchSlug(fx)}` : null;
  const title = (href ? `<a class="t" href="${href}">${h} vs ${a}</a>` : `<span class="t">${h} vs ${a}</span>`) +
    (fx.startTimestamp ? ` <span style="color:#6b8299;font-size:13px">· <time data-ts="${fx.startTimestamp}">${esc(new Date(fx.startTimestamp * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }))} UTC</time></span>` : "");
  if (!p || p.home == null) return `<div class="m">${title}</div>`;
  const m = p.markets || {};
  return `<div class="m">${title}` +
    `<div class="p">${h} win <b>${p.home}%</b> · Draw <b>${p.draw}%</b> · ${a} win <b>${p.away}%</b>` +
    (m.over15 != null ? ` · Over 1.5 <b>${m.over15}%</b>` : "") +
    (m.over25 != null ? ` · Over 2.5 <b>${m.over25}%</b>` : "") +
    (m.btts != null ? ` · Both teams to score <b>${m.btts}%</b>` : "") +
    `</div></div>`;
}

// SportsEvent JSON-LD for the day's fixtures (helps rich results + AEO).
function fixturesJsonLd(fixtures, leagueName) {
  const items = fixtures
    .filter((f) => f.homeTeam?.name && f.awayTeam?.name && f.startTimestamp)
    .slice(0, 30)
    .map((f) => ({
      "@type": "SportsEvent",
      name: `${f.homeTeam.name} vs ${f.awayTeam.name}`,
      startDate: new Date(f.startTimestamp * 1000).toISOString(),
      sport: "Soccer",
      homeTeam: { "@type": "SportsTeam", name: f.homeTeam.name },
      awayTeam: { "@type": "SportsTeam", name: f.awayTeam.name },
      superEvent: { "@type": "SportsOrganization", name: leagueName },
    }));
  if (!items.length) return null;
  return JSON.stringify({ "@context": "https://schema.org", "@type": "ItemList", itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, item: it })) });
}

// Index hub: every league, grouped by country, linking to its page. Pure static
// (from the league list), so it always has crawlable content + internal links.
router.get("/leagues", (req, res) => {
  const base = baseUrl(req);
  const byCountry = {};
  for (const l of LEAGUES) (byCountry[l.country] ||= []).push(l);
  const sections = Object.entries(byCountry)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([country, ls]) =>
      `<h2 style="font-size:18px;margin:20px 0 8px">${esc(country)}</h2><div class="grid">` +
      ls.map((l) => `<a class="chip" href="/league/${leagueSlug(l)}">${esc(l.flag)} ${esc(l.name)}</a>`).join("") +
      `</div>`
    ).join("");
  const body = `<h1>Football leagues &amp; predictions</h1>
<p class="sub">Model-based match predictions across ${LEAGUE_COUNT_LABEL} leagues worldwide. Pick a league:</p>
${sections}
<a class="cta" href="/">Open the live app →</a>`;
  res.set("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
  res.type("html").send(page({
    base,
    title: `Football leagues & predictions across ${LEAGUE_COUNT_LABEL} competitions | ${SITE}`,
    description: `Browse model-based football predictions for ${LEAGUE_COUNT_LABEL} leagues worldwide — win probability, over/under, both teams to score and more.`,
    canonical: `${SITE_URL}/leagues`,
    body,
  }));
});

// Per-league page: today's fixtures + predictions as crawlable text.
router.get("/league/:slug", async (req, res) => {
  const id = SLUG_TO_ID[req.params.slug];
  const league = id && LEAGUES_BY_ID[id];
  if (!league) return res.status(404).type("html").send(page({
    base: baseUrl(req), title: `League not found | ${SITE}`, description: "League not found.",
    canonical: `${SITE_URL}/leagues`,
    body: `<h1>League not found</h1><p><a href="/leagues">See all leagues →</a></p>`,
  }));

  const base = baseUrl(req);
  const today = ymdUTC();
  // Show the nearest upcoming match-day so the page always has real content (most
  // leagues don't play every day). /range finds the next date with fixtures; the
  // per-day /fixtures call is what carries the predictions.
  let date = today;
  let fixtures = [];
  try {
    const rangeR = await fetch(`${base}/api/fixtures/${id}/range?days=14&tz=UTC`);
    if (rangeR.ok) {
      const days = (await rangeR.json()).days || {};
      const nextDate = Object.keys(days).sort().find((d) => d >= today && (days[d] || []).length > 0);
      if (nextDate) date = nextDate;
    }
    const r = await fetch(`${base}/api/fixtures/${id}?date=${date}&tz=UTC`);
    if (r.ok) fixtures = (await r.json()).fixtures || [];
  } catch { /* render without fixtures on failure */ }

  const name = league.name;
  const when = date === today
    ? "today"
    : new Date(date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  const lines = fixtures.map((fx) => fixtureLine(fx, req.params.slug)).join("");
  const body = `<p style="color:#6b8299;font-size:13px"><a href="/leagues">All leagues</a> › ${esc(league.country)}</p>
<h1>${esc(league.flag)} ${esc(name)} predictions</h1>
<p class="sub">${esc(league.country)} · ${lines ? `fixtures ${esc(when)}` : "upcoming fixtures"} with model win probabilities, over/under 1.5 &amp; 2.5 goals and both teams to score.</p>
${lines || `<p>No ${esc(name)} matches in the next two weeks. Check the live app for the latest fixtures.</p>`}
<a class="cta" href="/matches/${esc(id)}?date=${esc(date)}">Open ${esc(name)} in the live app →</a>`;

  res.set("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
  res.type("html").send(page({
    base,
    title: `${name} predictions — today's fixtures & odds insight | ${SITE}`,
    description: `Today's ${name} (${league.country}) match predictions: win probability, over/under 1.5 & 2.5 goals, and both teams to score. Model estimates, updated continuously.`,
    canonical: `${SITE_URL}/league/${req.params.slug}`,
    jsonLd: fixturesJsonLd(fixtures, name),
    body,
  }));
});

// Per-match page: one fixture's full prediction as crawlable text + SportsEvent
// structured data. Nested under its league so it reuses the league's cached data
// (find the match's date via /range, then that day's /fixtures carries the
// prediction). This is the long-tail: a page per "home vs away prediction".
router.get("/league/:slug/:matchSlug", async (req, res) => {
  const base = baseUrl(req);
  const id = SLUG_TO_ID[req.params.slug];
  const league = id && LEAGUES_BY_ID[id];
  const fixtureId = (req.params.matchSlug.match(/(\d+)$/) || [])[1];
  const notFound = (msg) => res.status(404).type("html").send(page({
    base, title: `Match not found | ${SITE}`, description: "Match not found.",
    canonical: `${SITE_URL}/leagues`,
    body: `<h1>Match not found</h1><p>${esc(msg)}</p><p>${league ? `<a href="/league/${req.params.slug}">See ${esc(league.name)} fixtures →</a>` : `<a href="/leagues">All leagues →</a>`}</p>`,
  }));
  if (!league || !fixtureId) return notFound("This match link isn't valid.");

  let fx = null, date = null;
  try {
    const rangeR = await fetch(`${base}/api/fixtures/${id}/range?days=21&tz=UTC`);
    if (rangeR.ok) {
      const days = (await rangeR.json()).days || {};
      for (const [d, list] of Object.entries(days)) {
        if ((list || []).some((f) => String(f.id) === fixtureId)) { date = d; break; }
      }
    }
    if (date) {
      const r = await fetch(`${base}/api/fixtures/${id}?date=${date}&tz=UTC`);
      if (r.ok) fx = ((await r.json()).fixtures || []).find((f) => String(f.id) === fixtureId);
    }
  } catch { /* fall through to not-found */ }

  if (!fx) return notFound("This match may have already been played or isn't scheduled in the next few weeks.");

  const h = esc(fx.homeTeam?.name || "Home");
  const a = esc(fx.awayTeam?.name || "Away");
  const p = fx.prediction || {};
  const m = p.markets || {};
  const ko = fx.startTimestamp ? new Date(fx.startTimestamp * 1000) : null;
  // Rendered in UTC for crawlers; the page script rewrites <time data-ts> into the
  // reader's own local time.
  const koHtml = ko
    ? `<time data-ts="${fx.startTimestamp}" datetime="${ko.toISOString()}">${esc(ko.toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }))} UTC</time>`
    : "Kickoff TBC";

  const rows = [];
  if (p.home != null) rows.push(`<div class="p">Match result — ${h} <b>${p.home}%</b> · Draw <b>${p.draw}%</b> · ${a} <b>${p.away}%</b></div>`);
  if (m.over15 != null) rows.push(`<div class="p">Over 1.5 goals <b>${m.over15}%</b> · Over 2.5 goals <b>${m.over25}%</b></div>`);
  if (m.btts != null) rows.push(`<div class="p">Both teams to score <b>${m.btts}%</b></div>`);
  if (m.home1Plus != null) rows.push(`<div class="p">${h} to score <b>${m.home1Plus}%</b> (2+ <b>${m.home2Plus}%</b>) · ${a} to score <b>${m.away1Plus}%</b> (2+ <b>${m.away2Plus}%</b>)</div>`);
  if (m.expectedGoals != null) rows.push(`<div class="p">Expected goals <b>${m.expectedGoals}</b></div>`);

  const favName = p.home != null ? (p.home >= p.away && p.home >= p.draw ? h : p.away >= p.draw ? a : null) : undefined;
  const split = p.home != null ? ` — ${h} ${p.home}%, draw ${p.draw}%, ${a} ${p.away}%.` : ".";
  const lead = favName
    ? `Our model makes ${favName} favourites in this ${esc(league.name)} fixture${split}`
    : favName === null
      ? `Our model rates a draw as the most likely result in this ${esc(league.name)} fixture${split}`
      : `Model prediction for ${h} vs ${a} in the ${esc(league.name)}.`;

  const jsonLd = JSON.stringify({
    "@context": "https://schema.org", "@type": "SportsEvent",
    name: `${fx.homeTeam?.name} vs ${fx.awayTeam?.name}`,
    sport: "Soccer",
    ...(ko ? { startDate: ko.toISOString() } : {}),
    homeTeam: { "@type": "SportsTeam", name: fx.homeTeam?.name },
    awayTeam: { "@type": "SportsTeam", name: fx.awayTeam?.name },
    superEvent: { "@type": "SportsOrganization", name: league.name },
  });

  const body = `<p style="color:#6b8299;font-size:13px"><a href="/leagues">All leagues</a> › <a href="/league/${req.params.slug}">${esc(league.flag)} ${esc(league.name)}</a> › ${h} vs ${a}</p>
<h1>${h} vs ${a} prediction</h1>
<p class="sub">${esc(league.name)} · ${koHtml}</p>
<p>${lead}</p>
<div class="m">${rows.join("") || "<div class='p'>Prediction not available yet.</div>"}</div>
<a class="cta" href="/matches/${esc(id)}?date=${esc(date)}&match=${esc(fixtureId)}">Open this match in the live app →</a>`;

  res.set("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
  res.type("html").send(page({
    base,
    title: `${fx.homeTeam?.name} vs ${fx.awayTeam?.name} prediction — ${league.name} | ${SITE}`,
    description: `${fx.homeTeam?.name} vs ${fx.awayTeam?.name} (${league.name}) prediction` + (p.home != null ? `: ${fx.homeTeam?.name} win ${p.home}%, draw ${p.draw}%, ${fx.awayTeam?.name} win ${p.away}%` : "") + (m.over25 != null ? `, over 2.5 ${m.over25}%, BTTS ${m.btts}%` : "") + ". Model estimate — not betting advice.",
    canonical: `${SITE_URL}/league/${req.params.slug}/${req.params.matchSlug}`,
    jsonLd,
    body,
  }));
});

// --- Shareable VIP prediction pages -----------------------------------------
// /predict is a search box; searching resolves the fixture and lands on a unique,
// shareable /predict/<home>-vs-<away> page rendering the VIP model's most likely
// betting events with bookmaker odds. Server-rendered so links preview + load
// instantly. The engine is /api/predict (see predict.js) — the established VIP
// logic reached by team name.
// Private gate for the /predict pages — same code as the app's other tools, held
// server-side only. A correct entry sets a short-lived httpOnly cookie the server
// reads on later requests; the pages also forward the code to the (gated) engine.
const TOOLS_PASS = process.env.ODDS_GEN_PASS || "1211";
function toolsAuthed(req) {
  const c = (req.headers.cookie || "").match(/(?:^|;\s*)ff_tools=([^;]+)/);
  const fromCookie = c ? decodeURIComponent(c[1]) : "";
  return fromCookie === TOOLS_PASS || (req.get("x-odds-pass") || req.query.pass || "") === TOOLS_PASS;
}
const safeNext = (n) => (typeof n === "string" && (n.startsWith("/predict") || n.startsWith("/scan")) ? n : "/predict");
function unlockPage(req, { next, error } = {}) {
  const base = baseUrl(req);
  return page({
    base, title: `Enter access code | ${SITE}`, description: "This tool is private.",
    canonical: `${SITE_URL}/predict`,
    body: `<h1>🔒 Private</h1>
<p class="sub">This prediction tool is private. Enter the access code to continue.</p>
<form action="/predict/unlock" method="post" style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap;max-width:360px">
<input type="password" name="code" inputmode="numeric" autofocus placeholder="Access code" aria-label="Access code"
 style="flex:1;min-width:150px;background:#0c1622;border:1px solid #16222f;color:#e6edf3;border-radius:8px;padding:12px 13px;font-size:16px;letter-spacing:4px;text-align:center" />
<input type="hidden" name="next" value="${esc(safeNext(next))}" />
<button style="background:#2ecc71;color:#04121f;font-weight:700;border:none;border-radius:8px;padding:12px 20px;font-size:15px;cursor:pointer">Unlock</button>
</form>
${error ? `<p style="color:#e74c3c;font-size:13px;margin:0">${esc(error)}</p>` : ""}`,
  });
}

router.post("/predict/unlock", (req, res) => {
  const code = String(req.body?.code || "");
  const next = safeNext(req.body?.next);
  if (code === TOOLS_PASS) {
    res.cookie("ff_tools", TOOLS_PASS, { maxAge: 30 * 24 * 3600 * 1000, httpOnly: true, sameSite: "lax", path: "/" });
    return res.redirect(302, next);
  }
  res.status(401).type("html").send(unlockPage(req, { next, error: "Incorrect code." }));
});

// Search box: type 3+ letters of a team for a pick-list (→ that team's fixtures), or a
// whole fixture ("Arsenal vs Chelsea") and press Predict.
function searchForm(q = "") {
  return `<div class="ac-wrap">
<form action="/predict" method="get" style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap">
<input id="ff-q" name="q" value="${esc(q)}" autocomplete="off" placeholder="Type a team (3+ letters) or Arsenal vs Chelsea" aria-label="Team or fixture"
 style="flex:1;min-width:220px;background:#0c1622;border:1px solid #16222f;color:#e6edf3;border-radius:8px;padding:11px 13px;font-size:15px" />
<button style="background:#2ecc71;color:#04121f;font-weight:700;border:none;border-radius:8px;padding:11px 20px;font-size:15px;cursor:pointer">Predict →</button>
</form>
<div id="ff-ac" class="ac" hidden></div>
</div>
<script>(function(){
var i=document.getElementById("ff-q"),box=document.getElementById("ff-ac"),t,seq=0;
var h=function(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})};
i.addEventListener("input",function(){
  clearTimeout(t);var v=i.value.trim();
  if(v.length<3||/\s(vs?\.?|-)\s/i.test(v)){box.hidden=true;return}
  t=setTimeout(function(){
    var my=++seq;box.hidden=false;box.innerHTML='<div class="ac-msg">Searching…</div>';
    fetch("/api/predict/teams?q="+encodeURIComponent(v),{credentials:"same-origin"}).then(function(r){return r.json()}).then(function(d){
      if(my!==seq)return;
      box.innerHTML=d.teams&&d.teams.length?d.teams.map(function(x){return '<a class="ac-row" href="'+h(x.url)+'">'+(x.logo?'<img src="'+h(x.logo)+'" alt="" loading="lazy">':"")+"<span><b>"+h(x.name)+"</b><small>"+h(x.league||x.country||"")+"</small></span></a>"}).join(""):'<div class="ac-msg">No team found for “'+h(v)+'”</div>';
    }).catch(function(){if(my===seq)box.innerHTML='<div class="ac-msg">Search failed — try again</div>'});
  },220);
});
document.addEventListener("click",function(e){if(!box.contains(e.target)&&e.target!==i)box.hidden=true});
})();</script>`;
}

// Split "Arsenal vs Chelsea" / "Arsenal v Chelsea" / "Arsenal - Chelsea".
function parseFixtureQuery(q) {
  const parts = String(q).split(/\s+(?:vs?\.?|[-–—])\s+/i);
  return { home: (parts[0] || "").trim(), away: (parts[1] || "").trim() };
}

router.get("/predict", async (req, res) => {
  const base = baseUrl(req);
  if (!toolsAuthed(req)) return res.type("html").send(unlockPage(req, { next: req.originalUrl }));
  const q = String(req.query.q || "").trim();
  if (q) {
    const { home, away } = parseFixtureQuery(q);
    if (home && away) return res.redirect(302, `/predict/${slugify(home)}-vs-${slugify(away)}`);
    // Just a team name → its fixtures (best match).
    if (q.length >= 3) {
      const r = await fetch(`${base}/api/predict/teams?q=${encodeURIComponent(q)}`, { headers: { "x-odds-pass": TOOLS_PASS } }).catch(() => null);
      const best = r?.ok ? (await r.json().catch(() => ({}))).teams?.[0] : null;
      if (best?.url) return res.redirect(302, best.url);
    }
    return res.type("html").send(page({
      base, title: `Match prediction | ${SITE}`, description: "Enter a fixture to get the VIP model's most likely betting events.",
      canonical: `${SITE_URL}/predict`,
      body: `<h1>⚡ Match prediction</h1>${searchForm(q)}<p class="sub">Couldn't read that — enter a fixture like <b>Arsenal vs Chelsea</b>.</p>`,
    }));
  }
  // Build the team index in the background so the first type-ahead is instant.
  waitUntil(fetch(`${base}/api/predict/teams?q=warm`, { headers: { "x-odds-pass": TOOLS_PASS } }).catch(() => {}));
  res.set("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
  res.type("html").send(page({
    base,
    title: `Match prediction — most likely betting events for any fixture | ${SITE}`,
    description: `Enter any football fixture and get the VIP model's most likely betting events — win, goals, both teams to score and more — ranked by confidence with bookmaker odds.`,
    canonical: `${SITE_URL}/predict`,
    body: `<h1>⚡ Match prediction</h1>
<p class="sub">Type 3+ letters of a team and pick it to see its upcoming fixtures — or type a whole fixture — and get the VIP model's most likely betting events, ranked by confidence with bookmaker odds.</p>
${searchForm()}
<div class="grid">
<a class="chip" href="/predict?q=${encodeURIComponent("Arsenal vs Chelsea")}">Arsenal vs Chelsea</a>
<a class="chip" href="/predict?q=${encodeURIComponent("Real Madrid vs Barcelona")}">Real Madrid vs Barcelona</a>
<a class="chip" href="/predict?q=${encodeURIComponent("Inter vs Juventus")}">Inter vs Juventus</a>
</div>`,
  }));
});

// A team's upcoming fixtures: /predict/team/<id>-<name>. Each fixture links to its
// prediction page (/predict/<home>-vs-<away>-<fixtureId>).
router.get("/predict/team/:slug", async (req, res) => {
  const base = baseUrl(req);
  if (!toolsAuthed(req)) return res.type("html").send(unlockPage(req, { next: req.originalUrl }));
  const id = Number((req.params.slug.match(/^(\d+)/) || [])[1]);
  const fail = (msg, code = 404) => res.status(code).type("html").send(page({
    base, title: `Team fixtures | ${SITE}`, description: msg, canonical: `${SITE_URL}/predict`,
    body: `<p style="color:#6b8299;font-size:13px"><a href="/predict">← New search</a></p><h1>Team fixtures</h1>${searchForm()}<p class="sub">${esc(msg)}</p>`,
  }));
  if (!id) return fail("Pick a team from the search.");
  let data;
  try {
    const r = await fetch(`${base}/api/predict/team/${id}`, { headers: { "x-odds-pass": TOOLS_PASS } });
    data = await r.json().catch(() => ({}));
    if (!r.ok) return fail(data.error || "Couldn't load this team's fixtures.", r.status === 500 ? 500 : 404);
  } catch {
    return fail("Couldn't load this team's fixtures right now — try again shortly.", 502);
  }
  const name = data.team?.name || "Team";
  const rows = (data.fixtures || []).map((f) => {
    const when = f.kickoff ? `<time data-ts="${f.kickoff}">${esc(new Date(f.kickoff * 1000).toUTCString().slice(0, 22))} UTC</time>` : "Kickoff TBC";
    const inner = `<div class="t">${esc(f.home.name)} vs ${esc(f.away.name)}</div>
<div class="p">${when} · ${esc(f.league.flag || "")} ${esc(f.league.name || "")}${f.round ? ` · ${esc(f.round)}` : ""}${f.covered ? ' · <b style="color:#2ecc71">Prediction →</b>' : " · not a competition FootForm predicts"}</div>`;
    return f.covered ? `<a class="m" href="${esc(f.url)}">${inner}</a>` : `<div class="m" style="opacity:.6">${inner}</div>`;
  }).join("");
  res.type("html").send(page({
    base,
    title: `${name} — upcoming fixtures & predictions | ${SITE}`,
    description: `${name}'s next fixtures — pick one for the VIP model's most likely betting events with bookmaker odds.`,
    canonical: `${SITE_URL}${req.path}`,
    body: `<p style="color:#6b8299;font-size:13px"><a href="/predict">← New search</a></p>
<h1>${data.team?.logo ? `<img src="${esc(data.team.logo)}" alt="" style="width:34px;height:34px;object-fit:contain;vertical-align:-7px;margin-right:8px">` : ""}${esc(name)}</h1>
<p class="sub">Upcoming fixtures — tap one to see the prediction.</p>
${searchForm()}
${rows || "<p class='sub'>No upcoming fixtures scheduled for this team.</p>"}`,
  }));
});

router.get("/predict/:slug", async (req, res) => {
  const base = baseUrl(req);
  if (!toolsAuthed(req)) return res.type("html").send(unlockPage(req, { next: req.originalUrl }));
  // "<home>-vs-<away>" (team names → next meeting) or "<home>-vs-<away>-<fixtureId>"
  // (a fixture picked from a team's list — exact, no name lookup).
  const fixtureId = Number((req.params.slug.match(/-(\d+)$/) || [])[1]) || 0;
  const { home, away } = (() => {
    const p = req.params.slug.replace(/-\d+$/, "").split("-vs-");
    return { home: (p[0] || "").replace(/-/g, " ").trim(), away: (p[1] || "").replace(/-/g, " ").trim() };
  })();
  const backForm = (q) => searchForm(q);
  const fail = (msg, code = 404) => res.status(code).type("html").send(page({
    base, title: `Match prediction | ${SITE}`, description: msg, canonical: `${SITE_URL}/predict`,
    body: `<h1>Match prediction</h1>${backForm(home && away ? `${home} vs ${away}` : "")}<p class="sub">${esc(msg)}</p><p><a href="/predict">Try another fixture →</a></p>`,
  }));
  if (!fixtureId && (!home || !away)) return fail("Enter a fixture like 'Arsenal vs Chelsea'.");

  let data;
  try {
    const q = fixtureId ? `fixture=${fixtureId}` : `home=${encodeURIComponent(home)}&away=${encodeURIComponent(away)}`;
    const r = await fetch(`${base}/api/predict?${q}&tz=UTC`, {
      headers: { "x-odds-pass": TOOLS_PASS },
    });
    data = await r.json().catch(() => ({}));
    if (!r.ok) return fail(data.error || "Couldn't build this prediction.", r.status === 500 ? 500 : 404);
  } catch {
    return fail("Couldn't build this prediction right now — try again shortly.", 502);
  }

  const { match, events = [], recommended, analysisPath, vip } = data;
  const h = esc(match.home), a = esc(match.away);
  const ko = match.kickoff
    ? `<time data-ts="${match.kickoff}">${esc(new Date(match.kickoff * 1000).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }))} UTC</time>`
    : "Kickoff TBC";

  const odds = (e) => (e.bookOdds ? ` · book <b>@${e.bookOdds.toFixed(2)}</b>${e.bookmaker ? ` (${esc(e.bookmaker)})` : ""}` : "");
  const evRow = (e, top) => `<div class="m"${top ? ' style="border-color:#2ecc71"' : ""}>
<div class="t">${esc(e.selection)}${top ? ' <span style="color:#2ecc71;font-size:12px;font-weight:700">◆ most likely</span>' : ""}</div>
<div class="p"><b>${e.probability}%</b> confidence${odds(e)} · ${esc(e.market)}</div>
</div>`;

  const canonical = fixtureId ? `${SITE_URL}${req.path}` : `${SITE_URL}/predict/${slugify(match.home)}-vs-${slugify(match.away)}`;
  const topLine = recommended
    ? `${recommended.selection} — ${recommended.probability}%${recommended.bookOdds ? ` @${recommended.bookOdds.toFixed(2)}` : ""}`
    : "see the ranked events";

  const body = `<p style="color:#6b8299;font-size:13px"><a href="/predict">← New prediction</a></p>
<h1>${h} vs ${a}</h1>
<p class="sub">${esc(match.leagueFlag)} ${esc(match.league)} · ${ko}${vip ? "" : " · below the VIP confidence floor — showing the model's read"}</p>
${searchForm(`${match.home} vs ${match.away}`)}
<h2 style="font-size:16px;margin:20px 0 6px">Most likely events</h2>
${events.length ? events.map((e, i) => evRow(e, i === 0)).join("") : "<p class='sub'>No qualifying events for this fixture right now.</p>"}
${analysisPath ? `<a class="cta" href="${esc(analysisPath)}">Full fixture analysis →</a>` : ""}`;

  res.set("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
  res.type("html").send(page({
    base,
    title: `${match.home} vs ${match.away} — prediction & top betting events | ${SITE}`,
    description: `${match.home} vs ${match.away} (${match.league}): most likely — ${topLine}. VIP model's ranked betting events with bookmaker odds. Estimates only — not betting advice.`,
    canonical,
    body,
  }));
});

// --- Shareable 2+ Goals Scan pages ------------------------------------------
// /scan is a league picker; picking one lands on a unique, shareable
// /scan/<id>-<league> page rendering that league's "team to score 2+ goals" read:
// today's upcoming picks with bookmaker odds, plus the model's backtested hit rate
// over recent finished matches. Server-rendered so links preview + load instantly.
// The engine is /api/team-2plus/scan (see fixtures.js) — the same scanner the app
// uses. Gated by the same ff_tools cookie / code as /predict.
const scanUrl = (l) => `/scan/${l.id}-${leagueSlug(l)}`;

// Adjacent day in UTC (n = -1 / +1), as YYYY-MM-DD.
function shiftYmd(ymd, n) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return ymdUTC(dt);
}
const prettyUtc = (ymd) => {
  const [y, m, d] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
};

router.get("/scan", async (req, res) => {
  const base = baseUrl(req);
  if (!toolsAuthed(req)) return res.type("html").send(unlockPage(req, { next: req.originalUrl }));

  // Picking a league (GET form or a chip) lands on its own shareable page.
  const picked = LEAGUES_BY_ID[String(req.query.league || "").trim()];
  if (picked) return res.redirect(302, scanUrl(picked));

  const byCountry = LEAGUES.reduce((acc, l) => { (acc[l.country] ||= []).push(l); return acc; }, {});
  const options = Object.entries(byCountry)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([country, ls]) =>
      `<optgroup label="${esc(country)}">` +
      ls.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("") +
      `</optgroup>`).join("");
  const popular = ["39", "140", "135", "78", "61", "71"].map((id) => LEAGUES_BY_ID[id]).filter(Boolean);

  res.set("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
  res.type("html").send(page({
    base,
    title: `2+ goals scan — team to score 2+ picks by league | ${SITE}`,
    description: `Pick a league to see the model's "team to score 2+ goals" picks for upcoming fixtures with bookmaker odds, plus its backtested hit rate.`,
    canonical: `${SITE_URL}/scan`,
    body: `<h1>📊 2+ goals scan</h1>
<p class="sub">Pick a league to see the model's <b>team to score 2+ goals</b> picks for upcoming fixtures with bookmaker odds — plus how the pick has backtested.</p>
<form action="/scan" method="get" style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap">
<select name="league" aria-label="League" style="flex:1;min-width:220px;background:#0c1622;border:1px solid #16222f;color:#e6edf3;border-radius:8px;padding:11px 13px;font-size:15px">
<option value="">Select a league…</option>
${options}
</select>
<button style="background:#2ecc71;color:#04121f;font-weight:700;border:none;border-radius:8px;padding:11px 20px;font-size:15px;cursor:pointer">Scan →</button>
</form>
<div class="grid">
${popular.map((l) => `<a class="chip" href="${scanUrl(l)}">${esc(l.flag)} ${esc(l.name)}</a>`).join("")}
</div>`,
  }));
});

router.get("/scan/:idslug", async (req, res) => {
  const base = baseUrl(req);
  if (!toolsAuthed(req)) return res.type("html").send(unlockPage(req, { next: req.originalUrl }));

  const league = LEAGUES_BY_ID[String(parseInt(req.params.idslug, 10))];
  const fail = (msg, code = 404) => res.status(code).type("html").send(page({
    base, title: `2+ goals scan | ${SITE}`, description: msg, canonical: `${SITE_URL}/scan`,
    body: `<h1>2+ goals scan</h1><p class="sub">${esc(msg)}</p><p><a href="/scan">Pick a league →</a></p>`,
  }));
  if (!league) return fail("That league isn't covered — pick one from the list.");

  const mode = req.query.mode === "backtest" ? "backtest" : "upcoming";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date)) ? String(req.query.date) : ymdUTC();
  const within = ["1", "3", "6"].includes(String(req.query.within)) ? String(req.query.within) : "all";
  const canonical = `${SITE_URL}${scanUrl(league)}`;

  // The engine (gated) — self-fetch with the tools pass, same as /predict.
  const call = (qs) => fetch(`${base}/api/team-2plus/scan?leagues=${league.id}&${qs}`, { headers: { "x-odds-pass": TOOLS_PASS } })
    .then((r) => r.json().catch(() => ({}))).catch(() => ({}));

  let bt, up;
  try {
    [bt, up] = await Promise.all([
      call("mode=backtest&days=120&tz=UTC"),
      mode === "upcoming" ? call(`mode=upcoming&date=${date}&within=${within}&tz=UTC`) : Promise.resolve(null),
    ]);
  } catch {
    return fail("Couldn't build this scan right now — try again shortly.", 502);
  }

  const s = bt?.summary;
  const headline = s && s.total
    ? `Over the last <b>${s.total}</b> finished matches, the model's 2+ pick hit <b>${s.hitRate}%</b> (avg confidence ${s.avgProb}%).`
    : `Backtest is still warming up for this league.`;

  // Mode / date / window navigation, all as plain links (no JS needed).
  const modeTabs = `<div class="grid" style="margin:2px 0 14px">
<a class="chip" href="${scanUrl(league)}"${mode === "upcoming" ? ' style="border-color:#2ecc71;color:#2ecc71"' : ""}>Upcoming picks</a>
<a class="chip" href="${scanUrl(league)}?mode=backtest"${mode === "backtest" ? ' style="border-color:#2ecc71;color:#2ecc71"' : ""}>Backtest history</a>
</div>`;

  let main;
  if (mode === "backtest") {
    const rows = (bt?.rows || []).slice(0, 60);
    main = `<h2 style="font-size:16px;margin:20px 0 6px">Graded history — last 120 days</h2>` +
      (rows.length ? rows.map((r) => `<div class="m"${r.hit ? ' style="border-color:#2ecc71"' : ""}>
<div class="t">${esc(r.home)} ${r.homeScore}-${r.awayScore} ${esc(r.away)}</div>
<div class="p">Pick: <b>${esc(r.team)}</b> to score 2+ · ${r.prob}% · ${r.hit ? '<b style="color:#2ecc71">HIT ✓</b>' : '<span style="color:#e74c3c">miss ✗</span>'} · ${esc(prettyUtc(r.date))}</div>
</div>`).join("") : "<p class='sub'>No finished matches graded yet.</p>");
  } else {
    const rows = up?.rows || [];
    const withinLinks = ["all", "1", "3", "6"].map((w) => {
      const label = w === "all" ? "All day" : `${w}h`;
      const href = `${scanUrl(league)}?date=${date}` + (w === "all" ? "" : `&within=${w}`);
      return `<a class="chip" href="${href}"${within === w ? ' style="border-color:#2ecc71;color:#2ecc71"' : ""}>${label}</a>`;
    }).join("");
    const dateBar = `<div class="grid" style="align-items:center;margin:2px 0 12px">
<a class="chip" href="${scanUrl(league)}?date=${shiftYmd(date, -1)}${within === "all" ? "" : `&within=${within}`}">‹ Prev</a>
<span class="chip" style="border-color:#2a3a4a">${esc(prettyUtc(date))}${date === ymdUTC() ? " · Today" : ""}</span>
<a class="chip" href="${scanUrl(league)}?date=${shiftYmd(date, 1)}${within === "all" ? "" : `&within=${within}`}">Next ›</a>
</div>
<div class="grid" style="margin:0 0 14px">${withinLinks}</div>`;
    // Both teams' 2+ strength side by side; the stronger side (the pick) is marked.
    const sideLine = (name, prob, odds, book, picked) =>
      `<div class="p"${picked ? ' style="color:#e6edf3"' : ""}>${picked ? "◆ " : "&nbsp;&nbsp; "}<b>${esc(name)}</b> to score 2+ · <b>${typeof prob === "number" ? prob + "%" : "–"}</b>${odds ? ` · book <b>@${odds.toFixed(2)}</b>${book ? ` (${esc(book)})` : ""}` : ""}</div>`;
    const evRow = (r) => `<div class="m">
<div class="t">${esc(r.home)} vs ${esc(r.away)}${r.kickoff ? ` · ${new Date(r.kickoff * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC` : ""}</div>
${sideLine(r.home, r.homeProb, r.homeOdds, r.homeBook, r.side === "home")}
${sideLine(r.away, r.awayProb, r.awayOdds, r.awayBook, r.side === "away")}
</div>`;
    main = `<h2 style="font-size:16px;margin:20px 0 6px">Upcoming picks</h2>${dateBar}` +
      (rows.length ? rows.map(evRow).join("") : "<p class='sub'>No upcoming fixtures for this date/window.</p>");
  }

  const body = `<p style="color:#6b8299;font-size:13px"><a href="/scan">← All leagues</a></p>
<h1>${esc(league.flag)} ${esc(league.name)} — 2+ goals scan</h1>
<p class="sub">${headline}</p>
${modeTabs}
${main}
<a class="cta" href="/">Open in the live app →</a>`;

  res.set("Cache-Control", "public, s-maxage=600, stale-while-revalidate=86400");
  res.type("html").send(page({
    base,
    title: `${league.name} — team to score 2+ goals picks | ${SITE}`,
    description: (s && s.total ? `${league.name}: the model's 2+ goals pick has hit ${s.hitRate}% over ${s.total} recent matches. ` : "") + `Upcoming "team to score 2+ goals" picks with bookmaker odds. Estimates only — not betting advice.`,
    canonical,
    body,
  }));
});

// --- Trust pages ------------------------------------------------------------
// Plain, server-rendered pages linked from every footer (here and in the app).
// Terms / Privacy are drafts written to match what the site actually does — the
// owner should review them; they are not legal advice.
const CONTACT_EMAIL = process.env.CONTACT_EMAIL || "footform736@gmail.com";
const UPDATED = "10 December 2026";

function docPage(req, res, { path, title, description, body }) {
  res.set("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");
  res.type("html").send(page({
    base: baseUrl(req), title: `${title} | ${SITE}`, description,
    canonical: `${SITE_URL}${path}`,
    body: `<article class="doc"><h1>${esc(title)}</h1>${body}</article>`,
  }));
}

router.get("/about", (req, res) => docPage(req, res, {
  path: "/about", title: "About FootForm",
  description: `FootForm publishes model-based football predictions across ${LEAGUE_COUNT_LABEL} leagues worldwide — free, updated continuously, estimates only.`,
  body: `<p class="sub">Football fixtures and model-based predictions across ${LEAGUE_COUNT_LABEL} leagues worldwide.</p>
<p>FootForm turns fixtures, results, league tables and bookmaker prices into probabilities for every match we cover: win / draw / win, over/under goals, both teams to score, team goals, corners and player events. Everything is free to view.</p>
<p>We built it as a research tool — one place to check form, tables, head-to-heads and the model's read before a match, instead of jumping between several sites.</p>
<h2>What FootForm is not</h2>
<p>FootForm is not a bookmaker and does not take bets. Our numbers are estimates, not tips or guarantees, and they are often wrong — football is unpredictable. See <a href="/how-it-works">how the model works</a> for its limits.</p>
<p><a href="/">Open the app →</a></p>`,
}));

router.get("/how-it-works", (req, res) => docPage(req, res, {
  path: "/how-it-works", title: "How the model works",
  description: "The data FootForm uses, how its football predictions are calculated, how often they update, and their limitations.",
  body: `<p class="sub">Plain-English notes on where FootForm's numbers come from — and where they fall short.</p>
<h2>The data</h2>
<ul>
<li>Fixtures, live scores, final results, league tables and team histories from a licensed football data provider (API-Football), across ${LEAGUE_COUNT_LABEL} leagues and cups.</li>
<li>Pre-match bookmaker prices for the main markets, used both to compare against our numbers and as an input (below).</li>
</ul>
<h2>The model</h2>
<ul>
<li><b>Goal model.</b> Each team's attacking and defensive strength is estimated from its recent league matches. A Dixon–Coles adjusted Poisson model turns the two strengths into a probability for every scoreline, and every market (result, over/under, both teams to score, team goals) is read off that scoreline grid. Pre-season friendlies are excluded from form.</li>
<li><b>Team rating.</b> An Elo rating, seeded from last season and pulled back toward the average, acts as a second opinion. Early in a season we lean more on the rating; as games accumulate, current form counts for more.</li>
<li><b>Market blend.</b> Where bookmaker prices exist, the model's probabilities are blended with the margin-free market prices, which carry information a statistical model can't see (team news, injuries).</li>
<li><b>Calibration.</b> Goal markets are calibrated against thousands of finished matches, because raw model numbers were overconfident at the extremes (e.g. a "70%" that really landed about 60% of the time).</li>
</ul>
<p>No "AI" picks matches. FootForm's predictions are statistical. The Telegram bot uses an AI language model only to understand questions and put the model's own numbers into words.</p>
<h2>How often it updates</h2>
<p>Fixtures and predictions refresh continuously through the day, with a full refresh every hour. A prediction can still change up to about 30 minutes before kickoff as prices and confirmed team news move.</p>
<h2>Limitations</h2>
<ul>
<li>Probabilities are estimates. A 70% pick should lose roughly three times in ten — and over short runs it can lose far more often.</li>
<li>Lower leagues, women's and youth football, friendlies and early-season matches have less data, so the numbers there are less reliable.</li>
<li>The model doesn't read team sheets directly; late injuries, rotation and suspensions are only reflected through the bookmaker prices.</li>
<li>Bookmakers price these markets with a margin. Our own tests show that betting the model's "edges" against real bookmaker odds does not make a profit — treat FootForm as research, not a betting system.</li>
</ul>
<p>${esc(RG_NOTICE)} ${RG_HELP}</p>`,
}));

router.get("/terms", (req, res) => docPage(req, res, {
  path: "/terms", title: "Terms of Use",
  description: "The terms for using FootForm's football fixtures and predictions.",
  body: `<p class="sub">Last updated ${UPDATED}.</p>
<h2>1. Information only</h2>
<p>FootForm provides football fixtures, statistics and model-based predictions for information and entertainment. Nothing on the site or in the FootForm Telegram bot is betting, financial or professional advice, and nothing is a guarantee of any result.</p>
<h2>2. Age and local law</h2>
<p>You must be 18 or older — or the legal age for gambling where you live, if higher — to use FootForm in connection with betting. You are responsible for knowing and following the gambling laws that apply to you. FootForm does not accept bets or handle money.</p>
<h2>3. Accuracy</h2>
<p>Data comes from third-party providers and can be late, incomplete or wrong. Predictions can change before kickoff and are frequently wrong. We do not promise that the site will be available, accurate or error-free.</p>
<h2>4. Your decisions</h2>
<p>Any bet you place is your own decision and at your own risk. To the fullest extent the law allows, FootForm is not liable for any loss arising from use of the site, its predictions or the bot.</p>
<h2>5. Fair use</h2>
<p>Don't scrape the site or API at scale, try to bypass access codes or rate limits, or resell our content without permission.</p>
<h2>6. Third-party links</h2>
<p>We link to other sites (for example bookmakers' prices or support services). We are not responsible for their content.</p>
<h2>7. Changes</h2>
<p>We may update these terms; the date above shows the latest version. Continuing to use FootForm means you accept the current terms.</p>
<p>Questions: see <a href="/contact">Contact</a>.</p>`,
}));

router.get("/privacy", (req, res) => docPage(req, res, {
  path: "/privacy", title: "Privacy Policy",
  description: "What data FootForm collects and how it is used.",
  body: `<p class="sub">Last updated ${UPDATED}.</p>
<h2>No accounts</h2>
<p>FootForm has no sign-up and no user accounts. We don't ask for your name, email or payment details to use the site.</p>
<h2>What we collect</h2>
<ul>
<li><b>Anonymous usage statistics</b> through Vercel Web Analytics (pages viewed, country, device type). It doesn't use cookies and doesn't identify you personally.</li>
<li><b>Server logs</b> kept briefly by our hosting provider (Vercel), such as IP address and the page requested, for security and troubleshooting.</li>
<li><b>On your device:</b> the app may store an access-code cookie or local setting (only if you unlock a private tool) and cache files so it loads faster and works offline. You can clear these in your browser at any time.</li>
<li><b>Telegram bot:</b> if you message the FootForm bot, Telegram passes us your chat ID and messages so we can reply; a daily list you set up is kept in a pinned message in your own chat. Messages may be processed by an AI language-model provider to understand your request.</li>
</ul>
<h2>What we don't do</h2>
<p>We don't sell personal data, run advertising trackers, or build profiles of visitors.</p>
<h2>Service providers</h2>
<p>Hosting and analytics: Vercel. Football data: API-Football. Telegram bot messaging: Telegram. AI language processing for the bot: Anthropic.</p>
<h2>Your choices</h2>
<p>You can block analytics with a content blocker, clear site data in your browser, and stop or delete the bot chat in Telegram at any time. For any privacy request, see <a href="/contact">Contact</a>.</p>`,
}));

router.get("/contact", (req, res) => docPage(req, res, {
  path: "/contact", title: "Contact",
  description: "How to contact FootForm.",
  body: CONTACT_EMAIL
    ? `<p>Questions, corrections or privacy requests: <a href="mailto:${esc(CONTACT_EMAIL)}">${esc(CONTACT_EMAIL)}</a>.</p><p>We can't give personal betting advice.</p>`
    : `<p>A contact address is being set up — please check back soon.</p><p>We can't give personal betting advice.</p>`,
}));

// --- sitemap.xml ---------------------------------------------------------------
// Home, hubs, trust pages, every league page, and a match page for each covered,
// not-yet-played fixture over the next three days (that's what the match pages can
// resolve). Built from the shared all-fixtures-by-date cache; edge-cached 1h.
router.get("/sitemap.xml", async (req, res) => {
  const today = ymdUTC();
  const url = (loc, lastmod, freq = "daily", prio) =>
    `<url><loc>${esc(SITE_URL + loc)}</loc><lastmod>${lastmod}</lastmod><changefreq>${freq}</changefreq>${prio ? `<priority>${prio}</priority>` : ""}</url>`;
  const urls = [
    url("/", today, "hourly", "1.0"),
    url("/leagues", today, "daily", "0.8"),
    ...["/about", "/how-it-works", "/terms", "/privacy", "/contact"].map((p) => url(p, "2026-12-10", "monthly", "0.3")),
    ...LEAGUES.map((l) => url(`/league/${leagueSlug(l)}`, today, "daily", "0.7")),
  ];
  try {
    const { fixturesOnDateCached } = await import("./fixtures.js");
    const days = [0, 1, 2].map((n) => shiftYmd(today, n));
    const lists = await Promise.all(days.map((d) => fixturesOnDateCached(d).catch(() => [])));
    const seen = new Set();
    for (const list of lists) {
      for (const f of list || []) {
        const lg = LEAGUES_BY_ID[String(f.leagueId)];
        if (!lg || f.status !== "notstarted" || seen.has(f.id) || YOUTH_RX.test(`${f.home} ${f.away}`)) continue;
        seen.add(f.id);
        urls.push(url(`/league/${leagueSlug(lg)}/${matchSlug({ id: f.id, homeTeam: { name: f.home }, awayTeam: { name: f.away } })}`, today, "hourly", "0.6"));
      }
    }
  } catch (e) {
    console.warn(`[sitemap] fixtures: ${e.message}`);
  }
  res.set("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
});

// Youth sides ("U18", "U-21", "U23 Women") — kept out of the sitemap.
const YOUTH_RX = /\bU-?\d{2}\b/i;

// --- 404 -----------------------------------------------------------------------
// Unknown page URLs (vercel.json sends anything that isn't a file, an app view or
// another route here) get a real 404 instead of the app shell with HTTP 200.
export function notFoundPage(req, res) {
  res.status(404).type("html").send(page({
    base: baseUrl(req), title: `Page not found | ${SITE}`, description: "Page not found.",
    canonical: `${SITE_URL}/`, noindex: true,
    body: `<h1>Page not found</h1>
<p class="sub">There's nothing at <code>${esc(req.path)}</code>.</p>
<div class="grid"><a class="chip" href="/">Today's matches</a><a class="chip" href="/leagues">All leagues</a><a class="chip" href="/how-it-works">How the model works</a></div>`,
  }));
}

export default router;
