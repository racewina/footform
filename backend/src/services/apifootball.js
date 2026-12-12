// API-Football v3 client (direct, host: v3.football.api-sports.io).
//
// This replaces the former RapidAPI/SofaScore provider. To avoid rewriting the
// rest of the app, every fetch here ADAPTS API-Football's response into the
// SAME event shape the old SofaScore client returned, so predictions.js,
// backtest.js and fixtures.js keep consuming `{ events: [...] }` /
// `{ seasons: [...] }` unchanged. The only shape this module emits:
//
//   season:  { seasons: [{ id: <year>, name: "<year>" }] }
//   event:   {
//     id, startTimestamp (unix seconds), status: { type },
//     homeTeam: { id, name, shortName, logo },
//     awayTeam: { id, name, shortName, logo },
//     homeScore: { current }, awayScore: { current },
//     roundInfo: { round }, venue: { name },
//   }
//
// API-Football auth is a single header `x-apisports-key` and it returns HTTP
// 200 even for auth/quota problems, putting the reason in a top-level `errors`
// field — so we inspect that explicitly.

const BASE = process.env.APIFOOTBALL_HOST || "v3.football.api-sports.io";

function authHeaders() {
  return {
    "x-apisports-key": process.env.APIFOOTBALL_KEY || "",
    accept: "application/json",
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Rate-limit handling ---------------------------------------------------
// API-Football enforces a per-MINUTE request cap that depends on your plan
// (free ~10/min, paid plans much higher). The /today and /results/summary
// views fan out across every league, so we keep the same two defenses the old
// client used: a global gate spacing successive calls, and retry-with-backoff
// on 429. Tune APIFOOTBALL_MIN_GAP_MS to your plan's per-minute allowance.
// The Ultra plan's cap is 450 requests/min (= one every 133ms). 150ms (~400/min)
// stays safely under it with headroom for /counts, /live and lazy props that
// share this same gate. A tighter gap (the old 80ms ≈ 750/min) BURSTS over the
// cap during cross-league fan-out, and every league whose calls then 429 gets
// dropped from the build — so the /today slate came back incomplete and varied
// build-to-build (different devices saw different match counts).
const MIN_GAP_MS = Number(process.env.APIFOOTBALL_MIN_GAP_MS || 150);
const MAX_RETRIES = Number(process.env.APIFOOTBALL_MAX_RETRIES || 4);

let nextSlotAt = 0;
function reserveSlot() {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + MIN_GAP_MS;
  return at - now;
}

// API-Football reports auth/quota issues in a 200 body. `errors` is sometimes
// an array, sometimes an object map — normalize to a list of messages.
function errorMessages(errors) {
  if (!errors) return [];
  if (Array.isArray(errors)) return errors.filter(Boolean).map(String);
  if (typeof errors === "object") return Object.values(errors).filter(Boolean).map(String);
  return [String(errors)];
}

async function request(path, attempt = 0) {
  if (!process.env.APIFOOTBALL_KEY) {
    const err = new Error("APIFOOTBALL_KEY not set");
    err.status = 500;
    throw err;
  }

  const waitMs = reserveSlot();
  if (waitMs > 0) await sleep(waitMs);

  const url = `https://${BASE}${path}`;
  let res;
  try {
    res = await fetch(url, { headers: authHeaders() });
  } catch (cause) {
    const detail = cause?.cause?.message || cause?.cause?.code || cause?.code || cause.message;
    const err = new Error(`Network error calling ${path}: ${detail} (host=${BASE})`);
    err.status = 502;
    throw err;
  }

  const transient =
    res.status === 429 ||
    (res.status >= 500 && res.status <= 599) ||
    (res.status >= 300 && res.status < 400);
  if (transient && attempt < MAX_RETRIES) {
    const retryAfter = Number(res.headers.get("retry-after"));
    const backoff = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : 400 * 2 ** attempt;
    await sleep(backoff);
    return request(path, attempt + 1);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`API-Football ${res.status} for ${path} ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const json = await res.json().catch(() => ({}));

  // Errors arrive in a 200 body. A rate-limit message is transient (retry);
  // anything else (bad key, plan limits) is surfaced so the cause is obvious.
  const msgs = errorMessages(json?.errors);
  if (msgs.length) {
    const text = msgs.join("; ");
    const rateLimited = /rate|limit|requests|minute|per day|quota/i.test(text);
    if (rateLimited && attempt < MAX_RETRIES) {
      await sleep(400 * 2 ** attempt);
      return request(path, attempt + 1);
    }
    const err = new Error(`API-Football error for ${path}: ${text}`);
    err.status = 502;
    throw err;
  }

  return json;
}

// --- status mapping --------------------------------------------------------
// API-Football "short" status -> the three buckets the app branches on.
const FINISHED = new Set(["FT", "AET", "PEN"]);
const LIVE = new Set(["1H", "HT", "2H", "ET", "BT", "P", "LIVE", "INT"]);
function mapStatus(short) {
  if (FINISHED.has(short)) return "finished";
  if (LIVE.has(short)) return "inprogress";
  return "notstarted"; // NS, TBD, PST, CANC, ABD, SUSP, AWD, WO, ...
}

// Adapt one API-Football fixture into the SofaScore-style event the app reads.
function adaptFixture(fx) {
  const home = fx.teams?.home || {};
  const away = fx.teams?.away || {};
  return {
    id: fx.fixture?.id,
    startTimestamp: fx.fixture?.timestamp ?? null,
    status: { type: mapStatus(fx.fixture?.status?.short) },
    homeTeam: { id: home.id, name: home.name, shortName: home.name, logo: home.logo || null },
    awayTeam: { id: away.id, name: away.name, shortName: away.name, logo: away.logo || null },
    homeScore: { current: fx.goals?.home ?? null },
    awayScore: { current: fx.goals?.away ?? null },
    leagueId: fx.league?.id ?? null,
    leagueName: fx.league?.name || null,
    // Pre-season/international friendlies carry unreliable scorelines (weakened,
    // experimental sides), so form is built competitive-only (see fetchTeamLastMatches).
    friendly: /friendl/i.test(fx.league?.name || ""),
    roundInfo: { round: fx.league?.round || null },
    venue: { name: fx.fixture?.venue?.name || null },
  };
}

function adaptFixtures(json) {
  const list = Array.isArray(json?.response) ? json.response : [];
  return { events: list.map(adaptFixture) };
}

const ymdUTC = (d) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;

// Current season YEAR for a league (API-Football seasons are years, e.g. 2025
// for a 2025/26 European campaign). Returned in the old { seasons:[{id,name}] }
// shape so callers can keep doing `seasons[0].id`.
export async function fetchLeagueSeason(leagueId) {
  const json = await request(`/leagues?id=${leagueId}&current=true`);
  const league = Array.isArray(json?.response) ? json.response[0] : null;
  const seasons = league?.seasons || [];
  const current = seasons.find((s) => s.current) || seasons[seasons.length - 1];
  if (!current) return { seasons: [] };
  return { seasons: [{ id: current.year, name: String(current.year) }] };
}

// Upcoming fixtures for a league: a generous date window (yesterday → +21d) so
// today's already-started matches, the multi-day range view, and the date
// picker's a-few-weeks-ahead jumps are all covered. All fixtures come back in
// one response, so page>0 is empty.
export async function fetchScheduledEvents(leagueId, season, page = 0) {
  if (page > 0) return { events: [] };
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const to = new Date(Date.now() + 21 * 24 * 60 * 60 * 1000);
  const json = await request(
    `/fixtures?league=${leagueId}&season=${season}&from=${ymdUTC(from)}&to=${ymdUTC(to)}`
  );
  return adaptFixtures(json);
}

// Whole-season fixtures for a league (callers filter to finished + date). The
// API returns the full season in a single response, so page>0 is empty — this
// keeps the multi-page dedup loops in fixtures.js to a single real call.
export async function fetchPastEvents(leagueId, season, page = 0) {
  if (page > 0) return { events: [] };
  const json = await request(`/fixtures?league=${leagueId}&season=${season}`);
  return adaptFixtures(json);
}

// A team's most recent fixtures (form). `last` returns the latest finished
// games, which parseFormFromEvents then orders and trims.
export async function fetchTeamLastMatches(teamId, page = 0) {
  if (page > 0) return { events: [] };
  // 20 (not 12) so that after friendlies are filtered out, enough competitive
  // games remain — especially in pre-season when the most recent fixtures are
  // mostly friendlies.
  const json = await request(`/fixtures?team=${teamId}&last=20`);
  // Exclude friendlies at the source so EVERY form/prediction consumer (form,
  // backtest events, analyzeMatchup/predict) gets competitive-only games. Friendly
  // scorelines are noise (weak/experimental sides) and were inflating form.
  const { events } = adaptFixtures(json);
  return { events: (events || []).filter((e) => !e.friendly) };
}

// Fold a string to its accent-stripped, lower-cased form for comparison
// ("Confiança" ⇒ "confianca").
const foldName = (s) =>
  String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

// API-Football's search rejects anything but alphanumerics + spaces, so strip
// accents (ç, ã) and punctuation (São -> Sao, F.C. -> F C) before searching.
function searchQuery(raw) {
  return raw
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
async function searchTeamRows(q) {
  if (!q || q.length < 3) return []; // API-Football requires >=3 chars to search
  const json = await request(`/teams?search=${encodeURIComponent(q)}`).catch(() => null);
  return Array.isArray(json?.response) ? json.response : [];
}

// Resolve a free-text team name to a team { id, name, country, logo }. Used by
// /analyze and /predict. Prefers an exact (accent/punctuation-insensitive) match,
// else the first result.
export async function fetchTeamByName(name) {
  const raw = String(name || "").trim();
  const q = searchQuery(raw);
  if (q.length < 3) return null;
  let rows = await searchTeamRows(q);
  // A compound / hyphenated club is stored WITH the hyphen ("Lokeren-Temse"), so
  // a space-joined full search ("Lokeren Temse") finds nothing (API-Football
  // matches substrings). Retry on the longest word; the fold match still picks
  // the right club out of the results.
  if (!rows.length && q.includes(" ")) {
    const word = q.split(/\s+/).filter((w) => w.length >= 3).sort((a, b) => b.length - a.length)[0];
    if (word) rows = await searchTeamRows(word);
  }
  if (!rows.length) return null;
  const folded = foldName(raw);
  const exact = rows.find((r) => foldName(r.team?.name) === folded);
  const pick = (exact || rows[0]).team;
  return pick ? { id: pick.id, name: pick.name, country: pick.country || null, logo: pick.logo || null } : null;
}

// The competitions a team plays this season. Used to find the shared domestic
// league of a free-text matchup, so /analyze can build that league's Elo + goal
// baselines and reach full model quality. Returns [{ id, name, type, country }].
export async function fetchTeamLeagues(teamId) {
  const json = await request(`/leagues?team=${teamId}&current=true`);
  const rows = Array.isArray(json?.response) ? json.response : [];
  return rows.map((r) => ({
    id: String(r.league?.id),
    name: r.league?.name,
    type: r.league?.type,
    country: r.country?.name || null,
  }));
}

// The next scheduled meeting between two teams (event generator needs a REAL
// fixture — squads/lineups — not a hypothetical). Returns the fixture's id,
// kickoff, league and the actual home/away (venue is set by the fixture, which
// may differ from the order the caller asked). null when none is scheduled.
export async function fetchHeadToHead(homeId, awayId) {
  const json = await request(`/fixtures/headtohead?h2h=${homeId}-${awayId}&next=1`);
  const rows = Array.isArray(json?.response) ? json.response : [];
  if (!rows.length) return null;
  const fx = rows[0];
  return {
    fixtureId: fx.fixture?.id,
    startTimestamp: fx.fixture?.timestamp ?? null,
    leagueId: fx.league?.id != null ? String(fx.league.id) : null,
    leagueName: fx.league?.name || null,
    home: fx.teams?.home?.name || null,
    away: fx.teams?.away?.name || null,
  };
}

// --- Player props (lineups + per-player season stats) ----------------------
// These power the World Cup player-prop markets (anytime scorer / to commit a
// foul / to be fouled / player tackle). They are NOT used by the matchday or
// results views — only the on-demand /match/:id/players endpoint hits them.

// Projected/actual lineups for a fixture. API-Football only publishes these
// ~20-40 min before kickoff, so an EMPTY response is normal for a match that
// hasn't reached that window — callers surface a "not available yet" state
// rather than treating it as an error.
export async function fetchFixtureLineups(fixtureId) {
  const json = await request(`/fixtures/lineups?fixture=${fixtureId}`);
  const list = Array.isArray(json?.response) ? json.response : [];
  return list.map((side) => ({
    teamId: side.team?.id ?? null,
    teamName: side.team?.name ?? null,
    formation: side.formation || null,
    startXI: (Array.isArray(side.startXI) ? side.startXI : []).map((e) => ({
      id: e.player?.id ?? null,
      name: e.player?.name ?? null,
      number: e.player?.number ?? null,
      pos: e.player?.pos || null,
      // "row:col" on the pitch (1 = GK line / leftmost). Drives the positional
      // foul model — only present on official lineups, not the projected XI.
      grid: e.player?.grid || null,
    })),
  }));
}

// Per-team match statistics for one finished fixture: corners, fouls committed,
// yellow / red cards. Full-match totals only (no halves). Lower leagues often have
// no statistics at all — then every value is null. Returns { [teamId]: {...} }.
export async function fetchFixtureTeamStats(fixtureId) {
  const json = await request(`/fixtures/statistics?fixture=${fixtureId}`);
  const list = Array.isArray(json?.response) ? json.response : [];
  const num = (side, type) => {
    const row = (side.statistics || []).find((s) => s.type === type);
    return row && row.value != null && row.value !== "" ? Number(row.value) : null;
  };
  const out = {};
  for (const side of list) {
    const teamId = side.team?.id;
    if (!teamId) continue;
    out[teamId] = { corners: num(side, "Corner Kicks"), fouls: num(side, "Fouls"), yellow: num(side, "Yellow Cards"), red: num(side, "Red Cards") };
  }
  return out;
}

// Per-team corner counts for one finished fixture, read from the match
// statistics feed. API-Football only reports a FULL-MATCH total (there is no
// per-half breakdown anywhere in the API), and coverage is patchy for lower-
// profile/older matches — so a missing value comes back as null and callers
// simply average over the matches that do have data. Returns { [teamId]: corners|null }.
export async function fetchFixtureStats(fixtureId) {
  const json = await request(`/fixtures/statistics?fixture=${fixtureId}`);
  const list = Array.isArray(json?.response) ? json.response : [];
  const out = {};
  for (const side of list) {
    const teamId = side.team?.id;
    if (!teamId) continue;
    const row = (side.statistics || []).find((s) => s.type === "Corner Kicks");
    out[teamId] = row && row.value != null ? Number(row.value) : null;
  }
  return out;
}

// The two team ids (+ names) for a fixture, plus its league season. Used by the
// player-props fallback to find each squad when official lineups aren't out yet.
export async function fetchFixtureTeams(fixtureId) {
  const json = await request(`/fixtures?id=${fixtureId}`);
  const fx = Array.isArray(json?.response) ? json.response[0] : null;
  if (!fx) return null;
  return {
    home: { id: fx.teams?.home?.id ?? null, name: fx.teams?.home?.name ?? null },
    away: { id: fx.teams?.away?.id ?? null, name: fx.teams?.away?.name ?? null },
    season: fx.league?.season ?? null,
    leagueId: fx.league?.id ?? null,
    leagueName: fx.league?.name ?? null,
    round: fx.league?.round ?? null,
    kickoff: fx.fixture?.timestamp ?? null,
    status: mapStatus(fx.fixture?.status?.short),
  };
}

// Every team in a league season (/teams?league=&season=) — the /predict team search
// index is built from these.
export async function fetchLeagueTeams(leagueId, season) {
  const json = await request(`/teams?league=${leagueId}&season=${season}`);
  const rows = Array.isArray(json?.response) ? json.response : [];
  return rows
    .map((r) => ({ id: r.team?.id, name: r.team?.name, country: r.team?.country || null, logo: r.team?.logo || null, national: Boolean(r.team?.national) }))
    .filter((t) => t.id && t.name);
}

// A team's next `n` fixtures, any competition, soonest first.
export async function fetchTeamNextFixtures(teamId, n = 10) {
  const json = await request(`/fixtures?team=${teamId}&next=${n}`);
  const rows = Array.isArray(json?.response) ? json.response : [];
  return rows.map((fx) => ({
    id: fx.fixture?.id,
    kickoff: fx.fixture?.timestamp ?? null,
    leagueId: fx.league?.id != null ? String(fx.league.id) : null,
    leagueName: fx.league?.name || null,
    round: fx.league?.round || null,
    home: { id: fx.teams?.home?.id ?? null, name: fx.teams?.home?.name ?? null, logo: fx.teams?.home?.logo ?? null },
    away: { id: fx.teams?.away?.id ?? null, name: fx.teams?.away?.name ?? null, logo: fx.teams?.away?.logo ?? null },
  })).filter((f) => f.id);
}

// A team's players for a season, ranked by minutes played FOR THAT TEAM. The
// /players?team= endpoint scopes statistics to the team's own competitions, so
// for a national team these are international minutes — a good proxy for "who
// actually starts" when no official lineup exists yet. Paginated (20/page); we
// cap the pages so a deep squad can't blow the rate budget. Rates are NOT taken
// from here (international samples are tiny) — only the player ids/ranking are.
export async function fetchTeamSquadByMinutes(teamId, season, maxPages = 3) {
  const out = [];
  let page = 1;
  let totalPages = 1;
  do {
    const json = await request(`/players?team=${teamId}&season=${season}&page=${page}`);
    const rows = Array.isArray(json?.response) ? json.response : [];
    totalPages = json?.paging?.total || 1;
    for (const r of rows) {
      const blocks = Array.isArray(r.statistics) ? r.statistics : [];
      let minutes = 0, pos = null, posMin = -1;
      for (const b of blocks) {
        const m = b.games?.minutes || 0;
        minutes += m;
        if (m > posMin) { posMin = m; pos = b.games?.position || pos; }
      }
      if (r.player?.id) {
        out.push({ id: r.player.id, name: r.player.name || null, pos, minutes });
      }
    }
    page += 1;
  } while (page <= totalPages && page <= maxPages);

  out.sort((a, b) => b.minutes - a.minutes);
  return out;
}

// One player's season statistics, SUMMED across every competition they played
// that season (league + domestic cups + internationals) into the raw counts the
// prop model turns into per-90 rates. World Cup national-team samples are tiny,
// so callers pass the player's most recent CLUB season here — the honest best
// signal available before the tournament generates its own data. Returns null
// when the player row is missing entirely.
export async function fetchPlayerSeasonStats(playerId, season) {
  const json = await request(`/players?id=${playerId}&season=${season}`);
  const row = Array.isArray(json?.response) ? json.response[0] : null;
  if (!row) return null;

  const blocks = Array.isArray(row.statistics) ? row.statistics : [];
  let minutes = 0, apps = 0, goals = 0, assists = 0, saves = 0, foulsCommitted = 0, foulsDrawn = 0, tackles = 0;
  let shots = 0, shotsOnTarget = 0, yellow = 0, dribbles = 0;
  let pos = null, posMinutes = -1;
  for (const b of blocks) {
    const m = b.games?.minutes || 0;
    minutes += m;
    apps += b.games?.appearences || 0;
    goals += b.goals?.total || 0;
    // Assists (feeds the score-or-assist market) and goalkeeper saves (feeds the
    // GK saves market) both live under `goals` in the API-Football stat block.
    assists += b.goals?.assists || 0;
    saves += b.goals?.saves || 0;
    foulsCommitted += b.fouls?.committed || 0;
    foulsDrawn += b.fouls?.drawn || 0;
    tackles += b.tackles?.total || 0;
    shots += b.shots?.total || 0;
    shotsOnTarget += b.shots?.on || 0;
    yellow += b.cards?.yellow || 0;
    // Dribble attempts — the ball-carrying threat that feeds the positional
    // foul model (a winger who runs at defenders draws fouls from them).
    dribbles += b.dribbles?.attempts || 0;
    // Position from whichever competition they played the most in.
    if (m > posMinutes) { posMinutes = m; pos = b.games?.position || pos; }
  }

  return {
    id: playerId,
    name: row.player?.name || null,
    photo: row.player?.photo || null,
    pos,
    minutes,
    apps,
    goals,
    assists,
    saves,
    foulsCommitted,
    foulsDrawn,
    tackles,
    shots,
    shotsOnTarget,
    yellow,
    dribbles,
  };
}

// --- Bookmaker odds (for value betting) ------------------------------------
//
// Pre-match odds for one fixture across every bookmaker the feed carries. We
// only keep the three markets our model prices cleanly off its scoreline grid —
// Match Winner (1X2), Over/Under 2.5 goals, and Both Teams Score — and for each
// selection we take the BEST (highest) decimal price across all books, plus
// which book offered it. Returns null when no odds are published yet (odds
// appear a few days out and disappear at kickoff).
export async function fetchFixtureOdds(fixtureId) {
  const json = await request(`/odds?fixture=${fixtureId}`);
  const row = Array.isArray(json?.response) ? json.response[0] : null;
  const books = row?.bookmakers;
  if (!Array.isArray(books) || !books.length) return null;

  // best[selectionKey] = { odd, book } with the highest odd seen so far.
  const best = {};
  // byBook[bookName][selectionKey] = odd — each book's own price, so callers can
  // quote one named bookmaker (the research agent prefers Betano) instead of the
  // best-of-market.
  const byBook = {};
  const consider = (key, oddStr, bookName) => {
    const odd = parseFloat(oddStr);
    if (!(odd > 1)) return;
    (byBook[bookName] ||= {})[key] = odd;
    if (!best[key] || odd > best[key].odd) best[key] = { odd, book: bookName };
  };

  // Corner Over/Under lines keyed by market bucket → line → { over, under }. Books
  // publish many lines per fixture (Over 4.5, Over 5.5, …); the Odds Generator
  // prices whichever land in the user's odds range, so keep them all, best odd per
  // side per line. CORNER_BUCKETS maps the feed's market names to our buckets.
  const CORNER_BUCKETS = {
    "Corners Over Under": "totalFull",
    "Total Corners (1st Half)": "total1H",
    "Home Corners Over/Under": "homeFull",
    "Away Corners Over/Under": "awayFull",
    "Home Total Corners (1st Half)": "home1H",
    "Away Total Corners (1st Half)": "away1H",
  };
  const corners = {};
  const considerCorner = (bucket, side, line, oddStr, bookName) => {
    const odd = parseFloat(oddStr);
    if (!(odd > 1)) return;
    const b = (corners[bucket] ||= {});
    const row = (b[line] ||= {});
    if (!row[side] || odd > row[side].odd) row[side] = { odd, book: bookName };
  };

  for (const bk of books) {
    const name = bk.name || "—";
    for (const bet of bk.bets || []) {
      const market = bet.name;
      const cornerBucket = CORNER_BUCKETS[market];
      if (cornerBucket) {
        for (const v of bet.values || []) {
          const mo = /^(Over|Under)\s+([\d.]+)$/.exec(String(v.value));
          if (mo) considerCorner(cornerBucket, mo[1].toLowerCase(), mo[2], v.odd, name);
        }
        continue;
      }
      for (const v of bet.values || []) {
        const val = String(v.value);
        if (market === "Match Winner") {
          if (val === "Home") consider("homeWin", v.odd, name);
          else if (val === "Draw") consider("draw", v.odd, name);
          else if (val === "Away") consider("awayWin", v.odd, name);
        } else if (market === "Goals Over/Under") {
          if (val === "Over 1.5") consider("over15", v.odd, name);
          else if (val === "Under 1.5") consider("under15", v.odd, name);
          else if (val === "Over 2.5") consider("over25", v.odd, name);
          else if (val === "Under 2.5") consider("under25", v.odd, name);
          else if (val === "Over 3.5") consider("over35", v.odd, name);
          else if (val === "Under 3.5") consider("under35", v.odd, name);
        } else if (market === "Double Chance") {
          if (val === "Home/Draw") consider("dc1x", v.odd, name);
          else if (val === "Home/Away") consider("dc12", v.odd, name);
          else if (val === "Draw/Away") consider("dcx2", v.odd, name);
        } else if (market === "Both Teams Score") {
          if (val === "Yes") consider("bttsYes", v.odd, name);
          else if (val === "No") consider("bttsNo", v.odd, name);
        } else if (market === "Clean Sheet - Home") {
          // Home keeps a clean sheet ⇔ the AWAY team fails to score.
          if (val === "No") consider("awayToScore", v.odd, name);
          else if (val === "Yes") consider("awayNoScore", v.odd, name);
        } else if (market === "Clean Sheet - Away") {
          // Away keeps a clean sheet ⇔ the HOME team fails to score.
          if (val === "No") consider("homeToScore", v.odd, name);
          else if (val === "Yes") consider("homeNoScore", v.odd, name);
        } else if (market === "Total - Home") {
          // "2+ home goals" is Over 1.5 on the home team total.
          if (val === "Over 1.5") consider("home2Plus", v.odd, name);
          else if (val === "Under 1.5") consider("homeUnder2", v.odd, name);
        } else if (market === "Total - Away") {
          if (val === "Over 1.5") consider("away2Plus", v.odd, name);
          else if (val === "Under 1.5") consider("awayUnder2", v.odd, name);
        }
      }
    }
  }

  if (!Object.keys(best).length && !Object.keys(corners).length) return null;
  return { bookmakers: books.length, best, corners, byBook };
}

// The last `n` meetings between two teams (any venue, any competition), newest
// first. For the research agent's head-to-head line — the model doesn't use H2H.
export async function fetchHeadToHeadLast(homeId, awayId, n = 5) {
  const json = await request(`/fixtures/headtohead?h2h=${homeId}-${awayId}&last=${n}`);
  const rows = Array.isArray(json?.response) ? json.response : [];
  return rows.map((fx) => ({
    date: fx.fixture?.date?.slice(0, 10) || null,
    league: fx.league?.name || null,
    home: fx.teams?.home?.name || null,
    away: fx.teams?.away?.name || null,
    score: fx.goals?.home != null && fx.goals?.away != null ? `${fx.goals.home}-${fx.goals.away}` : null,
  }));
}

// Live status for up to 20 fixtures in ONE call (/fixtures?ids=a-b-c), never
// cached — the agent's last check that a pick hasn't kicked off before sending.
export async function fetchFixtureStatuses(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 20) {
    const json = await request(`/fixtures?ids=${ids.slice(i, i + 20).join("-")}`);
    for (const fx of Array.isArray(json?.response) ? json.response : []) {
      out[fx.fixture?.id] = { status: mapStatus(fx.fixture?.status?.short), short: fx.fixture?.status?.short || null, kickoff: fx.fixture?.timestamp ?? null };
    }
  }
  return out;
}

// Players unavailable for a fixture (injured / suspended). API-Football populates
// this from ~a few days before kickoff. `type` is "Missing Fixture" (definitely
// out) or "Questionable" (doubtful); `reason` is the cause (e.g. "Hamstring
// Injury", "Suspended"). Empty/none → returns [].
export async function fetchFixtureInjuries(fixtureId) {
  const json = await request(`/injuries?fixture=${fixtureId}`);
  const list = Array.isArray(json?.response) ? json.response : [];
  return list
    .map((r) => ({
      teamId: r.team?.id,
      teamName: r.team?.name,
      playerId: r.player?.id,
      playerName: r.player?.name,
      photo: r.player?.photo || null,
      type: r.player?.type || null,
      reason: r.player?.reason || null,
    }))
    .filter((x) => x.playerId && x.teamId);
}

// Every in-play fixture across ALL leagues in a SINGLE upstream call
// (/fixtures?live=all) — the cheapest way to power a live-score ticker, since it
// costs one request no matter how many matches are live. Returns just what the
// UI needs: id, current score, elapsed minute and the short status (1H, HT, 2H,
// ET, BT, P, LIVE, INT).
export async function fetchLiveFixtures() {
  const json = await request(`/fixtures?live=all`);
  const list = Array.isArray(json?.response) ? json.response : [];
  return list
    .map((fx) => ({
      id: fx.fixture?.id,
      status: fx.fixture?.status?.short || null,
      elapsed: fx.fixture?.status?.elapsed ?? null,
      home: fx.goals?.home ?? null,
      away: fx.goals?.away ?? null,
    }))
    .filter((x) => x.id);
}

// Every fixture across ALL leagues on a given UTC calendar date in ONE call
// (/fixtures?date=YYYY-MM-DD). Used to count matches per league for a day without
// fanning out per-league. Returns just id, leagueId and kickoff timestamp.
export async function fetchFixturesByDate(date) {
  const json = await request(`/fixtures?date=${date}`);
  const list = Array.isArray(json?.response) ? json.response : [];
  return list
    .map((fx) => ({
      id: fx.fixture?.id,
      leagueId: fx.league?.id,
      startTimestamp: fx.fixture?.timestamp ?? null,
      status: mapStatus(fx.fixture?.status?.short),
      homeId: fx.teams?.home?.id ?? null,
      awayId: fx.teams?.away?.id ?? null,
      home: fx.teams?.home?.name ?? null,
      away: fx.teams?.away?.name ?? null,
      homeScore: fx.goals?.home ?? null,
      awayScore: fx.goals?.away ?? null,
    }))
    .filter((x) => x.id && x.leagueId);
}

// League standings (/standings) — every group's table, with home/away splits and the
// feed's zone label per rank ("Promotion - Champions League (League phase)",
// "Relegation - …"). Leagues with conferences/groups return several tables.
export async function fetchStandings(leagueId, season) {
  const json = await request(`/standings?league=${leagueId}&season=${season}`);
  const groups = json?.response?.[0]?.league?.standings || [];
  const split = (s) => ({
    P: s?.played ?? 0, W: s?.win ?? 0, D: s?.draw ?? 0, L: s?.lose ?? 0,
    GF: s?.goals?.for ?? 0, GA: s?.goals?.against ?? 0,
  });
  return groups.map((rows) => (rows || []).map((r) => ({
    pos: r.rank,
    id: r.team?.id ?? null,
    name: r.team?.name ?? null,
    logo: r.team?.logo || null,
    group: r.group || null,
    Pts: r.points ?? 0,
    GD: r.goalsDiff ?? 0,
    form: r.form || "",
    zone: r.description || null,
    all: split(r.all),
    home: split(r.home),
    away: split(r.away),
  })));
}

// The last `n` meetings of two teams as full events (same shape as team history).
export async function fetchHeadToHeadEvents(teamA, teamB, n = 10) {
  const json = await request(`/fixtures/headtohead?h2h=${teamA}-${teamB}&last=${n}`);
  return adaptFixtures(json).events;
}
