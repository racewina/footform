import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

// Team fouls for one fixture (top-5 European leagues + UEFA competitions only):
// projected home / away / combined fouls with over/under chances, then each side's
// recent matches and the head-to-head with both teams' foul counts.
export const FOULS_LEAGUE_IDS = new Set(["39", "140", "135", "78", "61", "2", "3", "848"]);

async function fetchFouls(id) {
  const res = await fetch(`/api/match/${id}/fouls`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed (${res.status})`);
  }
  return res.json();
}

const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "2-digit" });

export default function FoulsCentre({ fixture }) {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["fouls", fixture.id],
    queryFn: () => fetchFouls(fixture.id),
    staleTime: 30 * 60 * 1000,
  });

  if (isLoading) return <div style={s.wrap}><div style={s.muted}>Loading fouls…</div></div>;
  if (isError) return <div style={s.wrap}><div style={s.err}>{error.message}</div></div>;
  if (!data?.available) return <div style={s.wrap}><div style={s.muted}>{data?.reason || "No foul data for this match."}</div></div>;

  return (
    <div style={s.wrap}>
      {data.prediction ? <Projection data={data} /> : <div style={s.muted}>Not enough recent matches with foul stats to project this one.</div>}
      <FoulsList data={data} />
    </div>
  );
}

function Projection({ data }) {
  const p = data.prediction;
  const [scope, setScope] = useState("total"); // total | home | away
  const lines = p[scope].lines;
  return (
    <div style={s.block}>
      <div style={s.blockTitle}>Projected fouls</div>
      <div style={s.tiles}>
        <Tile logo={data.home.logo} label={data.home.name} value={p.home.expected} />
        <Tile label="Combined" value={p.total.expected} strong />
        <Tile logo={data.away.logo} label={data.away.name} value={p.away.expected} />
      </div>

      <div style={{ ...s.seg, marginTop: 12 }}>
        {[["total", "Combined"], ["home", data.home.name], ["away", data.away.name]].map(([k, label]) => (
          <button key={k} style={{ ...s.segBtn, ...(scope === k ? s.segOn : {}) }} onClick={() => setScope(k)}>
            <span style={s.segName}>{label}</span>
          </button>
        ))}
      </div>
      <table style={s.table}>
        <thead>
          <tr>
            <th style={{ ...s.th, textAlign: "left" }}>Line</th>
            <th style={s.th}>Model: over</th>
            {scope === "total"
              ? (<><th style={s.th} title={`Matches over the line in ${data.home.name}'s last games`}>{short(data.home.name)} last {lines[0]?.homeOf}</th>
                  <th style={s.th} title={`Matches over the line in ${data.away.name}'s last games`}>{short(data.away.name)} last {lines[0]?.awayOf}</th></>)
              : <th style={s.th}>Over in last {lines[0]?.of}</th>}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.line}>
              <td style={{ ...s.td, textAlign: "left", color: "var(--text)" }}>Over {l.line}</td>
              <td style={{ ...s.td, fontWeight: 700, color: pctColor(l.over) }}>{l.over}%</td>
              {scope === "total"
                ? (<><td style={s.td}>{l.homeRecent}/{l.homeOf}</td><td style={s.td}>{l.awayRecent}/{l.awayOf}</td></>)
                : <td style={s.td}>{l.recent}/{l.of}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <div style={s.hint}>
        {data.home.name} commit {p.rates.home.committed.toFixed(1)} and draw {p.rates.home.drawn.toFixed(1)} fouls a game; {data.away.name} commit {p.rates.away.committed.toFixed(1)} and draw {p.rates.away.drawn.toFixed(1)} (last {p.rates.home.games} / {p.rates.away.games} with stats).
        Each side's projection sits halfway between what it usually commits and what its opponent usually draws. The referee isn't factored in yet.
      </div>
    </div>
  );
}

function Tile({ logo, label, value, strong }) {
  return (
    <div style={{ ...s.tile, ...(strong ? s.tileStrong : {}) }}>
      <div style={s.tileLabel}>
        {logo && <img src={logo} alt="" style={s.logo} />}
        <span style={s.segName}>{label}</span>
      </div>
      <div style={{ ...s.tileValue, ...(strong ? { color: "var(--accent)" } : {}) }}>{value.toFixed(1)}</div>
    </div>
  );
}

function FoulsList({ data }) {
  const [side, setSide] = useState("home"); // home | h2h | away
  const [atVenue, setAtVenue] = useState(false);
  const [thisComp, setThisComp] = useState(false);
  const focus = side === "away" ? data.away : data.home;

  let rows = data.matches[side] || [];
  if (atVenue) rows = side === "away" ? rows.filter((r) => r.away.id === data.away.id) : rows.filter((r) => r.home.id === data.home.id);
  if (thisComp && data.league?.id) rows = rows.filter((r) => r.leagueId === data.league.id);
  const avgTotal = rows.length ? rows.reduce((a, r) => a + r.home.fouls + r.away.fouls, 0) / rows.length : null;

  return (
    <div style={{ marginTop: 14 }}>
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
      {avgTotal != null && <div style={s.avgLine}>Average combined fouls: <b>{avgTotal.toFixed(1)}</b> over {rows.length} match{rows.length === 1 ? "" : "es"}</div>}
      {rows.length === 0 && <div style={s.muted}>No matches with foul stats{atVenue || thisComp ? " for these filters" : ""}.</div>}
      {rows.map((r) => (
        <div key={r.id} style={s.mRow}>
          <div style={s.mDate}>
            <div>{fmtDate(r.ts)}</div>
            <div style={s.mComp} title={r.leagueName}>{r.leagueName}</div>
          </div>
          <div style={s.mTeams}>
            {[[r.home, r.hs], [r.away, r.as]].map(([t, goals], i) => (
              <div key={i} style={s.mTeam}>
                <img src={t.logo} alt="" style={s.logo} loading="lazy" />
                <span style={{ ...s.teamName, fontWeight: side !== "h2h" && t.id === focus.id ? 700 : 400 }}>{t.name}</span>
                <span style={s.goals} title="Goals">{goals}</span>
                {t.yellow != null && <span style={s.card} title="Yellow cards">{t.yellow}</span>}
                <span style={s.fouls} title="Fouls committed">{t.fouls}</span>
              </div>
            ))}
          </div>
          <span style={s.total} title="Combined fouls">{r.home.fouls + r.away.fouls}</span>
        </div>
      ))}
      <div style={s.hint}>Bold number = fouls committed; yellow box = yellow cards; grey = goals. Right = combined fouls in the match.</div>
    </div>
  );
}

const short = (name) => (name.length > 10 ? `${name.slice(0, 9)}…` : name);
const pctColor = (p) => (p >= 70 ? "var(--win)" : p >= 55 ? "#9acd32" : p >= 45 ? "var(--draw)" : "var(--text2)");

const s = {
  wrap: { border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg2)", padding: 12, flexShrink: 0 },
  block: { display: "flex", flexDirection: "column" },
  blockTitle: { fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, color: "var(--text3)", marginBottom: 8 },
  tiles: { display: "flex", gap: 8 },
  tile: { flex: 1, minWidth: 0, background: "var(--bg3)", border: "1px solid var(--border)", borderRadius: 10, padding: "8px 10px", display: "flex", flexDirection: "column", alignItems: "center", gap: 4 },
  tileStrong: { border: "1px solid var(--accent)" },
  tileLabel: { display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--text2)", maxWidth: "100%" },
  tileValue: { fontFamily: "var(--font-display)", fontSize: 22, fontWeight: 800, color: "var(--text)", fontVariantNumeric: "tabular-nums" },
  muted: { fontSize: 12, color: "var(--text3)", padding: "8px 2px" },
  err: { fontSize: 12, color: "var(--loss)", padding: "8px 2px" },
  hint: { fontSize: 11, color: "var(--text3)", marginTop: 8, lineHeight: 1.45 },
  table: { width: "100%", borderCollapse: "collapse", fontSize: 12.5, fontVariantNumeric: "tabular-nums" },
  th: { fontSize: 11, fontWeight: 500, color: "var(--text3)", padding: "4px 3px 6px", textAlign: "center", whiteSpace: "nowrap" },
  td: { padding: "6px 3px", textAlign: "center", color: "var(--text2)", whiteSpace: "nowrap", borderTop: "1px solid var(--border)" },
  logo: { width: 16, height: 16, objectFit: "contain", flexShrink: 0 },
  teamName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", flex: 1, minWidth: 0 },
  seg: { display: "flex", gap: 4, background: "var(--bg3)", borderRadius: 999, padding: 3, marginBottom: 8 },
  segBtn: { flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, fontSize: 12, padding: "6px 6px", borderRadius: 999, border: "none", background: "none", color: "var(--text2)", cursor: "pointer" },
  segOn: { background: "var(--text)", color: "var(--bg)", fontWeight: 700 },
  segLogo: { width: 18, height: 18, objectFit: "contain", flexShrink: 0 },
  segName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  filters: { display: "flex", flexWrap: "wrap", gap: 14, marginBottom: 6 },
  check: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text2)", cursor: "pointer" },
  avgLine: { fontSize: 12, color: "var(--text2)", padding: "2px 2px 6px" },
  mRow: { display: "flex", alignItems: "center", gap: 10, padding: "8px 2px", borderTop: "1px solid var(--border)" },
  mDate: { width: 74, flexShrink: 0, fontSize: 11, color: "var(--text3)" },
  mComp: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 2 },
  mTeams: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 },
  mTeam: { display: "flex", alignItems: "center", gap: 6, fontSize: 13 },
  goals: { fontSize: 11.5, color: "var(--text3)", width: 14, textAlign: "right", fontVariantNumeric: "tabular-nums" },
  card: { fontSize: 10, fontWeight: 700, color: "#3a2a00", background: "#f1c40f", borderRadius: 3, padding: "0 4px", minWidth: 14, textAlign: "center" },
  fouls: { fontWeight: 700, color: "var(--text)", width: 20, textAlign: "right", fontVariantNumeric: "tabular-nums" },
  total: { minWidth: 30, height: 24, borderRadius: 6, background: "var(--bg3)", border: "1px solid var(--border)", color: "var(--text)", fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
};
