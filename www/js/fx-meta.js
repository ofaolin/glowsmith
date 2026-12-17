// Glowsmith — facts about WLED's effects, shared by the Forge and the timeline editor.
//
// A plain script that also works as a side-effect ES import (like js/colorsets/): it puts
// everything on globalThis.GLOWSMITH_FX. The Forge's classic scripts load it first
// (studio.html); modules do `import "./fx-meta.js"; const M = globalThis.GLOWSMITH_FX;`.
// `d` below is an effect's fxdata string from WLED's /json/fxdata
// ("sliders;colors;palette;flags;defaults").
//
//   CATS                       [[id, name]] the effect groups of the effect picker
//   category(name, d)          its group: static, twinkle, chase, rainbow, pulse, wipe, fire, burst, noise, audio, 2d, other
//   is2D(d) / isAudio(d)       made for matrix panels only / listens to a microphone
//   colorMode(d)               "yours" (your colors) | "palette" (draws from a palette) | "fixed" (its own colors)
//   fixedCss(name)             a CSS gradient of the colors a fixed-color effect uses
//   MODE_TIP                   { mode: tooltip }
//   slotCount(d)               how many of your colors it shows (1-3)
//   usesPalette(d)             it has a palette setting
//   applySet(seg, colors, d, PAL, at)   a color set on an effect: → { col, pal } (null: it has its own colors)
(function (g) {
  "use strict";
  const CATS = [
    ["fav", "★ Favorites"], ["all", "All effects"], ["static", "Still & solid"], ["twinkle", "Twinkle & sparkle"],
    ["chase", "Chase & running"], ["rainbow", "Rainbow & color cycles"], ["pulse", "Blink, pulse & fade"],
    ["wipe", "Wipes, scans & sweeps"], ["fire", "Fire, water & nature"], ["burst", "Fireworks & bursts"],
    ["noise", "Noise & plasma"], ["other", "Other"], ["audio", "Music-reactive (needs a mic)"], ["2d", "2D (matrix panels)"],
  ];
  const CAT_RULES = [
    ["burst", /firework|starburst|ripple|lightning|rain\b|drip|bouncing|popcorn|exploding/],
    ["twinkle", /twinkle|sparkle|glitter|fairy|dissolve|colortwinkle|spots|pixels|matripix|halloween eyes/],
    ["fire", /fire|candle|lava|lake|pacifica|aurora|ocean|sunrise|sun radiation|polar/],
    ["rainbow", /rainbow|colorloop|pride|palette|colorwaves|colorful|blends|flow|phased|bpm|juggle|stream|dynamic/],
    ["chase", /chase|running|theater|railway|tetrix|loading|comet|meteor|lighthouse|two dots|traffic|android|dancing|chunchun|ghost|washing|crazy|spaceship|oscillate|sinelon|icu|rolling|saw/],
    ["wipe", /wipe|sweep|scan|gradient|percent/],
    ["pulse", /blink|strobe|breathe|fade|heartbeat|random colors|tv simulator/],
    ["noise", /noise|plasma|perlin|blobs|lissajous|drift|soap|octopus|distortion|waving|metaballs|plasmoid|swirl|julia|tartan|sine/],
    ["static", /^solid/],
  ];
  const parts = d => String(d ?? "").split(";");
  const flagsOf = d => parts(d)[3] || "";
  // effects made only for 2D matrix panels (flags "2" without "1"): on a strip, one row of the picture
  const is2D = d => { const f = flagsOf(d); return f.includes("2") && !f.includes("1"); };
  const isAudio = d => /[vf]/.test(flagsOf(d));
  function category(name, d) {
    const n = String(name || "").toLowerCase();
    if (is2D(d)) return "2d";
    if (isAudio(d)) return "audio";
    for (const [c, re] of CAT_RULES) if (re.test(n)) return c;
    return "other";
  }
  // Where an effect gets its colors, from its fxdata (colors ; palette parts):
  //   "yours"   uses your color pickers
  //   "palette" ignores them and draws from the palette ("* Color 1" / "* Colors 1&2" / "* Colors Only"
  //             are palettes made of your colors, so with a color set it's switched to one of those)
  //   "fixed"   built-in colors that can't be changed
  function colorMode(d) {
    if (d === undefined || d === null || d === "") return "yours";
    const p = parts(d), cols = p.length > 1 ? p[1] : "!,!,!", palp = p.length > 2 ? p[2] : "!";
    if (cols.replace(/,/g, "").trim()) return "yours";
    return palp ? "palette" : "fixed";
  }
  // the colors built-in-color effects use (from WLED's effect code): most cycle through every hue
  const RAINBOW_CSS = "linear-gradient(90deg,#f00,#ff8000,#ff0,#0f0,#0ff,#00f,#8000ff,#f0f,#f00)";
  const FIXED_CSS = {
    "Noisefire": "linear-gradient(90deg,#000,#a00000,#ff3000,#ffa000,#ffff80)",
    "Sun Radiation": "linear-gradient(90deg,#a00000,#ff3000,#ffa000,#ffff80,#fff)",
    "Polar Lights": "linear-gradient(90deg,#002010,#00ff60,#00c0a0,#4000ff,#a000ff)",
  };
  const fixedCss = name => FIXED_CSS[name] || RAINBOW_CSS;
  const MODE_TIP = {
    yours: "Uses the colors you pick",
    palette: "Draws its colors from a palette, not your color pickers. A color set switches it to a palette made from your colors",
    fixed: "Has its own built-in colors; your colors aren't used",
  };
  const usesPalette = d => { const p = parts(d); return p[2] === undefined ? true : p[2] !== ""; };
  function slotCount(d) {
    if (colorMode(d) === "palette") return 3;
    const p = parts(d), cp = p[1] === undefined ? "!,!,!" : p[1];
    let n = 0;
    cp.split(",").forEach((c, i) => { if (c && i < 3) n = i + 1; });
    return Math.max(1, Math.min(3, n));
  }
  // an effect with fewer color slots than the set that draws from a palette (Colorwaves: one slot):
  // fill all three and use the palette made of them, so more of the set shows
  const viaPal = (d, n) => colorMode(d) === "palette" || (usesPalette(d) && slotCount(d) < Math.min(3, n));
  const hexRgb = h => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h ?? "").trim()); if (!m) return null; const v = parseInt(m[1], 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; };
  const isBlack = c => !c || (c[0] | c[1] | c[2]) === 0;
  /** a color set → an effect's color slots: the set's colors in order (from `at`), one per slot it uses; the rest stay / black */
  function slots(colors, n, prev = [], at = 0) {
    const cs = (colors || []).map(hexRgb).filter(Boolean);
    const out = [0, 1, 2].map(i => (Array.isArray(prev[i]) ? prev[i].slice(0, 3) : [0, 0, 0]));
    if (!cs.length) return out;
    at = Math.max(0, at | 0);
    for (let i = 0; i < Math.min(3, Math.max(1, n | 0)); i++) out[i] = i < cs.length ? cs[(at + i) % cs.length].slice() : [0, 0, 0];
    return out;
  }
  const MY_PALS = ["* Color 1", "* Colors 1&2", "* Color Gradient", "* Colors Only"];
  /** a color set on an effect (seg: { col, pal }) → { col, pal }, or null for an effect with its own colors */
  function applySet(seg, colors, d, PAL = [], at = 0) {
    if (colorMode(d) === "fixed") return null;
    const id = n => PAL.indexOf(n), mine = MY_PALS.map(id).filter(i => i > 0);
    const vp = viaPal(d, (colors || []).length);
    const col = slots(colors, vp ? 3 : slotCount(d), seg?.col || [], at);
    let pal = seg?.pal ?? 0;
    const myPal = () => { const k = isBlack(col[2]) ? (isBlack(col[1]) ? 1 : 2) : 3; const p = id(k === 1 ? "* Color 1" : k === 2 ? "* Colors 1&2" : "* Colors Only"); if (p > 0) pal = p; };
    if (vp) myPal();
    else if (pal && !mine.includes(pal)) pal = 0;           // Default: the effect uses the colors
    else if (mine.includes(pal)) myPal();
    return { col, pal };
  }
  g.GLOWSMITH_FX = { CATS, category, is2D, isAudio, colorMode, fixedCss, MODE_TIP, usesPalette, slotCount, viaPal, slots, applySet, MY_PALS };
})(globalThis);
