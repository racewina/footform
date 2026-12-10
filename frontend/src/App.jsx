import { useState, useEffect, useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Analytics } from "@vercel/analytics/react";
import Sidebar from "./components/Sidebar";
import FixturesPage, { MatchPage } from "./pages/FixturesPage";
import BottomNav from "./components/BottomNav";
import FirstVisitGuide from "./components/FirstVisitGuide";
import { useQuery } from "@tanstack/react-query";
import AskPage from "./pages/AskPage";
import ResultsPage from "./pages/ResultsPage";
import SafeBetsPage from "./pages/SafeBetsPage";
import VipBetPage from "./pages/VipBetPage";
import EuropeStrongestPage from "./pages/EuropeStrongestPage";
import PropsFinderPage from "./pages/PropsFinderPage";
import OddsGeneratorPage from "./pages/OddsGeneratorPage";
import CornerGeneratorPage from "./pages/CornerGeneratorPage";
import EventGeneratorPage from "./pages/EventGeneratorPage";
import Team2PlusScanPage from "./pages/Team2PlusScanPage";
import BlendBetsPage from "./pages/BlendBetsPage";
import ToolGate from "./components/ToolGate";
import RoiPage from "./pages/RoiPage";
import PullToRefresh from "./components/PullToRefresh";
import { pathFor, parseLocation, matchView, matchIdOf } from "./routes";
import { BLEND_VIEWS, TWOPLUS_VIEWS } from "./nav";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false } },
});

const spinnerCSS = `
@keyframes spin { to { transform: rotate(360deg); } }
`;

// Where the address bar says to start (path, ?date=, ?match=), read once.
const initialLocation = typeof window !== "undefined" ? parseLocation() : { view: "today", date: null, match: null };

export default function App() {
  const [selectedLeague, setSelectedLeague] = useState(initialLocation.view);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  // App-wide viewed date, shared by the sidebar's date selector and the fixtures
  // view, so picking a day in either keeps the whole app on that day.
  const [viewDate, setViewDate] = useState(() => {
    if (initialLocation.date) return initialLocation.date;
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  });
  // In-app navigation history wired into the browser History API so the Android
  // hardware/gesture back (and the in-app back button) step through views instead
  // of closing the PWA. A ref mirrors the stack so the popstate listener — bound
  // once — always reads the latest value.
  const [navStack, setNavStack] = useState([]);
  const navStackRef = useRef(navStack);
  navStackRef.current = navStack;

  // A specific match to scroll to + highlight when we land on a league via a deep
  // link (from a shared /predict page or an SEO page). Cleared on any manual nav.
  const [focusMatch, setFocusMatch] = useState(initialLocation.match);

  const { data: liveData } = useQuery({
    queryKey: ["live"],
    queryFn: async () => { const r = await fetch("/api/live"); return r.ok ? r.json() : { live: [] }; },
    refetchInterval: 30000,
    staleTime: 25000,
  }, queryClient);
  const liveCount = liveData?.live?.length || 0;

  const navigate = (id) => {
    if (String(id) === String(selectedLeague)) return;
    setNavStack((s) => [...s, selectedLeague]);
    setSelectedLeague(id);
    setFocusMatch(null);
    // One browser history entry per forward navigation, at the view's own URL, so
    // a system/gesture back pops it (popstate) and the address is shareable.
    window.history.pushState({ ff: true }, "", pathFor(id, viewDate));
  };

  // Open a specific fixture from a VIP / Safe Bets card: jump to its league's
  // fixtures on the match's own date and focus (scroll + highlight) it — same
  // landing as a /predict deep link, but in-app. Sets focus AFTER the nav so
  // navigate()'s focus-clear doesn't wipe it.
  const openFixture = (leagueId, kickoff, matchId) => {
    if (!leagueId) return;
    if (kickoff) {
      const d = new Date(kickoff * 1000);
      d.setHours(0, 0, 0, 0);
      setViewDate(d);
    }
    if (String(leagueId) !== String(selectedLeague)) {
      setNavStack((s) => [...s, selectedLeague]);
      setSelectedLeague(String(leagueId));
      window.history.pushState({ ff: true }, "", pathFor(String(leagueId), kickoff ? new Date(kickoff * 1000) : viewDate, matchId));
    }
    setFocusMatch(matchId ? String(matchId) : null);
  };

  // The match page (/match/<id>). Opened from a card it renders straight away
  // from the card's own data (kept here by id); opened from a link it loads.
  const matchCache = useRef(new Map());
  const openMatch = (fixture, league, season) => {
    if (!fixture?.id) return;
    matchCache.current.set(String(fixture.id), { fixture, league, season });
    navigate(matchView(fixture.id));
  };

  // Switch between variants of one merged page (Blend Bets scope/odds band,
  // Team 2+ Goals scope) — like a filter, so it doesn't add a Back step.
  const switchView = (id) => {
    setSelectedLeague(id);
    setFocusMatch(null);
  };

  // Keep the address bar in step with what's on screen (view, date, focused
  // match) without adding history entries — so the URL can be copied and shared at
  // any moment, and a reload reopens the same view. The initial deep link
  // (/matches/39?date=…&match=…, or an old /?league=39&… link) is read above and
  // normalised here.
  useEffect(() => {
    const want = pathFor(selectedLeague, viewDate, focusMatch);
    if (want !== window.location.pathname + window.location.search) {
      window.history.replaceState(window.history.state, "", want);
    }
  }, [selectedLeague, viewDate, focusMatch]);
  // Both the system back and our button flow through popstate, so there's a
  // single source of truth and no divergence.
  const goBack = () => {
    if (navStack.length) window.history.back();
  };

  // Pull-to-refresh handler: refetch every query mounted on the current view
  // (fixtures, counts, whatever the page reads), so the gesture refreshes the
  // data the user is actually looking at — the same effect Android's native
  // pull gives, without a full page reload that would drop scroll/nav state.
  const handleRefresh = () => queryClient.refetchQueries({ type: "active" });

  useEffect(() => {
    const onPop = () => {
      const stack = navStackRef.current;
      if (!stack.length) return; // at the root — let the browser exit the app
      setSelectedLeague(stack[stack.length - 1]);
      setNavStack(stack.slice(0, -1));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <style>{spinnerCSS}</style>
      <div style={styles.app}>
        <Sidebar
          selectedId={selectedLeague}
          onSelect={navigate}
          date={viewDate}
          onDateChange={setViewDate}
          mobileOpen={mobileMenuOpen}
          onClose={() => setMobileMenuOpen(false)}
        />
        <main className="app-main" style={styles.main}>
          <header style={styles.header}>
            {navStack.length > 0 && (
              <button style={styles.backBtn} onClick={goBack} aria-label="Go back">
                ‹
              </button>
            )}
            <button className="app-menu-btn" style={styles.menuBtn} onClick={() => setMobileMenuOpen(true)} aria-label="Open menu">
              ☰
            </button>
            <LeaguePill leagueId={matchIdOf(selectedLeague) ? "match" : selectedLeague} />
          </header>
          <PullToRefresh onRefresh={handleRefresh}>
          {BLEND_VIEWS.includes(selectedLeague) && <BlendVariants view={selectedLeague} onSwitch={switchView} />}
          {TWOPLUS_VIEWS.includes(selectedLeague) && <TwoPlusVariants view={selectedLeague} onSwitch={switchView} />}
          {matchIdOf(selectedLeague)
            ? <MatchPage
                matchId={matchIdOf(selectedLeague)}
                initial={matchCache.current.get(matchIdOf(selectedLeague))}
                onOpenLeague={(leagueId, kickoff) => openFixture(leagueId, kickoff, matchIdOf(selectedLeague))}
              />
            : selectedLeague === "live"
            ? <FixturesPage key="live" leagueId="today" date={startOfToday()} onDateChange={setViewDate} onOpenMatch={openMatch} liveView />
            : selectedLeague === "results"
            ? <ResultsPage />
            : selectedLeague === "ask"
              ? <AskPage />
            : selectedLeague === "props-finder"
              ? <PropsFinderPage />
            : selectedLeague === "odds-gen"
              ? <OddsGeneratorPage date={viewDate} onDateChange={setViewDate} onOpenLeague={navigate} />
            : selectedLeague === "corner-gen"
              ? <ToolGate title="Corner Generator"><CornerGeneratorPage date={viewDate} onDateChange={setViewDate} onOpenLeague={navigate} /></ToolGate>
            : selectedLeague === "event-gen"
              ? <ToolGate title="Event Generator"><EventGeneratorPage date={viewDate} /></ToolGate>
            : selectedLeague === "europe-strongest"
              ? <EuropeStrongestPage />
            : selectedLeague === "team2plus-scan"
              ? <ToolGate title="2+ Goals Scan"><Team2PlusScanPage /></ToolGate>
            : selectedLeague === "team2plus-all"
              ? <ToolGate title="Team 2+ Goals"><BlendBetsPage kind="team2plus" onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "team2plus-eng"
              ? <ToolGate title="England 2+ Goals"><BlendBetsPage kind="team2plus" scope="england" onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "blend-bets"
              ? <ToolGate title="Blend Bets"><BlendBetsPage onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "blend-high"
              ? <ToolGate title="Blend Bets 10–50"><BlendBetsPage band="high" onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "blend-england"
              ? <ToolGate title="England Blend Bets"><BlendBetsPage scope="england" onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "blend-england-high"
              ? <ToolGate title="England Blend 10–50"><BlendBetsPage scope="england" band="high" onOpenFixture={openFixture} /></ToolGate>
            : selectedLeague === "roi"
              ? <RoiPage />
              : selectedLeague === "vip"
              ? <VipBetPage onOpenFixture={openFixture} />
              : selectedLeague === "safebets"
                ? <SafeBetsPage onOpenFixture={openFixture} />
                  : selectedLeague
                    ? <FixturesPage leagueId={selectedLeague} date={viewDate} onDateChange={setViewDate} focusMatchId={focusMatch} onOpenMatch={openMatch} />
                    : <NoLeaguePrompt />
          }
          </PullToRefresh>
        </main>
      </div>
      <BottomNav view={selectedLeague} onSelect={navigate} onMore={() => setMobileMenuOpen(true)} liveCount={liveCount} />
      <FirstVisitGuide />
      <Analytics />
    </QueryClientProvider>
  );
}

const LEAGUE_NAMES = {
  "today": { name: "Today's Matches", flag: "📅" },
  "live": { name: "Live now", flag: "🔴" },
  "match": { name: "Match", flag: "⚽" },
  "ask": { name: "Ask FootForm", flag: "💬" },
  "results": { name: "Track Record", flag: "📊" },
  "safebets": { name: "Safe Bets", flag: "🎯" },
  "vip": { name: "VIP Bet", flag: "💎" },
  "props-finder": { name: "Props Finder", flag: "🔎" },
  "odds-gen": { name: "Odds Generator", flag: "🎰" },
  "corner-gen": { name: "Corner Generator", flag: "⛳" },
  "event-gen": { name: "Event Generator", flag: "⚡" },
  "europe-strongest": { name: "Europe Strongest Matches", flag: "🌍" },
  "euro-domestic": { name: "Europe → Domestic", flag: "🇪🇺" },
  "standouts": { name: "Standout Teams", flag: "⭐" },
  "team2plus-scan": { name: "Team 2+ Goals", flag: "⚽" },
  "team2plus-all": { name: "Team 2+ Goals", flag: "⚽" },
  "team2plus-eng": { name: "Team 2+ Goals", flag: "⚽" },
  "blend-bets": { name: "Blend Bets", flag: "🔀" },
  "blend-high": { name: "Blend Bets", flag: "🔀" },
  "blend-england": { name: "Blend Bets", flag: "🔀" },
  "blend-england-high": { name: "Blend Bets", flag: "🔀" },
  "roi": { name: "ROI Tracker", flag: "💹" },
  "39": { name: "Premier League", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "40": { name: "Championship", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "41": { name: "League One", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "42": { name: "League Two", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "48": { name: "EFL Cup", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "43": { name: "National League", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "50": { name: "National League North", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "51": { name: "National League South", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "45": { name: "FA Cup", flag: "🏴󠁧󠁢󠁥󠁮󠁧󠁿" },
  "143": { name: "Copa del Rey", flag: "🇪🇸" },
  "137": { name: "Coppa Italia", flag: "🇮🇹" },
  "81": { name: "DFB Pokal", flag: "🇩🇪" },
  "66": { name: "Coupe de France", flag: "🇫🇷" },
  "90": { name: "KNVB Beker", flag: "🇳🇱" },
  "96": { name: "Taça de Portugal", flag: "🇵🇹" },
  "179": { name: "Scottish Premiership", flag: "🏴󠁧󠁢󠁳󠁣󠁴󠁿" },
  "180": { name: "Scottish Championship", flag: "🏴󠁧󠁢󠁳󠁣󠁴󠁿" },
  "140": { name: "La Liga", flag: "🇪🇸" },
  "141": { name: "La Liga 2", flag: "🇪🇸" },
  "435": { name: "Primera División RFEF - Group 1", flag: "🇪🇸" },
  "436": { name: "Primera División RFEF - Group 2", flag: "🇪🇸" },
  "135": { name: "Serie A", flag: "🇮🇹" },
  "136": { name: "Serie B", flag: "🇮🇹" },
  "78": { name: "Bundesliga", flag: "🇩🇪" },
  "79": { name: "2. Bundesliga", flag: "🇩🇪" },
  "80": { name: "3. Liga", flag: "🇩🇪" },
  "61": { name: "Ligue 1", flag: "🇫🇷" },
  "62": { name: "Ligue 2", flag: "🇫🇷" },
  "357": { name: "Premier Division", flag: "🇮🇪" },
  "88": { name: "Eredivisie", flag: "🇳🇱" },
  "94": { name: "Primeira Liga", flag: "🇵🇹" },
  "203": { name: "Süper Lig", flag: "🇹🇷" },
  "144": { name: "Pro League", flag: "🇧🇪" },
  "145": { name: "Challenger Pro League", flag: "🇧🇪" },
  "218": { name: "Austrian Bundesliga", flag: "🇦🇹" },
  "219": { name: "2. Liga", flag: "🇦🇹" },
  "103": { name: "Eliteserien", flag: "🇳🇴" },
  "104": { name: "1. Division", flag: "🇳🇴" },
  "113": { name: "Allsvenskan", flag: "🇸🇪" },
  "114": { name: "Superettan", flag: "🇸🇪" },
  "119": { name: "Superliga", flag: "🇩🇰" },
  "120": { name: "1. Division", flag: "🇩🇰" },
  "329": { name: "Meistriliiga", flag: "🇪🇪" },
  "328": { name: "Esiliiga A", flag: "🇪🇪" },
  "244": { name: "Veikkausliiga", flag: "🇫🇮" },
  "1087": { name: "Ykkösliiga", flag: "🇫🇮" },
  "245": { name: "Ykkönen", flag: "🇫🇮" },
  "247": { name: "Kakkonen A", flag: "🇫🇮" },
  "248": { name: "Kakkonen B", flag: "🇫🇮" },
  "249": { name: "Kakkonen C", flag: "🇫🇮" },
  "164": { name: "Besta deild", flag: "🇮🇸" },
  "165": { name: "1. Deild", flag: "🇮🇸" },
  "89": { name: "Eerste Divisie", flag: "🇳🇱" },
  "95": { name: "Liga 2", flag: "🇵🇹" },
  "207": { name: "Super League", flag: "🇨🇭" },
  "208": { name: "Challenge League", flag: "🇨🇭" },
  "204": { name: "1. Lig", flag: "🇹🇷" },
  "106": { name: "Ekstraklasa", flag: "🇵🇱" },
  "345": { name: "Czech First League", flag: "🇨🇿" },
  "271": { name: "NB I", flag: "🇭🇺" },
  "283": { name: "Superliga", flag: "🇷🇴" },
  "286": { name: "Super Liga", flag: "🇷🇸" },
  "332": { name: "Super Liga", flag: "🇸🇰" },
  "210": { name: "HNL", flag: "🇭🇷" },
  "172": { name: "Parva Liga", flag: "🇧🇬" },
  "197": { name: "Super League 1", flag: "🇬🇷" },
  "318": { name: "First Division", flag: "🇨🇾" },
  "71": { name: "Brasileirão Série A", flag: "🇧🇷" },
  "72": { name: "Brasileirão Série B", flag: "🇧🇷" },
  "75": { name: "Brasileirão Série C", flag: "🇧🇷" },
  "76": { name: "Brasileirão Série D", flag: "🇧🇷" },
  "128": { name: "Liga Profesional", flag: "🇦🇷" },
  "129": { name: "Primera Nacional", flag: "🇦🇷" },
  "131": { name: "Primera B Metropolitana", flag: "🇦🇷" },
  "132": { name: "Primera C", flag: "🇦🇷" },
  "134": { name: "Torneo Federal A", flag: "🇦🇷" },
  "242": { name: "LigaPro Serie A", flag: "🇪🇨" },
  "344": { name: "Primera División", flag: "🇧🇴" },
  "268": { name: "Primera División", flag: "🇺🇾" },
  "250": { name: "División Profesional Apertura", flag: "🇵🇾" },
  "252": { name: "División Profesional Clausura", flag: "🇵🇾" },
  "772": { name: "Leagues Cup", flag: "🌎" },
  "1028": { name: "CONCACAF Central American Cup", flag: "🌎" },
  "265": { name: "Liga de Primera", flag: "🇨🇱" },
  "239": { name: "Primera A", flag: "🇨🇴" },
  "299": { name: "Primera División", flag: "🇻🇪" },
  "162": { name: "Primera División", flag: "🇨🇷" },
  "138": { name: "Serie C - Group A", flag: "🇮🇹" },
  "942": { name: "Serie C - Group B", flag: "🇮🇹" },
  "943": { name: "Serie C - Group C", flag: "🇮🇹" },
  "63": { name: "National", flag: "🇫🇷" },
  "211": { name: "First NL", flag: "🇭🇷" },
  "122": { name: "2. Division", flag: "🇩🇰" },
  "107": { name: "I Liga", flag: "🇵🇱" },
  "563": { name: "Ettan Norra", flag: "🇸🇪" },
  "564": { name: "Ettan Södra", flag: "🇸🇪" },
  "593": { name: "Division 2 Norra Svealand", flag: "🇸🇪" },
  "595": { name: "Division 2 Södra Svealand", flag: "🇸🇪" },
  "596": { name: "Division 2 Västra Götaland", flag: "🇸🇪" },
  "253": { name: "Major League Soccer", flag: "🇺🇸" },
  "255": { name: "USL Championship", flag: "🇺🇸" },
  "479": { name: "Premier League", flag: "🇨🇦" },
  "262": { name: "Liga MX", flag: "🇲🇽" },
  "169": { name: "Super League", flag: "🇨🇳" },
  "170": { name: "League One", flag: "🇨🇳" },
  "292": { name: "K League 1", flag: "🇰🇷" },
  "293": { name: "K League 2", flag: "🇰🇷" },
  "98": { name: "J1 League", flag: "🇯🇵" },
  "99": { name: "J2 League", flag: "🇯🇵" },
  "102": { name: "Emperor Cup", flag: "🇯🇵" },
  "288": { name: "Premier Soccer League", flag: "🇿🇦" },
  "233": { name: "Egyptian Premier League", flag: "🇪🇬" },
  "307": { name: "Saudi Pro League", flag: "🇸🇦" },
  "2":  { name: "Champions League", flag: "🇪🇺" },
  "3": { name: "Europa League", flag: "🇪🇺" },
  "848": { name: "Conference League", flag: "🇪🇺" },
  "5": { name: "UEFA Nations League", flag: "🇪🇺" },
  "13": { name: "CONMEBOL Libertadores", flag: "🌎" },
  "11": { name: "CONMEBOL Sudamericana", flag: "🌎" },
  "17": { name: "AFC Champions League Elite", flag: "🌏" },
  "18": { name: "AFC Champions League Two", flag: "🌏" },
  "73": { name: "Copa do Brasil", flag: "🇧🇷" },
  "130": { name: "Copa Argentina", flag: "🇦🇷" },
  "267": { name: "Copa Chile", flag: "🇨🇱" },
  "241": { name: "Copa Colombia", flag: "🇨🇴" },
  "1": { name: "World Cup", flag: "🌍" },
  "10": { name: "International Friendlies", flag: "🤝" },
  "667": { name: "Club Friendlies", flag: "🤝" },
};

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };

// Segmented control shared by the merged pages.
function Seg({ label, options, value, onChange }) {
  return (
    <div style={styles.segRow}>
      <span style={styles.segLabel}>{label}</span>
      <div style={styles.seg} role="tablist" aria-label={label}>
        {options.map(([k, text]) => (
          <button key={k} role="tab" aria-selected={value === k} style={{ ...styles.segBtn, ...(value === k ? styles.segBtnOn : {}) }} onClick={() => onChange(k)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

// Blend Bets: scope (all leagues / England) × odds band (standard / 10–50),
// each combination still its own view + URL.
const BLEND_ID = { "all|std": "blend-bets", "eng|std": "blend-england", "all|high": "blend-high", "eng|high": "blend-england-high" };
function BlendVariants({ view, onSwitch }) {
  const scope = view.includes("england") ? "eng" : "all";
  const band = view.includes("high") ? "high" : "std";
  return (
    <div style={styles.variants}>
      <Seg label="Leagues" value={scope} onChange={(k) => onSwitch(BLEND_ID[`${k}|${band}`])} options={[["all", "All"], ["eng", "England"]]} />
      <Seg label="Odds" value={band} onChange={(k) => onSwitch(BLEND_ID[`${scope}|${k}`])} options={[["std", "Standard"], ["high", "10–50"]]} />
    </div>
  );
}
function TwoPlusVariants({ view, onSwitch }) {
  return (
    <div style={styles.variants}>
      <Seg label="Show" value={view} onChange={onSwitch} options={[["team2plus-all", "All leagues"], ["team2plus-eng", "England"], ["team2plus-scan", "League scan"]]} />
    </div>
  );
}

function LeaguePill({ leagueId }) {
  const l = LEAGUE_NAMES[leagueId];
  if (!l) return null;
  return (
    <div style={styles.leaguePill}>
      <span style={{ fontSize: 16 }}>{l.flag}</span>
      <span style={styles.leaguePillName}>{l.name}</span>
    </div>
  );
}

function NoLeaguePrompt() {
  return (
    <div style={styles.noLeague}>
      <p style={styles.noLeagueText}>Select a league from the sidebar</p>
    </div>
  );
}

const styles = {
  app: { display: "flex", height: "100vh", overflow: "hidden" },
  main: { flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 },
  header: { display: "flex", alignItems: "center", gap: 12, padding: "14px 24px", borderBottom: "1px solid var(--border)", background: "var(--bg2)" },
  menuBtn: { fontSize: 18, color: "var(--text2)", display: "none", padding: "4px 8px" },
  backBtn: { fontSize: 24, lineHeight: 1, color: "var(--text2)", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 8, padding: "2px 12px", flexShrink: 0, cursor: "pointer" },
  leaguePill: { display: "flex", alignItems: "center", gap: 8 },
  leaguePillName: { fontFamily: "var(--font-display)", fontWeight: 600, fontSize: 16, color: "var(--text)" },
  variants: { display: "flex", flexWrap: "wrap", gap: "8px 18px", padding: "10px 24px", borderBottom: "1px solid var(--border)", background: "var(--bg2)", flexShrink: 0 },
  segRow: { display: "flex", alignItems: "center", gap: 8 },
  segLabel: { fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text3)" },
  seg: { display: "flex", background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 8, padding: 2 },
  segBtn: { fontSize: 12.5, fontWeight: 600, color: "var(--text2)", padding: "5px 11px", borderRadius: 6 },
  segBtnOn: { background: "var(--accent)", color: "#04121f" },
  noLeague: { flex: 1, display: "flex", alignItems: "center", justifyContent: "center" },
  noLeagueText: { color: "var(--text3)", fontSize: 15 },
};
