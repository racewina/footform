// Public, shareable VIP prediction endpoint.
//
// Resolve two team names to their NEXT scheduled meeting and return the VIP
// builder's ranked betting events — the SAME buildVipSlips logic + floors used
// across the app, not a separate model — each with its real bookmaker price. Powers
// the crawlable /predict share pages (see seo.js). The prediction itself comes from
// analyzeMatchup (form + shared-league Elo + baselines), which is window-independent
// so it works even for fixtures weeks out; the real bookmaker odds come from the
// resolved fixture id.
import { Router } from "express";
import {
  fetchTeamByName, fetchHeadToHead, fetchFixtureOdds, fetchFixtureTeams, fetchLeagueSeason, fetchLeagueTeams, fetchTeamNextFixtures,
} from "../services/apifootball.js";
import { cacheGet, cacheSet } from "../services/cache.js";
import { CUP_RX } from "../services/chatbot.js";
import { getCache } from "@vercel/functions";
import { analyzeMatchup } from "./analyze.js";
import { buildVipSlips, goalWinCandidates } from "../services/vipbet.js";
import { bestBookOddsForLeg } from "../services/valuebets.js";
import { LEAGUES, LEAGUES_BY_ID } from "../data/leagues.js";
import { leagueSlug, matchSlug, slugify } from "./seo.js";

const router = Router();
const round2 = (x) => Math.round(x * 100) / 100;

// Private gate — same code as the app's other tools, held server-side only. The
// /predict pages forward it (header) after their cookie check; a direct caller
// must present it too. Accepts the x-odds-pass header, ?pass=, or the ff_tools
// cookie the unlock flow sets.
const TOOLS_PASS = process.env.ODDS_GEN_PASS || "1211";
function toolsAuthed(req) {
  const c = (req.headers.cookie || "").match(/(?:^|;\s*)ff_tools=([^;]+)/);
  const fromCookie = c ? decodeURIComponent(c[1]) : "";
  return fromCookie === TOOLS_PASS || (req.get("x-odds-pass") || req.query.pass || "") === TOOLS_PASS;
}

// Shape analyzeMatchup output into the fixture object the VIP builder expects.
function toFixture(result, h2h) {
  const P = result.probabilities;
  const winner = (P.home ?? 0) >= (P.away ?? 0) ? "home" : "away";
  return {
    id: h2h.fixtureId,
    homeTeam: { id: result.home.id, name: result.home.name, shortName: result.home.name, logo: result.home.logo },
    awayTeam: { id: result.away.id, name: result.away.name, shortName: result.away.name, logo: result.away.logo },
    startTimestamp: h2h.startTimestamp,
    status: "notstarted",
    prediction: {
      home: P.home, draw: P.draw, away: P.away,
      markets: { ...result.markets, win: Math.max(P.home ?? 0, P.away ?? 0), winner, expectedGoals: result.expectedGoals },
    },
  };
}

// Ranked VIP events for a fixture. Prefers the VIP builder slip (floors + overlap
// dedup); falls back to the raw candidate menu when it doesn't clear the floors, so
// there's always a read. `vip` flags which path produced the events.
function vipEvents(fx, league) {
  const slips = buildVipSlips([{ league, fixtures: [fx] }], {}, 1);
  if (slips[0]?.legs?.length) return { legs: slips[0].legs, vip: true };
  const legs = goalWinCandidates(fx)
    .filter((c) => typeof c.prob === "number" && c.prob > 0)
    .map((c) => ({ market: c.market, marketKey: c.marketKey, selection: c.selection, probability: Math.round(c.prob) }));
  return { legs, vip: false };
}

// ---- Team search + a team's fixtures (the /predict type-ahead flow) ---------------

// Every team in the leagues we cover (national teams included), built once a day from
// /teams?league=&season= — ~110 calls, so it's cached and shared by every search.
// Pseudo-countries of competitions that mix countries (UEFA, CONMEBOL, AFC, World Cup…).
const MULTI_COUNTRY = new Set(["Europe", "South America", "Asia", "International", "World", "North America", "Central America"]);
const fold = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
let indexBuild = null;
// Shared across serverless instances (Vercel runtime cache), so a fresh instance reads
// the day's index instead of spending ~2 min of API calls rebuilding it.
const sharedCache = () => getCache({ namespace: "predict" });
async function getTeamIndex() {
  const hit = cacheGet("predict:team-index");
  if (hit) return hit;
  indexBuild ||= (async () => {
    const shared = await sharedCache().get("team-index").catch(() => null);
    if (shared?.teams?.length) {
      cacheSet("predict:team-index", shared, 6 * 3600);
      return shared;
    }
    const leagues = LEAGUES.filter((l) => !l.friendly);
    const teams = {};
    const addLeague = async (l) => {
      const season = (await fetchLeagueSeason(l.id))?.seasons?.[0]?.id;
      if (!season) return;
      for (const t of await fetchLeagueTeams(l.id, season)) {
        const e = (teams[t.id] ||= { id: t.id, name: t.name, logo: t.logo, country: t.country, national: t.national, leagues: [], tier: 9 });
        // A cup says nothing about a club's level (non-league sides play the FA
        // Cup), so only leagues set the tier and lead the label.
        const cup = CUP_RX.test(l.name);
        if (!e.leagues.includes(l.name)) e.leagues.push(l.name);
        // Label = the club's own domestic league (lowest tier), not a cup or a
        // continental competition; national teams keep their competition.
        const domestic = !cup && !MULTI_COUNTRY.has(l.country);
        if (domestic && (l.tier ?? 1) < (e.homeTier ?? 99)) { e.home = l.name; e.homeTier = l.tier ?? 1; }
        if (!cup) e.tier = Math.min(e.tier, l.tier ?? 1);
      }
    };
    // Gentle on the shared 450/min API cap (3 at a time), with one retry pass for
    // leagues that were rate-limited — a cold build otherwise drops whole leagues.
    let cursor = 0;
    const retry = [];
    const worker = async () => {
      while (cursor < leagues.length) {
        const l = leagues[cursor++];
        try { await addLeague(l); } catch { retry.push(l); }
      }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
    let failed = 0;
    if (retry.length) {
      await new Promise((r) => setTimeout(r, 4000));
      for (const l of retry) { try { await addLeague(l); } catch { failed++; } }
    }
    const out = { builtAt: Date.now(), failed, teams: Object.values(teams).map((t) => ({ ...t, key: fold(t.name) })) };
    cacheSet("predict:team-index", out, failed ? 10 * 60 : 24 * 3600);
    if (!failed) await sharedCache().set("team-index", out, { ttl: 24 * 3600 }).catch((e) => console.error(`[predict] shared index: ${e.message}`));
    return out;
  })().finally(() => { indexBuild = null; });
  return indexBuild;
}

// The warm cron builds the index ahead of the first type-ahead.
export const warmTeamIndex = () => getTeamIndex().then((i) => i?.teams?.length || 0);
export const teamPath = (t) => `/predict/team/${t.id}-${slugify(t.name)}`;
export const fixturePath = (f) => `/predict/${slugify(f.home.name)}-vs-${slugify(f.away.name)}-${f.id}`;

// GET /api/predict/teams?q=ars → up to 15 teams whose name matches (3+ letters):
// name starts with it first, then a word in the name, then anywhere; top tiers first.
router.get("/predict/teams", async (req, res) => {
  if (!toolsAuthed(req)) return res.status(401).json({ error: "This tool is private." });
  const q = fold(req.query.q).replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (q.length < 3) return res.json({ q, teams: [] });
  try {
    const idx = await getTeamIndex();
    const rank = (t) => (t.key.startsWith(q) ? 0 : t.key.split(/[^a-z0-9]+/).some((w) => w.startsWith(q)) ? 1 : t.key.includes(q) ? 2 : -1);
    const teams = idx.teams
      .map((t) => ({ t, r: rank(t) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.t.tier - b.t.tier || a.t.name.localeCompare(b.t.name))
      .slice(0, 15)
      .map(({ t }) => ({ id: t.id, name: t.name, logo: t.logo, country: t.country, league: t.home || t.leagues[0], url: teamPath(t) }));
    res.json({ q, teams, indexed: idx.teams.length });
  } catch (err) {
    console.error(`[predict/teams] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/predict/team/:id → the team + its next 10 fixtures, each with its
// prediction link (covered = the competition is one FootForm predicts).
router.get("/predict/team/:id", async (req, res) => {
  if (!toolsAuthed(req)) return res.status(401).json({ error: "This tool is private." });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad team id" });
  try {
    const key = `predict:team-next:${id}`;
    let out = cacheGet(key);
    if (!out) {
      const fixtures = await fetchTeamNextFixtures(id, 10);
      const me = fixtures.map((f) => (f.home.id === id ? f.home : f.away.id === id ? f.away : null)).find(Boolean)
        || (await getTeamIndex().catch(() => null))?.teams.find((t) => t.id === id) || { id, name: null };
      out = {
        team: { id, name: me.name, logo: me.logo || null },
        fixtures: fixtures.map((f) => {
          const lg = f.leagueId && LEAGUES_BY_ID[f.leagueId];
          return { ...f, covered: Boolean(lg), league: lg ? { name: lg.name, flag: lg.flag } : { name: f.leagueName, flag: "" }, url: fixturePath(f) };
        }),
      };
      cacheSet(key, out, 30 * 60);
    }
    res.json(out);
  } catch (err) {
    console.error(`[predict/team] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/predict?fixture=ID (a fixture picked from a team's list) or
// ?home=&away= (team names → their next meeting).
router.get("/predict", async (req, res) => {
  if (!toolsAuthed(req)) return res.status(401).json({ error: "This tool is private." });
  const fixtureId = Number(req.query.fixture) || 0;
  const home = String(req.query.home || "").trim();
  const away = String(req.query.away || "").trim();
  if (!fixtureId && (!home || !away)) {
    return res.status(400).json({ error: "fixture, or home and away query params, are required." });
  }

  try {
    if (fixtureId) {
      const ft = await fetchFixtureTeams(fixtureId);
      if (!ft?.home?.id || !ft?.away?.id) return res.status(404).json({ error: "Fixture not found." });
      const league = ft.leagueId != null && LEAGUES_BY_ID[String(ft.leagueId)];
      if (!league) {
        return res.status(422).json({ error: `${ft.leagueName || "This competition"} isn't one FootForm predicts yet.`, fixture: { league: ft.leagueName, kickoff: ft.kickoff } });
      }
      const h2h = { fixtureId, startTimestamp: ft.kickoff, leagueId: String(ft.leagueId), leagueName: ft.leagueName, home: ft.home.name, away: ft.away.name };
      return res.json(await predictionFor(h2h, league, ft.home, ft.away));
    }


    const [homeTeam, awayTeam] = await Promise.all([
      fetchTeamByName(home).catch(() => null),
      fetchTeamByName(away).catch(() => null),
    ]);
    if (!homeTeam || !awayTeam) {
      return res.status(404).json({
        error: "Couldn't find one or both teams.",
        resolved: { home: homeTeam?.name || null, away: awayTeam?.name || null },
      });
    }

    const h2h = await fetchHeadToHead(homeTeam.id, awayTeam.id);
    if (!h2h?.fixtureId) {
      return res.status(404).json({
        error: "No upcoming fixture is scheduled between these teams.",
        resolved: { home: homeTeam.name, away: awayTeam.name },
      });
    }
    const league = h2h.leagueId && LEAGUES_BY_ID[h2h.leagueId];
    if (!league) {
      return res.status(422).json({
        error: "Their next meeting is in a competition this service doesn't cover yet.",
        fixture: { league: h2h.leagueName, kickoff: h2h.startTimestamp },
      });
    }

    res.json(await predictionFor(h2h, league, h2h.home, h2h.away));
  } catch (err) {
    if (err.status === 422) {
      return res.status(422).json({ error: err.message, resolved: err.resolved });
    }
    console.error(`[predict] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// The VIP read for one fixture. home/away = names or resolved teams ({ id, name, logo }).
async function predictionFor(h2h, league, home, away) {
  // Prediction for the real fixture orientation (home advantage on the true home
  // side). analyzeMatchup is window-independent, so far-out fixtures still work.
  const result = await analyzeMatchup(home, away);
  const fx = toFixture(result, h2h);

  const { legs, vip } = vipEvents(fx, league);
  const odds = await fetchFixtureOdds(h2h.fixtureId).catch(() => null);
  const winnerSide = fx.prediction.markets.winner;

  const events = legs
    .map((l) => {
      const priced = odds?.best
        ? bestBookOddsForLeg(odds.best, { marketKey: l.marketKey, selection: l.selection }, winnerSide)
        : null;
      return {
        market: l.market, selection: l.selection,
        probability: l.probability,
        bookOdds: priced ? priced.odds : null,
        bookmaker: priced ? priced.book : null,
      };
    })
    .sort((a, b) => b.probability - a.probability);

  const slug = `${slugify(fx.homeTeam.name)}-vs-${slugify(fx.awayTeam.name)}`;
  return {
    match: {
      home: fx.homeTeam.name, away: fx.awayTeam.name,
      homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo,
      league: league.name, leagueFlag: league.flag, leagueId: league.id,
      kickoff: fx.startTimestamp,
    },
    vip,
    recommended: events[0] || null,
    events,
    slug,
    sharePath: `/predict/${slug}`,
    analysisPath: `/league/${leagueSlug(league)}/${matchSlug(fx)}`,
    note: "Model estimates — not betting advice.",
  };
}

export default router;
