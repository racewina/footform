import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

// Match Centre: the pre-match research routine in one panel — league tables
// (full / home / away / form), each side's recent matches + the head-to-head with
// our model's pre-match call graded, venue-split market numbers with plain-English
// check lines, and our probabilities set against the bookmakers'.

async function fetchCentre(id) {
  const res = await fetch(`/api/match/${id}/centre`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Failed (${res.status})`);
  return body;
}

const TABS = [
  { key: "table", label: "Table" },
  { key: "matches", label: "Matches" },
  { key: "markets", label: "Markets" },
];

export default function MatchCentre({ fixture, flush = false }) {
  const [tab, setTab] = useState("table");
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["centre", fixture.id],
    queryFn: () => fetchCentre(fixture.id),
    staleTime: 10 * 60 * 1000,
    // Our ✓/✗ on past matches can arrive a few seconds after the rest.
    refetchInterval: (q) => (q.state.data?.modelPending ? 5000 : false),
  });

  // Knockout ties (and anything else without a table) drop the Table tab and
  // open on Matches.
  const noTable = data && !(data.tables || []).length;
  const tabs = noTable ? TABS.filter((t) => t.key !== "table") : TABS;
  const cur = noTable && tab === "table" ? "matches" : tab;

  return (
    <div style={flush ? { ...s.wrap, margin: 0, background: "var(--bg2)", flexShrink: 0 } : s.wrap}>
      <div style={s.tabs} role="tablist">
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={cur === t.key}
            style={{ ...s.tab, ...(cur === t.key ? s.tabOn : {}) }} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>
      {isLoading && <div style={s.muted}>Loading match centre…</div>}
      {isError && <div style={s.err}>{error.message}</div>}
      {data?.knockout && data.league?.round && (
        <div style={s.roundNote}>{data.league.name} · {data.league.round} — knockout tie, no table</div>
      )}
      {data && cur === "table" && <TableTab data={data} />}
      {data && cur === "matches" && <MatchesTab data={data} />}
      {data && cur === "markets" && <MarketsTab data={data} prediction={fixture.prediction} />}
    </div>
  );
}

// ---- Table -------------------------------------------------------------------------

const VIEWS = [
  { key: "all", label: "All" },
  { key: "home", label: "Home" },
  { key: "away", label: "Away" },
  { key: "form", label: "Form" },
];

function zoneColor(zone) {
  if (!zone) return null;
  if (/relegation/i.test(zone)) return "var(--loss)";
  if (/round of 16|quarter-finals|semi-finals/i.test(zone)) return "var(--win)"; // cup: straight through
  if (/champions league|promotion/i.test(zone) && !/play-?off/i.test(zone)) return "var(--win)";
  if (/europa|conference|play-?off|qualif|libertadores|sudamericana/i.test(zone)) return "#3b82f6";
  return "var(--draw)";
}

function TableTab({ data }) {
  const [li, setLi] = useState(0);
  const [view, setView] = useState("all");
  const tables = data.tables || [];
  if (!tables.length) return <div style={s.muted}>No league table for this match.</div>;
  const t = tables[Math.min(li, tables.length - 1)];
  const focus = new Set([data.home.id, data.away.id]);

  const split = (r) => (view === "form" ? r.form6 : r[view]) || { P: 0, W: 0, D: 0, L: 0, GF: 0, GA: 0 };
  const pts = (x) => 3 * x.W + x.D;
  let rows = t.rows.map((r) => ({ ...r, x: split(r) }));
  if (view !== "all") {
    rows = rows
      .sort((a, b) => pts(b.x) - pts(a.x) || (b.x.GF - b.x.GA) - (a.x.GF - a.x.GA) || b.x.GF - a.x.GF)
      .map((r, i) => ({ ...r, pos: i + 1 }));
  }
  const zones = view === "all" ? [...new Map(t.rows.filter((r) => r.zone).map((r) => [r.zone, zoneColor(r.zone)])).entries()] : [];

  return (
    <div>
      {tables.length > 1 && (
        <div style={s.chips}>
          {tables.map((tb, i) => (
            <button key={tb.league.id} style={{ ...s.chip, ...(i === li ? s.chipOn : {}) }} onClick={() => setLi(i)}>
              {tb.league.flag} {tb.league.name}
            </button>
          ))}
        </div>
      )}
      <div style={s.chips}>
        {VIEWS.map((v) => (
          <button key={v.key} style={{ ...s.chip, ...(v.key === view ? s.chipOn : {}) }} onClick={() => setView(v.key)}>
            {v.label}
          </button>
        ))}
        {view === "form" && <span style={s.hint}>last 6 league games</span>}
      </div>
      <div style={s.tableScroll}>
        <table style={s.table}>
          <thead>
            <tr>
              <th style={{ ...s.th, textAlign: "left" }} colSpan={2}>{t.group || t.league.name}</th>
              <th style={s.th}>P</th><th style={s.th}>W</th><th style={s.th}>D</th><th style={s.th}>L</th>
              <th style={s.th}>GLS</th><th style={s.th}>PTS</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const on = focus.has(r.id);
              const zc = view === "all" ? zoneColor(r.zone) : null;
              return (
                <tr key={r.id} style={on ? s.trOn : undefined}>
                  <td style={{ ...s.tdPos, boxShadow: zc ? `inset 3px 0 0 ${zc}` : "none" }}>{r.pos}</td>
                  <td style={s.tdTeam}>
                    <div style={s.teamInner}>
                      {r.logo && <img src={r.logo} alt="" style={s.logo} loading="lazy" />}
                      <span style={{ ...s.teamName, fontWeight: on ? 700 : 400 }}>{r.name}</span>
                    </div>
                  </td>
                  <td style={s.td}>{r.x.P}</td><td style={s.td}>{r.x.W}</td><td style={s.td}>{r.x.D}</td><td style={s.td}>{r.x.L}</td>
                  <td style={s.td}>{r.x.GF}:{r.x.GA}</td>
                  <td style={{ ...s.td, fontWeight: 700 }}>{pts(r.x)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {zones.length > 0 && (
        <div style={s.legend}>
          {zones.map(([z, c]) => (
            <span key={z} style={s.legendItem}><span style={{ ...s.legendDot, background: c }} />{z}</span>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- Matches -----------------------------------------------------------------------

const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" });
const RESULT_COLOR = { W: "var(--win)", D: "var(--draw)", L: "var(--loss)" };

function MatchesTab({ data }) {
  const [side, setSide] = useState("home"); // home | h2h | away
  const [atVenue, setAtVenue] = useState(false);
  const [thisComp, setThisComp] = useState(false);
  const venueTeam = side === "away" ? data.away : data.home;

  let rows = data.matches[side] || [];
  if (atVenue) {
    rows = side === "away"
      ? rows.filter((r) => r.away.id === data.away.id)
      : rows.filter((r) => r.home.id === data.home.id);
  }
  if (thisComp && data.league?.id) rows = rows.filter((r) => r.leagueId === data.league.id);

  return (
    <div>
      <div style={s.seg}>
        <button style={{ ...s.segBtn, ...(side === "home" ? s.segOn : {}) }} onClick={() => setSide("home")} title={data.home.name}>
          <img src={data.home.logo} alt="" style={s.segLogo} /> <span style={s.segName}>{data.home.name}</span>
        </button>
        <button style={{ ...s.segBtn, ...(side === "h2h" ? s.segOn : {}) }} onClick={() => setSide("h2h")}>H2H</button>
        <button style={{ ...s.segBtn, ...(side === "away" ? s.segOn : {}) }} onClick={() => setSide("away")} title={data.away.name}>
          <img src={data.away.logo} alt="" style={s.segLogo} /> <span style={s.segName}>{data.away.name}</span>
        </button>
      </div>
      <div style={s.filters}>
        <label style={s.check}>
          <input type="checkbox" checked={atVenue} onChange={(e) => setAtVenue(e.target.checked)} />
          {side === "away" ? `${data.away.name} away` : side === "h2h" ? `At ${data.home.name}` : `${data.home.name} at home`}
        </label>
        {data.league?.id && (
          <label style={s.check}>
            <input type="checkbox" checked={thisComp} onChange={(e) => setThisComp(e.target.checked)} />
            This competition
          </label>
        )}
      </div>
      {rows.length === 0 && <div style={s.muted}>No matches{atVenue || thisComp ? " with these filters" : ""}.</div>}
      {rows.map((r) => <MatchRow key={r.id} r={r} focusId={venueTeam.id} showResult={side !== "h2h"} />)}
      {data.modelPending && <div style={s.hint}>Grading our past calls…</div>}
      <div style={s.hint}>“Model” = FootForm’s pre-match pick for the winner (current season, covered leagues), ✓ if it came in.</div>
    </div>
  );
}

function MatchRow({ r, focusId, showResult }) {
  const won = (sideId) => (r.hs == null ? false : sideId === r.home.id ? r.hs > r.as : r.as > r.hs);
  const pickName = r.model ? (r.model.pick === "home" ? r.home.name : r.away.name) : null;
  return (
    <div style={s.mRow}>
      <div style={s.mDate}>
        <div>{fmtDate(r.ts)}</div>
        <div style={s.mComp} title={r.leagueName}>{r.leagueName}</div>
      </div>
      <div style={s.mTeams}>
        {[r.home, r.away].map((t, i) => (
          <div key={i} style={s.mTeam}>
            <img src={t.logo} alt="" style={s.logo} loading="lazy" />
            <span style={{ ...s.teamName, fontWeight: t.id === focusId ? 700 : 400, color: won(t.id) ? "var(--text)" : "var(--text2)" }}>{t.name}</span>
            <span style={s.mScore}>{i === 0 ? r.hs : r.as}</span>
          </div>
        ))}
        {r.model && (
          <div style={s.mModel}>
            Model: {pickName} {r.model.pct}% <span style={{ color: r.model.hit ? "var(--win)" : "var(--loss)" }}>{r.model.hit ? "✓" : "✗"}</span>
          </div>
        )}
      </div>
      {showResult && r.result && <span style={{ ...s.res, background: RESULT_COLOR[r.result] }}>{r.result}</span>}
    </div>
  );
}

// ---- Markets -----------------------------------------------------------------------

const STAT_ROWS = [
  ["Games", (x) => x.n],
  ["Record", (x) => `${x.W}-${x.D}-${x.L}`],
  ["Points per game", (x) => x.ppg.toFixed(2)],
  ["Goals for / game", (x) => x.gf.toFixed(2)],
  ["Goals against / game", (x) => x.ga.toFixed(2)],
  ["Over 1.5", (x) => `${x.over15}%`, "over15"],
  ["Over 2.5", (x) => `${x.over25}%`, "over25"],
  ["Both teams score", (x) => `${x.btts}%`, "btts"],
  ["Scored 1+", (x) => `${x.scored1}%`, "scored1"],
  ["Scored 2+", (x) => `${x.scored2}%`, "scored2"],
  ["Clean sheet", (x) => `${x.cleanSheet}%`, "cleanSheet"],
  ["Failed to score", (x) => `${x.failedToScore}%`, "failedToScore"],
];

function MarketsTab({ data, prediction }) {
  const [scope, setScope] = useState("venue"); // venue | overall
  const st = data.markets[scope];
  const book = data.markets.book;
  const m = prediction?.markets;
  const bookRows = book && m ? [
    ["Home win", m.homeWin, book.homeWin],
    ["Draw", prediction.probs?.draw ?? (m.homeWin != null && m.awayWin != null ? 100 - m.homeWin - m.awayWin : null), book.draw],
    ["Away win", m.awayWin, book.awayWin],
    ["Over 1.5", m.over15, book.over15],
    ["Over 2.5", m.over25, book.over25],
    ["Over 3.5", m.over35, book.over35],
    ["Both teams score", m.btts, book.btts],
    [`${data.home.name} 2+`, m.home2Plus, book.home2Plus],
    [`${data.away.name} 2+`, m.away2Plus, book.away2Plus],
  ].filter(([, ours, b]) => ours != null && b) : [];

  return (
    <div>
      <div style={s.chips}>
        <button style={{ ...s.chip, ...(scope === "venue" ? s.chipOn : {}) }} onClick={() => setScope("venue")}>Home / away games</button>
        <button style={{ ...s.chip, ...(scope === "overall" ? s.chipOn : {}) }} onClick={() => setScope("overall")}>All games</button>
      </div>
      <table style={s.table}>
        <thead>
          <tr>
            <th style={{ ...s.th, ...s.cmpHead, textAlign: "left" }}>{data.home.name}{scope === "venue" ? " (home)" : ""}</th>
            <th style={s.th}></th>
            <th style={{ ...s.th, ...s.cmpHead, textAlign: "right" }}>{data.away.name}{scope === "venue" ? " (away)" : ""}</th>
          </tr>
        </thead>
        <tbody>
          {STAT_ROWS.map(([label, fmt, key]) => {
            const h = st.home, a = st.away;
            const hv = key && h ? h[key] : null, av = key && a ? a[key] : null;
            return (
              <tr key={label}>
                <td style={{ ...s.cmpVal, textAlign: "left", fontWeight: hv != null && av != null && hv > av ? 700 : 400 }}>{h ? fmt(h) : "–"}</td>
                <td style={s.cmpLabel}>{label}</td>
                <td style={{ ...s.cmpVal, textAlign: "right", fontWeight: hv != null && av != null && av > hv ? 700 : 400 }}>{a ? fmt(a) : "–"}</td>
              </tr>
            );
          })}
          <tr>
            <td style={{ ...s.cmpVal, textAlign: "left" }}>{data.home.restDays ?? "–"}{data.home.restDays != null ? "d" : ""}</td>
            <td style={s.cmpLabel}>Rest since last game</td>
            <td style={{ ...s.cmpVal, textAlign: "right" }}>{data.away.restDays ?? "–"}{data.away.restDays != null ? "d" : ""}</td>
          </tr>
        </tbody>
      </table>
      <div style={s.hint}>Up to the last 10 {scope === "venue" ? `home games for ${data.home.name} and away games for ${data.away.name}` : "games each"}, all competitions.</div>

      {data.markets.lines.length > 0 && (
        <div style={s.section}>
          <div style={s.sectionTitle}>Trends</div>
          {data.markets.lines.map((l, i) => (
            <div key={i} style={s.line}>
              <span style={{ ...s.lineDot, background: l.high ? "var(--win)" : "var(--loss)" }} />{l.text}
            </div>
          ))}
        </div>
      )}

      <div style={s.section}>
        <div style={s.sectionTitle}>FootForm vs bookmakers</div>
        {bookRows.length ? (
          <>
            <table style={s.table}>
              <thead>
                <tr>
                  <th style={{ ...s.th, textAlign: "left" }}>Market</th>
                  <th style={s.th}>FootForm</th>
                  <th style={s.th}>Bookies</th>
                  <th style={s.th}>Gap</th>
                </tr>
              </thead>
              <tbody>
                {bookRows.map(([label, ours, b]) => {
                  const gap = ours - b.implied;
                  return (
                    <tr key={label}>
                      <td style={{ ...s.td, textAlign: "left" }}>{label}</td>
                      <td style={s.td}>{ours}%</td>
                      <td style={s.td}>{b.implied}% <span style={s.odd}>@{b.odd.toFixed(2)}</span></td>
                      <td style={{ ...s.td, fontWeight: 700, color: Math.abs(gap) >= 5 ? (gap > 0 ? "var(--win)" : "var(--loss)") : "var(--text3)" }}>
                        {gap > 0 ? "+" : ""}{gap}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div style={s.hint}>
              Bookies = best price across {book.bookmakers || "the"} bookmakers, margin removed. Our numbers already lean
              partly on the market, so a gap of 5+ points is where we really disagree.
            </div>
          </>
        ) : (
          <div style={s.muted}>{data.status === "finished" ? "Match finished — no live prices." : "No bookmaker prices for this match yet."}</div>
        )}
      </div>
    </div>
  );
}

// ---- styles --------------------------------------------------------------------------

const s = {
  wrap: { margin: "0 16px 12px", border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg3)", padding: 10 },
  tabs: { display: "flex", gap: 4, background: "var(--bg2)", borderRadius: 8, padding: 3, marginBottom: 10 },
  tab: { flex: 1, fontSize: 13, padding: "7px 4px", borderRadius: 6, border: "none", background: "none", color: "var(--text2)", cursor: "pointer" },
  tabOn: { background: "var(--bg3)", color: "var(--text)", fontWeight: 600, boxShadow: "0 0 0 1px var(--border)" },
  roundNote: { fontSize: 11, color: "var(--text3)", padding: "0 2px 8px" },
  muted: { fontSize: 12, color: "var(--text3)", padding: "8px 2px" },
  err: { fontSize: 12, color: "var(--loss)", padding: "8px 2px" },
  hint: { fontSize: 11, color: "var(--text3)", marginTop: 6, lineHeight: 1.4 },
  chips: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginBottom: 8 },
  chip: { fontSize: 12, padding: "4px 10px", borderRadius: 999, border: "1px solid var(--border)", background: "var(--bg2)", color: "var(--text2)", cursor: "pointer" },
  chipOn: { borderColor: "var(--accent)", color: "var(--accent)" },
  tableScroll: { overflowX: "auto" },
  table: { width: "100%", borderCollapse: "collapse", fontSize: 12, fontVariantNumeric: "tabular-nums" },
  th: { fontSize: 11, fontWeight: 500, color: "var(--text3)", padding: "4px 3px 6px", textAlign: "center", whiteSpace: "nowrap" },
  td: { padding: "5px 3px", textAlign: "center", color: "var(--text2)", whiteSpace: "nowrap", borderTop: "1px solid var(--border)" },
  tdPos: { padding: "5px 4px", textAlign: "center", color: "var(--text3)", width: 22, borderTop: "1px solid var(--border)" },
  // width 100% + maxWidth 0: the team column takes whatever the number columns
  // leave and truncates, so PTS never falls off a narrow screen.
  tdTeam: { padding: "5px 3px", width: "100%", maxWidth: 0, borderTop: "1px solid var(--border)" },
  teamInner: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
  trOn: { background: "color-mix(in srgb, var(--accent) 14%, transparent)" },
  logo: { width: 16, height: 16, objectFit: "contain", flexShrink: 0 },
  teamName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)" },
  legend: { display: "flex", flexDirection: "column", gap: 3, marginTop: 8 },
  legendItem: { display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--text3)" },
  legendDot: { width: 8, height: 8, borderRadius: 2, flexShrink: 0 },
  seg: { display: "flex", gap: 4, background: "var(--bg2)", borderRadius: 999, padding: 3, marginBottom: 8 },
  segBtn: { flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, fontSize: 12, padding: "6px 6px", borderRadius: 999, border: "none", background: "none", color: "var(--text2)", cursor: "pointer" },
  segOn: { background: "var(--text)", color: "var(--bg)", fontWeight: 700 },
  segLogo: { width: 18, height: 18, objectFit: "contain", flexShrink: 0 },
  segName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  filters: { display: "flex", flexWrap: "wrap", gap: 14, marginBottom: 6 },
  check: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text2)", cursor: "pointer" },
  mRow: { display: "flex", alignItems: "center", gap: 10, padding: "8px 2px", borderTop: "1px solid var(--border)" },
  mDate: { width: 74, flexShrink: 0, fontSize: 11, color: "var(--text3)" },
  mComp: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 2 },
  mTeams: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 },
  mTeam: { display: "flex", alignItems: "center", gap: 6, fontSize: 13 },
  mScore: { marginLeft: "auto", fontWeight: 700, color: "var(--text)", fontVariantNumeric: "tabular-nums" },
  mModel: { fontSize: 11, color: "var(--text3)" },
  res: { width: 22, height: 22, borderRadius: 6, color: "#fff", fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  cmpVal: { padding: "5px 4px", color: "var(--text)", whiteSpace: "nowrap", borderTop: "1px solid var(--border)", width: "28%" },
  // Team-name headers wrap instead of widening their columns (which squeezed the
  // stat labels to one word per line on phones).
  cmpHead: { whiteSpace: "normal", width: "30%", lineHeight: 1.3, verticalAlign: "bottom" },
  cmpLabel: { padding: "5px 4px", textAlign: "center", color: "var(--text3)", fontSize: 11, borderTop: "1px solid var(--border)" },
  section: { marginTop: 14 },
  sectionTitle: { fontSize: 12, fontWeight: 700, color: "var(--text)", marginBottom: 6 },
  line: { display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12, color: "var(--text2)", padding: "3px 0", lineHeight: 1.4 },
  lineDot: { width: 6, height: 6, borderRadius: 3, marginTop: 6, flexShrink: 0 },
  odd: { color: "var(--text3)", fontSize: 11 },
};
