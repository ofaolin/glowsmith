# Glowsmith for WLED

One web app for every [WLED](https://kno.wled.ge) controller in the house: build layered scenes, preview
them with WLED's **real effect code** running in the browser, run **schedules** on the server (they work with
every browser closed), switch the **smart outlets** that power your controllers through Home Assistant, and
draw a **layout** of your lights (roofline, tree, windows, matrix…) to watch them live on one picture.

It's a single Node.js process with no npm dependencies, serving the app, a small JSON API, a careful
proxy to each controller and the scheduler. Phones are first-class: it installs to the home screen and works
at 360 px wide.

## Screenshots

*(to be added)*

- Dashboard with the Layout view (all your layouts on one canvas, every controller live; arrange and save it)
- Forge: layers, the draft on the drawn shape, the layer editor, painting bulbs
- Layout designer (drawing a roofline over a photo, sections)
- Schedules with the 7-day timeline
- Settings: controllers and Home Assistant outlets
- Phone: dashboard and the Forge

## Quick start

```bash
docker run -d --name glowsmith --restart unless-stopped \
  -p 8080:80 \
  -e TZ=America/New_York \
  -v glowsmith-data:/data \
  ghcr.io/ofaolin/glowsmith:latest
```

Open `http://<docker host>:8080/`. The first visit starts a short **setup**: add your controllers (found on the
network, or by address), optionally connect Home Assistant and pick each controller's smart outlet, set your
location for sunrise/sunset schedules, then choose which holidays (the common US ones are preselected; there are
70+ from many traditions) and which sports teams (NFL, NBA, WNBA, MLB, NHL, MLS, NWSL, college, Premier League and
more) get ready-made color sets in the Forge. Change any of it later in Settings (*Color sets*, *Run setup again*).
Give each controller a DHCP reservation so its address doesn't change.
Images are published for `amd64`, `arm64` and `arm/v7` (Raspberry Pi).

Everything Glowsmith keeps — controllers, schedules, layouts, settings — is in `/data` (JSON files, written
atomically), so keep that volume. The container runs as the unprivileged `node` user (uid 1000); a bind-mounted
folder must be writable by it (`chown 1000:1000 <folder>`).

### Docker Compose

[`docker-compose.yml`](docker-compose.yml):

```yaml
services:
  glowsmith:
    image: ghcr.io/ofaolin/glowsmith:latest
    restart: unless-stopped
    environment:
      TZ: America/New_York
    ports:
      - "8080:80"
    volumes:
      - glowsmith-data:/data
volumes:
  glowsmith-data:
```

`docker compose up -d`. To build the image yourself, use `build: .` instead of `image:`.

**Finding controllers** (mDNS, `_wled._tcp`) only works when the container is on the host network:
`network_mode: host`, drop `ports:` and set `PORT` (e.g. `PORT: 8080`). Adding controllers by address works
either way.

### Environment variables

| Variable | Default | |
|---|---|---|
| `PORT` | `80` in the container (`8080` otherwise) | HTTP port to listen on |
| `DATA_DIR` | `/data` in the container (`./data` otherwise) | where the JSON files are kept |
| `TZ` | system / UTC | time zone schedules run in, e.g. `America/New_York` |
| `WLED_HOST` | — | optional, v1 compatibility: on first start with no controllers, adds one named "WLED" at this address |
| `HA_URL`, `HA_TOKEN` | — | optional: Home Assistant URL and long-lived token, used when no Home Assistant settings are saved yet |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

## Home Assistant outlets

A controller can sit behind a smart plug. Glowsmith then turns the plug on before it uses the controller and off
after, so a schedule like "on at sunset, off at 11 pm" really cuts the power.

1. In Home Assistant, open your profile → **Security** → **Long-lived access tokens** → *Create token*.
2. In Glowsmith, **Settings → Home Assistant**: the URL (e.g. `http://homeassistant.local:8123`) and the token,
   then *Test connection*. The token stays on the server; it is never sent back to the browser.
3. Edit a controller and pick its **outlet**: any `switch.*`, `light.*` or `input_boolean.*` entity.
   - **Boot wait** (default 30 s): how long to wait after switching the outlet on for WLED to answer.
   - **Off delay** (default 5 s): after telling WLED to turn off (so it fades), how long to wait before
     cutting the power.

Turning a controller **on** switches the outlet on, waits until WLED answers (up to the boot wait), then turns the
lights on. Turning it **off** turns the lights off, waits the off delay, then switches the outlet off. While the
outlet is off the controller shows as *Powered off* and Glowsmith doesn't wait on it. Controllers without an
outlet just get WLED's own on/off.

## Using it

- **Dashboard** — a card per controller: status, outlet, power, brightness, a live mini strip and quick
  scenes, plus *All on* / *All off*, what's coming up and recent activity. If you've drawn layouts, the
  **Layout view** at the top shows them together on one blueprint canvas with every controller live. *Edit*
  turns it into a canvas you arrange: drag layouts to move them, drag a corner to resize, the round handle to
  rotate (Shift snaps to 15°), change the stacking order, hide a layout's background, add or remove layouts,
  undo; *Save* keeps the arrangement on the server for every device (works with touch: drag, pinch to zoom).
- **Forge** (per controller, *Open the Forge*; `studio.html`) — a full-screen workspace for designing what the lights do:
  - **Layers** (left): each layer covers a *target* — named sections and whole runs from your layouts (they stay
    linked: change a section in Layouts and the layer follows), typed LED ranges, or bulbs picked on the drawing,
    in any mix. Higher layers paint over lower ones; drag ⠿ to reorder. Select several (checkboxes, Shift / ⌘)
    to edit them together, turn them on or off, duplicate or delete them. *+ Layer* makes one layer per section
    in one click.
  - **The stage** (center): your draft on the drawn shape of every layout that uses the controller (or a strip of
    LEDs when there's no layout). Select bulbs by clicking, box or lasso and make a layer from them, add them to
    a layer, paint them a color or give them an effect; or pick *Paint* and paint bulbs one by one. *Draft*,
    *Live* or *Both*; *Animate* plays the effects with WLED's own effect code (see *Engine* below).
  - **The layer editor** (right): the layer's name, what it covers, and its look — an **Effect** (with colors,
    palette, sliders and spacing), a repeating **Pattern** of colors (with holiday, team and your own color
    sets), **Paint** (per-bulb colors) or a **Custom** frame-by-frame effect.
  - Your build is a draft until you *Send to lights* (or turn on *Auto-send*); *Review* shows what changed.
    The **Library** holds your **Scenes** and **Playlists** (ordinary WLED presets, so they also work from
    WLED's UI and Home Assistant; a scene keeps its layers) and your **custom effects**, which are kept by the
    Glowsmith — not on the controller — until you put one on the lights to play by itself.
  - WLED runs each layer as one or more segments (up to 32 on an ESP32); the counter in the Layers panel shows
    how many your build needs.
- **Layouts** — draw the physical shape of your lights over a photo of the house (or from a template: roofline,
  tree, window, arch, straight run, 16×16 matrix), set how many LEDs each run has and which controller and LED
  index it starts at, split them into named **sections**, and watch them **Live** or as a **Preview**. A
  controller's lights are numbered across all your layouts (e.g. a front view and a side view of the house): a
  new run starts at the next free LED, totals add up per controller, and runs that reuse the same LEDs are
  flagged. Make a section from a run in one click, split a run into several, lasso bulbs or type ranges; the
  *All* tab lists every run and section of every layout. Sections can be applied to a controller as WLED
  segments. A layout can span several controllers.
- **Schedules** — at a time or at sunrise/sunset with an offset, on chosen days, optionally only between two
  dates (e.g. Nov 15 – Jan 10, wrapping the new year). Actions: power on/off (with the outlet), a preset or
  playlist, brightness, or any WLED state. They run on the server, in `TZ`; sunrise/sunset needs your location
  (Settings → Location). Missed runs older than 2 minutes are skipped after a restart, and nothing runs twice.
- **Settings** — controllers (add, reorder, edit, outlet), Home Assistant, location, about.

**On a phone:** Safari → Share → *Add to Home Screen* (or *Install* in Chrome). It opens full-screen with its own
pixel-art icon.

### Multiple controllers and several people at once

The server talks to each controller **one request at a time** (an ESP32 turns away overlapping requests), with
no idle connections and timeouts on requests that hang; offline controllers fail fast instead of stalling the
page. It polls each controller's status every 10 s and pushes changes to every open page over Server-Sent Events.

WLED sends its live view to one device at a time: a page opens at most one live connection per controller
(the dashboard's cards and Layout view share it), others show "watched elsewhere" with *Watch here*, and the
live view is dropped while a page is hidden or scrolled away.

Forge writes (scenes, playlists, custom effects, favorites) take a short lock on the controller
(`/glowsmith.lock`), re-read the latest file and write it back in one upload, so two people saving at once take
turns instead of undoing each other. A copy of the previous `presets.json` is kept as
`/glowsmith-presets-backup.json`.

## Upgrading from the old name (3.0)

Glowsmith used to be called WLED Studio. Most of the move happens by itself:

- **Controllers:** Glowsmith reads each controller's old studio file once (favorites, folders, color sets, custom
  effects) and saves it as `/glowsmith.json` from then on. Scenes and playlists are WLED presets and don't change.
- **Browsers:** themes, drafts and other per-browser settings move to the new names the first time a page opens.
- **Docker:** the image is now `ghcr.io/ofaolin/glowsmith`. The old `ghcr.io/ofaolin/wled-studio` still gets
  every update for now (it shows a notice asking you to switch), but will stop. To switch, change **only the
  image line** and pull again; keep your volume line as it is, and your controllers, schedules and layouts stay:

  ```yaml
  services:
    wled-studio:                                  # the service/container names can stay too
      image: ghcr.io/ofaolin/glowsmith:latest     # was ghcr.io/ofaolin/wled-studio:latest
      volumes:
        - wled-studio-data:/data                  # unchanged
  ```

  then `docker compose pull && docker compose up -d`. With `docker run`, use the new image with the same
  `-v wled-studio-data:/data`.

  To move to the new names as well (`glowsmith-data`, as in this repo's `docker-compose.yml`), copy the volume
  once first, since Docker can't rename one:

  ```sh
  docker volume create glowsmith-data
  docker run --rm -v wled-studio-data:/from -v glowsmith-data:/to alpine cp -a /from/. /to/
  ```

  (Compose prefixes volume names with the project, e.g. `wled-studio_wled-studio-data`: `docker volume ls` shows
  yours.)

## Upgrading from v1

v1 was a single page behind Caddy, pointed at one controller with `WLED_HOST`. v2 replaces the Caddy image:

- Keep `-e WLED_HOST=…` on the first start and that controller is added as "WLED" (rename it in Settings); after
  that the variable is ignored. Or leave it out and add controllers in the app.
- **Add a `/data` volume** — v1 had no state on the server, v2 does.
- Everything v1 stored on the controller is still used as-is: scenes and playlists (WLED presets), custom
  effects, favorites, color sets and folders in `/glowsmith.json`.
- Old bookmarks to `/studio/` redirect to the dashboard. In v1 the rest of the port was WLED's own UI; in v2 use
  each card's *WLED UI* link, which opens the controller directly.
- `studio.html?host=<controller address>` still runs the Forge straight against a controller without the
  server (the browser must be able to reach it).

## Development

Node 20 or newer, no `npm install` needed.

```bash
npm run dev      # 4 virtual controllers (9101-9104, like Gledopto GL-C-015WL-D boards) + mock Home Assistant (9200) + Glowsmith on :8080
```

Data goes to `./.dev-data` (seeded on first run with the controllers, outlets and Home Assistant; `--fresh`
starts over). The same setup in Docker: `docker compose -f docker-compose.dev.yml up --build`.

The virtual controllers (`emu/wled-emu.js`) implement the WLED API Glowsmith uses — JSON API, presets, uploads,
the websocket with live view — and render with the same WebAssembly engine, so they behave like real lights:

```bash
node emu/wled-emu.js --port 9101 --name Roofline --leds 300 [--port 9102 --name Tree --leds 200 …] [--flaky] [--matrix 16x16]
node emu/ha-mock.js --port 9200 --token test --link switch.roofline_outlet=http://127.0.0.1:9101
```

Tests (`node:test`, no dependencies):

```bash
npm test                              # server
node --test engine/test/*.js          # WLED engine (wasm)
node --test emu/test/*.js             # virtual controllers
node --test test/layout/*.test.js     # layout model
```

The web app (`www/`) is plain ES modules and classic scripts with no build step: edit and reload. Architecture
and API contract: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

### Engine

`engine/` compiles WLED's own effect code (pinned release, `engine/src/wled-version.env`, currently v16.0.1)
to WebAssembly. The built files are committed (`engine/dist/`, copied to `www/engine/`), so nothing needs a
toolchain. To rebuild (needs git, python3 and Docker; uses the emscripten image):

```bash
engine/build.sh            # fetch the pinned WLED sources once, build, copy to engine/dist and www/engine
engine/build.sh --clean    # re-fetch the sources too
```

If the engine can't load, previews fall back to the JavaScript look-alikes in `www/effects.js`.

Pushes to `main` run the tests and publish `ghcr.io/ofaolin/glowsmith:latest`; `v*` tags publish versioned
images. Each build is also published as `ghcr.io/ofaolin/wled-studio` (the name before the rename), with a notice
in the app asking those installs to switch.

## License

Glowsmith is MIT ([`LICENSE`](LICENSE)). The WLED engine — `engine/` and `www/engine/` (the wasm and its
adapters) — is built from WLED's source and stays under WLED's **EUPL-1.2**; see
[`engine/NOTICE`](engine/NOTICE) and [`engine/LICENSE`](engine/LICENSE).
