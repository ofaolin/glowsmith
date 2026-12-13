# Glowsmith for WLED — architecture (branch `studio-pro`)

This is the contract every part of v2 builds against. If you change an interface
described here, update this file in the same change.

## Goals

1. **Multiple controllers** — one studio for every WLED controller in the house.
2. **Scheduling** — runs on the server, so it works with every browser closed.
3. **Home Assistant** — each controller can have a smart outlet (switch/light
   entity) that the studio turns on before using the controller and off after.
4. **Professional look**, keeping the subtle pixel-art theme (dark, crisp
   pixel icons, small pixel accents — not a retro game UI).
5. **Real animation previews** — WLED's own effect code compiled to
   WebAssembly, so previews match the lights. The same engine powers
   **virtual controllers** ("dummy ESP32s") for development and tests.
6. **Layout designer** — draw the physical shape of the lights (roofline,
   tree, window, matrix, anything), place bulbs along it, map them to
   controllers/LED indexes, split them into named sections, and watch live or
   previewed animation on the drawing.
7. **Reliable and responsive** — ESP32s are fragile; phones are the main client.

## Repository layout

```
server/            Node ≥20 backend, ZERO npm dependencies (node: built-ins only)
  index.js         entry: static files, /api, /c/:id proxy, scheduler, SSE
  lib/*.js         modules (store, proxy, ws-proxy, scheduler, sun, ha, ...)
  test/*.test.js   node:test tests (run: npm test = node --test server/test/*.test.js)
engine/            WLED effect engine → WebAssembly
  src/             shim headers + glue (C++), build script, pinned WLED version
  build.sh         builds with the emscripten/emsdk Docker image
  dist/            built wled-engine.wasm + wled-engine.js (committed, so the
                   app works without a toolchain)
emu/               virtual WLED controllers + mock Home Assistant (dev/test only)
  wled-emu.js      one process can host several virtual controllers
  ha-mock.js       fake Home Assistant (REST + WebSocket): outlets linked to emus, demo Govee/Hue lights, plug, fan
www/               the web app, no build step, plain ES modules
  index.html       dashboard (controllers overview)
  studio.html      per-controller scene builder (the v1 app, restyled) ?c=<id>
  layout.html      layout designer / viewer
  schedules.html   schedules
  settings.html    controllers, Home Assistant, location, color sets, about
  setup.html       first-run setup wizard
  css/             tokens.css, base.css, components.css (shared design system)
  js/              shared modules (api.js, shell.js, sse.js, ui.js, ...)
  js/layout/       layout designer modules
  engine/          copy of engine/dist served to the browser + adapters
  effects.js       v1 look-alike previews, kept as fallback if wasm fails
test/e2e/          Playwright end-to-end tests against virtual controllers
docker-compose.dev.yml   app + 3 virtual controllers + mock HA, for local testing
```

## Runtime

One container, one process: `node server/index.js` (Caddy is removed).

| Env | Default | |
|---|---|---|
| `PORT` | `8080` (container: `80`) | HTTP port |
| `DATA_DIR` | `./data` (container: `/data`) | JSON storage, volume |
| `WLED_HOST` | — | optional, v1 compatibility: seeds one controller named "WLED" on first start |
| `HA_URL`, `HA_TOKEN` | — | optional, seed Home Assistant settings |
| `TZ` | system | time zone for schedules |

Pages are served at `/` (`/studio/` redirects to `/` for old bookmarks).

## Data model (server, `DATA_DIR/*.json`, written atomically: tmp + rename)

```js
// controllers.json
{ controllers: [{
  id: "c_k3j9",            // stable, url-safe, generated
  name: "Roofline",
  host: "192.168.1.50",    // host or host:port, http only
  color: "#6aa8ff",        // accent used in lists/layouts
  outlet: null | { entity_id: "switch.roof_outlet", offDelaySec: 5, bootWaitSec: 30 },
  order: 0
}]}

// schedules.json
{ schedules: [{
  id, name, enabled: true,
  controllers: ["c_k3j9", ...],
  trigger: { type: "time", time: "17:30", days: [0..6] }          // 0 = Sunday
         | { type: "sun", event: "sunset"|"sunrise", offsetMin: -15, days: [...] },
  season: null | { from: "11-15", to: "01-10" },                    // MM-DD, may wrap the year
  action: { type: "power", on: true|false }                          // outlet + WLED
        | { type: "preset", ps: 3 }                                  // WLED preset/playlist id
        | { type: "state", state: { /* WLED /json/state body */ } }
        | { type: "brightness", bri: 0..255 },
  lastRun: null | { at: ISO, ok: bool, detail: "..." },
  lastSlot: ISO                // server-managed: last occurrence run (no double runs)
}]}

// settings.json   (the HA token is NEVER sent to the browser)
{ location: { lat, lon } | null, ha: { url, token } | null,
  colorSets: null | { holidays: ["christmas", ...], teams: ["nfl-den", ...] },  // catalog ids (www/js/colorsets/);
                               // null = never chosen → the app uses the US default holidays and no teams
  onboarded: true,             // the setup wizard was finished or its dashboard banner dismissed (missing = false)
  setupStep: null | "holidays" // the wizard step in progress (so a reload resumes it)
}

// layouts.json
{ layouts: [ Layout ] }

// views.json   (the dashboard's Layout view: layouts placed together; see "Views" below)
{ views: [ View ] }

// effects.json (the studio's custom effects; see "Studio" below)
{ effects: [ Effect ] }
```

### Layout

A layout is a drawing of real lights. It can span several controllers.

```js
{
  id, name, updatedAt,
  canvas: { w: 1600, h: 900 },                  // logical units
  background: null | {                         // a photo to trace over (the house, a tree…)
    src: "data:image/jpeg;base64,...",          // the original photo (≤ 2000 px)
    x, y, w, h,                                 // where it sits in layout units
    opacity, locked,                            // locked: true = not movable in the editor
    style: "photo" | "wireframe",               // what is drawn: the photo, or `wire` (default "photo" for old layouts)
    wire: null | "data:image/png;base64,...",   // line drawing made from `src` (transparent PNG, ≤ 1600 px)
    detail: 0.5,                                // 0..1, how many lines the wireframe keeps
    lineColor: "accent" | "white" | "warm"      // the wireframe's line color
  },
  runs: [{                                      // one physical string of bulbs
    id, name,
    controllerId: "c_k3j9",
    start: 0,                                   // first LED index on the controller
    count: 150,                                 // LEDs in this run
    reverse: false,                             // LED `start` is at the path's end
    shape: "path" | "matrix",
    points: [[x, y], ...],                      // path: polyline vertices (shape "path")
    closed: false,
    matrix: null | { x, y, w, h, cols, rows, serpentine: true, origin: "tl"|"tr"|"bl"|"br", vertical: false },
    bulbs: null | [[x, y], ...],                // explicit positions (overrides even spacing)
    skip: [],                                   // run-relative LED indexes not drawn (e.g. hidden in a gutter); they keep their slot, other bulbs don't move
    bulbSize: 10
  }],
  sections: [{                                  // virtual segments
    id, name, color,
    controllerId, ranges: [[start, stop], ...]  // LED index ranges, stop exclusive
  }]
}
```

LED positions: shape "path" spaces `count` bulbs evenly by arc length along
`points` (unless `bulbs` is set); "matrix" fills the grid. Sections can become
WLED segments ("Apply to controller"): each range becomes one segment.
Open paths put the first and last bulb on the ends (count 1 → middle); closed
paths start at the first vertex. `bulbs` are in path order, so `reverse`
applies to them too. The background is drawn as the wireframe when `style` is
"wireframe" and `wire` is set, otherwise as the photo (`opacity` applies to
both); the editor makes `wire` in the browser (`www/js/layout/vision-client.js`)
on import and when detail / line color change, and its **Trace roofline** tool
(T) turns roof edges found on `src` into path runs. Pure helpers: `www/js/layout/model.js`; reusable renderer
for other pages: `www/js/layout/view.js` (`new LayoutView(el)`, `setLayout`,
`setFrame(controllerId, rgb, ledCount)`, `setMode("live"|"preview"|"off")`, `fit`,
`destroy`; draws `background` and `backgrounds[]`; options `blueprint` (drafting
grid) and `itemLabels` (names under boxes) are used by the Layout view; colors
come from the theme's `--canvas-*` tokens, re-read on the document's
`themechange` event); frame sources: `www/js/layout/sources.js` (`LiveSource`, `PreviewSource`).

### Views (the dashboard's Layout view)

A view places several layouts on one canvas. The dashboard uses the view
`"main"`; the model and API take any id (max 20 views), so more views (and a
view picker) can come later.

```js
{
  id: "main", name: "Layout view", updatedAt,   // updatedAt = version (If-Match)
  items: [{                                     // max 200; each layout at most once
    layoutId: "l_3f9a1c",
    x, y,                                       // where the layout's origin (0, 0) lands
    scale: 1,                                   // 0.001..1000, uniform
    rotation: 0,                                // degrees around the layout's origin, stored 0..360
    z: 0,                                       // stacking order: dense 0..n-1, higher = on top
    showBackground: true                        // draw the layout's photo / wireframe
  }],
  canvas?: { w, h }                             // optional, kept as given
}
```

Placement: `world = (x, y) + R(rotation) · (scale · p)` for every layout point
`p` (the UI scales around the opposite corner and rotates around the box
center by adjusting x/y). Items whose layout doesn't exist are dropped on
save; deleting a layout removes it from every view (a new version of each,
SSE `views`). No view saved yet: the dashboard shows every layout side by
side (`defaultItems` in `www/js/layout/compose.js`) and writes nothing until
the user saves.

Rendering: `composeView(items, layoutsById)` (`www/js/layout/compose.js`)
turns a view into ONE Layout for `LayoutView`: run points / bulbs transformed,
matrix runs turned into explicit bulbs plus an `outline`, run ids prefixed
`<layoutId>~`, bulb sizes scaled, and every shown background put in
`layout.backgrounds[]` with a `rotation` (degrees around its top-left corner).
Live frames are per controller, so a controller used by several layouts lights
all of them (one websocket per controller, `live-hub.js`).

## Server HTTP API

All JSON. Errors: `{ error: "human readable" }` with 4xx/5xx.

```
GET    /api/health                         → { ok, version, uptime }
GET    /api/controllers                    → { controllers: [...] }
POST   /api/controllers                    body {name, host, color?, outlet?} → controller
PATCH  /api/controllers/:id                → controller
DELETE /api/controllers/:id
POST   /api/controllers/reorder            body { ids: [...] }
GET    /api/controllers/:id                → controller
GET    /api/controllers/:id/status         → Status (see below); ?refresh=1 polls first
GET    /api/status                         → { [id]: Status }
POST   /api/controllers/:id/power          body { on } → orchestrated power (outlet + WLED), returns Status
POST   /api/probe                          body { host } → { ok, info? , error? }   (validate before adding)
GET    /api/discover                       → { found: [{ host, name, mac }] }   (mDNS _wled._tcp, best effort, ~3 s)

GET    /api/schedules | POST | PATCH /:id | DELETE /:id
POST   /api/schedules/:id/run              → run now
GET    /api/schedules/upcoming?days=7      → { next: [{ scheduleId, at }] }
GET    /api/log?limit=100                  → { entries: [{ at, kind, controllerId?, scheduleId?, ok, msg }] }

GET    /api/settings                       → { location, ha: { url, tokenSet: bool, ok?: bool }, colorSets, onboarded: bool, setupStep }
PUT    /api/settings                       body { location?, ha?: { url, token? }, colorSets?, onboarded?: bool, setupStep?: string|null }
                                    colorSets: null, or { holidays?, teams? }: arrays (≤ 400) of ids /^[a-z0-9][a-z0-9._-]{0,47}$/,
                                    deduped; a list left out keeps its saved value. Unknown ids are kept (the catalog is
                                    the browser's). setupStep: /^[a-z][a-z0-9-]{0,23}$/ or null
POST   /api/ha/test                        body {url?, token?} (default: saved) → { ok, version?, error? }
GET    /api/ha/entities?domain=switch,light,input_boolean → { entities: [{ entity_id, name, state }] }

GET    /api/layouts                        → { layouts: [{id, name, updatedAt, controllers:[ids]}] }
GET    /api/layouts/:id | PUT /api/layouts/:id (full Layout) | POST /api/layouts | DELETE /api/layouts/:id
                                    PUT takes If-Match: "<updatedAt the edit is based on>" → 409 { error, updatedAt }
                                    if it was saved elsewhere meanwhile (atomic; without the header: last write wins)
                                    DELETE also removes the layout from every view
GET    /api/layouts?detail=1               → the list, each layout also with runs {id, name, controllerId, start, count, reverse}
                                    and sections {id, name, color, controllerId, ranges} (no drawing, no photo)
GET    /api/controllers/:id/lights         → one controller's lights across every layout (see "Studio": LIGHTS); 404 unknown controller
GET    /api/effects | POST /api/effects | GET /api/effects/:id | PUT /api/effects/:id | DELETE /api/effects/:id
                                    custom effects (see "Studio"); PUT takes If-Match: "<updatedAt>" → 409 { error, updatedAt }
GET    /api/views                          → { views: [View] }
GET    /api/views/:id | PUT /api/views/:id (View: name?, items, canvas?) | DELETE /api/views/:id
                                    PUT takes If-Match: "<updatedAt>" → 409 { error, updatedAt } if it moved on,
                                    or If-None-Match: * → 409 if it already exists (first save of a derived view);
                                    no header: last write wins. 400 on bad items (numbers, scale range, duplicates)

GET    /api/events                         Server-Sent Events (see below)
```

Status:
```js
{ id, online: bool, lastSeen: ISO|null, latencyMs, error: null|"...",
  info: null | { name, ver, leds: { count, maxseg }, ip, mac, arch },
  state: null | { on, bri, ps, pl },          // last known
  outlet: null | { entity_id, state: "on"|"off"|"unavailable" },
  power: "on"|"off"|"booting"|"shutting-down"|"unknown" }
```

The server polls each controller's `/json/si` every 10 s (5 s for controllers
with an open page, i.e. an open `/c/:id/ws` or a proxied request in the last 30 s) — through the same per-controller queue — and HA outlets
every 30 s (outlet changes also arrive sooner through the live HA connection, see below).

SSE events (`event: <name>\ndata: <json>`): `status` (one Status),
`controllers` (full list after any change), `schedules`, `effects` (`{id}` or `{id, deleted}`), `layouts`
(`{id}` changed), `views` (`{id, updatedAt}` or `{id, deleted}`), `log` (one entry), `device` / `devices` (Home Assistant
devices, see below), `hello` on connect, `ping` every 25 s.

### Controller proxy

`/c/:id/<anything>` → `http://<host>/<anything>` for the controller. This is
what `studio.html` uses as its `BASE` (`/c/<id>`), so every v1 call (json API,
`/presets.json`, `/upload`, `/wled-studio.json`, lock file) works unchanged.

Rules (inherited from v1's Caddy config, ESP32s are fragile):
- per controller, **one request at a time**; others queue (FIFO), max queue
  60, queue wait limit 30 s → 503 `{error}`
- no keep-alive to the controller, dial timeout 5 s, response-header timeout
  15 s (60 s for `/upload` and `/presets.json`)
- request bodies streamed (uploads are multipart)
- gzip responses to the browser when the client accepts it (`presets.json`
  shrinks ~10×); never for `/ws`
- `/c/:id/ws` → WebSocket to the controller's `/ws`, piped raw (TCP after the
  upgrade), closed after 5 minutes (the page reconnects); at most 3 pipes per controller at once
  (each is a socket on the ESP32): more get 503 `{error, busy: true}` and retry
- if the controller has an outlet that is `off`, proxy calls return 503
  `{error: "powered off", power: "off"}` immediately instead of hanging
- controller unreachable → 502 `{error}` (after a failed dial, queued calls
  fail fast for 3 s instead of each waiting 5 s); response-header timeout or
  a body that stalls for 20 s → 504 `{error}`

### Power orchestration (`POST /api/controllers/:id/power`)

- **on:** outlet on (if configured) → poll `/json/info` until it answers (up to
  `bootWaitSec`) → `{"on":true}` to WLED. Status goes `booting` → `on`.
- **off:** `{"on":false}` to WLED (fade) → wait `offDelaySec` → outlet off.
- Without an outlet it only toggles WLED's `on`.
- Schedules with action `power` use exactly this; other actions first make
  sure the controller is on (power on with outlet if needed).

### Scheduler

Ticks every 15 s, aligned to the clock (:00, :15, :30, :45, so a schedule
runs on its minute), computes due runs (local time, `TZ`), handles DST, does not
double-run after restart (persists lastRun), and does not run missed
schedules older than 2 minutes on start. An occurrence that comes due while
the same schedule is still running (a manual run, a slow boot) runs right
after it instead of being skipped (if that is within 15 minutes of when it
was due). Sunrise/sunset from `location`
(NOAA algorithm in `lib/sun.js`, no deps). Results go to the log + SSE.

## Home Assistant devices (lights, switches, outlets)

Anything Home Assistant can switch can sit on the dashboard and in schedules
next to the WLED controllers: Govee (and Hue, LIFX, Nanoleaf…) lights,
standalone smart strips, plugs/outlets, input_booleans, fans. They are
controlled only through HA (the token stays on the server).

```js
// devices.json
{ devices: [{
  id: "d_k3j9", name: "Porch strip", color: "#4cc38a", order: 0,
  entities: ["light.porch_strip"]   // 1..16 entity ids; several = one card driving them together
}]}                                  //   (e.g. a Govee strip whose segments HA exposes as separate lights)
// kind (derived, not stored): "light" if every entity is light.*, otherwise "switch"
// allowed domains: light, switch, input_boolean, fan
```

DeviceStatus (server → browser):
```js
{ id, kind: "light"|"switch", available: bool, on: bool|null,     // on = any entity on; null = unknown
  entities: [{ entity_id, name, state, available, on,
               brightness: 0..255|null, rgb: [r,g,b]|null, kelvin: number|null, effect: string|null,
               color_mode: string|null,                       // HA's current color_mode ("rgb", "color_temp", …)
               supports: { brightness, rgb, kelvin, effect },  // from supported_color_modes / effect_list
               effect_list: [string], min_kelvin, max_kelvin }],
  error: null | "Home Assistant isn't set up" | "<why HA is unreachable>",
  updatedAt: ISO }                                               // when this status last changed
```
- `available`: HA reachable and at least one entity not `unavailable`. While
  HA is unreachable every entity reads `state: "unavailable", available: false,
  on: null`, and `error` says why. `state: "unknown"` is available with `on: null`.
- brightness / rgb / kelvin / effect / color_mode are null while the entity is off.
- supports (lights only; switches/fans/input_booleans are all false): rgb if
  any of rgb/rgbw/rgbww/hs/xy is in `supported_color_modes`, kelvin if
  color_temp, brightness if any mode other than onoff; effect if `effect_list`
  is non-empty. Old integrations without color modes: `supported_features`
  bits (1 brightness, 2 color temp, 16 color). min/max_kelvin from
  `min/max_color_temp_kelvin` (or mireds), null when kelvin isn't supported.

```
GET    /api/devices                    → { devices }
POST   /api/devices                    body { name, entities, color? } → 201 device   (entities validated against HA when reachable)
GET    /api/devices/:id                → device
PATCH  /api/devices/:id | DELETE /api/devices/:id | POST /api/devices/reorder { ids }
GET    /api/devices/status             → { [id]: DeviceStatus }      (from the live cache: never waits for HA)
GET    /api/devices/:id/status         → DeviceStatus
POST   /api/devices/:id/command        body { on?, brightness?, rgb?, kelvin?, effect?, entity_id?, transition? } → DeviceStatus
                                       (entity_id = only that entity of the device; otherwise all; options a
                                        switch/entity can't do are ignored for it, never an error)
GET    /api/ha/entities?domain=light,switch,input_boolean,fan      (default domain: switch,light,input_boolean)
                                       → entities also carry { domain, supports, effect_list, device_class?,
                                         group?, group_name?, platform? }
GET    /api/ha/status                  → { configured, mode: "off"|"live"|"polling"|"down", connected, error, wsError }
```
Validation: name 1–60 chars (trimmed); entities 1–16 distinct ids
`/^(light|switch|input_boolean|fan)\.[a-z0-9_]+$/`, refused (400 "Home
Assistant has no entity …") only when HA is reachable and doesn't have it;
color `#rrggbb` (default: from the palette); at most 100 devices; ids `d_xxxx`.

Command details:
- body: `on` bool, `brightness` 0–255 (0 = turn off), `rgb` [r,g,b] 0–255,
  `kelvin` 1000–20000, `effect` string, `transition` 0–300 s, `entity_id`
  (must belong to the device). 400 when none of on/brightness/rgb/kelvin/effect is given.
- per entity: off (`on: false` or brightness 0) → `<domain>.turn_off`
  (lights keep `transition`); otherwise brightness/rgb/kelvin/effect imply on →
  `light.turn_on` with only what that light supports: `rgb_color` wins over
  `color_temp_kelvin` (HA refuses both); kelvin is clamped to the light's
  range, and on an rgb-only light (e.g. Govee segments) it is sent as the
  matching warm/cool white `rgb_color`; `effect` only if it is in the light's
  `effect_list`. Switches, input_booleans and fans only get turn_on/turn_off.
- entities with identical calls share one HA request (`entity_id: [...]`), so
  a 12-segment strip is one call.
- answers the DeviceStatus right away (optimistic: what was asked, unless HA
  already reported the real state meanwhile); the live state corrects it.
- 409 if HA isn't set up; 502 `{ error: "<device>: <what failed>" }` when HA
  fails or doesn't answer within 8 s. On/off from the API is logged
  (`kind: "device"`, `deviceId`); failures always are.

Govee: HA's Govee integrations (core "Govee lights local", HACS cloud
integrations, govee2mqtt) all expose plain `light.*` entities, so nothing is
Govee-specific: scenes appear as `effect_list` (passed through as `effect`),
strips whose segments are separate entities become one device with several
entities (`group` in `/api/ha/entities` is the HA device_id from the entity
registry, `group_name` the device's name, so the UI can offer "add all
segments as one device"; best effort, only with the WebSocket up), and
`entity_id` in a command drives one segment.

SSE: `device` (one DeviceStatus on every change, including HA becoming
unreachable/reachable), `devices` (`{ devices }` after CRUD).

Live state (`lib/ha-live.js`): the server keeps one WebSocket to HA
(`/api/websocket`: auth_required → auth with the token → auth_ok,
`subscribe_events` state_changed, `get_states`, a ping every 30 s — no pong
in 10 s = reconnect) and a cache of every entity's state; changes for
entities used by devices go out as `device` events, and controller outlets
take the same changes (the 30 s outlet poll stays as it was). It also does
one REST `/api/states` at start, polls `/api/states` every 15 s while the socket is
down, reconnects with backoff (1, 2, 5, 10, 30, 60 s; a rejected token waits 60 s),
and starts over when the HA settings change. Without a global `WebSocket`
(Node 20) it only polls. No request waits on it except `/api/ha/entities`
(registry, ≤ 5 s) and commands. Commands go through
`POST /api/services/<domain>/<turn_on|turn_off>`; lights get
`brightness`, `rgb_color`, `color_temp_kelvin`, `effect`, `transition` only when supported.

Schedules gain `devices: [deviceIds]` (optional, next to `controllers`), and actions apply per target:
- `power { on }` — controllers (orchestrated as before) and devices (turn_on/turn_off)
- `brightness { bri }` — controllers and light devices (bri 0 turns a light off)
- `preset`, `state` — controllers only (devices ignored)
- new `light { rgb?, kelvin?, effect?, bri? }` — light devices (turns them on)

A schedule needs at least one controller or device. Log entries can carry `deviceId`.
Saved schedules always have `controllers` and `devices` arrays (either may be
empty; old ones without `devices` run unchanged). Validation: unknown device
ids are refused; `light` needs at least one of rgb [r,g,b] / kelvin
1000–20000 / effect / bri 1–255, not rgb and kelvin together, and at least one
light device; `brightness` needs a controller or a light device; `preset` and
`state` need a controller. Targets an action doesn't apply to are skipped
(`"Patio plug: skipped"` in `lastRun.detail`, not a failure). Deleting a device
removes it from schedules; a schedule left with no targets reports "nothing to do".
Device failures during a run are also logged as `kind: "device"` with
`deviceId` and `scheduleId`.
"All on / All off" on the dashboard includes devices. Devices also appear in
the setup wizard ("Other lights & devices", optional) and Settings → Devices.

## WLED engine (WebAssembly)

Real WLED effect code (`wled00/FX.cpp`, `FX_fcn.cpp`, `colors.cpp`, palettes,
the FastLED pieces they use), pinned to one WLED release, compiled with
emscripten against small shim headers (Arduino, FastLED platform bits,
`wled.h` globals). License: WLED is EUPL-1.2; the engine's sources and wasm
keep that license (see `engine/LICENSE`), the rest of the studio stays MIT.

JS API — `www/engine/wled-engine.js`, an ES module that works in browsers
and in Node:

```js
import { createEngine } from "./engine/wled-engine.js";
const eng = await createEngine({ ledCount: 300 });   // loads wled-engine.wasm next to it
eng.effects        // string[]   same as WLED /json/eff for the pinned version
eng.fxdata         // string[]   same as /json/fxdata
eng.palettes       // string[]   same as /json/pal
eng.version        // "16.0.1"  (pinned: WLED v16.0.1, see engine/src/wled-version.env)
eng.meta           // { ver, vid, tag, commit, fxcount, palcount, maxseg }
eng.setLedCount(n)
eng.setMatrix({ w, h, serpentine, vertical, bottomStart, rightStart } | null)   // 2D panel
eng.setState(state, { presetId })   // WLED's own deserializeState(): seg merge by id / selected segs,
                                    // "~" increments, hex/"r" colors, on:"t", transition/tt; presets,
                                    // playlists, psave/pdel are the host's job (a resolved "ps" is returned)
eng.getState({ forPreset, includeBri, segmentBounds, selectedOnly })  // WLED's serializeState() = GET /json/state
eng.render(nowMs) → Uint8Array (ledCount*3, RGB, after segment + global brightness, before gamma;
                    effects run at WLED's own 42 fps internally; the array is reused per call)
eng.liveFrame() → Uint8Array   // WLED's websocket live-view message ('L', 1|2, [w, h], RGB...)
eng.paletteColors(id, n = 16) → [[r,g,b], ...]
eng.palx(page) → /json/palx?page=n;  eng.info() → { count, fps, lc, seglc, matrix, bri, ... }
eng.setOptions({ fps, audio: "silence"|"simulate", gamma });  eng.seed(n);  eng.setClock(unixSec)
eng.destroy()
```

Several engines can coexist (one per controller / preview).

`www/engine/wledsim-wasm.js` exposes the same surface as v1's `window.WledSim`
(`setEffects, setPalettes, setColorMode, supported, paletteCss, render(layers,
count, t)`), backed by the wasm engine, mapping effect **names** from the
controller's `/json/eff` to engine ids (controllers may run another WLED
version). Effects the engine doesn't have fall back to `effects.js`.
Classic pages: `<script src="effects.js"></script><script type="module"
src="engine/wledsim-wasm.js"></script>` replaces `window.WledSim` at once
(forwarding to effects.js until the wasm is ready, and for good if it fails);
modules can `import { createWledSim }` instead.

## Virtual controllers (`emu/`)

```
node emu/wled-emu.js --port 9101 --name Roofline --leds 300 [--port 9102 --name Tree --leds 200 ...]
     [--flaky]     random 503s / latency like a busy ESP32
     [--data DIR]  where presets.json and uploaded files live (default: tmp; DIR/<port> per controller)
     [--www DIR]   also serve DIR (e.g. www/) so pages can be tested same-origin
     [--matrix WxH] (per controller) 2D panel     [--host ADDR] listen address (127.0.0.1)
```
`import { startEmulator } from "./emu/wled-emu.js"` starts one in-process
(`await startEmulator({ port, name, leds, flaky, dataDir })` → `.url`, `.close()`).
--flaky also caps connections at 4 (extra ones are dropped) like an ESP32.

Each virtual controller implements the WLED API the studio uses:
`/json`, `/json/state` (GET/POST, WLED merge semantics incl. `seg` by id,
`ps` to apply presets, playlists with `pl`, `transition`), `/json/info`,
`/json/si`, `/json/eff`, `/json/fxdata`, `/json/pal`, `/json/palx?page=n`,
`/presets.json`, `/cfg.json`, `POST /upload` (multipart, stores files),
`GET /<file>` for uploaded files, `/ws` (state+info pushed on change, and
`{"lv":true}` → binary `L` live-view frames at ~25 fps (WLED's WS_LIVE_INTERVAL, 40 ms), rendered by the
wasm engine). Plus emulator-only admin routes:

```
POST /__emu/power  { on }  → off: drop every connection except /__emu/* (as if unplugged); on: "boot" after 2 s (state reset, files kept)
GET  /__emu/state          → internal state for tests (stats: requests, byPath, inflight,
                              maxInflight = most HTTP requests answered at once, maxConnections, wsUpgrades, refused, whileOff = requests/upgrades while unplugged;
                              events: [{at, ev: "on"|"off"|"power-off"|"power-on"|"booted"}], last 200)
POST /__emu/stats/reset    → zero the stats
```

`emu/ha-mock.js --port 9200 --token test --link switch.roof_outlet=http://127.0.0.1:9101 ... [--no-demo]`
fakes HA's REST API (`/api/`, `/api/states`, `/api/states/:id`,
`/api/services/{switch,light,input_boolean,fan}/{turn_on,turn_off,toggle}`,
lights honour brightness / rgb_color / color_temp_kelvin / effect like HA) and
its WebSocket API (`/api/websocket`: auth flow, `subscribe_events` →
`state_changed` events, `get_states`, `ping`, `call_service`,
`config/entity_registry/list`, `config/device_registry/list`), and calls
`/__emu/power` on the linked emulator. Demo entities (`DEMO_ENTITIES`, off
with `--no-demo`): `light.govee_porch_strip` (rgb + color temp + scenes
Sunrise/Aurora/Christmas/Rainbow), `light.govee_strip_seg_1..3` (segments of
one HA device), `light.hue_lamp` (color temp only), `switch.patio_plug`,
`input_boolean.holiday_mode`, `fan.porch_fan`. Test routes: `GET /__mock/calls`
(`{ at, service, entity_id, data }`), `POST /__mock/fail {status, count}`,
`/__mock/ws {enabled?, drop?, pong?}`, `/__mock/delay {ms}`,
`/__mock/state {entity_id, state?, attributes?}`.

## Web app

- Plain ES modules, no build step, no frameworks. Shared design system in
  `www/css/`, shared app shell in `www/js/shell.js`: a collapsible left sidebar
  (pixel logo, nav, controller switcher, server status, theme quick switch,
  collapse; collapsed = an icon rail with tooltips, Ctrl+\ toggles) on tablets and
  desktops; a slim top bar + bottom tab bar on phones (≤ 760 px). The collapsed
  state is per browser (`localStorage` `wledStudio:sidebar`; default collapsed
  under 1100 px wide).
- Pages: Dashboard (controller cards: status, outlet, power, brightness,
  live mini-strip, quick presets) · Studio (per controller) · Layouts ·
  Schedules · Settings · Setup.
- **Setup wizard** (`setup.html`, `js/setup.js`): Welcome → Controllers (discover
  + add by address via `controller-dialog.js`) → Smart outlets (HA URL/token/test,
  an outlet per controller) → Location → Holidays → Teams → Done. Everything is
  saved as you go (`setupStep` holds the step; `?step=<id>` opens one); Done sets
  `onboarded`. `/` sends a fresh install (no controllers, `onboarded` false, no
  `setupStep`) to the wizard; otherwise a not-onboarded dashboard shows a one-time
  banner ("Choose your holidays and teams" for upgrades, "Finish setting up" for a
  wizard left half way); dismissing it sets `onboarded`. Settings → "Run setup again".
- **Color-set catalog** (`js/colorsets/`): `holidays.js` (holidays/observances:
  `{ id, name, date "MM-DD"|null, when, region, tags, usDefault?, sets }`),
  `teams.js` (`leagues` + teams: `{ id "<league>-<abbr>", league, conf?, city, name,
  full, colors: official print colors incl. black, sets? }`) and `catalog.js`
  (helpers: `ledColor`/`ledColors` turn print colors into LED colors — black dropped as
  a gap, dark colors brightened; `resolve(colorSets)`; `holidaysInOrder`;
  `studioGroups`; `matchTeam`). They are plain scripts that only touch
  `globalThis.WLED_COLORSETS`, so the classic studio, ES modules (`colorsets/index.js`
  re-exports everything) and Node tests share the same files. Pickers:
  `js/colorset-picker.js` (`holidayPicker`, `teamPicker`), used by the wizard and
  Settings. The studio's pattern builder imports the catalog after first paint and
  shows Everyday, the chosen holidays (next one first, starting 3 days back, wrapping
  the year; year-round ones first), one "Teams" group, then ★ My sets; direct mode
  (`?host=`) uses the US defaults.
- Live updates via `/api/events` (SSE) + each controller's `/c/:id/ws`.
- **Studio** (`studio.html`, `js/studio/`, `css/studio*.css`): see "Studio" below.
- **Layout view** (dashboard, `js/layout-view.js`, `css/layout-view.css`): the
  view "main" drawn on a blueprint canvas (`LayoutView` with `blueprint`,
  `itemLabels`: each layout's name under its bottom-left corner), live, fitted
  to content, no handles. *Edit* makes it an editable canvas: select / drag to
  move (snaps edges and centers to the other layouts, Alt: off), corner
  handles scale around the opposite corner (aspect kept), the round handle
  rotates around the center (Shift: 15° steps, otherwise sticks to 90°
  multiples within 4°), bring forward / send backward, background on/off,
  remove, *Add layout* (layouts not placed), wheel / pinch / drag on empty
  space to pan and zoom, undo/redo (Ctrl+Z / Ctrl+Shift+Z) for the session,
  arrows nudge, Delete removes. *Save* PUTs with If-Match (If-None-Match: * for
  the first save); a 409, or a `views` event from another device while
  editing, shows a banner (Load theirs / Keep mine) — never a silent
  overwrite. *Cancel* drops the edit. `window.__layoutView` exposes state for
  e2e.
- Mobile first: works at 360 px wide, touch targets ≥ 40 px, no horizontal
  scroll, installable (manifest + icons), respects reduced motion.
- Themes (`www/css/tokens.css`, `www/js/theme.js`): Midnight (default: deep navy,
  accent `#6aa8ff`), Graphite (neutral near-black, `#a594ff`), Aurora (teal night,
  `#3ddbc6`), Ember (warm charcoal, `#ff9e45`) and Daylight (light, `#2463d8`). Every
  theme defines the same tokens, text meets WCAG AA, and drawing surfaces stay dark
  (`--strip-bg`, `--canvas-bg`, `--canvas-line`, `--canvas-grid`, `--canvas-grid-major`,
  `--canvas-frame`, `--canvas-label-bg/-fg`, `--canvas-select`). Picked in Settings →
  Appearance (live previews) or the sidebar's quick switch; stored per browser
  (`wledStudio:theme`); an inline script in each page's `<head>` puts
  `data-theme`/`data-sidebar` on `<html>` before first paint; until the user picks
  one the theme follows `prefers-color-scheme`. Changing it dispatches
  `document` `themechange` (`detail.theme`) so canvases re-read tokens and redraw.
  Pixel-art icons drawn as crisp SVG `<rect>`s, pixel font only for small accents
  (logo, section labels), system UI font for everything else.

## Studio (per controller, `studio.html?c=<id>`)

A full-screen workspace like the layout editor: **Layers** on the left (top-most
first, drag ⠿ to reorder, checkboxes / Shift / ⌘-click to select several, a bulk
bar for On · Off · Duplicate · Delete, "+ Layer ▾": empty, from sections or
runs, one layer per section, from selected bulbs, paint layer), the **stage** in
the center (the draft drawn on every layout that has this controller's lights —
the dashboard's saved Layout view placement, else a grid that fits the stage —
with Select / Paint / Erase / Pan tools, Draft · Live · Both, Shape · Strip,
Animate, and a selection bar: New layer · Add to / Remove from the layer ·
Paint · Effect…; a large LED strip when there's no layout or in direct mode),
the **draft bar** under it (live and draft strips, Review, undo / redo, Copy
lights, Auto-send, Send to lights) and the **layer editor** on the right (name,
Lights, and the look: Effect | Pattern | Paint | Custom, brightness and
options; with several layers selected, only the setting you change is applied
to all of them). The **Library** button opens one window with Scenes ·
Playlists · Effects and a search box. Phones (≤ 760 px): the stage stays at the
top while the Layers | Edit panel scrolls under it; the draft bar sticks to the
bottom. `?host=<ip>` still runs the studio straight against a controller
(no layouts, no studio library: LED-range targets and the controller's v2 effects).

Classic scripts in one global scope, in this order: `effects.js`,
`js/studio/core.js` (requests queue, cache, lock, studio file, effect
metadata), `model.js` (pure: layers, targets, compiling; also
`globalThis.StudioModel` for Node tests in `test/studio/`), `build.js` (state,
undo, send, draft, strips, live view, `window.studioBuild`), `editor.js`
(layer list, layer editor, effect picker, Lights picker), `pattern.js` (color
sets, pattern look), `custom-effects.js` (effect editor, custom layers on the
lights), `library.js` (the Library window), `main.js` (header, startup); then
the module `js/studio/stage.js` (`window.studioStage`).

### Layers

`L` is the build in **paint order** (index 0 is painted first; later layers
paint over earlier ones, like WLED segments). The list shows it top-most first.

```js
Layer = {
  id: "ly_k3j9a",          // stable, unique within the build (uid("ly_"))
  n: "Gables",             // name ("" → shown as a name derived from the target, e.g. "Left gable", else "Layer 3")
  on: true,
  target: [                // what it covers: the UNION of these, clipped to [0, COUNT)
    { k: "sec", layout: "l_ab12", id: "s_x" },   // live link to a layout section (this controller's ranges)
    { k: "run", layout: "l_ab12", id: "r_x" },   // live link to a whole run ([start, start+count))
    { k: "leds", ranges: [[a, b], ...] },        // typed LED ranges / bulbs picked on the drawing; stop exclusive
  ],                       // [] = all LEDs on the controller ("All lights")
  kind: "effect" | "pattern" | "paint" | "custom",
  // look — used by kinds effect, pattern, custom(fallback colors):
  fx, sx, ix, c1, c2, c3, pal, col: [[r,g,b] ×3], rev, mi, o1, o2, o3, bri,
  grp: 1, spc: 0,          // kind effect: light `grp` of every `grp+spc` LEDs (spacing)
  pattern: null | { cells: [colorIdx | -1, ...], colors: ["#rrggbb", ...] },  // kind pattern
  paint: null | { [led: string]: "rrggbb" },     // kind paint: per-LED colors; LEDs not in the map are transparent
  custom: null | { effectId: "e_xxxx" },         // kind custom: a library custom effect (see Effects)
}
```

A missing/broken link (section or run deleted) resolves to no LEDs and shows
as a warning chip "Missing section" in the UI — never throws.


### LIGHTS: one controller's lights across every layout

`GET /api/controllers/:id/lights` (also the source of "next free LED" in the
layout editor). Only layouts with this controller's runs or sections are
listed; missing run counts default like the client (50, or 256 for a matrix).

```js
// GET /api/controllers/:id/lights →
{
  controllerId,
  layouts: [{ id, name, updatedAt,
    runs: [{ id, name, start, count, reverse }],     // this controller's runs only
    sections: [{ id, name, color, ranges }] }],      // this controller's sections only
  used: [[a, b], ...],   // merged LED ranges covered by this controller's runs, all layouts
  total: 450,            // number of distinct LEDs drawn (size of `used`)
  nextFree: 450,         // first LED index after every run on this controller, all layouts
  overlaps: [{ a, b, runs: [{ layoutId, runId }] }]   // LEDs claimed by more than one run (may be legit: same lights drawn in two views)
}
```
SSE: the studio re-fetches when a `layouts` event arrives.


### Compiling to WLED segments (`model.js`)

`compileBuild(L, { count, maxseg, lights }) → { segs, owners, total, over, problems }`

- `resolveTarget(layer, lights, count) → [[a,b],...]` merged, sorted, clipped.
- kind **effect**: one segment per resolved range, with the look and grp/spc.
- kind **pattern**: for each range × each run of same-colored cells in one repeat
  (`unit = cells.length`): `start = a + run.pos`, `stop = b`, `grp = run.width`,
  `spc = unit - run.width`, `col[0] = that color`, the layer's fx/sliders/palette.
  (Same as v1's pattern builder: start shifted instead of WLED offset.)
- kind **paint**: segments over the painted LEDs inside the target (fx 0 Solid,
  per-LED colors via WLED's `"i"` field: `[startRel, stopRel, "RRGGBB", ...]` or
  `[idxRel, "RRGGBB", ...]`, indexes relative to the segment start; WLED freezes
  such a segment). Adjacent painted runs are merged into one segment when the
  LEDs between them are not covered by any lower visible layer (gaps painted
  black inside the "i" list), so a paint layer at the bottom is one segment.
- kind **custom**: for the still preview and the segment count, the frame-0
  segments of the effect; the live animation and sending are
  `customColorAt` / `sendCustom` (`custom-effects.js`).
- `owners[i]` = layer id for segs[i]; `total` = segs.length; `over` = total > maxseg.
- WLED segment ids are assigned 0..n-1 in paint order at send time; segments
  the controller had beyond n are cleared (`{id, stop: 0}`) as today.

`renderBuild(tSec | null) → [[r,g,b] | null] × COUNT` (raw colors, no gamma):
still colors when `tSec === null`, animated otherwise (WledSim.render for
effect/pattern segments; paint colors; `customColorAt` for custom layers),
with correct top-most-wins compositing per LED. `ownerAt(led) → layerId|null`
(top-most visible layer covering that LED).

WLED drops `"i"` colors on a segment created in the same message, so
`sendCompiled(comp)` sends the segments first, then the painted colors. One
custom-effect layer per build.

### Globals

```
COUNT, MAXSEG, FX, FXM, PAL, store, presets, LIGHTS, L
selIds: Set<layerId>, focusId: layerId|null          // selected layers; focus = the primary one (editor shows it)
layerById(id), focusLayer(), selectedLayers() → Layer[] (focus first)
selectLayers(ids, focusId?), setFocus(id)            // re-render list + editor + stage highlight
edit(fn, { merge = false } = {})                     // undo checkpoint (merge: collapse quick successive edits), run fn(), renderAll(), changed()
undo(), redo(), canUndo(), canRedo()
addLayer(partial = {}, { above = focusId } = {}) → Layer   // new layer placed above `above` (top if null), selected
removeLayers(ids), duplicateLayers(ids), moveLayer(id, toIndex /* in L, paint order */)
setLayersOn(ids, on)
paintLeds(leds: number[], hex: "rrggbb" | null)      // paints into the focus layer if it is kind paint, else the top-most paint layer, else creates "Paint" at the top; null erases
setTarget(id, target), addToTarget(id, part), removeLedsFromTarget(id, leds)
targetLabel(part) → "Left gable" / "Roofline run" / "LEDs 0–49"; layerName(layer, i)
compileBuild, resolveTarget, renderBuild, ownerAt, buildSegCount()
layersFromSegs(segs) → Layer[]                       // import (Copy lights / old scenes): links a segment to a section when its range equals the section's ranges exactly, else a leds target
renderAll()                                          // calls renderLayers(), renderEditor(), drawBuild(), renderDraft(), notifyBuild()
changed(), send(), renderDraft(), drawBuild(), status(msg, err)
onLights(fn)                                         // called when LIGHTS loads/changes
```

`editor.js` / `pattern.js` / `main.js`:

```
renderLayers()          // the layer list (left panel)
renderEditor()          // the layer editor (right panel) for selectedLayers()
openFx(mode)            // effect picker dialog (#fxdlg); mode "layer" applies to all selected layers
openTargetMenu(layerId) // add section/run/LEDs/"Pick on drawing" to a layer's target
renderStoreViews()      // (core.js calls it): favorites and effect chips; it calls
                        // renderScenes(), renderPlaylists(), renderEffects() when defined
```

`library.js` / `custom-effects.js`:

```
renderScenes(), renderPlaylists(), renderEffects()
openLibrary(kind?)                                  // ONE library window (#libdlg): tabs Scenes · Playlists · Effects + search; kind picks the tab (default: last used)
openEffectEditor({ effectId?, layerId? })           // custom effect editor (#effdlg, built in JS), optionally for a layer
customColorAt(layer, posInTarget, tSec) → [r,g,b] | null   // posInTarget = position counted along the layer's ranges one after another
                                                    // (as model.js passes it); the block restarts at each range, like on the lights; null = see-through
customColorAtLed(layer, led, ranges, tSec)          // same, by LED index
customFrameSegs(layer, ranges, frameIdx) → segs     // one frame's segments; every frame has the same count (padded with copies)
sendCustom(compiled) → Promise                      // one custom layer per build (throws otherwise): frame 0 via sendCompiled, then the
                                                    // frames as "⟳ Studio draft · NN" presets + a "⟳ Studio draft" playlist (slots reused;
                                                    // no write when nothing changed), started with ps
applyEffectToLayers(effectId, ids?)                 // kind custom on those layers (default: selected; none selected → a new layer)
EFFECTS_LIB: Effect[]                               // the studio's custom effects (server; direct mode: the controller's v2 ones)
installEffect(e, {play}), uninstallEffect(e)        // "play by itself": frame presets on the whole strip + playlist, recorded in installs[CID]
restorePaint(preset)                                // after applying a v3 preset: re-sends its paint layers' "i" colors
```
Presets hidden from Scenes/Playlists: v2 effects in the studio file, installs[CID]
of library effects, "⟳ Studio draft" presets, and a scene's `studio.frames`.
A scene with a custom layer is a playlist preset with `studio: { v: 3, layers, scene: true, frames }`
(listed under Scenes, not Playlists).

`stage.js` (ES module), `window.studioStage`:

```
studioStage = {
  ready: bool,
  selection() → number[]            // selected bulbs as LED indexes (sorted)
  setSelection(leds), clearSelection(), onSelection(fn) → unsub
  setTool("select" | "paint" | "erase" | "pan"), tool
  brush: "rrggbb"                   // paint color (the Paint look sets it too)
  pick({ title, onDone(ranges | null), initial? })   // "Pick bulbs" for a target: user selects bulbs, Done/Cancel
  flash(ranges)                     // briefly outline those LEDs (hovering a target chip, a layer row)
  view: "draft" | "live" | "split", setView(v), fit(), mode: "layout" | "strip", refresh(), reload()
}
```
The stage reads the build through `window.studioBuild` (`build.js`:
`getLayers`, `layers`, `count`, `colors(t)` (gamma applied), `onChange`,
`onLive`, `live`, `focusId`, `selIds`, `onSelect(fn)`, `lights`, `onLights`) and may call the
globals above directly by name.

### Effects library (server)

```
GET    /api/effects                → { effects: [Effect] }
POST   /api/effects                body Effect without id → 201 Effect
GET    /api/effects/:id            → Effect
PUT    /api/effects/:id            If-Match: "<updatedAt>" → 409 { error, updatedAt } when changed elsewhere
DELETE /api/effects/:id
Effect = { id: "e_xxxx", name, updatedAt,
  motion, colors: ["#rrggbb" | "off"], block, gap, step, time, pause, smooth, edited,
  frames: [{ cells: [colorIdx | -1], hold: seconds }],
  installs: { [controllerId]: { pl, frames: [presetIds], at } } }   // where it is installed as a standalone playlist
```
SSE `effects` (`{ id }` or `{ id, deleted }`). Max 500 effects, name 1–60
chars, frames ≤ 64, cells ≤ 64. Stored in `DATA_DIR/effects.json`.
Custom effects stored in a controller's `/wled-studio.json` (`store.effects`,
v2) are listed too with "Move to studio library" (keeps working where installed).

Scenes keep the build: a scene saved by the studio stores
`studio: { v: 3, layers: L }` inside its WLED preset object (WLED ignores
unknown keys), so loading the scene restores layers, targets and kinds;
older presets load through `layersFromSegs`.

## Ports used in development

| | |
|---|---|
| 8080 | studio server |
| 9101–9103 | virtual controllers |
| 9200 | mock Home Assistant |
| 16xxx/17xxx/18xxx/19xxx | reserved for individual agents' own test runs (layout/web/server/engine) |
