// Look of the app: System (follows the phone), Light, Dark, AMOLED (true black) or Custom.
// Custom lets you pick the six main colors; the rest are worked out from them.
// Loaded in <head> so the right colors show before anything draws (no white flash).
(function () {
  "use strict";
  const PREFS = "momphotos.prefs.v1";
  const THEMES = [
    { id: "system", name: "System" },
    { id: "light", name: "Light" },
    { id: "dark", name: "Dark" },
    { id: "amoled", name: "AMOLED" },
    { id: "custom", name: "Custom" },
  ];
  // The six colors you can change in Custom, and where each theme starts.
  const PARTS = [
    { key: "bg", name: "Background" },
    { key: "card", name: "Cards" },
    { key: "ink", name: "Text" },
    { key: "accent", name: "Accent" },
    { key: "line", name: "Borders" },
    { key: "bar", name: "Top bar" },
  ];
  const PALETTES = {
    light:  { bg: "#f7f3ee", card: "#ffffff", ink: "#1d1a16", accent: "#8a4b1f", line: "#e2d9cf", bar: "#2b2118" },
    dark:   { bg: "#121212", card: "#1e1e1e", ink: "#eee8e2", accent: "#e0a35c", line: "#343434", bar: "#1a1a1a" },
    amoled: { bg: "#000000", card: "#0e0e0e", ink: "#f2f2f2", accent: "#e0a35c", line: "#262626", bar: "#000000" },
  };
  // Variables a custom palette sets; cleared again when you leave Custom.
  const CUSTOM_VARS = ["--bg", "--card", "--ink", "--muted", "--accent", "--accent-ink", "--line", "--bar", "--bar-ink",
    "--danger", "--input", "--soft", "--soft-accent", "--danger-bg", "--spin-track", "--press", "--thumb", "--toast", "--focus"];
  const mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function prefs() {
    try { return JSON.parse(localStorage.getItem(PREFS) || "{}") || {}; } catch (e) { return {}; }
  }

  function rgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function hex(c) {
    return "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  }
  // a mixed with b: amount is how much of a (0..1).
  function mix(a, b, amount) {
    const x = rgb(a), y = rgb(b);
    return hex(x.map((v, i) => v * amount + y[i] * (1 - amount)));
  }
  function lum(h) {
    const c = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  const inkOn = (bgHex) => (lum(bgHex) > 0.4 ? "#000000" : "#ffffff");

  // Fill in missing or broken custom colors from the light palette.
  function customColors(p) {
    const c = Object.assign({}, PALETTES.light);
    const saved = (p && p.custom) || {};
    for (const part of PARTS) if (rgb(saved[part.key])) c[part.key] = saved[part.key].toLowerCase();
    return c;
  }

  function modeOf(theme) {
    if (theme === "system") return mq && mq.matches ? "dark" : "light";
    return theme;
  }

  function apply() {
    const p = prefs();
    const theme = THEMES.some((t) => t.id === p.theme) ? p.theme : (p.theme === "black" ? "amoled" : "system");
    const mode = modeOf(theme);
    const root = document.documentElement;
    root.classList.toggle("theme-dark", mode === "dark");
    root.classList.toggle("theme-black", mode === "amoled");
    for (const v of CUSTOM_VARS) root.style.removeProperty(v);
    let bar = (PALETTES[mode] || PALETTES.light).bar;
    let dark = mode === "dark" || mode === "amoled";
    if (mode === "custom") {
      const c = customColors(p);
      dark = lum(c.bg) < 0.4;
      const red = dark ? "#ff8a80" : "#a3261b";
      const set = (k, v) => root.style.setProperty(k, v);
      set("--bg", c.bg); set("--card", c.card); set("--ink", c.ink); set("--accent", c.accent);
      set("--line", c.line); set("--bar", c.bar);
      set("--muted", mix(c.ink, c.card, 0.68));
      set("--accent-ink", inkOn(c.accent));
      set("--bar-ink", inkOn(c.bar));
      set("--danger", red);
      set("--input", c.card);
      set("--soft", mix(c.ink, c.card, 0.09));
      set("--press", mix(c.ink, c.card, 0.09));
      set("--thumb", mix(c.ink, c.card, 0.12));
      set("--soft-accent", mix(c.accent, c.card, 0.2));
      set("--danger-bg", mix(red, c.card, 0.15));
      set("--spin-track", c.line);
      set("--toast", mix(c.ink, c.card, 0.85));
      set("--focus", c.accent);
      bar = c.bar;
    }
    root.style.colorScheme = dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", bar);
    return { theme, mode };
  }

  // The colors Custom should start from: what's on screen now.
  function startingColors() {
    const p = prefs();
    if (p.custom) return customColors(p);
    const mode = modeOf(p.theme === "black" ? "amoled" : (p.theme || "system"));
    return Object.assign({}, PALETTES[mode] || PALETTES.light);
  }

  if (mq) {
    const onChange = () => { const t = prefs().theme; if (!t || t === "system") apply(); };
    if (mq.addEventListener) mq.addEventListener("change", onChange); else if (mq.addListener) mq.addListener(onChange);
  }

  window.Theme = { THEMES, PARTS, PALETTES, apply, customColors, startingColors };
  apply();
})();
