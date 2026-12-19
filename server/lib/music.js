// Music for shows: a catalog of songs from several sources, added to a show
// by the server (it downloads the file; the browser never hands it a URL).
//
//   commons   Wikimedia Commons: audio files, MP3 versions where Commons has them
//   archive   the Internet Archive: public-domain and CC BY / BY-SA audio
//   openverse Openverse (mostly Jamendo uploads): "the community", ranked last
//   plex      your own Plex Media Server (settings.music.plex): your music,
//             streamed through this server (the token never reaches a browser)
//
// Free sources only offer licenses that allow playing a song in public without
// asking: CC0, public domain, CC BY, CC BY-SA. Their credit goes with the song
// (show.audio.credit) and is shown on the listen page. A track id is
// "<source>:<key>"; adding one looks it up again at its source (license, file).
// Searches can be by title, artist or album (and Plex can be browsed by artist
// and album); nothing is suggested: an empty search finds nothing.
// See docs/ARCHITECTURE.md "Music catalog".
import { Readable } from "node:stream";
import net from "node:net";
import dns from "node:dns";
import { HttpError } from "./http-util.js";

export const MUSIC_API = "https://api.openverse.org/v1";
export const COMMONS_API = "https://commons.wikimedia.org/w/api.php";
export const ARCHIVE = "https://archive.org";
export const MUSIC_LICENSES = ["cc0", "pdm", "by", "by-sa"];
export const SOURCES = ["plex", "commons", "archive", "openverse"];
export const FIELDS = ["any", "title", "artist", "album"];
const UA = "Glowsmith (WLED light shows; https://github.com/ofaolin/glowsmith)";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILETYPES = { mp3: "audio/mpeg", mp32: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", mp4: "audio/mp4" };
const LICENSE_NAMES = { cc0: "CC0", pdm: "Public domain", by: "CC BY", "by-sa": "CC BY-SA", own: "Your music" };
const PAGE_SIZE = 20, CACHE_MS = 10 * 60 * 1000, CACHE_MAX = 300, MIN_MS = 40000;

// Christmas songs written after 1930 and still under copyright in the US: a
// "free" recording of one is a cover the uploader couldn't license. A hint
// by title only (it can't be sure), shown next to the track.
const STILL_OWNED = [
  "jingle bell rock", "last christmas", "all i want for christmas", "rockin.? around the christmas tree", "white christmas",
  "let it snow", "feliz navidad", "rudolph", "frosty the snowman", "holly jolly christmas", "most wonderful time of the year",
  "santa claus is comin", "winter wonderland", "merry little christmas", "the christmas song", "chestnuts roasting", "silver bells",
  "sleigh ride", "blue christmas", "little drummer boy", "do you hear what i hear", "happy xmas", "wonderful christmastime",
  "santa baby", "here comes santa claus", "home for christmas", "baby,? it'?s cold outside", "look(ing)? a lot like christmas",
  "underneath the tree", "mistletoe and wine", "christmas time is here", "linus and lucy", "christmas wrapping", "step into christmas",
  "merry christmas everyone", "do they know it'?s christmas", "a holly jolly", "it'?s christmas time", "christmas \\(baby please come home\\)",
  "you'?re a mean one", "grinch", "mele kalikimaka", "pretty paper", "run rudolph run", "snoopy'?s christmas", "carol of the bells.*(lyrics|vocal|sing)",
];
const OWNED_RE = new RegExp(`(${STILL_OWNED.join("|")})`, "i");
export const mayBeOwned = title => OWNED_RE.test(String(title || ""));
export const isTrackId = id => typeof id === "string" && id.length <= 400 && /^[a-z]+:./.test(id);
export const licenseName = (l, v) => (LICENSE_NAMES[l] || "CC " + String(l || "").toUpperCase()) + (v && l !== "cc0" && l !== "pdm" && l !== "own" ? " " + v : "");

// a Plex media part's own path (anything else in Plex's answer isn't fetched as it is: the song is converted)
const PART_KEY_RE = /^\/library\/parts\/\d+\/\d+\/[^?#\\]*$/;
const partKeyOk = k => typeof k === "string" && PART_KEY_RE.test(k) && !/(^|\/)\.\.?(\/|$)|%2e/i.test(k);
// where each free source's files may come from (and its API's own site, so a test or mirror setup works)
const FILE_SITES = { commons: ["wikimedia.org"], archive: ["archive.org"], openverse: ["jamendo.com", "freesound.org", "wikimedia.org", "ccmixter.org"] };
const siteOf = url => { try { return new URL(url).hostname.toLowerCase().split(".").slice(-2).join("."); } catch { return null; } };
/** loopback, private, link-local, CGNAT, multicast and reserved addresses: never a catalog's file server */
export function isPrivateAddress(a) {
  a = String(a || "").replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a)?.[1] || (net.isIPv4(a) ? a : null);
  if (v4) {
    const [x, y] = v4.split(".").map(Number);
    return x === 0 || x === 10 || x === 127 || x >= 224 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127);
  }
  if (!net.isIPv6(a)) return false;
  return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || a.startsWith("::ffff:");
}
const dnsAll = host => dns.promises.lookup(host, { all: true, verbatim: true }).then(l => l.map(x => x.address));

// a song's bytes: this long for the headers, then this long without a byte arriving. An abort signal on the fetch
// would also cut the body once it fired (a slow download, a browser pausing a preview), so the body gets its own watch.
export const BODY_TIMEOUTS = { headersMs: 60000, stallMs: 30000 };
/** fetch with the time limit on the headers alone: the body streams for as long as it keeps moving (see stalled) */
async function fetchHeaders(fetchFn, url, init, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(Object.assign(new Error(`no answer in ${Math.round(ms / 1000)} s`), { name: "TimeoutError" })), ms);
  try { return await fetchFn(url, { ...init, signal: ac.signal }); } finally { clearTimeout(t); }
}
/** the body as a Node stream that fails (and cancels the download) when the far end sends nothing for stallMs.
 *  The clock runs only while we're waiting on the far end: a browser that pauses a preview (buffer full) isn't a stall */
function stalled(body, stallMs) {
  const reader = body.getReader();
  let timer = null;
  const out = new Readable({
    read() {
      timer = setTimeout(() => out.destroy(new Error(`the download stalled (nothing for ${Math.round(stallMs / 1000)} s)`)), stallMs);
      timer.unref?.();
      reader.read().then(({ done, value }) => {
        clearTimeout(timer);
        if (done) out.push(null);
        else out.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }, e => { clearTimeout(timer); out.destroy(e); });
    },
    destroy(err, cb) { clearTimeout(timer); reader.cancel().catch(() => {}); cb(err); },
  });
  return out;
}

const plexKey = v => /^\d{1,12}$/.test(String(v ?? "")) ? String(v) : null;
const str = (v, n = 300) => typeof v === "string" ? v.slice(0, n) : null;
const httpsUrl = v => { try { const u = new URL(v); return u.protocol === "https:" ? u.href : null; } catch { return null; } };
const stripHtml = s => String(s || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim();
const typeOfName = name => FILETYPES[String(name || "").split(".").pop().toLowerCase()] || null;
const noExt = s => String(s || "").replace(/\.[a-z0-9]{2,5}$/i, "");

/** "Public domain" / "CC BY-SA 3.0" / a license URL → { license, version } or null (not one we offer) */
export function parseLicense(name, url = "") {
  const n = String(name || "").trim(), u = String(url || "");
  if (/^(public domain|pd\b|pdm)/i.test(n) || /publicdomain\/mark|licenses\/publicdomain/i.test(u)) return { license: "pdm", version: null };
  if (/^cc0/i.test(n) || /publicdomain\/zero/i.test(u)) return { license: "cc0", version: null };
  if (/\b(nc|nd)\b/i.test(n.replace(/^cc[ -]by[ -]?/i, "")) || /licenses\/by-(nc|nd)/i.test(u)) return null;
  let m = n.match(/^cc[ -]by[ -]sa(?:[ -]?([\d.]+))?/i) || u.match(/licenses\/by-sa\/([\d.]+)/i);
  if (m) return { license: "by-sa", version: m[1] || null };
  m = n.match(/^cc[ -]by(?:[ -]?([\d.]+))?(\s|$)/i) || u.match(/licenses\/by\/([\d.]+)/i);
  if (m) return { license: "by", version: m[1] || null };
  return null;
}

// the US military bands (works of the US government: public domain)
const US_BANDS = ["United States Air Force Band", "United States Marine Band", "United States Navy Band", "United States Army Band", "United States Army Field Band",
  "The United States Army Field Band", "United States Coast Guard Band", "United States Air Force Academy Band", "West Point Band"];
// sound recordings published before this year's end are public domain in the US (the Music Modernization Act: 1925 → 2026)
const PD_YEAR = Math.max(1925, new Date().getUTCFullYear() - 101);
/** an Internet Archive item's license: its own label; unlabeled US band uploads and pre-1926 78s are public domain */
function archiveLicense(m) {
  const lic = parseLicense("", m.licenseurl);
  if (lic || m.licenseurl) return lic;
  const creators = [m.creator].flat().map(String);
  if (creators.some(c => US_BANDS.some(b => c.toLowerCase().includes(b.toLowerCase())))) return { license: "pdm", version: null };
  const year = parseInt(String(m.date || m.year || ""), 10), cols = [m.collection].flat().map(String);
  const titleYears = (String(m.title || "").match(/\b(1[89]\d\d|20\d\d)\b/g) || []).map(Number);
  if (cols.includes("78rpm") && year && year <= PD_YEAR && titleYears.every(y => y <= PD_YEAR)) return { license: "pdm", version: null };
  return null;
}

/** An Openverse audio result → a track */
export function toTrack(r) {
  const type = FILETYPES[String(r.filetype || "").toLowerCase()] || null;
  return {
    id: "openverse:" + r.id, source: "openverse", sourceName: str(r.source, 40), title: str(r.title, 200) || "Untitled", creator: str(r.creator, 120),
    license: r.license, licenseVersion: str(r.license_version, 10), licenseName: licenseName(r.license, r.license_version),
    licenseUrl: httpsUrl(r.license_url), landing: httpsUrl(r.foreign_landing_url), attribution: str(r.attribution, 600),
    durationMs: Number.isFinite(r.duration) ? r.duration : null, url: httpsUrl(r.url), type, owned: mayBeOwned(r.title),
  };
}

export class MusicCatalog {
  // fetch: injectable (tests); api / commonsApi / archive: base URLs; plex: () => settings.music.plex | null
  // lookup: host → its addresses, to refuse a file server on this network (default: DNS, with the real fetch only)
  // bodyTimeouts: { headersMs, stallMs } for a song's bytes (tests)
  constructor({ fetch: f = globalThis.fetch, api = MUSIC_API, commonsApi = COMMONS_API, archive = ARCHIVE, plex = () => null, log, timeoutMs = 15000, lookup, bodyTimeouts = {} } = {}) {
    this.fetch = f; this.api = api.replace(/\/$/, ""); this.commonsApi = commonsApi; this.archive = archive.replace(/\/$/, "");
    this.plexCfg = plex; this.log = log; this.timeoutMs = timeoutMs; this.bodyTimeouts = { ...BODY_TIMEOUTS, ...bodyTimeouts };
    this.lookup = lookup !== undefined ? lookup : f === globalThis.fetch ? dnsAll : null;
    const own = { commons: siteOf(this.commonsApi), archive: siteOf(this.archive), openverse: siteOf(this.api) };
    this.fileSites = Object.fromEntries(Object.entries(FILE_SITES).map(([k, v]) => [k, [...new Set([...v, own[k]].filter(Boolean))]]));
    this.cache = new Map();
  }

  // plex: the token goes along, so no redirects (they'd take it to wherever they point)
  async #get(url, { json = true, headers = {}, what = "the music catalog", plex = false } = {}) {
    let r;
    try { r = await this.fetch(url, { headers: { Accept: json ? "application/json" : "*/*", "User-Agent": UA, ...headers }, ...(plex ? { redirect: "error" } : {}), signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch (e) { throw new HttpError(502, `couldn't reach ${what}: ${e.cause?.code || e.message}`); }
    if (r.status === 429) throw new HttpError(503, `${what} is busy (too many searches): try again in a minute`);
    if (r.status === 401 || r.status === 403) throw new HttpError(502, `${what} refused the request (${r.status})${what.includes("Plex") ? ": check the token in Settings → Music" : ""}`);
    if (r.status === 404) throw new HttpError(404, "that song isn't there any more");
    if (!r.ok) throw new HttpError(502, `${what} answered ${r.status}`);
    if (!json) return r;
    try { return await r.json(); } catch { throw new HttpError(502, `${what} sent something unexpected`); }
  }
  async #cached(key, fn) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await fn();
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  /** the sources, for the song finder */
  sources() {
    const plex = this.plexCfg();
    return [
      { id: "plex", name: "Your Plex", hint: plex ? "Your own music" : "Connect Plex in Settings → Music", configured: !!plex },
      { id: "commons", name: "Wikimedia Commons", hint: "Public domain, CC0, CC BY and CC BY-SA recordings" },
      { id: "archive", name: "Internet Archive", hint: "Public-domain and openly licensed audio" },
      { id: "openverse", name: "Community", hint: "Openly licensed uploads via Openverse. Quality varies." },
    ];
  }

  /**
   * { source, q, field: any | title | artist | album, page } → { source, q, field, page, pages, tracks, artists?, albums? }
   * Plex also: { artist: key } (all their songs) or { album: key } (its songs), and finds artists and albums.
   * An empty search finds nothing (nothing is suggested).
   */
  async search({ source = "commons", q = "", field = "any", page = 1, artist = null, album = null } = {}) {
    if (!SOURCES.includes(source)) throw new HttpError(400, `source must be ${SOURCES.join(", ")}`);
    if (!FIELDS.includes(field)) throw new HttpError(400, `field must be ${FIELDS.join(", ")}`);
    q = String(q || "").trim().slice(0, 100);
    page = Math.min(Math.max(Math.floor(Number(page)) || 1, 1), 12);
    const none = { source, q, field, page: 1, pages: 1, tracks: [] };
    if (source === "plex") {
      if (artist || album) return { ...none, tracks: await this.#plexChildren(artist ? "artist" : "album", String(artist || album)) };
      return q ? { ...none, ...(await this.#plexSearch(q, field)) } : none;
    }
    if (!q) return none;
    return this.#cached(`${source}|${field}|${q.toLowerCase()}|${page}`, async () => {
      if (source === "openverse") return { source, q, field, ...(await this.#openverseSearch(q, field, page)) };
      if (source === "commons") return { source, q, field, ...(await this.#commonsSearch(q, field, page)) };
      return { source, q, field, ...(await this.#archiveSearch(q, field, page)) };
    });
  }

  /** a track looked up again at its source (never trusted from the browser) */
  async track(id) {
    if (!isTrackId(id)) throw new HttpError(400, "trackId must be a catalog track id");
    const i = id.indexOf(":"), source = id.slice(0, i), key = id.slice(i + 1);
    let t;
    if (source === "openverse") {
      if (!UUID_RE.test(key)) throw new HttpError(400, "not an Openverse track id");
      t = toTrack(await this.#get(`${this.api}/audio/${key}/`, { what: "Openverse" }));
    } else if (source === "commons") t = (await this.#commonsByTitles([key]))[0];
    else if (source === "archive") t = await this.#archiveTrack(key);
    else if (source === "plex") t = await this.#plexTrack(key);
    else throw new HttpError(400, "unknown music source");
    if (!t) throw new HttpError(404, "that song isn't there any more");
    if (t.source !== "plex" && !MUSIC_LICENSES.includes(t.license)) throw new HttpError(409, `this song's license (${t.licenseName}) doesn't allow playing it in public`);
    if (!t.file && !t.url) throw new HttpError(409, "this song has no file to download");
    if (!t.type) throw new HttpError(409, "this song isn't in a format the app plays");
    return t;
  }

  /** Opens the track's file: { track, stream, size } */
  async open(id) {
    const track = await this.track(id);
    const isPlex = track.source === "plex";
    const src = isPlex ? track.file : track.file || track.url;
    const { headersMs, stallMs } = this.bodyTimeouts;
    let r;
    try {
      if (isPlex) {
        this.#onPlex(src);
        r = await fetchHeaders(this.fetch, src, { headers: { "User-Agent": UA, ...this.#plexHeaders() }, redirect: "error" }, headersMs);
      } else {
        // redirects one at a time: each place must be one of the source's file servers, over HTTPS
        let url = src;
        for (let hop = 0; ; hop++) {
          await this.#fileServerOk(track.source, url);
          r = await fetchHeaders(this.fetch, url, { headers: { "User-Agent": UA }, redirect: "manual" }, headersMs);
          const to = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
          if (!to) break;
          r.body?.cancel?.().catch?.(() => {});
          if (hop >= 5) throw new HttpError(502, "the song's download was redirected too many times");
          url = new URL(to, url).href;
        }
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, `couldn't download the song: ${e.cause?.code || e.message}`);
    }
    if (!r.ok || !r.body) throw new HttpError(502, `couldn't download the song (${r.status})`);
    const ct = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (ct.startsWith("text/") || ct.includes("json") || ct.includes("html")) { r.body.cancel?.().catch?.(() => {}); throw new HttpError(502, "the song's download wasn't an audio file"); }
    const size = Number(r.headers.get("content-length")) || null;
    return { track, size, stream: stalled(r.body, stallMs) };
  }

  // a free source's file: HTTPS, on one of its file servers, not an address on this network
  async #fileServerOk(source, url) {
    let u;
    try { u = new URL(url); } catch { throw new HttpError(502, "the song's download address isn't valid"); }
    if (u.protocol !== "https:") throw new HttpError(502, "the song's download wasn't over HTTPS");
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    const sites = this.fileSites[source] || [];
    if (u.username || u.password || net.isIP(host.replace(/^\[|\]$/g, "")) || !sites.some(d => host === d || host.endsWith("." + d)))
      throw new HttpError(502, `the song's file is on ${host.slice(0, 80)}, which isn't one of this source's file servers`);
    if (!this.lookup) return;
    let addrs;
    try { addrs = await this.lookup(host); } catch (e) { throw new HttpError(502, `couldn't download the song: ${e.code || e.message}`); }
    if (addrs.some(isPrivateAddress)) throw new HttpError(502, `the song's file server (${host.slice(0, 80)}) is an address on a private network`);
  }
  // a Plex URL: only on the configured server (the token goes with it)
  #onPlex(url) {
    let ok = false;
    try { ok = new URL(url).origin === new URL(this.#plexBase()).origin; } catch {}
    if (!ok) throw new HttpError(502, "that song isn't on your Plex server");
  }

  // ---------------------------------------------------------------- Openverse
  async #openverseSearch(q, field, page) {
    const u = new URL(this.api + "/audio/");
    // Openverse searches a title or a creator on their own (not with q)
    const what = field === "title" ? { title: q } : field === "artist" ? { creator: q } : { q };
    u.search = new URLSearchParams({ ...what, license: MUSIC_LICENSES.join(","), category: "music", mature: "false", page: String(page), page_size: String(PAGE_SIZE) }).toString();
    const d = await this.#get(u.href, { what: "Openverse" });
    const tracks = (Array.isArray(d.results) ? d.results : []).map(toTrack).filter(t => t.url && t.type && MUSIC_LICENSES.includes(t.license));
    return { page, pages: Math.min(Number(d.page_count) || 1, 12), tracks };
  }

  // ---------------------------------------------------------------- Wikimedia Commons
  #commonsParams(extra) {
    const u = new URL(this.commonsApi);
    u.search = new URLSearchParams({ action: "query", format: "json", formatversion: "2", prop: "videoinfo", viprop: "url|size|mime|mediatype|extmetadata|derivatives",
      viextmetadatafilter: "LicenseShortName|LicenseUrl|Artist|ObjectName", ...extra }).toString();
    return u.href;
  }
  #commonsTrack(p) {
    const v = p?.videoinfo?.[0];
    if (!v || p.missing) return null;
    const mime = String(v.mime || "");
    if (mime.includes("midi")) return null;                       // synthesized: not for a show
    const md = v.extmetadata || {}, lic = parseLicense(md.LicenseShortName?.value, md.LicenseUrl?.value);
    const mp3 = mime === "audio/mpeg" ? v.url : (v.derivatives || []).find(x => String(x.type || "").startsWith("audio/mpeg"))?.src;
    const file = httpsUrl(mp3 || v.url);
    const type = mp3 ? "audio/mpeg" : typeOfName(p.title) || (mime.startsWith("audio/") ? mime : mime === "application/ogg" ? "audio/ogg" : null);
    const fname = String(p.title).replace(/^File:/, "");
    const title = stripHtml(md.ObjectName?.value) || noExt(fname);
    // "Composition: …; Arrangement: …; Performance: …": the performers
    const parts = stripHtml(md.Artist?.value).split(/;\s*/);
    const perf = parts.find(x => /^(Performance|Recording|Performer)s?:/i.test(x)) || parts[0] || "";
    const artist = perf.replace(/^[A-Za-z ]{3,20}: ?/, "").slice(0, 120) || null;
    const name = lic ? licenseName(lic.license, lic.version) : stripHtml(md.LicenseShortName?.value) || "Unknown license";
    return {
      id: "commons:" + fname, source: "commons", sourceName: "Wikimedia Commons", title: title.slice(0, 200), creator: artist,
      license: lic?.license || "other", licenseVersion: lic?.version || null, licenseName: name, licenseUrl: httpsUrl(md.LicenseUrl?.value),
      landing: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(fname.replace(/ /g, "_"))}`, attribution: `“${title}”${artist ? ` by ${artist}` : ""}, ${name}, via Wikimedia Commons`,
      durationMs: Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : null, url: file, file, type, owned: mayBeOwned(title),
    };
  }
  async #commonsByTitles(keys) {
    const out = [];
    for (let i = 0; i < keys.length; i += 40) {
      const chunk = keys.slice(i, i + 40).map(k => "File:" + String(k).replace(/^File:/, ""));
      if (chunk.some(t => t.length > 260 || /[\u0000-\u001f|#<>[\]{}]/.test(t))) throw new HttpError(400, "not a Commons file name");
      const d = await this.#get(this.#commonsParams({ titles: chunk.join("|") }), { what: "Wikimedia Commons" });
      for (const p of d?.query?.pages || []) { const t = this.#commonsTrack(p); if (t) out.push(t); }
    }
    return out;
  }
  async #commonsSearch(q, field, page) {
    // a title: in the file's name; an artist or album: anywhere on its page (the description names the performers)
    const words = q.replace(/["\\]/g, " ").trim();
    const term = field === "title" ? `intitle:"${words}"` : field === "any" ? words : `"${words}"`;
    const d = await this.#get(this.#commonsParams({ generator: "search", gsrnamespace: "6", gsrsearch: `${term} filetype:audio`, gsrlimit: "40", gsroffset: String((page - 1) * 40) }), { what: "Wikimedia Commons" });
    const pages = (d?.query?.pages || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const tracks = pages.map(p => this.#commonsTrack(p)).filter(t => t && t.file && t.type && MUSIC_LICENSES.includes(t.license) && (t.durationMs ?? 0) >= MIN_MS
      && !/^(LL-|[A-Z][a-z]{1,2}(-[a-z]{2})?-)/.test(t.id.slice(8)));   // pronunciation clips (LL-Q…, En-…, En-us-…)
    return { page, pages: d?.continue ? Math.min(page + 1, 12) : page, tracks };
  }

  // ---------------------------------------------------------------- the Internet Archive
  async #archiveItem(id) {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new HttpError(400, "not an Internet Archive item");
    return this.#cached(`archive-item|${id}`, () => this.#get(`${this.archive}/metadata/${encodeURIComponent(id)}`, { what: "the Internet Archive" }));
  }
  #archiveTracks(item, only = null) {
    const m = item?.metadata || {}, id = m.identifier;
    if (!id) return [];
    const lic = archiveLicense(m);
    const creator = stripHtml(Array.isArray(m.creator) ? m.creator[0] : m.creator) || null;
    const files = (item.files || []).filter(f => /\.mp3$/i.test(f.name) && (!only || f.name === only));
    // the item's own MP3s (not a derived copy of a file that's also there as an original MP3)
    const originals = only ? files : files.filter(f => f.source === "original" || !files.some(g => g !== f && g.source === "original" && noExt(g.name) === noExt(f.name)));
    return originals.map(f => {
      const len = /:/.test(f.length || "") ? String(f.length).split(":").reduce((a, x) => a * 60 + +x, 0) : Number(f.length) || 0;
      const title = stripHtml(f.title) || noExt(f.name.split("/").pop()).replace(/_+/g, " ");
      const name = lic ? licenseName(lic.license, lic.version) : "Unknown license";
      const url = `${this.archive}/download/${encodeURIComponent(id)}/${f.name.split("/").map(encodeURIComponent).join("/")}`;
      return {
        id: `archive:${id}/${f.name}`, source: "archive", sourceName: "Internet Archive", title: title.slice(0, 200), creator: creator?.slice(0, 120) || null, album: stripHtml(m.title).slice(0, 120) || null,
        license: lic?.license || "other", licenseVersion: lic?.version || null, licenseName: name, licenseUrl: httpsUrl(String(m.licenseurl || "").replace(/^http:/, "https:")),
        landing: `https://archive.org/details/${encodeURIComponent(id)}`, attribution: `“${title}”${creator ? ` by ${creator}` : ""}, ${name}, via the Internet Archive`,
        durationMs: len ? Math.round(len * 1000) : null, url, file: url, type: "audio/mpeg", owned: mayBeOwned(title),
      };
    });
  }
  async #archiveTrack(key) {
    const s = key.indexOf("/");
    if (s < 1 || key.includes("..")) throw new HttpError(400, "not an Internet Archive file");
    return this.#archiveTracks(await this.#archiveItem(key.slice(0, s)), key.slice(s + 1))[0] || null;
  }
  // Only what's surely free: the US military bands' own uploads, and 78 rpm records from 1925 or before (in the US,
  // the recording and the song are public domain). Uploaders' own license labels on the rest are too often wrong.
  async #archiveSearch(q, field, page) {
    const terms = q.replace(/[^\p{L}\p{N}\s'-]/gu, " ").trim();
    if (!terms) return { page: 1, pages: 1, tracks: [] };
    const what = field === "title" ? `title:(${terms})` : field === "artist" ? `creator:(${terms})` : `(${terms})`;
    const u = new URL(this.archive + "/advancedsearch.php");
    u.search = new URLSearchParams([["q", `${what} AND mediatype:audio AND (creator:(${US_BANDS.map(b => `"${b}"`).join(" OR ")}) OR (collection:78rpm AND date:[1890-01-01 TO ${PD_YEAR}-12-31]))`],
      ["fl[]", "identifier"], ["rows", "8"], ["page", String(page)], ["sort[]", "downloads desc"], ["output", "json"]]).toString();
    const d = await this.#get(u.href, { what: "the Internet Archive" });
    const ids = (d?.response?.docs || []).map(x => x.identifier).filter(Boolean);
    const items = await Promise.all(ids.map(id => this.#archiveItem(id).catch(() => null)));
    // one per title in an item (a 78's page has several transfers of the same side)
    const tracks = items.flatMap(it => {
      const seen = new Set();
      return this.#archiveTracks(it).filter(t => MUSIC_LICENSES.includes(t.license) && (t.durationMs ?? MIN_MS) >= MIN_MS && !seen.has(t.title.toLowerCase()) && seen.add(t.title.toLowerCase())).slice(0, 12);
    });
    const found = Number(d?.response?.numFound) || 0;
    return { page, pages: Math.min(Math.ceil(found / 8) || 1, 12), tracks };
  }

  // ---------------------------------------------------------------- your Plex server
  #plexHeaders(cfg = this.plexCfg()) {
    // Plex's transcoder wants to know the client (without a platform it answers 400)
    return { "X-Plex-Token": cfg?.token || "", "X-Plex-Product": "Glowsmith", "X-Plex-Client-Identifier": "glowsmith-music", "X-Plex-Platform": "Chrome", "X-Plex-Device": "Glowsmith", "X-Plex-Version": "3" };
  }
  #plexBase() {
    const cfg = this.plexCfg();
    if (!cfg?.url || !cfg.token) throw new HttpError(409, "connect your Plex server first: Settings → Music");
    return cfg.url.replace(/\/+$/, "");
  }
  // MP3s come as they are; anything else (Apple Lossless, FLAC, AAC, WMA…) Plex converts to a 320 kbps MP3, which
  // every browser and the server's sound player (mpg123) play
  #plexTrackOf(m, base) {
    const media = m?.Media?.[0], part = media?.Part?.[0];
    if (!m || m.type !== "track" || !part?.key) return null;
    const container = String(part.container || media.container || String(part.file || "").split(".").pop() || "").toLowerCase();
    const codec = String(media.audioCodec || "").toLowerCase();
    const asIs = (codec === "mp3" || (!codec && container === "mp3")) && partKeyOk(part.key);
    const transcode = `${base}/music/:/transcode/universal/start.mp3?` + new URLSearchParams({ path: `/library/metadata/${m.ratingKey}`, mediaIndex: "0", partIndex: "0", protocol: "http",
      directPlay: "0", directStream: "0", musicBitrate: "320", maxAudioBitrate: "320", session: "glowsmith-" + m.ratingKey });
    return {
      id: "plex:" + m.ratingKey, source: "plex", sourceName: "Your Plex", title: str(m.title, 200) || "Untitled", creator: str(m.originalTitle || m.grandparentTitle, 120), album: str(m.parentTitle, 120),
      artistKey: plexKey(m.grandparentRatingKey), albumKey: plexKey(m.parentRatingKey),
      license: "own", licenseVersion: null, licenseName: LICENSE_NAMES.own, licenseUrl: null, landing: null, attribution: null,
      durationMs: Number.isFinite(m.duration) ? m.duration : null, url: `/api/music/preview/plex:${encodeURIComponent(m.ratingKey)}`,
      file: asIs ? `${base}${part.key}` : transcode, type: "audio/mpeg", converted: !asIs, format: codec || container || null, owned: false,
    };
  }
  // Plex finds songs, artists and albums at once; a field keeps the songs whose title / artist / album has the words
  async #plexSearch(q, field = "any") {
    const base = this.#plexBase();
    const d = await this.#get(`${base}/hubs/search?${new URLSearchParams({ query: q, limit: "40", includeCollections: "0" })}`, { headers: this.#plexHeaders(), what: "your Plex server", plex: true });
    const hubs = d?.MediaContainer?.Hub || [], of = type => hubs.filter(h => h.type === type).flatMap(h => h.Metadata || []).filter(m => m.type === type && plexKey(m.ratingKey));
    const words = q.toLowerCase().split(/\s+/).filter(Boolean), has = v => words.every(w => String(v || "").toLowerCase().includes(w));
    let tracks = of("track").map(m => this.#plexTrackOf(m, base)).filter(t => t && t.type);
    if (field === "title") tracks = tracks.filter(t => has(t.title));
    else if (field === "artist") tracks = tracks.filter(t => has(t.creator));
    else if (field === "album") tracks = tracks.filter(t => has(t.album));
    const artists = field === "any" || field === "artist" ? of("artist").slice(0, 12).map(m => ({ key: plexKey(m.ratingKey), name: str(m.title, 120) || "Unknown artist" })) : [];
    const albums = field === "any" || field === "album" || field === "artist" ? of("album").slice(0, 12).map(m => ({ key: plexKey(m.ratingKey), title: str(m.title, 120) || "Untitled", artist: str(m.parentTitle, 120), year: Number.isFinite(m.year) ? m.year : null })) : [];
    return { tracks, artists, albums };
  }
  // an artist's songs (every album), or an album's
  async #plexChildren(kind, key) {
    if (!plexKey(key)) throw new HttpError(400, `not a Plex ${kind} id`);
    const base = this.#plexBase();
    const d = await this.#get(`${base}/library/metadata/${key}/${kind === "artist" ? "allLeaves" : "children"}`, { headers: this.#plexHeaders(), what: "your Plex server", plex: true });
    return (d?.MediaContainer?.Metadata || []).slice(0, 500).map(m => this.#plexTrackOf(m, base)).filter(t => t && t.type);
  }
  async #plexTrack(key) {
    if (!/^\d{1,12}$/.test(key)) throw new HttpError(400, "not a Plex track id");
    const base = this.#plexBase();
    const d = await this.#get(`${base}/library/metadata/${key}`, { headers: this.#plexHeaders(), what: "your Plex server", plex: true });
    return this.#plexTrackOf(d?.MediaContainer?.Metadata?.[0], base);
  }
  /** Plex: { ok, name, version, libraries } (Settings → Music → Test) */
  async plexTest({ url, token }) {
    const base = String(url || "").replace(/\/+$/, "");
    const headers = this.#plexHeaders({ token });
    try {
      const id = await this.#get(`${base}/identity`, { headers, what: "your Plex server", plex: true });
      const secs = await this.#get(`${base}/library/sections`, { headers, what: "your Plex server", plex: true });
      const libraries = (secs?.MediaContainer?.Directory || []).filter(x => x.type === "artist").map(x => x.title);
      return { ok: true, name: id?.MediaContainer?.friendlyName || null, version: id?.MediaContainer?.version || null, libraries };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  /** Streams a Plex track to the browser for previews (Range passes through) */
  async plexPreview(key, req, res) {
    const t = await this.#plexTrack(key);
    if (!t) throw new HttpError(404, "that song isn't there any more");
    this.#onPlex(t.file);
    let r;
    try { r = await fetchHeaders(this.fetch, t.file, { headers: { ...this.#plexHeaders(), ...(req.headers.range ? { Range: req.headers.range } : {}) }, redirect: "error" }, this.bodyTimeouts.headersMs); }
    catch (e) { throw new HttpError(502, `couldn't reach your Plex server: ${e.cause?.code || e.message}`); }
    if (!r.ok) throw new HttpError(502, `your Plex server answered ${r.status}`);
    // only sound goes on to the browser (not a page or a file from somewhere else)
    const ct = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!/^(audio\/[a-z0-9.+-]+|application\/(octet-stream|ogg))$/.test(ct)) { r.body?.cancel?.().catch?.(() => {}); throw new HttpError(502, "your Plex server didn't send a song"); }
    const h = { "Content-Type": t.type, "Cache-Control": "no-store", "Accept-Ranges": "bytes" };
    for (const [k, n] of [["content-length", "Content-Length"], ["content-range", "Content-Range"]]) { const v = r.headers.get(k); if (v) h[n] = v; }
    res.writeHead(r.status === 206 ? 206 : 200, h);
    if (req.method === "HEAD" || !r.body) { res.end(); r.body?.cancel?.().catch?.(() => {}); return; }
    const s = stalled(r.body, this.bodyTimeouts.stallMs);   // the browser may pause a preview for a while: only a stalled Plex ends it
    s.on("error", () => res.destroy());
    res.on("close", () => s.destroy());
    s.pipe(res);
  }
}

/** What a show keeps about a catalog song (show.audio.credit). */
export function creditOf(t) {
  return { trackId: t.id, source: t.source, title: t.title, creator: t.creator, ...(t.album ? { album: t.album } : {}), license: t.license, licenseName: t.licenseName,
    licenseUrl: t.licenseUrl, landing: t.landing, attribution: t.attribution };
}
