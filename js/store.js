// Remembers the way in (family link or owner sign-in) and keeps a copy of the photo list,
// so the app opens instantly and still works on a slow connection.
(function () {
  const KEY = "momphotos.source.v1";
  const PREFS = "momphotos.prefs.v1";
  const DB = "momphotos";
  const STORE = "library";

  function getSource() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || "null");
    } catch (e) {
      return null;
    }
  }
  function setSource(src) {
    if (src) localStorage.setItem(KEY, JSON.stringify(src));
    else localStorage.removeItem(KEY);
  }
  function sourceId(src) {
    if (!src) return "none";
    return src.type === "link" ? "link:" + src.code : "owner:" + (src.host || "") + ":" + (src.uid || "me");
  }

  function getPrefs() {
    try {
      return Object.assign({ textSize: "large", showSeconds: 8 }, JSON.parse(localStorage.getItem(PREFS) || "{}"));
    } catch (e) {
      return { textSize: "large", showSeconds: 8 };
    }
  }
  function setPrefs(p) {
    localStorage.setItem(PREFS, JSON.stringify(p));
  }

  // Favorites live only on this device, one list per photo source. Each is the pCloud file id
  // plus its path, so a favorite survives the photo list being rebuilt.
  const FAVS = "momphotos.favs.v1";
  function allFavs() {
    try {
      const v = JSON.parse(localStorage.getItem(FAVS) || "{}");
      return v && typeof v === "object" ? v : {};
    } catch (e) {
      return {};
    }
  }
  function getFavs(srcId) {
    const list = allFavs()[srcId];
    return Array.isArray(list) ? list : [];
  }
  function setFavs(srcId, list) {
    const all = allFavs();
    all[srcId] = list;
    try {
      localStorage.setItem(FAVS, JSON.stringify(all));
      return true;
    } catch (e) {
      return false;
    }
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("no indexedDB"));
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadLibrary(id) {
    try {
      const db = await openDb();
      return await new Promise((resolve) => {
        const req = db.transaction(STORE).objectStore(STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async function saveLibrary(id, lib) {
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(lib, id);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    } catch (e) {
      /* cache is optional */
    }
  }

  async function clearAll() {
    setSource(null);
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).clear();
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    } catch (e) {
      /* nothing cached */
    }
  }

  window.Store = { getSource, setSource, sourceId, getPrefs, setPrefs, getFavs, setFavs, loadLibrary, saveLibrary, clearAll };
})();
