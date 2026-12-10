// One menu definition shared by the sidebar (laptop + phone drawer) and the
// phone bottom tab bar, so the two can never drift apart.
//
// Some views are merged into a single menu entry with in-page variant tabs
// (Blend Bets: scope × odds band; Team 2+ Goals: all / England / scan). Each
// variant keeps its own view id and URL, so old links and bookmarks still work.

export const localOnly = typeof window !== "undefined" && /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);

export const BLEND_VIEWS = ["blend-bets", "blend-england", "blend-high", "blend-england-high"];
export const TWOPLUS_VIEWS = ["team2plus-all", "team2plus-eng", "team2plus-scan"];

// Sections in menu order. `group` lists every view id the entry stands for (it
// shows as active on any of them). `local` entries only appear on localhost.
export const NAV_SECTIONS = [
  {
    key: "matches",
    label: "Matches",
    items: [
      { id: "today", icon: "📅", label: "Today's Matches" },
      { id: "live", icon: "🔴", label: "Live now" },
      // "Leagues" (the collapsible country list) is rendered by the sidebar here.
    ],
  },
  {
    key: "picks",
    label: "Picks",
    items: [
      { id: "vip", icon: "💎", label: "VIP Bet" },
      { id: "safebets", icon: "🎯", label: "Safe Bets" },
      { id: "europe-strongest", icon: "🌍", label: "Europe Strongest" },
      { id: "blend-bets", icon: "🔀", label: "Blend Bets", group: BLEND_VIEWS },
      { id: "team2plus-all", icon: "⚽", label: "Team 2+ Goals", group: TWOPLUS_VIEWS },
    ],
  },
  {
    key: "tools",
    label: "Tools",
    items: [
      { id: "odds-gen", icon: "🎰", label: "Odds Generator" },
      { id: "event-gen", icon: "⚡", label: "Event Generator" },
      { id: "corner-gen", icon: "⛳", label: "Corner Generator", local: true },
      { id: "props-finder", icon: "🔎", label: "Props Finder" },
      { id: "ask", icon: "💬", label: "Ask FootForm" },
    ],
  },
  {
    key: "insights",
    label: "Insights",
    items: [
      { id: "standouts", icon: "⭐", label: "Standout Teams" },
      { id: "euro-domestic", icon: "🇪🇺", label: "Europe → Domestic" },
      { id: "results", icon: "📊", label: "Track Record", local: true },
      { id: "roi", icon: "💹", label: "ROI Tracker", local: true },
    ],
  },
];

export const visibleItems = (section) => section.items.filter((i) => !i.local || localOnly);

export const isItemActive = (item, view) =>
  String(view) === item.id || (item.group || []).includes(String(view));

// Which section a view belongs to (leagues and match pages count as Matches).
export function sectionOf(view) {
  const v = String(view);
  for (const s of NAV_SECTIONS) if (s.items.some((i) => isItemActive(i, v))) return s.key;
  return "matches";
}
