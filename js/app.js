// The app's screens: connect, timeline, album, search, settings, and the photo viewer.
(function () {
  const CFG = window.PHOTO_APP_CONFIG || {};
  const { parseFamilyLink, authorizeUrl, redirectUri, readOAuthReturn } = window.pcloudHelpers;
  const L = window.Library;
  const host = window.photoAppHost || null; // set by the desktop (Electron) wrapper, absent on the web

  const GRID_THUMB = "320x320";
  const BIG_IMAGE = "2048x1024";
  const CHUNK = 240;
  const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

  const $ = (id) => document.getElementById(id);
  const main = $("main");
  const state = {
    source: null,
    pc: null,
    lib: null,
    folderById: new Map(),
    renderedBase: null,
    viewer: null, // { list, index }
    refreshing: false,
    installPrompt: null,
  };

  // ---------- small DOM helper ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "text") el.textContent = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }

  function toast(msg, ms) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), ms || 3500);
  }

  // ---------- routing (hash + history so the phone's Back button works) ----------
  function route() {
    const p = new URLSearchParams(location.hash.replace(/^#/, ""));
    return {
      album: p.get("album"), q: p.get("q"), settings: p.has("settings"), photo: p.get("photo"),
      view: p.get("view"), dir: p.get("dir"), person: p.get("person"), otd: p.has("otd"),
    };
  }

  function baseOf(hash) {
    const p = new URLSearchParams(hash.replace(/^#/, ""));
    p.delete("photo");
    return p.toString();
  }

  function navigate(params, replace) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) q.set(k, v);
    const hash = "#" + q.toString();
    const depth = (history.state && history.state.depth) || 0;
    if (replace) history.replaceState({ depth }, "", hash);
    else history.pushState({ depth: depth + 1 }, "", hash);
    render();
  }

  function goBack() {
    if (history.state && history.state.depth > 0) history.back();
    else navigate({}, true);
  }

  window.addEventListener("popstate", render);

  // ---------- start-up ----------
  async function start() {
    document.title = CFG.appName || "Photos";
    $("title").textContent = CFG.appName || "Photos";
    applyPrefs();
    wireChrome();
    registerServiceWorker();

    // Coming back from pCloud sign-in?
    const back = readOAuthReturn(location.hash);
    if (back) {
      const expected = sessionStorage.getItem("momphotos.oauthState");
      sessionStorage.removeItem("momphotos.oauthState");
      history.replaceState({ depth: 0 }, "", location.pathname + location.search);
      if (expected && back.state === expected) {
        Store.setSource({ type: "owner", token: back.token, host: back.host });
      } else {
        toast("Sign-in didn't finish. Please try again.");
      }
    }

    takeInviteLink();
    if (!history.state) history.replaceState({ depth: 0 }, "", location.hash || location.pathname + location.search);
    if (Store.getSource()) showSplash().then(hideSplash);
    await connect(Store.getSource());
  }

  // Opened from a family invite like  https://site/#link=CODE ?  Returns true if it held one.
  function takeInviteLink() {
    const p = new URLSearchParams(location.hash.replace(/^#/, ""));
    if (!p.get("link")) return false;
    const parsed = parseFamilyLink(p.get("link"));
    history.replaceState({ depth: 0 }, "", location.pathname + location.search);
    if (!parsed) {
      toast("That family link looks wrong. Ask Brian to send it again.");
      return true;
    }
    const old = Store.getSource();
    if (!old || old.type !== "link" || old.code !== parsed.code) Store.setSource({ type: "link", code: parsed.code, host: parsed.host });
    return true;
  }

  // The invite link tapped while the app is already open.
  window.addEventListener("hashchange", () => {
    if (takeInviteLink()) connect(Store.getSource());
  });

  async function connect(source) {
    state.source = source;
    state.lib = null;
    state.renderedBase = null;
    if (!source) {
      render();
      return;
    }
    state.pc = new PCloud(source);
    const cached = await Store.loadLibrary(Store.sourceId(source));
    if (cached) {
      setLibrary(cached);
      render();
      if (Date.now() - (cached.builtAt || 0) > REFRESH_AFTER_MS) refresh(false);
    } else {
      render();
      await refresh(true);
    }
  }

  function setLibrary(lib) {
    state.lib = lib;
    state.folderById = new Map(lib.folders.map((f) => [String(f.id), f]));
    state.personByName = new Map((lib.people || []).map((p) => [p.name.toLowerCase(), p]));
    // Photos inside each folder, counting its subfolders (for the folder view).
    state.deep = new Array(lib.folders.length).fill(0);
    for (let i = lib.folders.length - 1; i >= 0; i--) {
      const f = lib.folders[i];
      state.deep[i] += f.photoIdx.length;
      if (f.parent !== null) state.deep[f.parent] += state.deep[i];
    }
    rememberSplash(lib);
  }

  // index.json (or photo-index.json) in the top of the shared folder, if it exists.
  async function loadIndexFile(tree) {
    const file = (tree.contents || []).find((c) => !c.isfolder && /^(photo-)?index\.json$/i.test(c.name || ""));
    if (!file) return null;
    try {
      return JSON.parse(await state.pc.textFile(file.fileid));
    } catch (e) {
      return null;
    }
  }

  async function refresh(showErrors) {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
      const tree = await state.pc.loadTree();
      const index = await loadIndexFile(tree);
      const lib = L.buildLibrary(tree, index);
      if (state.pc.source.hostConfirmed && state.source === state.pc.source) Store.setSource(state.pc.source);
      await Store.saveLibrary(Store.sourceId(state.source), lib);
      const hadLib = !!state.lib;
      const added = hadLib ? lib.photos.length - state.lib.photos.length : 0;
      setLibrary(lib);
      state.renderedBase = null;
      render();
      if (hadLib && added > 0) toast(added + " new photo" + (added === 1 ? "" : "s") + " added.");
      else if (!showErrors && hadLib) toast("Photos are up to date.", 2000);
    } catch (e) {
      handleLoadError(e, showErrors);
    } finally {
      state.refreshing = false;
      if (route().settings) render(true);
    }
  }

  function handleLoadError(e, showErrors) {
    const code = e && e.code;
    const dead = [7001, 7002, 7004, 7005, 7006];
    const badLogin = [1000, 2000, 2094, 2095, 2205];
    if (dead.includes(code)) {
      showProblem("This family link doesn't work anymore.", "Ask Brian for a new link, then paste it below.", true);
    } else if (badLogin.includes(code) && state.source && state.source.type === "owner") {
      showProblem("Please sign in to pCloud again.", "Your sign-in has ended.", true);
    } else if (!state.lib || showErrors) {
      if (state.lib) toast(e.message || "Couldn't check for new photos.");
      else showProblem("Couldn't load the photos.", e.message || "Something went wrong.", false);
    }
  }

  function showProblem(title, detail, offerReconnect) {
    state.renderedBase = "problem";
    setChrome({ title: CFG.appName, back: false, search: false, menu: !!state.source });
    main.replaceChildren(
      h("section", { class: "panel" },
        h("h2", { text: title }),
        h("p", { class: "muted", text: detail }),
        offerReconnect ? connectForm() : h("button", { class: "big-btn", onclick: () => refresh(true), text: "Try again" })
      )
    );
  }

  // ---------- chrome ----------
  function wireChrome() {
    $("backBtn").addEventListener("click", goBack);
    $("menuBtn").addEventListener("click", () => navigate({ settings: 1 }));
    const input = $("search");
    let timer = null;
    input.addEventListener("input", () => {
      $("clearSearch").hidden = !input.value;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const q = input.value.trim();
        const onSearch = !!route().q;
        if (q) navigate({ q }, onSearch);
        else if (onSearch) navigate({}, true);
      }, 250);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
    });
    $("clearSearch").addEventListener("click", () => {
      input.value = "";
      $("clearSearch").hidden = true;
      if (route().q) navigate({}, true);
      input.focus();
    });
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.installPrompt = e;
      const b = document.querySelector(".install-banner");
      if (b) b.hidden = false;
    });
    wireViewer();
  }

  function setChrome({ title, back, search, menu }) {
    $("title").textContent = title || CFG.appName;
    $("backBtn").hidden = !back;
    $("menuBtn").hidden = !menu;
    $("searchbar").hidden = !search;
  }

  function applyPrefs() {
    const p = Store.getPrefs();
    document.body.classList.toggle("text-xl", p.textSize === "xl");
  }

  // ---------- render ----------
  function render(force) {
    const r = route();
    const base = baseOf(location.hash);
    if (force || base !== state.renderedBase) {
      state.renderedBase = base;
      window.scrollTo(0, 0);
      if (!state.source) renderConnect();
      else if (!state.lib) renderLoading();
      else if (r.settings) renderSettings();
      else if (r.album) renderAlbum(r.album);
      else if (r.q) renderSearch(r.q);
      else if (r.dir || r.view === "folders") renderFolder(r.dir);
      else if (r.person) renderPerson(r.person);
      else if (r.view === "people") renderPeople();
      else if (r.otd) renderOnThisDay();
      else renderTimeline();
    }
    if (r.photo && state.lib) openViewerFromRoute(r);
    else closeViewerUi();
  }

  function renderLoading() {
    setChrome({ title: CFG.appName, back: false, search: false, menu: false });
    main.replaceChildren(h("section", { class: "panel center" },
      h("div", { class: "spinner", "aria-hidden": "true" }),
      h("h2", { text: "Getting the photos ready…" }),
      h("p", { class: "muted", text: "The first time can take a minute. After that it opens right away." })));
  }

  function connectForm() {
    const input = h("input", { type: "url", id: "linkInput", placeholder: "Paste the family link here", autocomplete: "off", inputmode: "url" });
    const go = () => {
      const parsed = parseFamilyLink(input.value);
      if (!parsed) {
        toast("That doesn't look like a pCloud link. Check it and try again.");
        input.focus();
        return;
      }
      const src = { type: "link", code: parsed.code, host: parsed.host };
      Store.setSource(src);
      history.replaceState({ depth: 0 }, "", location.pathname + location.search);
      connect(src);
    };
    input.addEventListener("keydown", (e) => e.key === "Enter" && go());
    const form = h("div", { class: "connect-form" },
      h("label", { for: "linkInput", class: "field-label", text: "Family link" }),
      input,
      h("button", { class: "big-btn", onclick: go, text: "Open the photos" }));
    if (CFG.pcloudClientId && redirectUri()) {
      form.append(h("p", { class: "or", text: "or" }),
        h("button", { class: "big-btn secondary", onclick: signIn, text: "Sign in to pCloud" }));
    }
    return form;
  }

  function renderConnect() {
    setChrome({ title: CFG.appName, back: false, search: false, menu: false });
    main.replaceChildren(h("section", { class: "panel welcome" },
      h("img", { class: "welcome-icon", src: "icons/icon-192.png", alt: "" }),
      h("h2", { text: "Welcome" }),
      h("p", { text: "Paste the family link you were sent, and the photos open here." }),
      connectForm()));
  }

  async function signIn() {
    const st = Math.random().toString(36).slice(2) + Date.now().toString(36);
    sessionStorage.setItem("momphotos.oauthState", st);
    const url = authorizeUrl(st);
    if (host && host.signIn) {
      try {
        const hash = await host.signIn(url, redirectUri());
        const back = readOAuthReturn(hash);
        if (!back || back.state !== st) throw new Error("no token");
        const src = { type: "owner", token: back.token, host: back.host };
        Store.setSource(src);
        connect(src);
      } catch (e) {
        toast("Sign-in didn't finish. Please try again.");
      }
      return;
    }
    location.href = url;
  }

  // ----- timeline -----
  function renderTimeline() {
    setChrome({ title: CFG.appName, back: false, search: true, menu: true });
    $("search").value = "";
    $("clearSearch").hidden = true;
    const groups = L.timeline(state.lib);
    const frag = document.createDocumentFragment();

    const banner = h("div", { class: "install-banner", hidden: !state.installPrompt },
      h("span", { text: "Put this app on your home screen?" }),
      h("button", { class: "pill-btn solid", onclick: installApp, text: "Add it" }));
    frag.append(banner);
    frag.append(homeTabs("timeline"));
    frag.append(onThisDayStrip());

    if (!groups.length) {
      frag.append(h("section", { class: "panel" }, h("h2", { text: "No photos yet" }),
        h("p", { class: "muted", text: "When photos are added to the folder, they'll show up here." })));
      main.replaceChildren(frag);
      return;
    }

    const total = state.lib.photos.length;
    frag.append(h("p", { class: "summary", text: total.toLocaleString() + " photos in " + groups.reduce((n, g) => n + g.albums.length, 0).toLocaleString() + " albums" }));

    const years = h("nav", { class: "year-strip", "aria-label": "Jump to a year" });
    for (const g of groups) {
      years.append(h("button", { class: "year-chip", text: g.year, onclick: () => {
        const el = document.getElementById("y-" + g.year);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      } }));
    }
    frag.append(years);

    for (const g of groups) {
      const sec = h("section", { class: "year-group", id: "y-" + g.year });
      sec.append(h("h2", { class: "year-head", text: g.year }));
      const grid = h("div", { class: "album-grid" });
      for (const a of g.albums) grid.append(albumCard(a));
      sec.append(grid);
      frag.append(sec);
    }
    main.replaceChildren(frag);
    observeThumbs(main);
  }

  function albumCard(a) {
    const cover = state.lib.photos[a.photoIdx[0]];
    const img = thumbImg(cover, "");
    const count = a.photoIdx.length;
    return h("button", { class: "album-card", onclick: () => navigate({ album: a.id }) },
      h("div", { class: "album-cover" }, img),
      h("div", { class: "album-text" },
        h("div", { class: "album-title", text: L.albumTitle(a) }),
        h("div", { class: "album-meta", text: [L.albumDate(a), count + (count === 1 ? " photo" : " photos")].filter(Boolean).join(" · ") }),
        a.parentPath ? h("div", { class: "album-path", text: "in " + a.parentPath }) : null));
  }

  // ----- album -----
  function renderAlbum(id) {
    const a = state.folderById.get(String(id));
    if (!a) {
      navigate({}, true);
      return;
    }
    setChrome({ title: L.albumTitle(a), back: true, search: false, menu: false });
    const head = h("div", { class: "album-head" },
      h("h2", { text: L.albumTitle(a) }),
      h("p", { class: "muted", text: [L.albumDate(a), a.photoIdx.length + " photos"].filter(Boolean).join(" · ") }),
      downloadAllButton(a));
    main.replaceChildren(head, photoGrid(a.photoIdx, { album: a.id }));
  }

  // ----- search -----
  function renderSearch(q) {
    setChrome({ title: "Search", back: true, search: true, menu: false });
    const input = $("search");
    if (document.activeElement !== input) input.value = q;
    $("clearSearch").hidden = !input.value;
    const res = L.search(state.lib, q);
    const frag = document.createDocumentFragment();
    if (!res.albums.length && !res.total) {
      frag.append(h("section", { class: "panel" },
        h("h2", { text: "Nothing found for “" + q + "”" }),
        h("p", { class: "muted", text: "Try fewer words, a year like 1998, or a place like Greece." })));
      main.replaceChildren(frag);
      return;
    }
    if (res.albums.length) {
      frag.append(h("h2", { class: "section-head", text: res.albums.length === 1 ? "1 album" : res.albums.length + " albums" }));
      const grid = h("div", { class: "album-grid" });
      for (const a of res.albums.slice(0, 60)) grid.append(albumCard(a));
      frag.append(grid);
    }
    if (res.total) {
      frag.append(h("h2", { class: "section-head", text: res.total === 1 ? "1 photo" : res.total.toLocaleString() + " photos" }));
      frag.append(photoGrid(res.all, { q }));
    }
    main.replaceChildren(frag);
    observeThumbs(main);
  }

  // ----- settings -----
  function renderSettings() {
    setChrome({ title: "Settings", back: true, search: false, menu: false });
    const prefs = Store.getPrefs();
    const sizeBtn = (val, label) => h("button", {
      class: "choice" + (prefs.textSize === val ? " on" : ""),
      "aria-pressed": prefs.textSize === val ? "true" : "false",
      text: label,
      onclick: () => {
        Store.setPrefs(Object.assign(prefs, { textSize: val }));
        applyPrefs();
        render(true);
      },
    });
    const updated = state.lib && state.lib.builtAt ? new Date(state.lib.builtAt).toLocaleString() : "never";
    const who = state.source.type === "owner" ? "Signed in to pCloud" : "Using the family link";
    main.replaceChildren(h("section", { class: "panel settings" },
      h("h2", { text: "Text size" }),
      h("div", { class: "choices" }, sizeBtn("large", "Large"), sizeBtn("xl", "Extra large")),
      h("h2", { text: "New photos" }),
      h("p", { class: "muted", text: "Last checked: " + updated }),
      h("button", { class: "big-btn", disabled: state.refreshing, onclick: () => { refresh(true); render(true); },
        text: state.refreshing ? "Checking…" : "Check for new photos" }),
      state.installPrompt ? h("button", { class: "big-btn secondary", onclick: installApp, text: "Put this app on my home screen" }) : null,
      h("h2", { text: "Connection" }),
      h("p", { class: "muted", text: who + "." }),
      h("button", { class: "big-btn danger", onclick: disconnect, text: "Disconnect from the photos" })));
  }

  async function disconnect() {
    if (!confirm("Disconnect? You'll need the family link again to see the photos.")) return;
    await Store.clearAll();
    state.source = null;
    state.lib = null;
    history.replaceState({ depth: 0 }, "", location.pathname + location.search);
    render(true);
  }

  async function installApp() {
    if (!state.installPrompt) return;
    state.installPrompt.prompt();
    try {
      await state.installPrompt.userChoice;
    } catch (e) { /* ignored */ }
    state.installPrompt = null;
    document.querySelectorAll(".install-banner").forEach((b) => (b.hidden = true));
  }

  // ----- home tabs: Timeline / Folders / People -----
  function homeTabs(active) {
    const tabs = [["timeline", "Timeline", {}], ["folders", "Folders", { view: "folders" }]];
    if (state.lib.people && state.lib.people.length) tabs.push(["people", "People", { view: "people" }]);
    return h("nav", { class: "tabs", "aria-label": "Ways to browse" }, tabs.map(([key, label, params]) =>
      h("button", { class: "tab" + (key === active ? " on" : ""), "aria-current": key === active ? "page" : null, text: label,
        onclick: () => key !== active && navigate(params, true) })));
  }

  // ----- On this day -----
  function onThisDayStrip() {
    const otd = L.onThisDay(state.lib);
    if (!otd.photos.length) return null;
    const strip = h("div", { class: "otd-strip" });
    for (const i of otd.photos.slice(0, 30)) {
      const p = state.lib.photos[i];
      strip.append(h("button", { class: "otd-tile", "aria-label": p.title + ", " + L.yearsAgo(p), onclick: () => navigate({ otd: 1, photo: p.id }) },
        thumbImg(p, ""), h("span", { class: "otd-label", text: L.yearsAgo(p) })));
    }
    return h("section", { class: "otd" },
      h("div", { class: "otd-head" },
        h("h2", { text: otd.label }),
        otd.photos.length > 30 ? h("button", { class: "link-btn", text: "See all " + otd.photos.length, onclick: () => navigate({ otd: 1 }) }) : null),
      strip);
  }

  function renderOnThisDay() {
    const otd = L.onThisDay(state.lib);
    setChrome({ title: otd.label, back: true, search: false, menu: false });
    main.replaceChildren(h("div", { class: "album-head" }, h("h2", { text: otd.label }),
      h("p", { class: "muted", text: otd.photos.length + " photos from earlier years" })), photoGrid(otd.photos, { otd: 1 }));
  }

  // ----- Folders (like Google Drive) -----
  function renderFolder(id) {
    const f = id ? state.folderById.get(String(id)) : state.lib.folders[0];
    if (!f) {
      navigate({ view: "folders" }, true);
      return;
    }
    const isRoot = f.idx === 0;
    setChrome({ title: isRoot ? CFG.appName : f.name, back: !isRoot, search: isRoot, menu: isRoot });
    const frag = document.createDocumentFragment();
    if (isRoot) frag.append(homeTabs("folders"));
    else {
      frag.append(h("div", { class: "album-head" },
        h("p", { class: "crumbs", text: ["Folders", ...(f.parentPath ? f.parentPath.split(" / ") : [])].join(" › ") }),
        h("h2", { text: f.name }),
        h("p", { class: "muted", text: state.deep[f.idx].toLocaleString() + " photos" + (f.children.length ? " in " + (f.children.length + (f.photoIdx.length ? 1 : 0)) + " folders" : "") }),
        state.deep[f.idx] ? downloadAllButton(f) : null));
    }
    if (f.children.length) {
      const list = h("div", { class: "folder-list" });
      for (const ci of f.children) {
        const c = state.lib.folders[ci];
        const n = state.deep[ci];
        if (!n) continue;
        const parts = [n.toLocaleString() + (n === 1 ? " photo" : " photos")];
        if (c.children.length) parts.push(c.children.length + (c.children.length === 1 ? " folder" : " folders"));
        list.append(h("button", { class: "folder-row", onclick: () => navigate({ dir: c.id }) },
          h("span", { class: "folder-icon", "aria-hidden": "true" }),
          h("span", { class: "folder-text" }, h("span", { class: "folder-name", text: c.name }), h("span", { class: "folder-meta", text: parts.join(" · ") })),
          h("span", { class: "chev", "aria-hidden": "true", text: "›" })));
      }
      frag.append(list);
    }
    if (f.photoIdx.length) {
      if (f.children.length) frag.append(h("h2", { class: "section-head", text: f.photoIdx.length + " photos here" }));
      frag.append(photoGrid(f.photoIdx, { dir: f.id }));
    }
    main.replaceChildren(frag);
    observeThumbs(main);
  }

  // ----- People -----
  function renderPeople() {
    setChrome({ title: CFG.appName, back: false, search: true, menu: true });
    const grid = h("div", { class: "people-grid" });
    for (const person of state.lib.people) {
      const cover = state.lib.photos[person.photoIdx[person.photoIdx.length - 1]];
      grid.append(h("button", { class: "person-card", onclick: () => navigate({ person: person.name }) },
        h("div", { class: "person-face" }, thumbImg(cover, "")),
        h("div", { class: "person-name", text: person.name }),
        h("div", { class: "person-count", text: person.photoIdx.length.toLocaleString() + " photos" })));
    }
    main.replaceChildren(homeTabs("people"), grid);
    observeThumbs(main);
  }

  function renderPerson(name) {
    const person = state.personByName.get(String(name).toLowerCase());
    if (!person) {
      navigate({ view: "people" }, true);
      return;
    }
    setChrome({ title: person.name, back: true, search: false, menu: false });
    main.replaceChildren(h("div", { class: "album-head" }, h("h2", { text: person.name }),
      h("p", { class: "muted", text: person.photoIdx.length.toLocaleString() + " photos" })),
      photoGrid(person.photoIdx, { person: person.name }));
  }

  // ----- Download a whole album / folder as one zip -----
  function downloadAllButton(f) {
    const ids = [];
    const walk = (idx) => {
      ids.push(...state.lib.folders[idx].photoIdx);
      for (const c of state.lib.folders[idx].children) walk(c);
    };
    walk(f.idx);
    const bytes = ids.reduce((n, i) => n + (state.lib.photos[i].size || 0), 0);
    const label = "⬇ Download all " + ids.length.toLocaleString() + (bytes ? " (" + prettySize(bytes) + ")" : "");
    return h("button", { class: "pill-btn light", text: label, onclick: () => {
      if (bytes > 500 * 1024 * 1024 && !confirm("That's " + prettySize(bytes) + ". Use Wi-Fi. Download it all as one zip file?")) return;
      const url = state.pc.zipUrl(f.id, f.name || CFG.appName);
      if (host && host.download) host.download(url, (f.name || "photos") + ".zip");
      else {
        const a = h("a", { href: url, rel: "noreferrer noopener" });
        document.body.append(a);
        a.click();
        a.remove();
      }
      toast("Download started. A big album takes a while.", 4000);
    } });
  }

  function prettySize(b) {
    if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(1) + " GB";
    if (b >= 1024 ** 2) return Math.round(b / 1024 ** 2) + " MB";
    return Math.max(1, Math.round(b / 1024)) + " KB";
  }

  // ---------- opening photo (splash) ----------
  const SPLASH_KEY = "momphotos.splash.v1";
  // Works out which photo is the opening photo: index.json "splash", else config splashPhoto.
  function rememberSplash(lib) {
    const want = String(lib.splash || CFG.splashPhoto || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (!want) return;
    const hit = lib.photos.find((p) => p.rel.toLowerCase() === want || p.rel.toLowerCase().endsWith("/" + want) || p.name.toLowerCase() === want);
    if (hit) localStorage.setItem(SPLASH_KEY, JSON.stringify({ id: hit.id, src: Store.sourceId(state.source) }));
  }

  // Shows Mom first, for at least splashSeconds, every time the app opens.
  function showSplash() {
    const el = $("splash");
    const minMs = Math.max(0, Number(CFG.splashSeconds === undefined ? 3 : CFG.splashSeconds) * 1000);
    if (!el || !minMs) return Promise.resolve();
    $("splashName").textContent = CFG.splashCaption || CFG.appName || "";
    el.hidden = false;
    const img = $("splashImg");
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(SPLASH_KEY) || "null");
    } catch (e) { /* none */ }
    const src = Store.getSource();
    if (saved && src && saved.src === Store.sourceId(src)) {
      const pc = new PCloud(src);
      pc.thumbUrl(saved.id, "1024x1024", false).then((url) => {
        img.onerror = () => {
          const direct = pc.directThumbUrl(saved.id, "1024x1024", false);
          if (img.src !== direct) img.src = direct;
        };
        img.src = url;
      });
    } else if (CFG.splashImage) {
      img.src = CFG.splashImage;
    } else {
      img.src = "icons/icon-512.png";
      img.classList.add("icon");
    }
    img.onload = () => img.classList.add("loaded");
    return new Promise((resolve) => setTimeout(resolve, minMs));
  }

  function hideSplash() {
    const el = $("splash");
    if (!el || el.hidden) return;
    el.classList.add("leaving");
    setTimeout(() => (el.hidden = true), 450);
  }

  // ---------- zoom: pinch, double-tap, mouse wheel, drag to look around ----------
  const zoom = { s: 1, x: 0, y: 0, hiRes: false };
  function applyZoom(animate) {
    const img = $("viewerImg");
    img.classList.toggle("animating", !!animate);
    img.style.transform = zoom.s === 1 && !zoom.x && !zoom.y ? "" : "translate(" + zoom.x + "px," + zoom.y + "px) scale(" + zoom.s + ")";
    $("viewer").classList.toggle("zoomed", zoom.s > 1.01);
    if (zoom.s > 1.6 && !zoom.hiRes) loadOriginalForZoom();
  }
  function resetZoom(animate) {
    zoom.s = 1;
    zoom.x = 0;
    zoom.y = 0;
    zoom.hiRes = false;
    applyZoom(animate);
  }
  function clampZoom() {
    const img = $("viewerImg");
    const stage = $("stage");
    zoom.s = Math.min(6, Math.max(1, zoom.s));
    const maxX = Math.max(0, (img.clientWidth * zoom.s - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.clientHeight * zoom.s - stage.clientHeight) / 2);
    zoom.x = Math.min(maxX, Math.max(-maxX, zoom.x));
    zoom.y = Math.min(maxY, Math.max(-maxY, zoom.y));
  }
  // Zoom to scale s, keeping the screen point (px, py) still. Points are relative to the stage centre.
  function zoomAt(s, px, py) {
    const cx = (px - zoom.x) / zoom.s;
    const cy = (py - zoom.y) / zoom.s;
    zoom.s = Math.min(6, Math.max(1, s));
    zoom.x = px - zoom.s * cx;
    zoom.y = py - zoom.s * cy;
    clampZoom();
  }
  // When someone zooms in, swap the preview for the full-size original so details stay sharp.
  async function loadOriginalForZoom() {
    const p = currentPhoto();
    if (!p || p.video || /\.(heic|heif|tiff?)$/i.test(p.name) || (p.size && p.size > 25 * 1024 * 1024)) return;
    zoom.hiRes = true;
    const token = showToken;
    try {
      const url = await state.pc.fileUrl(p.id);
      const pre = new Image();
      pre.referrerPolicy = "no-referrer";
      pre.onload = () => {
        if (token === showToken) $("viewerImg").src = url;
      };
      pre.src = url;
    } catch (e) { /* keep the preview */ }
  }

  function wireZoom() {
    const stage = $("stage");
    const viewer = $("viewer");
    const pts = new Map();
    let pinch = null;
    let pan = null;
    let swipe = null;
    let lastTap = 0;
    let tapTimer = null;
    const rel = (e) => {
      const r = stage.getBoundingClientRect();
      return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
    };
    stage.addEventListener("pointerdown", (e) => {
      if (e.target.tagName === "VIDEO") return;
      stage.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, rel(e));
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: zoom.s, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, x: zoom.x, y: zoom.y };
        swipe = null;
        pan = null;
      } else if (pts.size === 1) {
        const p = rel(e);
        swipe = { x: p.x, y: p.y, t: Date.now(), moved: false };
        pan = zoom.s > 1.01 ? { x: p.x, y: p.y, zx: zoom.x, zy: zoom.y } : null;
      }
    });
    stage.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = rel(e);
      pts.set(e.pointerId, p);
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        // Content under the first midpoint stays under the fingers.
        const cx = (pinch.mx - pinch.x) / pinch.s;
        const cy = (pinch.my - pinch.y) / pinch.s;
        zoom.s = Math.min(6, Math.max(1, (pinch.s * d) / pinch.d));
        zoom.x = mx - zoom.s * cx;
        zoom.y = my - zoom.s * cy;
        clampZoom();
        applyZoom(false);
      } else if (pan) {
        zoom.x = pan.zx + (p.x - pan.x);
        zoom.y = pan.zy + (p.y - pan.y);
        clampZoom();
        applyZoom(false);
      }
      if (swipe && Math.hypot(p.x - swipe.x, p.y - swipe.y) > 10) swipe.moved = true;
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = rel(e);
      pts.delete(e.pointerId);
      if (pinch) {
        if (pts.size < 2) pinch = null;
        if (zoom.s < 1.05) resetZoom(true);
        swipe = null;
        // A finger still down continues as a pan.
        if (pts.size === 1 && zoom.s > 1.01) {
          const q = [...pts.values()][0];
          pan = { x: q.x, y: q.y, zx: zoom.x, zy: zoom.y };
        }
        return;
      }
      pan = null;
      if (!swipe || e.type === "pointercancel") return;
      const dx = p.x - swipe.x;
      const dy = p.y - swipe.y;
      const quick = Date.now() - swipe.t < 900;
      if (!swipe.moved) {
        const now = Date.now();
        if (now - lastTap < 320) {
          // Double tap: zoom in where tapped, or back out.
          clearTimeout(tapTimer);
          lastTap = 0;
          if (zoom.s > 1.01) resetZoom(true);
          else {
            zoomAt(2.5, p.x, p.y);
            applyZoom(true);
          }
        } else {
          lastTap = now;
          // Single tap: hide or show the buttons and caption, to just look at the photo.
          tapTimer = setTimeout(() => viewer.classList.toggle("bare"), 330);
        }
      } else if (zoom.s <= 1.01 && quick) {
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.2) step(dx < 0 ? 1 : -1);
        else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5) closeViewer();
      }
      swipe = null;
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);
    stage.addEventListener("wheel", (e) => {
      if ($("viewerImg").hidden) return;
      e.preventDefault();
      const p = rel(e);
      zoomAt(zoom.s * Math.exp(-e.deltaY * 0.0025), p.x, p.y);
      if (zoom.s < 1.02) resetZoom(false);
      else applyZoom(false);
    }, { passive: false });
    stage.addEventListener("dblclick", (e) => e.preventDefault());
  }

  // ---------- wallpaper ----------
  // A web app can't set the wallpaper itself. On Android the share sheet offers it
  // (pick Wallpapers, or Photos then "Use as"); on a computer we save the photo instead.
  async function wallpaper() {
    if (canShareFiles()) {
      toast("In the list, pick Wallpapers, or Photos then “Use as”.", 5000);
      await sharePhoto(true);
    } else {
      await savePhoto();
      toast("Saved. Open it from Downloads and choose “Set as desktop background”.", 6000);
    }
  }

  // ---------- photo grid with lazy thumbnails ----------
  function photoGrid(list, ctx) {
    const grid = h("div", { class: "photo-grid" });
    let shown = 0;
    const sentinel = h("div", { class: "sentinel" });
    const more = () => {
      const end = Math.min(list.length, shown + CHUNK);
      const frag = document.createDocumentFragment();
      for (let i = shown; i < end; i++) {
        const p = state.lib.photos[list[i]];
        const tile = h("button", {
          class: "photo-tile" + (p.video ? " video" : ""),
          "aria-label": p.title + (p.parsed.year ? ", " + L.dateLabel(p.parsed, false) : ""),
          onclick: () => navigate(Object.assign({}, ctx, { photo: p.id })),
        }, thumbImg(p, ""));
        frag.append(tile);
      }
      shown = end;
      grid.append(frag);
      observeThumbs(grid);
      if (shown >= list.length) sentinel.remove();
    };
    more();
    if (shown < list.length) {
      const io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) more();
        if (shown >= list.length) io.disconnect();
      }, { rootMargin: "1200px" });
      queueMicrotask(() => io.observe(sentinel));
    }
    const wrap = h("div", { class: "photo-grid-wrap" }, grid, sentinel);
    return wrap;
  }

  function thumbImg(photo, alt) {
    const img = h("img", { alt: alt || "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer", "data-fileid": photo.id, class: "thumb" });
    return img;
  }

  let thumbObserver = null;
  function observeThumbs(rootEl) {
    if (!thumbObserver) {
      thumbObserver = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          thumbObserver.unobserve(e.target);
          loadThumb(e.target);
        }
      }, { rootMargin: "800px" });
    }
    rootEl.querySelectorAll("img.thumb:not([data-seen])").forEach((img) => {
      img.setAttribute("data-seen", "1");
      thumbObserver.observe(img);
    });
  }

  function loadThumb(img) {
    const id = img.getAttribute("data-fileid");
    const pc = state.pc;
    pc.thumbUrl(id, GRID_THUMB, true).then((url) => {
      img.onerror = () => {
        const direct = pc.directThumbUrl(id, GRID_THUMB, true);
        if (img.src !== direct) img.src = direct;
        else {
          img.onerror = null;
          img.classList.add("broken");
        }
      };
      img.onload = () => img.classList.add("loaded");
      img.src = url;
    });
  }

  // ---------- viewer ----------
  function viewerList(r) {
    if (r.album) {
      const a = state.folderById.get(String(r.album));
      return a ? a.photoIdx : [];
    }
    if (r.q) return L.search(state.lib, r.q).all;
    if (r.dir) {
      const f = state.folderById.get(String(r.dir));
      return f ? f.photoIdx : [];
    }
    if (r.person) {
      const person = state.personByName.get(r.person.toLowerCase());
      return person ? person.photoIdx : [];
    }
    if (r.otd) return L.onThisDay(state.lib).photos;
    return [];
  }

  function openViewerFromRoute(r) {
    const list = viewerList(r);
    const index = list.findIndex((i) => String(state.lib.photos[i].id) === String(r.photo));
    if (index < 0) {
      closeViewerUi();
      return;
    }
    state.viewer = { list, index, base: baseOf(location.hash) };
    $("viewer").hidden = false;
    document.body.classList.add("viewing");
    showPhoto();
  }

  function closeViewerUi() {
    if ($("viewer").hidden) return;
    $("viewer").hidden = true;
    $("viewer").classList.remove("bare");
    resetZoom(false);
    document.body.classList.remove("viewing");
    const v = $("viewerVideo");
    v.pause();
    v.removeAttribute("src");
    state.viewer = null;
  }

  function closeViewer() {
    const r = route();
    if (r.photo) goBack();
    else closeViewerUi();
  }

  function step(delta) {
    const v = state.viewer;
    if (!v) return;
    const next = v.index + delta;
    if (next < 0 || next >= v.list.length) return;
    const p = state.lib.photos[v.list[next]];
    const params = Object.fromEntries(new URLSearchParams(v.base));
    params.photo = p.id;
    navigate(params, true);
  }

  let showToken = 0;
  async function showPhoto() {
    const v = state.viewer;
    const p = state.lib.photos[v.list[v.index]];
    const folder = state.lib.folders[p.folder];
    const token = ++showToken;
    $("capTitle").textContent = p.title;
    $("capDate").textContent = L.dateLabel(p.parsed, true);
    $("capAlbum").textContent = folder && folder.name ? "Album: " + L.albumTitle(folder) : "";
    $("capAlbum").hidden = !folder || !folder.name || !!route().album;
    $("capDesc").textContent = p.description || "";
    $("capDesc").hidden = !p.description;
    const people = $("capPeople");
    people.replaceChildren(...(p.people || []).map((name) => h("button", { class: "person-chip", text: name, onclick: () => {
      closeViewerUi();
      navigate({ person: name }, true);
    } })));
    people.hidden = !(p.people && p.people.length);
    resetZoom(false);
    $("counter").textContent = (v.index + 1).toLocaleString() + " of " + v.list.length.toLocaleString();
    $("prevBtn").disabled = v.index === 0;
    $("nextBtn").disabled = v.index === v.list.length - 1;
    $("shareBtn").hidden = !canShareFiles();
    $("wallBtn").hidden = !!p.video;

    const img = $("viewerImg");
    const vid = $("viewerVideo");
    $("viewerLoading").hidden = false;
    if (p.video) {
      img.hidden = true;
      img.removeAttribute("src");
      vid.hidden = false;
      try {
        const url = await state.pc.fileUrl(p.id);
        if (token !== showToken) return;
        vid.src = url;
        $("viewerLoading").hidden = true;
      } catch (e) {
        if (token === showToken) $("viewerLoading").textContent = "Couldn't load this video.";
      }
      return;
    }
    vid.pause();
    vid.hidden = true;
    vid.removeAttribute("src");
    img.hidden = false;
    img.alt = p.title;
    // Show the small thumbnail at once, then swap in the big one.
    const small = await state.pc.thumbUrl(p.id, GRID_THUMB, true);
    if (token !== showToken) return;
    img.classList.add("blurry");
    img.src = small;
    const bigUrl = await state.pc.thumbUrl(p.id, BIG_IMAGE, false);
    if (token !== showToken) return;
    const loader = new Image();
    loader.referrerPolicy = "no-referrer";
    loader.onload = () => {
      if (token !== showToken || zoom.hiRes) return;
      img.src = bigUrl;
      img.classList.remove("blurry");
      $("viewerLoading").hidden = true;
    };
    loader.onerror = () => {
      if (token !== showToken) return;
      const direct = state.pc.directThumbUrl(p.id, BIG_IMAGE, false);
      if (loader.src !== direct) loader.src = direct;
      else $("viewerLoading").hidden = true;
    };
    loader.src = bigUrl;
    // Warm up the neighbours so swiping feels instant.
    for (const d of [1, -1]) {
      const n = v.list[v.index + d];
      if (n === undefined || state.lib.photos[n].video) continue;
      state.pc.thumbUrl(state.lib.photos[n].id, BIG_IMAGE, false).then((u) => {
        const pre = new Image();
        pre.referrerPolicy = "no-referrer";
        pre.src = u;
      });
    }
  }

  function canShareFiles() {
    try {
      return !!(navigator.canShare && navigator.share && navigator.canShare({ files: [new File([""], "x.jpg", { type: "image/jpeg" })] }));
    } catch (e) {
      return false;
    }
  }

  function currentPhoto() {
    const v = state.viewer;
    return v ? state.lib.photos[v.list[v.index]] : null;
  }

  async function savePhoto() {
    const p = currentPhoto();
    if (!p) return;
    toast("Saving…", 2000);
    try {
      const url = await state.pc.fileUrl(p.id, { download: true });
      if (host && host.download) {
        host.download(url, p.name);
      } else {
        const a = h("a", { href: url, download: p.name, rel: "noreferrer noopener" });
        document.body.append(a);
        a.click();
        a.remove();
      }
      toast("Saved to your Downloads.", 3000);
    } catch (e) {
      toast("Couldn't save this photo. " + (e.message || ""));
    }
  }

  async function sharePhoto(quiet) {
    const p = currentPhoto();
    if (!p) return;
    if (!quiet) toast("Getting the photo ready to share…", 4000);
    let blob = null;
    // Try the original first (if it isn't huge), then the big preview from pCloud's API server.
    const attempts = [];
    if (!p.video && p.size && p.size < 15 * 1024 * 1024) attempts.push(() => state.pc.fileUrl(p.id));
    if (!p.video) attempts.push(async () => state.pc.directThumbUrl(p.id, BIG_IMAGE, false));
    if (p.video && p.size < 40 * 1024 * 1024) attempts.push(() => state.pc.fileUrl(p.id));
    for (const get of attempts) {
      try {
        const url = await get();
        const res = await fetch(url, { referrerPolicy: "no-referrer", credentials: "omit" });
        if (!res.ok) continue;
        const b = await res.blob();
        if (b.size > 0 && /^(image|video)\//.test(b.type)) {
          blob = b;
          break;
        }
      } catch (e) { /* try the next way */ }
    }
    if (!blob) {
      toast("Couldn't share this one. Try Save instead.");
      return;
    }
    const ext = blob.type === "image/png" ? ".png" : blob.type.startsWith("video/") ? (p.name.match(/\.[^.]+$/) || [".mp4"])[0] : ".jpg";
    const fileName = p.name.replace(/\.[^.]+$/, "") + ext;
    try {
      await navigator.share({ files: [new File([blob], fileName, { type: blob.type })], title: p.title });
    } catch (e) {
      if (e && e.name !== "AbortError") toast("Couldn't share this one. Try Save instead.");
    }
  }

  function wireViewer() {
    $("closeViewer").addEventListener("click", closeViewer);
    $("prevBtn").addEventListener("click", () => step(-1));
    $("nextBtn").addEventListener("click", () => step(1));
    $("saveBtn").addEventListener("click", savePhoto);
    $("shareBtn").addEventListener("click", () => sharePhoto(false));
    $("wallBtn").addEventListener("click", wallpaper);
    $("capAlbum").addEventListener("click", () => {
      const p = currentPhoto();
      if (!p) return;
      const f = state.lib.folders[p.folder];
      closeViewerUi();
      navigate({ album: f.id }, true);
    });
    document.addEventListener("keydown", (e) => {
      if ($("viewer").hidden) return;
      if (e.key === "ArrowLeft" && zoom.s <= 1.01) step(-1);
      else if (e.key === "ArrowRight" && zoom.s <= 1.01) step(1);
      else if (e.key === "Escape") {
        if (zoom.s > 1.01) resetZoom(true);
        else closeViewer();
      } else if (e.key === "+" || e.key === "=") {
        zoomAt(zoom.s * 1.5, 0, 0);
        applyZoom(true);
      } else if (e.key === "-") {
        zoomAt(zoom.s / 1.5, 0, 0);
        if (zoom.s < 1.02) resetZoom(true);
        else applyZoom(true);
      }
    });
    wireZoom();
  }

  // ---------- offline shell ----------
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (!/^https?:$/.test(location.protocol)) return; // desktop wrapper loads from disk; no need
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  start();
})();
