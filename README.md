# Glowsmith for WLED

One web app for every [WLED](https://kno.wled.ge) controller in the house: build layered scenes, preview
them with WLED's **real effect code** running in the browser, run **schedules** on the server (they work with
every browser closed), switch the **smart outlets** that power your controllers through Home Assistant, and
draw a **layout** of your lights (roofline, tree, windows, matrix…) to watch them live on one picture.

It's a single Node.js process with no npm dependencies, serving the app, a small JSON API, a careful
proxy to each controller and the scheduler. Phones are first-class: it installs to the home screen and works
at 360 px wide.

<p align="center">
  <img src="docs/screenshots/dashboard.jpg" alt="The Glowsmith dashboard: a photo of a house with its roofline lit, a spiral tree and a matrix panel, all live" width="100%">
</p>

<p align="center">
  <a href="https://ofaolin.github.io/glowsmith/"><b>Website</b></a> ·
  <a href="#install"><b>Install</b></a> ·
  <a href="#screenshots"><b>Screenshots</b></a> ·
  <a href="#using-it"><b>Using it</b></a> ·
  <a href="#home-assistant-outlets"><b>Home Assistant</b></a> ·
  <a href="#development"><b>Development</b></a>
</p>

## Screenshots

| | |
|---|---|
| ![The Forge: three layers on the roofline, a red, green and white pattern selected](docs/screenshots/forge.png) | ![The Forge's effect picker: 216 WLED effects in categories](docs/screenshots/forge-effects.png) |
| **The Forge.** Stack layers over sections of your lights; each gets an effect, a repeating pattern, painted bulbs or a frame-by-frame effect. *Animate* runs WLED's own effect code in the browser. | **Every WLED effect**, grouped and searchable, previewed live before anything is sent to the lights. |
| ![The Layouts editor in Live mode: runs of LEDs traced over a photo of a house](docs/screenshots/layouts.jpg) | ![Schedules grouped by time of day, with a 7-day timeline](docs/screenshots/schedules.png) |
| **Layouts.** Trace your lights over a photo of the house, split them into sections, and watch them live. | **Schedules** at a time or at sunrise/sunset, with date ranges for the season. They run on the server. |
| ![Settings: four controllers online, Home Assistant connected](docs/screenshots/settings.png) | ![The setup wizard's welcome step](docs/screenshots/setup.png) |
| **Settings.** Controllers, Home Assistant outlets and devices, location, color sets, themes. | **First-run setup** walks you through controllers, outlets, location, holidays and teams. |

<p align="center">
  <img src="docs/screenshots/phone-dashboard.jpg" alt="The dashboard on a phone" width="260">
  &nbsp;&nbsp;
  <img src="docs/screenshots/phone-forge.png" alt="The Forge on a phone" width="260">
  <br><em>On a phone: it installs to the home screen and works at 360 px wide.</em>
</p>

<sub>The screenshots come from virtual controllers (`npm run dev`) and a public-domain house photo; `node tools/screenshots.mjs` makes them again.</sub>

## Install

### What you need

- One or more **[WLED](https://kno.wled.ge) controllers** on your network (ESP32 or ESP8266). Give each a
  **DHCP reservation** in your router so its address doesn't change.
- An **always-on machine** to run Glowsmith on, such as a Raspberry Pi, a NAS or a home server. It runs your
  schedules, so it should stay on. Docker images are published for `amd64`, `arm64` and `arm/v7`
  (Raspberry Pi 2 and newer), or run it with Node.js 20+ directly.
- Optional: **Home Assistant**, if your controllers are powered by smart plugs or you want Govee, Hue and other
  lights on the dashboard.

Glowsmith has no accounts and no cloud. Anyone who can reach the port can use it, so keep it on your home network
(or behind your own VPN or reverse proxy with authentication).

### Option 1: Docker Compose (recommended)

Make a folder, save this as `docker-compose.yml` (it's also [in the repo](docker-compose.yml)) and set your
time zone:

```yaml
services:
  glowsmith:
    image: ghcr.io/ofaolin/glowsmith:latest
    restart: unless-stopped
    environment:
      TZ: America/New_York        # your time zone: schedules run in it
    ports:
      - "8080:80"                 # open http://<this machine>:8080/
    volumes:
      - glowsmith-data:/data      # everything Glowsmith keeps
volumes:
  glowsmith-data:
```

```bash
docker compose up -d
```

Then open `http://<docker host>:8080/`.

**To find controllers automatically** (mDNS, `_wled._tcp`), the container has to be on the host's network. Use
this instead; Glowsmith then listens on `PORT` directly:

```yaml
services:
  glowsmith:
    image: ghcr.io/ofaolin/glowsmith:latest
    restart: unless-stopped
    network_mode: host
    environment:
      TZ: America/New_York
      PORT: 8080
    volumes:
      - glowsmith-data:/data
volumes:
  glowsmith-data:
```

Host networking works on Linux. On Docker Desktop for Mac or Windows, use the first file and add controllers
by address. Either way, adding controllers by address always works.

### Option 2: `docker run`

```bash
docker run -d --name glowsmith --restart unless-stopped \
  -p 8080:80 \
  -e TZ=America/New_York \
  -v glowsmith-data:/data \
  ghcr.io/ofaolin/glowsmith:latest
```

For discovery use `--network host -e PORT=8080` in place of `-p 8080:80`.

### Option 3: Raspberry Pi

Any Pi that runs a 32- or 64-bit Raspberry Pi OS works (a Pi 3 or newer is comfortable). On a fresh install:

```bash
curl -fsSL https://get.docker.com | sh       # Docker's install script
sudo usermod -aG docker $USER                # then log out and back in
mkdir ~/glowsmith && cd ~/glowsmith
curl -fsSLO https://raw.githubusercontent.com/ofaolin/glowsmith/main/docker-compose.yml
nano docker-compose.yml                      # set TZ (and switch to network_mode: host for discovery)
docker compose up -d
```

Open `http://<pi's address>:8080/` (`hostname -I` shows the address).

### Option 4: NAS, Unraid, Portainer and other container UIs

Create a container from these settings:

| Setting | Value |
|---|---|
| Image | `ghcr.io/ofaolin/glowsmith:latest` |
| Port | container `80` → any free host port, e.g. `8080` (or host networking with `PORT` set) |
| Volume | a folder or named volume → `/data` |
| Environment | `TZ`, e.g. `Europe/London` |
| Restart policy | unless stopped / always |

If you map a **folder** (not a named volume) to `/data`, it must be writable by uid 1000, the unprivileged user
the container runs as: `chown -R 1000:1000 /path/to/folder`. On Synology, give the folder's permissions to
"Everyone" read/write, or create it over SSH with that `chown`.

### Option 5: Without Docker (Node.js)

Glowsmith has no npm dependencies and no build step. With Node.js 20 or newer:

```bash
git clone https://github.com/ofaolin/glowsmith.git
cd glowsmith
PORT=8080 DATA_DIR=./data TZ=America/New_York npm start
```

To keep it running on Linux, a systemd service (`/etc/systemd/system/glowsmith.service`):

```ini
[Unit]
Description=Glowsmith for WLED
After=network-online.target
Wants=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/glowsmith
Environment=PORT=8080 DATA_DIR=/home/pi/glowsmith/data TZ=America/New_York
ExecStart=/usr/bin/node server/index.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now glowsmith
```

To update: `git pull && sudo systemctl restart glowsmith`.

### First run

The first visit starts a short **setup**:

1. **Controllers**: pick the ones found on the network, or type an address.
2. **Smart outlets** (optional): connect Home Assistant and choose the plug that powers each controller.
3. **Other devices** (optional): Home Assistant lights, plugs and fans to show on the dashboard.
4. **Location**: for sunrise and sunset schedules.
5. **Holidays and teams**: which ready-made color sets you want in the Forge. The common US holidays are
   preselected; there are 70+ holidays from many traditions and teams from the NFL, NBA, WNBA, MLB, NHL, MLS,
   NWSL, college, the Premier League and more.

Everything is saved as you go, and you can change any of it later in **Settings** (*Color sets*, *Run setup
again*). Then **draw a layout** of your lights (Layouts) and open **the Forge** to build your first scene.

On a phone, use Safari → Share → *Add to Home Screen* (or *Install* in Chrome) to get a full-screen app.

### Updating

```bash
docker compose pull && docker compose up -d       # Compose
```

With `docker run`, pull the image, remove the container and run it again with the same `-v` volume. Your data
is in the volume, so it carries over. `:latest` follows `main`. To stay on one build, pin its tag instead: every
build is also published as `:sha-<commit>` (listed on the [package page](https://github.com/ofaolin/glowsmith/pkgs/container/glowsmith)).

### Backups

Everything Glowsmith keeps (controllers, schedules, layouts, settings) is in `/data` as JSON files, written
atomically. Back up that folder or volume:

```bash
docker run --rm -v glowsmith-data:/data -v "$PWD":/backup alpine tar czf /backup/glowsmith-data.tgz -C /data .
```

Scenes, playlists and custom effects you save in the Forge live **on each controller** (as WLED presets and
`/glowsmith.json`), so WLED's own backup covers those.

### Environment variables

| Variable | Default | |
|---|---|---|
| `PORT` | `80` in the container (`8080` otherwise) | HTTP port to listen on |
| `DATA_DIR` | `/data` in the container (`./data` otherwise) | where the JSON files are kept |
| `TZ` | system / UTC | time zone schedules run in, e.g. `America/New_York` |
| `WLED_HOST` | none | optional, v1 compatibility: on first start with no controllers, adds one named "WLED" at this address |
| `HA_URL`, `HA_TOKEN` | none | optional: Home Assistant URL and long-lived token, used when no Home Assistant settings are saved yet |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `LISTEN_PORT` | none | optional: the listen page alone on this port (and nothing else of Glowsmith), for a tunnel to publish: see [The listen page from outside](#the-listen-page-from-outside) |

### Troubleshooting

- **The container exits with "/data is not writable".** The folder mapped to `/data` isn't writable by uid
  1000: `chown -R 1000:1000 <folder>`, or use a named volume.
- **No controllers are found.** Discovery needs host networking (see above), and both must be on the same network
  or VLAN (mDNS doesn't cross subnets). Add them by address instead: the IP shown in WLED's Wi-Fi settings or
  your router.
- **Schedules run at the wrong time.** Set `TZ` to your time zone, and set your location in Settings for
  sunrise/sunset.
- **A controller shows "Powered off".** Its Home Assistant outlet is off. Turning the controller on switches the
  outlet on first.
- **A show plays but the lights don't change.** The frames go to UDP port 4048 on each controller. Check that
  nothing blocks UDP between Glowsmith and the controllers (Docker's default bridge network is fine), and that
  *Live data override* isn't on in WLED. Choppy shows are usually Wi-Fi: ESP32s cope far better than
  ESP8266s, and Ethernet boards (e.g. WT32-ETH01) best.
- **No sound from the server.** In Docker, give the container the sound card (in `docker-compose.yml`:
  `devices: ["/dev/snd:/dev/snd"]` and `group_add: [audio]`, or the host's audio group id from
  `getent group audio`). The image plays MP3s with mpg123; for other formats build it with
  `--build-arg FFMPEG=1` (adds ffplay) or upload the song as an MP3. Without Docker, install `mpg123` or `ffmpeg`.
  *Sound & power → Play 5 s of a song* tests it, and a USB sound card is picked with *Sound device*
  (e.g. `hw:1,0`; `aplay -l` lists them). If the sound comes out late, raise *Sound delay*.
- **"Couldn't reach Wikimedia Commons" (or the Internet Archive, Openverse).** *Find a song* needs the server to
  reach them over HTTPS. You can always upload a song file instead.
- **"Separate the instruments": where it runs.** In Chrome or Edge on a secure page (https through a reverse
  proxy, or `http://localhost:8080` on the computer Glowsmith runs on) it runs on your computer's graphics chip,
  about a minute a song. Otherwise (Safari, plain http, no WebGPU) your Glowsmith server does it on its CPU: a few
  minutes a song, and it needs about 3.5 GB of free memory while it runs (a Raspberry Pi with less can't; use
  Chrome on a computer). The first time, the server needs the internet to download the model (~300 MB, kept in
  `DATA_DIR/stems-cache`).
- **Your Plex.** Settings → Music: the server's address on your network (`http://<ip>:32400`) and your Plex token
  (in Plex Web, open a song → ⋯ → Get Info → View XML: the address ends with `X-Plex-Token=…`). Glowsmith's server
  talks to Plex; browsers never see the token. *Test connection* lists your music libraries.
- **Visitors on the listen page.** It needs to be reachable from their phones: your guest Wi-Fi, or from the
  internet through a tunnel to the listen port: see [The listen page from outside](#the-listen-page-from-outside).
  Don't open the rest of Glowsmith to the internet: it has no login.
- **"This sequence is zstd-compressed".** Without Docker, zstd needs Node 22.15 or newer. Or in xLights'
  preferences, change the FSEQ version to one without zstd (V2 zlib, V2 uncompressed or V1) and save the
  sequence again.
- **Health check:** `http://<host>:8080/api/health` answers when the server is up (Docker's health check uses
  it), and `docker logs glowsmith` shows the log (`LOG_LEVEL=debug` for more).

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
  scenes, plus *All on* / *All off*, your **shows** (play one, or all of them, and stop), what's coming up and
  recent activity. If you've drawn layouts, the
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
  playlist, brightness, any WLED state, or play shows / stop the show. They run on the server, in `TZ`; sunrise/sunset needs your location
  (Settings → Location). Missed runs older than 2 minutes are skipped after a restart, and nothing runs twice.
- **Shows** — music light shows, streamed to the controllers over DDP in time with the song (their outlets are
  switched on first; WLED goes back to its own effect when the show stops). The page is a playlist: drag shows
  into order, *Play all* (optionally on repeat), and a player bar at the bottom; each show's song, files and
  controllers are in its settings (click its name). Two ways to make one, *New show* or *Import from xLights*:
  - **On a timeline here**: *New show* opens the editor; add the song there (*Song & settings*: find a free
    one or upload yours), and press **Auto-build**: it finds the
    song's beats, its drum hits (kick, snare, hi-hats), its sections (intro, verse, chorus…) and its loud and
    quiet parts, and lays a first draft on every controller in a style you pick (Classic, Calm, Party,
    Chase), in its own colors or only in **color sets you pick** (the Forge's: everyday, your holidays and
    teams, your own sets; each part of the song takes the next set). **Produced** (the default) makes the lights play the music: each controller plays an
    instrument note by note (the singer's notes travel along the roofline, the drums hit, the bass swells), the
    busiest instrument leads while the others rest, every chorus has the same signature look and grows each time,
    build-ups sweep across the house into a dark beat and an impact on the drop, and the colors follow the chords.
    It's drawn with **Glowsmith's own effects**, made from the song rather than WLED's: Notes, Hits, Level, Sweep,
    Wave, Glow, Chord colors and Sparkle, which you can also pick for any cue and layer. **Synced** sequences it like xLights: looks change on the bars, wipes run exactly on
    the beats, flashes hit the kick and snare, a build-up runs into every drop with a white impact on it;
    **Relaxed** keeps long looks. **Separate the instruments** (in the editor) splits the song into vocals, drums,
    bass, guitar, piano and the rest with an AI model (Demucs), on your computer's graphics chip in Chrome or Edge
    (about a minute a song) or, in Safari and other browsers, on your Glowsmith server (a few minutes; the first
    time, the server downloads the model, ~300 MB), or use tracks
    you separated elsewhere. Then lights can follow an instrument (one sings with the vocals, its color following
    the melody), and **Band** builds a show where each set of lights plays its own instrument. Then make it yours:
    any WLED effect (picked from moving pictures of each one; favorites and saved looks) or a scene you saved
    in the Forge, with brightness, fades and a beat look (pulse, flash, strobe, color step, or a chase that
    runs from controller to controller); cues that follow the song's loudness or bass; keyframes that change
    brightness, speed, intensity or color over a cue; lanes for all controllers or your own groups; box
    select, copy a chorus to the next one, repeat every N bars. The preview, on strips or on your house
    drawing, is rendered by WLED's own effect code, the same frames the lights get. *On the lights* plays it
    from the playhead, and changes reach the lights as you make them.
  - **In [xLights](https://xlights.org)**: *Import from xLights* and pick the `.fseq` file xLights saves; then add the song and say which
    controller gets which channels (the same start channels as in xLights; by default every controller back to
    back). *Test outputs* runs one rainbow across all of them in channel order, to check the order.

  **Sound**: the song plays from the server's own sound output (*Sound & power → From this server*: plug a
  low-power FM transmitter or speakers into the headphone jack or a USB sound card), or in a browser with
  *Play the song here*; either way it stays within a few hundredths of a second of the lights. *Sound & power*
  can also switch a Home Assistant plug (the transmitter, an amp) on with the show, and sets the FM station shown
  on the **listen page** (`/listen.html`), where visitors can hear the music on their phones (and, between shows,
  see when the next scheduled one starts). **Schedules** can
  play a list of shows, on repeat until a set time, and stop them.
  **Music**: upload your own song, or *Find a song*: search **your own Plex server** (Settings → Music; browse
  an artist or an album), Wikimedia Commons and the Internet Archive (only what's surely free: CC0, public domain,
  CC BY, CC BY-SA), or the community (Openverse), by anything, a song's title, an artist or an album. Free songs'
  credits are shown on the listen page.
  **Lights a little behind the music?** *Shows → Sound & power → Timing → Start the sync check*: every controller
  flashes on a click. If one flashes after the click, raise its delay until they land together; if they all flash
  before it, raise the sound delay.
  See [About music](#about-music) below.
- **Settings** — controllers (add, reorder, edit, outlet), Home Assistant, location, about.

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

### The listen page from outside

Visitors on the street, on their phone's mobile data, can hear the show on the listen page if it's on the
internet. Glowsmith has no login, so never publish the app itself: set `LISTEN_PORT` (e.g. `8081`) and Glowsmith
also serves **the listen page alone** on that port: the page, its files and the two read-only calls it makes
(what's playing, and that song). Nothing else answers there, not the dashboard, not the API, not your controllers.
Then let a tunnel publish that port. A tunnel connects *out* from your house, so **no port is opened on your
router** and your home address isn't shown. Both of these are free:

- **Cloudflare Tunnel** (needs a domain on Cloudflare): your own address like `https://listen.example.com`. In the
  Cloudflare dashboard, *Zero Trust → Networks → Tunnels → Create a tunnel* (Cloudflared), copy its token, and add a
  public hostname for the service `http://glowsmith:8081`. Put `CLOUDFLARE_TUNNEL_TOKEN=…` in a `.env` file next to
  `docker-compose.yml` and run `docker compose --profile cloudflare up -d`. Just trying it without a domain:
  `docker run --rm --network glowsmith_default cloudflare/cloudflared tunnel --url http://glowsmith:8081` prints a
  temporary `https://….trycloudflare.com` address (a new one every time).
- **Tailscale Funnel** (a free Tailscale account): `https://glowsmith-listen.<your tailnet>.ts.net`. In the Tailscale
  admin console, allow Funnel in the access controls (the `funnel` node attribute) and make an auth key
  (*Settings → Keys*). Put `TS_AUTHKEY=tskey-…` in a `.env` file next to `docker-compose.yml` and run
  `docker compose --profile tailscale up -d`. Funnel publishes only the listen port; your tailnet stays private.
  (Tailscale without Funnel only reaches your own devices, not visitors.)

Without Docker, run `cloudflared` or `tailscale funnel` on the same machine against `http://localhost:8081`. With
`network_mode: host`, use `http://localhost:8081` (or the host's address) instead of `http://glowsmith:8081`. Put the
address on a sign or a QR code by the road. Streaming a song over the internet needs the rights to it (see
[About music](#about-music)).

## About music

Not legal advice; this is the US picture, and other countries differ.

- **The transmitter** is its own question: FM transmitters sold for light shows are legal without a license
  under FCC Part 15 only if they stay very weak (about 200 feet of range). Many sold online are stronger than that.
- **The song** is the other: playing a recording to the public is a *public performance* of the song, whether it
  goes over FM or from a speaker. What the hobby does: most home displays (xLights and Light-O-Rama alike) play
  popular songs the owner bought (sequence vendors sell the sequence; you buy the song), and a free show at home
  is generally treated as fine. Shows that take donations, charge admission or have sponsors get blanket
  public-performance licenses from ASCAP and BMI (and SESAC, GMR), or are covered by a venue that has them. The **listen page** is a stream over the internet, which also needs the recording's rights.
  Videos of your show online get matched and muted by YouTube and others.
- **Free to play**: songs written before 1931 are in the public domain in the US (most carols: Silent Night,
  Jingle Bells, Deck the Halls, O Holy Night…), but a *recording* of one belongs to whoever made it. Use a
  recording its maker gave a CC0 or CC BY / CC BY-SA license (what *Find a free song* searches; keep the credit),
  or record your own. A "free" cover of a newer song (Jingle Bell Rock, Last Christmas…) isn't free: the
  uploader couldn't license the song itself.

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

Screenshots in `docs/screenshots/` are made by `node tools/screenshots.mjs` (needs the e2e suite's Playwright:
`cd test/e2e && npm install && npx playwright install chromium`). It runs its own demo stack on ports 8090, 9301-9304
and 9400, so `npm run dev` can keep running. The showcase site is `site/index.html`, published to GitHub Pages
by `.github/workflows/pages.yml` together with those screenshots.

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
