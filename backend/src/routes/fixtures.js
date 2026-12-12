import express from "express";
import { waitUntil } from "@vercel/functions";
import { cacheGet, cacheSet, TTL } from "../services/cache.js";
import {
  fetchLeagueSeason,
  fetchScheduledEvents,
  fetchPastEvents,
  fetchTeamLastMatches,
  fetchFixtureLineups,
  fetchPlayerSeasonStats,
  fetchFixtureTeams,
  fetchTeamSquadByMinutes,
  fetchFixtureStats,
  fetchFixtureTeamStats,
  fetchFixtureOdds,
  fetchFixtureInjuries,
  fetchLiveFixtures,
  fetchFixturesByDate,
  fetchTeamByName,
  fetchHeadToHead,
  fetchStandings,
  fetchHeadToHeadEvents,
} from "../services/apifootball.js";
import { computePrediction, parseFormFromEvents, blendPrediction, leagueBaselines, FORM_HALF_LIFE_DAYS } from "../services/predictions.js";

// Recency-decay options for computePrediction: weight each team's form toward
// its most recent games, measured from the match's kickoff. `refTs` is the
// kickoff (unix seconds); a future kickoff is fine (prior games are all older).
const decayFor = (refTs) => ({ decay: { refTs, halfLifeDays: FORM_HALF_LIFE_DAYS } });
import { playerProps } from "../services/players.js";
import { foulMatchups } from "../services/positional.js";
import { teamCornerRates, computeCornerPrediction } from "../services/corners.js";
import {
  reconstructFormBefore,
  gradeMatch,
  summarizeAccuracy,
} from "../services/backtest.js";
import { buildAccumulators, buildLegPool } from "../services/accumulator.js";
import { buildVipSlips, goalWinCandidates, VIP_MIN_PROB, VIP_MAX_PROB, MARQUEE_LEAGUES, SOUTH_AMERICAN_LEAGUES, SA_FLOOR } from "../services/vipbet.js";
import { settleSlips, settleSingles, dayProfit } from "../services/roi.js";
import { buildValueBets, bestBookOddsForLeg } from "../services/valuebets.js";
import { oddsCandidates, bestInRange, oddsRangeLadder, filterByMarket } from "../services/oddsGenerator.js";
import { buildEloModel } from "../services/elo.js";
import { sharedGet, sharedSet, swrGet } from "../services/snapshot.js";
import { LEAGUES, LEAGUES_BY_ID, NO_BET_COUNTRIES, NO_BET_LEAGUES, continentFor } from "../data/leagues.js";
import { parseQuery, CHAT_MARKETS, TOP_EUROPE_IDS, CONTINENT_OF_SCOPE, CUP_RX, normText } from "../services/chatbot.js";
import { EUROPE_TOP5_IDS, EUROPE_OTHER_IDS } from "../data/botLeagues.js";
import { crossLeagueTilt, isCrossLeague, marketWeightFor } from "../services/crossLeague.js";
import { blendCandidates, buildBookAccumulator } from "../services/blend.js";

const router = express.Router();

router.get("/leagues", (req, res) => {
  res.json({ leagues: LEAGUES });
});

// Live scores across every league in ONE upstream call (/fixtures?live=all),
// cached ~25s so the whole audience polling every 30s collapses to roughly one
// upstream request per cycle. A short edge cache (set here; /live is exempt from
// the default long cache) does the same at the CDN.
router.get("/live", async (req, res) => {
  res.set("Cache-Control", "public, s-maxage=25, stale-while-revalidate=30");
  const cacheKey = "live:all";
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ live: cached, count: cached.length, fromCache: true });
  try {
    const live = await fetchLiveFixtures();
    cacheSet(cacheKey, live, 25); // seconds
    res.json({ live, count: live.length, fromCache: false });
  } catch (err) {
    console.error(`[live] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Per-league match counts for a date, so the sidebar can show how many games
// each league (and country) has that day. One upstream /fixtures?date call per
// UTC day; we pull the target day plus its neighbours so tz-shifted kickoffs are
// counted under the right local date. Only our covered leagues are counted.
router.get("/counts", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `counts:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  const shiftYmd = (ymd, days) => {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };

  try {
    const utcDates = [shiftYmd(targetDate, -1), targetDate, shiftYmd(targetDate, 1)];
    const lists = await Promise.all(utcDates.map((d) => fetchFixturesByDate(d).catch(() => [])));
    const counts = {};
    for (const fx of lists.flat()) {
      const id = String(fx.leagueId);
      if (!LEAGUES_BY_ID[id] || !fx.startTimestamp) continue;
      if (formatDate(new Date(fx.startTimestamp * 1000), tz) !== targetDate) continue;
      counts[id] = (counts[id] || 0) + 1;
    }
    const result = { date: targetDate, counts };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[counts] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

async function getCurrentSeason(tournamentId) {
  const cacheKey = `season:${tournamentId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const data = await fetchLeagueSeason(tournamentId);
  const seasons = data?.seasons || [];
  const current = seasons[0];
  if (current) cacheSet(cacheKey, current, TTL.LEAGUES);
  return current;
}

async function getTeamForm(teamId) {
  const cacheKey = `form:${teamId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const data = await fetchTeamLastMatches(teamId);
  const events = data?.events || [];
  const form = parseFormFromEvents(events, teamId);
  cacheSet(cacheKey, form, TTL.TEAM_FORM);
  return form;
}

// Batch + dedup team-form fetches for a whole matchday (Phase 2 batch fetch).
// Each team is fetched at most once; getTeamForm caches per team for 6h.
async function getFormsForTeams(teamIds) {
  const unique = [...new Set(teamIds.filter(Boolean))];
  const entries = await Promise.all(
    unique.map(async (id) => [id, await getTeamForm(id).catch(() => [])])
  );
  return Object.fromEntries(entries);
}

// Raw finished events for a team (NOT parsed to form). Backtesting needs the
// dated history so it can rebuild form as of any past kickoff.
async function getTeamEvents(teamId) {
  const cacheKey = `events:${teamId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const data = await fetchTeamLastMatches(teamId);
  const events = data?.events || [];
  cacheSet(cacheKey, events, TTL.TEAM_FORM);
  return events;
}

async function getEventsForTeams(teamIds) {
  const unique = [...new Set(teamIds.filter(Boolean))];
  const entries = await Promise.all(
    unique.map(async (id) => [id, await getTeamEvents(id).catch(() => [])])
  );
  return Object.fromEntries(entries);
}

// Whole-season events for a league, used to replay Elo. API-Football returns
// the full season in a single response, so one call suffices. We cache only the
// PLAIN events array (NodeCache useClones would corrupt anything with
// functions/Maps), so the Elo model is rebuilt cheaply from this on each call.
async function getLeaguePastEvents(leagueId, seasonId) {
  const cacheKey = `past-events:${leagueId}:${seasonId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const data = await fetchPastEvents(leagueId, seasonId, 0).catch(() => ({ events: [] }));
  const events = data.events || [];
  cacheSet(cacheKey, events, TTL.TEAM_FORM);
  return events;
}

// Build (or rebuild) the league's Elo model from its cached season events. The
// model holds functions/Maps so it is NEVER cached directly — only the plain
// events feeding it are. The O(n) replay is cheap.
// Regression of last season's final ratings toward the league mean when seeding
// the new season — 0.75 keeps most of a team's established strength while
// acknowledging squads/managers change over a summer.
const ELO_SEED_REGRESS = 0.75;
async function getLeagueElo(leagueId, seasonId) {
  const events = await getLeaguePastEvents(leagueId, seasonId);
  // Seed from LAST season's finishing ratings (regressed to the mean) so elite
  // teams enter the new season strong instead of at the cold 1500 default — this
  // is the team-quality prior that stops a thin early-season sample flipping a
  // big team to underdog. Falls back to unseeded if last season isn't available.
  let seedRatings = null;
  const prevSeasonId = Number(seasonId) - 1;
  if (Number.isFinite(prevSeasonId)) {
    const prevEvents = await getLeaguePastEvents(leagueId, prevSeasonId).catch(() => []);
    const prevFinished = (prevEvents || []).filter((e) => e.status?.type === "finished").length;
    if (prevFinished >= 30) {
      const prevElo = buildEloModel(prevEvents);
      seedRatings = new Map();
      for (const [id, r] of prevElo.teams) seedRatings.set(id, 1500 + ELO_SEED_REGRESS * (r - 1500));
    }
  }
  return buildEloModel(events, seedRatings ? { seedRatings } : undefined);
}

// Sample-size-aware form-vs-Elo blend weight: with few games this season the
// (seeded) Elo prior is more reliable than thin, noisy form, so we lean on Elo;
// as games accumulate we trust form more. Returns undefined when Elo is absent,
// leaving computePrediction on its fixed 0.5 default.
function sampleAwareFormWeight(elo, homeId, awayId, ts) {
  if (!elo?.gamesBefore) return undefined;
  const g = (elo.gamesBefore(homeId, ts) + elo.gamesBefore(awayId, ts)) / 2;
  return Math.max(0.3, Math.min(0.6, g / (g + 6)));
}

// The league's own home/away goal baselines (per-league calibration), from its
// cached season events. Cheap to recompute; reuses the same cached events as Elo.
async function getLeagueBaselines(leagueId, seasonId) {
  const events = await getLeaguePastEvents(leagueId, seasonId);
  return leagueBaselines(events);
}

// One player's summed season stats, cached per player+season (these are stable,
// so a long TTL keeps the player-props fan-out cheap). For World Cup props the
// caller passes a CLUB season; if that season has no minutes (e.g. a league
// that runs on the calendar year) we fall back to the prior season so the rate
// isn't silently zero. Resolved value is cached under the requested season key.
async function getPlayerSeasonStats(playerId, season) {
  const cacheKey = `player-stats:${playerId}:${season}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  let stat = await fetchPlayerSeasonStats(playerId, season).catch(() => null);
  if (!stat || !stat.minutes) {
    const prev = await fetchPlayerSeasonStats(playerId, season - 1).catch(() => null);
    if (prev && prev.minutes) stat = prev;
  }
  cacheSet(cacheKey, stat || null, TTL.TEAM_FORM);
  return stat;
}

// A team's most-used players when no official lineup exists yet (for a national
// team, the most-capped regulars). Returns a POOL of 16 so the caller can drop
// injured/suspended players and still field a projected XI of 11. Cached per
// team+season.
async function getProjectedXI(teamId, season) {
  const cacheKey = `squad-pool:${teamId}:${season}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  const squad = await fetchTeamSquadByMinutes(teamId, season).catch(() => []);
  const xi = squad.slice(0, 16).map((p) => ({ id: p.id, name: p.name, number: null, pos: p.pos }));
  cacheSet(cacheKey, xi, TTL.TEAM_FORM);
  return xi;
}

// The team's most recent ACTUAL starting XI — from the lineup of their last
// finished match that has one in the feed. The reliable fallback when there's no
// official lineup for THIS match yet and the current-season squad-by-minutes is
// empty (a national team at the World Cup, or a club in preseason): eleven real
// players who genuinely started, carrying the pitch grid so the positional foul
// model still applies. Cached per team. Returns null if none of the recent
// matches has a lineup.
async function getTeamLastStartXI(teamId) {
  const cacheKey = `last-xi:${teamId}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  const events = await getTeamEvents(teamId).catch(() => []);
  const recent = [...events]
    .filter((e) => e.status?.type === "finished" && e.id)
    .sort((a, b) => (b.startTimestamp ?? 0) - (a.startTimestamp ?? 0))
    .slice(0, 5); // the very latest match may predate the lineup feed; try a few back

  let out = null;
  for (const e of recent) {
    const lineups = await fetchFixtureLineups(e.id).catch(() => []);
    const side = lineups.find((l) => l.teamId === teamId);
    if (side && side.startXI?.length) {
      out = { formation: side.formation, startXI: side.startXI };
      break;
    }
  }
  cacheSet(cacheKey, out, TTL.TEAM_FORM);
  return out;
}

// Per-team corner counts for one finished fixture. Finished-match stats never
// change, so this is cached aggressively and reused across every team that
// played in the fixture and across days.
async function getFixtureStats(fixtureId) {
  const all = await getFixtureTeamStats(fixtureId).catch(() => null);
  if (!all) return null;
  const out = {};
  for (const [id, v] of Object.entries(all)) out[id] = v.corners;
  return out;
}

// Full per-team stats (corners, fouls, cards) for one finished fixture — one API
// call serves both the corner and the foul models. Finished-match stats never
// change, so they're kept in the shared runtime cache for a week.
async function getFixtureTeamStats(fixtureId) {
  const cacheKey = `fx-tstats:${fixtureId}`;
  const hit = await sharedGet(cacheKey, TTL.LEAGUES).catch(() => null); // memory → shared store
  if (hit) return hit.v;
  // A failed call throws (never cached); only a real "no stats" answer is remembered.
  const stats = await fetchFixtureTeamStats(fixtureId);
  const v = stats && Object.keys(stats).length ? stats : null;
  if (v) sharedSet(cacheKey, { v }, 7 * 24 * 3600);
  else cacheSet(cacheKey, { v: null }, 3600); // "no stats yet" — retried after an hour
  return v;
}

// A team's recent corners-for / corners-against averages, built from the corner
// totals of its last finished matches (those that actually carry stats). Reuses
// the already-cached team event history; only the per-fixture stats are new
// calls, and those are cached for a day. Cached per team for the form TTL.
async function getTeamCornerRates(teamId) {
  const cacheKey = `corner-rates:${teamId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const events = await getTeamEvents(teamId);
  const recent = [...events]
    .filter((e) => e.status?.type === "finished" && e.id)
    .sort((a, b) => (b.startTimestamp ?? 0) - (a.startTimestamp ?? 0))
    .slice(0, 8);

  const samples = [];
  for (const e of recent) {
    const isHome = e.homeTeam?.id === teamId;
    const oppId = isHome ? e.awayTeam?.id : e.homeTeam?.id;
    const stats = await getFixtureStats(e.id);
    const cf = stats?.[teamId];
    const ca = oppId != null ? stats?.[oppId] : null;
    if (cf != null && ca != null) samples.push({ for: cf, against: ca });
  }

  const rates = teamCornerRates(samples);
  cacheSet(cacheKey, rates, TTL.TEAM_FORM);
  return rates;
}

// Best-price bookmaker odds for one fixture (parsed to the markets the model
// prices). Cached per fixture for the fixtures TTL — odds drift, but a short
// cache keeps the day's value scan from re-hitting the feed for every viewer.
// Returns null (also cached) when no odds are published for the fixture.
async function getFixtureOdds(fixtureId) {
  const cacheKey = `odds:${fixtureId}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  const odds = await fetchFixtureOdds(fixtureId).catch(() => null);
  cacheSet(cacheKey, odds || null, TTL.FIXTURES);
  return odds;
}

// Injured/suspended players for a fixture, grouped by side. Cached per fixture
// for the form TTL (injury news moves slowly). Returns { home:[], away:[] } of
// players who are definitely OUT ("Missing Fixture"); doubtful players are kept
// separately under `.doubtful`.
// Raw injury rows for a fixture (with player ids), cached. Used internally to
// drop injured/suspended players from a projected XI — the injury list itself is
// NOT surfaced on fixtures, only learned from.
async function getFixtureInjuryRows(fixtureId) {
  const cacheKey = `injuries:${fixtureId}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;
  const rows = await fetchFixtureInjuries(fixtureId).catch(() => []);
  cacheSet(cacheKey, rows, TTL.TEAM_FORM);
  return rows;
}

// Player ids who are DEFINITELY out for a fixture (injured/suspended, not merely
// doubtful) — used to exclude them from the projected XI.
async function getFixtureOutIds(fixtureId) {
  const rows = await getFixtureInjuryRows(fixtureId).catch(() => []);
  return new Set(rows.filter((r) => !/quest/i.test(r.type || "")).map((r) => r.playerId));
}


// Decorate each leg of a set of slips with the best bookmaker price for its
// market, so the UI can show real odds next to the model's fair odds. Fetches
// odds once per unique fixture in the slips (cached), then maps each leg to its
// market via bestBookOddsForLeg. Legs whose market isn't in the feed (corners)
// or whose fixture has no published odds are simply left without book prices.
async function attachBookOddsToSlips(slips, leagues) {
  const fxById = {};
  for (const g of leagues || []) for (const fx of g.fixtures || []) fxById[fx.id] = fx;

  const ids = new Set();
  for (const slip of slips || []) for (const leg of slip.legs || []) ids.add(leg.matchId);

  const oddsById = {};
  for (const id of ids) {
    const o = await getFixtureOdds(id).catch(() => null);
    if (o) oddsById[id] = o;
  }

  for (const slip of slips || []) {
    for (const leg of slip.legs || []) {
      const odds = oddsById[leg.matchId];
      const fx = fxById[leg.matchId];
      if (!odds || !fx) continue;
      const best = bestBookOddsForLeg(odds.best, leg, fx.prediction?.markets?.winner);
      if (best) {
        leg.bookOdds = best.odds;
        leg.bookmaker = best.book;
      }
    }
  }
}

// Pull each starter's club-season stats and keep the lineup fields (grid/pos)
// the positional foul model needs. Sequential to respect the rate gate.
async function gatherStarters(starters, clubSeason) {
  const out = [];
  for (const pl of starters) {
    if (!pl.id) continue;
    const stat = await getPlayerSeasonStats(pl.id, clubSeason);
    const dribbles90 = stat && stat.minutes ? stat.dribbles / (stat.minutes / 90) : 0;
    out.push({
      id: pl.id,
      name: stat?.name || pl.name,
      number: pl.number ?? null,
      pos: pl.pos || stat?.pos || null,
      grid: pl.grid || null,
      photo: stat?.photo || `https://media.api-sports.io/football/players/${pl.id}.png`,
      stat,
      dribbles90,
    });
  }
  return out;
}

// Turn gathered starters into prop rows, applying any positional foul multiplier
// (keyed by player id) from foulMatchups().
function rowsFromStarters(starters, matchups = {}, sideOpt = null) {
  return starters.map((p) => {
    const m = matchups[p.id] || null;
    return {
      id: p.id,
      name: p.name,
      number: p.number,
      pos: p.pos,
      photo: p.photo,
      props: playerProps(p.stat, {
        foulMultiplier: m?.foulMultiplier,
        // Opponent-aware volume adjustment (Event Generator): the player's side
        // attack level scales shots; the opponent's attack scales GK saves.
        attackMultiplier: sideOpt?.attackMultiplier,
        savesMultiplier: sideOpt?.savesMultiplier,
        // Cross-league (UEFA/CONMEBOL) league-strength edge — goals, G+A, shots.
        strengthMultiplier: sideOpt?.strengthMultiplier,
        oppStrengthMultiplier: sideOpt?.oppStrengthMultiplier,
      }),
      // Only the opponent name ships — the multiplier/dribbles metrics that
      // reveal the model stay server-side.
      foulMatchup: m ? { opponent: m.opponent } : null,
    };
  });
}

// Format a Date as YYYY-MM-DD. When an IANA timezone is given (e.g.
// "America/New_York"), the calendar day is resolved IN THAT ZONE rather than
// in the server's local time. This matters because Vercel runs functions in
// UTC: without it, a late-evening US match (which is already past midnight UTC)
// gets bucketed onto the next day for the viewer.
function formatDate(d, tz) {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(d);
      const get = (t) => parts.find((p) => p.type === t)?.value;
      return `${get("year")}-${get("month")}-${get("day")}`;
    } catch {
      // Invalid/unknown timezone — fall through to server-local formatting.
    }
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Per-league-day persisted snapshot. The in-memory cache dies with the
// serverless instance, so on a busy day a cold /today used to rebuild EVERY
// league from scratch and overrun the function timeout — returning nothing, and
// (since only completed builds are saved) leaving nothing behind, so the next
// open restarted the same doomed build and could hang indefinitely. Persisting
// each league as it finishes means progress is never wasted: a later request
// loads the done leagues from the store instantly and only builds what's still
// missing, so a heavy day CONVERGES across a couple of quick reloads. TTL matches
// the aggregate snapshot (live scores are overlaid client-side, so a few hours
// of prediction staleness is fine).
const leagueDaySnapKey = (leagueId, date, tz) => `snap:leagueday:${leagueId}:${date}:${tz || "server"}`;

// League-day caching (services/snapshot.js swrGet): strict callers (bet slates,
// tools) accept a build up to 2h old — the same as before — while the visitor-facing
// lists (Today, Standouts, Europe → Domestic) take ANY stored build instantly and
// refresh it in the background once it's 30 min old (today) / 2h (other days).
// Builds are kept 36h so there's almost always something to show.
const leagueDayOpts = (leagueId, targetDate, tz, allowStale) => ({
  build: () => computeLeagueDay(leagueId, targetDate, tz),
  limitMs: 2 * 3600 * 1000,
  refreshAfterMs: targetDate === formatDate(new Date(), tz) ? 30 * 60 * 1000 : 2 * 3600 * 1000,
  allowStale,
  keepS: 36 * 3600,
  memS: TTL.FIXTURES,
  save: (v) => v.season != null, // a failed season lookup must not be stored as an empty day
});

// Build one league's fixtures (with form-based predictions) for a single day.
// Shared by /fixtures/:leagueId and the cross-league views. `allowStale` = serve a
// stored build of any age and refresh it in the background (visitor-facing lists).
async function buildLeagueDay(leagueId, targetDate, tz, { allowStale = false } = {}) {
  if (!LEAGUES_BY_ID[leagueId]) return null;
  const v = await swrGet(leagueDaySnapKey(leagueId, targetDate, tz), leagueDayOpts(leagueId, targetDate, tz, allowStale));
  return v ? { ...v, fromCache: !!v.savedAt } : v;
}

async function computeLeagueDay(leagueId, targetDate, tz) {
  const league = LEAGUES_BY_ID[leagueId];
  const season = await getCurrentSeason(leagueId);
  if (!season) return { league, date: targetDate, season: null, fixtures: [], fromCache: false };

  const data = await fetchScheduledEvents(leagueId, season.id);
  const allEvents = data?.events || [];

  const isTodayTarget = targetDate === formatDate(new Date(), tz);
  const LIVE_LOOKBACK_MS = 4 * 3600 * 1000; // ~a match's length + stoppage/ET
  const dayEvents = allEvents.filter((e) => {
    if (!e.startTimestamp) return false;
    if (formatDate(new Date(e.startTimestamp * 1000), tz) === targetDate) return true;
    // A late game that kicked off shortly before this day may still be in play
    // (running past midnight). Its kickoff date is "yesterday", so it would
    // otherwise vanish from today's slate. Keep recently-started, not-finished
    // matches when viewing the current day; the frontend classifies them live.
    if (!isTodayTarget) return false;
    const age = Date.now() - e.startTimestamp * 1000;
    return age > 0 && age < LIVE_LOOKBACK_MS && e.status?.type !== "finished";
  });

  const fixtures = dayEvents.map((e) => ({
    id: e.id,
    homeTeam: { id: e.homeTeam?.id, name: e.homeTeam?.name, shortName: e.homeTeam?.shortName, logo: e.homeTeam?.id ? `https://media.api-sports.io/football/teams/${e.homeTeam.id}.png` : null },
    awayTeam: { id: e.awayTeam?.id, name: e.awayTeam?.name, shortName: e.awayTeam?.shortName, logo: e.awayTeam?.id ? `https://media.api-sports.io/football/teams/${e.awayTeam.id}.png` : null },
    startTimestamp: e.startTimestamp,
    status: e.status?.type,
    homeScore: e.homeScore?.current ?? null,
    awayScore: e.awayScore?.current ?? null,
    venue: e.venue?.name || null,
    round: e.roundInfo?.round || null,
  }));

  // Attach a form-based prediction (incl. goal markets) to every fixture. We
  // reconstruct each team's form AS OF KICKOFF — not "current" form — so the
  // prediction is FROZEN: once a match kicks off, its numbers can never change,
  // and in particular a match that finishes today can't pull its own result
  // into the teams' recent form. This is the exact leak-free computation the
  // results/record views use, so a fixture reads identically before and after
  // it's played.
  const eventsMap = await getEventsForTeams(
    fixtures.flatMap((f) => [f.homeTeam.id, f.awayTeam.id])
  );
  // Season Elo ratings (second model) for the blend. Failure falls back to the
  // form-only prediction so one bad upstream never blanks the matchday.
  const elo = await getLeagueElo(leagueId, season.id).catch(() => null);
  const baselines = await getLeagueBaselines(leagueId, season.id).catch(() => null);
  // Per-fixture odds enrichment, gated to skip calls that add no value (cold-build
  // cost control): bookmakers don't price friendlies or the very lowest tiers, so
  // a call there just wastes a rate-gate slot. Skip noProps + tier ≥ 4.
  //
  // NOTE: injuries are deliberately NOT surfaced on fixtures. The model still
  // learns from them internally — getFixtureOutIds drops injured/suspended players
  // from the projected XI feeding player props — but the raw injury list is not
  // attached to the response or shown on cards.
  const wantOdds = !league.noProps && (league.tier ?? 1) < 4;
  const oddsMap = {};
  await Promise.all(
    fixtures
      .filter((f) => f.status !== "finished" && f.homeTeam.id && f.awayTeam.id)
      .map((f) => (wantOdds ? getFixtureOdds(f.id).then((o) => { oddsMap[f.id] = o; }).catch(() => {}) : null))
      .filter(Boolean)
  );
  for (const fx of fixtures) {
    if (!fx.homeTeam.id || !fx.awayTeam.id) {
      fx.prediction = null;
      continue;
    }
    const homeForm = reconstructFormBefore(eventsMap[fx.homeTeam.id] || [], fx.homeTeam.id, fx.startTimestamp);
    const awayForm = reconstructFormBefore(eventsMap[fx.awayTeam.id] || [], fx.awayTeam.id, fx.startTimestamp);
    const eloRatings = elo
      ? { home: elo.ratingBefore(fx.homeTeam.id, fx.startTimestamp), away: elo.ratingBefore(fx.awayTeam.id, fx.startTimestamp) }
      : null;
    fx.prediction = computePrediction(homeForm, awayForm, eloRatings, baselines, { ...decayFor(fx.startTimestamp), formWeight: sampleAwareFormWeight(elo, fx.homeTeam.id, fx.awayTeam.id, fx.startTimestamp), goalTilt: crossLeagueTilt(leagueId, eventsMap[fx.homeTeam.id], eventsMap[fx.awayTeam.id]) });
    // Cross-league cups (and the few leagues where our model shows no skill): the
    // bookmaker prices them far better, so lean 90% on it there (services/crossLeague.js).
    if (oddsMap[fx.id]) fx.prediction = blendPrediction(fx.prediction, oddsMap[fx.id], marketWeightFor(leagueId));
  }

  return { league, date: targetDate, season: season.name, fixtures };
}

// Build one league's FINISHED matches for a day, each graded: the model's
// prediction (rebuilt from pre-kickoff form) vs the real result. Shared by
// /results/:leagueId and the cross-league /results aggregation.
// Graded results go final once the day is over: a build saved 4h+ after the day
// ended never needs redoing; anything earlier (today, or a late game still running
// past midnight) is redone after 20 min.
const resultsOpts = (targetDate, tz, build, allowStale = false) => ({
  build,
  limitMs: (v) => (v?.savedAt && formatDate(new Date(v.savedAt - 4 * 3600 * 1000), tz) > targetDate ? Infinity : 20 * 60 * 1000),
  refreshAfterMs: 10 * 60 * 1000,
  allowStale,
  keepS: 8 * 24 * 3600,
  memS: TTL.FIXTURES,
});

async function buildLeagueResults(leagueId, targetDate, tz) {
  if (!LEAGUES_BY_ID[leagueId]) return null;
  const v = await swrGet(`results:${leagueId}:${targetDate}:${tz || "server"}`,
    { ...resultsOpts(targetDate, tz, () => computeLeagueResults(leagueId, targetDate, tz)), save: (r) => r.season != null });
  return v ? { ...v, fromCache: !!v.savedAt } : v;
}

async function computeLeagueResults(leagueId, targetDate, tz) {
  const league = LEAGUES_BY_ID[leagueId];
  const season = await getCurrentSeason(leagueId);
  if (!season) return { league, date: targetDate, season: null, matches: [], accuracy: null, fromCache: false };

  // Past matches feed (page 0 covers the most recent; page 1 for safety near
  // the boundary of a busy day).
  const [p0, p1] = await Promise.all([
    fetchPastEvents(leagueId, season.id, 0).catch(() => ({ events: [] })),
    fetchPastEvents(leagueId, season.id, 1).catch(() => ({ events: [] })),
  ]);
  const allEvents = [...(p0.events || []), ...(p1.events || [])];

  const dayEvents = allEvents.filter((e) => {
    if (!e.startTimestamp || e.status?.type !== "finished") return false;
    if (e.homeScore?.current == null || e.awayScore?.current == null) return false;
    return formatDate(new Date(e.startTimestamp * 1000), tz) === targetDate;
  });

  const eventsMap = await getEventsForTeams(
    dayEvents.flatMap((e) => [e.homeTeam?.id, e.awayTeam?.id])
  );
  // Season Elo for the blend, with leak-free pre-kickoff rating snapshots.
  const elo = await getLeagueElo(leagueId, season.id).catch(() => null);
  const baselines = await getLeagueBaselines(leagueId, season.id).catch(() => null);

  const matches = dayEvents.map((e) => {
    const homeId = e.homeTeam?.id;
    const awayId = e.awayTeam?.id;
    const homeScore = e.homeScore.current;
    const awayScore = e.awayScore.current;

    const base = {
      id: e.id,
      homeTeam: { id: homeId, name: e.homeTeam?.name, shortName: e.homeTeam?.shortName, logo: homeId ? `https://media.api-sports.io/football/teams/${homeId}.png` : null },
      awayTeam: { id: awayId, name: e.awayTeam?.name, shortName: e.awayTeam?.shortName, logo: awayId ? `https://media.api-sports.io/football/teams/${awayId}.png` : null },
      startTimestamp: e.startTimestamp,
      homeScore,
      awayScore,
      round: e.roundInfo?.round || null,
    };

    if (!homeId || !awayId) return { ...base, prediction: null, grade: null };

    const homeForm = reconstructFormBefore(eventsMap[homeId] || [], homeId, e.startTimestamp);
    const awayForm = reconstructFormBefore(eventsMap[awayId] || [], awayId, e.startTimestamp);
    const eloRatings = elo
      ? { home: elo.ratingBefore(homeId, e.startTimestamp), away: elo.ratingBefore(awayId, e.startTimestamp) }
      : null;
    const prediction = computePrediction(homeForm, awayForm, eloRatings, baselines, { ...decayFor(e.startTimestamp), formWeight: sampleAwareFormWeight(elo, homeId, awayId, e.startTimestamp), goalTilt: crossLeagueTilt(leagueId, eventsMap[homeId], eventsMap[awayId]) });
    const grade = prediction.markets
      ? gradeMatch(prediction.markets, homeScore, awayScore)
      : null;

    return { ...base, prediction, grade };
  });

  const graded = matches.filter((m) => m.grade).map((m) => m.grade);
  const accuracy = graded.length ? summarizeAccuracy(graded) : null;

  return { league, date: targetDate, season: season.name, matches, accuracy };
}

// One league's fixtures for ANY date in a single { league, season, fixtures }
// shape. Upcoming/today come from the live matchday feed; PAST dates come from
// the results engine (leak-free pre-kickoff predictions + grading) mapped into
// the same fixture shape, so the matchday UI can browse backwards through
// history and show how each call actually landed.
async function buildLeagueDayAny(leagueId, targetDate, tz, opts) {
  const today = formatDate(new Date(), tz);
  if (targetDate >= today) return buildLeagueDay(leagueId, targetDate, tz, opts);

  return resultsAsDay(await buildLeagueResults(leagueId, targetDate, tz), targetDate);
}

// A graded results build in the matchday fixture shape (finished, scored, graded).
function resultsAsDay(r, targetDate) {
  if (!r) return null;
  const fixtures = (r.matches || []).map((m) => ({
    id: m.id,
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    startTimestamp: m.startTimestamp,
    status: "finished",
    homeScore: m.homeScore,
    awayScore: m.awayScore,
    round: m.round,
    prediction: m.prediction,
    grade: m.grade, // carries per-market hit/miss so the card can show outcomes
  }));
  return { league: r.league, date: targetDate, season: r.season, fixtures, fromCache: r.fromCache };
}

// Build a league's graded finished matches across a WINDOW of days at once.
// Unlike calling buildLeagueResults per day, this fetches the league's season
// events a single time (getLeaguePastEvents is cached) and buckets matches by
// day locally, so a 14- or 30-day summary costs roughly the same upstream as a
// single day. Returns { perDay: {date -> [grades]}, grades: [all grades] }.
// Leak-free model predictions for a league's finished matches in a date window:
// each team's form and Elo exactly as they stood before kickoff. The shared core
// of the record/backtest views (buildLeagueWindow) and the calibration study.
export async function predictLeagueWindow(leagueId, dateSet, tz, { calibrate = true, ids = null } = {}) {
  const league = LEAGUES_BY_ID[leagueId];
  if (!league) return null;

  const season = await getCurrentSeason(leagueId);
  if (!season) return null;

  const events = await getLeaguePastEvents(leagueId, season.id);

  // Keep only finished, scored matches whose day falls inside the window.
  const inWindow = events.filter((e) => {
    if (!e.startTimestamp || e.status?.type !== "finished") return false;
    if (e.homeScore?.current == null || e.awayScore?.current == null) return false;
    // `ids`: predict exactly these matches (Match Centre) instead of a date window.
    return ids ? ids.has(e.id) : dateSet.has(formatDate(new Date(e.startTimestamp * 1000), tz));
  });
  if (!inWindow.length) return { league, rows: [] };

  const eventsMap = await getEventsForTeams(
    inWindow.flatMap((e) => [e.homeTeam?.id, e.awayTeam?.id])
  );
  const elo = await getLeagueElo(leagueId, season.id).catch(() => null);
  const baselines = await getLeagueBaselines(leagueId, season.id).catch(() => null);

  const rows = [];
  for (const e of inWindow) {
    const homeId = e.homeTeam?.id;
    const awayId = e.awayTeam?.id;
    if (!homeId || !awayId) continue;

    const homeForm = reconstructFormBefore(eventsMap[homeId] || [], homeId, e.startTimestamp);
    const awayForm = reconstructFormBefore(eventsMap[awayId] || [], awayId, e.startTimestamp);
    const eloRatings = elo
      ? { home: elo.ratingBefore(homeId, e.startTimestamp), away: elo.ratingBefore(awayId, e.startTimestamp) }
      : null;
    const prediction = computePrediction(homeForm, awayForm, eloRatings, baselines, { ...decayFor(e.startTimestamp), formWeight: sampleAwareFormWeight(elo, homeId, awayId, e.startTimestamp), calibrate, goalTilt: crossLeagueTilt(leagueId, eventsMap[homeId], eventsMap[awayId]) });
    if (!prediction.markets) continue;
    rows.push({
      event: e, prediction,
      homeScore: e.homeScore.current, awayScore: e.awayScore.current,
      day: formatDate(new Date(e.startTimestamp * 1000), tz),
    });
  }
  return { league, rows };
}

async function buildLeagueWindow(leagueId, dateSet, tz) {
  const r = await predictLeagueWindow(leagueId, dateSet, tz);
  if (!r) return null;
  const perDay = {};
  const grades = [];
  for (const row of r.rows) {
    const grade = gradeMatch(row.prediction.markets, row.homeScore, row.awayScore);
    (perDay[row.day] ||= []).push(grade);
    grades.push(grade);
  }
  return { perDay, grades };
}

// Like buildLeagueWindow, but buckets full graded MATCH objects (teams +
// prediction + grade) per day instead of bare grades — enough for the ROI
// tracker to rebuild that day's Safe Bets slips and single Top Picks. Still one
// season fetch per league (cached), so a 30-day window stays cheap upstream.
async function buildLeagueResultsWindow(leagueId, dateSet, tz) {
  const league = LEAGUES_BY_ID[leagueId];
  if (!league) return null;

  const season = await getCurrentSeason(leagueId);
  if (!season) return null;

  const events = await getLeaguePastEvents(leagueId, season.id);
  const inWindow = events.filter((e) => {
    if (!e.startTimestamp || e.status?.type !== "finished") return false;
    if (e.homeScore?.current == null || e.awayScore?.current == null) return false;
    if (!e.homeTeam?.id || !e.awayTeam?.id) return false;
    return dateSet.has(formatDate(new Date(e.startTimestamp * 1000), tz));
  });
  if (!inWindow.length) return { league, perDay: {} };

  const eventsMap = await getEventsForTeams(
    inWindow.flatMap((e) => [e.homeTeam?.id, e.awayTeam?.id])
  );
  const elo = await getLeagueElo(leagueId, season.id).catch(() => null);
  const baselines = await getLeagueBaselines(leagueId, season.id).catch(() => null);

  const perDay = {};
  for (const e of inWindow) {
    const homeId = e.homeTeam.id;
    const awayId = e.awayTeam.id;
    const homeForm = reconstructFormBefore(eventsMap[homeId] || [], homeId, e.startTimestamp);
    const awayForm = reconstructFormBefore(eventsMap[awayId] || [], awayId, e.startTimestamp);
    const eloRatings = elo
      ? { home: elo.ratingBefore(homeId, e.startTimestamp), away: elo.ratingBefore(awayId, e.startTimestamp) }
      : null;
    const prediction = computePrediction(homeForm, awayForm, eloRatings, baselines, { ...decayFor(e.startTimestamp), formWeight: sampleAwareFormWeight(elo, homeId, awayId, e.startTimestamp), goalTilt: crossLeagueTilt(leagueId, eventsMap[homeId], eventsMap[awayId]) });
    if (!prediction.markets) continue;
    const grade = gradeMatch(prediction.markets, e.homeScore.current, e.awayScore.current);

    const match = {
      id: e.id,
      startTimestamp: e.startTimestamp,
      homeScore: e.homeScore.current,
      awayScore: e.awayScore.current,
      homeTeam: { id: homeId, name: e.homeTeam.name, shortName: e.homeTeam.shortName, logo: `https://media.api-sports.io/football/teams/${homeId}.png` },
      awayTeam: { id: awayId, name: e.awayTeam.name, shortName: e.awayTeam.shortName, logo: `https://media.api-sports.io/football/teams/${awayId}.png` },
      prediction,
      grade,
    };
    const day = formatDate(new Date(e.startTimestamp * 1000), tz);
    (perDay[day] ||= []).push(match);
  }

  return { league, perDay };
}

// Multi-day aggregate accuracy: pool every league's graded finished matches
// over a trailing window so Brier/calibration are read off hundreds of calls
// instead of one noisy day. Also returns a per-day trend. The window ENDS
// yesterday (today's matches may be unfinished).
router.get("/results/summary", async (req, res) => {
  const tz = req.query.tz;
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 30);

  // Optional scope filter so the backtest can isolate a subset of leagues —
  // e.g. `?region=sa` for the CONMEBOL calibration check, or `?leagues=71,128`
  // for an explicit list. Unrecognised/empty scope falls back to every league.
  const region = String(req.query.region || "").toLowerCase();
  const leagueIds = String(req.query.leagues || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  let scoped = LEAGUES;
  let scope = "all";
  if (leagueIds.length) {
    const want = new Set(leagueIds);
    scoped = LEAGUES.filter((l) => want.has(l.id));
    scope = `leagues:${[...want].sort().join(",")}`;
  } else if (region === "sa" || region === "southamerica" || region === "conmebol") {
    scoped = LEAGUES.filter((l) => SOUTH_AMERICAN_LEAGUES.has(l.id));
    scope = "sa";
  }

  // Build the set of in-window day strings, ending yesterday.
  const dates = [];
  const dateSet = new Set();
  for (let i = 1; i <= days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = formatDate(d, tz);
    dates.push(key);
    dateSet.add(key);
  }
  dates.sort(); // ascending for the trend

  const cacheKey = `results-summary:${scope}:${days}:${dates[0]}:${dates[dates.length - 1]}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Sequential per-league so we stay under the upstream rate gate; each
    // league fetches its season feed once. Tag each window with its league so
    // the response can break accuracy down per competition (sample sizes matter
    // when reading a calibration table for a thin regional slate).
    const windows = [];
    for (const l of scoped) {
      const w = await buildLeagueWindow(l.id, dateSet, tz).catch((e) => {
        console.error(`[results-summary] ${l.id}: ${e.message}`);
        return null;
      });
      if (w) windows.push({ leagueId: l.id, leagueName: l.name, ...w });
    }

    const allGrades = windows.flatMap((w) => w.grades);
    const accuracy = allGrades.length ? summarizeAccuracy(allGrades) : null;

    // Per-league breakdown: match count + overall hit-rate/Brier per competition,
    // most-sampled first. Lets us see which SA leagues actually carry the signal.
    const perLeague = windows
      .filter((w) => w.grades.length)
      .map((w) => {
        const s = summarizeAccuracy(w.grades);
        return {
          leagueId: w.leagueId,
          league: w.leagueName,
          matches: w.grades.length,
          pct: s.overall.pct,
          brier: s.overall.brier,
        };
      })
      .sort((a, b) => b.matches - a.matches);

    // Per-day trend: hit-rate + Brier for each day in the window.
    const byDay = {};
    for (const w of windows) {
      for (const [day, grades] of Object.entries(w.perDay)) {
        (byDay[day] ||= []).push(...grades);
      }
    }
    const trend = dates.map((date) => {
      const grades = byDay[date] || [];
      const s = grades.length ? summarizeAccuracy(grades) : null;
      return {
        date,
        matches: grades.length,
        pct: s?.overall.pct ?? null,
        brier: s?.overall.brier ?? null,
      };
    });

    const totalMatches = allGrades.length;
    const result = { scope, window: { days, from: dates[0], to: dates[dates.length - 1] }, totalMatches, accuracy, perLeague, trend };
    cacheSet(cacheKey, result, TTL.TEAM_FORM);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[results-summary] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Betting P&L over a trailing window: rebuild each past day's Safe Bets slips and
// single Top Picks, grade them against real results, and settle at fair odds for
// an honest (conservative) ROI. Window ENDS yesterday — today may be unfinished.
router.get("/roi", async (req, res) => {
  const tz = req.query.tz;
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 30);

  const dates = [];
  for (let i = 1; i <= days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    dates.push(formatDate(d, tz));
  }
  dates.sort();

  const dateSet = new Set(dates);
  const cacheKey = `roi:${days}:${dates[0]}:${dates[dates.length - 1]}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // One season fetch per league (cached), bucketed by day. Sequential per
    // league to respect the upstream rate gate.
    const windows = [];
    for (const l of LEAGUES) {
      const w = await buildLeagueResultsWindow(l.id, dateSet, tz).catch((e) => {
        console.error(`[roi] ${l.id}: ${e.message}`);
        return null;
      });
      if (w) windows.push(w);
    }

    const allSlips = [];
    const allSingles = [];
    const perDay = {};

    // Rebuild each day's slips/singles from every league that played that day.
    for (const date of dates) {
      const leagues = windows
        .map((w) => ({ league: w.league, fixtures: w.perDay[date] || [] }))
        .filter((g) => g.fixtures.length);

      if (!leagues.length) { perDay[date] = { profit: 0, bets: 0 }; continue; }

      const slips = buildAccumulators(leagues);
      const singles = buildLegPool(leagues);
      allSlips.push(...slips);
      allSingles.push(...singles);
      perDay[date] = dayProfit(slips);
    }

    const safeBets = settleSlips(allSlips);
    const topPicks = settleSingles(allSingles);

    // Cumulative Safe Bets profit per day, for the trend line.
    let cum = 0;
    const trend = dates.map((date) => {
      const d = perDay[date] || { profit: 0, bets: 0 };
      cum = Math.round((cum + d.profit) * 100) / 100;
      return { date, profit: d.profit, cumulative: cum, bets: d.bets };
    });

    const result = {
      window: { days, from: dates[0], to: dates[dates.length - 1] },
      products: { safeBets, topPicks },
      trend,
    };
    cacheSet(cacheKey, result, TTL.TEAM_FORM);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[roi] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

router.get("/fixtures/:leagueId", async (req, res) => {
  const { leagueId } = req.params;
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  if (!LEAGUES_BY_ID[leagueId]) return res.status(404).json({ error: "League not found" });

  try {
    const result = await buildLeagueDayAny(leagueId, targetDate, tz);
    res.json(result);
  } catch (err) {
    console.error(`[fixtures] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get("/results/:leagueId", async (req, res) => {
  const { leagueId } = req.params;
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  if (!LEAGUES_BY_ID[leagueId]) return res.status(404).json({ error: "League not found" });

  try {
    const result = await buildLeagueResults(leagueId, targetDate, tz);
    res.json(result);
  } catch (err) {
    console.error(`[results] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Cross-league results/track-record view: every league's graded finished
// matches for one day, plus an aggregate accuracy across all of them.
router.get("/results", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  try {
    // Served from the stored build (refreshed in the background as games finish).
    const result = await swrGet(`results-all:${targetDate}:${tz || "server"}`,
      resultsOpts(targetDate, tz, () => computeResultsAll(targetDate, tz), true));
    res.json(result);
  } catch (err) {
    console.error(`[results-all] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

async function computeResultsAll(targetDate, tz) {
  const ids = await activeLeagueIds(targetDate, tz);
  const groups = await Promise.all(
    ids.map((id) =>
      buildLeagueResults(id, targetDate, tz).catch((e) => {
        console.error(`[results-all] ${id}: ${e.message}`);
        return null;
      })
    )
  );
  const leagues = groups
    .filter((g) => g && g.matches && g.matches.length)
    .map((g) => ({ league: g.league, season: g.season, matches: g.matches, accuracy: g.accuracy }))
    .sort((a, b) => b.matches.length - a.matches.length);
  const allGrades = leagues.flatMap((g) => g.matches.filter((m) => m.grade).map((m) => m.grade));
  const totalMatches = leagues.reduce((n, g) => n + g.matches.length, 0);
  const accuracy = allGrades.length ? summarizeAccuracy(allGrades) : null;
  return { date: targetDate, totalMatches, accuracy, leagues };
}

// Cross-league "today" view: every league's fixtures for one day, grouped by
// league and ordered by match count. Per-league failures are skipped so one
// bad upstream doesn't sink the whole page.
// Visitor-facing lists answer within this budget; whatever isn't built yet is sent
// as a plain fixture (teams, kickoff, score — from the one cheap fixtures-by-date
// call) marked predictionPending, and keeps building in the background. The client
// polls while `partial` and the predictions fill in.
const LIST_FAST_MS = Number(process.env.LIST_FAST_MS || 3500);

const bareFixture = (f) => ({
  id: f.id,
  homeTeam: { id: f.homeId, name: f.home, logo: f.homeId ? `https://media.api-sports.io/football/teams/${f.homeId}.png` : null },
  awayTeam: { id: f.awayId, name: f.away, logo: f.awayId ? `https://media.api-sports.io/football/teams/${f.awayId}.png` : null },
  startTimestamp: f.startTimestamp,
  status: f.status,
  homeScore: f.homeScore ?? null,
  awayScore: f.awayScore ?? null,
  prediction: null,
  predictionPending: true,
});

// Run `jobs` through `fn` four at a time; resolve with what finished inside
// `budgetMs`, leaving the rest running in the background (waitUntil).
async function runWithinBudget(jobs, fn, budgetMs) {
  const done = new Map(), failed = new Set();
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const j = jobs[cursor++];
      try { const v = await fn(j); if (v) done.set(j, v); else failed.add(j); }
      catch (e) { console.error(`[list] ${j}: ${e.message}`); failed.add(j); }
    }
  };
  const all = Promise.all(Array.from({ length: Math.min(4, jobs.length || 1) }, worker));
  let timer;
  const finished = await Promise.race([all.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), budgetMs); })]);
  clearTimeout(timer);
  if (!finished) { try { waitUntil(all); } catch { /* local: keeps running anyway */ } }
  return { done: new Map(done), failed: new Set(failed) };
}

// Cross-league "today" view: every league's fixtures for one day. Served from the
// stored slate (refreshed in the background every 10 min); a day never built
// before answers in seconds with the plain fixture list and fills in predictions.
router.get("/today", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  try {
    const result = await swrGet(`snap:today:${targetDate}:${tz || "server"}`, {
      build: () => buildTodaySlate(targetDate, tz),
      limitMs: 10 * 60 * 1000,
      allowStale: true,
      keepS: 36 * 3600,
      memS: TTL.FIXTURES,
      save: (v) => !v.partial, // a slate still filling in is never stored as the day
    });
    res.json(result);
  } catch (err) {
    console.error(`[today] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

async function buildTodaySlate(targetDate, tz) {
  // Only leagues with a match on the day are built (one cheap fixtures-by-date pass
  // per UTC day around it); falls back to every league if all probes fail.
  const shiftYmd = (ymd, days) => {
    const [y, mo, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };
  const utcDates = [shiftYmd(targetDate, -1), targetDate, shiftYmd(targetDate, 1)];
  const probes = await Promise.all(
    utcDates.map((d) => fixturesOnDateCached(d).then((r) => ({ ok: true, r })).catch(() => ({ ok: false, r: [] })))
  );
  const probeFx = probes.flatMap((pr) => pr.r);
  const bareByLeague = new Map();
  const seen = new Set();
  for (const f of probeFx) {
    const id = String(f.leagueId);
    if (!LEAGUES_BY_ID[id] || !f.startTimestamp || seen.has(f.id)) continue;
    if (formatDate(new Date(f.startTimestamp * 1000), tz) !== targetDate) continue;
    seen.add(f.id);
    if (!bareByLeague.has(id)) bareByLeague.set(id, []);
    bareByLeague.get(id).push(bareFixture(f));
  }
  let leaguesToBuild = LEAGUES;
  if (probes.some((pr) => pr.ok)) {
    const active = new Set(bareByLeague.keys());
    for (const f of probeFx) if (f.status === "inprogress" && LEAGUES_BY_ID[String(f.leagueId)]) active.add(String(f.leagueId));
    // Biggest slates first, so they're the ones ready inside the budget.
    leaguesToBuild = LEAGUES.filter((l) => active.has(String(l.id)))
      .sort((a, b) => (bareByLeague.get(String(b.id))?.length || 0) - (bareByLeague.get(String(a.id))?.length || 0));
  }

  const ids = leaguesToBuild.map((l) => String(l.id));
  const { done, failed } = await runWithinBudget(ids,
    (id) => buildLeagueDayAny(id, targetDate, tz, { allowStale: true }), LIST_FAST_MS);

  const leagues = [];
  let pending = 0;
  for (const l of leaguesToBuild) {
    const id = String(l.id);
    const g = done.get(id);
    if (g) {
      if (g.fixtures?.length) leagues.push({ league: { ...g.league, continent: continentFor(g.league.country) }, season: g.season, fixtures: g.fixtures });
      continue;
    }
    // Still building → pending (client polls). A league whose build failed isn't
    // pending (it would poll forever); it shows plain fixtures until a later refresh.
    if (!failed.has(id)) pending++;
    const bare = bareByLeague.get(id);
    if (bare?.length) leagues.push({ league: { ...l, continent: continentFor(l.country) }, season: null, fixtures: bare });
  }
  leagues.sort((a, b) => b.fixtures.length - a.fixtures.length);
  const totalMatches = leagues.reduce((n, g) => n + g.fixtures.length, 0);
  return { date: targetDate, totalMatches, leagues, partial: pending > 0, pending };
}

// ---- Europe → Domestic ------------------------------------------------------------
//
// Domestic LEAGUE matches of clubs playing in the Champions, Europa or Conference
// League, paged in date windows (from + days, like Standout Teams). A club's league
// match is listed when it has a European game within EURO_NEAR_DAYS of it — before
// (the turnaround: days of rest) or after (the next European game: days until it).
// Same fixture cards, predictions and markets as Today's Matches; each fixture carries
// `euro.home` / `euro.away` = { prev, next } for the card's tags.
//
// Fixture discovery is one fixtures-by-date call per day (the window ± EURO_NEAR_DAYS,
// cached 10 min each); predictions come from the regular per-league day builds, built
// progressively under a time budget like /today (partial → the client polls).
const UEFA_COMPS = { "2": "UCL", "3": "UEL", "848": "UECL" };
const NON_DOMESTIC = new Set(["2", "3", "848", "13", "11", "17", "18", "772", "1", "10", "667", "4", "5", "531", "15"]);
const EURO_NEAR_DAYS = 7;

// One day's worldwide fixture list (cheap, but a window needs up to ~17 of them):
// shared across instances, served stale and refreshed behind after 10 min.
async function fixturesOnDateCached(date) {
  const v = await swrGet(`fbd:${date}`, {
    build: async () => ({ list: await fetchFixturesByDate(date) }),
    limitMs: 10 * 60 * 1000,
    allowStale: true,
    keepS: 2 * 24 * 3600,
    memS: 10 * 60,
  });
  return v.list;
}

// Build the league-days that the `wanted` fixtures (Map id → { leagueId,
// startTimestamp }) fall on and return just those fixtures, grouped by league like
// /today, each extended with `decorate(fx)`. Progressive under a time budget like
// /today: league-days not reached in time count as `pending` (→ partial, the client
// polls) and are served from the store/cache on the next request.
// Windowed sections (Standout Teams, Europe → Domestic) page back up to this far.
const WINDOW_HISTORY_DAYS = 90;
function windowFromQuery(q, tz) {
  const today = formatDate(new Date(), tz);
  const [y, mo, d] = today.split("-").map(Number);
  const floor = new Date(Date.UTC(y, mo - 1, d - WINDOW_HISTORY_DAYS)).toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q || "") && q >= floor ? q : today;
  return { from, today };
}
// A window that ended before today is history: final, so it can be kept a day.
const windowTtl = (to, today) => (to < today ? 24 * 3600 : TTL.FIXTURES);

// How the featured sides did in a window's finished games: W-D-L (for the sides
// `isFeatured` picks), plus the model's match-winner hit rate on those games.
function windowRecord(leagues, isFeatured) {
  const rec = { played: 0, W: 0, D: 0, L: 0, winnerHits: 0, winnerTotal: 0 };
  for (const g of leagues) {
    for (const fx of g.fixtures) {
      if (fx.status !== "finished" || fx.homeScore == null || fx.awayScore == null) continue;
      rec.played++;
      for (const side of ["home", "away"]) {
        if (!isFeatured(fx, side)) continue;
        const [f, a] = side === "home" ? [fx.homeScore, fx.awayScore] : [fx.awayScore, fx.homeScore];
        rec[f > a ? "W" : f === a ? "D" : "L"]++;
      }
      const w = fx.grade?.grades?.winner;
      if (w) { rec.winnerTotal++; if (w.hit) rec.winnerHits++; }
    }
  }
  return rec.played ? rec : null;
}

async function buildPickedFixtures(wanted, tz, decorate) {
  const localDate = (f) => formatDate(new Date(f.startTimestamp * 1000), tz);
  const jobOf = (f) => `${f.leagueId}|${localDate(f)}`;
  const jobs = [...new Set([...wanted.values()].map(jobOf))];
  const { done, failed } = await runWithinBudget(jobs, (k) => {
    const [lid, d] = k.split("|");
    return buildLeagueDayAny(lid, d, tz, { allowStale: true });
  }, LIST_FAST_MS);

  const groups = new Map(); // leagueId -> { league, season, fixtures }
  const add = (lid, league, season, fx) => {
    if (!groups.has(lid)) groups.set(lid, { league: { ...league, continent: continentFor(league.country) }, season, fixtures: [] });
    groups.get(lid).fixtures.push({ ...fx, ...decorate(fx) });
  };
  for (const k of jobs) {
    const [lid] = k.split("|");
    const g = done.get(k);
    if (g) {
      for (const fx of g.fixtures || []) if (wanted.has(String(fx.id))) add(lid, g.league, g.season, fx);
      continue;
    }
    // Not built yet: plain fixtures now, predictions on the client's next poll.
    for (const f of wanted.values()) if (jobOf(f) === k) add(lid, LEAGUES_BY_ID[lid], null, bareFixture(f));
  }
  const pending = jobs.filter((k) => !done.has(k) && !failed.has(k)).length;
  const leagues = [...groups.values()]
    .map((g) => ({ ...g, fixtures: g.fixtures.sort((x, y) => x.startTimestamp - y.startTimestamp) }))
    .sort((x, y) => y.fixtures.length - x.fixtures.length);
  return { leagues, totalMatches: leagues.reduce((n, g) => n + g.fixtures.length, 0), partial: pending > 0, pending };
}

router.get("/euro-domestic", async (req, res) => {
  const tz = req.query.tz;
  const { from, today } = windowFromQuery(req.query.from, tz);
  const days = Math.min(7, Math.max(1, Number(req.query.days) || 3));
  const shiftN = (ymd, n) => { const [y, mo, d] = ymd.split("-").map(Number); const dt = new Date(Date.UTC(y, mo - 1, d)); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
  const to = shiftN(from, days - 1);

  const cacheKey = `euro-domestic:${from}:${days}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.FIXTURES);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Season lines for the cards (standout #rank or plain record), loaded alongside
    // the fixture discovery — the list is cached 6h, so this is usually instant.
    const standoutsP = getStandoutTeams().catch(() => null);
    // The window ± EURO_NEAR_DAYS (+1 UTC day each side for tz day-boundaries).
    const span = Array.from({ length: days + 2 * EURO_NEAR_DAYS + 2 }, (_, i) => shiftN(from, i - EURO_NEAR_DAYS - 1));
    const all = (await Promise.all(span.map((d) => fixturesOnDateCached(d).catch(() => [])))).flat();
    const seen = new Set();
    const fixtures = all.filter((f) => f.startTimestamp && !seen.has(f.id) && seen.add(f.id));
    const localDate = (f) => formatDate(new Date(f.startTimestamp * 1000), tz);
    const dayNum = (ymd) => Date.parse(`${ymd}T00:00:00Z`) / 86400000;

    // 1) Every club's European games across the span.
    const euroGames = new Map(); // teamId -> [{ comp, leagueId, opponent, ts, date, home, name }]
    for (const f of fixtures) {
      const comp = UEFA_COMPS[String(f.leagueId)];
      if (!comp) continue;
      const d = localDate(f);
      for (const [id, opp, isHome, name] of [[f.homeId, f.away, true, f.home], [f.awayId, f.home, false, f.away]]) {
        if (!id) continue;
        if (!euroGames.has(id)) euroGames.set(id, []);
        euroGames.get(id).push({ comp, leagueId: String(f.leagueId), opponent: opp, ts: f.startTimestamp, date: d, home: isHome, name });
      }
    }

    // 2) Their domestic LEAGUE matches in the window (no cups / cross-league comps)
    //    that have a European game within EURO_NEAR_DAYS either side.
    const nowSec = Math.floor(Date.now() / 1000);
    const nearOf = (teamId, f) => {
      const games = euroGames.get(teamId);
      if (!games) return null;
      const d = dayNum(localDate(f));
      const gap = (g) => dayNum(g.date) - d;
      const prev = games.filter((g) => g.ts < f.startTimestamp && -gap(g) <= EURO_NEAR_DAYS).sort((x, y) => y.ts - x.ts)[0];
      const next = games.filter((g) => g.ts > f.startTimestamp && gap(g) <= EURO_NEAR_DAYS).sort((x, y) => x.ts - y.ts)[0];
      const pack = (g) => (g ? { comp: g.comp, leagueId: g.leagueId, opponent: g.opponent, kickoff: g.ts, home: g.home, days: Math.abs(gap(g)) } : null);
      return prev || next ? { prev: pack(prev), next: pack(next) } : null;
    };
    const wanted = new Map();
    const clubs = new Set(), clubsWithMatch = new Set();
    for (const f of fixtures) {
      const lid = String(f.leagueId);
      const lg = LEAGUES_BY_ID[lid];
      if (!lg || NON_DOMESTIC.has(lid) || CUP_RX.test(lg.name) || lg.friendly) continue;
      const d = localDate(f);
      if (d < from || d > to) continue;
      // Live windows drop long-finished games; a past window (history) keeps them.
      if (from >= today && f.status === "finished" && f.startTimestamp < nowSec - 3 * 3600) continue;
      for (const id of [f.homeId, f.awayId]) {
        if (id && nearOf(id, f)) { wanted.set(String(f.id), f); clubsWithMatch.add(id); }
      }
    }
    // Clubs in Europe around this window (their European game within the window ±
    // EURO_NEAR_DAYS), and the ones whose league the app doesn't cover at all.
    const coveredLeagueTeams = new Set();
    for (const f of fixtures) {
      const lid = String(f.leagueId), lg = LEAGUES_BY_ID[lid];
      if (lg && !NON_DOMESTIC.has(lid) && !CUP_RX.test(lg.name)) { coveredLeagueTeams.add(f.homeId); coveredLeagueTeams.add(f.awayId); }
    }
    const missing = [];
    for (const [id, games] of euroGames) {
      if (!games.some((g) => g.date >= shiftN(from, -EURO_NEAR_DAYS) && g.date <= shiftN(to, EURO_NEAR_DAYS))) continue;
      clubs.add(id);
      if (!coveredLeagueTeams.has(id)) missing.push(`${games[0].name} (${games[0].comp})`);
    }

    // 3) Build the league-days those matches fall on and keep just those fixtures.
    const st = await standoutsP;
    const season = st ? seasonTagger(st) : () => null;
    const built = await buildPickedFixtures(wanted, tz, (fx) => ({
      euro: { home: nearOf(fx.homeTeam?.id, fx), away: nearOf(fx.awayTeam?.id, fx) },
      standout: { home: season(fx.homeTeam?.id), away: season(fx.awayTeam?.id) },
    }));
    const { leagues, totalMatches } = built;
    // An incomplete season scan (some leagues failed to load) would leave cards without
    // their season line, so treat it like a pending league: partial, client re-polls.
    const pending = built.pending + (st ? st.failed : 1);
    const partial = pending > 0;
    const result = {
      date: from, from, to, days, nearDays: EURO_NEAR_DAYS,
      teams: clubs.size, withMatch: clubsWithMatch.size, missing: [...new Set(missing)].sort(),
      totalMatches, leagues, partial, pending, history: to < today,
      record: windowRecord(leagues, (fx, side) => Boolean(fx.euro?.[side])),
    };
    if (!partial) sharedSet(cacheKey, result, windowTtl(to, today));
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[euro-domestic] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ---- Standout teams -----------------------------------------------------------------
//
// Season-long standouts across every domestic league we cover (league games only — no
// cups, UEFA/CONMEBOL or friendlies). A team qualifies when it clears ALL four bars:
// scored in 85%+ of games, won 60%+, won 55%+ at home, won 45%+ away (min 8 games,
// 3 home + 3 away). "Elite" = 90 / 65 / 60 / 55. Ranked by 30% win + 25% scoring +
// 22.5% home win + 22.5% away win, discounted for small samples (P / (P + 3)).
// 🔥 In form (added 2026-11-29): the same four bars on a team's LAST 8 league games
// (at least 3 home + 3 away among them), so a side on a strong run shows up before its
// season numbers catch up. Season standouts that are also in form get the 🔥 too.
// Rebuilt from the cached season events at most every 6h.
const STANDOUT_BARS = { scored: 85, win: 60, home: 55, away: 45 };
const ELITE_BARS = { scored: 90, win: 65, home: 60, away: 55 };

// The season scan behind Standout Teams (and every card's season line) is shared
// across instances and refreshed in the background every 6h. A scan with failed
// leagues isn't stored; it's reused for 2 min in this instance so the client's
// poll retries it without hammering the API.
async function getStandoutTeams() {
  const partial = cacheGet("standouts:list:partial");
  if (partial) return partial;
  return swrGet("standouts:list", {
    build: async () => {
      const out = await computeStandoutTeams();
      if (out.failed) cacheSet("standouts:list:partial", out, 2 * 60);
      return out;
    },
    limitMs: TTL.TEAM_FORM * 1000,
    allowStale: true,
    keepS: 2 * 24 * 3600,
    memS: TTL.TEAM_FORM,
    save: (v) => !v.failed && v.teams?.length > 0,
  });
}

async function computeStandoutTeams() {
  const leagues = LEAGUES.filter((l) => !NON_DOMESTIC.has(String(l.id)) && !CUP_RX.test(l.name) && !l.friendly && !/friendl/i.test(l.name));
  const teams = new Map();
  // Scan one league's finished games into `teams`. Throws on an upstream error so the
  // caller can retry it (a cold scan can trip the 450/min rate limit).
  const scanLeague = async (l) => {
    const season = await getCurrentSeason(l.id);
    if (!season) return;
    const events = await getLeaguePastEvents(l.id, season.id);
    for (const e of events) {
      if (e.status?.type !== "finished") continue;
      const hs = e.homeScore?.current, as = e.awayScore?.current;
      if (hs == null || as == null) continue;
      for (const [t, gf, ga, home] of [[e.homeTeam, hs, as, true], [e.awayTeam, as, hs, false]]) {
        if (!t?.id) continue;
        const key = `${l.id}:${t.id}`;
        if (!teams.has(key)) teams.set(key, { id: t.id, name: t.name, leagueId: String(l.id), league: l.name, country: l.country, flag: l.flag, tier: l.tier ?? 1, P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0, scored: 0, hP: 0, hW: 0, aP: 0, aW: 0, last: [] });
        const r = teams.get(key);
        const res = gf > ga ? "W" : gf === ga ? "D" : "L";
        r.P++; r[res]++; r.GF += gf; r.GA += ga; if (gf > 0) r.scored++;
        if (home) { r.hP++; if (res === "W") r.hW++; } else { r.aP++; if (res === "W") r.aW++; }
        r.last.push([e.startTimestamp, res, gf, home]);
      }
    }
  };
  let cursor = 0;
  const failedLeagues = [];
  const worker = async () => {
    while (cursor < leagues.length) {
      const l = leagues[cursor++];
      try { await scanLeague(l); } catch (err) {
        console.error(`[standouts] ${l.id}: ${err.message}`);
        failedLeagues.push(l);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  // One retry for rate-limited leagues, after the per-minute window has had a moment.
  let failed = 0;
  if (failedLeagues.length) {
    await new Promise((r) => setTimeout(r, 4000));
    for (const l of failedLeagues) {
      try { await scanLeague(l); } catch (err) {
        console.error(`[standouts] retry ${l.id}: ${err.message}`);
        failed++;
      }
    }
  }

  const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
  const clears = (r, bars) => r.scoredPct >= bars.scored && r.win >= bars.win && r.homeWin >= bars.home && r.awayWin >= bars.away;
  // Every team's season line (not just standouts), so a card can show the opponent's
  // numbers too. Plain object keyed by team id (cache-safe); a team in two of our
  // leagues keeps the one with more games.
  // Last-8 line: { W, D, L, scoredPct, homeWin, awayWin, form, clears, score } or null
  // (fewer than 8 games, or under 3 home / 3 away among them).
  const HOT_N = 8;
  const hotLine = (r) => {
    const g = r.last.slice().sort((x, y) => x[0] - y[0]).slice(-HOT_N);
    if (g.length < HOT_N) return null;
    const hm = g.filter((x) => x[3]), aw = g.filter((x) => !x[3]);
    if (hm.length < 3 || aw.length < 3) return null;
    const n = (arr, res) => arr.filter((x) => x[1] === res).length;
    const o = {
      W: n(g, "W"), D: n(g, "D"), L: n(g, "L"), win: pct(n(g, "W"), g.length),
      scoredPct: pct(g.filter((x) => x[2] > 0).length, g.length),
      homeWin: pct(n(hm, "W"), hm.length), awayWin: pct(n(aw, "W"), aw.length),
      form: g.map((x) => x[1]).join(""),
    };
    o.clears = clears(o, STANDOUT_BARS);
    o.score = +(100 * (0.3 * (o.W / g.length) + 0.25 * (g.filter((x) => x[2] > 0).length / g.length) + 0.225 * (n(hm, "W") / hm.length) + 0.225 * (n(aw, "W") / aw.length))).toFixed(2);
    return o;
  };
  const allStats = {};
  for (const r of teams.values()) {
    if (r.P < 3 || (allStats[r.id] && allStats[r.id].P >= r.P)) continue;
    allStats[r.id] = {
      P: r.P, W: r.W, D: r.D, L: r.L, league: r.league,
      win: pct(r.W, r.P), scoredPct: pct(r.scored, r.P), homeWin: pct(r.hW, r.hP), awayWin: pct(r.aW, r.aP),
      form: r.last.slice().sort((x, y) => x[0] - y[0]).slice(-6).map((x) => x[1]).join(""),
      hot: hotLine(r),
    };
  }
  const list = [...teams.values()]
    .filter((r) => r.P >= 8 && r.hP >= 3 && r.aP >= 3)
    .map((r) => {
      const o = {
        id: r.id, name: r.name, leagueId: r.leagueId, league: r.league, country: r.country, flag: r.flag, tier: r.tier,
        P: r.P, W: r.W, D: r.D, L: r.L, gf: +(r.GF / r.P).toFixed(2), ga: +(r.GA / r.P).toFixed(2),
        win: pct(r.W, r.P), scoredPct: pct(r.scored, r.P), homeWin: pct(r.hW, r.hP), awayWin: pct(r.aW, r.aP),
        form: r.last.sort((x, y) => x[0] - y[0]).slice(-6).map((x) => x[1]).join(""),
      };
      // Rank on unrounded rates so ties break on the real numbers.
      const raw = 0.3 * (r.W / r.P) + 0.25 * (r.scored / r.P) + 0.225 * (r.hW / r.hP) + 0.225 * (r.aW / r.aP);
      o.score = +(100 * raw * (r.P / (r.P + 3))).toFixed(2);
      o.elite = clears(o, ELITE_BARS);
      o.hot = hotLine(r);
      return o;
    })
    .filter((o) => clears(o, STANDOUT_BARS))
    .sort((x, y) => y.score - x.score)
    .map((o, i) => ({ ...o, rank: i + 1 }));
  // 🔥 In form: clear the bars on their last 8 but not (yet) on the season.
  const standoutIds = new Set(list.map((t) => t.id));
  const inForm = [...teams.values()]
    .filter((r) => !standoutIds.has(r.id))
    .map((r) => ({ r, hot: hotLine(r) }))
    .filter((x) => x.hot?.clears)
    .sort((a, b) => b.hot.score - a.hot.score)
    .map(({ r, hot }, i) => ({ id: r.id, name: r.name, leagueId: r.leagueId, league: r.league, country: r.country, flag: r.flag, hotRank: i + 1, hot }));
  for (const t of inForm) if (allStats[t.id]?.hot) allStats[t.id].hot.rank = t.hotRank;
  // A league that failed to load (cold-start rate limiting) would silently drop its
  // standouts, so an incomplete list is only held briefly and flagged — the route
  // reports it as partial and the client's poll triggers a rebuild (the leagues that
  // did load come straight from cache).
  return { builtAt: Date.now(), leagues: leagues.length, failed, complete: failed === 0, teams: list, inForm, allStats };
}

// A team's season line for a fixture card: standouts carry their #rank (and ★ elite),
// any other team gets the same numbers without one. null when we have no league stats.
function seasonTagger(st) {
  const byTeam = new Map(st.teams.map((t) => [t.id, t]));
  return (id) => {
    const t = byTeam.get(id);
    if (t) return { rank: t.rank, elite: t.elite, P: t.P, W: t.W, D: t.D, L: t.L, win: t.win, scoredPct: t.scoredPct, homeWin: t.homeWin, awayWin: t.awayWin, form: t.form, league: t.league, hot: t.hot };
    const o = st.allStats?.[id];
    return o ? { rank: null, elite: false, ...o } : null;
  };
}

// GET /api/standouts?tz=&from=YYYY-MM-DD&days=3 → every standout team's fixtures in
// that window (any competition we cover), with the standout side(s) tagged.
router.get("/standouts", async (req, res) => {
  const tz = req.query.tz;
  const { from, today } = windowFromQuery(req.query.from, tz);
  const days = Math.min(7, Math.max(1, Number(req.query.days) || 3));
  const shiftN = (ymd, n) => { const [y, mo, d] = ymd.split("-").map(Number); const dt = new Date(Date.UTC(y, mo - 1, d)); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
  const windowDates = Array.from({ length: days }, (_, i) => shiftN(from, i));
  const to = windowDates[windowDates.length - 1];

  const cacheKey = `standouts:${from}:${days}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.FIXTURES);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const st = await getStandoutTeams();
    const byTeam = new Map([...st.teams, ...(st.inForm || [])].map((t) => [t.id, t]));
    const utc = [shiftN(from, -1), ...windowDates, shiftN(to, 1)];
    const all = (await Promise.all(utc.map((d) => fixturesOnDateCached(d).catch(() => [])))).flat();
    const nowSec = Math.floor(Date.now() / 1000);
    const wanted = new Map();
    for (const f of all) {
      if (!f.startTimestamp || !LEAGUES_BY_ID[String(f.leagueId)]) continue;
      if (!byTeam.has(f.homeId) && !byTeam.has(f.awayId)) continue;
      const d = formatDate(new Date(f.startTimestamp * 1000), tz);
      if (d < from || d > to) continue;
      // Live windows keep what's still to come or in play (drop long-finished
      // games); a past window (history) keeps everything.
      if (from >= today && f.status === "finished" && f.startTimestamp < nowSec - 3 * 3600) continue;
      wanted.set(String(f.id), f);
    }
    const tag = seasonTagger(st);
    const built = await buildPickedFixtures(wanted, tz,
      (fx) => ({ standout: { home: tag(fx.homeTeam?.id), away: tag(fx.awayTeam?.id) } }));
    const { leagues, totalMatches } = built;
    const pending = built.pending + st.failed;
    const partial = pending > 0;
    const result = {
      date: from, from, to, days, standouts: st.teams.length, inForm: (st.inForm || []).length, leaguesScanned: st.leagues,
      bars: { standout: STANDOUT_BARS, elite: ELITE_BARS }, totalMatches, leagues, partial, pending,
      history: to < today,
      // Featured = a ranked standout or an in-form side (every card carries a season
      // line, so the tag alone doesn't mean the team is one of the section's).
      record: windowRecord(leagues, (fx, side) => {
        const t = fx.standout?.[side];
        return Boolean(t && (t.rank != null || t.hot?.clears));
      }),
    };
    if (!partial) sharedSet(cacheKey, result, windowTtl(to, today));
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[standouts] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Cross-league "safe bets" view: from every scheduled match today, take the
// single market the model is most confident in, then stack the safest of those
// into accumulators that land in preset combined-odds ranges (3-5, 7-10).
router.get("/accumulators", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `acca:${targetDate}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.SLATE);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // buildLeagueDay is cached per league-day, so this reuses anything the
    // /today view already fetched.
    const groups = await Promise.all(
      (await activeLeagueIds(targetDate, tz)).map((id) =>
        buildLeagueDay(id, targetDate, tz).catch((e) => {
          console.error(`[acca] ${id}: ${e.message}`);
          return null;
        })
      )
    );

    const leagues = groups
      .filter((g) => g && g.fixtures && g.fixtures.length)
      .map((g) => ({ league: g.league, fixtures: g.fixtures }));

    const totalMatches = leagues.reduce((n, g) => n + g.fixtures.length, 0);
    const slips = buildAccumulators(leagues);
    await attachBookOddsToSlips(slips, leagues);

    const result = { date: targetDate, totalMatches, slips };
    sharedSet(cacheKey, result, TTL.SLATE); // freeze the day's slate, shared by every instance
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[acca] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Track record for the "safe bets" slips: rebuild the same accumulators from a
// past day's FINISHED matches (predictions reconstructed from pre-kickoff form)
// and grade each leg against the real result, so a slip reads as won/lost.
router.get("/accumulators/results", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `acca-results:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const groups = await Promise.all(
      LEAGUES.map((l) =>
        buildLeagueResults(l.id, targetDate, tz).catch((e) => {
          console.error(`[acca-results] ${l.id}: ${e.message}`);
          return null;
        })
      )
    );

    const leagues = groups
      .filter((g) => g && g.matches && g.matches.length)
      .map((g) => ({ league: g.league, fixtures: g.matches }));

    const totalMatches = leagues.reduce((n, g) => n + g.fixtures.length, 0);
    const slips = buildAccumulators(leagues);

    const result = { date: targetDate, totalMatches, slips };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[acca-results] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Cross-league "VIP" view: a small, high-odds curated slip. Unlike Safe Bets
// (one safest market per game, stacked deep), VIP picks the BEST-ODDS qualifying
// market per game — including first-half corner legs — and keeps only a handful.
// Corner legs cost upstream calls, so they're fetched for a bounded shortlist:
// the most confident goal/result fixtures of the day, capped.
router.get("/vip", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `vip:${targetDate}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.SLATE);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Reuses the per-league-day cache shared with /today and /accumulators.
    const groups = await Promise.all(
      (await activeLeagueIds(targetDate, tz)).map((id) =>
        buildLeagueDay(id, targetDate, tz).catch((e) => {
          console.error(`[vip] ${id}: ${e.message}`);
          return null;
        })
      )
    );

    const leagues = groups
      .filter((g) => g && g.fixtures && g.fixtures.length)
      .map((g) => ({ league: g.league, fixtures: g.fixtures }));

    const totalMatches = leagues.reduce((n, g) => n + g.fixtures.length, 0);

    // Shortlist for corner enrichment: upcoming fixtures whose best goal/result
    // pick already clears the confidence floor, most confident first, capped so
    // the corner fan-out stays bounded regardless of how busy the day is.
    const CORNER_SHORTLIST = 14;
    const ranked = [];
    for (const g of leagues) {
      for (const fx of g.fixtures) {
        if (fx.status === "finished") continue;
        if (!fx.homeTeam?.id || !fx.awayTeam?.id) continue;
        const best = goalWinCandidates(fx)
          .filter((c) => c.prob >= VIP_MIN_PROB && c.prob <= VIP_MAX_PROB)
          .reduce((a, b) => (!a || b.prob > a.prob ? b : a), null);
        if (best) ranked.push({ fx, prob: best.prob });
      }
    }
    ranked.sort((a, b) => b.prob - a.prob);
    const shortlist = ranked.slice(0, CORNER_SHORTLIST);

    const cornerMap = {};
    for (const { fx } of shortlist) {
      const [hRates, aRates] = await Promise.all([
        getTeamCornerRates(fx.homeTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
        getTeamCornerRates(fx.awayTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
      ]);
      if (hRates.games + aRates.games > 0) {
        cornerMap[fx.id] = computeCornerPrediction(hRates, aRates);
      }
    }

    // Two batches: a "Top Matches" slate from the marquee competitions (so the
    // headline games always feature, even when a high-scoring minor league
    // out-scores them on interest), and the general slate across every league.
    const marqueeLeagues = leagues.filter((g) => MARQUEE_LEAGUES.has(String(g.league.id)));
    const featured = buildVipSlips(marqueeLeagues, cornerMap, 6);
    const slips = buildVipSlips(leagues, cornerMap);
    // A dedicated South American batch so the region — lower-scoring, so it loses
    // the interest-ranked race for the general slate's slots — always surfaces,
    // priced on its own calibration (SA_FLOOR) rather than the European floors.
    const saLeagues = leagues.filter((g) => SOUTH_AMERICAN_LEAGUES.has(String(g.league.id)));
    const southAmerica = buildVipSlips(saLeagues, cornerMap, 6, SA_FLOOR);
    await attachBookOddsToSlips(featured, marqueeLeagues);
    await attachBookOddsToSlips(slips, leagues);
    await attachBookOddsToSlips(southAmerica, saLeagues);

    const result = { date: targetDate, totalMatches, featured, southAmerica, slips };
    sharedSet(cacheKey, result, TTL.SLATE); // freeze the day's slate, shared by every instance
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[vip] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});


router.get("/fixtures/:leagueId/range", async (req, res) => {
  const { leagueId } = req.params;
  const { from, days = 7, tz } = req.query;

  const league = LEAGUES_BY_ID[leagueId];
  if (!league) return res.status(404).json({ error: "League not found" });

  const startDate = from ? new Date(from) : new Date();
  const results = [];

  try {
    const season = await getCurrentSeason(leagueId);
    if (!season) return res.status(404).json({ error: "No active season found" });

    const cacheKey = `range:${leagueId}:${formatDate(startDate, tz)}:${days}:${tz || "server"}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json({ ...cached, fromCache: true });

    const [page0, page1] = await Promise.all([
      fetchScheduledEvents(leagueId, season.id, 0).catch(() => ({ events: [] })),
      fetchScheduledEvents(leagueId, season.id, 1).catch(() => ({ events: [] })),
    ]);

    const allEvents = [...(page0.events || []), ...(page1.events || [])];
    const dateMap = {};

    for (let i = 0; i < Number(days); i++) {
      const d = new Date(startDate);
      d.setDate(d.getDate() + i);
      const key = formatDate(d, tz);
      dateMap[key] = [];
    }

    for (const e of allEvents) {
      if (!e.startTimestamp) continue;
      const d = formatDate(new Date(e.startTimestamp * 1000), tz);
      if (d in dateMap) {
        dateMap[d].push({
          id: e.id,
          homeTeam: { id: e.homeTeam?.id, name: e.homeTeam?.name, shortName: e.homeTeam?.shortName, logo: e.homeTeam?.id ? `https://media.api-sports.io/football/teams/${e.homeTeam.id}.png` : null },
          awayTeam: { id: e.awayTeam?.id, name: e.awayTeam?.name, shortName: e.awayTeam?.shortName, logo: e.awayTeam?.id ? `https://media.api-sports.io/football/teams/${e.awayTeam.id}.png` : null },
          startTimestamp: e.startTimestamp,
          status: e.status?.type,
          homeScore: e.homeScore?.current ?? null,
          awayScore: e.awayScore?.current ?? null,
          venue: e.venue?.name || null,
          round: e.roundInfo?.round || null,
        });
      }
    }

    const response = { league, season: season.name, range: { from: formatDate(startDate, tz), days: Number(days) }, days: dateMap };
    cacheSet(cacheKey, response, TTL.FIXTURES);
    res.json({ ...response, fromCache: false });
  } catch (err) {
    console.error(`[range] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get("/match/:matchId/prediction", async (req, res) => {
  const { matchId } = req.params;
  const { homeTeamId, awayTeamId } = req.query;

  if (!homeTeamId || !awayTeamId) {
    return res.status(400).json({ error: "homeTeamId and awayTeamId required" });
  }

  const cacheKey = `prediction:${homeTeamId}:${awayTeamId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const [homeData, awayData] = await Promise.all([
      fetchTeamLastMatches(homeTeamId).catch(() => ({ events: [] })),
      fetchTeamLastMatches(awayTeamId).catch(() => ({ events: [] })),
    ]);

    const homeForm = parseFormFromEvents(homeData.events || [], Number(homeTeamId));
    const awayForm = parseFormFromEvents(awayData.events || [], Number(awayTeamId));
    const prediction = computePrediction(homeForm, awayForm, null, null, decayFor(Math.floor(Date.now() / 1000)));

    cacheSet(cacheKey, prediction, TTL.TEAM_FORM);
    res.json({ ...prediction, fromCache: false });
  } catch (err) {
    console.error(`[prediction] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Player prop markets for one fixture (anytime scorer / to commit a foul / to
// be fouled / player tackle), built from the projected lineup and each
// starter's club-season per-90 rates. Aimed at World Cup matches, where the
// `season` query param is the CLUB season feeding the rates (e.g. 2025 for the
// 2026 tournament). This is LAZY: the UI only calls it when the player-props
// section is expanded, because it fans out to one /players request per starter.
// Build the player-prop markets for one fixture (cached). Official lineup XI
// when available, else a projected XI; the positional foul model runs across
// both sides in three phases — gather stats, compute matchups, price props.
// Shared by the /players route and the Props Finder.
// Player-props context for a UEFA/CONMEBOL tie: each side's league-strength goal
// multiplier (and the opponent's, for saves). null for any other competition or
// when both teams come from the same strength group.
async function crossLeaguePropsContext(leagueId, homeId, awayId) {
  if (!isCrossLeague(leagueId) || !homeId || !awayId) return null;
  const ev = await getEventsForTeams([homeId, awayId]).catch(() => ({}));
  const t = crossLeagueTilt(leagueId, ev[homeId], ev[awayId]);
  if (!t) return null;
  const h = Math.exp(t), a = Math.exp(-t);
  return {
    home: { strengthMultiplier: h, oppStrengthMultiplier: a },
    away: { strengthMultiplier: a, oppStrengthMultiplier: h },
  };
}

async function getFixturePlayerProps(fixtureId, season, context = null) {
  // Opponent-aware context (Event Generator) shifts shot/saves volumes, so it must
  // be part of the key — otherwise the Event Generator's adjusted props would leak
  // into the (opponent-agnostic) Props Finder and vice-versa.
  const sideSig = (c) => [c?.attackMultiplier, c?.savesMultiplier, c?.strengthMultiplier].map((x) => x?.toFixed(2)).join("/");
  const ctxSig = context ? `h${sideSig(context.home)}:a${sideSig(context.away)}` : "base";
  const cacheKey = `player-props:${fixtureId}:${season}:${ctxSig}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;

  const lineups = await fetchFixtureLineups(fixtureId);
  const hasLineups = lineups.length && lineups.some((l) => l.startXI.length);

  let meta = []; // [{ teamId, teamName, formation, starters }]
  let projected;
  // How the XI was sourced, so the UI can label it and so we can auto-update:
  // "official" (real lineup for this match), "last" (each side's most recent
  // starting XI), or "projected" (current-season most-used pool).
  let lineupSource = "official";
  if (hasLineups) {
    projected = false;
    for (const side of lineups) {
      meta.push({
        teamId: side.teamId,
        teamName: side.teamName,
        formation: side.formation,
        starters: await gatherStarters(side.startXI, season),
      });
    }
  } else {
    projected = true;
    const teams = await fetchFixtureTeams(fixtureId);
    if (!teams || (!teams.home.id && !teams.away.id)) {
      const out = { available: false, reason: "Lineup and squad data aren't available for this match yet." };
      cacheSet(cacheKey, out, TTL.FIXTURES);
      return out;
    }
    // Drop injured/suspended players so we never price someone who won't feature
    // (the official-lineup path already omits them).
    const outIds = await getFixtureOutIds(fixtureId);
    let usedLast = false;
    for (const t of [teams.home, teams.away]) {
      if (!t.id) { meta.push(null); continue; }
      // Prefer the team's last real starting XI (always available once a team has
      // played); fall back to the most-used current-season pool only if we can't
      // get a lineup. The last XI also carries the grid → positional foul model.
      const last = await getTeamLastStartXI(t.id).catch(() => null);
      const lastXi = last ? last.startXI.filter((p) => p.id && !outIds.has(p.id)) : [];
      let xi, formation = null;
      if (lastXi.length >= 8) {
        xi = lastXi.slice(0, 11);
        formation = last.formation;
        usedLast = true;
      } else {
        const pool = await getProjectedXI(t.id, season);
        xi = pool.filter((p) => !outIds.has(p.id)).slice(0, 11);
      }
      meta.push({ teamId: t.id, teamName: t.name, formation, starters: await gatherStarters(xi, season) });
    }
    lineupSource = usedLast ? "last" : "projected";
  }

  // Positional foul model — only fires with official lineups (grid present); a
  // projected XI has no grid, so foulMatchups returns {} (no adjustment).
  const matchups = foulMatchups(meta[0]?.starters || [], meta[1]?.starters || []);
  const sideOpts = [context?.home || null, context?.away || null];
  const sides = meta.map((s, i) =>
    s ? { teamId: s.teamId, teamName: s.teamName, formation: s.formation, players: rowsFromStarters(s.starters, matchups, sideOpts[i]) } : null
  );

  const hasAny = sides.some((s) => s && s.players.some((p) => p.props));
  if (!hasAny) {
    const out = { available: false, reason: "Player stats aren't available for these squads yet." };
    cacheSet(cacheKey, out, TTL.FIXTURES);
    return out;
  }

  const out = { available: true, projected, source: lineupSource, season, home: sides[0] || null, away: sides[1] || null };
  // On a fallback XI, cache only briefly so the board flips to the OFFICIAL lineup
  // within a few minutes of it being posted (~1h before kickoff); official lineups
  // are stable so they cache for the full window.
  cacheSet(cacheKey, out, lineupSource === "official" ? TTL.FIXTURES : 3 * 60);
  return out;
}

// Player prop markets for one fixture (anytime scorer / shots on target / fouls
// / tackles), each carrying its 1+/2+/3+ probabilities. LAZY — the UI only calls
// it when the player-props section is expanded.
// The match card only knows the fixture id, so look up its competition + teams to
// apply the cross-league strength context (UEFA/CONMEBOL ties; null otherwise).
// Cached per fixture; a failed lookup isn't cached and falls back to plain club form.
async function fixtureCrossContext(fixtureId) {
  const key = `xl-ctx:${fixtureId}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  const t = await fetchFixtureTeams(fixtureId).catch(() => null);
  if (!t) return null;
  const ctx = await crossLeaguePropsContext(t.leagueId, t.home.id, t.away.id);
  cacheSet(key, ctx, TTL.FIXTURES);
  return ctx;
}

router.get("/match/:fixtureId/players", async (req, res) => {
  const { fixtureId } = req.params;
  const season = parseInt(req.query.season, 10);
  if (!Number.isFinite(season)) {
    return res.status(400).json({ error: "season (club season year) required" });
  }
  try {
    const out = await getFixturePlayerProps(fixtureId, season, await fixtureCrossContext(fixtureId));
    res.json({ ...out, fromCache: false });
  } catch (err) {
    console.error(`[player-props] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Props Finder: every starter across the day's upcoming matches with their
// 1+/2+/3+ probabilities, so the UI can rank by any stat + threshold without
// refetching. Heavy on a cold day (one player-props build per fixture) but
// cached per day, and each fixture's props are cached and shared with the cards.
//
// `within` (hours) and `match` (a fixture id) both narrow the fan-out BEFORE the
// expensive per-fixture props build: `within` keeps only matches kicking off
// within that horizon, `match` restricts to a single fixture. Narrowing here —
// not just in the UI — is what makes the view cheap (one props build per kept
// fixture), so the filters are part of the cache key.
router.get("/props-finder", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const withinH = Number(req.query.within);
  const within = Number.isFinite(withinH) && withinH > 0 ? withinH : null;
  const matchId = req.query.match ? String(req.query.match) : null;
  const leagueId = req.query.league ? String(req.query.league) : null;
  // Upper bound only: a finite horizon keeps imminent + already-live matches and
  // drops ones that kick off many hours later. A single-match pick overrides the
  // horizon so a match outside the window can still be opened directly.
  const cutoff = within && !matchId ? Date.now() / 1000 + within * 3600 : Infinity;

  const cacheKey = `props-finder:${targetDate}:${tz || "server"}:${within || "all"}:${matchId || "all"}:${leagueId || "all"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  const shiftYmd = (ymd, days) => {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };

  try {
    // Today's fixtures across every league in ONE upstream call (+ the neighbour
    // UTC dates so tz day-boundaries are correct) — the same cheap source /counts
    // uses. This replaces a per-league buildLeagueDay fan-out that rate-limited on
    // cold Props Finder invocations and returned empty selectors.
    const utcDates = [shiftYmd(targetDate, -1), targetDate, shiftYmd(targetDate, 1)];
    const dayFixtures = (await Promise.all(utcDates.map((d) => fetchFixturesByDate(d).catch(() => [])))).flat();

    // Upcoming fixtures today, in leagues that price player props (friendlies opt
    // out via noProps).
    const upcoming = [];
    for (const fx of dayFixtures) {
      const lg = LEAGUES_BY_ID[String(fx.leagueId)];
      if (!lg || lg.noProps || !fx.startTimestamp || fx.status === "finished") continue;
      if (formatDate(new Date(fx.startTimestamp * 1000), tz) !== targetDate) continue;
      upcoming.push({ ...fx, league: lg });
    }

    // Selector lists (leagues + matches) for the UI.
    const matches = upcoming
      .map((fx) => ({
        id: fx.id, home: fx.home, away: fx.away,
        league: fx.league.name, leagueId: fx.league.id, leagueFlag: fx.league.flag,
        leagueContinent: continentFor(fx.league.country),
        kickoff: fx.startTimestamp,
      }))
      .sort((a, b) => (a.kickoff ?? 0) - (b.kickoff ?? 0));
    const leagueMap = new Map();
    for (const fx of upcoming) {
      if (!leagueMap.has(fx.league.id)) leagueMap.set(fx.league.id, { id: fx.league.id, name: fx.league.name, flag: fx.league.flag, continent: continentFor(fx.league.country) });
    }
    const leagueList = [...leagueMap.values()].sort((a, b) => a.name.localeCompare(b.name));

    // Every league with a match on this date — FINISHED or upcoming. `leagues`
    // above is upcoming-only (props load only for games still to come); this
    // wider list backs an "all day" selector that a time window then narrows.
    const allLeagueMap = new Map();
    for (const fx of dayFixtures) {
      const lg = LEAGUES_BY_ID[String(fx.leagueId)];
      if (!lg || lg.noProps || !fx.startTimestamp) continue;
      if (formatDate(new Date(fx.startTimestamp * 1000), tz) !== targetDate) continue;
      if (!allLeagueMap.has(lg.id)) allLeagueMap.set(lg.id, { id: lg.id, name: lg.name, flag: lg.flag, continent: continentFor(lg.country) });
    }
    const allLeagues = [...allLeagueMap.values()].sort((a, b) => a.name.localeCompare(b.name));

    // No league or match chosen yet → return only the selector lists. Players load
    // once the user narrows to a league or a single match.
    if (!leagueId && !matchId) {
      const result = { date: targetDate, within: within || null, match: null, league: null, count: 0, matches, leagues: leagueList, allLeagues, players: [] };
      cacheSet(cacheKey, result, TTL.FIXTURES);
      return res.json({ ...result, fromCache: false });
    }

    // Build props only for the chosen league/match — a small, bounded fan-out.
    const target = upcoming.filter(
      (fx) =>
        (!leagueId || String(fx.league.id) === leagueId) &&
        (!matchId || String(fx.id) === matchId) &&
        !(fx.startTimestamp && fx.startTimestamp > cutoff)
    );
    const seasonYearOf = {}; // leagueId -> current season year (cached per request)
    const players = [];
    for (const fx of target) {
      const lid = String(fx.league.id);
      if (seasonYearOf[lid] === undefined) {
        const s = await getCurrentSeason(fx.league.id).catch(() => null);
        seasonYearOf[lid] = s ? Number(s.id) : null;
      }
      const year = seasonYearOf[lid];
      if (!Number.isFinite(year)) continue;
      const propsSeason = lid === "1" ? year - 1 : year; // WC props use the club season
      const pp = await getFixturePlayerProps(fx.id, propsSeason, await crossLeaguePropsContext(lid, fx.homeId, fx.awayId)).catch(() => null);
      if (!pp || !pp.available) continue;
      for (const side of [pp.home, pp.away]) {
        if (!side) continue;
        for (const pl of side.players) {
          if (!pl.props?.tiers) continue;
          players.push({
            id: pl.id,
            name: pl.name,
            photo: pl.photo,
            pos: pl.pos,
            team: side.teamName,
            teamId: side.teamId,
            league: fx.league.name,
            leagueFlag: fx.league.flag,
            matchId: fx.id,
            home: fx.home,
            away: fx.away,
            kickoff: fx.startTimestamp,
            tiers: pl.props.tiers,
            foulMatchup: pl.foulMatchup || null,
          });
        }
      }
    }

    const result = { date: targetDate, within: within || null, match: matchId || null, league: leagueId || null, count: players.length, matches, leagues: leagueList, players };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[props-finder] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ---- Match Centre ----------------------------------------------------------------
//
// Everything for pre-match research in one panel (the Sofascore routine, inside
// FootForm): league tables (full / home / away / form), each side's recent matches
// and the head-to-head with our model's pre-match call graded ✓/✗, venue-split
// market numbers (over 2.5, BTTS, 2+ …) with plain-English check lines, rest days,
// and the bookmakers' implied probabilities to set against our own.
//
// Cost: standings = 1 call per league (shared 6h); team histories are the same
// cached last-20 the model already uses; H2H = 1 call. The finished panel is
// shared across instances (stale-while-revalidate, 3h).

const teamLogoUrl = (id) => (id ? `https://media.api-sports.io/football/teams/${id}.png` : null);
const isDomesticLeague = (lid) => {
  const lg = LEAGUES_BY_ID[String(lid)];
  return Boolean(lg && !NON_DOMESTIC.has(String(lid)) && !CUP_RX.test(lg.name) && !lg.friendly && !/friendl/i.test(lg.name));
};
const isFinishedScored = (e) => e.status?.type === "finished" && e.homeScore?.current != null && e.awayScore?.current != null;

// Last-N table and last-5 form string per team from a league's season events.
function formTableFrom(events, n = 6) {
  const games = new Map(); // teamId -> { team, list: [{gf, ga}] } (oldest → newest)
  for (const e of events.filter(isFinishedScored).sort((a, b) => a.startTimestamp - b.startTimestamp)) {
    const hs = e.homeScore.current, as = e.awayScore.current;
    for (const [t, gf, ga] of [[e.homeTeam, hs, as], [e.awayTeam, as, hs]]) {
      if (!t?.id) continue;
      if (!games.has(t.id)) games.set(t.id, { team: t, list: [] });
      games.get(t.id).list.push({ gf, ga });
    }
  }
  const out = new Map();
  for (const [id, { team, list }] of games) {
    const r = { P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0 };
    for (const g of list.slice(-n)) { r.P++; r.GF += g.gf; r.GA += g.ga; r[g.gf > g.ga ? "W" : g.gf === g.ga ? "D" : "L"]++; }
    out.set(id, { team, last: r, all: list, form: list.slice(-5).map((g) => (g.gf > g.ga ? "W" : g.gf === g.ga ? "D" : "L")).join("") });
  }
  return out;
}

// One league's table for the Match Centre: the official standings (group holding
// the teams) with a computed last-6 form table; computed entirely from the season's
// results when the feed has no standings.
// Rounds that have a table: a league season, or a cup's group / league phase
// ("League Stage - 6", "Group B - 3", "Regular Season - 14"). Everything else —
// qualifying rounds, play-offs, Round of 16, finals — is a knockout tie.
const isTableRound = (round) => /regular season|league stage|league phase|group/i.test(round || "");

// Cup standings describe qualification as "Promotion - Champions League (Play
// Offs: 1/8-finals)"; say what it means instead.
const CUP_STAGE = { 2: "Final", 4: "Semi-finals", 8: "Quarter-finals", 16: "Round of 16", 32: "Round of 32" };
function cupZone(zone) {
  const m = /play ?offs?:\s*1\/(\d+)-finals?/i.exec(zone || "");
  if (!m) return zone;
  const n = Number(m[1]); // 1/8-finals = the last 16
  return n === 16 ? "Knockout play-offs" : CUP_STAGE[n * 2] || zone;
}

// standingsOnly: a cup/continental competition — use its own standings and never
// compute a table from its results (those mix in qualifiers and knockout ties).
async function centreTable(leagueId, teamIds, { standingsOnly = false } = {}) {
  const league = LEAGUES_BY_ID[String(leagueId)];
  const season = await getCurrentSeason(leagueId);
  if (!league || !season) return null;
  const [events, groups] = await Promise.all([
    getLeaguePastEvents(leagueId, season.id).catch(() => []),
    swrGet(`standings:${leagueId}:${season.id}`, {
      build: async () => ({ groups: await fetchStandings(leagueId, season.id) }),
      limitMs: 6 * 3600 * 1000, allowStale: true, keepS: 3 * 24 * 3600, memS: 3600,
    }).then((v) => v?.groups || []).catch(() => []),
  ]);
  const form = formTableFrom(events);
  // The group holding both sides, else either side; a cup with neither side in
  // its standings (e.g. they came through qualifying into a knockout) has none.
  let rows = groups.find((g) => teamIds.every((id) => g.some((r) => r.id === id)))
    || groups.find((g) => g.some((r) => teamIds.includes(r.id)))
    || (standingsOnly ? [] : groups[0] || []);
  if (!rows.length && !standingsOnly) {
    // No standings feed: build all/home/away from the season's results.
    const acc = new Map();
    for (const e of events.filter(isFinishedScored)) {
      const hs = e.homeScore.current, as = e.awayScore.current;
      for (const [t, gf, ga, side] of [[e.homeTeam, hs, as, "home"], [e.awayTeam, as, hs, "away"]]) {
        if (!t?.id) continue;
        if (!acc.has(t.id)) acc.set(t.id, { id: t.id, name: t.name, logo: teamLogoUrl(t.id), zone: null, group: null, all: { P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0 }, home: { P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0 }, away: { P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0 } });
        const r = acc.get(t.id);
        for (const k of ["all", side]) { const x = r[k]; x.P++; x.GF += gf; x.GA += ga; x[gf > ga ? "W" : gf === ga ? "D" : "L"]++; }
      }
    }
    rows = [...acc.values()]
      .map((r) => ({ ...r, Pts: 3 * r.all.W + r.all.D, GD: r.all.GF - r.all.GA }))
      .sort((a, b) => b.Pts - a.Pts || b.GD - a.GD || b.all.GF - a.all.GF)
      .map((r, i) => ({ ...r, pos: i + 1 }));
  }
  if (!rows.length) return null;
  return {
    league: { id: String(leagueId), name: league.name, country: league.country, flag: league.flag },
    // "West Region" / "Group B" — but not the competition's own name repeated.
    group: rows[0]?.group && !rows[0].group.toLowerCase().includes(league.name.toLowerCase()) ? rows[0].group : null,
    rows: rows.map((r) => {
      const f = form.get(r.id);
      return { pos: r.pos, id: r.id, name: r.name, logo: r.logo || teamLogoUrl(r.id), zone: cupZone(r.zone), all: r.all, home: r.home, away: r.away, form6: f?.last || null, form: r.form || f?.form || "" };
    }),
  };
}

// A match row for the Matches tab, from `teamId`'s point of view (null = neutral).
function centreMatchRow(e, teamId) {
  const hs = e.homeScore?.current, as = e.awayScore?.current;
  let result = null;
  if (teamId && hs != null && as != null) {
    const [f, a] = e.homeTeam?.id === teamId ? [hs, as] : [as, hs];
    result = f > a ? "W" : f === a ? "D" : "L";
  }
  return {
    id: e.id, ts: e.startTimestamp, leagueId: e.leagueId != null ? String(e.leagueId) : null, leagueName: e.leagueName || LEAGUES_BY_ID[String(e.leagueId)]?.name || null,
    home: { id: e.homeTeam?.id, name: e.homeTeam?.name, logo: teamLogoUrl(e.homeTeam?.id) },
    away: { id: e.awayTeam?.id, name: e.awayTeam?.name, logo: teamLogoUrl(e.awayTeam?.id) },
    hs: hs ?? null, as: as ?? null, result,
  };
}

// Venue-split market numbers from a team's finished matches (newest first).
function marketStats(events, teamId, venue, n = 10) {
  const list = events
    .filter((e) => isFinishedScored(e) && (!venue || (venue === "home" ? e.homeTeam?.id === teamId : e.awayTeam?.id === teamId)))
    .slice(0, n);
  if (!list.length) return null;
  const c = { n: list.length, W: 0, D: 0, L: 0, gf: 0, ga: 0, over15: 0, over25: 0, btts: 0, scored1: 0, scored2: 0, cleanSheet: 0, failedToScore: 0 };
  for (const e of list) {
    const isHome = e.homeTeam?.id === teamId;
    const f = isHome ? e.homeScore.current : e.awayScore.current;
    const a = isHome ? e.awayScore.current : e.homeScore.current;
    c[f > a ? "W" : f === a ? "D" : "L"]++;
    c.gf += f; c.ga += a;
    if (f + a >= 2) c.over15++;
    if (f + a >= 3) c.over25++;
    if (f > 0 && a > 0) c.btts++;
    if (f >= 1) c.scored1++;
    if (f >= 2) c.scored2++;
    if (a === 0) c.cleanSheet++;
    if (f === 0) c.failedToScore++;
  }
  const pct = (k) => Math.round((100 * c[k]) / c.n);
  return {
    n: c.n, W: c.W, D: c.D, L: c.L,
    ppg: +((3 * c.W + c.D) / c.n).toFixed(2),
    gf: +(c.gf / c.n).toFixed(2), ga: +(c.ga / c.n).toFixed(2),
    over15: pct("over15"), over25: pct("over25"), btts: pct("btts"),
    scored1: pct("scored1"), scored2: pct("scored2"), cleanSheet: pct("cleanSheet"), failedToScore: pct("failedToScore"),
    counts: { over15: c.over15, over25: c.over25, btts: c.btts, scored2: c.scored2, cleanSheet: c.cleanSheet, failedToScore: c.failedToScore, W: c.W },
  };
}

// Plain-English lines for the strongest venue trends (n ≥ 6, ≥ 70%; or ≤ 20% for
// over 2.5 / BTTS / wins).
function checkLines(name, venueLabel, st) {
  if (!st || st.n < 6) return [];
  const of = `of ${name}'s last ${st.n} ${venueLabel} games`;
  const their = `of their last ${st.n} ${venueLabel} games`;
  const defs = {
    over25: (h, low) => `Over 2.5 landed in ${low ? "only " : ""}${h} ${of}`,
    btts: (h, low) => `Both teams scored in ${low ? "only " : ""}${h} ${of}`,
    scored2: (h) => `${name} scored 2+ in ${h} ${their}`,
    cleanSheet: (h) => `${name} kept a clean sheet in ${h} ${their}`,
    failedToScore: (h) => `${name} failed to score in ${h} ${their}`,
    W: (h, low) => `${name} won ${low ? "only " : ""}${h} ${their}`,
  };
  const out = [];
  for (const [k, text] of Object.entries(defs)) {
    const hits = st.counts[k];
    const p = (100 * hits) / st.n;
    const low = p <= 20 && ["over25", "btts", "W"].includes(k);
    if (p >= 70 || low) out.push({ text: text(hits, low), strength: Math.round(p), market: k, high: !low });
  }
  return out;
}

// Bookmaker implied probabilities (margin removed within each market) from the
// best prices in the odds feed.
function bookImplied(odds) {
  const b = odds?.best;
  if (!b) return null;
  const pair = (yes, no) => {
    const y = b[yes]?.odd, n = b[no]?.odd;
    if (!(y > 1) || !(n > 1)) return null;
    return { odd: y, implied: Math.round((100 * (1 / y)) / (1 / y + 1 / n)) };
  };
  const out = { bookmakers: odds.bookmakers || null };
  const h = b.homeWin?.odd, d = b.draw?.odd, a = b.awayWin?.odd;
  if (h > 1 && d > 1 && a > 1) {
    const s = 1 / h + 1 / d + 1 / a;
    out.homeWin = { odd: h, implied: Math.round((100 / h) / s) };
    out.draw = { odd: d, implied: Math.round((100 / d) / s) };
    out.awayWin = { odd: a, implied: Math.round((100 / a) / s) };
  }
  out.over15 = pair("over15", "under15");
  out.over25 = pair("over25", "under25");
  out.over35 = pair("over35", "under35");
  out.btts = pair("bttsYes", "bttsNo");
  out.home2Plus = pair("home2Plus", "homeUnder2");
  out.away2Plus = pair("away2Plus", "awayUnder2");
  return out;
}

// Our pre-match call (match winner) for past matches in covered leagues' current
// season, leak-free (form + Elo as of kickoff). Map eventId → { pick, pct, hit }.
async function modelCalls(rows) {
  const byLeague = new Map();
  for (const r of rows) {
    if (!r.leagueId || !LEAGUES_BY_ID[r.leagueId] || r.hs == null) continue;
    if (!byLeague.has(r.leagueId)) byLeague.set(r.leagueId, new Set());
    byLeague.get(r.leagueId).add(r.id);
  }
  const calls = new Map();
  await Promise.all([...byLeague].map(async ([lid, ids]) => {
    const r = await predictLeagueWindow(lid, null, undefined, { ids }).catch(() => null);
    for (const row of r?.rows || []) {
      const g = gradeMatch(row.prediction.markets, row.homeScore, row.awayScore);
      calls.set(row.event.id, { pick: g.grades.winner.call, pct: g.grades.winner.pct, hit: g.grades.winner.hit });
    }
  }));
  return calls;
}

async function buildMatchCentre(fixtureId) {
  const fx = await fetchFixtureTeams(fixtureId);
  if (!fx?.home?.id || !fx?.away?.id) return null;
  const homeId = fx.home.id, awayId = fx.away.id;
  const kickoff = fx.kickoff || Math.floor(Date.now() / 1000);
  const leagueId = fx.leagueId != null ? String(fx.leagueId) : null;

  const [homeEv, awayEv, h2hEv, odds] = await Promise.all([
    getTeamEvents(homeId).catch(() => []),
    getTeamEvents(awayId).catch(() => []),
    swrGet(`h2h:${Math.min(homeId, awayId)}-${Math.max(homeId, awayId)}`, {
      build: async () => ({ events: await fetchHeadToHeadEvents(homeId, awayId, 10) }),
      limitMs: 24 * 3600 * 1000, allowStale: true, keepS: 3 * 24 * 3600, memS: 3600,
    }).then((v) => v?.events || []).catch(() => []),
    fx.status !== "finished" ? getFixtureOdds(fixtureId).catch(() => null) : null,
  ]);
  const before = (list) => list.filter((e) => e.id !== Number(fixtureId) && e.startTimestamp && e.startTimestamp < kickoff && isFinishedScored(e))
    .sort((a, b) => b.startTimestamp - a.startTimestamp);
  const homePast = before(homeEv), awayPast = before(awayEv), h2hPast = before(h2hEv);

  // Table: the competition this match is in. A domestic league → its table; a
  // cup / continental competition in its group or league phase → that
  // competition's standings (e.g. Champions League league phase, AFC group);
  // a knockout round → no table at all.
  const knockout = !isDomesticLeague(leagueId) && !isTableRound(fx.round);
  const tables = leagueId && !knockout
    ? [await centreTable(leagueId, [homeId, awayId], { standingsOnly: !isDomesticLeague(leagueId) }).catch(() => null)].filter(Boolean)
    : [];

  const homeRows = homePast.slice(0, 15).map((e) => centreMatchRow(e, homeId));
  const awayRows = awayPast.slice(0, 15).map((e) => centreMatchRow(e, awayId));
  const h2hRows = h2hPast.map((e) => centreMatchRow(e, homeId));
  // Grading our past calls needs each opponent's history + Elo, so it can be slow
  // cold. Give it a few seconds; if it isn't done, answer without the marks
  // (modelPending → not stored, the client refetches) and let it finish behind.
  const callsP = modelCalls([...homeRows.slice(0, 10), ...awayRows.slice(0, 10), ...h2hRows]).catch(() => new Map());
  let timer;
  const calls = await Promise.race([callsP, new Promise((r) => { timer = setTimeout(() => r(null), 4000); })]);
  clearTimeout(timer);
  if (!calls) { try { waitUntil(callsP); } catch { /* local */ } }
  for (const r of [...homeRows, ...awayRows, ...h2hRows]) if (calls?.has(r.id)) r.model = calls.get(r.id);

  const restDays = (past) => (past[0] ? Math.floor((kickoff - past[0].startTimestamp) / 86400) : null);
  const homeName = fx.home.name, awayName = fx.away.name;
  const venue = { home: marketStats(homePast, homeId, "home"), away: marketStats(awayPast, awayId, "away") };
  const overall = { home: marketStats(homePast, homeId, null), away: marketStats(awayPast, awayId, null) };
  const lines = [...checkLines(homeName, "home", venue.home), ...checkLines(awayName, "away", venue.away)]
    .sort((a, b) => Math.abs(b.strength - 50) - Math.abs(a.strength - 50));

  return {
    fixtureId: Number(fixtureId), kickoff, status: fx.status, modelPending: !calls,
    league: leagueId ? { id: leagueId, name: fx.leagueName, round: fx.round || null } : null,
    knockout,
    home: { id: homeId, name: homeName, logo: teamLogoUrl(homeId), restDays: restDays(homePast) },
    away: { id: awayId, name: awayName, logo: teamLogoUrl(awayId), restDays: restDays(awayPast) },
    tables,
    matches: { home: homeRows, away: awayRows, h2h: h2hRows },
    markets: { venue, overall, lines, book: bookImplied(odds) },
  };
}

// One match, in the same shape as a card in /fixtures/:leagueId — for the match
// page (/match/<id>) when it's opened from a link rather than from a card. Looks
// up the fixture's league + kickoff date, then reads that (cached) league day.
router.get("/match/:fixtureId", async (req, res) => {
  const fixtureId = String(req.params.fixtureId || "");
  if (!/^\d+$/.test(fixtureId)) return res.status(400).json({ error: "Bad fixture id" });
  const tz = req.query.tz;
  try {
    const key = `fx-teams:${fixtureId}`;
    let t = cacheGet(key);
    if (!t) {
      t = await fetchFixtureTeams(fixtureId);
      if (t) cacheSet(key, t, TTL.FIXTURES);
    }
    if (!t || !t.kickoff) return res.status(404).json({ error: "Match not found" });
    const leagueId = String(t.leagueId);
    if (!LEAGUES_BY_ID[leagueId]) return res.status(404).json({ error: "We don't cover this competition" });
    const date = formatDate(new Date(t.kickoff * 1000), tz);
    const day = await buildLeagueDayAny(leagueId, date, tz);
    const fixture = (day?.fixtures || []).find((f) => String(f.id) === fixtureId);
    if (!fixture) return res.status(404).json({ error: "Match not found" });
    res.set("Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
    res.json({ league: day.league || LEAGUES_BY_ID[leagueId], season: day.season ?? t.season, date, fixture });
  } catch (err) {
    console.error(`[match] ${fixtureId}: ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get("/match/:fixtureId/centre", async (req, res) => {
  const fixtureId = String(req.params.fixtureId || "");
  if (!/^\d+$/.test(fixtureId)) return res.status(400).json({ error: "Bad fixture id" });
  try {
    const out = await swrGet(`centre:v2:${fixtureId}`, {
      build: () => buildMatchCentre(fixtureId),
      limitMs: 3 * 3600 * 1000, allowStale: true, keepS: 3 * 24 * 3600, memS: 30 * 60,
      save: (v) => !v.modelPending,
    });
    if (!out) return res.status(404).json({ error: "Match not found" });
    res.json(out);
  } catch (err) {
    console.error(`[centre] ${fixtureId}: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});


// Team corner markets for one fixture: per-team first-half 2+/3+ probabilities
// and a projected full-match corner count for each side (plus the match total).
// LAZY — fetched only when the UI expands the corners section, because it reads
// the corner totals of each team's recent matches (one stats call per match,
// cached for a day). Team ids are passed in to avoid an extra fixture lookup.
router.get("/match/:fixtureId/corners", async (req, res) => {
  const { fixtureId } = req.params;
  const homeTeamId = Number(req.query.homeTeamId);
  const awayTeamId = Number(req.query.awayTeamId);
  if (!homeTeamId || !awayTeamId) {
    return res.status(400).json({ error: "homeTeamId and awayTeamId required" });
  }

  const cacheKey = `corners:${homeTeamId}:${awayTeamId}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const [homeRates, awayRates] = await Promise.all([
      getTeamCornerRates(homeTeamId).catch(() => ({ for: null, against: null, games: 0 })),
      getTeamCornerRates(awayTeamId).catch(() => ({ for: null, against: null, games: 0 })),
    ]);

    const prediction = computeCornerPrediction(homeRates, awayRates);
    // With zero corner history on both sides the numbers are pure baseline — be
    // honest and mark it unavailable rather than presenting a fabricated edge.
    const available = homeRates.games + awayRates.games > 0;

    const out = { available, prediction };
    cacheSet(cacheKey, out, TTL.FIXTURES);
    res.json({ ...out, fromCache: false });
  } catch (err) {
    console.error(`[corners] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ---- Fouls ------------------------------------------------------------------------
// Team fouls for one fixture: each side's recent matches and the head-to-head with
// both teams' foul counts, plus a projection for this match. Only for the top-5
// European leagues and the UEFA club competitions — that's where bookmakers price
// team fouls and where the statistics feed is reliably filled in.
const FOULS_LEAGUES = new Set(["39", "140", "135", "78", "61", "2", "3", "848"]);
const FOUL_SAMPLE = 10;

// P(X > line) for X ~ Poisson(lambda), line = k + 0.5.
function poissonOver(lambda, line) {
  const k = Math.floor(line);
  let term = Math.exp(-lambda), cdf = term;
  for (let i = 1; i <= k; i++) { term *= lambda / i; cdf += term; }
  return Math.max(0, Math.min(1, 1 - cdf));
}

// Run async jobs with at most `n` in flight.
async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

async function buildFoulsCentre(fixtureId) {
  const fx = await fetchFixtureTeams(fixtureId);
  if (!fx?.home?.id || !fx?.away?.id) return null;
  const leagueId = fx.leagueId != null ? String(fx.leagueId) : null;
  const homeId = fx.home.id, awayId = fx.away.id;
  const base = {
    fixtureId: Number(fixtureId),
    league: leagueId ? { id: leagueId, name: fx.leagueName } : null,
    home: { id: homeId, name: fx.home.name, logo: teamLogoUrl(homeId) },
    away: { id: awayId, name: fx.away.name, logo: teamLogoUrl(awayId) },
  };
  if (!FOULS_LEAGUES.has(leagueId)) return { ...base, available: false, reason: "Team fouls are covered for the top-5 European leagues and UEFA competitions only." };

  const kickoff = fx.kickoff || Math.floor(Date.now() / 1000);
  const [homeEv, awayEv, h2hEv] = await Promise.all([
    getTeamEvents(homeId).catch(() => []),
    getTeamEvents(awayId).catch(() => []),
    swrGet(`h2h:${Math.min(homeId, awayId)}-${Math.max(homeId, awayId)}`, {
      build: async () => ({ events: await fetchHeadToHeadEvents(homeId, awayId, 10) }),
      limitMs: 24 * 3600 * 1000, allowStale: true, keepS: 3 * 24 * 3600, memS: 3600,
    }).then((v) => v?.events || []).catch(() => []),
  ]);
  const before = (list) => list.filter((e) => e.id !== Number(fixtureId) && e.startTimestamp && e.startTimestamp < kickoff && isFinishedScored(e))
    .sort((a, b) => b.startTimestamp - a.startTimestamp);
  // A few spare matches per side, since some (cup ties abroad, friendlies) have no stats.
  const lists = { home: before(homeEv).slice(0, FOUL_SAMPLE + 4), away: before(awayEv).slice(0, FOUL_SAMPLE + 4), h2h: before(h2hEv).slice(0, 10) };
  const ids = [...new Set(Object.values(lists).flat().map((e) => e.id))];
  let failed = 0;
  const stats = new Map((await mapLimit(ids, 4, async (id) => [id, await getFixtureTeamStats(id).catch(() => { failed++; return null; })])));

  const row = (e) => {
    const st = stats.get(e.id) || {};
    const h = st[e.homeTeam?.id] || {}, a = st[e.awayTeam?.id] || {};
    return {
      id: e.id, ts: e.startTimestamp, leagueId: e.leagueId != null ? String(e.leagueId) : null,
      leagueName: e.leagueName || LEAGUES_BY_ID[String(e.leagueId)]?.name || null,
      home: { id: e.homeTeam?.id, name: e.homeTeam?.name, logo: teamLogoUrl(e.homeTeam?.id), fouls: h.fouls ?? null, yellow: h.yellow ?? null },
      away: { id: e.awayTeam?.id, name: e.awayTeam?.name, logo: teamLogoUrl(e.awayTeam?.id), fouls: a.fouls ?? null, yellow: a.yellow ?? null },
      hs: e.homeScore?.current ?? null, as: e.awayScore?.current ?? null,
    };
  };
  const rows = {
    home: lists.home.map(row).filter((r) => r.home.fouls != null && r.away.fouls != null).slice(0, FOUL_SAMPLE),
    away: lists.away.map(row).filter((r) => r.home.fouls != null && r.away.fouls != null).slice(0, FOUL_SAMPLE),
    h2h: lists.h2h.map(row).filter((r) => r.home.fouls != null && r.away.fouls != null),
  };

  // Each side's averages over its recent matches: fouls it committed, and fouls
  // its opponents committed against it (fouls it "draws").
  const rates = (list, teamId) => {
    if (!list.length) return null;
    let c = 0, d = 0;
    for (const r of list) {
      const mine = r.home.id === teamId ? r.home : r.away, theirs = r.home.id === teamId ? r.away : r.home;
      c += mine.fouls; d += theirs.fouls;
    }
    return { games: list.length, committed: c / list.length, drawn: d / list.length };
  };
  const hr = rates(rows.home, homeId), ar = rates(rows.away, awayId);
  // Backtest (1,395 matches this season): projections need 5+ recent matches with
  // stats per side to be reliable — below that, show the matches but no projection.
  let prediction = null;
  if (hr && ar && hr.games >= 5 && ar.games >= 5) {
    // Home fouls = halfway between what the home side usually commits and what the
    // away side usually draws; the same the other way round.
    const lh = (hr.committed + ar.drawn) / 2, la = (ar.committed + hr.drawn) / 2, lt = lh + la;
    const teamLines = (l) => { const c = Math.round(l); return [c - 1.5, c - 0.5, c + 0.5, c + 1.5].filter((x) => x > 0); };
    const totalLines = (() => { const c = Math.round(lt); return [c - 3.5, c - 1.5, c + 0.5, c + 2.5]; })();
    // How often the line was cleared in each side's recent matches (match totals for
    // the combined lines, the team's own fouls for team lines).
    const cleared = (list, f, line) => list.filter((r) => f(r) > line).length;
    const own = (teamId) => (r) => (r.home.id === teamId ? r.home.fouls : r.away.fouls);
    const tot = (r) => r.home.fouls + r.away.fouls;
    prediction = {
      home: { expected: +lh.toFixed(1), lines: teamLines(lh).map((line) => ({ line, over: Math.round(100 * poissonOver(lh, line)), recent: cleared(rows.home, own(homeId), line), of: rows.home.length })) },
      away: { expected: +la.toFixed(1), lines: teamLines(la).map((line) => ({ line, over: Math.round(100 * poissonOver(la, line)), recent: cleared(rows.away, own(awayId), line), of: rows.away.length })) },
      total: {
        expected: +lt.toFixed(1),
        lines: totalLines.map((line) => ({ line, over: Math.round(100 * poissonOver(lt, line)), homeRecent: cleared(rows.home, tot, line), homeOf: rows.home.length, awayRecent: cleared(rows.away, tot, line), awayOf: rows.away.length })),
      },
      rates: { home: hr, away: ar },
    };
  }
  // incomplete → served but not stored, so the next visit retries the failed calls.
  return { ...base, available: true, matches: rows, prediction, incomplete: failed > 0 };
}

router.get("/match/:fixtureId/fouls", async (req, res) => {
  const fixtureId = String(req.params.fixtureId || "");
  if (!/^\d+$/.test(fixtureId)) return res.status(400).json({ error: "Bad fixture id" });
  try {
    const out = await swrGet(`fouls:v2:${fixtureId}`, {
      build: () => buildFoulsCentre(fixtureId),
      limitMs: 12 * 3600 * 1000, allowStale: true, keepS: 3 * 24 * 3600, memS: 3600,
      save: (v) => !v.incomplete,
    });
    if (!out) return res.status(404).json({ error: "Match not found" });
    res.json(out);
  } catch (err) {
    console.error(`[fouls] ${fixtureId}: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Event Generator: one call that assembles the "what's likely to happen" board
// for a single fixture — match outcome markets (+ value vs the book's de-vigged
// price), per-team first-half corners, and every starter's player-event tiers,
// made opponent-aware. Stitches the matchday prediction, corner model and
// player-prop model together. LAZY + cached; built only on a "Generate" click.
// Build the full event board for one fixture: outcome markets, first-half corner
// projections, and per-player event props (opponent-aware). Used by the
// Event Generator's match route below. Throws an Error with .status on failure.
async function buildEventBoard(fixtureId, leagueId, targetDate, tz) {
  const day = await buildLeagueDayAny(leagueId, targetDate, tz);
  const fx = (day?.fixtures || []).find((f) => String(f.id) === String(fixtureId));
  if (!fx) { const e = new Error("Match not found on this date."); e.status = 404; throw e; }

  const p = fx.prediction;
  const m = p?.markets || {};
  const outcome = p
    ? {
        home: p.home, draw: p.draw, away: p.away,
        winner: m.winner, win: m.win,
        home1Plus: m.home1Plus, away1Plus: m.away1Plus,
        home2Plus: m.home2Plus, away2Plus: m.away2Plus,
        over25: m.over25, btts: m.btts, expectedGoals: m.expectedGoals,
      }
    : null;

  const homeTeamId = fx.homeTeam?.id;
  const awayTeamId = fx.awayTeam?.id;

  // Opponent-aware context for the player volume markets: each side's expected
  // goals (Poisson means) vs a neutral baseline. A side expected to dominate
  // creates more shots; the opposing keeper faces more saves.
  const REF_XG = 1.35;
  const clampMult = (x) => Math.max(0.7, Math.min(1.6, x));
  const homeAtt = m.xgHome != null ? clampMult(m.xgHome / REF_XG) : 1;
  const awayAtt = m.xgAway != null ? clampMult(m.xgAway / REF_XG) : 1;
  // Cross-league ties also shift goals/G+A by the league-strength edge (the xG
  // multipliers above already carry it for shots/saves).
  const xl = await crossLeaguePropsContext(leagueId, homeTeamId, awayTeamId);
  const context = {
    home: { attackMultiplier: homeAtt, savesMultiplier: awayAtt, strengthMultiplier: xl?.home.strengthMultiplier },
    away: { attackMultiplier: awayAtt, savesMultiplier: homeAtt, strengthMultiplier: xl?.away.strengthMultiplier },
  };

  const season = await getCurrentSeason(leagueId).catch(() => null);
  const year = season ? Number(season.id) : null;
  const propsSeason = leagueId === "1" ? year - 1 : year;

  const [corners, props, odds] = await Promise.all([
    homeTeamId && awayTeamId
      ? Promise.all([
          getTeamCornerRates(homeTeamId).catch(() => ({ for: null, against: null, games: 0 })),
          getTeamCornerRates(awayTeamId).catch(() => ({ for: null, against: null, games: 0 })),
        ]).then(([h, a]) => ({ available: h.games + a.games > 0, prediction: computeCornerPrediction(h, a) }))
      : Promise.resolve({ available: false, prediction: null }),
    Number.isFinite(propsSeason)
      ? getFixturePlayerProps(fixtureId, propsSeason, context).catch(() => ({ available: false }))
      : Promise.resolve({ available: false, reason: "Season data unavailable for this league." }),
    fx.status !== "finished" ? getFixtureOdds(fixtureId).catch(() => null) : Promise.resolve(null),
  ]);

  const oddOf = (x) => (x && typeof x.odd === "number" ? x.odd : null);
  const devigTwo = (yes, no) => {
    const yo = oddOf(yes), no_ = oddOf(no);
    if (!(yo > 1) || !(no_ > 1)) return null;
    return Math.round((1 / yo) / (1 / yo + 1 / no_) * 100);
  };
  if (outcome && odds?.best) {
    const b = odds.best;
    const hw = oddOf(b.homeWin), dr = oddOf(b.draw), aw = oddOf(b.awayWin);
    let bookHome = null, bookDraw = null, bookAway = null;
    if (hw > 1 && dr > 1 && aw > 1) {
      const sm = 1 / hw + 1 / dr + 1 / aw;
      bookHome = Math.round((1 / hw) / sm * 100);
      bookDraw = Math.round((1 / dr) / sm * 100);
      bookAway = Math.round((1 / aw) / sm * 100);
    }
    const book = {
      home: bookHome, draw: bookDraw, away: bookAway,
      over25: devigTwo(b.over25, b.under25),
      btts: devigTwo(b.bttsYes, b.bttsNo),
      home1Plus: devigTwo(b.homeToScore, b.homeNoScore),
      away1Plus: devigTwo(b.awayToScore, b.awayNoScore),
      home2Plus: devigTwo(b.home2Plus, b.homeUnder2),
      away2Plus: devigTwo(b.away2Plus, b.awayUnder2),
    };
    if (Object.values(book).some((v) => v != null)) outcome.book = book;
  }

  const sideRows = (side) =>
    side && side.players
      ? side.players
          .filter((pl) => pl.props?.tiers)
          .map((pl) => ({
            id: pl.id, name: pl.name, pos: pl.pos, photo: pl.photo,
            tiers: pl.props.tiers, foulMatchup: pl.foulMatchup || null,
          }))
      : [];

  return {
    match: {
      id: fx.id, home: fx.homeTeam?.name, away: fx.awayTeam?.name,
      homeLogo: fx.homeTeam?.logo, awayLogo: fx.awayTeam?.logo,
      homeTeamId, awayTeamId, kickoff: fx.startTimestamp, status: fx.status,
      league: day?.league?.name || LEAGUES_BY_ID[leagueId]?.name,
    },
    outcome,
    corners,
    players: props.available
      ? {
          available: true, projected: props.projected, source: props.source,
          home: props.home ? { teamName: props.home.teamName, rows: sideRows(props.home) } : null,
          away: props.away ? { teamName: props.away.teamName, rows: sideRows(props.away) } : null,
        }
      : { available: false, reason: props.reason || "Player data isn't available for this match yet." },
  };
}

// TTL for a built board: official/started lineups are stable; a fallback XI near
// kickoff caches briefly so it flips when the confirmed lineup drops.
function eventBoardTTL(out) {
  const kickoff = out.match?.kickoff;
  const minsToKO = kickoff ? (kickoff * 1000 - Date.now()) / 60000 : null;
  const official = out.players?.available && out.players.source === "official";
  if (official || minsToKO == null || minsToKO <= 0) return TTL.FIXTURES;
  if (minsToKO <= 150) return 3 * 60;
  return 10 * 60;
}

router.get("/match/:fixtureId/event-board", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const { fixtureId } = req.params;
  const leagueId = req.query.league ? String(req.query.league) : null;
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  if (!leagueId || !LEAGUES_BY_ID[leagueId]) {
    return res.status(400).json({ error: "league (query) required" });
  }

  const cacheKey = `event-board:${fixtureId}:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const out = await buildEventBoard(fixtureId, leagueId, targetDate, tz);
    cacheSet(cacheKey, out, eventBoardTTL(out));
    res.json({ ...out, fromCache: false });
  } catch (err) {
    console.error(`[event-board] ${err.message}`);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Corner Generator: for the selected league(s) on a day, each match with per-team
// FIRST-HALF corner projections (2+/3+/4+) from the corner model's recent-rate
// estimates. LAZY + cached; requires a league selection to bound the fan-out.
router.get("/corner-board", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const leagueIds = String(req.query.leagues || "")
    .split(",").map((s) => s.trim()).filter((id) => LEAGUES_BY_ID[id]);
  if (!leagueIds.length) return res.json({ date: targetDate, count: 0, matches: [] });

  const cacheKey = `corner-board:${leagueIds.slice().sort().join("_")}:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const matches = [];
    for (const lid of leagueIds) {
      const day = await buildLeagueDay(lid, targetDate, tz).catch((e) => {
        console.error(`[corner-board] ${lid}: ${e.message}`);
        return null;
      });
      if (!day) continue;
      for (const fx of day.fixtures) {
        if (!fx.homeTeam?.id || !fx.awayTeam?.id) continue;
        const [hRates, aRates] = await Promise.all([
          getTeamCornerRates(fx.homeTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
          getTeamCornerRates(fx.awayTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
        ]);
        const pred = computeCornerPrediction(hRates, aRates);
        matches.push({
          id: fx.id,
          leagueId: lid,
          league: day.league.name,
          leagueFlag: day.league.flag,
          kickoff: fx.startTimestamp,
          status: fx.status,
          firstHalfTotal: pred.firstHalfTotal,
          available: hRates.games + aRates.games > 0,
          home: { name: fx.homeTeam.name, logo: fx.homeTeam.logo, corners: pred.home },
          away: { name: fx.awayTeam.name, logo: fx.awayTeam.logo, corners: pred.away },
        });
      }
    }
    matches.sort((a, b) => (b.firstHalfTotal || 0) - (a.firstHalfTotal || 0));
    const result = { date: targetDate, count: matches.length, matches };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[corner-board] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Odds Generator: scans the selected leagues' UPCOMING fixtures within a time
// window and, for each, returns the SINGLE highest-confidence market whose REAL
// bookmaker odds fall in the chosen range. Markets span goal/result and corner
// lines (see oddsGenerator.js); every price is a real book price, never fair odds.
// `within` = all|1|3|6 (hours from now, today only); `oddsMin`/`oddsMax` bound the
// range; `leagues` is a csv of league ids. Returns the odds ladder for the UI too.
const ODDS_GEN_MAX_FIXTURES = 80; // upper bound on per-request odds/corner fan-out
// This tool is private (not for the public site). The gate code lives ONLY on the
// server — the client never ships it; a user types it and it rides along as the
// `x-odds-pass` header. Override in the environment; falls back to the set code.
const ODDS_GEN_PASS = process.env.ODDS_GEN_PASS || "1211";
// Server-side only: lets the private Telegram bot read the gated feeds (Blend).
export const toolsPass = () => ODDS_GEN_PASS;
router.get("/odds-generator", async (req, res) => {
  const pass = req.get("x-odds-pass") || req.query.pass || "";
  if (String(pass) !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const within = ["1", "3", "6"].includes(String(req.query.within)) ? String(req.query.within) : "all";
  const ODDS_GEN_MARKETS = new Set(["all", "goals", "over", "under", "corner1h", "cornertotal", "dc"]);
  const market = ODDS_GEN_MARKETS.has(String(req.query.market)) ? String(req.query.market) : "all";
  const oddsMin = Number(req.query.oddsMin) > 1 ? Number(req.query.oddsMin) : 1.01;
  const oddsMax = Number(req.query.oddsMax) >= oddsMin ? Number(req.query.oddsMax) : 1000;
  const leagueIds = String(req.query.leagues || "")
    .split(",").map((s) => s.trim()).filter((id) => LEAGUES_BY_ID[id]);

  const ladder = oddsRangeLadder();
  if (!leagueIds.length) {
    return res.json({ date: targetDate, within, market, oddsRange: { min: oddsMin, max: oddsMax }, oddsLadder: ladder, count: 0, matches: [] });
  }

  const key = `${leagueIds.slice().sort().join("_")}:${within}:${market}:${oddsMin}-${oddsMax}`;
  const cacheKey = `odds-gen:${key}:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Time window: only UPCOMING fixtures, optionally within N hours of now.
    const nowSec = Math.floor(Date.now() / 1000);
    const isToday = targetDate === formatDate(new Date(), tz);
    const cutoff = within !== "all" && isToday ? nowSec + Number(within) * 3600 : Infinity;
    const inWindow = (fx) =>
      fx.status === "notstarted" &&
      (!isToday || !fx.startTimestamp || fx.startTimestamp >= nowSec - 600) && // drop already-started today
      (cutoff === Infinity || (fx.startTimestamp && fx.startTimestamp <= cutoff));

    // Gather qualifying fixtures across the selected leagues first, so the pricey
    // odds/corner fetches only run on the fixtures that pass the time filter.
    const targets = [];
    for (const lid of leagueIds) {
      const day = await buildLeagueDay(lid, targetDate, tz).catch((e) => {
        console.error(`[odds-gen] ${lid}: ${e.message}`);
        return null;
      });
      if (!day) continue;
      for (const fx of day.fixtures) {
        if (!fx.homeTeam?.id || !fx.awayTeam?.id || !fx.prediction?.markets) continue;
        if (!inWindow(fx)) continue;
        targets.push({ fx, league: day.league });
      }
    }
    targets.sort((a, b) => (a.fx.startTimestamp || 0) - (b.fx.startTimestamp || 0));
    const capped = targets.slice(0, ODDS_GEN_MAX_FIXTURES);

    const matches = [];
    for (const { fx, league } of capped) {
      const [odds, hRates, aRates] = await Promise.all([
        getFixtureOdds(fx.id).catch(() => null),
        getTeamCornerRates(fx.homeTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
        getTeamCornerRates(fx.awayTeam.id).catch(() => ({ for: null, against: null, games: 0 })),
      ]);
      if (!odds) continue; // no real prices → can't qualify a market on book odds
      const cornerPred = computeCornerPrediction(hRates, aRates);
      const cornersAvailable = hRates.games + aRates.games > 0;
      let cands = oddsCandidates(fx, cornerPred, odds);
      // Corner projections built purely off baselines (no real history) aren't
      // trustworthy — drop them so the pick falls back to the best goal market.
      if (!cornersAvailable) cands = cands.filter((c) => c.group !== "Corners");
      cands = filterByMarket(cands, market); // restrict to the chosen market family
      const pick = bestInRange(cands, oddsMin, oddsMax);
      if (!pick) continue;
      matches.push({
        id: fx.id,
        leagueId: league.id,
        league: league.name,
        leagueFlag: league.flag,
        kickoff: fx.startTimestamp,
        home: { name: fx.homeTeam.name, logo: fx.homeTeam.logo },
        away: { name: fx.awayTeam.name, logo: fx.awayTeam.logo },
        pick,
        qualifyingMarkets: cands.filter((c) => c.bookOdds >= oddsMin && c.bookOdds <= oddsMax).length,
      });
    }
    // Best confidence first — the strongest opportunities on top.
    matches.sort((a, b) => b.pick.probability - a.pick.probability);

    const result = {
      date: targetDate, within, market, oddsRange: { min: oddsMin, max: oddsMax }, oddsLadder: ladder,
      scanned: capped.length, count: matches.length, matches,
    };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[odds-gen] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

router.get("/value", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `value:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Reuses the per-league-day cache shared with /today, /accumulators, /vip.
    const groups = await Promise.all(
      LEAGUES.map((l) =>
        buildLeagueDay(l.id, targetDate, tz).catch((e) => {
          console.error(`[value] ${l.id}: ${e.message}`);
          return null;
        })
      )
    );

    const leagues = groups
      .filter((g) => g && g.fixtures && g.fixtures.length)
      .map((g) => ({ league: g.league, fixtures: g.fixtures }));

    const totalMatches = leagues.reduce((n, g) => n + g.fixtures.length, 0);

    // Fetch odds only for upcoming, predictable fixtures (skip finished and any
    // without a prediction). getFixtureOdds is cached per fixture; the upstream
    // rate limiter serializes the calls so this stays within budget.
    const oddsMap = {};
    for (const g of leagues) {
      for (const fx of g.fixtures) {
        if (fx.status === "finished") continue;
        if (!fx.prediction?.markets || fx.prediction.home == null) continue;
        const odds = await getFixtureOdds(fx.id);
        if (odds) oddsMap[fx.id] = odds;
      }
    }

    const bets = buildValueBets(leagues, oddsMap);
    const result = {
      date: targetDate,
      totalMatches,
      pricedMatches: Object.keys(oddsMap).length,
      bets,
    };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[value] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// The model's "team to score N+ goals" pick for a fixture: the side with the
// higher N+ probability (goals = 1 → team to score at least once; 2 → to bag 2+).
// Returns null when the markets aren't available.
function teamGoalPick(markets, homeName, awayName, goals) {
  const hk = goals === 1 ? "home1Plus" : "home2Plus";
  const ak = goals === 1 ? "away1Plus" : "away2Plus";
  if (!markets || typeof markets[hk] !== "number" || typeof markets[ak] !== "number") return null;
  const homeHigher = markets[hk] >= markets[ak];
  return {
    team: homeHigher ? homeName : awayName,
    side: homeHigher ? "home" : "away",
    marketKey: homeHigher ? hk : ak,
    prob: Math.round(homeHigher ? markets[hk] : markets[ak]),
  };
}
// The "to score N+" selection label used to look up the real book price.
const goalSel = (team, goals) => (goals === 1 ? `${team} to score` : `${team} 2+ goals`);

// Leagues that have UPCOMING fixtures on a date (optionally within N hours), each
// with a count — drives the scan's league picker so the time filter narrows the
// list to leagues that actually have fixtures in the window. Cheap: one
// fixtures-by-date pass (the same source /counts uses), not a per-league build.
router.get("/team-2plus/leagues", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const within = ["1", "3", "6"].includes(String(req.query.within)) ? String(req.query.within) : "all";
  // finished=1 keeps finished-match leagues in the All-day list too (the corner
  // generator browses past days); the 2+ scan omits it and lists upcoming only.
  const includeFinished = req.query.finished === "1";
  // hour = 0..23: narrow to fixtures kicking off in that local (viewer-tz) hour.
  const hourReq = /^\d{1,2}$/.test(String(req.query.hour)) ? Number(req.query.hour) : NaN;
  const hour = hourReq >= 0 && hourReq <= 23 ? hourReq : null;
  const cacheKey = `t2p-leagues:${targetDate}:${within}:f${includeFinished ? 1 : 0}:h${hour ?? "x"}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  const shiftYmd = (ymd, days) => {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const isToday = targetDate === formatDate(new Date(), tz);
  const windowed = within !== "all" && isToday;
  const cutoff = windowed ? nowSec + Number(within) * 3600 : Infinity;
  // Local (viewer-tz) kickoff hour of a fixture, 0..23 — matches the browser's
  // Date#getHours() when tz is the browser's zone, so client and server agree.
  const hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz || undefined, hour: "2-digit", hourCycle: "h23" });
  const hourOf = (ts) => Number(hourFmt.format(new Date(ts * 1000)));

  try {
    // Span the day in the viewer's tz across three UTC dates (boundary safety).
    const utcDates = [shiftYmd(targetDate, -1), targetDate, shiftYmd(targetDate, 1)];
    const lists = await Promise.all(utcDates.map((d) => fetchFixturesByDate(d).catch(() => [])));
    const counts = {};
    const hoursSet = new Set(); // every base-passing fixture's hour → drives the bucket list
    for (const fx of lists.flat()) {
      const id = String(fx.leagueId);
      if (!LEAGUES_BY_ID[id] || !fx.startTimestamp) continue;
      if (formatDate(new Date(fx.startTimestamp * 1000), tz) !== targetDate) continue;
      if (fx.status === "finished" && !includeFinished) continue; // drop finished unless asked
      if (windowed) {
        // "kicking off soon": only not-yet-started fixtures inside the window
        if (fx.status !== "notstarted") continue;
        if (fx.startTimestamp < nowSec - 600 || fx.startTimestamp > cutoff) continue;
      }
      const h = hourOf(fx.startTimestamp);
      hoursSet.add(h);
      if (hour != null && h !== hour) continue; // the chosen hour bucket only, if set
      counts[id] = (counts[id] || 0) + 1;
    }
    const leagues = Object.keys(counts).map((id) => {
      const l = LEAGUES_BY_ID[id];
      return { id: l.id, name: l.name, country: l.country, continent: continentFor(l.country), flag: l.flag, count: counts[id] };
    }).sort((a, b) => a.country.localeCompare(b.country) || a.name.localeCompare(b.name));
    const result = { date: targetDate, within, hour, hours: [...hoursSet].sort((a, b) => a - b), leagues };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[team-2plus/leagues] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// "Team to score 2+ goals" scanner over ONE OR MORE leagues (comma-separated ids).
// mode=backtest grades the model's 2+ pick across each league's finished matches
// over a window (predictions rebuilt from form BEFORE each kickoff — no lookahead),
// aggregated; mode=upcoming lists the pick for each upcoming fixture with its real
// bookmaker price. Every row is tagged with its league so a multi-league scan reads.
router.get("/team-2plus/scan", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const ids = String(req.query.leagues || req.query.league || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const leagues = ids.map((id) => LEAGUES_BY_ID[id]).filter(Boolean);
  if (!leagues.length) return res.status(400).json({ error: "A valid league id is required." });
  const mode = req.query.mode === "backtest" ? "backtest" : "upcoming";
  // market: "1"/"2" = a team to score 1+/2+ (per-team pick, home/away priced
  // separately); "btts"/"over25" = a MATCH-level market (both teams score / 3+
  // total goals) with one probability and price per fixture.
  const marketReq = ["1", "2", "btts", "over25"].includes(String(req.query.goals)) ? String(req.query.goals) : "2";
  const isTeamMarket = marketReq === "1" || marketReq === "2";
  const goals = marketReq === "1" ? 1 : 2;
  const hk = goals === 1 ? "home1Plus" : "home2Plus";
  const ak = goals === 1 ? "away1Plus" : "away2Plus";
  const matchMarketKey = marketReq === "btts" ? "btts" : marketReq === "over25" ? "over25" : null;
  const matchSel = marketReq === "btts" ? "Both teams to score" : "Over 2.5 goals";
  const lgs = leagues.map((l) => ({ id: l.id, name: l.name, flag: l.flag, country: l.country }));
  const idKey = ids.slice().sort().join(",");

  try {
    if (mode === "backtest") {
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 120, 7), 400);
      const cacheKey = `t2p-scan-bt:${idKey}:m${marketReq}:${days}:${tz || "server"}`;
      const cached = cacheGet(cacheKey);
      if (cached) return res.json({ ...cached, fromCache: true });

      const dateSet = new Set();
      for (let i = 1; i <= days; i++) {
        const d = new Date(); d.setDate(d.getDate() - i);
        dateSet.add(formatDate(d, tz));
      }
      const rows = [];
      let hits = 0, probSum = 0;
      for (const league of leagues) {
        const w = await buildLeagueResultsWindow(league.id, dateSet, tz).catch(() => null);
        for (const [date, ms] of Object.entries(w?.perDay || {})) {
          for (const m of ms) {
            const mk = m.prediction?.markets;
            if (!mk) continue;
            if (isTeamMarket) {
              const pick = teamGoalPick(mk, m.homeTeam?.name, m.awayTeam?.name, goals);
              if (!pick) continue;
              // Did the PICKED team actually score the target? (the real event, not
              // the model's yes/no calibration grade — those measure different things).
              const scored = pick.side === "home" ? m.homeScore : m.awayScore;
              const hit = typeof scored === "number" && scored >= goals;
              hits += hit ? 1 : 0; probSum += pick.prob;
              rows.push({
                matchId: m.id, date, leagueId: league.id, leagueName: league.name, leagueFlag: league.flag,
                home: m.homeTeam?.name, away: m.awayTeam?.name,
                homeScore: m.homeScore, awayScore: m.awayScore,
                team: pick.team, side: pick.side, prob: pick.prob, hit,
                homeProb: Math.round(mk[hk]), awayProb: Math.round(mk[ak]),
              });
            } else {
              // Match-level market: both teams to score / 3+ total goals.
              const prob = mk[matchMarketKey];
              if (typeof prob !== "number" || m.homeScore == null || m.awayScore == null) continue;
              const hit = matchMarketKey === "btts" ? (m.homeScore > 0 && m.awayScore > 0) : (m.homeScore + m.awayScore >= 3);
              hits += hit ? 1 : 0; probSum += prob;
              rows.push({
                matchId: m.id, date, leagueId: league.id, leagueName: league.name, leagueFlag: league.flag,
                home: m.homeTeam?.name, away: m.awayTeam?.name,
                homeScore: m.homeScore, awayScore: m.awayScore,
                market: marketReq, selection: matchSel, prob: Math.round(prob), hit,
              });
            }
          }
        }
      }
      rows.sort((a, b) => (b.date.localeCompare(a.date)) || ((b.matchId || 0) - (a.matchId || 0)));
      const total = rows.length;
      const result = {
        mode, market: marketReq, leagues: lgs, league: lgs[0], days,
        summary: { total, hits, hitRate: total ? Math.round(100 * hits / total) : null, avgProb: total ? Math.round(probSum / total) : null },
        rows,
      };
      cacheSet(cacheKey, result, TTL.FIXTURES);
      return res.json({ ...result, fromCache: false });
    }

    // upcoming
    const targetDate = req.query.date || formatDate(new Date(), tz);
    const within = ["1", "3", "6"].includes(String(req.query.within)) ? String(req.query.within) : "all";
    const cacheKey = `t2p-scan-up:${idKey}:m${marketReq}:${targetDate}:${within}:${tz || "server"}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json({ ...cached, fromCache: true });

    // All day: every non-finished fixture for the date stays listed, so the list
    // doesn't shrink as games kick off — a started match becomes "live" instead of
    // vanishing. A Within window is a "kicking off soon" view, so there we keep
    // only not-yet-started fixtures inside the window. Only finished are dropped.
    const nowSec = Math.floor(Date.now() / 1000);
    const isToday = targetDate === formatDate(new Date(), tz);
    const windowed = within !== "all" && isToday;
    const cutoff = windowed ? nowSec + Number(within) * 3600 : Infinity;
    const rows = [];
    for (const league of leagues) {
      const day = await buildLeagueDay(league.id, targetDate, tz).catch(() => null);
      const fixtures = (day?.fixtures || []).filter((fx) => {
        if (!fx.homeTeam?.id || !fx.awayTeam?.id || !fx.prediction?.markets) return false;
        if (fx.status === "finished") return false;
        if (windowed) {
          return fx.status === "notstarted" && fx.startTimestamp &&
            fx.startTimestamp >= nowSec - 600 && fx.startTimestamp <= cutoff;
        }
        return true;
      });
      for (const fx of fixtures) {
        const mk = fx.prediction.markets;
        const odds = await getFixtureOdds(fx.id).catch(() => null);
        if (isTeamMarket) {
          const pick = teamGoalPick(mk, fx.homeTeam.name, fx.awayTeam.name, goals);
          if (!pick) continue;
          // Price BOTH teams' "to score N+" leg, so each side shows its own strength
          // and its own book price — not just the model's favourite.
          const priceSide = (marketKey, teamName) => {
            const p = odds?.best
              ? bestBookOddsForLeg(odds.best, { marketKey, selection: goalSel(teamName, goals) }, mk.winner)
              : null;
            return { odds: p ? p.odds : null, book: p ? p.book : null };
          };
          const homePriced = priceSide(hk, fx.homeTeam.name);
          const awayPriced = priceSide(ak, fx.awayTeam.name);
          const pickedPriced = pick.side === "home" ? homePriced : awayPriced;
          rows.push({
            matchId: fx.id, leagueId: league.id, leagueName: league.name, leagueFlag: league.flag,
            home: fx.homeTeam.name, away: fx.awayTeam.name, status: fx.status,
            homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo, kickoff: fx.startTimestamp,
            team: pick.team, side: pick.side, prob: pick.prob,
            homeProb: Math.round(mk[hk]), awayProb: Math.round(mk[ak]),
            homeOdds: homePriced.odds, homeBook: homePriced.book,
            awayOdds: awayPriced.odds, awayBook: awayPriced.book,
            // picked side kept as bookOdds/bookmaker for back-compat
            bookOdds: pickedPriced.odds, bookmaker: pickedPriced.book,
          });
        } else {
          // Match-level market: one probability + one price per fixture.
          const prob = mk[matchMarketKey];
          if (typeof prob !== "number") continue;
          const p = odds?.best ? bestBookOddsForLeg(odds.best, { marketKey: matchMarketKey, selection: matchSel }, mk.winner) : null;
          rows.push({
            matchId: fx.id, leagueId: league.id, leagueName: league.name, leagueFlag: league.flag,
            home: fx.homeTeam.name, away: fx.awayTeam.name, status: fx.status,
            homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo, kickoff: fx.startTimestamp,
            market: marketReq, selection: matchSel, prob: Math.round(prob),
            bookOdds: p ? p.odds : null, bookmaker: p ? p.book : null,
          });
        }
      }
    }
    // Not-yet-started fixtures first (still bettable), highest prob on top;
    // already-started ("live") matches sink to the bottom for reference.
    const started = (r) => (r.status === "notstarted" ? 0 : 1);
    rows.sort((a, b) => started(a) - started(b) || b.prob - a.prob);
    const result = { mode, market: marketReq, leagues: lgs, league: lgs[0], date: targetDate, within, count: rows.length, rows };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    return res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[team-2plus/scan] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});



// --- Blend Bets: book-gated accumulators + track record --------------------
// Blend Bets: accumulators (3-5x / 7-10x) that fuse the Safe Bets + VIP market
// menus and are gated on REAL bookmaker odds >= 1.20 per leg (not the model's
// fair price). Only fixtures with a published price qualify, so this lazily
// fetches odds for a confidence-ranked shortlist to bound the upstream fan-out.
const BLEND_MIN_BOOK = 1.2;
const BLEND_SHORTLIST = 40;

// Shared Blend Bets pool builder. Confidence-ranks the day's fixtures, fetches
// bookmaker odds for a bounded shortlist, and keeps the safest side per fixture
// whose DISPLAYED odds clear 1.20 — one leg per match. When a fixture carries a
// grade (the record path, finished matches) each leg is settled won/lost, so the
// same code drives both the live slate and the track record.
async function buildBlendPool(leagues, { includeFinished = false } = {}) {
  const ranked = [];
  for (const g of leagues) {
    if (g.league?.friendly) continue; // friendlies are too unpredictable to stake
    if (NO_BET_COUNTRIES.has(g.league?.country) || NO_BET_LEAGUES.has(String(g.league?.id))) continue; // excluded from bet selections
    for (const fx of g.fixtures) {
      if (!fx.homeTeam?.id || !fx.awayTeam?.id) continue;
      if (!includeFinished && fx.status === "finished") continue;
      const cands = blendCandidates(fx);
      if (!cands.length) continue;
      ranked.push({ g, fx, cands, top: Math.max(...cands.map((c) => c.prob)) });
    }
  }
  ranked.sort((a, b) => b.top - a.top);
  const shortlist = ranked.slice(0, BLEND_SHORTLIST);

  const pool = [];
  for (const { g, fx, cands } of shortlist) {
    const odds = await getFixtureOdds(fx.id).catch(() => null);
    if (!odds?.best) continue;
    let pick = null;
    for (const c of cands) {
      const priced = bestBookOddsForLeg(odds.best, { marketKey: c.marketKey, selection: c.selection }, fx.prediction?.markets?.winner);
      if (!priced || priced.odds < BLEND_MIN_BOOK) continue;
      const cand = { ...c, bookOdds: priced.odds, bookmaker: priced.book };
      // A preferred leg (decisive 2+ scorer) beats any non-preferred leg even if
      // its raw probability is lower; among equals, higher model probability wins.
      const beatsPick = !pick
        || (cand.priority || 0) > (pick.priority || 0)
        || ((cand.priority || 0) === (pick.priority || 0) && cand.prob > pick.prob);
      if (beatsPick) pick = cand;
    }
    if (!pick) continue;
    const leg = {
      matchId: fx.id, leagueId: g.league?.id, home: fx.homeTeam.name, away: fx.awayTeam.name,
      homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo,
      league: g.league?.name, leagueFlag: g.league?.flag, kickoff: fx.startTimestamp,
      market: pick.market, marketKey: pick.marketKey, selection: pick.selection,
      probability: pick.prob, odds: Math.round((100 / pick.prob) * 100) / 100,
      bookOdds: pick.bookOdds, bookmaker: pick.bookmaker,
    };
    // Settle when the source fixture is a graded past result.
    if (fx.grade?.grades?.[pick.marketKey]) leg.hit = !!fx.grade.grades[pick.marketKey].hit;
    if (fx.homeScore != null && fx.awayScore != null) { leg.homeScore = fx.homeScore; leg.awayScore = fx.awayScore; }
    pool.push(leg);
  }
  return pool;
}

// "Team to score 2+ goals" accumulator pool. Mirrors buildBlendPool, but every
// leg is fixed to the favoured side's 2+ market (teamGoalPick) and gated on a
// higher book floor — a 2+ prop pays more, so a lower floor would let near-
// certainties with no value in. One leg per fixture; graded when the source is a
// finished result so the same builder backs both the live view and the record.
const TEAM2PLUS_MIN_BOOK = 1.3;
async function buildTeam2PlusPool(leagues, { includeFinished = false } = {}) {
  const ranked = [];
  for (const g of leagues) {
    if (g.league?.friendly) continue; // friendlies are too unpredictable to stake
    if (NO_BET_COUNTRIES.has(g.league?.country) || NO_BET_LEAGUES.has(String(g.league?.id))) continue; // excluded from bet selections
    for (const fx of g.fixtures) {
      if (!fx.homeTeam?.id || !fx.awayTeam?.id || !fx.prediction?.markets) continue;
      if (!includeFinished && fx.status === "finished") continue;
      const pick = teamGoalPick(fx.prediction.markets, fx.homeTeam.name, fx.awayTeam.name, 2);
      if (!pick) continue;
      ranked.push({ g, fx, pick });
    }
  }
  ranked.sort((a, b) => b.pick.prob - a.pick.prob);
  const shortlist = ranked.slice(0, BLEND_SHORTLIST);

  const pool = [];
  for (const { g, fx, pick } of shortlist) {
    const odds = await getFixtureOdds(fx.id).catch(() => null);
    if (!odds?.best) continue;
    const priced = bestBookOddsForLeg(
      odds.best,
      { marketKey: pick.marketKey, selection: goalSel(pick.team, 2) },
      fx.prediction.markets.winner
    );
    if (!priced || priced.odds < TEAM2PLUS_MIN_BOOK) continue;
    const leg = {
      matchId: fx.id, leagueId: g.league?.id, home: fx.homeTeam.name, away: fx.awayTeam.name,
      homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo,
      league: g.league?.name, leagueFlag: g.league?.flag, kickoff: fx.startTimestamp,
      market: "Team Goals", marketKey: pick.marketKey, selection: goalSel(pick.team, 2),
      probability: pick.prob, odds: Math.round((100 / pick.prob) * 100) / 100,
      bookOdds: priced.odds, bookmaker: priced.book,
    };
    if (fx.grade?.grades?.[pick.marketKey]) leg.hit = !!fx.grade.grades[pick.marketKey].hit;
    if (fx.homeScore != null && fx.awayScore != null) { leg.homeScore = fx.homeScore; leg.awayScore = fx.awayScore; }
    pool.push(leg);
  }
  return pool;
}

// Cheap "which of our leagues have a fixture on this date" pass — one
// fixtures-by-date call per spanning UTC date (the same source /counts uses),
// NOT a per-league build. `status` filters to "finished" (record) or
// "notstarted" (upcoming); omit for any. Lets the blend routes rebuild only the
// handful of leagues that actually played, instead of all ~70.
async function leaguesPlayedOn(targetDate, tz, status) {
  const shiftYmd = (ymd, days) => {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  };
  const utcDates = [shiftYmd(targetDate, -1), targetDate, shiftYmd(targetDate, 1)];
  const lists = await Promise.all(utcDates.map((d) => fetchFixturesByDate(d).catch(() => [])));
  const ids = new Set();
  for (const fx of lists.flat()) {
    const id = String(fx.leagueId);
    if (!LEAGUES_BY_ID[id] || !fx.startTimestamp) continue;
    if (formatDate(new Date(fx.startTimestamp * 1000), tz) !== targetDate) continue;
    if (status && fx.status !== status) continue;
    ids.add(id);
  }
  return [...ids];
}

// Leagues with a match on the date — what the cross-league slates actually need to
// build (building the ~100 idle leagues was most of VIP's 60s cold build). Falls
// back to every league if the date probe came back empty (an API blip must never
// freeze an empty slate).
async function activeLeagueIds(targetDate, tz) {
  const ids = await leaguesPlayedOn(targetDate, tz).catch(() => []);
  return ids.length ? ids : LEAGUES.map((l) => String(l.id));
}



router.get("/blend-bets", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  // scope=england restricts the pool to the English pyramid (a separate sidebar
  // view); default scans every league.
  const scope = req.query.scope === "england" ? "england" : "all";
  // band=high stacks more of the same book-priced legs to reach bigger combined
  // odds (10-20 / 20-50); default is the safer 3-5 / 7-10 band. Same pool + model
  // either way — the accumulator just keeps adding the next-strongest leg.
  const band = req.query.band === "high" ? "high" : "low";
  const TIERS = band === "high"
    ? [{ lo: 10, hi: 20 }, { lo: 20, hi: 50 }]
    : [{ lo: 3, hi: 5 }, { lo: 7, hi: 10 }];

  const cacheKey = `blend-bets:${scope}:${band}:${targetDate}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.SLATE);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Only build leagues that actually have an upcoming fixture on the date (or
    // the whole English pyramid for the england scope).
    const poolIds = scope === "england"
      ? LEAGUES.filter((l) => l.country === "England").map((l) => String(l.id))
      : await leaguesPlayedOn(targetDate, tz, "notstarted");
    const groups = await Promise.all(
      poolIds.map((id) => buildLeagueDay(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups
      .filter((g) => g && g.fixtures && g.fixtures.length)
      .map((g) => ({ league: g.league, fixtures: g.fixtures }));

    // includeFinished keeps already-played games in the pool so the day's slate
    // doesn't shrink/reshuffle as matches kick off (predictions are frozen
    // pre-kickoff), and TTL.SLATE freezes the built slate for the day.
    const pool = await buildBlendPool(leagues, { includeFinished: true });
    const slips = TIERS.map((t) => buildBookAccumulator(pool, t.lo, t.hi));
    const result = { date: targetDate, poolSize: pool.length, slips };
    sharedSet(cacheKey, result, TTL.SLATE);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[blend-bets] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// "Team 2+ Goals" accumulators: every leg is a team to score 2+ goals, priced at
// real book odds (>= 1.30), stacked to two combined-odds bands (10-15 / 15-50).
// Uses fill mode so the two tiers keep different leg counts even though 2+ legs
// are chunky. scope=england restricts to the English pyramid; default scans the
// leagues actually playing that day. Slate frozen for the day (TTL.SLATE).
router.get("/team-2plus", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const scope = req.query.scope === "england" ? "england" : "all";
  const TIERS = [{ lo: 10, hi: 15 }, { lo: 15, hi: 50 }];

  const cacheKey = `team-2plus:${scope}:${targetDate}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.SLATE);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    const poolIds = scope === "england"
      ? LEAGUES.filter((l) => l.country === "England").map((l) => String(l.id))
      : await leaguesPlayedOn(targetDate, tz, "notstarted");
    const groups = await Promise.all(
      poolIds.map((id) => buildLeagueDay(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups
      .filter((g) => g && g.fixtures && g.fixtures.length)
      .map((g) => ({ league: g.league, fixtures: g.fixtures }));

    const pool = await buildTeam2PlusPool(leagues, { includeFinished: true });
    const slips = TIERS.map((t) => buildBookAccumulator(pool, t.lo, t.hi, { fill: true }));
    const result = { date: targetDate, poolSize: pool.length, slips };
    sharedSet(cacheKey, result, TTL.SLATE);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[team-2plus] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Team 2+ track record: rebuild the same 2+ accumulators from a past day's
// FINISHED matches (frozen pre-kickoff picks) and grade every leg.
router.get("/team-2plus/results", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  const scope = req.query.scope === "england" ? "england" : "all";
  const TIERS = [{ lo: 10, hi: 15 }, { lo: 15, hi: 50 }];

  const cacheKey = `team-2plus-results:${scope}:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    let ids = await leaguesPlayedOn(targetDate, tz, "finished");
    if (scope === "england") {
      const eng = new Set(LEAGUES.filter((l) => l.country === "England").map((l) => String(l.id)));
      ids = ids.filter((id) => eng.has(String(id)));
    }
    const groups = await Promise.all(
      ids.map((id) => buildLeagueResults(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups
      .filter((g) => g && g.matches && g.matches.length)
      .map((g) => ({ league: g.league, fixtures: g.matches }));

    const pool = await buildTeam2PlusPool(leagues, { includeFinished: true });
    const slips = TIERS.map((t) => buildBookAccumulator(pool, t.lo, t.hi, { fill: true }));
    const result = { date: targetDate, scope, poolSize: pool.length, slips };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[team-2plus-results] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Blend Bets track record: rebuild the same book-gated slips from a past day's
// FINISHED matches (predictions reconstructed pre-kickoff; bookmaker odds still
// retrievable for recent fixtures) and grade each leg against the real result.
router.get("/blend-bets/results", async (req, res) => {
  if (String(req.get("x-odds-pass") || req.query.pass || "") !== ODDS_GEN_PASS) {
    return res.status(401).json({ error: "This tool is private." });
  }
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  // Same band/scope knobs as the generator, so each Blend view has a matching
  // record: band=high grades the 10-20 / 20-50 slips, default the 3-5 / 7-10;
  // scope=england restricts to the English pyramid.
  const scope = req.query.scope === "england" ? "england" : "all";
  const band = req.query.band === "high" ? "high" : "low";
  const TIERS = band === "high"
    ? [{ lo: 10, hi: 20 }, { lo: 20, hi: 50 }]
    : [{ lo: 3, hi: 5 }, { lo: 7, hi: 10 }];

  const cacheKey = `blend-results:${scope}:${band}:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Only rebuild leagues that actually had a FINISHED match on the date.
    let ids = await leaguesPlayedOn(targetDate, tz, "finished");
    if (scope === "england") {
      const eng = new Set(LEAGUES.filter((l) => l.country === "England").map((l) => String(l.id)));
      ids = ids.filter((id) => eng.has(String(id)));
    }
    const groups = await Promise.all(
      ids.map((id) => buildLeagueResults(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups
      .filter((g) => g && g.matches && g.matches.length)
      .map((g) => ({ league: g.league, fixtures: g.matches }));

    const pool = await buildBlendPool(leagues, { includeFinished: true });
    const slips = TIERS.map((t) => buildBookAccumulator(pool, t.lo, t.hi));
    const result = { date: targetDate, band, scope, poolSize: pool.length, slips };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[blend-results] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// VIP Bet track record: rebuild the same per-match VIP builders from a past day's
// FINISHED matches (predictions reconstructed pre-kickoff; legs graded from the
// real score). Mirrors the live /vip's marquee / South America / all-leagues
// split. No corner enrichment — the feed has no per-half corner data to settle,
// and buildVipSlips omits corner legs when no cornerMap is passed.
router.get("/vip/results", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);

  const cacheKey = `vip-results:${targetDate}:${tz || "server"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  try {
    // Only rebuild leagues that actually had a FINISHED match on the date.
    const ids = await leaguesPlayedOn(targetDate, tz, "finished");
    const groups = await Promise.all(
      ids.map((id) => buildLeagueResults(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups
      .filter((g) => g && g.matches && g.matches.length)
      .map((g) => ({ league: g.league, fixtures: g.matches }));

    const marqueeLeagues = leagues.filter((g) => MARQUEE_LEAGUES.has(String(g.league.id)));
    const featured = buildVipSlips(marqueeLeagues, {}, 6);
    const slips = buildVipSlips(leagues, {});
    const saLeagues = leagues.filter((g) => SOUTH_AMERICAN_LEAGUES.has(String(g.league.id)));
    const southAmerica = buildVipSlips(saLeagues, {}, 6, SA_FLOOR);

    const result = { date: targetDate, featured, southAmerica, slips };
    cacheSet(cacheKey, result, TTL.FIXTURES);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[vip-results] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Europe Strongest Matches — a curated, FROZEN daily pool of the strongest
// European predictions that still pay >= 1.50 at the book. Four INDEPENDENT
// categories (win / BTTS / over 2.5 / team to score 2+): a match can appear in
// several, but each on that category's own model probability, never copied.
// Ranked by model probability (strongest first), NOT by odds — the 1.50 floor
// just removes the heavy favourites that pay less than that. Netherlands, Finland, Estonia
// and Iceland are excluded at source. Frozen for the day (TTL.SLATE) with the
// generation timestamp and the book odds captured at generation time, so every
// user sees the same list all day and changing odds never swap a pick out.
const EUROPE_STRONGEST_EXCLUDE = new Set(["Netherlands", "Finland", "Estonia", "Iceland"]);
const STRONGEST_MIN_BOOK = 1.5;   // the selection's own displayed book odds floor
const STRONGEST_MIN_PROB = { win: 55, btts: 55, over25: 55, team2plus: 55, dc: 65 };
const STRONGEST_PER_CATEGORY = 15;

router.get("/europe-strongest", async (req, res) => {
  const tz = req.query.tz;
  const targetDate = req.query.date || formatDate(new Date(), tz);
  // Diagnostic/record mode: also scan already-finished games (using their frozen
  // pre-kickoff predictions) and grade every pick against the final score. Lets
  // us reconstruct what the morning slate would have been after the games have
  // already played. Default (off) keeps the live section to upcoming matches only.
  const includeFinished = req.query.includeFinished === "1" || req.query.finished === "1";

  const cacheKey = `europe-strongest:${includeFinished ? "rec" : "live"}:${targetDate}:${tz || "server"}`;
  const cached = await sharedGet(cacheKey, TTL.SLATE);
  // An empty frozen scan (stored before the guard below existed) is ignored and
  // rebuilt — rebuilding a genuinely quiet day is cheap.
  if (cached && cached.leaguesScanned > 0) return res.json({ ...cached, fromCache: true });

  try {
    // Only European leagues playing that day, minus the excluded countries.
    const ids = await leaguesPlayedOn(targetDate, tz, includeFinished ? undefined : "notstarted");
    const euIds = ids.filter((id) => {
      const l = LEAGUES_BY_ID[id];
      return l && !l.friendly && continentFor(l.country) === "Europe" && !EUROPE_STRONGEST_EXCLUDE.has(l.country) && !NO_BET_LEAGUES.has(String(id));
    });
    const groups = await Promise.all(
      euIds.map((id) => buildLeagueDay(id, targetDate, tz).catch(() => null))
    );
    const leagues = groups.filter((g) => g && g.fixtures && g.fixtures.length);

    const win = [], btts = [], over25 = [], team2plus = [], dc = [];
    for (const g of leagues) {
      const meta = { leagueId: g.league?.id, league: g.league?.name, leagueFlag: g.league?.flag };
      for (const fx of g.fixtures) {
        if (!includeFinished && fx.status === "finished") continue;
        const m = fx.prediction?.markets;
        if (!m || !fx.homeTeam?.id || !fx.awayTeam?.id) continue;
        const odds = await getFixtureOdds(fx.id).catch(() => null); // cached from the day build
        if (!odds?.best) continue;
        const home = fx.homeTeam.name, away = fx.awayTeam.name;
        const base = {
          ...meta, matchId: fx.id, home, away, kickoff: fx.startTimestamp,
          homeLogo: fx.homeTeam.logo, awayLogo: fx.awayTeam.logo,
        };
        // Price a selection at real book odds; qualify only at >= 1.50.
        const price = (marketKey, selection) => {
          const p = bestBookOddsForLeg(odds.best, { marketKey, selection }, m.winner);
          return p && p.odds >= STRONGEST_MIN_BOOK ? p : null;
        };
        // Grade a pick against the final score (record mode only).
        const hs = fx.homeScore, as_ = fx.awayScore;
        const settled = fx.status === "finished" && hs != null && as_ != null;
        const grade = (cat, side) => {
          if (!settled) return {};
          let hit;
          if (cat === "win") hit = m.winner === "home" ? hs > as_ : as_ > hs;
          else if (cat === "btts") hit = hs > 0 && as_ > 0;
          else if (cat === "over25") hit = hs + as_ >= 3;
          else if (cat === "team2plus") hit = (side === "home" ? hs : as_) >= 2;
          else if (cat === "dc") hit = m.winner === "home" ? hs >= as_ : as_ >= hs; // fav or draw
          return { hit: !!hit, homeScore: hs, awayScore: as_ };
        };

        const fav = m.winner === "home" ? home : away;
        const favDcKey = m.winner === "home" ? "dc1x" : "dcx2";
        const favDcProb = m.winner === "home" ? m.dc1x : m.dcx2;
        if (typeof m.win === "number" && m.win >= STRONGEST_MIN_PROB.win) {
          const p = price("winner", `${fav} to win`);
          if (p) win.push({ ...base, team: fav, selection: `${fav} to win`, market: "Match Result", probability: Math.round(m.win), odds: p.odds, bookmaker: p.book, ...grade("win") });
        }
        if (typeof m.btts === "number" && m.btts >= STRONGEST_MIN_PROB.btts) {
          const p = price("btts", "Both teams to score");
          if (p) btts.push({ ...base, selection: "Both teams to score", market: "BTTS", probability: Math.round(m.btts), odds: p.odds, bookmaker: p.book, ...grade("btts") });
        }
        if (typeof m.over25 === "number" && m.over25 >= STRONGEST_MIN_PROB.over25) {
          const p = price("over25", "Over 2.5 goals");
          if (p) over25.push({ ...base, selection: "Over 2.5 goals", market: "Total Goals", probability: Math.round(m.over25), odds: p.odds, bookmaker: p.book, ...grade("over25") });
        }
        const pick = teamGoalPick(m, home, away, 2);
        if (pick && pick.prob >= STRONGEST_MIN_PROB.team2plus) {
          const p = price(pick.marketKey, goalSel(pick.team, 2));
          if (p) team2plus.push({ ...base, team: pick.team, selection: goalSel(pick.team, 2), market: "Team Goals", probability: pick.prob, odds: p.odds, bookmaker: p.book, ...grade("team2plus", pick.side) });
        }
        if (typeof favDcProb === "number" && favDcProb >= STRONGEST_MIN_PROB.dc) {
          const p = price(favDcKey, `${fav} or draw`);
          if (p) dc.push({ ...base, team: fav, selection: `${fav} or draw`, market: "Double Chance", probability: Math.round(favDcProb), odds: p.odds, bookmaker: p.book, ...grade("dc") });
        }
      }
    }

    // Rank each category by model probability (then better price as a tiebreak).
    const rank = (arr) => arr
      .sort((a, b) => b.probability - a.probability || a.odds - b.odds)
      .slice(0, STRONGEST_PER_CATEGORY);
    const categories = {
      win: rank(win), btts: rank(btts), over25: rank(over25), team2plus: rank(team2plus), dc: rank(dc),
    };
    const result = {
      date: targetDate,
      generatedAt: new Date().toISOString(),
      minOdds: STRONGEST_MIN_BOOK,
      leaguesScanned: leagues.length,
      categories,
    };
    // Freeze the day's pool, shared by every instance — but never an EMPTY scan
    // while European leagues are playing: that means the league builds failed
    // (cold start / feed hiccup), and freezing it blanked the section for the whole
    // day (seen for tz=UTC). Hold an empty result for 5 minutes, then retry.
    if (leagues.length || !euIds.length) sharedSet(cacheKey, result, TTL.SLATE);
    else cacheSet(cacheKey, result, 300);
    res.json({ ...result, fromCache: false });
  } catch (err) {
    console.error(`[europe-strongest] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Evaluate one market key against a fixture's model markets. Returns
// { prob, selection, marketKey, team } or null. marketKey null = no book price
// available in the feed for that market (over 1.5 / 3.5).
// `side` ("home" | "away" | null) pins the team-side markets — to win, double
// chance, team to score 1+/2+ — to that side instead of the model's pick. Match
// totals and BTTS have no side and ignore it.
export const SIDE_MARKETS = new Set(["win", "dc", "team2plus", "team1plus"]);
function evalChatMarket(key, m, home, away, side = null) {
  const num = (x) => typeof x === "number";
  if (side === "home" || side === "away") {
    const H = side === "home", team = H ? home : away;
    switch (key) {
      case "win": { const p = H ? m.homeWin : m.awayWin; return num(p) ? { prob: p, selection: `${team} to win`, marketKey: "winner", winnerSide: side, team } : null; }
      case "dc": { const p = H ? m.dc1x : m.dcx2; return num(p) ? { prob: p, selection: `${team} or draw`, marketKey: H ? "dc1x" : "dcx2", team } : null; }
      case "team2plus": { const p = H ? m.home2Plus : m.away2Plus; return num(p) ? { prob: p, selection: goalSel(team, 2), marketKey: H ? "home2Plus" : "away2Plus", team } : null; }
      case "team1plus": { const p = H ? m.home1Plus : m.away1Plus; return num(p) ? { prob: p, selection: goalSel(team, 1), marketKey: H ? "home1Plus" : "away1Plus", team } : null; }
      default: break; // totals / BTTS: no side — fall through to the normal evaluation
    }
  }
  switch (key) {
    case "over25": return num(m.over25) ? { prob: m.over25, selection: "Over 2.5 goals", marketKey: "over25" } : null;
    case "over15": return num(m.over15) ? { prob: m.over15, selection: "Over 1.5 goals", marketKey: "over15" } : null;
    case "over35": return num(m.over35) ? { prob: m.over35, selection: "Over 3.5 goals", marketKey: "over35" } : null;
    case "under25": return num(m.over25) ? { prob: 100 - m.over25, selection: "Under 2.5 goals", marketKey: "over25" } : null;
    case "under15": return num(m.over15) ? { prob: 100 - m.over15, selection: "Under 1.5 goals", marketKey: "over15" } : null;
    case "under35": return num(m.over35) ? { prob: 100 - m.over35, selection: "Under 3.5 goals", marketKey: "over35" } : null;
    case "btts": return num(m.btts) ? { prob: m.btts, selection: "Both teams to score", marketKey: "btts" } : null;
    case "win": { const fav = m.winner === "home" ? home : away; return num(m.win) ? { prob: m.win, selection: `${fav} to win`, marketKey: "winner", team: fav } : null; }
    case "dc": { const k = m.winner === "home" ? "dc1x" : "dcx2"; const p = m.winner === "home" ? m.dc1x : m.dcx2; const fav = m.winner === "home" ? home : away; return num(p) ? { prob: p, selection: `${fav} or draw`, marketKey: k, team: fav } : null; }
    case "team2plus": { const pick = teamGoalPick(m, home, away, 2); return pick ? { prob: pick.prob, selection: goalSel(pick.team, 2), marketKey: pick.marketKey, team: pick.team } : null; }
    case "team1plus": { const pick = teamGoalPick(m, home, away, 1); return pick ? { prob: pick.prob, selection: goalSel(pick.team, 1), marketKey: pick.marketKey, team: pick.team } : null; }
    default: return null;
  }
}

// ---- Shared by runAsk (searches) and runAcca (custom accumulators) ---------------

// The parser's day tokens → concrete dates in the caller's timezone + a label.
// A weekday name → its next occurrence (today if it's that day); "weekend" → the
// upcoming Sat+Sun (just Sunday if today is already Sunday).
function resolveAskDays(params, tz) {
  const shiftN = (ymd, n) => { const [y, mo, d] = ymd.split("-").map(Number); const dt = new Date(Date.UTC(y, mo - 1, d)); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
  const today = formatDate(new Date(), tz);
  const todayDow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=Sun … 6=Sat
  const DOW = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
  const resolveDay = (tok) => {
    if (tok === "tomorrow") return { dates: [shiftN(today, 1)], label: "tomorrow" };
    if (tok === "weekend") {
      if (todayDow === 0) return { dates: [today], label: "this weekend" };
      if (todayDow === 6) return { dates: [today, shiftN(today, 1)], label: "this weekend" };
      const sat = shiftN(today, 6 - todayDow);
      return { dates: [sat, shiftN(sat, 1)], label: "this weekend" };
    }
    if (tok in DOW) {
      const delta = (DOW[tok] - todayDow + 7) % 7; // 0 = today
      return { dates: [shiftN(today, delta)], label: tok.charAt(0).toUpperCase() + tok.slice(1) };
    }
    return { dates: [today], label: "today" };
  };
  // Union every requested day, dedup + sort dates, join the labels.
  const dayTokens = Array.isArray(params.days) && params.days.length ? params.days : [params.date || "today"];
  const resolved = dayTokens.map(resolveDay);
  return {
    today,
    targetDates: [...new Set(resolved.flatMap((r) => r.dates))].sort(),
    dateLabel: [...new Set(resolved.map((r) => r.label))].join(" & "),
  };
}

// Scope + include/exclude filters (see chatbot.js extractFilters). League-level
// terms (league/country/continent/friendlies/cups) prune whole leagues BEFORE the
// scan; team terms are matched per fixture. Include = keep if ANY include term
// matches; exclude = drop if ANY exclude term matches.
// betSafe (accumulators): also bar NO_BET leagues/countries and friendlies, like
// every other bet engine — unless the user explicitly asked for friendlies.
// allow (Set of league ids, optional): the Telegram bot's featured leagues — every
// league outside it is dropped from the scan.
function askScope(params, tz, { betSafe = false, allow = null } = {}) {
  const inc = params.include || [], exc = params.exclude || [];
  const filterSig = [...inc.map((t) => `+${t.kind}:${t.ids?.join(".") || t.value || ""}`), ...exc.map((t) => `-${t.kind}:${t.ids?.join(".") || t.value || ""}`)].join(",");
  const leagueHit = (t, lg) => {
    if (!lg) return false;
    switch (t.kind) {
      case "league": return t.ids.includes(String(lg.id));
      case "country": return lg.country === t.value;
      case "continent": return continentFor(lg.country) === t.value;
      case "friendlies": return /friendl/i.test(lg.name);
      case "cups": return CUP_RX.test(lg.name);
      default: return false;
    }
  };
  const teamRx = new Map([...inc, ...exc].filter((t) => t.kind === "team").map((t) => [t.value, new RegExp(`\\b${t.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)]));
  const teamHit = (t, fx) => teamRx.get(t.value).test(normText(fx.homeTeam.name)) || teamRx.get(t.value).test(normText(fx.awayTeam.name));
  const incHasTeam = inc.some((t) => t.kind === "team");
  const wantsFriendlies = inc.some((t) => t.kind === "friendlies");
  const matchedTeamTerms = new Set();

  const leagueIdsFor = async (targetDate) => {
    let leagueIds;
    if (params.scope === "league" && params.leagueId) leagueIds = [params.leagueId];
    else if (params.scope === "top-europe") leagueIds = TOP_EUROPE_IDS.filter((id) => LEAGUES_BY_ID[id]);
    else if (params.scope === "europe-top5") leagueIds = EUROPE_TOP5_IDS.filter((id) => LEAGUES_BY_ID[id]);
    else if (params.scope === "europe-other") {
      const other = new Set(EUROPE_OTHER_IDS);
      leagueIds = (await leaguesPlayedOn(targetDate, tz, "notstarted")).filter((id) => other.has(String(id)));
    } else {
      const all = await leaguesPlayedOn(targetDate, tz, "notstarted");
      if (params.scope === "all") leagueIds = all;
      else { const cont = CONTINENT_OF_SCOPE[params.scope]; leagueIds = all.filter((id) => LEAGUES_BY_ID[id] && continentFor(LEAGUES_BY_ID[id].country) === cont); }
    }
    return leagueIds.filter((id) => {
      if (allow && !allow.has(String(id))) return false;
      const lg = LEAGUES_BY_ID[id];
      if (betSafe && lg && (NO_BET_COUNTRIES.has(lg.country) || NO_BET_LEAGUES.has(String(id)) || (!wantsFriendlies && (lg.friendly || /friendl/i.test(lg.name))))) return false;
      if (exc.some((t) => leagueHit(t, lg))) return false;
      // With only league-level includes we can skip non-matching leagues outright.
      if (inc.length && !incHasTeam && !inc.some((t) => leagueHit(t, lg))) return false;
      return true;
    });
  };

  const keepFixture = (fx, g) => {
    if (teamRx.size) for (const [v] of teamRx) if (teamHit({ value: v }, fx)) matchedTeamTerms.add(v);
    if (exc.some((t) => t.kind === "team" && teamHit(t, fx))) return false;
    if (inc.length && !inc.some((t) => (t.kind === "team" ? teamHit(t, fx) : leagueHit(t, LEAGUES_BY_ID[g.league?.id] || g.league)))) return false;
    return true;
  };

  // A team term that matched no fixture at all is almost always a typo or a
  // nickname ("man utd") — say so rather than silently returning nothing.
  const filterNotes = () => [...inc, ...exc]
    .filter((t) => t.kind === "team" && !matchedTeamTerms.has(t.value))
    .map((t) => `${t.label} didn't match any team, league or country in the fixtures scanned.`);

  // With an allowlist, say when the user named something the bot doesn't feature
  // instead of silently returning nothing.
  const allowNotes = () => {
    if (!allow) return [];
    const out = [];
    if (params.scope === "league" && params.leagueId && !allow.has(String(params.leagueId))) out.push(`${params.leagueName || "That league"} isn't featured in the bot.`);
    for (const t of inc) if (t.kind === "league" && !t.ids.some((id) => allow.has(String(id)))) out.push(`${t.label} isn't featured in the bot.`);
    if (out.length) out.push("The bot covers Europe top 5 (UEFA comps + top 5 leagues and their second and third tiers), the rest of Europe, South America's top flights, and the AFC Champions League Elite/Two.");
    return out;
  };

  return { filterSig: `${filterSig}${allow ? "|bot" : ""}`, leagueIdsFor, keepFixture, filterNotes: () => [...filterNotes(), ...allowNotes()], filters: { include: inc.map((t) => t.label), exclude: exc.map((t) => t.label) } };
}

// Compact model snapshot so a follow-up ("why this one?") can be explained from the
// same numbers that selected it.
function modelSnapshot(fx) {
  const pr = fx.prediction || {}, m = pr.markets || {};
  return {
    home: pr.home, draw: pr.draw, away: pr.away,
    homeForm: (pr.homeForm || []).join(""), awayForm: (pr.awayForm || []).join(""),
    homeGoalsFor: pr.homeGoalsFor, homeGoalsAgainst: pr.homeGoalsAgainst,
    awayGoalsFor: pr.awayGoalsFor, awayGoalsAgainst: pr.awayGoalsAgainst,
    xgHome: m.xgHome, xgAway: m.xgAway, over25: m.over25, btts: m.btts,
  };
}

// A side filter only shapes team-side markets; say so when the query has none,
// rather than silently ignoring "home"/"away".
function sideNotes(params) {
  if (!params.side || params.markets.some((k) => SIDE_MARKETS.has(k))) return [];
  return [`Home/away doesn't apply to ${params.markets.length ? "over/under or BTTS (whole-match markets)" : "this"} — showing both sides.`];
}

// Natural-language query → every fixture where ALL requested markets clear the
// probability (and optional odds) bar, priced on real bookmaker odds. Public, no
// external LLM. Shared by GET /ask (the web chatbot) and the Telegram bot, so both
// answer identically.
// The Telegram bot's match list: every not-yet-started fixture in the given leagues on
// a day token ("today" | "tomorrow" | "weekend"), soonest first. One fixtures-by-date
// call per UTC date (same cheap source as leaguesPlayedOn), cached briefly.
export async function upcomingMatchesFor(dayTok, tz, allow) {
  const { targetDates } = resolveAskDays({ days: [dayTok] }, tz);
  const cacheKey = `bot-matches:${targetDates.join("_")}:${tz || "server"}:${allow ? allow.size : "all"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;
  const shift = (ymd, n) => { const [y, m, d] = ymd.split("-").map(Number); const dt = new Date(Date.UTC(y, m - 1, d)); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10); };
  const utc = [...new Set(targetDates.flatMap((d) => [shift(d, -1), d, shift(d, 1)]))];
  const lists = await Promise.all(utc.map((d) => fetchFixturesByDate(d).catch(() => [])));
  const seen = new Set(), out = [];
  for (const fx of lists.flat()) {
    const lid = String(fx.leagueId);
    if (seen.has(fx.id) || !LEAGUES_BY_ID[lid] || (allow && !allow.has(lid))) continue;
    if (fx.status !== "notstarted" || !fx.startTimestamp) continue;
    const date = formatDate(new Date(fx.startTimestamp * 1000), tz);
    if (!targetDates.includes(date)) continue;
    seen.add(fx.id);
    out.push({ id: String(fx.id), leagueId: lid, home: fx.home, away: fx.away, kickoff: fx.startTimestamp, date });
  }
  out.sort((a, b) => a.kickoff - b.kickoff || a.home.localeCompare(b.home));
  cacheSet(cacheKey, out, 5 * 60);
  return out;
}

// `only` ({ fixtureIds, leagueIds }) narrows the scan to picked matches (the bot's
// match list). A single picked match is always shown with its numbers — the % bar is
// dropped — since the user asked about that game, not for whatever clears the bar.
export async function runAsk(rawQ, tz, { allow = null, only = null } = {}) {
  const q = String(rawQ || "").trim().slice(0, 300);

  const params = parseQuery(q, LEAGUES);
  if (only?.fixtureIds?.length) params.minProb = 0;
  const marketLabels = params.markets.map((k) => CHAT_MARKETS.find((x) => x.key === k)?.label || k);
  if (!params.markets.length) {
    return { query: q, params, count: 0, matches: [], note: "I couldn't spot a market in that. Try one of: over 2.5, over 1.5, BTTS, to win, double chance, team to score 2+, team to score." };
  }

  const { today, targetDates, dateLabel } = resolveAskDays(params, tz);
  const scope = askScope(params, tz, { allow });

  const cacheKey = `ask:${params.scope}:${params.leagueId || ""}:${params.markets.join(",")}:${params.side || ""}:${params.minProb}:${params.oddsMin}-${params.oddsMax}:${params.within}:${targetDates.join("_")}:${tz || "server"}:${scope.filterSig}${only ? `:only=${(only.fixtureIds || []).join(".")}/${(only.leagueIds || []).join(".")}` : ""}`;
  // The count ("5 games") isn't in the key: the full ranked list is cached once and
  // cut to N on the way out, so "5 games" and "10 games" share one scan. The
  // caller's own query/params replace the cached ones (same filters by key).
  const shape = (r, fromCache) => ({
    ...r, query: q, params, fromCache,
    limit: params.limit || null,
    matches: params.limit ? r.matches.slice(0, params.limit) : r.matches,
  });
  const cached = cacheGet(cacheKey);
  if (cached) return shape(cached, true);

  const nowSec = Math.floor(Date.now() / 1000);

  // Scan a single date: resolve its leagues, build each league-day, collect the
  // fixtures that clear every requested market's probability + odds bar.
  const scanDate = async (targetDate) => {
    let leagueIds = await scope.leagueIdsFor(targetDate);
    if (only?.leagueIds) leagueIds = leagueIds.filter((id) => only.leagueIds.includes(String(id)));
    const isToday = targetDate === today;
    const windowed = params.within !== "all" && isToday;
    const cutoff = windowed ? nowSec + Number(params.within) * 3600 : Infinity;

    const groups = await Promise.all(leagueIds.map((id) => buildLeagueDay(id, targetDate, tz).catch(() => null)));
    const out = [];
    for (const g of groups) {
      if (!g?.fixtures?.length) continue;
      for (const fx of g.fixtures) {
        if (fx.status === "finished") continue;
        if (windowed && !(fx.status === "notstarted" && fx.startTimestamp >= nowSec - 600 && fx.startTimestamp <= cutoff)) continue;
        const m = fx.prediction?.markets;
        if (!m || !fx.homeTeam?.id || !fx.awayTeam?.id) continue;
        const home = fx.homeTeam.name, away = fx.awayTeam.name;
        if (!scope.keepFixture(fx, g)) continue;
        if (only?.fixtureIds && !only.fixtureIds.includes(String(fx.id))) continue;

        const evals = params.markets.map((k) => [k, evalChatMarket(k, m, home, away, params.side)]);
        if (evals.some(([, e]) => !e || e.prob < params.minProb)) continue;

        const odds = await getFixtureOdds(fx.id).catch(() => null);
        const priced = {};
        let ok = true;
        for (const [k, e] of evals) {
          let bo = null, bk = null;
          if (e.marketKey && odds?.best) {
            const p = bestBookOddsForLeg(odds.best, { marketKey: e.marketKey, selection: e.selection }, e.winnerSide || m.winner);
            if (p) { bo = p.odds; bk = p.book; }
          }
          if (params.oddsMin != null && (bo == null || bo < params.oddsMin)) { ok = false; break; }
          if (params.oddsMax != null && (bo == null || bo > params.oddsMax)) { ok = false; break; }
          priced[k] = { label: CHAT_MARKETS.find((x) => x.key === k)?.label || k, selection: e.selection, prob: Math.round(e.prob), odds: bo, bookmaker: bk, team: e.team || null };
        }
        if (!ok) continue;

        const score = Math.round(params.markets.reduce((s, k) => s + priced[k].prob, 0) / params.markets.length);
        out.push({ matchId: fx.id, leagueId: g.league?.id, league: g.league?.name, leagueFlag: g.league?.flag, home, away, kickoff: fx.startTimestamp, status: fx.status, date: targetDate, score, markets: priced, model: modelSnapshot(fx) });
      }
    }
    return { leaguesScanned: leagueIds.length, matches: out };
  };

  const scans = await Promise.all(targetDates.map(scanDate));
  const matches = scans.flatMap((s) => s.matches).sort((a, b) => b.score - a.score);
  const leaguesScanned = scans.reduce((s, r) => s + r.leaguesScanned, 0);

  const result = { query: q, params, marketLabels, date: dateLabel, dates: targetDates, leaguesScanned, count: matches.length, matches: matches.slice(0, 60), filters: scope.filters, filterNotes: [...scope.filterNotes(), ...sideNotes(params)] };
  cacheSet(cacheKey, result, TTL.FIXTURES);
  return shape(result, false);
}

// ---- Custom accumulators -----------------------------------------------------------
//
// "a few games that add up to 3+ odds tomorrow" → one leg per match (the safest
// selection the books actually price), stacked to reach the target COMBINED BOOK
// odds. Days / region / filters / markets come from the same parser as runAsk; no
// markets named = any market Blend draws from. Same leg floor as Blend (book odds
// ≥ 1.20), only not-yet-started matches, and bet-safe scoping (no friendlies / no-bet
// leagues unless asked).

const ACCA_MIN_LEG = BLEND_MIN_BOOK;
const ACCA_SHORTLIST = 40;

// Choose one leg per match so the combined book odds land in [lo, hi] with the
// HIGHEST joint model probability — solved exactly (dynamic programming over the
// strongest matches), not greedily. `pool` holds every priced candidate per match
// ("to score @1.20" and "2+ goals @1.80" for the same game); legs = N fixes the
// count, legs = 0 lets the optimiser pick whatever count gives the best chance.
// State = (legs used, combined log-odds in 0.01 buckets); above the target the
// odds are capped (when there's no ceiling) so equivalent states merge.
function pickAccaLegs(pool, { lo, hi, legs, maxLegs: legCap = 0 }) {
  const byMatch = new Map();
  for (const l of pool) {
    if (!byMatch.has(l.matchId)) byMatch.set(l.matchId, []);
    byMatch.get(l.matchId).push(l);
  }
  const matches = [...byMatch.values()]
    .map((ls) => ls.sort((a, b) => b.probability - a.probability))
    .sort((a, b) => b[0].probability - a[0].probability)
    .slice(0, 25);
  const target = Math.log(lo), ceil = hi ? Math.log(hi) : Infinity, cap = hi ? ceil : target;
  const maxLegs = legs || legCap || 12, B = 0.01; // exact count, else "no more than" cap, else free

  let dp = new Map([["0|0", { lp: 0, sum: 0, picks: [] }]]);
  for (const cands of matches) {
    const next = new Map(dp); // skipping this match is always allowed
    for (const [key, st] of dp) {
      const k = Number(key.slice(0, key.indexOf("|")));
      if (k >= maxLegs) continue;
      for (const l of cands) {
        const sum = st.sum + Math.log(l.bookOdds);
        if (sum > ceil + 1e-9) continue;
        const nk = `${k + 1}|${Math.round(Math.min(sum, cap) / B)}`;
        const lp = st.lp + Math.log(l.probability / 100);
        const cur = next.get(nk);
        if (!cur || lp > cur.lp) next.set(nk, { lp, sum, picks: [...st.picks, l] });
      }
    }
    dp = next;
  }
  let best = null;
  for (const st of dp.values()) {
    if (!st.picks.length || (legs && st.picks.length !== legs)) continue;
    if (st.sum < target - 1e-9 || st.sum > ceil + 1e-9) continue;
    if (!best || st.lp > best.lp) best = st;
  }
  return best ? best.picks : null;
}

const accaSlip = (legs) => {
  const round2 = (x) => Math.round(x * 100) / 100;
  const book = legs.reduce((p, l) => p * l.bookOdds, 1);
  const fair = legs.reduce((p, l) => p * (100 / l.probability), 1);
  const prob = legs.reduce((p, l) => p * (l.probability / 100), 1);
  return {
    legs: [...legs].sort((a, b) => a.kickoff - b.kickoff),
    legCount: legs.length,
    combinedBookOdds: round2(book),
    combinedFairOdds: round2(fair),
    combinedProbability: round2(prob * 100),
  };
};

// q = plain-English scope (days/region/filters/markets/bar); acca = { target, max, legs }.
export async function runAcca(rawQ, acca, tz, { allow = null } = {}) {
  const q = String(rawQ || "").trim().slice(0, 300);
  const params = parseQuery(q, LEAGUES);
  const lo = Math.max(1.1, Math.min(1000, Number(acca?.target) || 3));
  const hiRaw = Number(acca?.max) || 0;
  const hi = hiRaw > lo ? Math.min(5000, hiRaw) : null;
  const legs = Math.max(0, Math.min(12, Math.round(Number(acca?.legs) || 0)));
  const maxLegs = legs ? 0 : Math.max(0, Math.min(12, Math.round(Number(acca?.maxLegs) || 0))); // "not more than N"
  const marketLabels = params.markets.map((k) => CHAT_MARKETS.find((x) => x.key === k)?.label || k);

  const { targetDates, dateLabel } = resolveAskDays(params, tz);
  const scope = askScope(params, tz, { betSafe: true, allow });
  const spec = { target: lo, max: hi, legs, maxLegs, minProb: params.minProb, markets: marketLabels, side: params.side || null };
  const cacheKey = `acca:${params.scope}:${params.leagueId || ""}:${params.markets.join(",")}:${params.side || ""}:${params.minProb}:${lo}-${hi || ""}:${legs}:${maxLegs}:${targetDates.join("_")}:${tz || "server"}:${scope.filterSig}`;
  const cached = cacheGet(cacheKey);
  if (cached) return { ...cached, query: q, fromCache: true };

  // 1) Candidate legs per not-yet-started fixture (model only, no odds calls yet).
  const ranked = [];
  let leaguesScanned = 0;
  for (const targetDate of targetDates) {
    const leagueIds = await scope.leagueIdsFor(targetDate);
    leaguesScanned += leagueIds.length;
    const groups = await Promise.all(leagueIds.map((id) => buildLeagueDay(id, targetDate, tz).catch(() => null)));
    for (const g of groups) {
      if (!g?.fixtures?.length) continue;
      for (const fx of g.fixtures) {
        const m = fx.prediction?.markets;
        if (fx.status !== "notstarted" || !m || !fx.homeTeam?.id || !fx.awayTeam?.id) continue;
        if (!scope.keepFixture(fx, g)) continue;
        const home = fx.homeTeam.name, away = fx.awayTeam.name;
        // Named markets → those; a side with no market → that side's team markets
        // (win, double chance, to score 1+/2+); otherwise Blend's full menu.
        const keys = params.markets.length ? params.markets : params.side ? [...SIDE_MARKETS] : null;
        const cands = keys
          ? keys.map((k) => evalChatMarket(k, m, home, away, params.side)).filter((e) => e?.marketKey).map((e) => ({ marketKey: e.marketKey, selection: e.selection, prob: e.prob, market: e.selection, winnerSide: e.winnerSide }))
          : blendCandidates(fx);
        const usable = cands.filter((c) => c.prob >= params.minProb);
        if (usable.length) ranked.push({ g, fx, cands: usable, top: Math.max(...usable.map((c) => c.prob)) });
      }
    }
  }

  // 2) Price the strongest fixtures; keep the safest priced leg per match.
  ranked.sort((a, b) => b.top - a.top);
  const pool = [];
  for (const { g, fx, cands } of ranked.slice(0, ACCA_SHORTLIST)) {
    const odds = await getFixtureOdds(fx.id).catch(() => null);
    if (!odds?.best) continue;
    const model = modelSnapshot(fx);
    for (const c of cands) {
      const priced = bestBookOddsForLeg(odds.best, { marketKey: c.marketKey, selection: c.selection }, c.winnerSide || fx.prediction?.markets?.winner);
      if (!priced || priced.odds < ACCA_MIN_LEG) continue;
      pool.push({
        matchId: fx.id, leagueId: g.league?.id, home: fx.homeTeam.name, away: fx.awayTeam.name,
        league: g.league?.name, leagueFlag: g.league?.flag, kickoff: fx.startTimestamp,
        market: c.market, marketKey: c.marketKey, selection: c.selection,
        probability: Math.round(c.prob), bookOdds: priced.odds, bookmaker: priced.book, model,
      });
    }
  }

  // 3) Main slip + one alternative built from the legs that are left.
  const slips = [];
  const first = pickAccaLegs(pool, { lo, hi, legs, maxLegs });
  if (first) {
    slips.push(accaSlip(first));
    const used = new Set(first.map((l) => l.matchId));
    const rest = pool.filter((l) => !used.has(l.matchId));
    const second = pickAccaLegs(rest, { lo, hi, legs, maxLegs });
    if (second) slips.push(accaSlip(second));
  }

  let note = null;
  if (!slips.length) {
    // Highest product reachable with one leg per match (each match's longest leg).
    const longest = new Map();
    for (const l of pool) if (!longest.has(l.matchId) || l.bookOdds > longest.get(l.matchId)) longest.set(l.matchId, l.bookOdds);
    const maxReach = [...longest.values()].sort((x, y) => y - x).slice(0, legs || maxLegs || longest.size).reduce((p, o) => p * o, 1);
    const matches = longest.size;
    note = !pool.length
      ? `No priced legs ${dateLabel} for that${scope.filters.include.length ? " filter" : ""}. Accas leave out friendlies and your no-bet leagues (say “friendlies only” to build from friendlies) — try another day, market or region.`
      : legs && pool.length < legs
        ? `Only ${pool.length} priced leg${pool.length === 1 ? "" : "s"} available ${dateLabel} — ask for fewer legs or another day.`
        : `Couldn't reach ${lo}${hi ? `–${hi}` : "+"} with ${legs ? `${legs} legs` : maxLegs ? `at most ${maxLegs} legs` : "the available legs"}${params.minProb > 55 ? ` of ${params.minProb}%+` : ""} ${dateLabel} (${matches} priced matches; the most they reach is @${maxReach.toFixed(2)}). Try a lower target${legs ? " or more legs" : ""}.`;
  }

  const result = { query: q, spec, date: dateLabel, dates: targetDates, leaguesScanned, poolSize: new Set(pool.map((l) => l.matchId)).size, slips, note, filters: scope.filters, filterNotes: scope.filterNotes() };
  cacheSet(cacheKey, result, TTL.FIXTURES);
  return { ...result, fromCache: false };
}

router.get("/ask", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Ask something, e.g. “top Europe teams likely for over 2.5 and BTTS”." });
  try {
    res.json(await runAsk(q, req.query.tz));
  } catch (err) {
    console.error(`[ask] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

export default router;

// Building blocks for the research agent (routes/agentReport.js), which screens a
// time window of fixtures on the same league-day builds, odds and team history.
export { buildLeagueDay, getFixtureOdds, getTeamEvents, getFixtureInjuryRows, fixturesOnDateCached, formatDate };
