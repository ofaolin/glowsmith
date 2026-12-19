// The music catalog (lib/music.js): Wikimedia Commons, the Internet Archive,
// Openverse and your Plex server (a fake world:
// music-fakes.js); adding a song to a show; the playlist order of shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startApp, api } from "./helpers.js";
import { MusicCatalog, parseLicense, licenseName, mayBeOwned, MUSIC_LICENSES } from "../lib/music.js";
import { FAKE, OV_IDS, fakeMusicFetch, fakeWav } from "./music-fakes.js";

const catalog = (extra = {}) => new MusicCatalog({ fetch: fakeMusicFetch(extra), api: FAKE.openverse, commonsApi: FAKE.commons, archive: FAKE.archive, ...extra });
const SONG = fakeWav();

test("licenses: what's offered, by name and by URL", () => {
  assert.deepEqual(MUSIC_LICENSES, ["cc0", "pdm", "by", "by-sa"], "only licenses that allow playing in public without asking");
  const L = (n, u) => parseLicense(n, u);
  assert.deepEqual(L("Public domain"), { license: "pdm", version: null });
  assert.deepEqual(L("CC0"), { license: "cc0", version: null });
  assert.deepEqual(L("CC BY 3.0"), { license: "by", version: "3.0" });
  assert.deepEqual(L("CC BY-SA 2.0 de"), { license: "by-sa", version: "2.0" });
  assert.deepEqual(L("", "http://creativecommons.org/publicdomain/mark/1.0/"), { license: "pdm", version: null });
  assert.deepEqual(L("", "https://creativecommons.org/licenses/by/4.0/"), { license: "by", version: "4.0" });
  for (const no of ["CC BY-NC 4.0", "CC BY-ND 3.0", "CC BY-NC-SA 2.5", "GFDL", "Copyrighted free use"]) assert.equal(L(no), null, no);
  assert.equal(L("", "http://creativecommons.org/licenses/by-nc-sa/3.0/"), null);
  assert.equal(licenseName("by-sa", "3.0"), "CC BY-SA 3.0");
  assert.equal(licenseName("own"), "Your music");
  assert.ok(mayBeOwned("Jingle bell rock") && mayBeOwned("Last Christmas") && !mayBeOwned("Jingle Bells") && !mayBeOwned("Silent Night"));
});

test("Wikimedia Commons: music only, MP3 where there is one, the performers, no clips or MIDI", async () => {
  const m = catalog();
  const r = await m.search({ source: "commons", q: "jingle bells deck" });
  const by = Object.fromEntries(r.tracks.map(t => [t.id, t]));
  assert.deepEqual(Object.keys(by).sort(), ["commons:Deck the Halls - Brass.ogg", "commons:Jingle Bells (ISRC USUAN1100187).mp3", "commons:Jingle bell rock (cover).mp3"].sort(),
    "no MIDI, no pronunciation clip, no non-commercial license");
  const deck = by["commons:Deck the Halls - Brass.ogg"];
  assert.equal(deck.type, "audio/mpeg", "the MP3 Commons made of an Ogg file");
  assert.match(deck.file, /x\.mp3$/);
  assert.equal(deck.creator, "Brass Five", "HTML stripped");
  assert.equal(deck.licenseName, "CC BY-SA 4.0");
  assert.match(deck.attribution, /Brass Five, CC BY-SA 4\.0, via Wikimedia Commons/);
  assert.equal(by["commons:Jingle bell rock (cover).mp3"].owned, true, "a cover of a song still under copyright is flagged");
  const silent = await m.track("commons:Silent Nights - Concert Band - United States Air Force Band of the Rockies.mp3");
  assert.equal(silent.creator, "United States Air Force Band of the Rockies", "the performers, not the composer");
  assert.equal(silent.license, "pdm");
  await assert.rejects(m.track("commons:A noncommercial carol.mp3"), e => e.status === 409 && /doesn't allow/.test(e.message));
  await assert.rejects(m.track("commons:Not there.mp3"), e => e.status === 404);
  await assert.rejects(m.track("commons:bad|name.mp3"), e => e.status === 400);
});

test("the Internet Archive: the military bands and pre-1926 78s; one per title; NC labels respected", async () => {
  const m = catalog();
  const r = await m.search({ source: "archive", q: "christmas silent deck" });
  const ids = r.tracks.map(t => t.id);
  assert.ok(ids.includes("archive:DeckTheHalls_163/Deck_the_Halls_USAFB.mp3"));
  const s = r.tracks.filter(t => t.id.startsWith("archive:silent1912/"));
  assert.equal(s.length, 1, "several transfers of the same side: one");
  assert.equal(s[0].license, "pdm", "a 78 from 1912 without a label: public domain");
  assert.equal(s[0].durationMs, 200000, "mm:ss lengths");
  assert.ok(!ids.some(x => x.startsWith("archive:nc_christmas/")), "the uploader's non-commercial label is respected");
  // the advanced search asks only for the bands and old 78s
  const log = [];
  await catalog({ log }).search({ source: "archive", q: "joy" });
  const q = new URL(log.find(x => x.includes("advancedsearch"))).searchParams.get("q");
  assert.match(q, /United States Air Force Band/);
  assert.match(q, /collection:78rpm AND date:\[1890-01-01 TO 19\d\d-12-31\]/);
  await assert.rejects(m.track("archive:../etc/passwd"), e => e.status === 400);
  await assert.rejects(m.track("archive:nc_christmas/christmas.mp3"), e => e.status === 409);
});

test("search by title, artist or album; nothing suggested for an empty search", async () => {
  const log = [];
  const m = catalog({ log });
  for (const source of ["commons", "archive", "openverse"]) assert.deepEqual((await m.search({ source, q: "" })).tracks, [], `${source}: nothing for nothing`);
  assert.equal(log.length, 0, "an empty search asks nobody");
  await assert.rejects(m.search({ source: "commons", q: "x", field: "composer" }), e => e.status === 400);
  // Openverse: title= / creator= instead of q=
  await m.search({ source: "openverse", q: "Waltz", field: "title" });
  await m.search({ source: "openverse", q: "Jamendo Artist", field: "artist" });
  const ov = log.filter(u => u.includes("openverse.test")).map(u => new URL(u).searchParams);
  assert.deepEqual([ov[0].get("title"), ov[0].get("q")], ["Waltz", null]);
  assert.deepEqual([ov[1].get("creator"), ov[1].get("q")], ["Jamendo Artist", null]);
  // Commons: a title in the file's name
  const c = await m.search({ source: "commons", q: "deck", field: "title" });
  assert.deepEqual(c.tracks.map(t => t.title), ["Deck the Halls - Brass"]);
  assert.match(new URL(log.find(u => u.includes("commons.test") && u.includes("gsrsearch"))).searchParams.get("gsrsearch"), /^intitle:"deck" filetype:audio$/);
  // the Internet Archive: by creator
  const a = await m.search({ source: "archive", q: "Elizabeth Spencer", field: "artist" });
  assert.deepEqual(a.tracks.map(t => t.creator), ["Elizabeth Spencer"]);
  assert.match(new URL(log.find(u => u.includes("advancedsearch"))).searchParams.get("q"), /^creator:\(Elizabeth Spencer\) AND mediatype:audio/);
  assert.equal(m.sources()[0].id, "plex", "your own music first");
  assert.ok(!m.sources().some(s => /christmas/i.test(s.name + s.hint)), "no seasonal defaults");
});

test("Plex: search your music, the token stays on the server, test the connection", async () => {
  let cfg = null;
  const m = new MusicCatalog({ fetch: fakeMusicFetch(), plex: () => cfg });
  await assert.rejects(m.search({ source: "plex", q: "christmas" }), e => e.status === 409 && /Settings → Music/.test(e.message));
  assert.equal(m.sources().find(s => s.id === "plex").configured, false);
  cfg = { url: FAKE.plex, token: FAKE.plexToken };
  assert.deepEqual((await m.search({ source: "plex", q: "" })).tracks, []);
  const r = await m.search({ source: "plex", q: "christmas" });
  assert.equal(r.tracks.length, 1);
  assert.deepEqual(r.albums, [{ key: "701", title: "Christmas Eve and Other Stories", artist: "Trans-Siberian Orchestra", year: 1996 }]);
  const t = r.tracks[0];
  assert.deepEqual([t.id, t.title, t.creator, t.album, t.type, t.licenseName], ["plex:501", "Christmas Eve / Sarajevo 12/24", "Trans-Siberian Orchestra", "Christmas Eve and Other Stories", "audio/mpeg", "Your music"]);
  assert.equal(t.url, "/api/music/preview/plex:501", "the browser listens through this server");
  assert.deepEqual([t.artistKey, t.albumKey], ["601", "701"]);
  // an artist: found, then all their songs; an album's songs; a field narrows the songs
  const byArtist = await m.search({ source: "plex", q: "siberian", field: "artist" });
  assert.deepEqual(byArtist.artists, [{ key: "601", name: "Trans-Siberian Orchestra" }]);
  assert.deepEqual((await m.search({ source: "plex", artist: "601" })).tracks.map(x => x.title), ["Christmas Eve / Sarajevo 12/24", "Wizards in Winter"]);
  assert.deepEqual((await m.search({ source: "plex", album: "701" })).tracks.map(x => x.title), ["Christmas Eve / Sarajevo 12/24"]);
  assert.deepEqual((await m.search({ source: "plex", q: "christmas", field: "title" })).tracks.map(x => x.title), ["Christmas Eve / Sarajevo 12/24"]);
  assert.deepEqual((await m.search({ source: "plex", q: "christmas", field: "artist" })).tracks, [], "no artist called that");
  await assert.rejects(m.search({ source: "plex", artist: "../x" }), e => e.status === 400);
  assert.ok(!JSON.stringify(r).includes(FAKE.plexToken), "the token is never in what the browser gets");
  assert.deepEqual(await m.plexTest({ url: FAKE.plex, token: FAKE.plexToken }), { ok: true, name: "Living Room", version: "1.41.0", libraries: ["Music"] });
  const bad = await m.plexTest({ url: FAKE.plex, token: "wrong" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /refused.*401/);
  await assert.rejects(m.track("plex:abc"), e => e.status === 400);
});

test("the app: sources, search, add a song from each source; Plex settings and previews", async t => {
  const s = await startApp({ musicFetch: fakeMusicFetch(), musicApi: FAKE.openverse, musicCommonsApi: FAKE.commons, musicArchive: FAKE.archive });
  t.after(() => s.close());
  let r = await api(s.base, "/api/music/sources");
  assert.deepEqual(r.json().sources.map(x => x.id), ["plex", "commons", "archive", "openverse"]);
  r = await api(s.base, "/api/music/search?source=commons&q=jingle&field=title");
  assert.ok(r.json().tracks.length >= 1);
  r = await api(s.base, "/api/music/search?source=picks");
  assert.equal(r.status, 400, "the Christmas picks are gone");
  r = await api(s.base, "/api/music/search?source=nope");
  assert.equal(r.status, 400);

  const show = (await api(s.base, "/api/shows", "POST", { name: "Carols", kind: "timeline" })).json();
  const add = trackId => api(s.base, `/api/shows/${show.id}/audio/catalog`, "POST", { trackId });
  for (const [id, credit] of [
    ["commons:Jingle Bells (ISRC USUAN1100187).mp3", { source: "commons", licenseName: "CC BY 3.0", creator: "Kevin MacLeod" }],
    ["archive:DeckTheHalls_163/Deck_the_Halls_USAFB.mp3", { source: "archive", licenseName: "Public domain", creator: "United States Air Force Band" }],
    [`openverse:${OV_IDS[0]}`, { source: "openverse", licenseName: "CC BY-SA 3.0", title: "Christmas Waltz" }],
  ]) {
    r = await add(id);
    assert.equal(r.status, 200, `${id}: ${r.text()}`);
    assert.equal(r.json().audio.type, "audio/mpeg");
    assert.equal(r.json().audio.credit.trackId, id);
    assert.deepEqual(Object.fromEntries(Object.keys(credit).map(k => [k, r.json().audio.credit[k]])), credit);
    assert.deepEqual(fs.readFileSync(s.app.shows.audioPath(show.id)), SONG);
  }
  r = await add("commons:A noncommercial carol.mp3");
  assert.equal(r.status, 409);
  r = await add("plex:501");
  assert.equal(r.status, 409, "no Plex server yet");
  assert.match(r.json().error, /Settings → Music/);

  // connect Plex: the token is saved, never sent back
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: "ftp://nope" } } });
  assert.equal(r.status, 400);
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: FAKE.plex + "/" } } });
  assert.equal(r.status, 400, "a token is needed the first time");
  r = await api(s.base, "/api/music/plex/test", "POST", { url: FAKE.plex, token: FAKE.plexToken });
  assert.equal(r.json().ok, true);
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: FAKE.plex + "/", token: FAKE.plexToken } } });
  assert.equal(r.status, 200, r.text());
  assert.deepEqual(r.json().music, { plex: { url: FAKE.plex, tokenSet: true } });
  assert.ok(!r.text().includes(FAKE.plexToken));
  r = await api(s.base, "/api/music/plex/test", "POST", {});
  assert.equal(r.json().name, "Living Room", "tests the saved one");
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: FAKE.plex } } });
  assert.equal(r.json().music.plex.tokenSet, true, "the URL changes, the token stays");
  r = await api(s.base, "/api/music/search?source=plex&q=sarajevo");
  assert.equal(r.json().tracks[0].id, "plex:501");
  // the preview streams from Plex through the server (ranges too)
  let p = await fetch(`${s.base}/api/music/preview/plex:501`);
  assert.equal(p.status, 200);
  assert.equal(p.headers.get("content-type"), "audio/mpeg");
  assert.equal((await p.arrayBuffer()).byteLength, SONG.length);
  p = await fetch(`${s.base}/api/music/preview/plex:501`, { headers: { Range: "bytes=0-99" } });
  assert.equal(p.status, 206);
  assert.equal((await p.arrayBuffer()).byteLength, 100);
  p = await fetch(`${s.base}/api/music/preview/plex:abc`);
  assert.equal(p.status, 404);
  // Apple Lossless on Plex: Plex converts it to MP3 (browsers other than Safari and the server can't play ALAC)
  r = await api(s.base, "/api/music/search?source=plex&q=easy");
  assert.deepEqual([r.json().tracks[0].type, r.json().tracks[0].converted], ["audio/mpeg", true]);
  r = await add("plex:503");
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().audio.type, "audio/mpeg");
  assert.match(r.json().audio.name, /\.mp3$/);
  assert.deepEqual(fs.readFileSync(s.app.shows.audioPath(show.id)), SONG, "the MP3 Plex made, not the ALAC file");
  // a song you own, from Plex: no license, its name as the credit
  r = await add("plex:501");
  assert.equal(r.status, 200, r.text());
  assert.deepEqual([r.json().audio.credit.source, r.json().audio.credit.license, r.json().audio.credit.title], ["plex", "own", "Christmas Eve / Sarajevo 12/24"]);
  // disconnect
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: null } });
  assert.equal(r.json().music.plex, null);
  r = await api(s.base, "/api/music/search?source=plex&q=christmas");
  assert.equal(r.status, 409);

  // the listen API carries the credit while the show plays (the player is faked: only its status is read)
  r = await add("commons:Jingle Bells (ISRC USUAN1100187).mp3");
  const real = s.app.player.status.bind(s.app.player);
  s.app.player.status = () => ({ ...real(), state: "playing", mode: "show", showId: show.id, positionMs: 0, durationMs: 60000 });
  r = await api(s.base, "/api/listen");
  assert.equal(r.json().credit.title, "Jingle Bells (ISRC USUAN1100187)");
  s.app.player.status = real;
  // an Apple Lossless upload is refused, with what to do
  const alac = Buffer.concat([Buffer.from("\0\0\0\x20ftypM4A \0\0\0\0M4A mp42isom"), Buffer.alloc(200), Buffer.from("\0\0\0\x58stsd\0\0\0\0\0\0\0\x01\0\0\0\x48alac"), Buffer.alloc(5000)]);
  r = await fetch(`${s.base}/api/shows/${show.id}/audio`, { method: "PUT", body: alac, headers: { "content-type": "audio/mp4", "x-filename": "song.m4a" } });
  assert.equal(r.status, 415);
  assert.match((await r.json()).error, /Apple Lossless.*Create AAC Version/);
  assert.deepEqual(fs.readFileSync(s.app.shows.audioPath(show.id)), SONG, "the song it had stays");
  // uploading your own file drops the credit
  r = await fetch(`${s.base}/api/shows/${show.id}/audio`, { method: "PUT", body: SONG, headers: { "content-type": "audio/mpeg", "x-filename": "mine.mp3" } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).audio.credit, undefined);
});

test("shows: the playlist order", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const mk = async name => (await api(s.base, "/api/shows", "POST", { name, kind: "timeline" })).json().id;
  const a = await mk("A"), b = await mk("B"), c = await mk("C");
  let r = await api(s.base, "/api/shows/order", "POST", { ids: [c, a, b] });
  assert.equal(r.status, 200, r.text());
  assert.deepEqual(r.json().shows.map(x => x.name), ["C", "A", "B"]);
  assert.deepEqual((await api(s.base, "/api/shows")).json().shows.map(x => x.name), ["C", "A", "B"]);
  for (const ids of [[c, a], [c, a, a], [c, a, "sh_nope"]]) {
    r = await api(s.base, "/api/shows/order", "POST", { ids });
    assert.equal(r.status, 409, JSON.stringify(ids));
  }
  r = await api(s.base, "/api/shows/order", "POST", { ids: "nope" });
  assert.equal(r.status, 400);
  r = await api(s.base, "/api/shows/order");
  assert.equal(r.status, 405);
});

const delay = ms => new Promise(r => setTimeout(r, ms));
// the fake music world, with the song's bytes coming slowly: `chunks` of 10 bytes, one every `everyMs`; stallAfter: then nothing more
function slowSongFetch({ chunks = 6, everyMs = 60, stallAfter = Infinity, pulls = { n: 0 }, chunkBytes = 10 } = {}) {
  const base = fakeMusicFetch();
  return async (url, init) => {
    if (!new URL(url).hostname.startsWith("upload.commons")) return base(url, init);
    let i = 0;
    const body = new ReadableStream({
      async pull(c) {
        pulls.n++;
        if (i >= stallAfter) return new Promise(() => {});   // nothing ever again
        await delay(everyMs);
        c.enqueue(new Uint8Array(chunkBytes).fill(i));
        if (++i >= chunks) c.close();
      },
    });
    return new Response(body, { headers: { "content-type": "audio/mpeg" } });
  };
}
const JINGLE = "commons:Jingle Bells (ISRC USUAN1100187).mp3";

test("a song's download: the time limit covers the headers; the body may take as long as it keeps moving; a stalled one ends", async () => {
  const read = async stream => { const parts = []; for await (const c of stream) parts.push(c); return Buffer.concat(parts); };
  // slower than the headers' limit, but moving: it completes
  let m = new MusicCatalog({ fetch: slowSongFetch({ chunks: 6, everyMs: 60 }), commonsApi: FAKE.commons, bodyTimeouts: { headersMs: 100, stallMs: 150 } });
  const { stream, size } = await m.open(JINGLE);
  assert.equal(size, null);
  assert.equal((await read(stream)).length, 60);
  // one that stops moving ends with an error (and the download is cancelled with it)
  m = new MusicCatalog({ fetch: slowSongFetch({ chunks: 6, everyMs: 20, stallAfter: 2 }), commonsApi: FAKE.commons, bodyTimeouts: { headersMs: 100, stallMs: 150 } });
  const t0 = Date.now();
  await assert.rejects(read((await m.open(JINGLE)).stream), /stalled/);
  assert.ok(Date.now() - t0 < 1000, `ended promptly (${Date.now() - t0} ms)`);
  // a reader that pauses (a browser with its preview buffer full) isn't a stall: the clock only runs while we wait on the far end
  m = new MusicCatalog({ fetch: slowSongFetch({ chunks: 4, everyMs: 5, chunkBytes: 64 * 1024 }), commonsApi: FAKE.commons, bodyTimeouts: { headersMs: 100, stallMs: 150 } });
  const paused = (await m.open(JINGLE)).stream;
  const first = await new Promise(r => paused.once("readable", () => r(paused.read())));
  assert.ok(first?.length > 0);
  await delay(400);
  assert.equal((await read(paused)).length + first.length, 4 * 64 * 1024);
});

test("deleting a show while its catalog song downloads: the download stops, the request says 404", async t => {
  const pulls = { n: 0 };
  const s = await startApp({ musicFetch: slowSongFetch({ chunks: 100, everyMs: 15, pulls }), musicCommonsApi: FAKE.commons });
  t.after(() => s.close());
  const show = (await api(s.base, "/api/shows", "POST", { name: "Gone", kind: "timeline" })).json();
  const adding = api(s.base, `/api/shows/${show.id}/audio/catalog`, "POST", { trackId: JINGLE });
  await delay(200);
  assert.ok(pulls.n > 3 && pulls.n < 60, `downloading (${pulls.n} chunks)`);
  assert.equal((await api(s.base, `/api/shows/${show.id}`, "DELETE")).status, 200);
  const t0 = Date.now(), r = await adding;
  assert.equal(r.status, 404, r.text());
  assert.ok(Date.now() - t0 < 500, "answered as soon as the show was gone");
  const n = pulls.n;
  await delay(150);
  assert.equal(pulls.n, n, "nothing more is fetched");
  assert.deepEqual(fs.readdirSync(s.app.shows.dir), [], "no file left behind");
});
