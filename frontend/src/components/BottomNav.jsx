import { useState, useEffect } from "react";
import { NAV_SECTIONS, visibleItems, isItemActive, sectionOf } from "../nav";

// Phone-only tab bar. Matches and Live go straight to their views; Picks and
// Tools open a small sheet listing that section; More opens the full menu
// (leagues, insights, About/Terms).
const TABS = [
  { key: "matches", icon: "📅", label: "Matches", view: "today" },
  { key: "live", icon: "🔴", label: "Live", view: "live" },
  { key: "picks", icon: "💎", label: "Picks", sheet: "picks" },
  { key: "tools", icon: "🧰", label: "Tools", sheet: "tools" },
  { key: "more", icon: "☰", label: "More", more: true },
];

export default function BottomNav({ view, onSelect, onMore, liveCount = 0 }) {
  const [sheet, setSheet] = useState(null);
  useEffect(() => { setSheet(null); }, [view]);
  useEffect(() => {
    if (!sheet) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setSheet(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet]);

  const current = String(view) === "live" ? "live" : sectionOf(view);
  const active = (t) =>
    sheet ? sheet === t.sheet : t.key === current || (t.key === "more" && current === "insights");
  const section = sheet && NAV_SECTIONS.find((s) => s.key === sheet);

  return (
    <>
      {section && (
        <>
          <div style={styles.scrim} onClick={() => setSheet(null)} />
          <div className="ff-navsheet" style={styles.sheet} role="dialog" aria-label={section.label}>
            <div style={styles.sheetHandle} />
            <div style={styles.sheetTitle}>{section.label}</div>
            {visibleItems(section).map((item) => (
              <button
                key={item.id}
                style={{ ...styles.sheetItem, ...(isItemActive(item, view) ? styles.sheetItemActive : {}) }}
                onClick={() => { setSheet(null); onSelect(item.id); }}
              >
                <span style={{ fontSize: 18 }}>{item.icon}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </>
      )}
      <nav className="ff-bottomnav" aria-label="Main">
        {TABS.map((t) => (
          <button
            key={t.key}
            style={{ ...styles.tab, ...(active(t) ? styles.tabActive : {}) }}
            aria-current={active(t) ? "page" : undefined}
            onClick={() => {
              if (t.view) { setSheet(null); onSelect(t.view); }
              else if (t.sheet) setSheet((s) => (s === t.sheet ? null : t.sheet));
              else { setSheet(null); onMore(); }
            }}
          >
            <span style={styles.tabIcon}>
              {t.icon}
              {t.key === "live" && liveCount > 0 && <span style={styles.badge}>{liveCount}</span>}
            </span>
            <span style={styles.tabLabel}>{t.label}</span>
          </button>
        ))}
      </nav>
    </>
  );
}

const styles = {
  tab: { flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 2, height: 58, color: "var(--text3)", background: "transparent", border: "none" },
  tabActive: { color: "var(--accent)" },
  tabIcon: { position: "relative", fontSize: 19, lineHeight: 1 },
  tabLabel: { fontSize: 11, fontWeight: 600 },
  badge: { position: "absolute", top: -6, right: -14, fontSize: 9.5, fontWeight: 700, color: "#fff", background: "var(--loss)", borderRadius: 8, padding: "1px 5px", lineHeight: 1.3 },
  scrim: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 23 },
  sheet: { position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 24, background: "var(--bg2)", borderTop: "1px solid var(--border)", borderRadius: "16px 16px 0 0", padding: "8px 12px", display: "flex", flexDirection: "column", gap: 2 },
  sheetHandle: { width: 36, height: 4, borderRadius: 2, background: "var(--border)", margin: "2px auto 8px" },
  sheetTitle: { fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.8, color: "var(--text3)", padding: "0 8px 4px" },
  sheetItem: { display: "flex", alignItems: "center", gap: 12, padding: "12px 10px", borderRadius: 10, fontSize: 15, fontWeight: 600, color: "var(--text)", textAlign: "left", background: "transparent" },
  sheetItemActive: { background: "var(--bg3)", color: "var(--accent)" },
};
