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
  shows.html       music shows (made on a timeline here, or xLights sequences), streamed over DDP
  timeline.html    a timeline show's editor (?s=<show id>)
  listen.html      "listen on your phone": the playing show's song, for visitors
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
  ddpPort?: 4048,          // optional: UDP port for show frames (DDP); missing = WLED's 4048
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
        | { type: "brightness", bri: 0..255 }
        | { type: "show", shows: ["sh_x", ...], loop: bool, until: "HH:MM" | null }   // play shows one after another
        | { type: "show-stop" },                                     // (show actions: controllers/devices are [])
  lastRun: null | { at: ISO, ok: bool, detail: "..." },
  lastSlot: ISO                // server-managed: last occurrence run (no double runs)
}]}

// settings.json   (the HA token is NEVER sent to the browser)
{ location: { lat, lon } | null, ha: { url, token } | null,
  colorSets: null | { holidays: ["christmas", ...], teams: ["nfl-den", ...] },  // catalog ids (www/js/colorsets/);
                               // null = never chosen → the app uses the US default holidays and no teams
  onboarded: true,             // the setup wizard was finished or its dashboard banner dismissed (missing = false)
  setupStep: null | "holidays", // the wizard step in progress (so a reload resumes it)
  shows: { sound: "browser" | "server",   // where a show's song plays (see "Shows")
           player: "auto" | "ffplay" | "mpg123", device: null | "hw:1,0", latencyMs: -5000..5000,
           power: [deviceIds],              // Home Assistant devices switched on with a show (FM transmitter, amp)
           powerOffSec: 60,                 // …and off this long after the last show
           station: null | "88.1 FM" }      // shown on the listen page; missing = these defaults
  music: { plex: null | { url, token } }   // your Plex server (GET: { url, tokenSet }; PUT without token keeps it)
}

// layouts.json
{ layouts: [ Layout ] }

// views.json   (the dashboard's Layout view: layouts placed together; see "Views" below)
{ views: [ View ] }

// effects.json (the studio's custom effects; see "Studio" below)
{ effects: [ Effect ] }

// shows.json (music shows; see "Shows" below). Files: DATA_DIR/shows/<id>.fseq, <id>.audio
{ shows: [ Show ] }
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

GET    /api/settings                       → { location, ha: { url, tokenSet: bool, ok?: bool }, colorSets, onboarded: bool, setupStep, shows }
PUT    /api/settings                       body { location?, ha?: { url, token? }, colorSets?, onboarded?: bool, setupStep?: string|null, shows?: {…} }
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

GET    /api/shows | POST /api/shows (body {name, kind?: "sequence"|"timeline", outputs?}) | GET | PATCH (name?, outputs?) | DELETE /api/shows/:id
POST   /api/shows/order                    body { ids: [every show id, in the new order] } → { shows }; 409 if the ids
                                    aren't exactly the shows (one changed meanwhile). The list's order is the playlist's
GET    /api/shows/:id/timeline | PUT       the timeline (≤ 4 MB JSON); PUT takes If-Match: "<updatedAt>" → 409 { error, updatedAt };
                                    409 for a sequence show. A playing show picks the change up at once
PUT    /api/shows/:id/sequence             raw .fseq body (≤ 1 GB, X-Filename: URI-encoded name) → Show; 400 if it isn't a sequence
PUT    /api/shows/:id/audio                raw audio body (Content-Type audio/*, ≤ 200 MB) → Show; 415 if not audio
GET    /api/shows/:id/audio                the song (Range requests: 206) | DELETE removes it
POST   /api/shows/:id/audio/catalog        body { trackId } → Show: the server downloads a song from the music catalog
                                    (see "Music catalog"); 409 license not allowed / no file, 502 download failed
GET    /api/stems                          → { ready, total, done, downloading, error, model: { sources, … }, assets: [{ name, size, cached, bytes }] }
POST   /api/stems/prepare                  start fetching the instrument separator's files (→ the same)
GET    /api/stems/assets/:name             one of them (fetched and checked first if needed; Range; immutable)
POST   /api/stems/jobs                     separate on the server: 16-bit planar PCM at 44.1 kHz (X-Sample-Rate, X-Channels, X-Bpm?, X-Offset-Ms?) → { id }
GET    /api/stems/jobs/:id                 → { state: waiting|loading|separating|listening|done|error|cancelled, done, total, etaMs, ahead?, assets?, result?, error? }
DELETE /api/stems/jobs/:id                 cancel it
GET    /api/music/sources                  → { sources: [{ id: plex|commons|archive|openverse, name, hint, configured? }] }
GET    /api/music/search?source=&q=&field=any|title|artist|album&page=   → { source, q, field, page, pages, tracks: [Track], artists?, albums? }
                                            (Plex: &artist=<key> or &album=<key> for their songs; 409 plex: not connected)
GET    /api/music/preview/plex:<key>       a Plex track streamed through the server (Range: 206)
POST   /api/music/plex/test                body { url?, token? } (default: the saved ones) → { ok, name?, version?, libraries?, error? }
POST   /api/shows/:id/play                 body { startMs?, loop? } → PlayerStatus (409: no sequence / no outputs)
POST   /api/shows/:id/test                 body { seconds?: 1-120 } → PlayerStatus (WLED's Rainbow across the outputs)
GET    /api/player                         → PlayerStatus
POST   /api/player/stop                    → PlayerStatus (also ends a list)
POST   /api/player/list                    body { shows: [ids], loop?, until?: "HH:MM" } → PlayerStatus: shows one after another
GET    /api/player/sound                   → { players: ["ffplay", "mpg123"] found on the server, custom: bool, playing, error }
POST   /api/player/sound-test              body { showId?, player? } → { ok, error?, player, song, show }: 5 s of a song from the server
POST   /api/player/sync-test           body { seconds?, bpm? } → PlayerStatus: the sync check (flashes on a click track)
GET    /api/listen                         → { state, name, showId, positionMs, durationMs, song: bool, songVersion, credit, next, until, upcoming, station, at }
                                            upcoming: the next scheduled show in 2 weeks { at, name, count } | null; until: a list's end time
GET    /api/listen/audio/:showId           the song, only while that show plays (or is next in the list); Range requests
                                    (see "Shows")

GET    /api/events                         Server-Sent Events (see below)
```

Status:
```js
{ id, online: bool, lastSeen: ISO|null, latencyMs, error: null|"...",
  info: null | { name, ver, leds: { count, maxseg }, ip, mac, arch },
  state: null | { on, bri, ps, pl },          // last known
  live: null | { mode: "DDP", source: "192.168.1.10" },   // realtime mode (info.live / lm / lip): showing streamed pixels
  outlet: null | { entity_id, state: "on"|"off"|"unavailable" },
  power: "on"|"off"|"booting"|"shutting-down"|"unknown" }
```

The server polls each controller's `/json/si` every 10 s (5 s for controllers
with an open page, i.e. an open `/c/:id/ws` or a proxied request in the last 30 s) — through the same per-controller queue — and HA outlets
every 30 s (outlet changes also arrive sooner through the live HA connection, see below).

SSE events (`event: <name>\ndata: <json>`): `status` (one Status),
`controllers` (full list after any change), `schedules`, `effects` (`{id}` or `{id, deleted}`),
`shows` (`{id}`, `{id, deleted}` or `{order: [ids]}`), `player` (PlayerStatus, on changes and every second while playing), `layouts`
(`{id}` changed), `views` (`{id, updatedAt}` or `{id, deleted}`), `log` (one entry), `device` / `devices` (Home Assistant
devices, see below), `hello` on connect, `ping` every 25 s.

### Controller proxy

`/c/:id/<anything>` → `http://<host>/<anything>` for the controller. This is
what `studio.html` uses as its `BASE` (`/c/<id>`), so every v1 call (json API,
`/presets.json`, `/upload`, `/glowsmith.json`, lock file) works unchanged.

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
`GET /<file>` for uploaded files, DDP on UDP (realtime mode like WLED: `info.live`,
`lm` "DDP", `lip`, the live view shows the streamed pixels, 2.5 s timeout,
`{"live": false}` ends it, `lor` ignores it; UDP port = the HTTP port's number, or
`ddpPort` option; `npm run dev` gives its controllers that `ddpPort`), `/ws` (state+info pushed on change, and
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
  state is per browser (`localStorage` `glowsmith:sidebar`; default collapsed
  under 1100 px wide).
- Pages: Dashboard (controller cards: status, outlet, power, brightness,
  live mini-strip, quick presets; a **Shows** card, `js/dashboard-shows.js`: what's
  playing with Stop, each show with Play, Play all in the playlist's order, "Play
  the song here", sharing the Shows page's localStorage keys) · Studio (per controller) · Layouts ·
  Schedules · Shows · Settings · Setup.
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
  (`glowsmith:theme`); an inline script in each page's `<head>` puts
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
`js/fx-meta.js` (effect groups, color modes, 🔒/2D, applying a color set:
shared with the timeline editor, on `globalThis.GLOWSMITH_FX`), `js/studio/core.js`
(requests queue, cache, lock, studio file, effect metadata), `model.js` (pure: layers, targets, compiling; also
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
Custom effects stored in a controller's `/glowsmith.json` (`store.effects`,
v2) are listed too with "Move to studio library" (keeps working where installed).

Scenes keep the build: a scene saved by the studio stores
`studio: { v: 3, layers: L }` inside its WLED preset object (WLED ignores
unknown keys), so loading the scene restores layers, targets and kinds;
older presets load through `layersFromSegs`.

## Shows (music light shows, `shows.html`, `timeline.html`, `lib/shows.js`, `lib/player.js`)

A show is either made in the app on a **timeline** (`kind: "timeline"`) or a
sequence made in xLights (`kind: "sequence"`, its `.fseq` file), plus,
optionally, its song. The server streams the show's frames to the controllers over **DDP**
(`lib/ddp.js`, UDP, WLED's port 4048, at most 480 RGB pixels per packet, PUSH
on a frame's last packet). WLED shows streamed pixels instead of its own effect
("realtime mode", `info.live`), and goes back to its effect 2.5 s after the last
packet, or at once on `{"live": false}`, which the player sends when it stops
(in the background: a stop answers at once, a hung controller doesn't hold it;
`app.close()` waits for the hand-backs, bounded).

```js
Show = { id: "sh_xxxxxx", name, kind: "sequence" | "timeline", updatedAt,   // kind missing = "sequence"
  outputs: [{ controllerId, channel: 1, leds: 150 }],     // controller LEDs 0..leds-1 ← channels channel..channel+leds*3-1
                                                         // (1-based, as xLights numbers them; RGB, 3 per LED);
                                                         // a timeline show uses controllerId + leds: one lane each
  timeline?: Timeline,                                   // kind "timeline" only
  sequence: null | { name, size, version: "2.0", frames, stepMs, channels, durationMs,
                     compression: "none"|"zlib"|"zstd", sparse, media: "song.mp3"|null, truncated, uploadedAt },
  audio: null | { name, type, size, uploadedAt,
                  credit?: { trackId, title, creator, source, license, licenseName, licenseUrl, landing, attribution } } }
                                                         // credit: a song from the music catalog (uploading a file drops it)
Timeline = { durationMs: 1000..1800000, bpm: null | 30..300, beatOffsetMs: 0..60000,   // the beat grid: offset + k·60000/bpm
  cues: [Cue] }                                          // ≤ 2000
Cue = { id: "q_xxxx", controllerId, at, dur,             // ms; dur ≥ 50, cut at the show's end
  name?, source?: { kind: "effect"|"scene", name },      // a scene: copied from one of the controller's presets
  state: { seg: [WLED segment, ...], bri? },              // ≤ 16 segments; only segment keys are kept (no presets, playlists…)
  bri: 0..255, beat: null | "pulse" | "flash", fadeIn, fadeOut }   // ms
PlayerStatus = { state: "idle", last: null | { showId, name, mode, endedAt, reason }, list, at }
             | { state: "starting"|"playing", mode: "show"|"test", showId, name, loop, positionMs, durationMs,
                 stepMs, frames, dropped, outputs: [{ controllerId, name, ip, port, leds, error }],
                 audio: null | { out: "server", player: "ffplay"|"mpg123"|…, error }, list, at }
list = null | { index, count, loop, untilAt: ISO | null, label, next: null | { showId, name } }
```

- **The page** is a playlist: one row per show (play, name, its song, kind,
  length, Edit for a timeline, a ⋯ menu), in the shows' stored order (drag a
  row, or Move up/down: `POST /api/shows/order`); **Play all** plays the shows
  that can play, in order, as a list (`POST /api/player/list`, **Repeat** per
  browser). A player bar sits at the bottom of the window. A show's name, song,
  sequence or timeline, and controllers & LEDs (start channels for a sequence)
  are in its **settings sheet** (the row's name, or ⋯ → Settings); name and
  controllers save with **Save**, files at once. **New show** makes a timeline
  show ("New show", "New show 2"…) and opens the editor, where its name, song
  and controllers are too (the Show panel / *Song & settings*). **Import from
  xLights** picks an `.fseq`, makes a sequence show named after it (deleted
  again if the file isn't a sequence) and opens its settings sheet for the song
  and start channels. The sheet and the editor share `www/js/show-settings.js`
  (the controllers table, *Find a free song*).
- `POST /api/shows` without `outputs` puts every controller whose LED count is
  known back to back from channel 1, in dashboard order. Deleting a controller
  drops its outputs.
- **FSEQ** (`lib/fseq.js`): v1 and v2; uncompressed, zlib or zstd blocks (zstd
  needs Node ≥ 22.15 / 23.8, `hasZstd`; the Docker image has it); sparse
  ranges; variable headers (`mf` = the song it was made for). Frames are read
  from the file as they play (one decompressed block kept), never all at once.
- **Player** (`lib/player.js`): one thing plays at a time. Play: resolve each
  output's controller to an IP once, power it on (`ensurePowered`, outlets
  included; status `starting`), then send frame `floor(elapsed / stepMs)` on a
  timer aimed at each frame's start (late frames are skipped and counted in
  `dropped`). An output that can't be reached gets `error` and the others play.
  End of the sequence: stop, or start over with `loop`. **Test outputs** renders
  WLED's Rainbow (fx 9) with the wasm engine over all outputs as one strip in
  channel order, so a wrong order or start channel shows as a break in the gradient.
- The song plays from the server (see "Sound from the server") or in a browser
  (Shows page, "Play the song here"; the editor; the listen page), following
  the server's position (`www/js/show-sync.js` `SongFollower`). The position
  readings are smoothed first (their offset from the page's clock over the last
  4 s, highest and lowest 3 left out; a jump of over 1 s starts over). Then:
  - **Web Audio** (`BufferFollower`, the usual way): the whole song decoded once
    and scheduled on the sound card's clock (`AudioBufferSourceNode.start(when,
    offset)`, `getOutputTimestamp()` for what's heard now), sample-exact. Once
    playing it isn't touched (no seeking or speed changes, which some browsers make
    audible: Safari cut in and out). Started again at the right place, crossfaded
    over 30 ms, only when the show jumps (over 1 s off) or the clocks have drifted
    (the last 4 s, trimmed, over 50 ms off: rare, as they differ by parts per
    million). On iPhones `navigator.audioSession.type = "playback"` lets it play
    with the silent switch on.
  - **An `<audio>` element** (`ElementFollower`) for songs over 60 MB or that Web
    Audio can't decode: jump when over 0.5 s off (at most every 3 s, waiting for
    it to sound again before judging, and jumping ahead by how long that takes,
    learned), otherwise 1.5-3 % faster/slower from 40 ms off until within 10 ms.
  A per-browser "song delay" (ms) shifts it.
- **Per-controller timing**: `settings.shows.delays: { controllerId: 0-500 }` (ms;
  one per controller, for every show): how late a controller shows what it's sent
  (Wi-Fi, WLED's buffering, long strings). The player sends its frames that much
  early: a timeline renders it at t + delay, a sequence sends frame n +
  round(delay / stepMs). Past the end it holds the last frame; in a loop on the
  server's clock it's already in the next lap. Read on every frame, so changes
  apply at once. **Sync check** (`POST /api/player/sync-test { seconds 5-120,
  bpm 40-240 }`, PlayerStatus `mode: "sync"`): every controller flashes white
  (80 ms) on each beat, each its delay early, with clicks on the same beats:
  from the server's sound output (`audio-out.js` `clickTrack`: an MPEG-1 Layer I
  file written without an encoder, so mpg123 plays it and the sound delay is
  measured as songs are heard) or from the browser that started it (a
  `SongFollower` on the server's clock). Sound & power → Timing sets the sound
  delay and each controller's delay while it runs.
- Scheduler actions keep working during a show: WLED applies them underneath,
  and they show once the show ends. The dashboard shows a "Live: DDP" chip while a
  controller is in realtime mode (from Status `live`; the player asks for a status
  poll 0.6 s after starting and stopping).
- Virtual controllers take DDP too (see "Virtual controllers").

### Timeline shows (`timeline.html`, `www/js/show-timeline.js`)

```js
Timeline = { durationMs, bpm, beatOffsetMs,
  groups: [{ id: "g_xxxx", name, controllerIds: [...] }],     // ≤ 16: lanes that play on several controllers
  sections: [{ id: "s_xxxx", at, name }],                     // ≤ 200 song markers, by time (a section runs to the next)
  energy: null | { stepMs: 50, level: base64, bass: base64, high: base64, song },   // the song's loudness / bass / treble, 1 byte per step
  downbeat: 0..3,                                             // which beat of the grid starts a bar
  hits: null | { kick: [ms], snare: [ms], hat: [ms], accent: [ms], song, source?: "stems",   // the song's hits (made by the editor)
                 vocal?, bassnote?, guitar?, piano?, other?: [ms] },              // note starts in the separated instruments
  stems: null | { stepMs: 50, level: { vocals?, drums?, bass?, guitar?, piano?, other?: base64 },   // each instrument's loudness
                  pitch: base64 | null, pitchRange: [lo, hi], model, song },   // the singer's MIDI note per step (0 = none)
  props: [{ id: "p_xxxx", name, controllerId, ranges: [[start, end], …], kind: "run" | "section", parent, layoutId }],   // ≤ 200, a snapshot
  cues: [Cue] }
Cue = { …, controllerId: controller id | prop id | group id | "all",
  beat: null | "pulse" | "flash" | "strobe" | "step" | "chase",
  beatOn?: "beat" | "half" | "bar" | "kick" | "snare" | "hat" | "vocal" | "bassnote" | "guitar" | "piano" | "other",
  react?: { to: "level" | "bass" | "treble" | "vocals" | "drums" | "bassline" | "guitar" | "piano" | "other",
            bri: 0-100, sx: 0-100, ix: 0-100, hue?: 0-100 },     // follow the music (amounts in %); hue: Color 1 from the singer's notes
  keys?: { bri?: [[ms into the cue, 0-255], …], sx?, ix?, col?: [[ms, [r, g, b]], …] },   // ≤ 64 each
  cset?: { name, colors: ["#rrggbb", …] } }      // the color set its colors came from (1-12 colors): another effect gets them too
```

- **Undo** keeps the editor's own changes only (cues, groups, props, sections,
  settings), not the song's analysis (energy, stems, notes, hits, chords: those
  stay current), about 40 MB of history at most; a timeline taken in from
  another window clears it (with a toast when there was some). *Try another*
  undoes the build only while it's still the last change, else it builds anew
  as its own step. Adding, pasting, repeating and building stop at
  `TL_LIMITS.cues`.
- **Props** (`www/js/show-props.js`, pure): the things a controller's lights
  are on. Every run of a layout and every named section on the show's
  controllers is a prop with its own lane under its controller (a section under
  the run that holds it, `parent`). `showProps({ layouts, outputs })` makes them
  (ranges cut to the controller's LEDs; ids `"p_"` + a hash of layout id and
  run/section id, stable across renames). The show keeps a copy (`tl.props`): it
  plays as made when layouts change, until *Update* (Show panel) takes them
  again and removes cues on props that are gone (undoable); a show without
  props takes them when opened, if there are layouts. Per LED the most specific
  cue wins: a section's > a run's > the controller's own > a group's > "all". A
  prop's look is drawn for its LEDs only (Glowsmith's looks get its LED count and
  house positions; WLED's run on an engine of its size, made the first time it's
  needed); its levels, fades, beat looks and keys apply to those LEDs. Groups may
  list props (played in the group's own order). Scenes can't go on a prop lane.
  `propInfo(props, positions)`: each prop's centre, extent, LED count and rough
  shape (`wide`, `tall`, `line`, `block`, at the house's proportions:
  `housePositions(…).aspect`). Props can be folded away per controller
  (`glowsmith:propsShut:<showId>`).
- **Lanes**: "All controllers" (`"all"`), each group, then each controller with its props under it.
  On a controller its own cue wins over a group cue; within each, the cue
  that started last wins where cues overlap. Gaps are dark. A scene (a
  controller's preset) can't go on a group lane.
- **Rendering** is one module for both sides: `LaneRenderer` (one wasm engine
  per controller; `order` = the show's controllers, for "all" and the chase)
  applies the cue under the playhead with WLED's own `deserializeState` (every
  segment reset to Solid first, and the PRNG seeded from the cue id, so a cue
  always starts the same way), renders at the show's clock, then applies
  `cueLevels`: brightness (a `bri` key track replaces `bri`), fades, the beat
  look, on the events `beatOn` picks (`lastEvent`: the grid's beats, half
  beats or bars, bars from `downbeat`; or `tl.hits.kick / snare / hat`) —
  *pulse*: dims between events; *flash*: white on each; *strobe*: on for 70 ms
  (40 ms on half beats and hi-hats); *step*: the lit colors rotate one per
  event; *chase*: on a group lane, event *k* lights member *k mod n*, the rest
  at 6 % — and
  *react*: brightness × ((1 − a) + a·e), speed/intensity moved toward 255·e,
  e = the song's loudness or bass at t (`energyAt`, from `tl.energy`). Speed,
  intensity and Color 1 that change during a cue (keys, react, step) are sent
  to the engine as a segment patch only when they change. The player streams
  at 40 fps (`TL_STEP_MS` 25); the editor's preview uses the same module.
- **Editor**: cues dragged/stretched (also several at once, and up/down lanes)
  with snapping to the beat grid (Alt: free); a box on an empty spot selects;
  ←/→ move a beat (⇧ a bar), ↑/↓ a lane; R repeats the selection N times every
  N bars; double-click / N to add; ⌘D/⌘C/⌘V (paste goes to the lane clicked
  last); undo/redo (200 steps). Groups: *+ Group* (name + controllers), the
  group's head edits or deletes it. Sections: a row under the ruler (find,
  M / double-click to add, drag a left edge, click for the section panel: rename,
  select / copy its cues, paste at its start, auto-build just it). The
  inspector: the look (`timeline-fxpicker.js`: the **Forge's effect picker** as a
  dialog: its groups from `js/fx-meta.js`, search, "Hide 🔒 fixed-color
  effects", a picture per effect of how it moves, i.e. 30 LEDs over 22 frames
  rendered by one small engine with the cue's colors and palette, a few per
  animation frame; ★ favorites: the Forge's `favFx` read from the show's
  controllers' `/glowsmith.json` plus this browser's stars and un-stars,
  `glowsmith:fxFavorites` / `glowsmith:fxUnfavorites`; Saved looks,
  `glowsmith:looks`; 2D-only and sound-reactive effects aren't offered,
  `stripEffect`), colors and the **Forge's color sets** (Everyday, the holidays
  and teams of Settings → Color sets, ★ My sets from the controllers'
  `/glowsmith.json`, WLED's palettes: `applySet` fills the effect's color slots,
  or all three and a palette made of them for a palette effect; the cue keeps
  `cset: { name, colors }`, so another effect gets the same colors; a color
  changed by hand or a palette picked drops it), the effect's sliders from
  `fxdata`, or a scene; brightness; the beat look; follow the music; keyframes
  (pick a value, *Key at the playhead*, edit in the list or drag the points on
  the cue); fades. With nothing selected (or *Song & settings*): the show's
  name, its song (find a free one, upload, remove), auto-build, length, beats,
  sections, controllers & LEDs (saved with their own button), delete. Saves
  the timeline by itself 0.7 s after a change (If-Match); a 409 offers to load
  the other version. A change to the show's other parts (song, controllers,
  name; here or elsewhere) isn't a conflict: when the server's timeline is still
  the one the editor's copy is based on, the editor takes the new `updatedAt`.
- **The song** (`www/js/beats.js`), decoded with Web Audio: the waveform; the
  beats (an onset envelope of rises in loudness overall and below 150 Hz,
  autocorrelated over 60-200 BPM weighted toward 120, then the period ±1.5 %
  and phase that collect the most onset strength; confidence < 0.25 → "set the
  BPM by hand" or *Tap tempo*: soft songs without drums often have no beat a
  grid can follow); the loudness `energyCurve` (RMS per 50 ms on a log scale,
  5th-98th percentile → 0-255, fast attack, 150 ms release; also below 150 Hz
  for the bass), saved into `tl.energy` because the server can't decode songs;
  `findHits`: per band (below 150 Hz, 250 Hz-2 kHz, above 6 kHz, two-pole
  filters) the rise in log energy per 10 ms; on the beat grid, a beat is a kick
  / snare when its band rises ≥ 1.8× the band's local background between the
  beats (the 16ths, over ~2 bars each side) and leads the other band (measured
  against each band's typical strength on the beats: a kick may come with a
  note, a snare must lead in the mids); hi-hats likewise on the eighths. Accents:
  strong hits after which the next second is clearly louder than the 2 s before
  (the strongest, ≥ 2 s apart, ~1 per 30 s). `findDownbeat`: the grid phase with
  the most kicks on its 1st (and, half as much, 3rd) beat. Found again when the
  grid changes (`hits.song` keys the song and grid). And `findSections`: 4-bar
  blocks (8 s without a beat grid; from the downbeat), a new section
  where a block's loudness jumps by > 0.1 (≥ 2 blocks apart), named by loudness
  against the rest (Intro, Verse, Build, Chorus, Break, Outro).
- **Glowsmith's own effects** (`www/js/music-fx.js`): a cue's look is WLED's
  (`state.seg`) or Glowsmith's (`state.gs`), drawn by code from the song at show
  time, pure (a seek or loop looks the same), by the same `LaneRenderer` on the
  server and in the preview: `notes` (each note of an instrument a spot placed by
  pitch, attack/hold/release), `hits` (fill/sparkle/ripple/chase on drum hits,
  note starts or the beat), `level`, `sweep` and `wave` (on the beat grid),
  `glow`, `chord` (colors from `tl.chords`), `sparkle`, and `stack` (≤ 4 layers,
  brightest wins). Events are drawn `LEAD_MS` (25) early so the attack lands on
  the note. Axes: the strip, or `x` / `y` / `radial` across the house
  (`www/js/house-map.js`: LED positions from the layouts as placed in the view
  `main`, 0-1 over the show's lights; LEDs in no layout get a slice in show
  order; the player gets them from `positions(outputs)`), or `group`. The song
  data: `tl.notes` (per instrument `[[ms, midi, durMs]]`: each note start at the
  pitch it settles on, `notesFrom` + `findPitch` on the separated track) and
  `tl.chords` (`findChords`: per-beat chroma from Goertzel filters on MIDI
  40-88, matched to 24 triads, held ≥ 2 beats). In the editor the effect dialog
  lists them first under "Music effects" (pictures from `renderMusicFx` playing a
  made-up `DEMO_SONG` in the cue's colors); for a music look the inspector
  (`gsPanel` / `gsControls` / `bindMusicPanel`) shows what it plays (sources the
  song doesn't have yet disabled, with why, and "Separate the instruments" right
  there), its style, its axis, its sliders, up to 8 colors or a color set, and
  layers as collapsible cards (reorder, remove, ≤ 4).
- **Auto-build, the Director** (`www/js/show-autobuild.js`, pure, seeded: *Try
  another* = undo + the next seed): `autoBuild({ tl, outputs, positions, options,
  sets, from, to })` produces a show of Glowsmith's own effects on the show's
  props (each run and section; a controller without props is one). It reads the
  music as features: rhythm (kick, snare, hats), bass line, lead melody (the
  vocals' notes, else the busiest melodic instrument), a second line, chords and
  loudness; from the separated instruments when there are any, else the mix. It
  casts slot by slot (4 bars; 8 or 2 by *Movement*; split at a vocal entrance):
  one prop, or a mirrored pair (similar height and size, opposite sides), has
  the spotlight and plays the lead; the spotlight never stays two slots in a row
  and goes to the prop whose turn it is, far from the last one, big props for
  loud parts and small for quiet. Other props carry the drums, the bass or a
  second line. Quiet parts light 1-3 props (*Intensity*), the rest dark; loud
  parts light everything over a dim chord-colored floor on each controller's
  lane. A run and its own sections are never cast together. Before a drop the
  "all" lane sweeps across the house every 4, 2, 1 beats, brighter; the beat
  before it is dark; the drop opens with a radial impact. A drum fill into a new
  section sweeps across the house on every beat. Sections alike in chords,
  loudness, instruments and name (`groupSections`) echo the first one's casting
  and grow each time (more props, an accent layer, a sweep). Options
  (`PRODUCE_OPTIONS`): Intensity (Calm / Balanced / Wild), Movement (Steady /
  Lively / Restless), Colors (from the song: a palette family per seed, cool
  quiet parts, warm verses, bright choruses, floors following the chords; or my
  color sets: only their colors, sections taking turns, `cset` kept). The
  editor's *Produce the show* dialog (options per show in
  `glowsmith:produce:<id>`, sets in `glowsmith:buildSets:<id>`, chosen with the
  color-set dialog's multi-select mode) separates the song first when needed (and
  goes on from the mix if it can't), scopes the song or one section, and replaces
  the cues there on every lane or keeps yours, skipping new cues that would light
  the same LEDs. `test/studio/show-quality.js` measures a show from its rendered
  pixels: notes and hits that light up, loudness correlation, rests, alike
  repeats, per-prop dark/lit, and the spotlight (moves per minute, props
  featured, longest hold).
- **Preview** (strips, or **House**: the dashboard's Layout view itself,
  `createLayoutView(el, { frames: "external" })` in `www/js/layout-view.js`: the
  same arrangement (view `main`), card, labels and Edit, and its ~30 fps redraw
  cap, lit by `setFrame` from the preview instead of the controllers' live
  streams; the legend says which controllers are in the show) plays the song in
  the browser and renders at its clock. **On the lights** saves, then plays from the playhead on the server
  (`POST play {startMs}`); the playhead and preview follow the server, the
  song follows with `SongFollower`, and saved changes reach the lights at once
  (`player.updateTimeline`).

### Instruments (`www/js/stems.js`, `www/js/stems-analysis.js`, `server/lib/stems*.js`)

A song is split into its instruments in the browser when it can, otherwise on
the Glowsmith server, and only what the lights
follow is kept with the show (`tl.stems`, the instrument hits in `tl.hits`):
the separated audio isn't stored.

- **The model**: htdemucs_6s (Hybrid Transformer Demucs v4; drums, bass,
  other, vocals, guitar, piano; MIT) as ONNX
  (`kramp/htdemucs-6s-webgpu-onnx`: StemSplitio's export with the iSTFT's
  `ConstantOfShape` folded to a `Constant`, so ONNX Runtime Web's WebGPU backend
  can run it; the 4-source single-file export can't). Input `mix [1, 2, 343980]`
  (7.8 s at 44.1 kHz), output `stems [1, 6, 2, 343980]`.
- **The files**: the server fetches the model (~272 MB) and ONNX Runtime Web
  1.31.1's WebGPU build (`ort.webgpu.min.mjs` + the `asyncify` WebAssembly it
  loads) and its plain WebAssembly build (`ort.wasm.min.mjs` +
  `ort-wasm-simd-threaded.mjs/.wasm`, for the server) from pinned URLs (a Hugging Face commit, an npm version) once, checks
  each SHA-256 and size, keeps them in `DATA_DIR/stems-cache` and serves them
  (`GET /api/stems/assets/:name`, cached a year); `POST /api/stems/prepare`
  starts it, `GET /api/stems` reports bytes and errors. Concurrent requests
  share one download; a mismatch is refused and not kept.
- **Separating** (`separateSong` in `stems-analysis.js`, the same in both
  places): the song at 44.1 kHz stereo, run in 7.8 s windows overlapping by a
  quarter (linear crossfades, overlap-added), each instrument mixed to mono as
  it comes (drums at 22.05 kHz, the rest at 11.025 kHz). Where (`where()`):
  - **here**, on the graphics chip (WebGPU: ~9× real time on an Apple M-series
    GPU, ~40 s a 4-minute song), when the page is a secure context (https, or
    localhost), the browser has WebGPU and isn't Safari (it takes ~2 GB; Safari
    reloads a tab long before that).
  - **on the server** otherwise (`server/lib/stems-jobs.js`): the browser decodes
    the song and sends it as 16-bit planar PCM (`POST /api/stems/jobs`, headers
    `X-Sample-Rate: 44100`, `X-Channels`, `X-Bpm`, `X-Offset-Ms`), then polls
    the job each second. One song at a time (up to 4 waiting), each in a worker
    thread (`stems-worker.js`: ONNX Runtime's WebAssembly backend on
    min(8, cores − 1) threads, the model given as bytes) that ends after the
    song, so its ~3 GB (peak RSS) goes back. A 4-minute song takes ~95 s on 8
    threads of a recent desktop CPU. It runs `analyze` there too and only that
    comes back (kept 10 minutes). Servers with under 3.5 GB of memory refuse
    (507; `GET /api/stems` → `serverUnable`). Cancelling in the editor ends the
    worker. `localStorage["glowsmith:stems-on"] = "server" | "here"` overrides.
- **Bring your own** (`decodeStemFiles`): tracks separated elsewhere (Ultimate
  Vocal Remover, Moises, DAWs), recognised by file name.
- **Listening** (`analyze`, `www/js/beats.js`): each instrument's loudness
  (`stemLevel`: dB against the song's loud level; an instrument whose loud level
  is 30 dB under the song's isn't there), its note starts (`findOnsets`: rises
  in log energy, local-median threshold), the drum hits from the drum track
  alone (`findHits` on the beat grid: much cleaner than the mix), and the
  singer's notes (`findPitch`: YIN on the vocals at ~11 kHz, 80-1000 Hz, MIDI
  per 50 ms; `pitchRange` = 5th-95th percentile). A different song clears them.
- **On the lights**: `react.to` an instrument (`energyAt` reads
  `tl.stems.level`), `react.hue`: Color 1 from the singer's note across their
  range (red low … violet high, `hueColor`, held ~0.5 s through gaps), and beat
  looks on an instrument's notes (`beatOn`). The editor draws each instrument's
  loudness under the waveform.
- **Auto-build, Band** (`suggestParts`, `bandBuild`): each controller plays an
  instrument (suggested by size: the biggest sings, then the loudest melody
  instrument, the bass, the drums); per phrase the vocals light with the voice,
  colored by its notes (flashes on sung notes when it's loud), the bass pulses on
  its notes a color per bar, melody instruments follow their loudness and speed,
  the drums take the synced feel's kick flashes and wipes; all of them join for
  the build into a drop (a chase), its white impact and the song's accents.

### Show lists and schedules

`player.playList(ids, { loop, untilAt, label })` plays shows one after another
with a 1 s gap (no `{"live": false}` in between, so the lights don't flash
their own effect), skipping shows that can't play; `until` stops the list at
that local time (the next time it's HH:MM). A manual Play/Stop/Test ends the
list. Schedules: `{ type: "show", shows, loop, until }` and `{ type: "show-stop" }`
(they need no controllers: each show plays on its own outputs). Deleting a
show removes it from schedules.

### Sound from the server (`lib/audio-out.js`) and show power

With `settings.shows.sound = "server"` the player starts the song with an
external program when a show starts (and again on each loop), seeking to the
start position, and stops it with the show: **ffplay** (from ffmpeg; every
format) or **mpg123** (MP3; seeking by frames from the file's sample rate),
whichever is installed ("auto" prefers ffplay); `device` picks an ALSA device.
The program is spawned without a shell, with fixed arguments; a different
command can only come from the environment, `GLOWSMITH_AUDIO_CMD="prog args
{file} {start}"` (`{start}` seconds, `{startMs}`, `{device}`), never from the
API. `latencyMs` > 0 holds the lights that long after the song starts (the
sound card, the transmitter); < 0 holds the song. If the song can't play, the
lights still play and PlayerStatus `audio.error` says why. The Docker image
has mpg123 (`--build-arg FFMPEG=1` adds ffmpeg); the container needs the
sound device (`devices: /dev/snd`).

`settings.shows.power`: Home Assistant devices (e.g. the FM transmitter's
smart plug) switched on when anything starts playing and off `powerOffSec`
after the player goes idle (not between the shows of a list).

### Music catalog (`lib/music.js`)

**Find a song** (a show's settings sheet, or *Song & settings* in the editor;
`www/js/show-settings.js`) has four sources: your Plex first (chosen when it's
connected), then Commons. Nothing is suggested: an empty search finds nothing
and asks nobody. A search is by anything, a song's title, an artist, or (Plex)
an album; a result's artist and album are links (Plex: open them; elsewhere: a
search by that field). A track id is `"<source>:<key>"`;
adding one (`POST /api/shows/:id/audio/catalog`) looks it up again at its
source (never trusting the browser's URL or license) and downloads it (≤ 200
MB, not text/HTML; https for public sources) into the show's song, with its
`credit`. Searches are cached 10 min.

- **Wikimedia Commons** (`commons.wikimedia.org/w/api.php`, search in the File
  namespace, `filetype:audio`; a title as `intitle:"…"`, an artist as a phrase
  anywhere on the file's page): the license from `extmetadata`, the MP3 Commons
  makes of Ogg/Opus/WAV files when there is one (the server's sound player and
  Safari need it), the performers from "Performance:" in the artist; no MIDI,
  no pronunciation clips, ≥ 40 s.
- **Internet Archive** (`advancedsearch.php`, then each item's `metadata`):
  `title:(…)` / `creator:(…)` for a field; only what's surely free, because uploaders' own license labels are too often
  wrong: the US military bands' uploads, and 78 rpm records from 1925 or before
  (recording and song public domain in the US; the year moves with the Music
  Modernization Act). An explicit NC/ND label is respected; one track per title
  per item (a 78's page has several transfers).
- **Community**: Openverse (mostly Jamendo uploads; `title=` / `creator=` for a field), ranked last.
- **Your Plex**: your Plex Media Server (`settings.music.plex = { url, token }`,
  Settings → Music; the token never leaves the server): `/hubs/search` (tracks,
  artists and albums; a field keeps the tracks whose title / artist / album has
  the words), an artist's songs (`/library/metadata/:key/allLeaves`), an album's
  (`…/children`),
  `/library/metadata/:key` and the part's file; previews stream through
  `GET /api/music/preview/plex::key` (Range passes through). Your own music: no
  license check, the credit is just its name and artist.

Free sources offer only licenses that allow playing in public without asking:
CC0, public domain, CC BY, CC BY-SA (not NC or ND). The listen page shows a
song's credit (CC BY asks for it; for your own music just its name). `owned`
is a hint by title for covers of Christmas songs still under copyright (e.g.
"Jingle Bell Rock"): the finder warns and asks before using one. Requests carry
the User-Agent `Glowsmith (WLED light shows; <repo URL>)` as Wikimedia asks.
Tests use a fake world (`server/test/music-fakes.js`: Commons, the Archive,
Openverse and a Plex server), also in the e2e server.

### Requests from other sites (`lib/app.js`)

Glowsmith has no login, so the main port refuses what a web page elsewhere
could make a LAN user's browser do: a Host that isn't an IP, `localhost`, a
one-word name, `*.local/.lan/.home/.home.arpa/.internal/.ts.net` or in
`ALLOWED_HOSTS` gets 421 (DNS rebinding); POST/PUT/PATCH/DELETE with
`Sec-Fetch-Site: cross-site` or an `Origin` other than the Host get 403, as do
cross-site non-navigation GETs to `/c/*` (WLED changes state with GETs) and
WebSocket upgrades from other origins; state-changing `/api` requests with a body
must say `application/json` (or the upload's own type), so other sites can't
send them without a preflight (415 otherwise). Saved Plex / Home Assistant
tokens are only sent to the saved address: testing or saving another address
needs the token again. Plex requests never follow redirects and stay on the
configured origin; catalog downloads follow at most 5 redirects, each HTTPS to
the source's own hosts, never to private addresses.

### Listen page (`listen.html`, `js/listen.js`)

For visitors' phones: polls `GET /api/listen` every second (no SSE, no
controller details) and plays `GET /api/listen/audio/:show` (only the song
that's playing) in step with the show, using its round-trip time and the
same `SongFollower`; a per-phone delay (±50 ms steps) for Bluetooth speakers.
Between shows it says when the next scheduled one starts (`upcoming`: the next
occurrence of an enabled schedule that plays shows, in the visitor's words:
"in 12 minutes", "tonight at 6:00 PM", "Friday at 5:30 PM"), or that none is
scheduled; while a list plays, what's next and until when.

**The listen port** (`LISTEN_PORT` / `createApp({ listenPort })`, `handleListen`
in `lib/app.js`): a second HTTP server with the listen page alone, for a tunnel
(Cloudflare Tunnel, Tailscale Funnel: `docker-compose.yml` profiles `cloudflare` /
`tailscale`) or a proxy to publish. An allow-list: `/` and `/listen.html`, the
files it loads (`js/listen.js`, `js/show-sync.js`, four CSS files, fonts, icons),
`GET`/`HEAD /api/listen` and `/api/listen/audio/:show`; everything else 404, other
methods 405 (paths are matched after URL parsing, so `..` and encodings can't
reach other files). Headers: a strict CSP (`default-src 'self'`, the inline
theme script by its SHA-256, `frame-ancestors 'none'`), `nosniff`,
`no-referrer`. At most 64 songs downloading at once (503 after), 4 per visitor
(`clientOf`: the socket's address; behind a proxy on this network the last
`X-Forwarded-For` entry, or `cf-connecting-ip` only with `LISTEN_PROXY=cloudflare`,
since any visitor can send that header through another proxy); 256 connections
(`LISTEN_MAX_CONNECTIONS`), headers within 20 s, 30 s idle.
Shows the FM station if set, and the song's credit (catalog songs). To open it to visitors outside your network,
put a reverse proxy in front that passes only `/listen.html`, `/js/listen.js`,
`/js/show-sync.js`, `/css/`, `/anvil.svg`, `/favicon*` and `/api/listen` (GET);
the rest of the app has no login and must stay private.

## Ports used in development

| | |
|---|---|
| 8080 | studio server |
| 9101–9103 | virtual controllers |
| 9200 | mock Home Assistant |
| 16xxx/17xxx/18xxx/19xxx | reserved for individual agents' own test runs (layout/web/server/engine) |
