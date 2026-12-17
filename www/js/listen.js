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
  onBlocked: () => render(),
});

async function poll() {
  const t0 = performance.now();
  try {
    const r = await fetch("api/listen", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    const t1 = performance.now(), rtt = t1 - t0;
    const off = j.positionMs + rtt / 2 - t1;
    if (j.state !== "playing" || clockOff === null || j.showId !== st?.showId || Math.abs(off - clockOff) > 400) clockOff = j.state === "playing" ? off : null;
    else clockOff += (off - clockOff) * (rtt < 80 ? 0.3 : rtt < 250 ? 0.1 : 0.03);
    st = j;
  } catch { st = { state: "offline" }; }
  render();
}

function render() {
  const playing = st?.state === "playing", starting = st?.state === "starting";
  $("[data-station]").hidden = !st?.station;
  $("[data-station]").textContent = st?.station ? `Tune your radio to ${st.station}, or listen here.` : "";
  $(".show-eq").classList.toggle("is-on", playing && wanted);
  $("[data-name]").textContent = st?.state === "offline" ? "Can't reach the show right now" : playing || starting ? st.name : "Nothing playing right now";
  $("[data-sub]").textContent = st?.state === "offline" ? "Trying again…" : starting ? "Starting…" : playing ? (st.song ? (wanted ? (song.blocked ? "Tap Listen to start the sound" : "Playing with the lights") : "Tap Listen to hear the music") : "This show has no music")
    : st?.next ? `Next: ${st.next}` : "The music starts with the next show. Leave this page open.";
  const p = $(".listen-progress");
  p.hidden = !playing;
  if (playing) p.style.setProperty("--p", `${(position() / st.durationMs) * 100}%`);
  const b = $("[data-listen]");
  b.disabled = !st || st.state === "offline";
  b.textContent = wanted ? (song.blocked ? "Start the sound" : "Stop listening") : "Listen here";
  b.setAttribute("aria-pressed", String(wanted && !song.blocked));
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
  if (wanted && !song.blocked) { wanted = false; song.stop(); }
  else { wanted = true; song.unlock(); song.sync(true); }
  render();
};
document.querySelectorAll("[data-nudge]").forEach(b => b.onclick = () => {
  try { localStorage.setItem(DELAY_KEY, String(delay() + +b.dataset.nudge)); } catch {}
  song.sync(true); render();
});
setInterval(poll, 1000);
setInterval(() => { song.sync(); if (st?.state === "playing") render(); }, 250);
poll();

// for e2e tests
window.__listen = { song, get st() { return st; }, position, get wanted() { return wanted; } };
