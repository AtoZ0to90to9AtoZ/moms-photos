// Turns pCloud's folder tree into a searchable photo library.
// File names look like "2002-06-14 1530 Ruins at Delphi.jpg";
// folder names look like "2002-06 Trip to Greece".
(function (root) {
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];
  const MEDIA_EXT = /\.(jpe?g|png|gif|webp|heic|heif|bmp|tiff?|mp4|mov|m4v|3gp|avi|mkv|webm)$/i;
  const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|avi|mkv|webm)$/i;

  // "2010-03 St Patrick's Day Parade" -> { year: 2010, month: 3, day: null, time: null, title: "St Patrick's Day Parade" }
  function parseName(name) {
    // "Undated" is how the home server marks files and folders with no date.
    const base = String(name).replace(/\.[A-Za-z0-9]{2,5}$/, "").replace(/^\s*undated\b[\s_\-–—:,]*/i, "");
    const m = base.match(/^\s*((?:18|19|20)\d{2})(?:[-_.](\d{1,2}))?(?:[-_.](\d{1,2}))?(?:[ _T]+(\d{2})[:.]?(\d{2})(?:[:.]?\d{2})?)?(?![0-9])\s*[-_–—:,]*\s*(.*)$/);
    if (!m) return { year: null, month: null, day: null, hour: null, minute: null, title: base.trim() };
    const year = +m[1];
    const month = m[2] && +m[2] >= 1 && +m[2] <= 12 ? +m[2] : null;
    const day = month && m[3] && +m[3] >= 1 && +m[3] <= 31 ? +m[3] : null;
    const hour = day && m[4] && +m[4] < 24 ? +m[4] : null;
    const minute = hour !== null && m[5] && +m[5] < 60 ? +m[5] : null;
    return { year, month, day, hour, minute, title: (m[6] || "").trim() };
  }

  // Camera file names like PA080001, IMG_0042, DSC_0012 or IMG_20031008_090233 say nothing to the family.
  function isCameraName(title) {
    return /^(?:[A-Z]{1,5}[ _\-]?|[A-Za-z]{1,5}[_\-])?\d{3,}[A-Za-z0-9_\-]*(?:\s*\(\d+\))?$/.test(String(title).trim());
  }

  function dateLabel(p, withTime) {
    if (!p.year) return "";
    let s = "";
    if (p.month) s += MONTHS[p.month - 1] + " ";
    if (p.day) s += p.day + ", ";
    s += p.year;
    if (withTime && p.hour !== null && p.minute !== null) {
      const h12 = ((p.hour + 11) % 12) + 1;
      s += " at " + h12 + ":" + String(p.minute).padStart(2, "0") + (p.hour < 12 ? " AM" : " PM");
    }
    return s;
  }

  function normalize(text) {
    return String(text)
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/['’`]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function dateWords(p) {
    const words = [];
    if (p.year) words.push(String(p.year), String(Math.floor(p.year / 10) * 10) + "s");
    if (p.month) words.push(MONTHS[p.month - 1], MONTHS[p.month - 1].slice(0, 3));
    return words.join(" ");
  }

  function isMedia(item) {
    if (item.isfolder) return false;
    if (item.category === 1 || item.category === 2) return true;
    if (item.contenttype && /^(image|video)\//.test(item.contenttype)) return true;
    return MEDIA_EXT.test(item.name || "");
  }

  function isVideo(item) {
    return item.category === 2 || /^video\//.test(item.contenttype || "") || VIDEO_EXT.test(item.name || "");
  }

  // Builds { folders: [...], photos: [...] } from listfolder/showpublink metadata.
  function buildLibrary(rootMeta, index) {
    const folders = [];
    const photos = [];

    function walk(node, parentPath, parentIdx, parentRel) {
      const isRoot = parentIdx === null;
      const name = isRoot ? "" : node.name;
      const path = isRoot ? "" : (parentPath ? parentPath + " / " : "") + name;
      const rel = isRoot ? "" : (parentRel ? parentRel + "/" : "") + name;
      const fp = parseName(name);
      const folder = {
        idx: folders.length,
        id: node.folderid,
        name,
        path,
        parentPath: parentPath || "",
        parent: parentIdx,
        rel,
        children: [],
        parsed: fp,
        photoIdx: [],
        sort: "",
        haystack: "",
      };
      folders.push(folder);
      if (!isRoot) folders[parentIdx].children.push(folder.idx);
      const contents = (node.contents || []).slice();
      for (const item of contents) {
        if (item.isfolder) continue;
        if (!isMedia(item)) continue;
        const p = parseName(item.name);
        // A photo with no date in its own name borrows its folder's date.
        const eff = p.year ? p : Object.assign({}, fp, { title: p.title });
        const photo = {
          idx: photos.length,
          id: item.fileid,
          name: item.name,
          rel: (rel ? rel + "/" : "") + item.name,
          folder: folder.idx,
          video: isVideo(item),
          size: item.size || 0,
          parsed: eff,
          title: (eff.title && !isCameraName(eff.title) ? eff.title : "") || albumTitle(folder) || eff.title || item.name,
          sort: sortKey(eff, item.name),
          description: "",
          keywords: [],
          people: [],
          haystack: "",
        };
        photo.haystack = photoHaystack(photo, folder);
        photos.push(photo);
        folder.photoIdx.push(photo.idx);
      }
      folder.photoIdx.sort((a, b) => (photos[a].sort < photos[b].sort ? -1 : photos[a].sort > photos[b].sort ? 1 : 0));
      for (const item of contents) if (item.isfolder) walk(item, path, folder.idx, rel);
    }

    walk(rootMeta, "", null, "");
    const people = applyIndex(folders, photos, index);

    for (const f of folders) {
      f.sort = sortKey(f.parsed, f.path);
      f.haystack = normalize([f.name, f.parsed.title, dateWords(f.parsed), f.parentPath].join(" "));
      // A folder with no date of its own sorts by its oldest dated photo.
      if (!f.parsed.year) {
        const first = f.photoIdx.map((i) => photos[i]).find((ph) => ph.parsed.year);
        if (first) f.sort = first.sort.slice(0, 16) + "~" + f.path;
      }
    }
    for (const f of folders) {
      f.children.sort((a, b) => (folders[a].sort < folders[b].sort ? -1 : folders[a].sort > folders[b].sort ? 1 : 0));
    }
    return { folders, photos, people, splash: index && typeof index.splash === "string" ? index.splash : "", builtAt: Date.now() };
  }

  function photoHaystack(photo, folder) {
    return normalize([photo.title, photo.name, dateWords(photo.parsed), folder.name, folder.parentPath,
      photo.description, (photo.keywords || []).join(" "), (photo.people || []).join(" ")].join(" "));
  }

  // Optional index.json (built on the home server) adds titles, descriptions, keywords,
  // people and exact dates. Photos are matched by path inside the shared folder, then by file name.
  // { "splash": "path/or/name.jpg",
  //   "photos": [ { "path": "2002-06 Trip to Greece/2002-06-14 1530 Ruins.jpg", "sha": "...",
  //                 "date": "2002-06-14T15:30", "title": "...", "description": "...",
  //                 "keywords": ["..."], "people": ["Mom", "Dad"] } ] }
  function applyIndex(folders, photos, index) {
    const entries = index && Array.isArray(index.photos) ? index.photos : [];
    if (entries.length) {
      const byRel = new Map();
      const byName = new Map();
      for (const p of photos) {
        byRel.set(p.rel.toLowerCase(), p);
        const n = p.name.toLowerCase();
        byName.set(n, byName.has(n) ? null : p); // null = name used twice, can't match by name
      }
      for (const e of entries) {
        if (!e || typeof e !== "object") continue;
        let rel = String(e.path || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
        let p = byRel.get(rel);
        if (!p) {
          // The index may include the shared folder's own name, or a longer path from the server.
          const hit = rel ? findBySuffix(byRel, rel) : null;
          p = hit || byName.get(rel.split("/").pop()) || (e.name ? byName.get(String(e.name).toLowerCase()) : null);
        }
        if (!p) continue;
        if (typeof e.title === "string" && e.title.trim()) p.title = e.title.trim();
        if (typeof e.description === "string") p.description = e.description.trim();
        if (Array.isArray(e.keywords)) p.keywords = e.keywords.filter((k) => typeof k === "string").map((k) => k.trim()).filter(Boolean);
        if (Array.isArray(e.people)) p.people = e.people.filter((k) => typeof k === "string").map((k) => k.trim()).filter(Boolean);
        if (typeof e.date === "string") {
          const m = e.date.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?(?:[T ](\d{2}):?(\d{2}))?/);
          if (m) {
            const d = { year: +m[1], month: +m[2] || null, day: m[3] ? +m[3] : null, hour: m[4] ? +m[4] : null, minute: m[5] ? +m[5] : null, title: p.title };
            if (d.month && d.month <= 12) {
              p.parsed = d;
              p.sort = sortKey(d, p.name);
            }
          }
        }
        if (e.sha) p.sha = String(e.sha);
        p.haystack = photoHaystack(p, folders[p.folder]);
      }
      for (const f of folders) f.photoIdx.sort((a, b) => (photos[a].sort < photos[b].sort ? -1 : photos[a].sort > photos[b].sort ? 1 : 0));
    }
    const people = new Map();
    for (const p of photos) {
      for (const name of p.people || []) {
        const key = name.toLowerCase();
        if (!people.has(key)) people.set(key, { name, photoIdx: [] });
        people.get(key).photoIdx.push(p.idx);
      }
    }
    const list = [...people.values()];
    for (const person of list) person.photoIdx.sort((a, b) => (photos[a].sort < photos[b].sort ? -1 : 1));
    list.sort((a, b) => b.photoIdx.length - a.photoIdx.length || a.name.localeCompare(b.name));
    return list;
  }

  // "/srv/photos/Mom's Photos/2002-06 Trip/x.jpg" -> try "Mom's Photos/2002-06 Trip/x.jpg", then "2002-06 Trip/x.jpg"...
  function findBySuffix(byRel, rel) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const hit = byRel.get(parts.slice(i).join("/"));
      if (hit) return hit;
    }
    return null;
  }

  // Photos taken on today's month and day in earlier years. If none, the same week.
  function onThisDay(lib, now) {
    now = now || new Date();
    const year = now.getFullYear();
    const pick = (spread) => {
      const out = [];
      for (const p of lib.photos) {
        const d = p.parsed;
        if (!d.year || !d.month || !d.day || d.year >= year) continue;
        const then = new Date(year, d.month - 1, d.day);
        const diff = Math.round((then - new Date(year, now.getMonth(), now.getDate())) / 86400000);
        if (Math.abs(diff) <= spread) out.push(p.idx);
      }
      out.sort((a, b) => (lib.photos[a].sort < lib.photos[b].sort ? -1 : 1));
      return out;
    };
    let photos = pick(0);
    if (photos.length) return { label: "On this day", photos };
    photos = pick(3);
    return { label: "This week, years ago", photos };
  }

  function yearsAgo(p, now) {
    const n = (now || new Date()).getFullYear() - p.parsed.year;
    return n === 1 ? "1 year ago" : n + " years ago";
  }

  function sortKey(p, tieBreak) {
    if (!p.year) return "9999~" + String(tieBreak).toLowerCase();
    const pad = (n, w) => String(n === null || n === undefined ? 0 : n).padStart(w, "0");
    return pad(p.year, 4) + "-" + pad(p.month, 2) + "-" + pad(p.day, 2) + " " + pad(p.hour, 2) + pad(p.minute, 2) + "~" + String(tieBreak).toLowerCase();
  }

  // Albums = folders that hold photos, oldest first, grouped by year.
  function timeline(lib) {
    const albums = lib.folders.filter((f) => f.photoIdx.length > 0);
    albums.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
    const groups = [];
    for (const a of albums) {
      const year = a.sort.startsWith("9999") ? "Undated" : a.sort.slice(0, 4);
      let g = groups[groups.length - 1];
      if (!g || g.year !== year) groups.push((g = { year, albums: [] }));
      g.albums.push(a);
    }
    return groups;
  }

  // Every word typed must appear somewhere in the photo's title, date, or album name.
  function search(lib, query, limit) {
    const words = normalize(query).split(" ").filter(Boolean);
    if (!words.length) return { albums: [], photos: [], total: 0 };
    const match = (hay) => {
      const padded = " " + hay;
      return words.every((w) => padded.includes(" " + w) || (w.length >= 4 && hay.includes(w)));
    };
    const albums = lib.folders.filter((f) => f.photoIdx.length && match(f.haystack));
    albums.sort((a, b) => (a.sort < b.sort ? -1 : 1));
    const all = [];
    for (const p of lib.photos) if (match(p.haystack)) all.push(p.idx);
    all.sort((a, b) => (lib.photos[a].sort < lib.photos[b].sort ? -1 : 1));
    return { albums, photos: limit ? all.slice(0, limit) : all, all, total: all.length };
  }

  function albumTitle(f) {
    if (!f.name) return "All photos";
    return f.parsed.title || f.name;
  }

  function albumDate(f) {
    return dateLabel(f.parsed, false);
  }

  const api = { parseName, isCameraName, dateLabel, normalize, buildLibrary, timeline, search, albumTitle, albumDate, onThisDay, yearsAgo, MONTHS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Library = api;
})(typeof window !== "undefined" ? window : globalThis);
