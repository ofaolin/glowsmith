// The listen page (listen.html): visitors hear the show's song on their phones,
// in step with the lights. It uses only /api/listen (what's playing, where)
// and /api/listen/audio/<show> (the song that's playing), so a reverse proxy
// can open just this page to the street (see README "Shows").
import { SongFollower } from "./show-sync.js";

const $ = s => document.querySelector(s);
const DELAY_KEY = "glowsmith:listenDelay";
let st = null, wanted = false;
// the show's clock here: position = now + clockOff. Each poll's answer is late by a varying network delay
// (a phone on Wi-Fi: tens to hundreds of ms), so it's smoothed, trusting quick answers most; a jump
// (another show, or it started over) is taken at once
let clockOff = null;
const delay = () => { try { return +localStorage.getItem(DELAY_KEY) || 0; } catch { return 0; } };

const position = () => st?.state === "playing" && clockOff !== null ? Math.min(st.durationMs, performance.now() + clockOff) : null;
const song = new SongFollower({
  position: () => wanted && st?.song ? position() : null,
  url: () => st?.showId && st.song ? `api/listen/audio/${encodeURIComponent(st.showId)}?v=${encodeURIComponent(st.songVersion || "")}` : null,
  delayMs: delay,
  durationMs: () => st?.durationMs || null,   // the show's length: a long one is streamed, not decoded whole
  onBlocked: () => render(),
  onFailed: () => render(),
});

// How often to ask: every second while the clock estimate settles (a show starting, another song, a jump),
// near a show's start or a song's end; then every few seconds (hundreds of phones ask the same server that
// sends the lights their frames). Not while the page is hidden, unless its song is playing (to stop with the show).
let settled = 0, pollTimer = 0, polling = false;
// a request that hangs (a stalled connection, a captive portal, the server restarting) is given up after 5 s
const timeoutSignal = ms => { if (AbortSignal.timeout) return AbortSignal.timeout(ms); const ac = new AbortController(); setTimeout(() => ac.abort(), ms); return ac.signal; };
function nextPoll() {
  if (document.hidden) return wanted && st?.state === "playing" ? 10000 : null;
  if (!st || st.state === "offline" || st.state === "starting" || settled < 6) return 1000;
  if (st.state === "playing" && st.durationMs - (position() ?? 0) < 15000) return 1000;   // the list's next show may follow
  if (st.state !== "playing" && st.upcoming && Date.parse(st.upcoming.at) - Date.now() < 90000) return 1000;
  return st.state === "playing" ? 3000 : 5000;
}
function schedulePoll() {
  clearTimeout(pollTimer);
  const ms = nextPoll();
  if (ms !== null) pollTimer = setTimeout(poll, ms);
}
async function poll() {
  if (polling) return;
  polling = true;
  clearTimeout(pollTimer);
  const t0 = performance.now();
  try {
    const r = await fetch("api/listen", { cache: "no-store", signal: timeoutSignal(5000) });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    const t1 = performance.now(), rtt = t1 - t0;
    const off = j.positionMs + rtt / 2 - t1;
    if (j.state !== st?.state || j.showId !== st?.showId) settled = 0;   // only a change starts the quick polls over
    if (j.state !== "playing") { clockOff = null; settled++; }
    else if (clockOff === null || Math.abs(off - clockOff) > 400) { clockOff = off; settled = 0; }
    else { clockOff += (off - clockOff) * (rtt < 80 ? 0.3 : rtt < 250 ? 0.1 : 0.03); settled++; }
    st = j;
  } catch { st = { state: "offline" }; settled = 0; }
  finally { polling = false; }
  render();
  schedulePoll();
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); else schedulePoll(); });

// when a show starts, in the visitor's own words: "in 12 minutes", "tonight at 6:00 PM", "tomorrow at 5:30 PM", "Friday at 6:00 PM"
function whenText(iso) {
  const t = new Date(iso), now = new Date(), mins = Math.round((t - now) / 60000);
  if (mins < 1) return "any moment now";
  if (mins < 60) return `in ${mins} minute${mins === 1 ? "" : "s"}`;
  const time = t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(t) - day(now)) / 86400000);
  if (days === 0) return `${t.getHours() >= 17 ? "tonight" : "today"} at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days < 7) return `${t.toLocaleDateString([], { weekday: "long" })} at ${time}`;
  return `${t.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })} at ${time}`;
}
const untilText = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function render() {
  const playing = st?.state === "playing", starting = st?.state === "starting";
  $("[data-station]").hidden = !st?.station;
  $("[data-station]").textContent = st?.station ? `Tune your radio to ${st.station}, or listen here.` : "";
  $(".show-eq").classList.toggle("is-on", playing && wanted && !song.failed);
  const up = st?.upcoming;
  $("[data-name]").textContent = st?.state === "offline" ? "Can't reach the show right now" : playing || starting ? st.name
    : st?.next ? `Next: ${st.next}` : up ? `The next show starts ${whenText(up.at)}` : "No show is scheduled right now";
  const extra = [st?.next ? `next: ${st.next}` : "", st?.until ? `shows until ${untilText(st.until)}` : ""].filter(Boolean).join(" · ");
  $("[data-sub]").textContent = st?.state === "offline" ? "Trying again…" : starting ? "Starting…"
    : playing ? `${st.song ? (wanted ? (song.failed ? "Couldn't load the song" : song.blocked ? "Tap Listen to start the sound" : "Playing with the lights") : "Tap Listen to hear the music") : "This show has no music"}${extra ? ` · ${extra}` : ""}`
    : st?.next ? "The music starts with it. Leave this page open."
    : up ? `${up.count > 1 ? `${up.count} shows, starting with “${up.name}”` : `“${up.name}”`}. Leave this page open: the music starts with it.`
    : "Check back later: the music plays here when a show is on.";
  const p = $(".listen-progress");
  p.hidden = !playing;
  if (playing) p.style.setProperty("--p", `${(position() / st.durationMs) * 100}%`);
  const b = $("[data-listen]");
  b.disabled = !st || st.state === "offline";
  b.textContent = wanted ? (song.failed ? "Try again" : song.blocked ? "Start the sound" : "Stop listening") : "Listen here";
  b.setAttribute("aria-pressed", String(wanted && !song.blocked && !song.failed));
  $("[data-delay]").textContent = `${delay() > 0 ? "+" : ""}${delay()} ms`;
  renderCredit();
}

// the song's credit (songs from the music catalog: their license asks for it)
let creditKey = null;
function renderCredit() {
  const cr = st?.state === "playing" || st?.state === "starting" ? st.credit : null;
  const key = cr ? JSON.stringify(cr) : null;
  if (key === creditKey) return;
  creditKey = key;
  const el = $("[data-credit]");
  el.hidden = !cr;
  el.replaceChildren();
  if (!cr) return;
  const safe = u => { try { return new URL(u).protocol === "https:" ? u : null; } catch { return null; } };
  const link = (text, href) => { const a = document.createElement("a"); a.textContent = text; a.href = href; a.target = "_blank"; a.rel = "noopener"; return a; };
  el.append("♪ ");
  el.append(safe(cr.landing) ? link(`“${cr.title}”`, cr.landing) : `“${cr.title}”`);
  if (cr.creator) el.append(` by ${cr.creator}`);
  if (cr.license !== "own" && cr.licenseName) {   // a free song's license (not for your own music)
    el.append(" · ");
    el.append(safe(cr.licenseUrl) ? link(cr.licenseName, cr.licenseUrl) : cr.licenseName);
  }
}

$("[data-listen]").onclick = () => {
  if (wanted && !song.blocked && !song.failed) { wanted = false; song.stop(); }
  else { wanted = true; song.unlock(); song.sync(true); }
  render();
};
document.querySelectorAll("[data-nudge]").forEach(b => b.onclick = () => {
  try { localStorage.setItem(DELAY_KEY, String(delay() + +b.dataset.nudge)); } catch {}
  song.sync(true); render();
});
setInterval(() => { song.sync(); if (st?.state === "playing") render(); }, 250);
setInterval(() => { if (st?.upcoming && st.state === "idle") render(); }, 20000);   // "in 12 minutes" counts down
poll();

// for e2e tests
window.__listen = { song, get st() { return st; }, position, nextPoll, get wanted() { return wanted; } };
