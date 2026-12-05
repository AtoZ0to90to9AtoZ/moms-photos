// Talks to pCloud's public HTTP API straight from the browser. No server of our own.
// Two ways in:
//   "link":  a pCloud public folder link. No account or sign-in needed.
//   "owner": the account owner signs in with pCloud (OAuth, token flow).
(function () {
  const CFG = window.PHOTO_APP_CONFIG || {};
  const REGION_HOSTS = { 1: "api.pcloud.com", 2: "eapi.pcloud.com" };

  class PCloudError extends Error {
    constructor(code, message) {
      super(message || "pCloud error " + code);
      this.code = code;
    }
  }

  // Accepts a bare code or any pCloud public link and returns { code, host }.
  function parseFamilyLink(input) {
    if (!input) return null;
    const text = String(input).trim();
    let code = null;
    let host = null;
    try {
      const url = new URL(text);
      code = url.searchParams.get("code");
      if (!code && url.hash) code = new URLSearchParams(url.hash.slice(1)).get("code");
      if (/^e[0-9]*\.pcloud\.link$/i.test(url.hostname) || /^e\.pcloud\.com$/i.test(url.hostname)) host = REGION_HOSTS[2];
      else if (/pcloud\.(link|com)$/i.test(url.hostname)) host = REGION_HOSTS[1];
    } catch (e) {
      code = text;
    }
    if (!code || !/^[A-Za-z0-9_-]{4,}$/.test(code)) return null;
    return { code, host };
  }

  class PCloud {
    // source: { type: "link", code, host? } or { type: "owner", token, host }
    constructor(source) {
      this.source = source;
      this.thumbCache = new Map(); // key -> { url, until }
      this.pending = new Map(); // key -> [resolve...]
      this.queue = [];
      this.flushTimer = null;
    }

    get host() {
      return CFG.apiHostOverride || this.source.host || REGION_HOSTS[1];
    }

    base(host) {
      return (CFG.apiProtocol || "https") + "://" + (host || this.host);
    }

    authParams() {
      if (this.source.type === "owner") return { access_token: this.source.token };
      return { code: this.source.code };
    }

    url(method, params, host) {
      const q = new URLSearchParams(Object.assign({}, this.authParams(), params || {}));
      return this.base(host) + "/" + method + "?" + q.toString();
    }

    async call(method, params) {
      const tryHost = async (host) => {
        let res;
        try {
          res = await fetch(this.url(method, params, host), { referrerPolicy: "no-referrer", credentials: "omit" });
        } catch (e) {
          throw new PCloudError("network", "Can't reach pCloud. Check the internet connection.");
        }
        if (!res.ok) throw new PCloudError("http" + res.status, "pCloud answered with error " + res.status + ".");
        const data = await res.json();
        if (data.result !== 0) throw new PCloudError(data.result, data.error);
        return data;
      };
      // A family link may live in the US or EU region; if we don't know which, try both once.
      if (this.source.type === "link" && !this.source.hostConfirmed && !CFG.apiHostOverride) {
        const first = this.source.host || REGION_HOSTS[1];
        const second = first === REGION_HOSTS[1] ? REGION_HOSTS[2] : REGION_HOSTS[1];
        try {
          const data = await tryHost(first);
          this.source.host = first;
          this.source.hostConfirmed = true;
          return data;
        } catch (e) {
          if (e.code !== 7001) throw e;
          const data = await tryHost(second);
          this.source.host = second;
          this.source.hostConfirmed = true;
          return data;
        }
      }
      return tryHost();
    }

    // Returns the root folder's metadata with every subfolder's contents filled in.
    async loadTree() {
      if (this.source.type === "link") {
        const data = await this.call("showpublink", {});
        return data.metadata;
      }
      const params = { recursive: 1 };
      if (CFG.ownerRootPath) params.path = CFG.ownerRootPath;
      else params.folderid = 0;
      const data = await this.call("listfolder", params);
      return data.metadata;
    }

    // ---- Thumbnails ----
    // Asks for thumbnail links in batches (one API call per ~100 photos).
    thumbUrl(fileid, size, crop) {
      const key = fileid + ":" + size + ":" + (crop ? 1 : 0);
      const hit = this.thumbCache.get(key);
      if (hit && hit.until > Date.now()) return Promise.resolve(hit.url);
      return new Promise((resolve) => {
        if (this.pending.has(key)) {
          this.pending.get(key).push(resolve);
          return;
        }
        this.pending.set(key, [resolve]);
        this.queue.push({ fileid, size, crop: crop ? 1 : 0, key });
        if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 40);
      });
    }

    async flush() {
      this.flushTimer = null;
      const groups = new Map();
      for (const item of this.queue.splice(0)) {
        const g = item.size + ":" + item.crop;
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(item);
      }
      for (const items of groups.values()) {
        for (let i = 0; i < items.length; i += 100) this.fetchThumbBatch(items.slice(i, i + 100));
      }
    }

    async fetchThumbBatch(items) {
      const { size, crop } = items[0];
      const method = this.source.type === "link" ? "getpubthumbslinks" : "getthumbslinks";
      const params = { fileids: items.map((i) => i.fileid).join(","), size };
      if (crop) params.crop = 1;
      let byId = new Map();
      try {
        const data = await this.call(method, params);
        for (const t of data.thumbs || []) {
          if (t.result === 0 && t.hosts && t.hosts.length) {
            byId.set(String(t.fileid), { url: contentBase(t.hosts[0]) + t.path, until: expiry(t.expires) });
          }
        }
      } catch (e) {
        byId = new Map();
      }
      for (const item of items) {
        const got = byId.get(String(item.fileid));
        const url = got ? got.url : this.directThumbUrl(item.fileid, item.size, item.crop);
        if (got) this.thumbCache.set(item.key, got);
        for (const resolve of this.pending.get(item.key) || []) resolve(url);
        this.pending.delete(item.key);
      }
    }

    // A thumbnail served straight by the API server. Used when a link fails.
    directThumbUrl(fileid, size, crop) {
      const method = this.source.type === "link" ? "getpubthumb" : "getthumb";
      const params = { fileid, size };
      if (crop) params.crop = 1;
      return this.url(method, params);
    }

    // ---- Full files ----
    async fileUrl(fileid, opts) {
      const method = this.source.type === "link" ? "getpublinkdownload" : "getfilelink";
      const params = { fileid };
      if (opts && opts.download) params.forcedownload = 1;
      const data = await this.call(method, params);
      return contentBase(data.hosts[0]) + data.path;
    }

    // Reads a small text file (the optional index.json) from the photos folder.
    async textFile(fileid) {
      const method = this.source.type === "link" ? "getpubtextfile" : "gettextfile";
      try {
        const res = await fetch(this.url(method, { fileid }), { referrerPolicy: "no-referrer", credentials: "omit" });
        if (res.ok) {
          const text = await res.text();
          // An error comes back as {"result": N, "error": "..."}; a real file is returned as-is.
          if (!/^\s*\{\s*"result"\s*:\s*[1-9]/.test(text)) return text;
        }
      } catch (e) { /* try the download link below */ }
      const res = await fetch(await this.fileUrl(fileid), { referrerPolicy: "no-referrer", credentials: "omit" });
      if (!res.ok) throw new PCloudError("http" + res.status, "Couldn't read " + fileid);
      return res.text();
    }

    // Download link for a whole folder as one .zip, built by pCloud.
    zipUrl(folderid, filename) {
      const method = this.source.type === "link" ? "getpubzip" : "getzip";
      return this.url(method, { folderid, forcedownload: 1, filename: filename.replace(/[\\/:*?"<>|]+/g, " ").trim() + ".zip" });
    }

    async checkOwner() {
      if (this.source.type !== "owner") return null;
      return this.call("userinfo", {});
    }
  }

  function contentBase(hostname) {
    return (CFG.contentProtocol || "https") + "://" + hostname;
  }

  function expiry(text) {
    const t = Date.parse(text);
    // Use the link for a while less than pCloud allows, so it never dies mid-view.
    if (isNaN(t)) return Date.now() + 30 * 60 * 1000;
    return Math.min(t - 5 * 60 * 1000, Date.now() + 3 * 60 * 60 * 1000);
  }

  function authorizeUrl(state) {
    const q = new URLSearchParams({
      client_id: CFG.pcloudClientId,
      response_type: "token",
      redirect_uri: redirectUri(),
      state,
    });
    return (CFG.authorizeUrl || "https://my.pcloud.com/oauth2/authorize") + "?" + q.toString();
  }

  // pCloud needs a web address to send the owner back to. Pages opened from disk
  // (the desktop app) have none, so there the configured address is required.
  function redirectUri() {
    if (CFG.redirectUri) return CFG.redirectUri;
    if (!/^https?:$/.test(location.protocol)) return "";
    return location.origin + location.pathname;
  }

  // Reads "#access_token=...&locationid=...&hostname=..." after pCloud sends the owner back.
  function readOAuthReturn(hash) {
    const p = new URLSearchParams((hash || "").replace(/^#/, ""));
    const token = p.get("access_token");
    if (!token) return null;
    const host = p.get("hostname") || REGION_HOSTS[p.get("locationid")] || REGION_HOSTS[1];
    return { token, host, state: p.get("state") };
  }

  window.PCloud = PCloud;
  window.PCloudError = PCloudError;
  window.pcloudHelpers = { parseFamilyLink, authorizeUrl, redirectUri, readOAuthReturn, REGION_HOSTS };
})();
