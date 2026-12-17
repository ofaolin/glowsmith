// Glowsmith — color-set catalog helpers. Load after holidays.js and teams.js.
//
// Like the data files this is a plain script that also works as a side-effect ES
// import; it adds functions to globalThis.WLED_COLORSETS. ES modules should use
// ./index.js, which loads all three and re-exports everything by name.
//
//   ledColor(hex)            print color → LED color (null for black: it can't light)
//   ledColors(team)          a team's colors for LEDs (deduped, black dropped)
//   teamSets(team)           { setName: [hex...] } for the studio (hand-tuned `sets` or the derived one)
//   usDefaultHolidays()      ids preselected on a new install
//   resolve(colorSets)       settings.colorSets (or null = fresh install / direct mode) → { holidays, teams }
//   holidaysInOrder(ids, today?)   catalog entries, upcoming first (see below)
//   studioGroups(colorSets, today?) → [[groupName, { setName: colors }], ...] for the studio's set picker
//   everyday                 { setName: colors }: the sets not tied to a holiday or team
//   matchTeam(team, query)   search by team, city, school, league or conference
//   monthOf(holiday)         0-11, or -1 for year-round entries
(function (g) {
  "use strict";
  const C = g.WLED_COLORSETS || (g.WLED_COLORSETS = {});
  // Everyday sets: not tied to a holiday or a team (the Forge's and the timeline's first group)
  C.everyday = {
    "Rainbow": ["#ff0000", "#ff8000", "#ffff00", "#00ff00", "#0060ff", "#8000ff"],
    "Warm white": ["#ffb060", "#ff9a40"],
    "Cool white": ["#ffffff", "#c8dcff"],
    "Pastel": ["#ff9ad5", "#9ad0ff", "#b8ffb0", "#fff3a0"],
    "Sunset": ["#ff2a00", "#ff6a00", "#ff0060", "#a000ff"],
    "Ocean": ["#0030ff", "#00a0ff", "#00ffd0", "#0000a0"],
    "Forest": ["#00a000", "#40ff20", "#806000"],
    "Fire": ["#ff2000", "#ff6000", "#ffa000", "#ff0000"],
    "Ice": ["#ffffff", "#80d0ff", "#0060ff"],
    "Neon": ["#ff00a0", "#00ffff", "#a0ff00", "#ff6000"],
    "Northern lights": ["#00ff60", "#00c0a0", "#6000ff", "#a000ff"],
  };
  const holidays = () => C.holidays || [];
  const teams = () => C.teams || [];
  const byId = (list, id) => list.find(x => x.id === id);

  const hex2 = n => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
  function hsvToHex(h, s, v) {
    const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return "#" + hex2(f(5) * 255) + hex2(f(3) * 255) + hex2(f(1) * 255);
  }
  // A print color as an LED color. LEDs can't show dark colors (they're just dim) or
  // black (off), so: near-black → null (a gap), grays → a dimmer white, everything
  // else keeps its hue but is pushed close to full brightness and a little more
  // saturated (pastels wash out to white on LEDs). Navy becomes a strong blue,
  // maroon a deep red, forest green a real green — the way the studio's
  // hand-tuned team sets already did it.
  function ledColor(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16), r = n >> 16 & 255, gg = n >> 8 & 255, b = n & 255;
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), chroma = mx - mn, v = mx / 255, s = mx ? chroma / mx : 0;
    if (v < 0.13 || (chroma < 20 && v < 0.3)) return null;           // black, charcoal, near-black brown
    if (s < 0.18) {                                                 // white, cream, silver, gray
      if (v > 0.9) return "#ffffff";
      const l = 110 + v * 100; return "#" + hex2(l) + hex2(l) + hex2(l);
    }
    let h = 0;
    if (chroma) {
      if (mx === r) h = 60 * (((gg - b) / chroma) % 6);
      else if (mx === gg) h = 60 * ((b - r) / chroma + 2);
      else h = 60 * ((r - gg) / chroma + 4);
      if (h < 0) h += 360;
    }
    // a dark color looks deeper than its numbers: brightened as-is maroon would turn pink
    // and forest green mint, so dark ones get more saturation and their hue nudged
    // toward a real red / green
    const dark = v < 0.55;
    if (dark && (h >= 300 || h < 15)) h = h < 15 ? h * 0.5 : h + (360 - h) * 0.6;
    else if (dark && h >= 80 && h <= 180) h = h + (135 - h) * 0.5;
    else if (dark && h >= 240 && h < 300) h = h + (275 - h) * 0.5;      // deep purple, not blue
    const s2 = Math.min(1, s + (1 - s) * (dark ? 0.7 : 0.25)), v2 = 0.85 + 0.15 * v;
    return hsvToHex(h, s2, v2);
  }
  const dist = (a, b) => {
    const p = x => [1, 3, 5].map(i => parseInt(x.slice(i, i + 2), 16));
    const [x, y] = [p(a), p(b)];
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  function ledColors(team) {
    const out = [];
    for (const c of team?.colors || []) {
      const l = ledColor(c);
      if (l && !out.some(o => dist(o, l) < 48)) out.push(l);
    }
    return out.length ? out : ["#ffffff"];
  }
  function teamSets(team) {
    if (!team) return {};
    if (team.sets) return { ...team.sets };
    const cs = ledColors(team);
    const sets = { "Team colors": cs };
    if (cs.length > 1 && !cs.includes("#ffffff")) sets["With white"] = [...cs, "#ffffff"];
    return sets;
  }

  const usDefaultHolidays = () => holidays().filter(h => h.usDefault).map(h => h.id);
  function resolve(colorSets) {
    const cs = colorSets && typeof colorSets === "object" ? colorSets : null;
    return {
      holidays: cs && Array.isArray(cs.holidays) ? cs.holidays.slice() : usDefaultHolidays(),
      teams: cs && Array.isArray(cs.teams) ? cs.teams.slice() : [],
    };
  }

  const dayOfYear = mmdd => { const [m, d] = mmdd.split("-").map(Number); return (m - 1) * 31 + d; };
  const monthOf = h => h?.date ? +h.date.slice(0, 2) - 1 : -1;
  // Upcoming first: holidays from a few days ago (one that just started stays on top)
  // through the end of the year, then the ones from January on. Year-round entries
  // (the church year) come first. Without `today` it's plain calendar order.
  function holidaysInOrder(ids, today) {
    const want = new Set(ids || []);
    const list = holidays().filter(h => want.has(h.id));
    let start = 0;
    if (today) {
      const d = new Date(today.getTime() - 3 * 864e5);
      start = d.getMonth() * 31 + d.getDate();
    }
    const key = h => {
      if (!h.date) return -1;
      const k = dayOfYear(h.date);
      return k >= start ? k - start : k - start + 400;
    };
    return list.map((h, i) => [h, i]).sort((a, b) => key(a[0]) - key(b[0]) || a[1] - b[1]).map(x => x[0]);
  }

  function studioGroups(colorSets, today = new Date()) {
    const sel = resolve(colorSets);
    const groups = holidaysInOrder(sel.holidays, today).map(h => [h.name, { ...h.sets }]);
    const picked = sel.teams.map(id => byId(teams(), id)).filter(Boolean);
    if (picked.length) {
      const sets = {};
      for (const t of picked) {
        const ts = teamSets(t), names = Object.keys(ts);
        for (const n of names) sets[names.length === 1 || n === "Team colors" ? t.full : `${t.full} · ${n}`] = ts[n];
      }
      groups.push(["Teams", sets]);
    }
    return groups;
  }

  const fold = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  function matchTeam(team, query) {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const league = (C.leagues || []).find(l => l.id === team.league);
    const hay = fold([team.full, team.name, team.city, team.conf, team.league, league?.name, league?.sport].join(" "));
    return words.every(w => hay.includes(w));
  }

  Object.assign(C, { ledColor, ledColors, teamSets, usDefaultHolidays, resolve, holidaysInOrder, studioGroups, matchTeam, monthOf,
    holiday: id => byId(holidays(), id), team: id => byId(teams(), id) });
})(globalThis);
