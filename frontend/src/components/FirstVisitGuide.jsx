import { useState, useEffect } from "react";

// Three cards on a first visit: how to read a prediction, what the confidence
// words mean, and how to make the app yours. Shown once per device.
const KEY = "ff_guide_v1";
const CARDS = [
  {
    icon: "🎯",
    title: "What a percentage means",
    body: "62% means our model expects that outcome about 62 times in 100 similar matches. It's a probability, not a promise — the other 38 happen too.",
  },
  {
    icon: "📶",
    title: "Strong, Lean, Coin flip",
    body: "Strong is 70% or more, Lean 55–69%, Coin flip 45–54%, and Less likely below that. On every card the green side of the bar is the model's favourite.",
  },
  {
    icon: "⭐",
    title: "Make it yours",
    body: "Tap any match for its Match Centre, players and corners. Follow teams and leagues to pin their matches to the top of Today.",
  },
];

export default function FirstVisitGuide() {
  const [open, setOpen] = useState(false);
  const [i, setI] = useState(0);
  useEffect(() => {
    try { if (!localStorage.getItem(KEY)) setOpen(true); } catch {}
  }, []);
  const close = () => {
    setOpen(false);
    try { localStorage.setItem(KEY, "1"); } catch {}
  };
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (!open) return null;
  const c = CARDS[i];
  const last = i === CARDS.length - 1;
  return (
    <div style={styles.scrim} onClick={close}>
      <div style={styles.card} role="dialog" aria-modal="true" aria-labelledby="ff-guide-title" onClick={(e) => e.stopPropagation()}>
        <div style={styles.icon} aria-hidden="true">{c.icon}</div>
        <h2 id="ff-guide-title" style={styles.title}>{c.title}</h2>
        <p style={styles.body}>{c.body}</p>
        <div style={styles.dots} aria-hidden="true">
          {CARDS.map((_, k) => <span key={k} style={{ ...styles.dot, ...(k === i ? styles.dotOn : {}) }} />)}
        </div>
        <div style={styles.row}>
          <button style={styles.skip} onClick={close}>{last ? "" : "Skip"}</button>
          <button style={styles.next} onClick={() => (last ? close() : setI(i + 1))} autoFocus>
            {last ? "Got it" : "Next"}
          </button>
        </div>
        <p style={styles.small}>Model estimates, not tips. 18+ or the legal age where you live.</p>
      </div>
    </div>
  );
}

const styles = {
  scrim: { position: "fixed", inset: 0, zIndex: 60, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 },
  card: { width: "100%", maxWidth: 380, background: "var(--bg2)", border: "1px solid var(--border)", borderRadius: 16, padding: "24px 22px 16px", textAlign: "center", boxShadow: "0 18px 48px rgba(0,0,0,0.5)" },
  icon: { fontSize: 34, marginBottom: 6 },
  title: { fontFamily: "var(--font-display)", fontSize: 19, fontWeight: 700, color: "var(--text)", margin: "0 0 8px" },
  body: { fontSize: 14.5, lineHeight: 1.5, color: "var(--text2)", margin: 0, minHeight: 88 },
  dots: { display: "flex", justifyContent: "center", gap: 6, margin: "16px 0 14px" },
  dot: { width: 7, height: 7, borderRadius: "50%", background: "var(--border)" },
  dotOn: { background: "var(--accent)" },
  row: { display: "flex", alignItems: "center", justifyContent: "space-between" },
  skip: { fontSize: 13.5, color: "var(--text3)", padding: "8px 6px", background: "none", border: "none", minWidth: 50, textAlign: "left" },
  next: { fontSize: 14, fontWeight: 700, color: "#04121f", background: "var(--accent)", border: "none", borderRadius: 10, padding: "10px 22px" },
  small: { fontSize: 11, color: "var(--text3)", margin: "12px 0 0" },
};
