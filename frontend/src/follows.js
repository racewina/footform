// Followed teams and leagues, stored on this device only (no account needed).
// Shape in localStorage: { teams: { [id]: { id, name, logo } }, leagues: { [id]: { id, name, flag } } }
import { useSyncExternalStore } from "react";

const KEY = "ff_follows_v1";
const EVT = "ff-follows";
const EMPTY = { teams: {}, leagues: {} };

let cache = null;
function read() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "null");
    cache = { teams: raw?.teams || {}, leagues: raw?.leagues || {} };
  } catch {
    cache = EMPTY;
  }
  return cache;
}
function write(next) {
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
  window.dispatchEvent(new Event(EVT));
}

function subscribe(cb) {
  const onStorage = (e) => { if (e.key === KEY) { cache = null; cb(); } };
  window.addEventListener(EVT, cb);
  window.addEventListener("storage", onStorage); // other tabs
  return () => { window.removeEventListener(EVT, cb); window.removeEventListener("storage", onStorage); };
}

export function useFollows() {
  const state = useSyncExternalStore(subscribe, read, () => EMPTY);
  const isTeam = (id) => id != null && !!state.teams[String(id)];
  const isLeague = (id) => id != null && !!state.leagues[String(id)];
  const toggleTeam = (team) => {
    if (!team?.id) return;
    const teams = { ...read().teams };
    if (teams[String(team.id)]) delete teams[String(team.id)];
    else teams[String(team.id)] = { id: team.id, name: team.name || "", logo: team.logo || null };
    write({ ...read(), teams });
  };
  const toggleLeague = (league) => {
    if (!league?.id) return;
    const leagues = { ...read().leagues };
    if (leagues[String(league.id)]) delete leagues[String(league.id)];
    else leagues[String(league.id)] = { id: league.id, name: league.name || "", flag: league.flag || "" };
    write({ ...read(), leagues });
  };
  // A fixture is "mine" if either team or its competition is followed.
  const isMine = (fx, league) => isTeam(fx?.homeTeam?.id) || isTeam(fx?.awayTeam?.id) || isLeague(league?.id);
  const count = Object.keys(state.teams).length + Object.keys(state.leagues).length;
  return { ...state, isTeam, isLeague, toggleTeam, toggleLeague, isMine, count };
}
