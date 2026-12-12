import { useState, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import MatchCentre from "../components/MatchCentre.jsx";
import { useFollows } from "../follows";
import FoulsCentre, { FOULS_LEAGUE_IDS } from "../components/FoulsCentre.jsx";

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Parse a "YYYY-MM-DD" string (from the date picker) into a LOCAL-midnight Date,
// avoiding the UTC shift that `new Date("YYYY-MM-DD")` would introduce.
function parseYmd(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// The viewer's IANA timezone (e.g. "America/New_York"). Sent to the API so the
// server buckets matches into the correct calendar day for the user instead of
// using its own (UTC, on Vercel) clock.
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

async function fetchFixtures(leagueId, date) {
  const tz = encodeURIComponent(TZ);
  const url =
    leagueId === "today"
      ? `/api/today?date=${date}&tz=${tz}`
      : leagueId === "euro-domestic"
      ? `/api/euro-domestic?tz=${tz}&from=${date}&days=${STANDOUT_WINDOW}`
      : leagueId === "standouts"
      ? `/api/standouts?tz=${tz}&from=${date}&days=${STANDOUT_WINDOW}`
      : `/api/fixtures/${leagueId}?date=${date}&tz=${tz}`;
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed (${res.status})`);
  }
  return res.json();
}

// Live scores across every league in one cheap call, polled every 30s. Returns
// a Map of fixtureId → { home, away, elapsed, status } so a card can overlay the
// running score without re-fetching the (edge-cached) fixtures list.
async function fetchLive() {
  const res = await fetch("/api/live");
  if (!res.ok) return { live: [] };
  return res.json();
}
function useLiveMap() {
  const { data } = useQuery({
    queryKey: ["live"],
    queryFn: fetchLive,
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
    staleTime: 25000,
  });
  const map = new Map();
  for (const m of data?.live || []) map.set(m.id, m);
  return map;
}

// Compact live indicator label from the API-Football short status + minute.
function liveLabel(l) {
  if (l.status === "HT") return "HT";
  if (l.status === "P" || l.status === "PEN") return "PENS";
  if (l.status === "BT" || l.status === "ET") return l.elapsed != null ? `ET ${l.elapsed}'` : "ET";
  return l.elapsed != null ? `${l.elapsed}'` : "LIVE";
}

// Match-level goal markets shown as pills on every card.
// Short, fixed-width label for a team in the compact 1X2 result row. Prefer an
// existing short code; otherwise abbreviate the name to its first three letters.
function teamCode(t) {
  const s = (t?.shortName || t?.name || "").trim();
  if (!s) return "—";
  return (s.length <= 4 ? s : s.slice(0, 3)).toUpperCase();
}

// Single-letter position code for the cramped mobile player rows: Goalkeeper→G,
// Defender→D, Midfielder→M, Attacker/Forward→F.
function posCode(pos) {
  if (!pos) return "";
  const p = pos.toLowerCase();
  if (p.startsWith("goal") || p === "gk" || p === "g") return "G";
  if (p.startsWith("def") || p === "d") return "D";
  if (p.startsWith("mid") || p === "m") return "M";
  if (p.startsWith("att") || p.startsWith("for") || p === "f" || p === "a") return "F";
  return pos[0].toUpperCase();
}

// API-Football id for the World Cup — the only competition we show player props
// for (national-team props lean on club-season form; see backend players.js).
const WORLD_CUP_ID = 1;

// The four per-player markets, in display order.
const PLAYER_MARKETS = [
  { key: "score", label: "Score" },
  { key: "shotOnTarget", label: "SoT" },
  { key: "foul", label: "Foul" },
  { key: "fouled", label: "Fouled" },
  { key: "tackle", label: "Tackle" },
];

async function fetchPlayerProps(fixtureId, clubSeason) {
  const res = await fetch(`/api/match/${fixtureId}/players?season=${clubSeason}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed (${res.status})`);
  }
  return res.json();
}

async function fetchCorners(fixtureId, homeId, awayId) {
  const res = await fetch(`/api/match/${fixtureId}/corners?homeTeamId=${homeId}&awayTeamId=${awayId}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed (${res.status})`);
  }
  return res.json();
}

// Prediction-type filter chips. 1+ and 2+ are per-team markets, so a match
// qualifies if EITHER team meets the threshold (we take the higher of the two).
// Each filter reads a value off the whole prediction (markets + top-level probs).
// `min` overrides the default keep-threshold where the market's natural range
// differs: O1.5 is usually high (so only surface strong ones), draws never reach
// 50% (so a lower bar finds the genuinely draw-leaning matches).
// `sides` (team-side markets only) lets the Home / Away toggle pin the filter to
// one team instead of whichever side is stronger.
const FILTERS = [
  { key: "win", label: "Win", value: (p) => p.markets.win ?? 0,
    sides: { home: (p) => p.markets.homeWin ?? 0, away: (p) => p.markets.awayWin ?? 0 } },
  // Double chance: Either = the favourite's cover (stronger of 1X / X2); Home = 1X,
  // Away = X2. DC runs high by nature (home-or-draw averages ~70%), so the bar is
  // 75%: over 5,908 matches that kept 35% of games, which landed 79.7%.
  { key: "dc", label: "DC", value: (p) => Math.max(p.markets.dc1x ?? 0, p.markets.dcx2 ?? 0), min: 75,
    sides: { home: (p) => p.markets.dc1x ?? 0, away: (p) => p.markets.dcx2 ?? 0 } },
  { key: "onePlus", label: "1+", value: (p) => Math.max(p.markets.home1Plus ?? 0, p.markets.away1Plus ?? 0),
    sides: { home: (p) => p.markets.home1Plus ?? 0, away: (p) => p.markets.away1Plus ?? 0 } },
  { key: "twoPlus", label: "2+", value: (p) => Math.max(p.markets.home2Plus ?? 0, p.markets.away2Plus ?? 0),
    sides: { home: (p) => p.markets.home2Plus ?? 0, away: (p) => p.markets.away2Plus ?? 0 } },
  { key: "over15", label: "O1.5", value: (p) => p.markets.over15 ?? 0, min: 70 },
  { key: "over25", label: "O2.5", value: (p) => p.markets.over25 ?? 0 },
  { key: "btts", label: "BTTS", value: (p) => p.markets.btts ?? 0 },
  { key: "draw", label: "Draw", value: (p) => p.draw ?? 0, min: 30 },
];
const FILTER_BY_KEY = Object.fromEntries(FILTERS.map((f) => [f.key, f]));
const FILTER_THRESHOLD = 50; // default keep-threshold for a "prediction type" filter
const filterMin = (key) => FILTER_BY_KEY[key]?.min ?? FILTER_THRESHOLD;
// The value a filter ranks/keeps by, honouring the Home / Away toggle where the
// market has sides (totals / BTTS / draw ignore it).
const filterValue = (key, side) => {
  const f = FILTER_BY_KEY[key];
  return side !== "either" && f?.sides ? f.sides[side] : f.value;
};
const SIDE_OPTIONS = [["either", "Either"], ["home", "🏠 Home"], ["away", "✈️ Away"]];

// "Starting within" windows for today's slate (hours; "all" = no time filter).
const WINDOWS = [
  { key: "all", label: "All day" },
  { key: "3", label: "Next 3h" },
  { key: "6", label: "Next 6h" },
  { key: "12", label: "Next 12h" },
];

// Kick-off hour chip, e.g. 6 → "6 AM" (= matches starting 6:00–6:59).
const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;

// Status segments for the "Live / Upcoming / Finished" filter on busy days.
const STATUS_SEGMENTS = [
  { key: "all", label: "All" },
  { key: "live", label: "Live" },
  { key: "upcoming", label: "Upcoming" },
  { key: "finished", label: "Finished" },
];

// Standout Teams + Europe → Domestic: fixtures are paged in windows of this many days.
const STANDOUT_WINDOW = 3;
// How many windows back ‹ Prev can page (30 × 3 days ≈ the 90-day server limit).
const HISTORY_WINDOWS = 30;

// Europe → Domestic view: which European competition the side(s) played this week.
const EURO_COMPS = [["UCL", "Champions League"], ["UEL", "Europa League"], ["UECL", "Conference League"]];

// Continent chips for the Today view (shown only when >1 is present that day).
const CONTINENT_ORDER = ["Europe", "South America", "North America", "Asia", "Africa", "International", "Other"];

// Gentle pulse for the live dot (state indication, not decoration for its own
// sake); disabled under reduced-motion.
const pulseCSS = `
@keyframes ffPulse { 0%,100%{ opacity:1; transform:scale(1) } 50%{ opacity:.3; transform:scale(.7) } }
.ff-live-dot { animation: ffPulse 1.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce){ .ff-live-dot { animation: none } }
`;

// Color coding: green 70+, yellow-green 50-69, yellow 35-49, red below 35.
function pctColor(p) {
  if (p >= 70) return "#2ecc71";
  if (p >= 50) return "#9acd32";
  if (p >= 35) return "#f1c40f";
  return "#e74c3c";
}
function tint(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return `rgba(${r},${g},${b},0.16)`;
}

export default function FixturesPage({ leagueId, date, onDateChange, focusMatchId, onOpenMatch, liveView = false }) {
  const follows = useFollows();
  // The viewed date is app-wide (shared with the sidebar's date selector), so
  // picking a day in either place keeps the whole app in sync.
  const setDate = onDateChange;
  const [filterMarket, setFilterMarket] = useState("all");
  const [filterSide, setFilterSide] = useState("either"); // either | home | away (team-side markets)
  const sideApplies = Boolean(FILTER_BY_KEY[filterMarket]?.sides);
  const effSide = sideApplies ? filterSide : "either";
  const [statusFilter, setStatusFilter] = useState(liveView ? "live" : "all"); // all | live | upcoming | finished
  const [withinFilter, setWithinFilter] = useState("all"); // all | 3 | 6 | 12 (hours, today only)
  const [hourFilter, setHourFilter] = useState("all");     // "all" | 0..23 — kickoff-hour bucket
  // Multi-select: an array of league ids. Empty = all leagues.
  const [leagueFilter, setLeagueFilter] = useState([]);
  // Kick-off / within / region / league filters live in one Filters panel (a
  // bottom sheet on phones, a dropdown on wider screens) so the first screen
  // shows matches, not filter chrome.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [continentFilter, setContinentFilter] = useState("all"); // Today view only
  // The model disclaimer sits behind the ⓘ by the date (and as a one-line footer
  // under the list) instead of a 3-line block above every list.
  const [noteOpen, setNoteOpen] = useState(false);
  useEffect(() => {
    if (!filtersOpen) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setFiltersOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filtersOpen]);
  const toggleLeague = (id) =>
    setLeagueFilter((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const dateInputRef = useRef(null);
  const dateStr = ymd(date);
  // Europe → Domestic: domestic league matches of clubs with a Champions / Europa /
  // Conference League game within a week either side. Like Standout Teams it pages
  // in 3-day windows instead of using the app-wide date, and swaps the kick-off hour
  // filter for a day filter.
  const isEuroDom = leagueId === "euro-domestic";
  const [compFilter, setCompFilter] = useState("all"); // all | UCL | UEL | UECL (euro view)
  // Standout Teams: the season's outstanding sides (all leagues) and their fixtures,
  // paged STANDOUT_WINDOW days at a time (Next › / ‹ Prev), starting today.
  const isStandouts = leagueId === "standouts";
  const [winOffset, setWinOffset] = useState(0); // windows ahead of today (negative = history)
  const [standoutFilter, setStandoutFilter] = useState("all"); // "all" | "elite" | "hot"
  const winStart = (() => { const d = startOfToday(); d.setDate(d.getDate() + winOffset * STANDOUT_WINDOW); return d; })();
  const winEnd = (() => { const d = new Date(winStart); d.setDate(d.getDate() + STANDOUT_WINDOW - 1); return d; })();
  const winStr = ymd(winStart);
  // Each windowed section starts on the next 3 days.
  useEffect(() => { setWinOffset(0); setHourFilter("all"); setFiltersOpen(false); }, [leagueId]);
  const multiDay = isEuroDom || isStandouts;
  const isToday = !multiDay && dateStr === ymd(startOfToday());
  const isTodayView = leagueId === "today" || multiDay;
  // The date the response must be for (null = not date-keyed).
  const viewKey = multiDay ? winStr : dateStr;

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["fixtures", leagueId, multiDay ? winStr : dateStr],
    queryFn: () => fetchFixtures(leagueId, multiDay ? winStr : dateStr),
    // Keep the list visible while a new date loads (v5) — but only within the same
    // section, so switching sections never shows the previous section's matches.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey?.[1] === leagueId ? prev : undefined),
    // A busy day returns progressively (partial slate + remaining leagues still
    // building server-side). Poll until it's complete so the rest fill in on
    // their own instead of the user having to reload.
    // The Live view also re-reads the list every minute so kick-offs and full-
    // times move between Live / Upcoming / Finished without a reload.
    refetchInterval: (query) => (query.state.data?.partial ? 4000 : liveView ? 60000 : false),
  });

  // Live scores overlay (polled every 30s). Only relevant when viewing today.
  const liveMap = useLiveMap();

  // True while a heavy day is still filling in server-side (biggest leagues
  // shown first; the rest arrive over the next few seconds).
  const isPartial = !!data?.partial && (viewKey == null || data?.date === viewKey);

  // While navigating to a new date, react-query keeps the PREVIOUS day's list on
  // screen (placeholderData) with isLoading=false — so a slow day (a cold cross-
  // league build) would show yesterday's matches under the new date. Both
  // endpoints echo the date they built for, so if it doesn't match the selected
  // day we're still loading it: show the spinner instead of the wrong-day list.
  const loadedDate = data?.date;
  const showLoading = isLoading || (viewKey != null && loadedDate != null && loadedDate !== viewKey);

  // Moving to a new day repopulates which leagues are playing, so drop the
  // league filter to avoid a stale selection that hides everything.
  const goToDate = (next) => { setLeagueFilter([]); setContinentFilter("all"); setHourFilter("all"); setDate(next); };
  const shift = (days) =>
    goToDate((() => {
      const next = new Date(date);
      next.setDate(next.getDate() + days);
      return next;
    })());

  // Normalize both the single-league and cross-league ("today") responses into
  // a common list of { league, fixtures } groups, then apply the prediction
  // filter inside each group.
  // Youth sides (U18 / U-21 friendlies and the like) are left out of the
  // cross-league lists — they're thin on data and crowd out senior football. A
  // league's own page still lists them.
  let groups = isTodayView
    ? (data?.leagues || [])
        .map((g) => ({ league: g.league, season: g.season, fixtures: (g.fixtures || []).filter((f) => !isYouthFixture(f)) }))
        .filter((g) => g.fixtures.length)
    : data?.league
    ? [{ league: data.league, season: data.season, fixtures: data.fixtures || [] }]
    : [];

  if (filterMarket !== "all") {
    const valueOf = filterValue(filterMarket, effSide);
    const min = filterMin(filterMarket);
    groups = groups
      .map((g) => ({
        ...g,
        fixtures: g.fixtures
          .filter((f) => f.prediction?.markets && valueOf(f.prediction) >= min)
          .sort((a, b) => valueOf(b.prediction) - valueOf(a.prediction)),
      }))
      .filter((g) => g.fixtures.length > 0);
  }

  const totalFixtures = groups.reduce((n, g) => n + g.fixtures.length, 0);

  // A fixture's live status. The 30s live poll is more current than the
  // edge-cached feed, so a match counts as live if it's in the live map even
  // when the cached status still says upcoming.
  // Classify by KICKOFF TIME, not just the feed's status field: the /today feed
  // is edge-cached (up to ~24h), so a match that has already kicked off and even
  // finished can still say "notstarted". Live is authoritative from the 30s live
  // poll; anything whose kickoff is still in the future is upcoming; anything past
  // kickoff that isn't live is treated as finished (never left in "upcoming").
  const statusOf = (fx) => {
    if (liveMap.has(fx.id) || fx.status === "inprogress") return "live";
    const ts = fx.startTimestamp ? fx.startTimestamp * 1000 : 0;
    if (ts) return ts > Date.now() ? "upcoming" : "finished";
    return fx.status === "finished" ? "finished" : "upcoming";
  };

  // Optional "starting within" window (today only) — keep matches kicking off
  // within the horizon, mirroring the Props Finder filter, to streamline a busy
  // slate down to the imminent games.
  const withinCutoff =
    isToday && withinFilter !== "all" ? Date.now() + Number(withinFilter) * 3600 * 1000 : Infinity;
  // A finite window streamlines to what's still to come: keep live + matches
  // kicking off within the horizon, drop already-finished ones. "All day" keeps
  // everything.
  const passWithin = (fx) => {
    if (withinCutoff === Infinity) return true;
    if (statusOf(fx) === "finished") return false;
    return !fx.startTimestamp || fx.startTimestamp * 1000 <= withinCutoff;
  };

  // Continent filter (Today view): narrows to one continent, on top of the
  // status/league/within filters. Continents present today drive the chip row.
  const continentsInView = isTodayView
    ? CONTINENT_ORDER.filter((c) => groups.some((g) => (g.league.continent || "Other") === c))
    : [];
  const matchesContinent = (league) => continentFilter === "all" || (league.continent || "Other") === continentFilter;

  // Kick-off hour buckets (Today view, any date): the distinct local kickoff
  // hours present that day, so you can zoom to "matches starting 6–7 AM" etc.
  const kickoffHour = (fx) => (fx.startTimestamp
    ? (multiDay ? Number(ymd(new Date(fx.startTimestamp * 1000)).replace(/-/g, "")) : new Date(fx.startTimestamp * 1000).getHours())
    : null);
  const bucketLabel = (h) => multiDay
    ? new Date(Math.floor(h / 10000), Math.floor(h / 100) % 100 - 1, h % 100).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })
    : hourLabel(h);
  const euroComps = (fx) => ["home", "away"].flatMap((sd) => [fx.euro?.[sd]?.prev?.comp, fx.euro?.[sd]?.next?.comp]);
  const passComp = (fx) => (!isEuroDom || compFilter === "all" || euroComps(fx).includes(compFilter))
    && (!isStandouts || standoutFilter === "all"
      || (standoutFilter === "elite" && (fx.standout?.home?.elite || fx.standout?.away?.elite))
      || (standoutFilter === "hot" && (fx.standout?.home?.hot?.clears || fx.standout?.away?.hot?.clears)));
  // Only hours that have a match in the chosen region/leagues (the picked hour
  // stays listed so it can be switched off).
  const hourBuckets = isTodayView
    ? [...new Set([
        ...groups
          .filter((g) => matchesContinent(g.league) && (!leagueFilter.length || leagueFilter.includes(String(g.league.id))))
          .flatMap((g) => g.fixtures.map(kickoffHour)),
        ...(hourFilter !== "all" ? [Number(hourFilter)] : []),
      ].filter((h) => h != null))].sort((a, b) => a - b)
    : [];
  const passHour = (fx) => !isTodayView || hourFilter === "all" || kickoffHour(fx) === Number(hourFilter);

  // Fixtures the status filter applies to (post prediction + league + time filter),
  // for both the counts on the segmented control and the actual filtering.
  const statusBase = groups
    .flatMap((g) => g.fixtures.map((fx) => ({ fx, league: g.league, season: g.season })))
    .filter((x) => (!isTodayView || !leagueFilter.length || leagueFilter.includes(String(x.league.id)))
      && (!isTodayView || matchesContinent(x.league)) && passWithin(x.fx) && passHour(x.fx) && passComp(x.fx));

  const statusCounts = {
    all: statusBase.length,
    live: statusBase.filter((x) => statusOf(x.fx) === "live").length,
    upcoming: statusBase.filter((x) => statusOf(x.fx) === "upcoming").length,
    finished: statusBase.filter((x) => statusOf(x.fx) === "finished").length,
  };
  // If the chosen bucket empties out (e.g. the last live match ends), fall back
  // to All so the view is never mysteriously blank.
  // The Live view falls back to the next kick-offs rather than the whole day.
  const effStatus = statusFilter !== "all" && statusCounts[statusFilter] === 0
    ? (liveView && statusFilter === "live" && statusCounts.upcoming > 0 ? "upcoming" : "all")
    : statusFilter;
  const liveEmpty = liveView && statusFilter === "live" && statusCounts.live === 0;

  // "My matches": today's fixtures for followed teams / leagues (before filters).
  const myMatches = leagueId === "today" && !liveView && follows.count
    ? groups
        .flatMap((g) => g.fixtures.map((fx) => ({ fx, league: g.league, season: g.season })))
        .filter((x) => follows.isMine(x.fx, x.league))
        .sort((a, b) => (a.fx.startTimestamp ?? Infinity) - (b.fx.startTimestamp ?? Infinity))
    : null;

  // Leagues offered in the filter dropdown. A league qualifies only if it has a
  // match that survives BOTH active filters — the "within" window AND the status
  // segment — so picking "Upcoming" stops offering leagues whose games have all
  // finished. Uses effStatus, not statusFilter, so the list always describes what
  // is actually on screen even when an emptied bucket falls back to All.
  //
  // Already-selected leagues stay listed even when they no longer qualify:
  // hiding a checked box would leave a filter active with no way to switch it off.
  const inCurrentView = (fx) => passWithin(fx) && passHour(fx) && passComp(fx) && (effStatus === "all" || statusOf(fx) === effStatus);

  // "Serbia Super Liga" — the flag alone isn't enough to tell leagues apart, so
  // prefix the country. Skipped when the league name already carries it
  // (e.g. "Argentina Primera C"), which would otherwise read twice.
  const leagueLabel = (l) =>
    !l.country || l.name.toLowerCase().startsWith(l.country.toLowerCase())
      ? l.name
      : `${l.country} ${l.name}`;

  // Leagues offered in the filter dropdown, sorted alphabetically by their shown
  // label (country-prefixed) rather than left in fixture-group order.
  const dayLeagues = isTodayView
    ? groups
        .filter((g) => (g.fixtures.some(inCurrentView) && matchesContinent(g.league)) || leagueFilter.includes(String(g.league.id)))
        .map((g) => ({
          id: String(g.league.id),
          name: g.league.name,
          flag: g.league.flag,
          country: g.league.country,
        }))
        .sort((a, b) => leagueLabel(a).localeCompare(leagueLabel(b)))
    : [];

  // Filters panel: which sections apply to this view, and how many are set
  // (the badge on the Filters button, so an active filter is never forgotten).
  const showHourFilter = isTodayView && (hourBuckets.length > 1 || hourFilter !== "all");
  const showRegionFilter = isTodayView && continentsInView.length > 1;
  const showLeagueFilter = isTodayView && dayLeagues.length > 1;
  const hasFilterPanel = showHourFilter || isToday || showRegionFilter || showLeagueFilter;
  const activeFilterCount = (hourFilter !== "all" ? 1 : 0) + (isToday && withinFilter !== "all" ? 1 : 0)
    + (continentFilter !== "all" ? 1 : 0) + (leagueFilter.length ? 1 : 0);
  const resetFilters = () => { setHourFilter("all"); setWithinFilter("all"); setContinentFilter("all"); setLeagueFilter([]); };

  // The cross-league "today" view reads best as one time-ordered list rather
  // than league-by-league. Flatten every group into a single stream, carrying
  // each fixture's league/season so the card can still show its competition.
  // Default sort is by kickoff; with a prediction filter active we keep the
  // strongest-first ranking that filter implies.
  const flatToday = isTodayView
    ? (() => {
        let flat = statusBase.filter((x) => effStatus === "all" || statusOf(x.fx) === effStatus);
        if (filterMarket === "all") {
          flat.sort((a, b) => (a.fx.startTimestamp ?? Infinity) - (b.fx.startTimestamp ?? Infinity));
        } else {
          const valueOf = filterValue(filterMarket, effSide);
          flat.sort((a, b) => valueOf(b.fx.prediction) - valueOf(a.fx.prediction));
        }
        return flat;
      })()
    : null;

  // Single-league view: apply the status filter within each league group.
  const displayGroups = isTodayView
    ? groups
    : groups
        .map((g) => ({
          ...g,
          fixtures: g.fixtures.filter((fx) => (effStatus === "all" || statusOf(fx) === effStatus) && passWithin(fx)),
        }))
        .filter((g) => g.fixtures.length > 0);

  // Visible count after all filters (drives the empty state for the today view).
  const visibleCount = isTodayView
    ? flatToday.length
    : displayGroups.reduce((n, g) => n + g.fixtures.length, 0);

  const prettyDate = date.toLocaleDateString(undefined, {
    weekday: "short", month: "short", day: "numeric",
  });

  return (
    <div style={styles.page}>
      <style>{pulseCSS}</style>
      {multiDay ? (
        <div className="ff-datebar" style={{ ...styles.dateBar, paddingRight: 52 }}>
          <button
            style={{ ...styles.navBtn, ...(winOffset <= -HISTORY_WINDOWS ? { opacity: 0.35, cursor: "default" } : {}) }}
            disabled={winOffset <= -HISTORY_WINDOWS}
            onClick={() => { setHourFilter("all"); setLeagueFilter([]); setWinOffset((o) => Math.max(-HISTORY_WINDOWS, o - 1)); }}
            aria-label="Previous 3 days"
            title="Previous 3 days"
          >
            ‹
          </button>
          <div style={styles.euroBanner}>
            <span style={styles.euroBannerTitle}>
              {winStart.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}
              {" – "}
              {winEnd.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}
              {winOffset === 0 && <span style={{ ...styles.todayTag, marginLeft: 8 }}>Next 3 days</span>}
              {winOffset < 0 && <span style={{ ...styles.todayTag, marginLeft: 8 }}>History</span>}
              {winOffset < 0 && (
                <button style={styles.backToNow} onClick={() => { setHourFilter("all"); setLeagueFilter([]); setWinOffset(0); }}>
                  Back to now ›
                </button>
              )}
            </span>
            {winOffset < 0 && data?.record && data?.from === winStr && (
              <span style={styles.historyRecord}>
                {isEuroDom ? "European clubs" : "Standout sides"}: {data.record.W}W {data.record.D}D {data.record.L}L
                {" · "}{data.record.played} match{data.record.played === 1 ? "" : "es"}
                {data.record.winnerTotal > 0 && (
                  <> · model winner {data.record.winnerHits}/{data.record.winnerTotal} ({Math.round((100 * data.record.winnerHits) / data.record.winnerTotal)}%)</>
                )}
              </span>
            )}
            <span style={styles.euroBannerSub}>
              {isEuroDom
                ? "League matches of clubs with a Champions, Europa or Conference League game within a week"
                : data?.standouts != null
                ? `Fixtures for the season's ${data.standouts} standout teams${data.inForm ? ` + ${data.inForm} in form` : ""} across ${data.leaguesScanned} leagues`
                : "Fixtures for the season's standout teams across all leagues"}
            </span>
          </div>
          <button
            style={styles.navBtn}
            onClick={() => { setHourFilter("all"); setLeagueFilter([]); setWinOffset((o) => o + 1); }}
            aria-label="Next 3 days"
            title="Next 3 days"
          >
            ›
          </button>
          <button
            className="ff-infobtn"
            style={styles.infoBtn}
            onClick={() => setNoteOpen((o) => !o)}
            aria-expanded={noteOpen}
            aria-label="About this section"
            title="About this section"
          >
            ⓘ
          </button>
        </div>
      ) : liveView ? (
        <div className="ff-datebar" style={styles.dateBar}>
          <div style={styles.liveBanner}>
            <span className="ff-live-dot" style={styles.liveBannerDot} aria-hidden="true" />
            <span>{liveEmpty ? "Nothing live right now — next kick-offs below" : `${statusCounts.live} live · scores update every 30 seconds`}</span>
          </div>
        </div>
      ) : (
      <div className="ff-datebar" style={styles.dateBar}>
        <button style={styles.navBtn} onClick={() => shift(-1)} aria-label="Previous day">
          ‹
        </button>
        {/* The real date input overlays the whole control (transparent, full-size)
            so a tap lands directly on it — the reliable way to open the native
            picker on iOS Safari, where showPicker()/focus() on a hidden input
            does nothing. */}
        <label style={styles.dateLabel} aria-label="Pick a date" title="Pick a date">
          <span style={styles.dateLabelIcon} aria-hidden="true">📅</span>
          {prettyDate}
          {isToday && <span style={styles.todayTag}>Today</span>}
          <input
            ref={dateInputRef}
            type="date"
            value={dateStr}
            onChange={(e) => e.target.value && goToDate(parseYmd(e.target.value))}
            onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }}
            style={styles.dateInput}
          />
        </label>
        <button style={styles.navBtn} onClick={() => shift(1)}>›</button>
        <button
          className="ff-infobtn"
          style={styles.infoBtn}
          onClick={() => setNoteOpen((o) => !o)}
          aria-expanded={noteOpen}
          aria-label="About these predictions"
          title="About these predictions"
        >
          ⓘ
        </button>
      </div>
      )}

      {!showLoading && !isError && totalFixtures > 0 && (
        <div className="ff-statusbar" style={styles.statusBar}>
          <div className="ff-seggroup" style={styles.segGroup} role="tablist" aria-label="Filter by match status">
            {STATUS_SEGMENTS.map((s) => {
              const count = statusCounts[s.key];
              const disabled = s.key !== "all" && count === 0;
              const active = effStatus === s.key;
              const isLive = s.key === "live";
              return (
                <button
                  key={s.key}
                  role="tab"
                  aria-selected={active}
                  disabled={disabled}
                  onClick={() => setStatusFilter(s.key)}
                  className="ff-segbtn"
                  style={{
                    ...styles.segBtn,
                    ...(active ? (isLive ? styles.segBtnLiveActive : styles.segBtnActive) : {}),
                    ...(disabled ? styles.segBtnDisabled : {}),
                  }}
                >
                  {isLive && count > 0 && <span className="ff-live-dot" style={styles.segDot} />}
                  <span>{s.label}</span>
                  <span style={styles.segCount}>{count}</span>
                </button>
              );
            })}
          </div>
          {hasFilterPanel && (
            <button
              className="ff-filtersbtn"
              style={{ ...styles.filtersBtn, ...(activeFilterCount ? styles.filtersBtnOn : {}) }}
              onClick={() => setFiltersOpen((o) => !o)}
              aria-haspopup="dialog"
              aria-expanded={filtersOpen}
              aria-label={activeFilterCount ? `Filters (${activeFilterCount} on)` : "Filters"}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
                <path d="M2 3.5h12M4.5 8h7M6.5 12.5h3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none" />
              </svg>
              <span className="ff-filterstext">Filters</span>
              {activeFilterCount > 0 && <span style={styles.filtersBadge}>{activeFilterCount}</span>}
            </button>
          )}
          {filtersOpen && hasFilterPanel && (
            <>
              <div className="ff-sheetscrim" style={styles.sheetScrim} onClick={() => setFiltersOpen(false)} />
              <div className="ff-sheet" style={styles.sheet} role="dialog" aria-label="Filters">
                <div style={styles.sheetHead}>
                  <span style={styles.sheetTitle}>Filters</span>
                  {activeFilterCount > 0 && <button style={styles.sheetReset} onClick={resetFilters}>Reset</button>}
                  <button style={styles.sheetClose} onClick={() => setFiltersOpen(false)} aria-label="Close filters">✕</button>
                </div>
                <div style={styles.sheetBody}>
                  {isToday && (
                    <FilterSection label="Within">
                      {WINDOWS.map((w) => (
                        <SheetChip key={w.key} on={withinFilter === w.key} onClick={() => setWithinFilter(w.key)}>{w.label}</SheetChip>
                      ))}
                    </FilterSection>
                  )}
                  {showHourFilter && (
                    <FilterSection label={multiDay ? "Day" : "Kick-off"}>
                      <SheetChip on={hourFilter === "all"} onClick={() => setHourFilter("all")}>{multiDay ? "Any day" : "Any time"}</SheetChip>
                      {hourBuckets.map((h) => (
                        <SheetChip key={h} on={String(hourFilter) === String(h)} onClick={() => setHourFilter(String(h))}>{bucketLabel(h)}</SheetChip>
                      ))}
                    </FilterSection>
                  )}
                  {showRegionFilter && (
                    <FilterSection label="Region">
                      <SheetChip on={continentFilter === "all"} onClick={() => { setContinentFilter("all"); setLeagueFilter([]); }}>All</SheetChip>
                      {continentsInView.map((c) => (
                        <SheetChip key={c} on={continentFilter === c} onClick={() => { setContinentFilter(c); setLeagueFilter([]); }}>{c}</SheetChip>
                      ))}
                    </FilterSection>
                  )}
                  {showLeagueFilter && (
                    <FilterSection label={`Leagues${leagueFilter.length ? ` · ${leagueFilter.length} picked` : ""}`} column>
                      <div style={styles.sheetLeagues}>
                        <label style={styles.menuItem}>
                          <input type="checkbox" checked={leagueFilter.length === 0} onChange={() => setLeagueFilter([])} />
                          <span>All leagues</span>
                        </label>
                        {dayLeagues.map((l) => (
                          <label key={l.id} style={styles.menuItem}>
                            <input type="checkbox" checked={leagueFilter.includes(l.id)} onChange={() => toggleLeague(l.id)} />
                            <span style={styles.menuItemText}>{l.flag} {leagueLabel(l)}</span>
                          </label>
                        ))}
                      </div>
                    </FilterSection>
                  )}
                </div>
                <div style={styles.sheetFoot}>
                  <button style={styles.sheetDone} onClick={() => setFiltersOpen(false)}>
                    Show {statusCounts[effStatus]} {statusCounts[effStatus] === 1 ? "match" : "matches"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {!showLoading && !isError && totalFixtures > 0 && isStandouts && (
        <div className="ff-continentbar" style={styles.continentBar}>
          <button
            style={{ ...styles.contChip, ...(standoutFilter === "all" ? styles.contChipActive : {}) }}
            onClick={() => { setStandoutFilter("all"); setLeagueFilter([]); }}
          >
            All
          </button>
          <button
            title="Scored in 90%+ of league games, won 65%+, 60%+ at home, 55%+ away"
            style={{ ...styles.contChip, ...(standoutFilter === "elite" ? styles.contChipActive : {}) }}
            onClick={() => { setStandoutFilter("elite"); setLeagueFilter([]); }}
          >
            ★ Elite only
          </button>
          <button
            title="Clear the standout bars on their last 8 league games"
            style={{ ...styles.contChip, ...(standoutFilter === "hot" ? styles.contChipActive : {}) }}
            onClick={() => { setStandoutFilter("hot"); setLeagueFilter([]); }}
          >
            🔥 In form
          </button>
        </div>
      )}

      {!showLoading && !isError && totalFixtures > 0 && isEuroDom && (
        <div className="ff-continentbar" style={styles.continentBar}>
          <button
            style={{ ...styles.contChip, ...(compFilter === "all" ? styles.contChipActive : {}) }}
            onClick={() => { setCompFilter("all"); setLeagueFilter([]); }}
          >
            All
          </button>
          {EURO_COMPS.map(([key, name]) => (
            <button
              key={key}
              title={`A side that played in the ${name} this week`}
              style={{ ...styles.contChip, ...(compFilter === key ? styles.contChipActive : {}) }}
              onClick={() => { setCompFilter(key); setLeagueFilter([]); }}
            >
              {name}
            </button>
          ))}
        </div>
      )}

      <div className="ff-filterbar" style={styles.filterBar}>
        <span style={styles.filterLabel}>Prediction</span>
        <button
          style={{ ...styles.filterChip, ...(filterMarket === "all" ? styles.filterChipActive : {}) }}
          onClick={() => setFilterMarket("all")}
        >
          All
        </button>
        {FILTERS.map((m) => (
          <button
            key={m.key}
            style={{ ...styles.filterChip, ...(filterMarket === m.key ? styles.filterChipActive : {}) }}
            onClick={() => setFilterMarket(m.key)}
          >
            {m.label}
          </button>
        ))}
        {filterMarket !== "all" && (
          <span style={styles.filterHint}>≥ {filterMin(filterMarket)}%</span>
        )}
      </div>

      {sideApplies && (
        <div className="ff-filterbar" style={styles.filterBar} role="radiogroup" aria-label="Home or away team">
          <span style={styles.filterLabel}>Team</span>
          {SIDE_OPTIONS.map(([key, label]) => (
            <button
              key={key}
              role="radio"
              aria-checked={filterSide === key}
              style={{ ...styles.filterChip, whiteSpace: "nowrap", ...(filterSide === key ? styles.filterChipActive : {}) }}
              onClick={() => setFilterSide(key)}
            >
              {label}
            </button>
          ))}
          <span style={styles.filterHint}>
            {filterSide === "either" ? "stronger side of each match" : `${filterSide} team only`}
          </span>
        </div>
      )}

      {noteOpen && (
        <div className="ff-note" style={styles.note}>
          <span aria-hidden="true">ⓘ</span>
          <span>
            Predictions come from our in-house model, refreshed continuously with
            the latest data. They may update up to 30&nbsp;minutes before kickoff as
            confirmed team news comes in. Estimates only — not betting advice.
            {isStandouts && data?.bars && (
              <>
                {" "}Standout teams clear all four bars in their league games this season: scored in
                {" "}{data.bars.standout.scored}%+ of games, won {data.bars.standout.win}%+, won {data.bars.standout.home}%+ at
                home and {data.bars.standout.away}%+ away (min 8 games). ★ Elite: {data.bars.elite.scored} / {data.bars.elite.win} /
                {" "}{data.bars.elite.home} / {data.bars.elite.away}. #rank = season ranking. 🔥 In form = the same four bars on
                {" "}their last 8 league games (3+ home and 3+ away among them) — sides on a strong run before their season
                {" "}numbers catch up. Shows all their fixtures in the window, cups and Europe included.
              </>
            )}
            {isEuroDom && data?.teams != null && (
              <>
                {" "}{data.teams} clubs play in Europe around these dates; {data.withMatch} have a domestic
                league match in this window. Tags show each club's European game before it (days of rest)
                and after it (days until), within {data.nearDays} days.
                {data.missing?.length ? (
                  <details style={{ marginTop: 4 }}>
                    <summary style={{ cursor: "pointer" }}>{data.missing.length} European clubs not covered (their league isn't in the app)</summary>
                    {data.missing.join(", ")}
                  </details>
                ) : null}
              </>
            )}
          </span>
        </div>
      )}

      <div className="ff-list" style={styles.list}>
        {showLoading && <Spinner />}
        {!showLoading && myMatches && (
          <div style={styles.myStrip}>
            <div style={styles.myStripHead}>★ My matches{myMatches.length ? ` · ${myMatches.length}` : ""}</div>
            {myMatches.length ? (
              <div className="ff-mystrip" style={styles.myStripRow}>
                {myMatches.map(({ fx, league, season }) => {
                  const lv = liveMap.get(fx.id);
                  const score = lv ? `${lv.home ?? 0}–${lv.away ?? 0}` : fx.homeScore != null && fx.awayScore != null ? `${fx.homeScore}–${fx.awayScore}` : null;
                  const time = fx.startTimestamp ? new Date(fx.startTimestamp * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";
                  return (
                    <button key={fx.id} style={styles.myTile} onClick={() => onOpenMatch?.(fx, league, season)}>
                      <span style={styles.myTileTeams}>{teamCode(fx.homeTeam)} <b>{score || "v"}</b> {teamCode(fx.awayTeam)}</span>
                      <span style={{ ...styles.myTileMeta, ...(lv ? { color: "var(--loss)" } : {}) }}>{lv ? liveLabel(lv) : time} · {league.name}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div style={styles.myStripEmpty}>No matches on this day for the teams and leagues you follow.</div>
            )}
          </div>
        )}
        {!showLoading && isPartial && (
          <div style={styles.partialNote}>
            <span style={styles.partialDot} aria-hidden="true" />
            <span>Predictions are still loading for some matches — they fill in automatically.</span>
          </div>
        )}
        {isError && <p style={styles.error}>{error.message}</p>}
        {!showLoading && !isError && visibleCount === 0 && (
          <p style={styles.empty}>
            {totalFixtures === 0
              ? isStandouts
                ? "No standout-team fixtures in these 3 days — tap › for the next 3."
                : isEuroDom
                ? "No league matches for European clubs in these 3 days — tap › for the next 3."
                : isTodayView
                ? "No matches scheduled across any league on this date."
                : "No fixtures on this date."
              : activeFilterCount
                ? "No matches for these filters."
                : "No matches meet this prediction filter."}
            {totalFixtures > 0 && activeFilterCount > 0 && (
              <>
                {" "}<button style={styles.listFootLink} onClick={resetFilters}>Clear filters</button>
              </>
            )}
          </p>
        )}
        {!showLoading && !isError && isTodayView &&
          flatToday.map(({ fx, league, season }) => (
            <FixtureCard
              key={fx.id}
              fixture={fx}
              league={league}
              season={season}
              highlight={filterMarket}
              live={liveMap.get(fx.id)}
              focused={String(fx.id) === String(focusMatchId)}
              showLeague
              multiDay={multiDay}
              onOpenMatch={onOpenMatch}
            />
          ))}

        {!showLoading && !isError && !isTodayView && displayGroups.map((g) => (
          <div key={g.league.id} style={styles.leagueGroup}>
            <div style={styles.groupHeader}>
              <span style={{ fontSize: 16 }}>{g.league.flag}</span>
              <span style={styles.groupTitle}>{g.league.name}</span>
              <span style={styles.groupCount}>{g.fixtures.length}</span>
              <button
                style={{ ...styles.followBtn, ...(follows.isLeague(g.league.id) ? styles.followBtnOn : {}), marginLeft: "auto" }}
                onClick={() => follows.toggleLeague(g.league)}
                aria-pressed={follows.isLeague(g.league.id)}
              >
                {follows.isLeague(g.league.id) ? "★ Following" : "☆ Follow league"}
              </button>
            </div>
            {g.fixtures.map((fx) => (
              <FixtureCard
                key={fx.id}
                fixture={fx}
                league={g.league}
                season={g.season}
                highlight={filterMarket}
                live={liveMap.get(fx.id)}
                focused={String(fx.id) === String(focusMatchId)}
                onOpenMatch={onOpenMatch}
              />
            ))}
          </div>
        ))}
        {!showLoading && !isError && visibleCount > 0 && (
          <p style={styles.listFoot}>
            Predictions come from our in-house model, refreshed continuously with the latest
            data, and may update up to 30&nbsp;minutes before kickoff as team news comes in.
            Estimates only — not betting advice.
          </p>
        )}
      </div>
    </div>
  );
}

function FilterSection({ label, column, children }) {
  return (
    <div style={styles.sheetSection}>
      <div style={styles.sheetLabel}>{label}</div>
      <div style={column ? undefined : styles.sheetChips}>{children}</div>
    </div>
  );
}

function SheetChip({ on, onClick, children }) {
  return (
    <button style={{ ...styles.contChip, ...(on ? styles.contChipActive : {}) }} onClick={onClick} aria-pressed={on}>
      {children}
    </button>
  );
}

// The 1X2 bar + market chips (shared by the card and the match page).
function PredictionBlock({ fixture, highlight }) {
  const p = fixture.prediction;
  if (!p?.markets) return null;
  const favSide = (p.home ?? 0) >= (p.away ?? 0) ? "home" : "away";
  // Colour by likelihood, not by home/away: the more-likely side is green,
  // the other red, the draw amber — so the favourite always reads green.
  const favColor = (side) => (favSide === side ? "var(--win)" : "var(--loss)");
  const winnerHit = fixture.grade?.grades?.winner?.hit;
  const tick = (h) => h == null ? null : <span style={{ color: h ? "var(--win)" : "var(--loss)", marginLeft: 3 }}>{h ? "✓" : "✗"}</span>;
  return (
    <div style={styles.aPredWrap}>
      <div style={styles.aBar}>
        <div style={{ flexGrow: p.home || 0, background: favColor("home") }} title={`Home win ${p.home}%`} />
        <div style={{ flexGrow: p.draw || 0, background: "var(--draw)" }} title={`Draw ${p.draw}%`} />
        <div style={{ flexGrow: p.away || 0, background: favColor("away") }} title={`Away win ${p.away}%`} />
      </div>
      <div style={styles.aBarLabels}>
        <span style={{ ...styles.aBarLabel, ...(highlight === "win" && favSide === "home" ? styles.aBarLabelHi : {}) }}>
          {teamCode(fixture.homeTeam)} <b style={{ color: favColor("home") }}>{p.home}%</b>{favSide === "home" && tick(winnerHit)}
        </span>
        <span style={{ ...styles.aBarLabel, justifyContent: "center" }}>Draw <b style={{ color: "var(--text2)" }}>{p.draw}%</b></span>
        <span style={{ ...styles.aBarLabel, justifyContent: "flex-end", ...(highlight === "win" && favSide === "away" ? styles.aBarLabelHi : {}) }}>
          {teamCode(fixture.awayTeam)} <b style={{ color: favColor("away") }}>{p.away}%</b>{favSide === "away" && tick(winnerHit)}
        </span>
      </div>
      <div className="ff-achips" style={styles.aChips}>
        {highlight === "dc" ? (
          // DC selected: show both covers on the card (graded ✓/✗ once played).
          <>
            <AChip label={`${teamCode(fixture.homeTeam)} or draw`} val={p.markets.dc1x} hit={fixture.grade?.grades?.dc1x?.hit} active />
            <AChip label={`Draw or ${teamCode(fixture.awayTeam)}`} val={p.markets.dcx2} hit={fixture.grade?.grades?.dcx2?.hit} active />
          </>
        ) : highlight === "onePlus" || highlight === "twoPlus" ? (() => {
          // Selecting a team-goals market surfaces each side's scoring
          // probability right on the card, so the model's strength read is
          // visible without expanding (a strong scorer reads far higher).
          const two = highlight === "twoPlus";
          const suf = two ? "2+ goals" : "1+ goal";
          return (
            <>
              <AChip label={`${teamCode(fixture.homeTeam)} ${suf}`} val={two ? p.markets.home2Plus : p.markets.home1Plus} active />
              <AChip label={`${teamCode(fixture.awayTeam)} ${suf}`} val={two ? p.markets.away2Plus : p.markets.away1Plus} active />
            </>
          );
        })() : (
          <>
            <AChip label="Over 1.5" val={p.markets.over15} hit={fixture.grade?.grades?.over15?.hit} active={highlight === "over15"} />
            <AChip label="Over 2.5" val={p.markets.over25} hit={fixture.grade?.grades?.over25?.hit} active={highlight === "over25"} />
            <AChip label="Both score" val={p.markets.btts} hit={fixture.grade?.grades?.btts?.hit} active={highlight === "btts"} />
          </>
        )}
        <AChip label="Exp. goals" raw={p.markets.expectedGoals} />
      </div>
    </div>
  );

}

// Who's playing + kickoff/score, shared by the card head and the match page.
function liveOrTime(fixture, live, kickoff) {
  if (live) {
    return (
      <span style={styles.aLiveWrap}>
        <span style={styles.aScore}>{live.home ?? 0}–{live.away ?? 0}</span>
        <span style={styles.aLiveTag}><span style={styles.aLiveDot} />{liveLabel(live)}</span>
      </span>
    );
  }
  if (fixture.homeScore != null && fixture.awayScore != null) return <span style={styles.aScore}>{fixture.homeScore}–{fixture.awayScore}</span>;
  return <span style={styles.aTime}>{kickoff}</span>;
}

// A match in a list: teams, kickoff/score, the model's 1X2 and headline markets.
// Kept short on purpose — tapping it opens the full match page (Match Centre,
// players, corners, analysis).
function FixtureCard({ fixture, league, season, highlight, showLeague, live, focused, multiDay, onOpenMatch }) {
  const rootRef = useRef(null);
  const [ring, setRing] = useState(false);
  // Deep link (from a shared /predict or SEO page): scroll this match into view
  // and flash a highlight so it's obvious which one was opened.
  useEffect(() => {
    if (!focused) return;
    const t0 = setTimeout(() => {
      rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      setRing(true);
    }, 60);
    const t1 = setTimeout(() => setRing(false), 3000);
    return () => { clearTimeout(t0); clearTimeout(t1); };
  }, [focused]);
  const kickoff = fixture.startTimestamp
    ? new Date(fixture.startTimestamp * 1000).toLocaleString(undefined, { ...(multiDay ? { weekday: "short" } : {}), hour: "2-digit", minute: "2-digit" })
    : "--:--";
  const open = () => onOpenMatch?.(fixture, league, season);
  const canOpen = !!(onOpenMatch && fixture.id);

  return (
    <div ref={rootRef} style={{ ...styles.card, ...(ring ? styles.cardFocused : {}) }}>
      {showLeague && league && (
        <div style={styles.cardLeague}>
          {league.country && <span style={styles.cardLeagueCountry}>{league.country}</span>}
          <span style={styles.cardLeagueName}>{league.name}</span>
        </div>
      )}
      {(fixture.euro?.home || fixture.euro?.away) && (
        <div style={styles.euroTags}>
          {[["home", fixture.homeTeam], ["away", fixture.awayTeam]].map(([side, team]) => {
            const e = fixture.euro?.[side];
            if (!e) return null;
            const day = (g) => new Date(g.kickoff * 1000).toLocaleDateString(undefined, { weekday: "short" });
            const vs = (g) => `${g.home ? "v" : "@"} ${g.opponent}`;
            const parts = [
              e.prev && `${vs(e.prev)} (${day(e.prev)}) · ${e.prev.days ? `${e.prev.days}d rest` : "same day"}`,
              e.next && `${e.prev ? "next " : ""}${e.prev && e.next.comp !== e.prev.comp ? `${e.next.comp} ` : ""}${vs(e.next)} (${day(e.next)}) · in ${e.next.days}d`,
            ].filter(Boolean);
            const comp = (e.prev || e.next).comp;
            const title = [
              e.prev && `${team?.name} played ${e.prev.home ? "at home to" : "away at"} ${e.prev.opponent} in the ${e.prev.comp} ${e.prev.days} day(s) before`,
              e.next && `${team?.name} play ${e.next.home ? "at home to" : "away at"} ${e.next.opponent} in the ${e.next.comp} ${e.next.days} day(s) after`,
            ].filter(Boolean).join("; ");
            return (
              <span key={side} style={styles.euroTag} title={title}>
                <b style={styles.euroTagComp}>{comp}</b> {team?.shortName || team?.name}: {parts.join(" · ")}
              </span>
            );
          })}
        </div>
      )}
      {(fixture.standout?.home || fixture.standout?.away) && (
        <div style={styles.euroTags}>
          {[["home", fixture.homeTeam], ["away", fixture.awayTeam]].map(([side, team]) => {
            // Both sides get their season line; only standouts carry the #rank badge.
            const t = fixture.standout?.[side];
            if (!t) return null;
            const h = t.hot?.clears ? t.hot : null; // 🔥 in form on the last 8
            return (
              <span key={side} style={{ ...styles.euroTag, ...(t.rank || h ? {} : styles.tagMuted) }} title={`${team?.name}${t.rank ? ` (standout #${t.rank})` : ""}: ${t.league} ${t.W}-${t.D}-${t.L}, scored in ${t.scoredPct}% of games, won ${t.homeWin}% at home and ${t.awayWin}% away. Last 6: ${t.form}${h ? `. In form — last 8: ${h.W}-${h.D}-${h.L} (${h.form}), scored in ${h.scoredPct}%, won ${h.homeWin}% at home and ${h.awayWin}% away` : ""}`}>
                {t.rank ? <b style={styles.euroTagComp}>{t.elite ? "★" : ""}#{t.rank}</b> : null}{h ? <b style={styles.euroTagComp}>🔥</b> : null} {team?.shortName || team?.name}: {t.W}-{t.D}-{t.L} · scored {t.scoredPct}% · H {t.homeWin}% · A {t.awayWin}%{h ? ` · last 8 ${h.W}-${h.D}-${h.L}` : ""}
              </span>
            );
          })}
        </div>
      )}
      <div
        role={canOpen ? "button" : undefined}
        tabIndex={canOpen ? 0 : undefined}
        className={canOpen ? "ff-cardhead" : undefined}
        style={{ ...styles.cardHead, ...(canOpen ? { cursor: "pointer" } : {}) }}
        onClick={canOpen ? open : undefined}
        onKeyDown={canOpen ? (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
        } : undefined}
        aria-label={canOpen ? `Open ${fixture.homeTeam?.name || "home"} vs ${fixture.awayTeam?.name || "away"}` : undefined}
      >
        <div style={styles.aTeam}>
          {fixture.homeTeam?.logo && <img src={fixture.homeTeam.logo} alt="" width={22} height={22} style={styles.aLogo} onError={(e) => (e.target.style.visibility = "hidden")} />}
          <span style={styles.aTeamName}>{fixture.homeTeam?.name || "TBD"}</span>
        </div>
        <div style={styles.aCenter}>{liveOrTime(fixture, live, kickoff)}</div>
        <div style={{ ...styles.aTeam, ...styles.aTeamRight }}>
          <span style={styles.aTeamName}>{fixture.awayTeam?.name || "TBD"}</span>
          {fixture.awayTeam?.logo && <img src={fixture.awayTeam.logo} alt="" width={22} height={22} style={styles.aLogo} onError={(e) => (e.target.style.visibility = "hidden")} />}
        </div>
      </div>

      {fixture.predictionPending && (
        <div style={styles.predPending}>
          <span style={styles.predPendingDot} /> Prediction loading…
        </div>
      )}

      <PredictionBlock fixture={fixture} highlight={highlight} />

      {canOpen && (
        <button className="ff-openmatch" style={styles.openMatch} onClick={open}>
          <span>Match Centre · Players · Corners · Analysis</span>
          <span aria-hidden="true" style={styles.openMatchChev}>›</span>
        </button>
      )}
    </div>
  );
}

const MATCH_TABS = [
  { key: "prediction", label: "Prediction" },
  { key: "centre", label: "Match Centre" },
  { key: "players", label: "Players" },
  { key: "corners", label: "Corners" },
  { key: "fouls", label: "Fouls" },
];

async function fetchMatch(id) {
  const res = await fetch(`/api/match/${id}?tz=${encodeURIComponent(TZ)}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed (${res.status})`);
  }
  return res.json();
}

// The full page for one match (/match/<id>): header with both teams (followable),
// then Prediction / Match Centre / Players / Corners tabs. Opened from a card it
// renders instantly from the card's data; opened from a link it loads the match.
export function MatchPage({ matchId, initial, onOpenLeague }) {
  // A card whose prediction was still loading is refreshed here until it lands.
  const needsFetch = !initial || !!initial.fixture?.predictionPending;
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["match", String(matchId)],
    queryFn: () => fetchMatch(matchId),
    enabled: needsFetch,
    staleTime: 2 * 60 * 1000,
    refetchInterval: (q) => (q.state.data?.fixture?.predictionPending ? 5000 : false),
  });
  const src = (needsFetch && data) || initial || data;
  const fixture = src?.fixture;
  const league = src?.league;
  const season = src?.season;
  const liveMap = useLiveMap();
  const follows = useFollows();
  const [tab, setTab] = useState("prediction");
  const [showAnalysis, setShowAnalysis] = useState(false);
  useEffect(() => { setTab("prediction"); setShowAnalysis(false); }, [matchId]);

  if (!fixture) {
    return (
      <div style={styles.page}>
        <div style={styles.list}>
          {isLoading && <Spinner />}
          {isError && <p style={styles.error}>{error.message}</p>}
        </div>
      </div>
    );
  }

  const p = fixture.prediction;
  const live = liveMap.get(fixture.id);
  const ko = fixture.startTimestamp ? new Date(fixture.startTimestamp * 1000) : null;
  const kickoff = ko ? ko.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "--:--";
  const isWorldCup = String(league?.id) === String(WORLD_CUP_ID);
  const propsSeason = isWorldCup ? Number(season) - 1 : Number(season);
  const hasTeams = !!(fixture.id && fixture.homeTeam?.id && fixture.awayTeam?.id);
  const canPlayers = Number.isFinite(propsSeason) && !!fixture.id && !league?.noProps && !fixture.predictionPending;
  const canCorners = hasTeams && !fixture.predictionPending;
  // Team fouls: top-5 European leagues + UEFA club competitions only.
  const canFouls = hasTeams && FOULS_LEAGUE_IDS.has(String(league?.id));
  const tabs = MATCH_TABS.filter((t) =>
    t.key === "prediction" ? true : t.key === "centre" ? hasTeams : t.key === "players" ? canPlayers : t.key === "fouls" ? canFouls : canCorners);

  const teamCol = (team, side) => (
    <div style={styles.mpTeam}>
      {team?.logo
        ? <img src={team.logo} alt="" width={48} height={48} style={styles.mpLogo} onError={(e) => (e.target.style.visibility = "hidden")} />
        : <div style={{ width: 48, height: 48 }} />}
      <span style={styles.mpTeamName}>{team?.name || "TBD"}</span>
      {team?.id && (
        <button
          style={{ ...styles.followBtn, ...(follows.isTeam(team.id) ? styles.followBtnOn : {}) }}
          onClick={() => follows.toggleTeam(team)}
          aria-pressed={follows.isTeam(team.id)}
          aria-label={`${follows.isTeam(team.id) ? "Unfollow" : "Follow"} ${team.name}`}
        >
          {follows.isTeam(team.id) ? "★ Following" : "☆ Follow"}
        </button>
      )}
      <span style={styles.srOnly}>{side}</span>
    </div>
  );

  return (
    <div style={styles.page}>
      <div style={styles.list}>
        <div style={styles.mpHead}>
          {league && (
            <button style={styles.mpLeague} onClick={() => onOpenLeague?.(String(league.id), fixture.startTimestamp)}>
              <span>{league.flag}</span>
              <span>{league.country && league.country !== league.name ? `${league.country} · ` : ""}{league.name}</span>
              <span aria-hidden="true">›</span>
            </button>
          )}
          <div style={styles.mpTeams}>
            {teamCol(fixture.homeTeam, "Home")}
            <div style={styles.mpCenter}>
              {liveOrTime(fixture, live, kickoff)}
              {ko && <span style={styles.mpDate}>{ko.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</span>}
            </div>
            {teamCol(fixture.awayTeam, "Away")}
          </div>
        </div>

        {tabs.length > 1 && (
          <div className="ff-mptabs" style={styles.mpTabs} role="tablist" aria-label="Match sections">
            {tabs.map((t) => (
              <button
                key={t.key}
                role="tab"
                aria-selected={tab === t.key}
                style={{ ...styles.mpTab, ...(tab === t.key ? styles.mpTabActive : {}) }}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}

        {tab === "prediction" && (
          <div style={styles.card}>
            {fixture.predictionPending && (
              <div style={styles.predPending}><span style={styles.predPendingDot} /> Prediction loading…</div>
            )}
            {!p?.markets && !fixture.predictionPending && <p style={styles.empty}>No prediction for this match.</p>}
            <div style={{ paddingTop: 12 }}><PredictionBlock fixture={fixture} /></div>
            {p?.markets && (
              <>
                <div style={styles.aExpandGoals}>
                  <div style={styles.teamGoals}>
                    <TeamGoals name={fixture.homeTeam?.shortName || fixture.homeTeam?.name || "Home"} onePlus={p.markets.home1Plus} twoPlus={p.markets.home2Plus} />
                    <TeamGoals name={fixture.awayTeam?.shortName || fixture.awayTeam?.name || "Away"} onePlus={p.markets.away1Plus} twoPlus={p.markets.away2Plus} last />
                  </div>
                </div>
                <div style={{ ...styles.actionRow, paddingTop: 12 }}>
                  <button style={styles.actionBtn} onClick={() => setShowAnalysis(true)} aria-label="AI match analysis">
                    <span aria-hidden="true">🧠</span> Analysis
                  </button>
                </div>
              </>
            )}
            {p && <PredictionDetail prediction={p} fixture={fixture} />}
          </div>
        )}
        {tab === "centre" && hasTeams && <MatchCentre fixture={fixture} flush />}
        {tab === "players" && canPlayers && (
          <div style={styles.card}><PlayerPropsSection fixtureId={fixture.id} propsSeason={propsSeason} isWorldCup={isWorldCup} /></div>
        )}
        {tab === "corners" && canCorners && <div style={styles.card}><CornersSection fixture={fixture} /></div>}
        {tab === "fouls" && canFouls && <FoulsCentre fixture={fixture} />}

        {showAnalysis && p?.markets && (
          <AnalysisModal fixture={fixture} league={league} prediction={p} onClose={() => setShowAnalysis(false)} />
        )}

        <p style={styles.listFoot}>
          Model estimates only — not betting advice. Numbers can update up to 30&nbsp;minutes before kickoff as team news comes in.
        </p>
      </div>
    </div>
  );
}

// Team corner markets, fetched lazily on first expand. Shows each side's
// first-half 2+/3+ corner probability and a projected full-match corner count.
function CornersSection({ fixture }) {
  const homeId = fixture.homeTeam?.id;
  const awayId = fixture.awayTeam?.id;
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["corners", fixture.id, homeId, awayId],
    queryFn: () => fetchCorners(fixture.id, homeId, awayId),
    staleTime: 30 * 60 * 1000,
  });

  if (isLoading) {
    return (
      <div style={styles.playerWrap}>
        <Spinner small />
      </div>
    );
  }
  if (isError) {
    return (
      <div style={styles.playerWrap}>
        <p style={styles.playerEmpty}>{error.message}</p>
      </div>
    );
  }
  if (!data) return null;
  if (!data.available) {
    return (
      <div style={styles.playerWrap}>
        <p style={styles.playerEmpty}>
          Not enough recent corner data for these teams yet.
        </p>
      </div>
    );
  }

  const c = data.prediction;
  const homeName = fixture.homeTeam?.shortName || fixture.homeTeam?.name || "Home";
  const awayName = fixture.awayTeam?.shortName || fixture.awayTeam?.name || "Away";

  return (
    <div style={styles.playerWrap}>
      <p style={styles.playerNote}>
        First-half 2+/3+ are modeled as ~47% of projected full-match corners — the
        feed has no per-half corner data, so treat them as directional.
      </p>
      <div style={styles.cornerHead}>
        <span style={styles.cornerHeadName} />
        <span style={styles.cornerHeadCell}>H1 2+</span>
        <span style={styles.cornerHeadCell}>H1 3+</span>
        <span style={styles.cornerHeadCell}>Full</span>
      </div>
      <CornerRow name={homeName} side={c.home} />
      <CornerRow name={awayName} side={c.away} />
      <div style={styles.cornerTotals}>
        <span>
          Projected match total <strong style={styles.cornerTotalVal}>{c.matchTotal}</strong>
        </span>
        <span style={styles.cornerTotalSub}>H1 ≈ {c.firstHalfTotal}</span>
        <span style={{ ...styles.confidence, ...confidenceStyle(c.confidence) }}>
          {c.confidence} confidence
        </span>
      </div>
    </div>
  );
}

function CornerRow({ name, side }) {
  const cell = (val, isPct) => {
    const color = isPct ? pctColor(val) : "var(--text)";
    return (
      <span
        style={{
          ...styles.cornerCell,
          ...(isPct ? { background: tint(pctColor(val)), color } : styles.cornerCellNum),
        }}
      >
        {isPct ? `${val}%` : val}
      </span>
    );
  };
  return (
    <div style={styles.cornerRow}>
      <span style={styles.cornerName}>{name}</span>
      {cell(side.fh2Plus, true)}
      {cell(side.fh3Plus, true)}
      {cell(side.full, false)}
    </div>
  );
}

// World Cup player props, fetched lazily on first expand. The backend fans out
// to one /players call per starter, so we only hit it when the user opens the
// section and let react-query cache the result.
function PlayerPropsSection({ fixtureId, propsSeason, isWorldCup, highlight }) {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["player-props", fixtureId, propsSeason],
    queryFn: () => fetchPlayerProps(fixtureId, propsSeason),
    staleTime: 30 * 60 * 1000,
  });

  if (isLoading) {
    return (
      <div style={styles.playerWrap}>
        <Spinner small />
      </div>
    );
  }
  if (isError) {
    return (
      <div style={styles.playerWrap}>
        <p style={styles.playerEmpty}>{error.message}</p>
      </div>
    );
  }
  if (!data) return null;

  if (!data.available) {
    return (
      <div style={styles.playerWrap}>
        <p style={styles.playerEmpty}>
          {data.reason || "Player props are not available yet."}
        </p>
      </div>
    );
  }

  const rateSeason = data.season ?? propsSeason;
  const seasonLabel = `${rateSeason}/${String((rateSeason + 1) % 100).padStart(2, "0")}`;
  const sides = [data.home, data.away].filter((s) => s && s.players?.length);

  return (
    <div style={styles.playerWrap}>
      <p style={styles.playerNote}>
        {data.projected
          ? (isWorldCup
              ? "Projected XI — the most-capped regulars, shown until the official lineup is released."
              : "Projected XI — the most-used players, shown until the official lineup is released.")
          : "Official starting lineup."}{" "}
        Each player's odds use their {seasonLabel}{isWorldCup ? " club-season" : ""} per-90 rates —
        guidance, not certainty.
      </p>
      <div className="pp-legend" style={styles.playerLegend}>
        <span style={styles.playerLegendName} />
        {PLAYER_MARKETS.map((m) => (
          <span key={m.key} className="pp-legend-cell" style={styles.playerLegendCell}>{m.label}</span>
        ))}
      </div>
      {sides.map((side) => (
        <div key={side.teamId} style={styles.playerSide}>
          <div style={styles.playerSideHead}>
            <span style={styles.playerSideName}>{side.teamName}</span>
            {side.formation && <span style={styles.playerFormation}>{side.formation}</span>}
          </div>
          {side.players.map((pl) => (
            <PlayerRow key={pl.id} player={pl} highlight={highlight} />
          ))}
        </div>
      ))}
    </div>
  );
}

function PlayerRow({ player, highlight }) {
  const props = player.props;
  return (
    <div className="pp-row" style={styles.playerRow}>
      <span style={styles.playerName}>
        {player.number != null && <span className="pp-num" style={styles.playerNum}>{player.number}</span>}
        <span className="pp-nametext" style={styles.playerNameText}>{player.name || "Unknown"}</span>
        {player.pos && <span className="pp-pos" style={styles.playerPos}>{player.pos}</span>}
        {player.pos && <span className="pp-pos-short" style={styles.playerPosShort}>{posCode(player.pos)}</span>}
      </span>
      {props
        ? PLAYER_MARKETS.map((m) => {
            const val = props[m.key] ?? 0;
            const color = pctColor(val);
            const active = highlight === m.key;
            return (
              <span
                key={m.key}
                className="pp-cell"
                style={{
                  ...styles.playerCell,
                  background: tint(color),
                  color,
                  ...(active ? { outline: `1px solid ${color}` } : {}),
                }}
              >
                {val}%
              </span>
            );
          })
        : PLAYER_MARKETS.map((m) => (
            <span key={m.key} className="pp-cell" style={{ ...styles.playerCell, ...styles.playerCellEmpty }}>–</span>
          ))}
    </div>
  );
}

function AnalysisModal({ fixture, league, prediction: p, onClose }) {
  const m = p.markets;
  const homeName = fixture.homeTeam?.shortName || fixture.homeTeam?.name || "Home";
  const awayName = fixture.awayTeam?.shortName || fixture.awayTeam?.name || "Away";
  const favName = m.winner === "home" ? homeName : awayName;

  // Each market gets a confidence level rather than a pass/fail tick — a 52% call
  // is a coin flip, not a "yes".
  const verdicts = [
    { label: `${favName} to win`, val: m.win },
    { label: `${homeName} to score 1+ goal`, val: m.home1Plus },
    { label: `${awayName} to score 1+ goal`, val: m.away1Plus },
    { label: "Both teams to score (BTTS)", val: m.btts },
    { label: "Over 2.5 goals", val: m.over25 },
  ];

  const positives = verdicts.filter((v) => v.val >= 55);
  const summary =
    positives.length === 0
      ? `A cagey, low-confidence call — none of the main markets reach 55%. ${favName} are marginal favourites.`
      : `The model leans ${favName} (${m.win}%). ` +
        positives
          .filter((v) => !v.label.includes("to win"))
          .map((v) => v.label.replace(" (BTTS)", ""))
          .join(", ")
          .replace(/,([^,]*)$/, " and$1") +
        (positives.some((v) => !v.label.includes("to win"))
          ? " look the strongest secondary angles."
          : "");

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div style={styles.modalHead}>
          <div style={styles.modalTitleWrap}>
            <span style={styles.modalCap}>🧠</span>
            <div>
              <div style={styles.modalTitle}>{homeName} vs {awayName}</div>
              {league && <div style={styles.modalSub}>{league.flag} {league.name}</div>}
            </div>
          </div>
          <button style={styles.modalClose} onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div style={styles.modalVerdicts}>
          {verdicts.map((v) => {
            const c = confidenceLevel(v.val);
            return (
              <div key={v.label} style={styles.verdictRow}>
                <span style={{ ...styles.verdictLevel, color: c.color, borderColor: c.color }}>{c.label}</span>
                <span style={styles.verdictLabel}>{v.label}</span>
                <span style={{ ...styles.verdictPct, color: pctColor(v.val) }}>{v.val}%</span>
              </div>
            );
          })}
        </div>

        <div style={styles.modalSummary}>
          <span style={styles.modalSummaryTitle}>Analysis</span>
          <p style={styles.modalSummaryText}>{summary}</p>
          {m.expectedGoals != null && (
            <p style={styles.modalSummaryText}>Projected total goals: <strong>{m.expectedGoals}</strong>.</p>
          )}
        </div>

        <div style={styles.modalFooter}>
          Generated by our prediction model. Treat as guidance, not certainty —
          lineups can shift up to 30&nbsp;min before kickoff.
        </div>
      </div>
    </div>
  );
}

const YOUTH_RX = /\bU-?\d{2}\b/i;
const isYouthFixture = (f) => YOUTH_RX.test(`${f.homeTeam?.name || ""} ${f.awayTeam?.name || ""}`);

// Strong 70%+ · Lean 55–69% · Coin flip 45–54% · Less likely under 45%.
function confidenceLevel(val) {
  const v = Number(val) || 0;
  if (v >= 70) return { label: "Strong", color: "var(--win)" };
  if (v >= 55) return { label: "Lean", color: "#a3d977" };
  if (v >= 45) return { label: "Coin flip", color: "var(--draw)" };
  return { label: "Less likely", color: "var(--text3)" };
}

function TeamGoals({ name, onePlus = 0, twoPlus = 0, highlightOne, highlightTwo, last }) {
  return (
    <div style={{ ...styles.teamGoalRow, ...(last ? {} : styles.teamGoalRowDivider) }}>
      <span style={styles.teamGoalName}>{name} <span style={styles.teamGoalSuffix}>to score</span></span>
      <div style={styles.teamGoalPills}>
        <GoalStat label="1+" val={onePlus} active={highlightOne} />
        <GoalStat label="2+" val={twoPlus} active={highlightTwo} />
      </div>
    </div>
  );
}

// One calm stat chip in the Direction-A card: a labelled value. `val` is a
// percentage (coloured by strength); `raw` is a plain number (e.g. expected
// goals), shown neutral. `hit` adds a ✓/✗ on graded past matches.
function AChip({ label, val, raw, hit, active }) {
  const isPct = raw == null;
  const num = isPct ? (val ?? 0) : raw;
  const color = isPct ? pctColor(num) : "var(--text)";
  return (
    <div style={{ ...styles.aChip, ...(active ? { outline: `1px solid ${color}` } : {}) }}>
      <span style={styles.aChipLabel}>
        {label}
        {hit != null && <span style={{ color: hit ? "var(--win)" : "var(--loss)", marginLeft: 3 }}>{hit ? "✓" : "✗"}</span>}
      </span>
      <span style={{ ...styles.aChipVal, color }}>{isPct ? `${num}%` : num}</span>
    </div>
  );
}

// Injured / suspended players for a fixture. Definite outs are shown prominently;
// doubtful players get a lighter "doubt" treatment. Only renders sides that have
// someone unavailable.

function GoalStat({ label, val = 0, active }) {
  const color = pctColor(val);
  return (
    <div style={{ ...styles.goalStat, background: tint(color), ...(active ? { outline: `1px solid ${color}` } : {}) }}>
      <span style={styles.goalStatLabel}>{label}</span>
      <span style={{ ...styles.goalStatVal, color }}>{val}%</span>
    </div>
  );
}

function PredictionDetail({ prediction: p, fixture }) {
  // Green = the more-likely side, red = the other, amber = draw.
  const favColor = (side) => ((p.home ?? 0) >= (p.away ?? 0) ? "home" : "away") === side ? "var(--win)" : "var(--loss)";
  return (
    <div style={styles.predBody}>
      <div style={styles.probBar}>
        <div style={{ ...styles.probSeg, width: `${p.home}%`, background: favColor("home") }} title={`Home ${p.home}%`} />
        <div style={{ ...styles.probSeg, width: `${p.draw}%`, background: "var(--draw)" }} title={`Draw ${p.draw}%`} />
        <div style={{ ...styles.probSeg, width: `${p.away}%`, background: favColor("away") }} title={`Away ${p.away}%`} />
      </div>
      <div style={styles.probLabels}>
        <span>Home {p.home}%</span>
        <span>Draw {p.draw}%</span>
        <span>Away {p.away}%</span>
      </div>

      <div style={styles.formRow}>
        <FormBadges label={fixture.homeTeam?.shortName || "Home"} form={p.homeForm} />
        <div style={styles.centerMeta}>
          <span style={{ ...styles.confidence, ...confidenceStyle(p.confidence) }}>{p.confidence} confidence</span>
          {p.markets?.expectedGoals != null && (
            <span style={styles.xg}>xG {p.markets.expectedGoals}</span>
          )}
        </div>
        <FormBadges label={fixture.awayTeam?.shortName || "Away"} form={p.awayForm} align="right" />
      </div>
    </div>
  );
}

function FormBadges({ label, form = [], align }) {
  return (
    <div style={{ ...styles.formGroup, alignItems: align === "right" ? "flex-end" : "flex-start" }}>
      <span style={styles.formLabel}>{label}</span>
      <div style={styles.badges}>
        {form.length === 0 && <span style={styles.formLabel}>no data</span>}
        {form.map((r, i) => (
          <span key={i} style={{ ...styles.badge, ...badgeStyle(r) }}>{r}</span>
        ))}
      </div>
    </div>
  );
}

function badgeStyle(r) {
  if (r === "W") return { background: "var(--win)", color: "#06231a" };
  if (r === "L") return { background: "var(--loss)", color: "#2a0a07" };
  return { background: "var(--draw)", color: "#2a2406" };
}

function confidenceStyle(c) {
  if (c === "high") return { color: "var(--win)", borderColor: "var(--win)" };
  if (c === "medium") return { color: "var(--draw)", borderColor: "var(--draw)" };
  return { color: "var(--text3)", borderColor: "var(--border)" };
}

function Spinner({ small }) {
  const size = small ? 18 : 28;
  return (
    <div style={{ display: "flex", justifyContent: "center", padding: 20 }}>
      <div style={{ width: size, height: size, border: "3px solid var(--border)", borderTopColor: "var(--accent)", borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />
    </div>
  );
}

const styles = {
  page: { flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" },
  dateBar: { position: "relative", display: "flex", alignItems: "center", justifyContent: "center", gap: 16, padding: "14px 24px", borderBottom: "1px solid var(--border)" },
  navBtn: { fontSize: 22, color: "var(--text2)", padding: "2px 14px", borderRadius: 8, background: "var(--bg2)" },
  infoBtn: { position: "absolute", right: 20, top: "50%", transform: "translateY(-50%)", fontSize: 15, lineHeight: 1, color: "var(--text3)", background: "transparent", border: "none", padding: 6, cursor: "pointer" },
  navBtnDisabled: { opacity: 0.3, cursor: "not-allowed" },
  dateLabel: { position: "relative", display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 15, minWidth: 180, justifyContent: "center", color: "var(--text)", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 8, padding: "6px 14px", cursor: "pointer" },
  dateLabelIcon: { fontSize: 13, opacity: 0.8 },
  dateInput: { position: "absolute", inset: 0, width: "100%", height: "100%", opacity: 0, border: "none", padding: 0, margin: 0, cursor: "pointer", WebkitAppearance: "none", appearance: "none" },
  euroBanner: { display: "flex", flexDirection: "column", gap: 2, flex: 1, minWidth: 0 },
  euroBannerTitle: { fontFamily: "var(--font-display)", fontWeight: 600, fontSize: 15, color: "var(--text)" },
  euroBannerSub: { fontSize: 12, color: "var(--text2)", lineHeight: 1.35 },
  euroTags: { display: "flex", flexWrap: "wrap", gap: 6, padding: "6px 16px 0" },
  euroTag: { fontSize: 11, color: "var(--text2)", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 6, padding: "2px 7px", lineHeight: 1.4 },
  tagMuted: { opacity: 0.7, background: "transparent" },
  euroTagComp: { color: "var(--accent)", fontWeight: 700, marginRight: 2 },
  predPending: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text3)", padding: "4px 16px 10px" },
  predPendingDot: { width: 6, height: 6, borderRadius: 3, background: "var(--accent)", animation: "ffPulse 1.2s ease-in-out infinite" },
  backToNow: { marginLeft: 8, fontSize: 11, background: "none", border: "none", color: "var(--accent)", cursor: "pointer", padding: 0, textDecoration: "underline" },
  historyRecord: { fontSize: 12, fontWeight: 600, color: "var(--text)", marginTop: 2 },
  todayTag: { fontSize: 11, color: "var(--accent)", border: "1px solid var(--accent)", borderRadius: 4, padding: "1px 6px" },
  statusBar: { position: "relative", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "12px 24px 0" },
  filtersBtn: { position: "relative", display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0, fontSize: 13, fontWeight: 600, color: "var(--text2)", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 10, padding: "7px 12px", cursor: "pointer" },
  filtersBtnOn: { color: "var(--accent)", border: "1px solid var(--accent)" },
  filtersBadge: { minWidth: 18, height: 18, borderRadius: 9, background: "var(--accent)", color: "#04121f", fontSize: 11, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "0 5px" },
  sheetScrim: { position: "fixed", inset: 0, zIndex: 40 },
  sheet: { position: "absolute", top: "calc(100% + 6px)", right: 24, zIndex: 41, width: 360, maxHeight: "min(70vh, 560px)", display: "flex", flexDirection: "column", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "0 12px 32px rgba(0,0,0,0.5)" },
  sheetHead: { display: "flex", alignItems: "center", gap: 10, padding: "12px 14px 8px", borderBottom: "1px solid var(--border)" },
  sheetTitle: { fontSize: 15, fontWeight: 700, color: "var(--text)", marginRight: "auto" },
  sheetReset: { fontSize: 13, color: "var(--accent)", background: "none", border: "none", cursor: "pointer", padding: "4px 6px" },
  sheetClose: { fontSize: 14, color: "var(--text3)", background: "none", border: "none", cursor: "pointer", padding: "4px 6px" },
  sheetBody: { overflowY: "auto", padding: "4px 14px 8px", flex: 1, minHeight: 0 },
  sheetSection: { padding: "10px 0", borderBottom: "1px solid var(--border)" },
  sheetLabel: { fontSize: 11, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 },
  sheetChips: { display: "flex", flexWrap: "wrap", gap: 6 },
  sheetLeagues: { maxHeight: 240, overflowY: "auto", margin: "0 -8px" },
  menuItemText: { overflow: "hidden", textOverflow: "ellipsis" },
  sheetFoot: { padding: "10px 14px 12px", borderTop: "1px solid var(--border)" },
  sheetDone: { width: "100%", fontSize: 14, fontWeight: 700, color: "#04121f", background: "var(--accent)", border: "none", borderRadius: 10, padding: "10px 12px", cursor: "pointer" },
  listFoot: { fontSize: 12, color: "var(--text3)", textAlign: "center", padding: "4px 12px 8px", margin: 0, lineHeight: 1.45 },
  listFootLink: { fontSize: 12, color: "var(--accent)", background: "none", border: "none", padding: 0, cursor: "pointer", textDecoration: "underline" },
  segGroup: { display: "inline-flex", minWidth: 0, background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 10, padding: 3, gap: 2, maxWidth: "100%", overflowX: "auto" },
  segBtn: { display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 13px", borderRadius: 7, fontSize: 13, fontWeight: 600, color: "var(--text3)", background: "transparent", transition: "background 150ms ease, color 150ms ease", whiteSpace: "nowrap", cursor: "pointer" },
  segBtnActive: { background: "var(--bg3)", color: "var(--text)" },
  segBtnLiveActive: { background: "rgba(231,76,60,0.15)", color: "var(--loss)" },
  segBtnDisabled: { opacity: 0.35, cursor: "default" },
  segCount: { fontSize: 11, fontWeight: 700, opacity: 0.6 },
  segDot: { width: 7, height: 7, borderRadius: "50%", background: "var(--loss)", flexShrink: 0 },
  continentBar: { display: "flex", alignItems: "center", gap: 8, padding: "10px 24px", borderBottom: "1px solid var(--border)", flexWrap: "wrap" },
  contChip: { fontSize: 13, fontWeight: 600, color: "var(--text2)", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 16, padding: "4px 12px", cursor: "pointer" },
  contChipActive: { background: "var(--accent)", color: "#04121f", border: "1px solid var(--accent)" },
  // One swipeable row on every screen size (it used to wrap onto 2–3 lines).
  filterBar: { display: "flex", alignItems: "center", gap: 8, padding: "10px 24px", borderBottom: "1px solid var(--border)", flexWrap: "nowrap", overflowX: "auto", scrollbarWidth: "none" },
  filterLabel: { flexShrink: 0, fontSize: 12, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.5, marginRight: 2 },
  filterChip: { flexShrink: 0, fontSize: 13, color: "var(--text2)", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 16, padding: "4px 12px" },
  filterChipActive: { background: "var(--accent)", color: "#04121f", border: "1px solid var(--accent)", fontWeight: 600 },
  filterHint: { fontSize: 12, color: "var(--text3)", whiteSpace: "nowrap", flexShrink: 0 },
  menuItem: { display: "flex", alignItems: "center", gap: 8, padding: "7px 8px", fontSize: 13, color: "var(--text)", borderRadius: 6, whiteSpace: "nowrap", cursor: "pointer" },
  note: { display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 24px", fontSize: 12, color: "var(--text3)", borderBottom: "1px solid var(--border)", lineHeight: 1.45 },
  list: { flex: 1, overflowY: "auto", padding: "16px 24px", display: "flex", flexDirection: "column", gap: 16, maxWidth: 780, width: "100%", margin: "0 auto" },
  empty: { color: "var(--text3)", textAlign: "center", padding: 40 },
  error: { color: "var(--loss)", textAlign: "center", padding: 20 },
  partialNote: { display: "flex", alignItems: "center", justifyContent: "center", gap: 8, fontSize: 12, color: "var(--text3)", padding: "8px 12px", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 10 },
  partialDot: { width: 8, height: 8, borderRadius: "50%", background: "var(--accent)", flexShrink: 0, animation: "ffPulse 1s ease-in-out infinite" },
  leagueGroup: { display: "flex", flexDirection: "column", gap: 10 },
  groupHeader: { display: "flex", alignItems: "center", gap: 8, padding: "2px 2px 4px" },
  groupTitle: { fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 14, color: "var(--text)" },
  groupCount: { fontSize: 12, color: "var(--text3)", background: "var(--bg3)", borderRadius: 10, padding: "1px 8px" },
  card: { background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden", flexShrink: 0 },
  cardFocused: { border: "1px solid var(--accent)", boxShadow: "0 0 0 3px color-mix(in srgb, var(--accent) 30%, transparent)", transition: "box-shadow 0.3s ease" },
  cardLeague: { display: "flex", alignItems: "center", gap: 6, padding: "6px 16px", borderBottom: "1px solid var(--border)", background: "var(--bg3)" },
  cardLeagueCountry: { fontSize: 11, fontWeight: 700, color: "var(--text2)", textTransform: "uppercase", letterSpacing: 0.4, flexShrink: 0 },
  cardLeagueName: { fontSize: 11, fontWeight: 600, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  cardHead: { display: "flex", alignItems: "center", gap: 10, padding: "14px 16px 10px", width: "100%", textAlign: "left" },
  aTeam: { flex: 1, display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
  aTeamRight: { justifyContent: "flex-end", textAlign: "right" },
  aTeamName: { fontSize: 15, fontWeight: 600, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  aLogo: { flexShrink: 0, objectFit: "contain" },
  aCenter: { display: "flex", flexDirection: "column", alignItems: "center", gap: 3, flexShrink: 0, minWidth: 44 },
  aTime: { fontSize: 13, color: "var(--text3)", whiteSpace: "nowrap" },
  aScore: { fontSize: 17, fontWeight: 800, color: "var(--text)", fontFamily: "var(--font-display)" },
  aLiveWrap: { display: "flex", flexDirection: "column", alignItems: "center", gap: 1 },
  aLiveTag: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, fontWeight: 700, color: "var(--loss)", textTransform: "uppercase", letterSpacing: 0.3, whiteSpace: "nowrap" },
  aLiveDot: { width: 6, height: 6, borderRadius: "50%", background: "var(--loss)", display: "inline-block" },
  chevron: { fontSize: 9, color: "var(--text3)", flexShrink: 0 },
  aPredWrap: { padding: "0 16px 14px", display: "flex", flexDirection: "column", gap: 8 },
  aBar: { display: "flex", height: 10, borderRadius: 5, overflow: "hidden", background: "var(--bg3)" },
  aBarLabels: { display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, color: "var(--text2)" },
  aBarLabel: { flex: 1, display: "flex", alignItems: "center", gap: 4, minWidth: 0, whiteSpace: "nowrap" },
  aBarLabelHi: { color: "var(--text)" },
  aChips: { display: "flex", gap: 8, marginTop: 2 },
  aChip: { flex: "1 1 0", display: "flex", flexDirection: "column", alignItems: "center", gap: 1, background: "var(--bg3)", borderRadius: 8, padding: "8px 4px" },
  aChipLabel: { fontSize: 11, color: "var(--text3)", whiteSpace: "nowrap" },
  aChipVal: { fontSize: 16, fontWeight: 700 },
  aExpandGoals: { padding: "12px 16px 0" },
  injWrap: { display: "flex", flexDirection: "column", gap: 4, padding: "0 16px 12px" },
  injLabel: { fontSize: 10, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.5 },
  injRow: { display: "flex", alignItems: "baseline", gap: 8, minWidth: 0 },
  injTeam: { fontSize: 12, color: "var(--text3)", flexShrink: 0, width: 70, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  injPlayers: { display: "flex", gap: 6, flexWrap: "wrap", minWidth: 0 },
  injOut: { fontSize: 12, color: "var(--loss)", background: "rgba(231,76,60,0.12)", borderRadius: 4, padding: "1px 6px" },
  injDoubt: { fontSize: 12, color: "var(--draw)", background: "rgba(241,196,15,0.12)", borderRadius: 4, padding: "1px 6px" },
  modalOverlay: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 50, padding: 16 },
  modal: { background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 14, width: "100%", maxWidth: 440, maxHeight: "85vh", overflowY: "auto", boxShadow: "0 12px 40px rgba(0,0,0,0.5)" },
  modalHead: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, padding: "16px 18px", borderBottom: "1px solid var(--border)" },
  modalTitleWrap: { display: "flex", alignItems: "center", gap: 10, minWidth: 0 },
  modalCap: { fontSize: 22, flexShrink: 0 },
  modalTitle: { fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 16, color: "var(--text)" },
  modalSub: { fontSize: 12, color: "var(--text3)", marginTop: 2 },
  modalClose: { fontSize: 16, color: "var(--text2)", padding: "2px 8px", borderRadius: 6, background: "var(--bg3)", flexShrink: 0 },
  modalVerdicts: { display: "flex", flexDirection: "column", padding: "10px 18px" },
  verdictRow: { display: "flex", alignItems: "center", gap: 10, padding: "9px 0", borderBottom: "1px solid var(--border)" },
  verdictLevel: { flexShrink: 0, width: 80, textAlign: "center", fontSize: 10.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.3, border: "1px solid", borderRadius: 999, padding: "2px 0" },
  verdictLabel: { flex: 1, fontSize: 14, color: "var(--text)", minWidth: 0 },
  verdictPct: { fontSize: 14, fontWeight: 700, flexShrink: 0 },
  modalSummary: { padding: "12px 18px", background: "var(--bg3)", margin: "4px 14px", borderRadius: 10 },
  modalSummaryTitle: { fontSize: 11, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.5 },
  modalSummaryText: { fontSize: 13, color: "var(--text2)", lineHeight: 1.5, marginTop: 5 },
  modalFooter: { fontSize: 11, color: "var(--text3)", padding: "12px 18px", lineHeight: 1.45 },
  marketWrap: { display: "flex", flexDirection: "column", gap: 8, padding: "0 16px 12px" },
  marketRow: { display: "flex", gap: 5, flexWrap: "wrap" },
  marketPill: { flex: "1 1 0", minWidth: 52, display: "flex", flexDirection: "column", alignItems: "center", gap: 1, padding: "5px 3px", borderRadius: 7 },
  marketLabel: { fontSize: 9, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.3, whiteSpace: "nowrap" },
  marketVal: { fontSize: 14, fontWeight: 700 },
  teamGoals: { display: "flex", flexDirection: "column", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" },
  teamGoalRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 11px" },
  teamGoalRowDivider: { borderBottom: "1px solid var(--border)" },
  teamGoalName: { fontSize: 13, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: 1 },
  teamGoalSuffix: { color: "var(--text3)", fontSize: 12 },
  teamGoalPills: { display: "flex", gap: 6, flexShrink: 0 },
  goalStat: { display: "flex", alignItems: "center", gap: 5, padding: "3px 8px", borderRadius: 6, minWidth: 64, justifyContent: "center" },
  goalStatLabel: { fontSize: 10, color: "var(--text3)", textTransform: "uppercase" },
  goalStatVal: { fontSize: 13, fontWeight: 700 },
  predBody: { borderTop: "1px solid var(--border)", padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 },
  probBar: { display: "flex", height: 10, borderRadius: 5, overflow: "hidden", background: "var(--bg3)" },
  probSeg: { height: "100%" },
  probLabels: { display: "flex", justifyContent: "space-between", fontSize: 12, color: "var(--text2)" },
  formRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 },
  centerMeta: { display: "flex", flexDirection: "column", alignItems: "center", gap: 4 },
  xg: { fontSize: 11, color: "var(--text3)" },
  formGroup: { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 },
  formLabel: { fontSize: 11, color: "var(--text3)" },
  badges: { display: "flex", gap: 3, flexWrap: "wrap" },
  badge: { width: 18, height: 18, borderRadius: 4, fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  confidence: { fontSize: 11, textTransform: "capitalize", border: "1px solid", borderRadius: 6, padding: "3px 8px", whiteSpace: "nowrap" },
  actionRow: { display: "flex", gap: 6, padding: "0 16px 12px" },
  openMatch: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", padding: "9px 16px", borderTop: "1px solid var(--border)", fontSize: 12, color: "var(--text2)", textAlign: "left", background: "transparent" },
  liveBanner: { flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 8, fontSize: 13, fontWeight: 600, color: "var(--text)", padding: "4px 0" },
  liveBannerDot: { width: 8, height: 8, borderRadius: "50%", background: "var(--loss)" },
  myStrip: { display: "flex", flexDirection: "column", gap: 8, flexShrink: 0 },
  myStripHead: { fontSize: 12, fontWeight: 700, letterSpacing: 0.4, color: "var(--accent)", textTransform: "uppercase" },
  myStripRow: { display: "flex", gap: 8, overflowX: "auto", paddingBottom: 2 },
  myTile: { flex: "0 0 auto", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 3, background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 10, padding: "8px 12px", textAlign: "left", maxWidth: 220 },
  myTileTeams: { fontSize: 13.5, color: "var(--text)", whiteSpace: "nowrap" },
  myTileMeta: { fontSize: 11, color: "var(--text3)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 196 },
  myStripEmpty: { fontSize: 12.5, color: "var(--text3)" },
  openMatchChev: { fontSize: 18, lineHeight: 1, color: "var(--text3)" },
  mpHead: { background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 12, padding: "12px 14px 16px", flexShrink: 0 },
  mpLeague: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--text2)", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 999, padding: "4px 10px", maxWidth: "100%", overflow: "hidden", whiteSpace: "nowrap" },
  mpTeams: { display: "flex", alignItems: "flex-start", gap: 8, marginTop: 14 },
  mpTeam: { flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6, minWidth: 0, textAlign: "center" },
  mpLogo: { objectFit: "contain" },
  mpTeamName: { fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 15, color: "var(--text)", lineHeight: 1.2, overflowWrap: "anywhere" },
  mpCenter: { display: "flex", flexDirection: "column", alignItems: "center", gap: 4, paddingTop: 12, flexShrink: 0, minWidth: 70 },
  mpDate: { fontSize: 11.5, color: "var(--text3)", whiteSpace: "nowrap" },
  mpTabs: { display: "flex", gap: 4, overflowX: "auto", background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 10, padding: 3, flexShrink: 0 },
  mpTab: { flex: "1 0 auto", fontSize: 13, fontWeight: 600, color: "var(--text2)", padding: "8px 12px", borderRadius: 8, whiteSpace: "nowrap" },
  mpTabActive: { background: "var(--accent)", color: "#04121f" },
  followBtn: { fontSize: 11.5, fontWeight: 600, color: "var(--text2)", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 999, padding: "3px 10px", whiteSpace: "nowrap" },
  followBtnOn: { color: "var(--accent)", border: "1px solid var(--accent)" },
  srOnly: { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" },
  actionBtn: { flex: "1 1 0", display: "flex", alignItems: "center", justifyContent: "center", gap: 5, fontSize: 12, color: "var(--text2)", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 8, padding: "8px 6px" },
  actionBtnActive: { color: "var(--accent)", border: "1px solid var(--accent)", background: "var(--bg2)" },
  playerWrap: { borderTop: "1px solid var(--border)", padding: "12px 16px", display: "flex", flexDirection: "column", gap: 10 },
  playerNote: { fontSize: 11, color: "var(--text3)", lineHeight: 1.45, margin: 0 },
  playerEmpty: { fontSize: 12, color: "var(--text3)", textAlign: "center", padding: "8px 0", margin: 0 },
  playerLegend: { display: "flex", alignItems: "center", gap: 6, padding: "0 2px" },
  playerLegendName: { flex: 1, minWidth: 0 },
  playerLegendCell: { width: 44, textAlign: "center", fontSize: 9, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.4, flexShrink: 0 },
  playerSide: { display: "flex", flexDirection: "column", gap: 4 },
  playerSideHead: { display: "flex", alignItems: "center", gap: 8, marginTop: 4 },
  playerSideName: { fontSize: 12, fontWeight: 700, color: "var(--text)" },
  playerFormation: { fontSize: 10, color: "var(--text3)", background: "var(--bg3)", borderRadius: 10, padding: "1px 7px" },
  playerRow: { display: "flex", alignItems: "center", gap: 6, padding: "4px 2px", borderBottom: "1px solid var(--border)" },
  playerName: { flex: 1, display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
  playerNum: { fontSize: 10, color: "var(--text3)", width: 16, textAlign: "center", flexShrink: 0 },
  playerNameText: { fontSize: 13, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 },
  playerPos: { fontSize: 9, color: "var(--text3)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 4px", flexShrink: 0 },
  playerPosShort: { display: "none", fontSize: 9, fontWeight: 700, color: "var(--text3)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 3px", flexShrink: 0, lineHeight: "14px" },
  playerCell: { width: 44, textAlign: "center", fontSize: 12, fontWeight: 700, padding: "3px 0", borderRadius: 6, flexShrink: 0 },
  playerCellEmpty: { color: "var(--text3)", fontWeight: 400, background: "var(--bg3)" },
  cornerHead: { display: "flex", alignItems: "center", gap: 6, padding: "0 2px" },
  cornerHeadName: { flex: 1, minWidth: 0 },
  cornerHeadCell: { width: 52, textAlign: "center", fontSize: 9, color: "var(--text3)", textTransform: "uppercase", letterSpacing: 0.4, flexShrink: 0 },
  cornerRow: { display: "flex", alignItems: "center", gap: 6, padding: "5px 2px", borderBottom: "1px solid var(--border)" },
  cornerName: { flex: 1, fontSize: 13, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 },
  cornerCell: { width: 52, textAlign: "center", fontSize: 12, fontWeight: 700, padding: "3px 0", borderRadius: 6, flexShrink: 0 },
  cornerCellNum: { background: "var(--bg3)", color: "var(--text)" },
  cornerTotals: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 4, fontSize: 12, color: "var(--text2)" },
  cornerTotalVal: { color: "var(--text)", fontSize: 14 },
  cornerTotalSub: { fontSize: 11, color: "var(--text3)" },
};
