// A fake world for the music catalog (lib/music.js): Wikimedia Commons, the
// Internet Archive, Openverse and a Plex server, answering like the real ones
// (only what the catalog asks). Used by the unit tests and the e2e server
// (test/e2e/lib/server-launcher.js), so no test reaches the internet.
export const FAKE = {
  openverse: "https://openverse.test/v1",
  commons: "https://commons.test/w/api.php",
  archive: "https://archive.test",
  plex: "http://plex.test:32400",
  plexToken: "plex-token",
};
export const OV_IDS = ["0e0e0e0e-0000-4000-8000-000000000001", "0e0e0e0e-0000-4000-8000-000000000002"];

/** a short WAV (8 kHz, 8-bit): the "song" every fake source serves */
export function fakeWav(sec = 30) {
  const n = 8000 * sec, b = Buffer.alloc(44 + n);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write("data", 36); b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(30 * Math.sin(i / 5));
  return b;
}

const COMMONS = {
  "Jingle Bells (ISRC USUAN1100187).mp3": { mime: "audio/mpeg", duration: 102, license: "CC BY 3.0", licenseUrl: "https://creativecommons.org/licenses/by/3.0", artist: "Kevin MacLeod" },
  "Silent Nights - Concert Band - United States Air Force Band of the Rockies.mp3": { mime: "audio/mpeg", duration: 162, license: "Public domain", artist: "Composition: Franz Xaver Gruber; Performance: United States Air Force Band of the Rockies" },
  "Deck the Halls - Brass.ogg": { mime: "application/ogg", duration: 120, license: "CC BY-SA 4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0", artist: "<a href='x'>Brass Five</a>", mp3: true },
  "Jingle bell rock (cover).mp3": { mime: "audio/mpeg", duration: 130, license: "CC BY 4.0", artist: "Cover Band" },
  "A noncommercial carol.mp3": { mime: "audio/mpeg", duration: 150, license: "CC BY-NC 4.0", artist: "Someone" },
  "Jingle Bells chorus.mid": { mime: "audio/midi", duration: 16, license: "Public domain" },
  "LL-Q1860 (eng)-Someone-jingle bell.wav": { mime: "audio/wav", duration: 1, license: "CC BY-SA 4.0" },
};
const ARCHIVE_ITEMS = {
  DeckTheHalls_163: { metadata: { identifier: "DeckTheHalls_163", title: "Deck the Halls", creator: "United States Air Force Band", licenseurl: "http://creativecommons.org/publicdomain/mark/1.0/", collection: ["opensource_audio"] },
    files: [{ name: "Deck_the_Halls_USAFB.mp3", source: "original", length: "151.49", title: "Deck the Halls" }, { name: "Deck_the_Halls_USAFB.png", source: "derivative" }] },
  silent1912: { metadata: { identifier: "silent1912", title: "Silent Night", creator: "Elizabeth Spencer", date: "1912-01-01", collection: ["78rpm", "audio_music"] },
    files: [{ name: "01 - Silent Night - Elizabeth Spencer.mp3", source: "derivative", length: "03:20", title: "Silent Night" }, { name: "01 - Silent Night - Elizabeth Spencer.flac", source: "original" },
      { name: "02 - Silent Night - restored.mp3", source: "derivative", length: "03:18", title: "Silent Night" }] },
  nc_christmas: { metadata: { identifier: "nc_christmas", title: "Christmas songs", creator: "Nebe-Quartett", date: "1906-01-01", collection: ["78rpm"], licenseurl: "http://creativecommons.org/licenses/by-nc-sa/3.0/" },
    files: [{ name: "christmas.mp3", source: "original", length: "120" }] },
};
const PLEX_TRACK = {
  ratingKey: "501", type: "track", title: "Christmas Eve / Sarajevo 12/24", grandparentTitle: "Trans-Siberian Orchestra", parentTitle: "Christmas Eve and Other Stories", duration: 204000,
  grandparentRatingKey: "601", parentRatingKey: "701",
  Media: [{ container: "mp3", Part: [{ key: "/library/parts/9001/1/file.mp3", container: "mp3" }] }],
};

// an Apple Lossless track (only Safari plays it): Plex converts it to MP3 for us
const PLEX_TRACK2 = {
  ratingKey: "502", type: "track", title: "Wizards in Winter", grandparentTitle: "Trans-Siberian Orchestra", parentTitle: "The Lost Christmas Eve", duration: 185000,
  grandparentRatingKey: "601", parentRatingKey: "702", Media: [{ container: "mp3", Part: [{ key: "/library/parts/9002/1/file.mp3", container: "mp3" }] }],
};
const PLEX_ALAC = {
  ratingKey: "503", type: "track", title: "Easy on Me", grandparentTitle: "A Singer", parentTitle: "Thirty", duration: 224000,
  Media: [{ container: "mp4", audioCodec: "alac", Part: [{ key: "/library/parts/9003/1/file.m4a", container: "mp4" }] }],
};
export function fakeMusicFetch({ log = [] } = {}) {
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const song = fakeWav();
  const audio = (req) => {
    const range = req?.headers?.Range || req?.headers?.range;
    if (range) {
      const [a, b] = range.replace("bytes=", "").split("-").map(Number);
      const end = Number.isFinite(b) ? b : song.length - 1;
      return new Response(song.subarray(a, end + 1), { status: 206, headers: { "content-type": "audio/mpeg", "content-range": `bytes ${a}-${end}/${song.length}`, "content-length": String(end - a + 1) } });
    }
    return new Response(song, { headers: { "content-type": "audio/mpeg", "content-length": String(song.length) } });
  };
  const commonsPage = (title, i) => {
    const f = COMMONS[title.replace(/^File:/, "")];
    if (!f) return { title, missing: true };
    const url = `https://upload.commons.test/${encodeURIComponent(title)}`;
    const md = { LicenseShortName: { value: f.license }, ObjectName: { value: title.replace(/^File:/, "").replace(/\.\w+$/, "") } };
    if (f.licenseUrl) md.LicenseUrl = { value: f.licenseUrl };
    if (f.artist) md.Artist = { value: f.artist };
    return { title, index: i + 1, videoinfo: [{ url, mime: f.mime, duration: f.duration, extmetadata: md,
      derivatives: f.mp3 ? [{ src: url + "/x.mp3", type: "audio/mpeg" }] : [] }] };
  };
  return async (url, init = {}) => {
    const u = new URL(url);
    log.push(u.href);
    if (u.hostname === "openverse.test") {
      const r = id => ({ id, title: id === OV_IDS[0] ? "Christmas Waltz" : "Snowy Night", creator: "Jamendo Artist", source: "jamendo", license: "by-sa", license_version: "3.0",
        license_url: "https://creativecommons.org/licenses/by-sa/3.0/", foreign_landing_url: "https://www.jamendo.com/track/1", url: `https://files.openverse.test/${id}.mp3`, filetype: "mp3", duration: 180000 });
      if (u.pathname === "/v1/audio/") return json({ result_count: 2, page_count: 1, results: OV_IDS.map(r) });
      const id = OV_IDS.find(x => u.pathname === `/v1/audio/${x}/`);
      return id ? json(r(id)) : json({}, 404);
    }
    if (u.hostname === "files.openverse.test" || u.hostname === "upload.commons.test") return audio(init);
    if (u.hostname === "commons.test") {
      const p = u.searchParams;
      if (p.get("titles")) return json({ batchcomplete: true, query: { pages: p.get("titles").split("|").map(commonsPage) } });
      if (p.get("generator") === "search") {
        const words = p.get("gsrsearch").toLowerCase().replace("filetype:audio", "").replace(/intitle:|"/g, " ").split(/\s+/).filter(Boolean);
        // like Commons: a title (intitle:) in the file's name; other words anywhere on the page (the description names the artist)
        const inTitle = /intitle:/.test(p.get("gsrsearch"));
        const hits = Object.keys(COMMONS).filter(t => words.some(w => `${t} ${inTitle ? "" : COMMONS[t].artist || ""}`.toLowerCase().includes(w.replace(/s$/, ""))));
        return json({ batchcomplete: true, query: { pages: hits.map((t, i) => commonsPage("File:" + t, i)) } });
      }
      return json({ error: "bad request" }, 400);
    }
    if (u.hostname === "archive.test") {
      if (u.pathname === "/advancedsearch.php") {
        const [, fld, t] = u.searchParams.get("q").match(/^(?:(title|creator):)?\((.*?)\)/);
        const terms = t.toLowerCase().split(/\s+/), of = id => String(ARCHIVE_ITEMS[id].metadata[fld || "title"] || "").toLowerCase();
        const ids = Object.keys(ARCHIVE_ITEMS).filter(id => terms.some(w => of(id).includes(w.replace(/s$/, "")) || (!fld && String(ARCHIVE_ITEMS[id].metadata.creator).toLowerCase().includes(w))));
        return json({ response: { numFound: ids.length, docs: ids.map(identifier => ({ identifier })) } });
      }
      const m = u.pathname.match(/^\/metadata\/(.+)$/);
      if (m) return ARCHIVE_ITEMS[decodeURIComponent(m[1])] ? json(ARCHIVE_ITEMS[decodeURIComponent(m[1])]) : json({});
      if (u.pathname.startsWith("/download/")) return audio(init);
      return json({}, 404);
    }
    if (u.hostname === "plex.test") {
      const h = init.headers || {};
      if ((h["X-Plex-Token"] || u.searchParams.get("X-Plex-Token")) !== FAKE.plexToken) return new Response("Unauthorized", { status: 401 });
      if (u.pathname === "/identity") return json({ MediaContainer: { friendlyName: "Living Room", version: "1.41.0" } });
      if (u.pathname === "/library/sections") return json({ MediaContainer: { Directory: [{ type: "artist", title: "Music" }, { type: "movie", title: "Movies" }] } });
      if (u.pathname === "/hubs/search") {
        const q = (u.searchParams.get("query") || "").toLowerCase();
        const hit = /christmas|sarajevo|siberian/.test(q), tso = /siberian|orchestra/.test(q);
        return json({ MediaContainer: { Hub: [
          { type: "artist", Metadata: tso ? [{ type: "artist", ratingKey: "601", title: "Trans-Siberian Orchestra" }] : [] },
          { type: "album", Metadata: tso || /christmas/.test(q) ? [{ type: "album", ratingKey: "701", title: "Christmas Eve and Other Stories", parentTitle: "Trans-Siberian Orchestra", year: 1996 }] : [] },
          { type: "track", Metadata: hit ? [PLEX_TRACK] : /easy/.test(q) ? [PLEX_ALAC] : [] }] } });
      }
      if (u.pathname === "/library/metadata/601/allLeaves") return json({ MediaContainer: { Metadata: [PLEX_TRACK, PLEX_TRACK2] } });
      if (u.pathname === "/library/metadata/701/children") return json({ MediaContainer: { Metadata: [PLEX_TRACK] } });
      if (u.pathname === "/library/metadata/502") return json({ MediaContainer: { Metadata: [PLEX_TRACK2] } });
      if (u.pathname === "/library/parts/9002/1/file.mp3") return audio(init);
      if (u.pathname === "/library/metadata/501") return json({ MediaContainer: { Metadata: [PLEX_TRACK] } });
      if (u.pathname === "/library/metadata/503") return json({ MediaContainer: { Metadata: [PLEX_ALAC] } });
      if (u.pathname === "/library/parts/9003/1/file.m4a") return new Response(Buffer.from("....ftypM4A ....stsd........alac"), { headers: { "content-type": "audio/mp4" } });
      if (u.pathname === "/music/:/transcode/universal/start.mp3") {
        if (!h["X-Plex-Platform"]) return new Response("<html>400 Bad Request</html>", { status: 400, headers: { "content-type": "text/html" } });   // as Plex does
        if (u.searchParams.get("path") !== "/library/metadata/503") return json({}, 404);
        return audio(init);
      }
      if (u.pathname === "/library/parts/9001/1/file.mp3") return audio(init);
      return json({}, 404);
    }
    return json({ detail: "not found" }, 404);
  };
}
