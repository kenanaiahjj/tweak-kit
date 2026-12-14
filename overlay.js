/* UI Tweaks overlay: Figma-style visual tweaks that Claude Code turns into source edits.
 * Loaded in dev only (Vite plugin, static server, or a <script> for other dev servers).
 * Toggle with the floating button or Alt+T. While picking: click selects, double-click edits text,
 * Esc deselects, V toggles picking. Tweaks are previewed as inline styles, then sent to
 * <root>/.ui-tweaks/pending.json for Claude to apply in the real source. */
(() => {
  if (window.__uiTweaks) return;
  // The studio's Explore board shows variations in hidden copies of the screen: no panel in those.
  if (window.name === "uit-explore") return;
  // A screen played on the canvas: no panel, only a way for the studio to picture what it shows now.
  if (window.name === "uit-play") { window.__uitSnapshot = () => snapshotHtml(document.body); return; }

  const script = document.currentScript;
  const ROOT = (script && script.dataset.root) || "";
  const API = ((script && script.dataset.api) || "") + "/__ui-tweaks";
  const LIVE_RELOAD = !!(script && script.dataset.liveReload);
  const STORE_KEY = "ui-tweaks:drafts:" + location.pathname;
  // The screen a tweak was made on: apps often keep every screen at one path and switch by query or #hash.
  const here = () => location.pathname + location.search + location.hash;
  // Screens this page has held drafts for: their saved drafts are whatever it holds now (a reset there sticks).
  const heldScreens = new Set();
  // When both are known, an element must come from the same JSX line to inherit a saved tweak.
  const sameSource = (el, jsx) => {
    const own = jsx && reactInfo(el);
    return !own || !own.jsxSource || own.jsxSource === jsx;
  };
  // Docked mode: the page runs in the studio's frame and its panel docks beside it (same origin).
  const STUDIO = (() => {
    try {
      return window.parent !== window && window.parent.document.documentElement.hasAttribute("data-ui-tweaks-studio") ? window.parent : null;
    } catch {
      return null;
    }
  })();
  // ---------- light / dark preview ----------
  // In the studio, the screens can be shown light or dark whatever the system is set to: prefers-color-scheme
  // rules are rewritten to always or never apply, matchMedia answers to match (apps that read it in script),
  // color-scheme is set (light-dark() and form controls follow it), and the theme classes or attributes the
  // project's tokens are keyed on (.dark, .light-theme, [data-theme]) are put on or taken off.
  const SCHEME_KEY = "ui-tweaks:studio-scheme";
  let forcedScheme = null; // null (as the system is), "light" or "dark"
  try { if (STUDIO) forcedScheme = /^(light|dark)$/.test(STUDIO.localStorage.getItem(SCHEME_KEY)) ? STUDIO.localStorage.getItem(SCHEME_KEY) : null; } catch {}
  const schemeQueries = new Map(); // query -> the one matchMedia list handed out for it (prefers-color-scheme)
  if (STUDIO) {
    const realMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const m = /prefers-color-scheme:\s*(dark|light)/i.exec(String(query));
      if (!m) return realMatchMedia(query);
      // One per query: apps (and the kit) ask again and again, and each would otherwise keep a listener.
      if (schemeQueries.has(String(query))) return schemeQueries.get(String(query));
      const list = realMatchMedia(query);
      const listeners = new Set();
      let onchange = null;
      const forced = {
        get media() { return list.media; },
        get matches() { return forcedScheme ? forcedScheme === m[1].toLowerCase() : list.matches; },
        get onchange() { return onchange; },
        set onchange(f) { onchange = f; },
        addEventListener: (type, f) => type === "change" && listeners.add(f),
        removeEventListener: (type, f) => listeners.delete(f),
        addListener: (f) => listeners.add(f),
        removeListener: (f) => listeners.delete(f),
        dispatchEvent: () => true,
        fire() {
          const e = { matches: forced.matches, media: list.media };
          for (const f of [...listeners, onchange].filter(Boolean)) try { typeof f === "function" ? f.call(forced, e) : f.handleEvent && f.handleEvent(e); } catch {}
        },
      };
      list.addEventListener("change", () => !forcedScheme && forced.fire());
      schemeQueries.set(String(query), forced);
      return forced;
    };
  }
  const schemeMedia = new WeakMap(); // CSSMediaRule -> its own media text
  function schemeRules(list, out) {
    for (const r of list) {
      if (r.media && r.cssRules) {
        const text = schemeMedia.has(r) ? schemeMedia.get(r) : r.media.mediaText;
        if (/prefers-color-scheme/i.test(text)) out.push([r, text]);
      }
      if (r.cssRules) try { schemeRules(r.cssRules, out); } catch {}
    }
  }
  let themeHooks = null; // [{ host, cls?, attr?, value?, kind }] from the token modes
  const themeOriginal = new Map(); // element -> its class and theme attributes before forcing
  function loadThemeHooks() {
    if (themeHooks) return;
    themeHooks = [];
    fetch(API + "/tokens", { cache: "no-store" }).then((r) => r.json()).then(({ modes = [] }) => {
      const hooks = [];
      for (const { key } of modes) {
        const sel = key.split(" › ").pop();
        for (const part of sel.split(",").map((x) => x.trim())) {
          let m;
          // .x:not(.light-theme) is the dark mode: the class is light-theme's, on when light.
          if ((m = /^(.*?):not\(\.([\w-]*(dark|light)[\w-]*)\)$/i.exec(part))) hooks.push({ host: m[1], cls: m[2], kind: m[3].toLowerCase() });
          else if ((m = /^(.*?)\.([\w-]*(dark|light)[\w-]*)$/i.exec(part))) hooks.push({ host: m[1], cls: m[2], kind: m[3].toLowerCase() });
          else if ((m = /^(.*?)\[([\w-]+)=["']?([\w-]*(dark|light)[\w-]*)["']?\]$/i.exec(part))) hooks.push({ host: m[1], attr: m[2], value: m[3], kind: m[4].toLowerCase() });
        }
      }
      const seen = new Set();
      themeHooks = hooks.filter((h) => { const k = JSON.stringify(h); return !seen.has(k) && seen.add(k); });
      // The watcher's attribute list is made from the hooks: start it again now they're known.
      if (themeWatch) { themeWatch.disconnect(); themeWatch = null; }
      applyScheme();
    }).catch(() => {});
  }
  const hostsOf = (h) => { try { return h.host ? [...document.querySelectorAll(h.host)] : [document.documentElement]; } catch { return []; } };
  function applyThemeHooks() {
    for (const h of themeHooks || []) {
      for (const el of hostsOf(h)) {
        // What the theme classes and attributes were, so going back to the system's puts just those back.
        if (!themeOriginal.has(el)) themeOriginal.set(el, { classes: Object.fromEntries((themeHooks || []).filter((x) => x.cls).map((x) => [x.cls, el.classList.contains(x.cls)])), attrs: Object.fromEntries((themeHooks || []).filter((x) => x.attr).map((x) => [x.attr, el.getAttribute(x.attr)])) });
        if (h.cls) {
          const on = forcedScheme === h.kind;
          if (el.classList.contains(h.cls) !== on) el.classList.toggle(h.cls, on);
        } else if (h.attr) {
          // [data-theme="dark"]: the forced kind's value, or (no hook for it) the attribute off.
          const want = (themeHooks.find((x) => x.attr === h.attr && x.host === h.host && x.kind === forcedScheme) || {}).value;
          if (want === undefined ? el.hasAttribute(h.attr) : el.getAttribute(h.attr) !== want) want === undefined ? el.removeAttribute(h.attr) : el.setAttribute(h.attr, want);
        }
      }
    }
  }
  let themeWatch = null, themeQueued = false;
  function applyScheme() {
    if (!STUDIO) return;
    for (const sheet of document.styleSheets) {
      const found = [];
      try { schemeRules(sheet.cssRules, found); } catch { continue; }
      for (const [rule, text] of found) {
        if (!schemeMedia.has(rule)) schemeMedia.set(rule, text);
        // A 0px-wide viewport never happens, any width always does: the rule always or never applies.
        const next = forcedScheme ? text.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, s) => (s.toLowerCase() === forcedScheme ? "(min-width: 0px)" : "(max-width: 0px)")) : text;
        if (rule.media.mediaText !== next) rule.media.mediaText = next;
      }
    }
    document.documentElement.style.colorScheme = forcedScheme || "";
    if (forcedScheme) {
      loadThemeHooks();
      applyThemeHooks();
      // The app may put its own theme back when it re-renders: keep the preview's on top.
      if (!themeWatch) {
        themeWatch = new MutationObserver(() => {
          if (themeQueued || !forcedScheme) return;
          themeQueued = true;
          requestAnimationFrame(() => { themeQueued = false; applyThemeHooks(); });
        });
        themeWatch.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", ...new Set((themeHooks || []).filter((h) => h.attr).map((h) => h.attr))] });
      }
    } else {
      if (themeWatch) { themeWatch.disconnect(); themeWatch = null; }
      for (const [el, o] of themeOriginal) {
        for (const [c, on] of Object.entries(o.classes)) el.classList.toggle(c, on);
        for (const [a, v] of Object.entries(o.attrs)) v === null ? el.removeAttribute(a) : el.setAttribute(a, v);
      }
      themeOriginal.clear();
    }
  }
  function setScheme(scheme) {
    forcedScheme = scheme === "light" || scheme === "dark" ? scheme : null;
    applyScheme();
    for (const q of schemeQueries.values()) q.fire();
    sheetVersion++; // the rule lookups were cached under the other scheme
  }
  if (STUDIO && forcedScheme) {
    // Before the app's own scripts run: they may read the theme once, at start.
    applyScheme();
    document.addEventListener("DOMContentLoaded", applyScheme);
    addEventListener("load", applyScheme);
  }

  // In the studio, start in its Interact / Inspect mode (it opens in Interact).
  const STARTS_PICKING = (() => { try { return !(STUDIO && STUDIO.__studio && STUDIO.__studio.mode && STUDIO.__studio.mode() === "interact"); } catch { return true; } })();
  // With several devices in the studio, each frame runs an overlay; the one whose panel is docked owns it.
  const IS_PRIMARY = (() => {
    try {
      return !window.frameElement || window.frameElement.dataset.primary === "1";
    } catch {
      return true;
    }
  })();
  // The studio is served by the dev server the page came from; a sidecar on another origin can't frame it.
  const CAN_DOCK = !(script && script.dataset.api);

  // ---------- state ----------
  const state = {
    isOpen: false,
    isPicking: STARTS_PICKING,
    editState: "", // "", "hover", "active" or "focus-visible": which state edits apply to
    selected: null, // Element
    hovered: null,
    tweaks: new Map(), // key -> tweak
    sentBatches: new Map(), // batch id -> tweak keys
    undo: [], // preview edits, newest last: { stamp, at, el, key, prop | text, before }
    lastApply: null, // Haiku's newest undoable apply, from the server
    running: null, // what Claude Code is applying right now: { by, count, startedAt }
    codePreview: null, // dry run of the next Send: { files: [{ path, diff }], direct, queued }
    verifyIssues: [], // applied tweaks whose source didn't reproduce the preview: { selector, label, prop, expected, got }
    update: null, // a newer kit on GitHub, from the server
    note: "",
  };
  const elementKeys = new WeakMap();
  let keyCounter = 0;

  // ---------- helpers ----------
  const PX_PROPS = new Set([
    "width", "height", "min-width", "max-width", "min-height", "max-height",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin-top", "margin-right", "margin-bottom", "margin-left",
    "gap", "row-gap", "column-gap", "font-size", "letter-spacing",
    "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
    "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
    "top", "right", "bottom", "left",
  ]);
  const SHORTHANDS = {
    "padding-top": ["padding", "padding-block", "padding-block-start", "padding-inline"],
    "padding-bottom": ["padding", "padding-block", "padding-block-end"],
    "padding-left": ["padding", "padding-inline", "padding-inline-start"],
    "padding-right": ["padding", "padding-inline", "padding-inline-end"],
    "margin-top": ["margin", "margin-block", "margin-block-start"],
    "margin-bottom": ["margin", "margin-block", "margin-block-end"],
    "margin-left": ["margin", "margin-inline", "margin-inline-start"],
    "margin-right": ["margin", "margin-inline", "margin-inline-end"],
    "row-gap": ["gap"],
    "column-gap": ["gap"],
    "font-size": ["font"],
    "font-weight": ["font"],
    "line-height": ["font"],
    "font-family": ["font"],
    "background-color": ["background"],
    "background-image": ["background"],
    "border-top-left-radius": ["border-radius"],
    "border-top-right-radius": ["border-radius"],
    "border-bottom-right-radius": ["border-radius"],
    "border-bottom-left-radius": ["border-radius"],
    "border-top-width": ["border", "border-top", "border-width"],
    "border-right-width": ["border", "border-right", "border-width"],
    "border-bottom-width": ["border", "border-bottom", "border-width"],
    "border-left-width": ["border", "border-left", "border-width"],
    "border-top-color": ["border", "border-top", "border-color"],
    "flex-direction": ["flex-flow"],
  };
  const GROUPS = {
    padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
    margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
    "border-radius": ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"],
    "border-width": ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"],
    "border-color": ["border-top-color", "border-right-color", "border-bottom-color", "border-left-color"],
  };

  const isOwn = (node) => node && (node === host || (host && host.contains(node)));
  // The kit's icon set (Lucide outlines), put in by the dev server; a text glyph stands in without it.
  const ICONS = /*__UIT_ICONS__*/{};
  function setIcon(btn, name, fallback) {
    if (ICONS[name]) btn.innerHTML = `<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
    else btn.textContent = fallback;
    if (btn.title && !btn.getAttribute("aria-label")) btn.setAttribute("aria-label", btn.title.split(/[.:(]/)[0].trim());
    return btn;
  }
  const computed = (el, prop) => getComputedStyle(el).getPropertyValue(prop).trim();

  function keyOf(el) {
    if (!elementKeys.has(el)) elementKeys.set(el, "e" + ++keyCounter);
    return elementKeys.get(el);
  }

  function shortNumber(n) {
    return String(Math.round(n * 100) / 100);
  }

  function parseNumber(value) {
    const match = /^(-?\d*\.?\d+)([a-z%]*)$/i.exec(String(value).trim());
    return match ? { n: parseFloat(match[1]), unit: match[2] } : null;
  }

  function normalizeLength(input, prop) {
    const v = String(input).trim();
    if (v === "") return "";
    if (/^-?\d*\.?\d+$/.test(v)) {
      if (prop === "line-height" || prop === "opacity" || prop === "font-weight" || prop === "flex-grow") return v;
      return v + "px";
    }
    return v;
  }

  // Paint one pixel to read any CSS color (oklch, lab, color(), named...) as RGBA.
  function rgbaOf(color) {
    const ctx = rgbaOf.ctx || (rgbaOf.ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true }));
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a: Math.round((a / 255) * 100) / 100 };
  }

  function toHex(color) {
    const { r, g, b } = rgbaOf(color);
    return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
  }

  function alphaOf(color) {
    return rgbaOf(color).a;
  }

  function withAlpha(hex, a) {
    if (a >= 1) return hex;
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }

  // Split a comma list at the top level only: "a(1, 2), b" -> ["a(1, 2)", "b"].
  function splitTopLevel(value) {
    const parts = [];
    let depth = 0, start = 0;
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === "," && depth === 0) {
        parts.push(value.slice(start, i).trim());
        start = i + 1;
      }
    }
    parts.push(value.slice(start).trim());
    return parts.filter(Boolean);
  }

  const COLOR_TOKEN = /(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\([^()]*\)|#[0-9a-f]{3,8}\b|\b(?:white|black|transparent)\b/gi;

  function prettyColor(color) {
    if (!color) return "";
    const a = alphaOf(color);
    if (a === 0) return "transparent";
    const hex = toHex(color);
    return a < 1 ? `${hex} ${Math.round(a * 100)}%` : hex;
  }

  function parseColorInput(text) {
    const t = text.trim();
    const pct = /^(#[0-9a-f]{3,8})\s+(\d+)%$/i.exec(t);
    if (pct) {
      const hex = toHex(pct[1]);
        return withAlpha(hex, parseInt(pct[2], 10) / 100);
    }
    if (/^[0-9a-f]{6}$/i.test(t) || /^[0-9a-f]{3}$/i.test(t)) return "#" + t;
    return t;
  }

  // ---------- element description ----------
  function cssPath(el) {
    if (el.id && document.querySelectorAll("#" + CSS.escape(el.id)).length === 1) return "#" + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift("#" + CSS.escape(node.id));
        break;
      }
      const classes = [...node.classList].filter((c) => !c.includes(":") && c.length < 40).slice(0, 3);
      if (classes.length) part += "." + classes.map((c) => CSS.escape(c)).join(".");
      const parent = node.parentElement;
      if (parent) {
        // Count in source order, so the selector still finds it after a reload puts moved siblings back.
        const orig = ORIGINAL.get(parent);
        const same = (orig && orig.includes(node) ? orig : [...parent.children]).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      const selector = parts.join(" > ");
      try {
        if (document.querySelectorAll(selector).length === 1) return selector;
      } catch {}
      node = parent;
    }
    return parts.join(" > ");
  }

  function relativePath(file) {
    if (!file) return file;
    let f = String(file).replace(/^file:\/\//, "").split("?")[0];
    if (ROOT && f.startsWith(ROOT)) f = f.slice(ROOT.length).replace(/^\/+/, "");
    return f;
  }

  // Where a fiber's JSX was written: React 18 keeps it on the fiber; on React 19 the kit's Vite plugin
  // records it by the element's props object (see vite-plugin.mjs).
  function sourceOf(f) {
    if (!f) return null;
    const s = f._debugSource || (window.__uitSources && f.memoizedProps && typeof f.memoizedProps === "object" && window.__uitSources.get(f.memoizedProps));
    return s && s.fileName ? `${relativePath(s.fileName)}:${s.lineNumber}` : null;
  }

  // Elements drawn by the same JSX as this one: the other instances of this part of a component. Editing
  // the component's code changes all of them, so the preview does too.
  function twins(el) {
    const fk = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    const src = fk && sourceOf(el[fk]);
    if (!src) return [];
    const out = [];
    for (const n of document.body.querySelectorAll(el.tagName)) {
      if (n === el || isOwn(n)) continue;
      const k = Object.keys(n).find((x) => x.startsWith("__reactFiber$") || x.startsWith("__reactInternalInstance$"));
      if (k && sourceOf(n[k]) === src) out.push(n);
    }
    return out;
  }
  const twinShown = new Map(); // element -> the twins showing its changes
  const twinBefore = new WeakMap(); // twin -> { prop: its own inline value }

  function reactInfo(el) {
    const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (!fiberKey) return null;
    const fiber = el[fiberKey];
    const src = sourceOf;
    const components = [];
    let node = fiber.return;
    while (node && components.length < 5) {
      const type = node.type;
      if (typeof type === "function" || (type && typeof type === "object" && (type.render || type.type))) {
        const name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name)) || (type.type && (type.type.displayName || type.type.name));
        if (name) components.push({ name, usedAt: src(node) });
      }
      node = node.return;
    }
    const props = fiber.memoizedProps || {};
    return {
      jsxSource: src(fiber),
      components,
      className: typeof props.className === "string" ? props.className : undefined,
      inlineStyleProp: props.style ? Object.keys(props.style) : undefined,
    };
  }

  function selectorSpecificity(selector) {
    const s = selector.replace(/::?[a-z-]+\([^)]*\)/gi, (m) => (m.startsWith("::") ? " x" : m.startsWith(":where") ? "" : " .x"));
    const ids = (s.match(/#[\w-]+/g) || []).length;
    const classes = (s.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) || []).length;
    const tags = (s.replace(/[#.:][\w-]+|\[[^\]]+\]/g, " ").match(/(^|[\s>+~])[a-z][\w-]*/gi) || []).length;
    return ids * 10000 + classes * 100 + tags;
  }

  function sheetSource(sheet) {
    const owner = sheet.ownerNode;
    if (owner && owner.dataset && owner.dataset.viteDevId) return relativePath(owner.dataset.viteDevId);
    if (sheet.href) return relativePath(new URL(sheet.href).pathname.replace(/^\//, ""));
    return "<style> in page";
  }

  function collectRules(list, sheet, conditions, out) {
    for (const rule of list) {
      if (rule.selectorText !== undefined && rule.style) {
        out.push({ rule, sheet, conditions });
      } else if (rule.cssRules) {
        // A rule the light / dark preview rewrote keeps its own condition (that's what's in the source).
        const cond = (schemeMedia.has(rule) && schemeMedia.get(rule)) || rule.conditionText || rule.media?.mediaText || (rule.name ? `@layer ${rule.name}` : "");
        collectRules(rule.cssRules, sheet, cond ? [...conditions, cond] : conditions, out);
      }
    }
  }

  const FORCE = (st) => `[data-ui-tweak-force~="${st}"]`;
  const STATE_SHEET_ID = "ui-tweaks-states";

  // With `st` ("hover", ...), rules for that state come first, then the element's base rules.
  // ---------- which rules style an element (cached) ----------
  // The page's rules, flattened once per stylesheet change; per element, the rules that match it,
  // worked out once per render. A lookup for one property is then a filter over a short list.
  let sheetVersion = 0;
  const ourSheet = (n) => n && (n.id === STATE_SHEET_ID || n.id === "ui-tweaks-reach" || (n.parentNode && (n.parentNode.id === STATE_SHEET_ID || n.parentNode.id === "ui-tweaks-reach")));
  new MutationObserver((muts) => {
    const theirs = (m) => !ourSheet(m.target) && (m.type !== "childList" || [...m.addedNodes, ...m.removedNodes].some((n) => !ourSheet(n)));
    if (muts.some(theirs)) {
      sheetVersion++;
      if (forcedScheme) applyScheme(); // new or reloaded stylesheets (HMR) get the preview too
    }
  }).observe(document.head, { childList: true, subtree: true, characterData: true });
  document.addEventListener("load", (e) => {
    if (!e.target || e.target.tagName !== "LINK") return;
    sheetVersion++;
    if (forcedScheme) applyScheme();
  }, true);

  let flat = null, flatVersion = -1;
  function flatRules() {
    if (flat && flatVersion === sheetVersion) return flat;
    flat = [];
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && (sheet.ownerNode.id === STATE_SHEET_ID || sheet.ownerNode.id === "ui-tweaks-reach")) continue;
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      const all = [];
      collectRules(rules, sheet, [], all);
      for (const r of all) flat.push({ ...r, parts: r.rule.selectorText.split(",").map((p) => p.trim()), order: flat.length });
    }
    flatVersion = sheetVersion;
    matchCache = new WeakMap();
    return flat;
  }

  let matchCache = new WeakMap();
  const holds = (conditions) => conditions.every((c) => (c.startsWith("@layer") ? true : (() => { try { return matchMedia(c).matches; } catch { return true; } })()));
  // The rules matching `el` (for state `st`), with the part of each selector that matched.
  function rulesFor(el, st) {
    const rules = flatRules();
    const key = `${st}|${el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className}|${el.id}|${innerWidth}x${innerHeight}`;
    let byEl = matchCache.get(el);
    if (!byEl) matchCache.set(el, (byEl = new Map()));
    if (byEl.has(key)) return byEl.get(key);
    const out = [];
    for (const r of rules) {
      let matchingPart = null, isState = false;
      for (const part of r.parts) {
        try {
          const forState = st && part.includes(`:${st}`);
          if (el.matches(forState ? part.split(`:${st}`).join(FORCE(st)) : part)) {
            if (forState) isState = true;
            if (!matchingPart || selectorSpecificity(part) > selectorSpecificity(matchingPart)) matchingPart = part;
          }
        } catch {}
      }
      if (matchingPart && holds(r.conditions)) out.push({ ...r, matchingPart, isState });
    }
    byEl.set(key, out);
    return out;
  }
  // Selector match counts, per stylesheet version: querySelectorAll over the page is the costly part.
  let countCache = new Map(), countVersion = -1;
  function matchCount(selector) {
    if (countVersion !== sheetVersion) {
      countCache = new Map();
      countVersion = sheetVersion;
    }
    if (!countCache.has(selector)) {
      let n;
      try { n = document.querySelectorAll(selector).length; } catch {}
      countCache.set(selector, n);
      setTimeout(() => countCache.delete(selector), 2000); // the page changes too
    }
    return countCache.get(selector);
  }

  function matchedRules(el, prop, st = "") {
    const names = [prop, ...(SHORTHANDS[prop] || [])];
    const found = [];
    for (const { rule, sheet, conditions, matchingPart, isState, order } of rulesFor(el, st)) {
      for (const name of names) {
        const value = rule.style.getPropertyValue(name);
        if (!value) continue;
        found.push({
          selector: rule.selectorText.length > 200 ? matchingPart : rule.selectorText,
          part: matchingPart, // the part of a selector list that matched this element
          matches: matchCount(rule.selectorText),
          forState: isState || undefined,
          important: !!rule.style.getPropertyPriority(name),
          property: name,
          value: value.trim() + (rule.style.getPropertyPriority(name) ? " !important" : ""),
          file: sheetSource(sheet),
          conditions: conditions.length ? conditions : undefined,
          usesVariable: value.includes("var(") || undefined,
          specificity: selectorSpecificity(matchingPart),
          order,
        });
      }
    }
    // The cascade: state rules (when asked), then !important, then specificity, then order.
    found.sort((a, b) => !!b.forState - !!a.forState || b.important - a.important || b.specificity - a.specificity || b.order - a.order);
    return found.slice(0, 3).map(({ specificity, order, important, ...rest }) => rest);
  }

  function describe(el) {
    const text = (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
    return {
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      classes: [...el.classList],
      text: text.length > 80 ? text.slice(0, 77) + "..." : text,
      react: reactInfo(el) || undefined,
    };
  }

  // ---------- applying tweaks ----------
  function tweakFor(el) {
    const key = keyOf(el);
    if (!state.tweaks.has(key)) {
      // "Everywhere" picked before the first change carries over to it.
      const reach = state.pendingReach === key || (cleanPanel && !(state.oneOnly && state.oneOnly.has(key))) ? "all" : undefined;
      state.tweaks.set(key, { key, el, at: here(), element: describe(el), changes: {}, text: null, note: "", batchId: null, reach });
    }
    return state.tweaks.get(key);
  }

  // Calls made in the same task (a linked group's four sides) share a stamp, so one undo takes them back together.
  let stamp = 0, stampCounter = 0;
  function actionStamp() {
    if (state.dragStamp) return state.dragStamp; // a whole drag or resize undoes as one step
    if (!stamp) {
      stamp = ++stampCounter;
      queueMicrotask(() => (stamp = 0));
    }
    return stamp;
  }

  function recordUndo(entry) {
    if (!state.redoing) state.redo = []; // a new edit ends the redo trail
    const last = state.undo[state.undo.length - 1];
    const now = Date.now();
    // During a drag keep only each property's first "before".
    if (state.dragStamp && entry.prop && state.undo.some((u) => u.stamp === state.dragStamp && u.key === entry.key && u.prop === entry.prop)) return;
    // A scrub is many edits of one property in a row: keep only its starting point.
    if (last && last.key === entry.key && last.prop && last.prop === entry.prop && now - last.at < 1000) {
      last.at = now;
      return;
    }
    state.undo.push({ ...entry, stamp: actionStamp(), at: now });
    if (state.undo.length > 200) state.undo.shift();
  }

  // Redo puts back what each tweak an undo touched looked like just before it: one mechanism for
  // styles, text, moves, removals, inserts and props.
  const cloneTweak = (t) => t && { ...t, changes: JSON.parse(JSON.stringify(t.changes || {})), text: t.text && { ...t.text }, move: t.move && { ...t.move }, insert: t.insert && { ...t.insert }, props: t.props && JSON.parse(JSON.stringify(t.props)), scope: t.scope && { ...t.scope } };

  function redoPreview() {
    const step = (state.redo || []).pop();
    if (!step) return toast("Nothing to redo");
    state.redoing = true;
    for (const { key, snap, el } of step.snaps) {
      const now = state.tweaks.get(key);
      if (now) revertTweak(now);
      if (!snap) continue;
      const t = { ...cloneTweak(snap), batchId: null, sentId: null, skipped: null };
      if (t.insert) {
        state.tweaks.set(key, t);
        if (!placeInsert(t)) state.tweaks.delete(key);
      } else {
        t.el = snap.el && snap.el.isConnected ? snap.el : el;
        if (!t.el || !t.el.isConnected) continue;
        state.tweaks.set(key, t);
        elementKeys.set(t.el, key);
      }
      if (!state.tweaks.has(key)) continue;
      if (t.text && t.text.to !== undefined) t.el.textContent = t.text.to;
      reapply(t);
    }
    for (const e of step.entries) state.undo.push(e);
    state.redoing = false;
    updateReachSheet();
    persist();
    render();
  }

  function undoPreview() {
    const top = state.undo[state.undo.length - 1];
    if (!top) return toast("Nothing to undo");
    const group = state.undo.filter((u) => u.stamp === top.stamp);
    const keys = [...new Set(group.map((u) => u.key))];
    const snaps = keys.map((key) => {
      const t = state.tweaks.get(key);
      return { key, snap: cloneTweak(t), el: (t || group.find((u) => u.key === key)).el };
    });
    const undone = [];
    while (state.undo.length && state.undo[state.undo.length - 1].stamp === top.stamp) {
      const entry = state.undo.pop();
      undone.unshift(entry);
      const { prop, before, prevText } = entry;
      // React may have remounted the node since; the tweak tracks the live one.
      const el = (state.tweaks.get(entry.key) || entry).el;
      const tweak = tweakFor(el);
      if (tweak.batchId) withdraw(tweak.batchId);
      if (entry.inserted) {
        const t = state.tweaks.get(entry.key);
        if (t) {
          revertTweak(t);
          if (state.selected === t.el) state.selected = null;
        }
        continue;
      } else if (entry.prop === undefined && entry.propsKey) {
        tweak.props = { ...(tweak.props || {}) };
        if (entry.before) tweak.props[entry.propsKey] = entry.before;
        else delete tweak.props[entry.propsKey];
      } else if (entry.move) {
        placeAt(el, entry.prevIndex);
        tweak.move = entry.before ? { ...entry.before, toIndex: entry.prevIndex } : null;
        syncMoves(el.parentElement);
        layoutMoves(el.parentElement);
      } else if (entry.removal) {
        tweak.removed = false;
        clearRemoved(tweak);
      } else if (prop) {
        if (before) {
          tweak.changes[prop] = before;
          applyChange(el, prop, before);
        } else {
          const gone = tweak.changes[prop];
          delete tweak.changes[prop];
          clearChange(el, prop, gone);
        }
      } else {
        el.textContent = prevText;
        tweak.text = before;
      }
      cleanup(tweak);
    }
    state.redo = [...(state.redo || []), { snaps, entries: undone }].slice(-100);
    persist();
    render();
  }

  // A change is keyed by its property, plus ":state" while editing a hover/active/focus state.
  const changeKey = (prop) => (state.editState ? `${prop}:${state.editState}` : prop);
  const changeProp = (key, change) => (change && change.prop) || key;

  // "Everywhere": the change previews on every element its CSS rule styles, through a rule of our own.
  const reachRule = (el, change) => {
    const t = state.tweaks.get(elementKeys.get(el));
    const r = t && t.reach === "all" && change && !change.state && change.authoredIn && change.authoredIn[0];
    return r && (r.part || r.selector) ? r : null;
  };
  function updateReachSheet() {
    let sheet = document.getElementById("ui-tweaks-reach");
    if (!sheet) {
      sheet = document.createElement("style");
      sheet.id = "ui-tweaks-reach";
      document.head.append(sheet);
    }
    const css = [];
    if (!state.comparing) {
      for (const t of state.tweaks.values()) {
        if (t.reach !== "all") continue;
        for (const [k, c] of Object.entries(t.changes)) {
          const r = !c.state && c.to !== undefined && c.authoredIn && c.authoredIn[0];
          // Same selector (all of a list, as the edit changes the whole rule), same priority and media
          // conditions, later in the page: it wins exactly where editing that rule would.
          if (!r || !(r.selector || r.part)) continue;
          let rule = `${r.selector || r.part} { ${changeProp(k, c)}: ${c.to}${/!important$/.test(r.value || "") ? " !important" : ""}; }`;
          for (const cond of [...(r.conditions || [])].reverse()) if (!cond.startsWith("@layer")) rule = `@media ${cond} { ${rule} }`;
          css.push(rule);
        }
      }
    }
    if (sheet.textContent !== css.join("\n")) sheet.textContent = css.join("\n");
    if (css.length && sheet !== document.head.lastElementChild) document.head.append(sheet); // after the app's styles
  }

  function applyChange(el, key, change) {
    if (change.state) return updateStateSheet();
    const prop = changeProp(key, change);
    if (reachRule(el, change)) {
      restoreProp(el, prop, change);
      return updateReachSheet();
    }
    if (el.style.getPropertyValue(prop) !== change.to || el.style.getPropertyPriority(prop) !== "important") el.style.setProperty(prop, change.to, "important");
    const t = state.tweaks.get(elementKeys.get(el));
    if (t && t.reach === "all") {
      const set = twinShown.get(el) || new Set();
      for (const n of twins(el)) {
        const b = twinBefore.get(n) || {};
        if (!(prop in b)) { b[prop] = n.style.getPropertyValue(prop); twinBefore.set(n, b); }
        n.style.setProperty(prop, change.to, "important");
        set.add(n);
      }
      twinShown.set(el, set);
    }
  }

  function clearChange(el, key, change) {
    if (change && change.state) return updateStateSheet();
    restoreProp(el, changeProp(key, change), change);
    updateReachSheet();
  }

  // Switches a tweak between this element and everywhere its rules apply, moving the preview over.
  function setReach(el, reach) {
    state.oneOnly = state.oneOnly || new Set();
    if (reach === "all") state.oneOnly.delete(keyOf(el)); else state.oneOnly.add(keyOf(el));
    if (!state.tweaks.has(keyOf(el))) {
      state.pendingReach = reach === "all" ? keyOf(el) : null;
      return render();
    }
    const t = tweakFor(el);
    if (t.batchId) withdraw(t.batchId);
    for (const [k, c] of Object.entries(t.changes)) if (!c.state) restoreProp(el, changeProp(k, c), c);
    t.reach = reach === "all" ? "all" : undefined;
    for (const [k, c] of Object.entries(t.changes)) if (c.to !== undefined) applyChange(el, k, c);
    updateReachSheet();
    cleanup(t);
    persist();
    render();
  }

  // State previews: our state changes as real :hover/:active rules, plus copies of the page's own
  // state rules keyed to a force attribute, so the selected element can show a state while you edit it.
  let stateSheetText = "";
  function updateStateSheet() {
    const lines = [];
    const st = state.editState;
    if (st && state.selected) {
      for (const sheet of document.styleSheets) {
        if (sheet.ownerNode && sheet.ownerNode.id === STATE_SHEET_ID) continue;
        let rules;
        try {
          rules = sheet.cssRules;
        } catch {
          continue;
        }
        const all = [];
        collectRules(rules, sheet, [], all);
        for (const { rule } of all) {
          if (!rule.selectorText.includes(`:${st}`)) continue;
          const parts = rule.selectorText.split(",").filter((p) => p.includes(`:${st}`)).map((p) => p.trim().split(`:${st}`).join(FORCE(st)));
          try {
            if (!parts.some((p) => state.selected.matches(p))) continue;
          } catch {
            continue;
          }
          lines.push(`${parts.join(", ")} { ${rule.style.cssText} }`);
        }
      }
    }
    for (const t of state.comparing ? [] : state.tweaks.values()) {
      const byState = {};
      for (const [key, c] of Object.entries(t.changes)) if (c.state && c.to !== undefined) (byState[c.state] ||= []).push(`${c.prop}: ${c.to} !important;`);
      if (!Object.keys(byState).length) continue;
      if (t.el.dataset.uiTweak !== t.key) t.el.dataset.uiTweak = t.key;
      for (const [s, decls] of Object.entries(byState)) {
        const sel = `[data-ui-tweak="${t.key}"]`;
        lines.push(`${sel}:${s}, ${sel}${FORCE(s)} { ${decls.join(" ")} }`);
      }
    }
    const text = lines.join("\n");
    if (text === stateSheetText) return;
    stateSheetText = text;
    let tag = document.getElementById(STATE_SHEET_ID);
    if (!tag) {
      tag = document.createElement("style");
      tag.id = STATE_SHEET_ID;
      document.head.appendChild(tag);
    }
    tag.textContent = text;
  }

  function setEditState(st) {
    if (state.selected) {
      if (st) state.selected.setAttribute("data-ui-tweak-force", st);
      else state.selected.removeAttribute("data-ui-tweak-force");
    }
    state.editState = st;
    updateStateSheet();
    render();
  }

  function setStyle(el, prop, value, quiet = false) {
    // With several elements selected, an edit of the main one goes to each of them (one undo step).
    if (!state.fanning && el === state.selected && state.also && state.also.length) {
      state.fanning = true;
      try {
        for (const o of state.also) if (o.isConnected) setStyle(o, prop, value, true);
      } finally {
        state.fanning = false;
      }
    }
    const key = changeKey(prop);
    if (value === (state.tweaks.get(keyOf(el))?.changes[key]?.to ?? computed(el, prop))) return; // nothing changes
    const tweak = tweakFor(el);
    recordUndo({ el, key: tweak.key, prop: key, before: tweak.changes[key] ? { ...tweak.changes[key] } : null });
    if (tweak.batchId) withdraw(tweak.batchId); // edited again after sending: take it back, it's a draft once more
    if (!(key in tweak.changes)) {
      tweak.changes[key] = {
        prop,
        state: state.editState || undefined,
        from: computed(el, prop),
        authoredIn: matchedRules(el, prop, state.editState),
        inlineBefore: state.editState ? undefined : el.style.getPropertyValue(prop) || undefined,
      };
    }
    const change = tweak.changes[key];
    if (value === "" || value === change.from) {
      delete tweak.changes[key];
      clearChange(el, key, change);
    } else {
      change.to = value;
      applyChange(el, key, change);
    }
    cleanup(tweak);
    persist();
    if (quiet) renderQuiet();
    else render();
  }

  function restoreProp(el, prop, change) {
    if (change && change.inlineBefore) el.style.setProperty(prop, change.inlineBefore);
    else el.style.removeProperty(prop);
    for (const n of twinShown.get(el) || []) {
      const b = twinBefore.get(n);
      if (b && b[prop]) n.style.setProperty(prop, b[prop]);
      else n.style.removeProperty(prop);
      if (b) delete b[prop];
    }
  }

  function cleanup(tweak) {
    if (!Object.keys(tweak.changes).length && tweak.text === null && !tweak.note && !tweak.move && !tweak.removed && !tweak.insert && !(tweak.props && Object.keys(tweak.props).length)) state.tweaks.delete(tweak.key);
  }

  function revertTweak(tweak) {
    const changes = Object.entries(tweak.changes);
    state.tweaks.delete(tweak.key);
    for (const [key, change] of changes) clearChange(tweak.el, key, change);
    if (tweak.text) tweak.el.textContent = tweak.text.from;
    if (tweak.removed) clearRemoved(tweak);
    if (tweak.insert) tweak.el.remove();
    if (tweak.move && tweak.el.parentElement) {
      tweak.move = null;
      layoutMoves(tweak.el.parentElement);
      syncMoves(tweak.el.parentElement);
    }
  }

  function reapply(tweak) {
    for (const [key, change] of Object.entries(tweak.changes)) if (change.to !== undefined) applyChange(tweak.el, key, change);
    if (tweak.removed) applyRemoved(tweak);
    if (tweak.move && tweak.el.parentElement) layoutMoves(tweak.el.parentElement);
  }

  // ---------- structure: reorder and remove ----------
  // Moves stay among the element's own siblings, so React still owns every node where it expects it.
  const kids = (parent) => [...parent.children].filter((c) => c !== host);
  const childIndex = (el) => kids(el.parentElement).indexOf(el);
  function placeAt(el, index) {
    const parent = el.parentElement;
    if (!parent) return;
    const others = kids(parent).filter((c) => c !== el);
    const ref = others[index] || (others.length ? others[others.length - 1].nextSibling : null);
    if (ref !== el && el.nextSibling !== ref) parent.insertBefore(el, ref);
  }
  // Siblings it can trade places with: visible and in the flow.
  const flowSiblings = (el) => kids(el.parentElement).filter((c) => c === el || (c.getClientRects().length > 0 && !/^(absolute|fixed)$/.test(getComputedStyle(c).position) && !/^(script|style|template|link)$/i.test(c.tagName)));

  // The order the source has, per parent, captured before anything there moves (the DOM is still in source order then).
  const ORIGINAL = new WeakMap();
  const ordered = new Set(); // parents with a saved order
  const originalOrder = (parent) => {
    if (!ORIGINAL.has(parent)) {
      ORIGINAL.set(parent, kids(parent));
      ordered.add(parent);
    }
    return ORIGINAL.get(parent);
  };

  // React replaced a child of a parent we keep an order for: the new node takes the old one's place
  // in the saved order, and inherits its tweak. Matched by tag and class, else by tag when that's unambiguous.
  function adoptRemounts(all, adopt) {
    for (const p of [...ordered]) {
      if (!p.isConnected) {
        ordered.delete(p);
        continue;
      }
      const orig = ORIGINAL.get(p);
      const stale = orig.filter((n) => n.parentElement !== p);
      if (!stale.length) continue;
      const fresh = kids(p).filter((n) => !orig.includes(n));
      for (const old of stale) {
        let i = fresh.findIndex((f) => f.tagName === old.tagName && f.className === old.className);
        if (i === -1 && fresh.filter((f) => f.tagName === old.tagName).length === 1 && stale.filter((o) => o.tagName === old.tagName).length === 1) i = fresh.findIndex((f) => f.tagName === old.tagName);
        if (i === -1) continue;
        const [node] = fresh.splice(i, 1);
        orig[orig.indexOf(old)] = node;
        const t = all.find((x) => x.el === old);
        if (t) adopt(t, node);
      }
    }
  }
  const movedIn = (parent) => [...state.tweaks.values()].filter((t) => t.move && t.el.parentElement === parent);

  // Lays a parent out from the model: siblings nobody moved in source order, moved ones at their target index.
  // Touches the DOM only where it differs, so running it often is cheap.
  function layoutMoves(parent, { original = false } = {}) {
    if (!parent) return;
    plannedOrder(parent, original ? () => false : null).forEach((n, i) => {
      const cur = kids(parent);
      if (cur[i] !== n) parent.insertBefore(n, cur[i] || null);
    });
  }

  // The order layoutMoves would produce; `keep` picks which moves count (default: all).
  function plannedOrder(parent, keep) {
    const orig = originalOrder(parent);
    const now = kids(parent);
    const moved = movedIn(parent).filter((t) => !keep || keep(t)).sort((a, b) => a.move.toIndex - b.move.toIndex);
    const movedEls = new Set(moved.map((t) => t.el));
    const free = now.filter((n) => !movedEls.has(n));
    // Known siblings go back to source order; ones React added since keep their slots.
    const known = free.filter((n) => orig.includes(n)).sort((a, b) => orig.indexOf(a) - orig.indexOf(b));
    let k = 0;
    const order = free.map((n) => (orig.includes(n) ? known[k++] : n));
    for (const t of moved) order.splice(Math.min(t.move.toIndex, order.length), 0, t.el);
    return order;
  }

  // After the DOM changed: each moved sibling's target is where it is now.
  function syncMoves(parent) {
    for (const t of movedIn(parent)) t.move = { ...t.move, toIndex: childIndex(t.el) };
  }

  const brief = (n) => {
    const d = describe(n);
    return { tag: d.tag, classes: d.classes.slice(0, 3), text: d.text.slice(0, 40), jsxSource: d.react && d.react.jsxSource };
  };

  // What Haiku needs, from the DOM as it is now: the neighbour to sit next to, and the final order of all the siblings.
  function moveInfo(el, fromIndex) {
    const list = kids(el.parentElement);
    const i = list.indexOf(el);
    const where = i > 0 ? "after" : "before";
    const anchor = list[where === "after" ? i - 1 : i + 1];
    const info = describe(el), anchorInfo = anchor ? describe(anchor) : null;
    const sameList = !!(anchorInfo && info.react && anchorInfo.react && info.react.jsxSource && info.react.jsxSource === anchorInfo.react.jsxSource);
    const order = list.filter((n) => n.getClientRects().length > 0 || n === el).map((n) => ({ ...brief(n), self: n === el || undefined }));
    return { fromIndex, toIndex: i, where, anchor: anchorInfo, parent: describe(el.parentElement), order, sameList: sameList || undefined };
  }

  function moveElement(el, toIndex) {
    const parent = el.parentElement;
    const from = childIndex(el);
    toIndex = Math.max(0, Math.min(kids(parent).length - 1, toIndex));
    if (toIndex === from) return false;
    originalOrder(parent);
    const tweak = tweakFor(el);
    recordUndo({ el, key: tweak.key, move: true, before: tweak.move ? { ...tweak.move } : null, prevIndex: from });
    if (tweak.batchId) withdraw(tweak.batchId);
    const origin = tweak.move ? tweak.move.fromIndex : originalOrder(parent).indexOf(el);
    placeAt(el, toIndex);
    tweak.move = { fromIndex: origin, toIndex };
    syncMoves(parent);
    // Back where the source has it: the layout without this move is exactly what's on screen.
    const now = kids(parent);
    if (plannedOrder(parent, (t) => t !== tweak).every((n, i) => n === now[i])) tweak.move = null;
    layoutMoves(parent);
    syncMoves(parent);
    for (const t of movedIn(parent)) if (t.batchId) withdraw(t.batchId); // their neighbours changed
    cleanup(tweak);
    persist();
    render();
    return true;
  }

  // One step earlier or later among the visible siblings.
  function moveBy(el, step) {
    const flow = flowSiblings(el);
    const i = flow.indexOf(el);
    const target = flow[i + step];
    if (!target) return toast(step < 0 ? "Already first" : "Already last");
    moveElement(el, childIndex(target));
  }

  function applyRemoved(tweak) {
    const el = tweak.el;
    if (el.style.getPropertyValue("display") === "none" && el.style.getPropertyPriority("display") === "important") return;
    if (tweak.removedInline === undefined) tweak.removedInline = el.style.getPropertyValue("display") || "";
    el.style.setProperty("display", "none", "important");
  }
  function clearRemoved(tweak) {
    const own = tweak.changes.display;
    if (own && own.to !== undefined) return applyChange(tweak.el, "display", own);
    if (tweak.removedInline) tweak.el.style.setProperty("display", tweak.removedInline);
    else tweak.el.style.removeProperty("display");
    tweak.removedInline = undefined;
  }

  function removeElement(el) {
    if (!el || !el.parentElement || el === document.body) return;
    const tweak = tweakFor(el);
    if (tweak.removed) return;
    if (tweak.insert) {
      // Not in the source yet: removing it just drops the preview.
      const parent = el.parentElement;
      revertTweak(tweak);
      persist();
      return select(parent !== document.body ? parent : null);
    }
    const flow = flowSiblings(el);
    const next = flow[flow.indexOf(el) + 1] || flow[flow.indexOf(el) - 1] || el.parentElement;
    recordUndo({ el, key: tweak.key, removal: true });
    if (tweak.batchId) withdraw(tweak.batchId);
    tweak.removed = true;
    applyRemoved(tweak);
    persist();
    toast("Removed (⌘Z to undo). Claude deletes it from the source on Send.");
    select(next !== document.body ? next : null);
  }

  // ---------- inserting new elements ----------
  // A new element is a preview node of ours (React doesn't know it) until Haiku writes its JSX.
  // It remembers its parent and index, so it can be put back after a reload or a re-render.
  const BASICS = {
    frame: { label: "Frame", tag: "div", text: "", style: "display:flex;flex-direction:column;gap:8px;padding:16px;min-height:48px;border:1px dashed #0d99ff;border-radius:8px" },
    text: { label: "Text", tag: "p", text: "New text", style: "margin:0" },
    button: { label: "Button", tag: "button", text: "Button", style: "padding:10px 16px;border-radius:8px" },
    image: { label: "Image", tag: "div", text: "Image", style: "width:160px;height:100px;border-radius:8px;background:#d9d9d9;color:#666;display:grid;place-items:center;font:12px system-ui" },
  };
  let insertCounter = 0;

  function insertWhere(node) {
    const list = kids(node.parentElement);
    const i = list.indexOf(node);
    if (i > 0) return { where: "after", anchor: describe(list[i - 1]) };
    if (list[i + 1]) return { where: "before", anchor: describe(list[i + 1]) };
    return { where: "end", anchor: null };
  }

  // Places a new element as a preview and records it as a tweak. `spec` is { kind, ... } (see insertSpec).
  function insertNode(node, parent, index, spec) {
    node.dataset.uitInsert = String(++insertCounter);
    const others = kids(parent);
    parent.insertBefore(node, others[index] || (others.length ? others[others.length - 1].nextSibling : null));
    const tweak = tweakFor(node);
    tweak.insert = { ...spec, html: node.outerHTML, parentSelector: describe(parent).selector, index: childIndex(node) };
    recordUndo({ el: node, key: tweak.key, inserted: true });
    persist();
    select(node);
    return node;
  }

  function placeInsert(tweak) {
    const ins = tweak.insert;
    const parent = document.querySelector(ins.parentSelector);
    if (!parent) return false;
    const tpl = document.createElement("template");
    tpl.innerHTML = ins.html;
    const node = tpl.content.firstElementChild;
    if (!node) return false;
    const others = kids(parent);
    parent.insertBefore(node, others[ins.index] || (others.length ? others[others.length - 1].nextSibling : null));
    if (state.selected === tweak.el) state.selected = node;
    tweak.el = node;
    elementKeys.set(node, tweak.key);
    return true;
  }

  function duplicateElement(el) {
    if (!el || !el.parentElement || el === document.body) return;
    const copy = el.cloneNode(true);
    copy.removeAttribute("data-ui-tweak-force");
    insertNode(copy, el.parentElement, childIndex(el) + 1, { kind: "copy", of: describe(el) });
    toast("Duplicated (⌘Z to undo). Claude writes the copy into the source on Send.");
  }

  // The components on this page: each instance's root element, the name and where it's used.
  function pageComponents() {
    const found = new Map();
    for (const n of document.body.querySelectorAll("*")) {
      if (n === host || host.contains(n) || n.dataset.uitInsert) continue;
      const key = Object.keys(n).find((k) => k.startsWith("__reactFiber$"));
      if (!key) continue;
      const fiber = n[key];
      const owner = fiber.return;
      const type = owner && owner.type;
      if (!type || typeof type === "string" || owner.child !== fiber) continue; // only an instance's first element
      const name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name));
      if (!name || /^[a-z_]/.test(name)) continue;
      const usedAt = sourceOf(owner);
      const entry = found.get(name) || { name, usedAt, sample: n, count: 0 };
      entry.count++;
      found.set(name, entry);
      if (found.size > 60) break;
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // Click-to-place: pick something in the Insert list, then click on the page where it goes.
  function armInsert(item) {
    state.placing = item;
    state.isPicking = true;
    toast(`Click where the ${item.label} goes (Shift: one level up). Esc cancels.`);
    render();
  }
  // Where a click would put it, as in Figma: over a container's empty space (its padding or the gaps
  // between children) it goes inside, between the children nearest the pointer; over an element it goes
  // before or after that element, in its parent.
  function dropTarget(t, x, y, beside = false) {
    if (!t || t === document.body || t === document.documentElement || t === host) return null;
    const shown = kids(t).filter((c) => c.getClientRects().length > 0);
    const overChild = shown.some((c) => {
      const r = c.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    const cs = getComputedStyle(t);
    const canHold = !/^(P|SPAN|A|BUTTON|LABEL|H[1-6]|IMG|SVG|INPUT|TEXTAREA|SELECT)$/i.test(t.tagName) && !/^inline/.test(cs.display);
    if (!beside && canHold && !overChild && (shown.length > 0 || /flex|grid|block/.test(cs.display))) {
      const row = cs.display.includes("flex") && cs.flexDirection.startsWith("row");
      let index = kids(t).length;
      for (const c of shown) {
        const r = c.getBoundingClientRect();
        if (row ? x < r.left + r.width / 2 : y < r.top + r.height / 2) {
          index = kids(t).indexOf(c);
          break;
        }
      }
      return { parent: t, index, row };
    }
    const parent = t.parentElement;
    if (!parent || parent === document.documentElement) return null;
    const r = t.getBoundingClientRect();
    const pcs = getComputedStyle(parent);
    const row = pcs.display.includes("flex") && pcs.flexDirection.startsWith("row");
    const after = row ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
    return { parent, index: kids(parent).indexOf(t) + (after ? 1 : 0), row };
  }
  // Shift goes one level up: drop beside the hovered element's parent (between cards, say).
  // With Shift: the nearest ancestor that is one of a repeated set (cards in a list, rows in a menu),
  // so the new element goes between those; else simply the parent.
  function placingOver(t, e) {
    if (!e.shiftKey || !t) return t;
    const sig = (n) => n.tagName + "." + (n.classList[0] || "");
    for (let n = t; n && n.parentElement && n.parentElement !== document.body; n = n.parentElement) {
      const same = kids(n.parentElement).filter((c) => c !== n && sig(c) === sig(n) && c.getClientRects().length > 0);
      if (same.length) return n;
    }
    return t.parentElement && t.parentElement !== document.body ? t.parentElement : t;
  }
  function showDrop(target) {
    const line = $(".drop-line");
    if (!target) return line.classList.add("hidden");
    const list = kids(target.parent);
    const before = list[target.index], prev = list[target.index - 1];
    const pr = target.parent.getBoundingClientRect();
    if (target.row) {
      const x = before ? before.getBoundingClientRect().left - 2 : prev ? prev.getBoundingClientRect().right + 2 : pr.left + 4;
      place(line, { left: x - 1, top: pr.top + 2, width: 3, height: Math.max(12, pr.height - 4) });
    } else {
      const y = before ? before.getBoundingClientRect().top - 2 : prev ? prev.getBoundingClientRect().bottom + 2 : pr.top + 4;
      place(line, { left: pr.left + 2, top: y - 1, width: Math.max(12, pr.width - 4), height: 3 });
    }
  }
  function placeAt_(target) {
    const item = state.placing;
    state.placing = null;
    $(".drop-line").classList.add("hidden");
    if (!target || !item) return render();
    let node;
    if (item.component) {
      node = item.component.sample.cloneNode(true);
      insertNode(node, target.parent, target.index, { kind: "component", component: { name: item.component.name, usedAt: item.component.usedAt } });
    } else {
      const b = BASICS[item.basic];
      node = document.createElement(b.tag);
      node.textContent = b.text;
      node.setAttribute("style", b.style);
      insertNode(node, target.parent, target.index, { kind: "element", tag: b.tag, text: b.text, basic: item.basic, style: b.style });
    }
  }

  // React may remount nodes; find them again by selector and re-apply the preview.
  setInterval(() => document.hidden || !state.tweaks.size || time(stats.tick, recheck), 600);
  function recheck() {
    if (state.comparing) return;
    const all = [...state.tweaks.values()];
    const lost = all.filter((t) => !t.el.isConnected);
    const adopt = (tweak, again) => {
      if (!again || all.some((t) => t.el === again)) return;
      if (tweak.at && tweak.at !== here()) return; // made on another screen
      if (!sameSource(again, tweak.element.react && tweak.element.react.jsxSource)) return;
      if (state.selected === tweak.el) state.selected = again;
      tweak.el = again;
      elementKeys.set(again, tweak.key);
    };
    adoptRemounts(all, adopt);
    // Selectors count siblings in source order. Where a match sits among moved siblings,
    // look it up again with them put back for a moment.
    const parents = new Set(all.filter((t) => t.move && t.el.isConnected).map((t) => t.el.parentElement));
    const retry = [];
    for (const tweak of lost.filter((t) => t.insert && (!t.at || t.at === here()))) placeInsert(tweak);
    for (const tweak of lost.filter((t) => !t.el.isConnected && !t.insert)) {
      const again = document.querySelector(tweak.element.selector);
      if (!again) continue; // not on the page now: try again later, without touching anything
      if ([...parents].some((p) => p.contains(again))) retry.push(tweak);
      else adopt(tweak, again);
    }
    if (retry.length) {
      parents.forEach((p) => layoutMoves(p, { original: true }));
      const found = retry.map((t) => document.querySelector(t.element.selector));
      parents.forEach((p) => layoutMoves(p));
      retry.forEach((t, i) => adopt(t, found[i]));
    }
    for (const tweak of all) if (tweak.el.isConnected) reapply(tweak);
  }

  // In the studio, only the frame whose panel is docked edits; the others mirror its previews.
  function ownsPanel() {
    return !STUDIO || (panel.isConnected && panel.ownerDocument === STUDIO.document);
  }

  function resync() {
    for (const t of [...state.tweaks.values()]) {
      for (const [key, change] of Object.entries(t.changes)) clearChange(t.el, key, change);
      if (t.text) t.el.textContent = t.text.from;
      if (t.removed) clearRemoved(t);
      if (t.insert) t.el.remove();
      if (t.move && t.el.parentElement) layoutMoves(t.el.parentElement, { original: true });
    }
    state.tweaks.clear();
    restore();
  }
  addEventListener("storage", (e) => {
    if (e.key === STORE_KEY && STUDIO && !ownsPanel()) resync();
  });

  // ---------- before / after ----------
  // Hold \ (or the studio's Compare) to see the page as the source has it, without the previews.
  function compare(on) {
    if (!!state.comparing === on) return;
    state.comparing = on;
    for (const t of state.tweaks.values()) {
      for (const [key, change] of Object.entries(t.changes)) {
        if (on) clearChange(t.el, key, change);
        else if (change.to !== undefined) applyChange(t.el, key, change);
      }
      if (t.text) t.el.textContent = on ? t.text.from : t.text.to;
      if (t.removed) on ? clearRemoved(t) : applyRemoved(t);
      if (t.insert) t.el.hidden = on;
      if (t.move && t.el.parentElement) layoutMoves(t.el.parentElement, { original: on });
    }
    updateStateSheet();
    updateReachSheet();
    host.classList.toggle("comparing", on);
  }

  // ---------- copy / paste style ----------
  const COPY_PROPS = [
    "font-size", "font-weight", "line-height", "letter-spacing", "color", "text-align",
    "background-color", "background-image", "opacity", "box-shadow",
    ...GROUPS["border-radius"], ...GROUPS["border-width"], ...GROUPS["border-color"], ...GROUPS.padding,
  ];
  const CLIP_KEY = "ui-tweaks:style-clipboard";

  function copyStyle(el) {
    const t = state.tweaks.get(keyOf(el));
    const values = Object.fromEntries(COPY_PROPS.map((p) => [p, (t && t.changes[p] && t.changes[p].to) || computed(el, p)]));
    try {
      localStorage.setItem(CLIP_KEY, JSON.stringify({ from: describe(el).selector, values }));
    } catch {}
    toast("Style copied");
  }

  // ---------- copy as code ----------
  // The styles that shape the element (with your previews), as CSS or Tailwind; or its JSX from the source.
  const CODE_PROPS = ["display", "position", "top", "right", "bottom", "left", "z-index", "flex-direction", "flex-wrap", "justify-content", "align-items", "align-self", "flex-grow", "gap", "row-gap", "column-gap", "width", "height", "min-width", "max-width", "min-height", "max-height", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin-top", "margin-right", "margin-bottom", "margin-left", "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "text-align", "color", "background-color", "background-image", "border-top-width", "border-top-style", "border-top-color", "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius", "box-shadow", "opacity", "overflow"];
  // Values worth writing down: set by a rule, inline, or by you; not just inherited defaults.
  function codeStyles(el) {
    const t = state.tweaks.get(keyOf(el));
    const out = {};
    for (const p of CODE_PROPS) {
      const own = t && t.changes[p] && t.changes[p].to;
      const rule = matchedRules(el, p)[0];
      const set = own || el.style.getPropertyValue(p) || (rule && rule.value.replace(/\s*!important$/, ""));
      if (!set) continue;
      // A shorthand in the rule: take this longhand's resolved value (keeps var() when it's the whole value).
      out[p] = own || (/^var\(/.test(set) && rule && rule.property === p ? set : computed(el, p));
    }
    return out;
  }
  async function copyCode(el, kind) {
    let text = "";
    try {
      if (kind === "jsx") {
        const loc = describe(el).react && describe(el).react.jsxSource;
        if (!loc) return toast("No source location for this element");
        const res = await fetch(API + "/jsx?loc=" + encodeURIComponent(loc));
        const out = await res.json();
        if (!res.ok) return toast(out.error || "Couldn't read the JSX");
        text = out.code;
      } else {
        const styles = codeStyles(el);
        if (kind === "css") {
          const sel = el.classList[0] ? "." + el.classList[0] : el.tagName.toLowerCase();
          text = `${sel} {\n${Object.entries(styles).map(([p, v]) => `  ${p}: ${v};`).join("\n")}\n}`;
        } else {
          const res = await fetch(API + "/tailwind", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ styles }) });
          const out = await res.json();
          text = out.classes;
          if (out.skipped && out.skipped.length) toast(`No utility for: ${out.skipped.slice(0, 3).join(", ")}${out.skipped.length > 3 ? "…" : ""}`);
        }
      }
      await navigator.clipboard.writeText(text);
      toast(`Copied ${kind === "jsx" ? "JSX" : kind === "css" ? "CSS" : "Tailwind classes"}`);
    } catch (error) {
      // The clipboard can refuse (no focus, permissions): show it to copy by hand instead.
      state.copyFallback = text;
      toast(text ? "Couldn't use the clipboard; the text is in the console" : `Couldn't copy: ${error.message}`);
      if (text) console.log(text);
    }
  }

  function pasteStyle(el) {
    let clip = null;
    try {
      clip = JSON.parse(localStorage.getItem(CLIP_KEY) || "null");
    } catch {}
    if (!clip) return toast("Copy a style first (⌘⌥C)");
    const t = state.tweaks.get(keyOf(el));
    let n = 0;
    for (const [prop, value] of Object.entries(clip.values)) {
      const current = (t && t.changes[prop] && t.changes[prop].to) || computed(el, prop);
      if (value !== current) {
        setStyle(el, prop, value, true);
        n++;
      }
    }
    render();
    toast(n ? `Pasted ${n} propert${n === 1 ? "y" : "ies"}` : "Already the same style");
  }

  function persist() {
    state.codePreview = null; // a dry run is stale once anything changes
    try {
      const drafts = [...state.tweaks.values()].map((t) => ({
        at: t.at,
        jsx: t.element.react && t.element.react.jsxSource,
        selector: t.element.selector,
        changes: t.changes,
        text: t.text,
        note: t.note,
        move: t.move || undefined,
        removed: t.removed || undefined,
        insert: t.insert || undefined,
        props: t.props && Object.keys(t.props).length ? t.props : undefined,
        component: t.component || undefined,
        reach: t.reach || undefined,
        scope: t.scope,
        batchId: t.batchId,
        sentId: t.sentId,
        skipped: t.skipped,
      }));
      // Drafts made on other screens stay as they are until you're back on that screen.
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      const mine = new Set(drafts.map((d) => d.at + "|" + d.selector));
      for (const t of state.tweaks.values()) if (t.at) heldScreens.add(t.at);
      heldScreens.add(here());
      const elsewhere = ((saved && saved.drafts) || []).filter((d) => d.at && !heldScreens.has(d.at) && !mine.has(d.at + "|" + d.selector));
      const pending = (state.restoring || []).filter((d) => !mine.has((d.at || here()) + "|" + d.selector));
      localStorage.setItem(STORE_KEY, JSON.stringify({ drafts: [...drafts, ...pending, ...elsewhere], note: state.note, sent: [...state.sentBatches] }));
      if (state.instant) scheduleInstant();
    } catch {}
  }

  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (!saved) return;
      state.note = saved.note || "";
      state.sentBatches = new Map(saved.sent || []);
      let waiting = (saved.drafts || []).filter((d) => (d.at || here()) === here());
      let tries = 0;
      const attempt = () => {
        waiting = waiting.filter((d) => {
          if (d.insert) {
            // A new element: rebuild its preview where it was put.
            const t = { key: "e" + ++keyCounter, insert: d.insert, el: null };
            if (!document.querySelector(d.insert.parentSelector)) return true;
            const tweak = { key: t.key, el: document.createElement("div"), at: d.at || here(), element: null, changes: d.changes || {}, text: d.text || null, note: d.note || "", batchId: d.batchId, sentId: d.sentId, skipped: d.skipped, insert: d.insert, props: d.props, component: d.component, reach: d.reach, scope: d.scope };
            state.tweaks.set(tweak.key, tweak);
            if (!placeInsert(tweak)) {
              state.tweaks.delete(tweak.key);
              return true;
            }
            tweak.element = describe(tweak.el);
            reapply(tweak);
            if (d.text && d.text.to !== undefined) tweak.el.textContent = d.text.to;
            return false;
          }
          const el = document.querySelector(d.selector);
          if (!el || !sameSource(el, d.jsx)) return true;
          const tweak = tweakFor(el);
          Object.assign(tweak, { at: d.at || here(), changes: d.changes, text: d.text, note: d.note, move: d.move || null, removed: !!d.removed, props: d.props, component: d.component, reach: d.reach, scope: d.scope, batchId: d.batchId, sentId: d.sentId, skipped: d.skipped });
          reapply(tweak);
          if (d.text && d.text.to !== undefined) el.textContent = d.text.to;
          return false;
        });
        // Drafts not matched yet are kept by persist() meanwhile, so an early save doesn't drop them.
        state.restoring = waiting;
        render();
        // The app may still be rendering: keep looking for a few seconds.
        if (waiting.length && ++tries < 20) setTimeout(attempt, 300);
        else state.restoring = waiting.length ? waiting : null;
      };
      attempt();
    } catch {}
  }

  // ---------- UI ----------
  const host = document.createElement("ui-tweaks-overlay");
  host.style.cssText = "all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
  <style>
    :host { --bg:var(--tk-n1e1e1e, #1e1e1e); --bg2:#2c2c2c; --line:var(--tk-n3a3a3a, #3a3a3a); --text:#e6e6e6; --dim:#9a9a9a; --accent:#0d99ff; --accent2:#7b61ff; --ok:#14ae5c; }
    * { box-sizing: border-box; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .launch { position: fixed; right: 16px; bottom: 16px; pointer-events: auto; height: 36px; padding: 0 14px 0 10px; border-radius: 18px; border: 1px solid var(--line); background: var(--bg); color: var(--text); font-size: 12px; font-weight: 600; display: flex; align-items: center; gap: 8px; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); }
    .launch:hover { background: var(--tk-n262626, #262626); }
    .launch .dot { width: 18px; height: 18px; border-radius: 6px; background: conic-gradient(from 200deg, #f24e1e, #ff7262, #a259ff, #1abcfe, #0acf83, #f24e1e); }
    .launch .count { background: var(--accent); color:  var(--tk-hi, #fff); border-radius: 9px; padding: 1px 7px; font-size: 11px; }
    .hover-box, .sel-box, .pad, .mar { position: fixed; pointer-events: none; }
    .hover-box { outline: 1px solid var(--accent); background: rgba(13,153,255,.06); }
    .sel-box { outline: 2px solid var(--accent); }
    .pad { background: rgba(20,174,92,.18); }
    .mar { background: rgba(255,140,40,.16); }
    .tag { position: fixed; pointer-events: none; background: var(--accent); color: #fff; font-size: 10px; font-weight: 600; padding: 2px 6px; border-radius: 3px; white-space: nowrap; }
    .panel { position: fixed; top: 12px; right: 12px; bottom: 12px; width: 272px; pointer-events: auto; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 10px 40px rgba(0,0,0,calc(.45 * var(--tk-sh, 1))); display: flex; flex-direction: column; font-size: 11px; overflow: hidden; }
    .panel.left { right: auto; left: 12px; }
    .bar { display: flex; align-items: center; gap: 4px; padding: 8px; border-bottom: 1px solid var(--line); }
    .bar .title { font-weight: 600; font-size: 12px; margin-right: auto; padding-left: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .bar button { flex: none; white-space: nowrap; padding: 0 6px; }
    button.icon, button.btn { background: transparent; border: 1px solid transparent; color: var(--text); border-radius: 5px; cursor: pointer; font-size: 11px; height: 26px; padding: 0 8px; }
    button.icon:hover, button.btn:hover { background: var(--bg2); }
    button.icon.on { background: var(--accent); color: var(--tk-hi, #fff); }
    button.btn.primary { background: var(--accent); color: var(--tk-hi, #fff); font-weight: 600; }
    button.btn.primary:hover { background: #0b85de; }
    button.btn.primary:disabled { background: var(--tk-n3a3a3a, #3a3a3a); color: var(--dim); cursor: default; }
    button.btn.ghost { border-color: var(--line); }
    .scroll { flex: 1; overflow-y: auto; }
    .empty { padding: 28px 18px; color: var(--dim); line-height: 1.5; text-align: center; }
    .empty b { color: var(--text); }
    .sec { padding: 10px 12px; border-bottom: 1px solid var(--line); }
    .sec h4 { margin: 0 0 8px; font-size: 11px; font-weight: 600; color: var(--text); display: flex; align-items: center; justify-content: space-between; }
    .el-name { font-weight: 600; font-size: 12px; word-break: break-all; }
    .el-meta { color: var(--dim); margin-top: 4px; line-height: 1.45; word-break: break-all; }
    .el-meta code { color: var(--tk-cc7a4ff, #c7a4ff); font-family: ui-monospace, Menlo, monospace; font-size: 10.5px; }
    .crumbs { display: flex; flex-wrap: wrap; gap: 2px; margin-top: 6px; }
    .crumbs button { background: var(--bg2); border: 0; color: var(--dim); border-radius: 3px; font-size: 10px; padding: 2px 5px; cursor: pointer; }
    .crumbs button:hover { color: var(--text); }
    .layers { margin-top: 8px; border: 1px solid var(--line); border-radius: 6px; padding: 3px; max-height: 220px; overflow-y: auto; }
    .layer-row { display: flex; align-items: center; gap: 6px; width: 100%; height: 24px; background: transparent; border: 0; border-radius: 4px; color: var(--text); font-size: 11px; cursor: pointer; text-align: left; padding-right: 6px; }
    .layer-row:hover { background: var(--bg2); }
    .layer-row.on { background: rgba(13,153,255,.22); }
    .layer-icon { width: 14px; flex: none; text-align: center; color: var(--dim); font-size: 10px; }
    .layer-icon.k-gradient { color: var(--tk-ca6f24a, #a6f24a); }
    .layer-icon.k-fill { color: var(--tk-cc7a4ff, #c7a4ff); }
    .layer-icon.k-media { color: var(--tk-c1abcfe, #1abcfe); }
    .layer-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: none; max-width: 120px; }
    .layer-text { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 1; }
    .layer-dot { width: 6px; height: 6px; border-radius: 3px; background: var(--accent2); flex: none; margin-left: auto; }
    .layer-more { color: var(--dim); font-size: 10px; height: 20px; line-height: 20px; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }
    .grid4 .field label { width: 14px; }
    .grid4 .field input { padding-right: 2px; text-align: center; }
    .field { display: flex; align-items: center; height: 28px; background: var(--bg2); border: 1px solid transparent; border-radius: 5px; min-width: 0; }
    .field:hover { border-color: var(--line); }
    .field:focus-within { border-color: var(--accent); }
    .field.changed { box-shadow: inset 2px 0 0 var(--accent2); }
    .field label { color: var(--dim); width: 24px; flex: none; text-align: center; cursor: ew-resize; user-select: none; font-size: 10px; }
    .field input, .field select { flex: 1; min-width: 0; height: 100%; background: transparent; border: 0; color: var(--text); font-size: 11px; outline: none; padding: 0 6px 0 0; }
    .field select { padding-left: 6px; appearance: none; cursor: pointer; }
    .field select option { background: var(--bg); }
    .swatch { width: 16px; height: 16px; margin: 0 6px; border-radius: 3px; border: 1px solid rgba(255,255,255,.15); flex: none; position: relative; overflow: hidden; background-image: linear-gradient(45deg,#555 25%,transparent 25%,transparent 75%,#555 75%), linear-gradient(45deg,#555 25%,transparent 25%,transparent 75%,#555 75%); background-size: 8px 8px; background-position: 0 0, 4px 4px; }
    .swatch i { position: absolute; inset: 0; }
    .swatch input { position: absolute; inset: -4px; opacity: 0; cursor: pointer; width: 30px; height: 30px; }
    .row { margin-top: 6px; }
    .layer { display: flex; align-items: center; gap: 6px; height: 30px; background: var(--bg2); border-radius: 5px; padding: 0 2px 0 8px; margin-bottom: 4px; }
    .layer.changed { box-shadow: inset 2px 0 0 var(--accent2); }
    .layer-name { width: 74px; flex: none; color: var(--dim); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .stops { flex: 1; display: flex; flex-wrap: wrap; gap: 3px; min-width: 0; }
    .stops .swatch { margin: 0; width: 15px; height: 15px; }
    details summary { color: var(--dim); font-size: 10px; cursor: pointer; margin-top: 6px; }
    .lbl { color: var(--dim); font-size: 10px; margin: 8px 0 4px; }
    .lbl:first-child { margin-top: 0; }
    .seg { display: flex; background: var(--bg2); border-radius: 5px; padding: 2px; gap: 2px; }
    .seg button { flex: 1; height: 24px; background: transparent; border: 0; color: var(--dim); border-radius: 4px; cursor: pointer; font-size: 10.5px; }
    .seg button.on { background: var(--tk-n444444, #444); color: var(--text); }
    .bm { position: relative; border: 1px dashed #5a5a5a; border-radius: 6px; padding: 22px 34px; background: rgba(246, 178, 107, .07); }
    .bm.pad { border-style: solid; border-color: #4a4a4a; padding: 20px 34px; background: rgba(147, 196, 125, .09); }
    .bm-c { height: 22px; display: flex; align-items: center; justify-content: center; background: var(--bg2); border-radius: 3px; color: var(--dim); font-size: 10px; }
    .bm-tag { position: absolute; left: 6px; top: 4px; font-size: 9px; color: var(--dim); text-transform: uppercase; letter-spacing: .04em; pointer-events: none; }
    .bm input { position: absolute; width: 32px; height: 18px; background: transparent; border: 1px solid transparent; border-radius: 3px; color: var(--text); font-size: 10.5px; text-align: center; outline: none; padding: 0; }
    .bm input:hover { border-color: var(--line); }
    .bm input:focus { border-color: var(--accent); background: var(--bg); }
    .bm input.changed { color: var(--accent2); }
    .bm input.t { top: 2px; left: 50%; transform: translateX(-50%); }
    .bm input.b { bottom: 2px; left: 50%; transform: translateX(-50%); }
    .bm input.l { left: 1px; top: 50%; transform: translateY(-50%); }
    .bm input.r { right: 1px; top: 50%; transform: translateY(-50%); }
    .quick { display: flex; gap: 4px; margin-top: 6px; }
    .quick button { flex: 1; height: 24px; background: var(--bg2); border: 1px solid transparent; border-radius: 4px; color: var(--text); font-size: 10.5px; cursor: pointer; padding: 0; }
    .quick button:hover { border-color: var(--line); }
    .cb-note { color: var(--dim); font-size: 10px; margin-top: 6px; line-height: 1.4; word-break: break-all; }
    textarea { width: 100%; min-height: 54px; resize: vertical; background: var(--bg2); border: 1px solid transparent; border-radius: 5px; color: var(--text); font-size: 11px; padding: 6px 8px; outline: none; }
    textarea:focus { border-color: var(--accent); }
    .changes { padding: 10px 12px; border-top: 1px solid var(--line); max-height: 34%; overflow-y: auto; }
    .change { display: flex; align-items: flex-start; gap: 6px; padding: 5px 0; border-bottom: 1px dashed var(--tk-n333333, #333); }
    .change:last-child { border-bottom: 0; }
    .change .what { flex: 1; min-width: 0; cursor: pointer; }
    .change .what b { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .change .what span { color: var(--dim); display: block; line-height: 1.4; word-break: break-word; }
    .warn { margin: 0; padding: 8px 12px; background: var(--tk-t3a2a10, #3a2a10); color: #ffc46b; font-size: 10.5px; line-height: 1.45; white-space: pre-line; border-bottom: 1px solid var(--line); }
    .token-toggle { height: 22px; padding: 0 6px; color: var(--dim); }
    .token-list { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 4px; max-height: 120px; overflow-y: auto; }
    .token { display: flex; align-items: center; gap: 4px; background: var(--bg2); border: 0; border-radius: 4px; color: var(--text); font-size: 10px; padding: 3px 6px; cursor: pointer; }
    .token:hover { background: var(--tk-n3a3a3a, #3a3a3a); }
    .token i { width: 10px; height: 10px; border-radius: 2px; border: 1px solid rgba(var(--tk-fg, 255,255,255),.2); }
    .code-preview { margin: 4px 0 8px; }
    .code-preview .diff-file { margin-top: 6px; }
    .code-preview .diff-name { font-weight: 600; font-size: 10.5px; color: var(--text); }
    .code-preview pre { margin: 2px 0 0; padding: 6px 8px; background: var(--tk-n141414, #141414); border-radius: 4px; font: 10px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dim); overflow-x: auto; max-height: 180px; overflow-y: auto; white-space: pre; }
    .code-preview .add { color: var(--tk-c7ee2a8, #7ee2a8); }
    .code-preview .del { color: var(--tk-cff9b8f, #ff9b8f); }
    .code-preview .hunk { color: var(--tk-c8fb4ff, #8fb4ff); }
    .pill.warn { background: var(--tk-t5a3a12, #5a3a12); color: #ffc46b; }
    .pill { font-size: 9.5px; padding: 1px 5px; border-radius: 3px; background: var(--tk-t3d2f66, #3d2f66); color: #c7b8ff; margin-left: 4px; font-weight: 600; }
    .foot { display: flex; gap: 6px; padding: 10px 12px; border-top: 1px solid var(--line); }
    .foot .btn.primary { flex: 1; }
    .toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--bg); color: var(--text); border: 1px solid var(--line); padding: 8px 14px; border-radius: 8px; font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); pointer-events: none; transition: opacity .2s; }
    .measure { position: fixed; pointer-events: none; background: #f24822; }
    .measure-label { position: fixed; pointer-events: none; background: #f24822; color: #fff; font-size: 10px; font-weight: 600; padding: 1px 4px; border-radius: 3px; }
    .hover-box.measuring { outline-color: #f24822; background: rgba(242,72,34,.06); }
    :host(.comparing) .sel-box, :host(.comparing) .pad, :host(.comparing) .mar { opacity: .25; }
    .contrast { display: flex; align-items: center; gap: 6px; margin-top: 6px; font-size: 10.5px; color: var(--dim); }
    .contrast b { color: var(--text); font-weight: 600; }
    .contrast .ok { color: #14ae5c; }
    .contrast .no { color: #f24822; }
    .sec h4 { cursor: pointer; user-select: none; }
    .sec h4 .caret { color: var(--dim); font-size: 9px; width: 10px; display: inline-block; }
    .sec h4 .h-title { margin-right: auto; }
    .sec.collapsed > :not(h4) { display: none !important; }
    .sec.collapsed h4 { margin-bottom: 0; }
    .h-btn { background: transparent; border: 0; color: var(--dim); font-size: 10.5px; cursor: pointer; padding: 1px 4px; border-radius: 3px; }
    .h-btn:hover { color: var(--text); background: var(--bg2); }
    .align-row { display: flex; gap: 8px; align-items: stretch; }
    .pad9 { display: grid; grid-template-columns: repeat(3, 18px); grid-template-rows: repeat(3, 18px); gap: 2px; padding: 4px; background: var(--bg2); border-radius: 5px; flex: none; }
    .pad9 button { border: 0; background: transparent; border-radius: 3px; cursor: pointer; display: grid; place-items: center; padding: 0; }
    .pad9 button::after { content: ""; width: 4px; height: 4px; border-radius: 2px; background: #666; }
    .pad9 button:hover { background: var(--tk-n3a3a3a, #3a3a3a); }
    .pad9 button.on::after { width: 10px; height: 10px; border-radius: 2px; background: var(--accent); }
    .align-side { flex: 1; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .size-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
    .size-row > div { min-width: 0; }
    .size-row .seg button { font-size: 10px; padding: 0; min-width: 0; overflow: hidden; }
    .seg { min-width: 0; }
    .scroll { overflow-x: hidden; }
    .arrange { display: flex; gap: 2px; margin-top: 6px; }
    .arrange button { flex: 1; background: var(--bg2); border: 0; color: var(--text); border-radius: 3px; font-size: 10px; height: 22px; cursor: pointer; padding: 0 2px; }
    .arrange button:hover { background: var(--tk-n3a3a3a, #3a3a3a); }
    .arrange button.danger:hover { background: var(--tk-t5a1f1f, #5a1f1f); color: #ffb4a8; }
    .layer-row.drop-before { box-shadow: inset 0 2px 0 var(--accent); }
    .layer-row.drop-after { box-shadow: inset 0 -2px 0 var(--accent); }
    .layer-row.dragging { opacity: .4; }
    .ask-box textarea { min-height: 44px; }
    .ask-actions { display: flex; gap: 4px; margin-top: 6px; }
    .ask-actions button { flex: 1; height: 26px; border-radius: 5px; border: 1px solid var(--line); background: var(--bg2); color: var(--text); cursor: pointer; font-size: 11px; }
    .ask-actions button.go { background: var(--accent2); border-color: transparent; color: var(--tk-hi, #fff); font-weight: 600; }
    .ask-actions button:disabled { opacity: .45; cursor: default; }
    .ask-item { margin-top: 8px; padding: 7px 8px; border-radius: 6px; background: var(--bg2); }
    .ask-top { display: flex; gap: 6px; align-items: flex-start; }
    .ask-what { flex: 1; min-width: 0; line-height: 1.35; word-break: break-word; }
    .ask-state { font-size: 9.5px; padding: 1px 6px; border-radius: 8px; background: var(--tk-n3a3a3a, #3a3a3a); color: var(--dim); white-space: nowrap; }
    .ask-state.running { background: var(--tk-t3d2f66, #3d2f66); color: #c7b8ff; }
    .ask-state.done { background: var(--tk-t163d2a, #163d2a); color: #6fe0a0; }
    .ask-state.failed { background: var(--tk-t4a2a12, #4a2a12); color: #ffc46b; }
    .ask-x { background: transparent; border: 0; color: var(--dim); cursor: pointer; padding: 0 2px; font-size: 11px; }
    .ask-sub { color: var(--dim); font-size: 10.5px; margin-top: 4px; line-height: 1.4; word-break: break-word; }
    .variant { display: flex; gap: 6px; align-items: center; margin-top: 5px; padding: 5px 6px; border-radius: 5px; border: 1px solid var(--line); cursor: pointer; }
    .variant:hover, .variant.on { border-color: var(--accent2); background: rgba(123,97,255,.12); }
    .variant .v-text { flex: 1; min-width: 0; }
    .variant .v-text b { display: block; font-size: 11px; }
    .variant .v-text span { color: var(--dim); font-size: 10px; }
    .variant button { height: 22px; padding: 0 8px; border-radius: 4px; border: 0; background: var(--accent2); color: var(--tk-hi, #fff); cursor: pointer; font-size: 10.5px; }
    .ins-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }
    .ins-grid button, .ins-list button { background: var(--bg2); border: 1px solid transparent; border-radius: 5px; color: var(--text); cursor: pointer; font-size: 10.5px; height: 30px; }
    .ins-grid button:hover, .ins-list button:hover, .ins-list button.on, .ins-grid button.on { border-color: var(--accent); }
    .ins-list { display: flex; flex-direction: column; gap: 3px; max-height: 200px; overflow-y: auto; }
    .ins-list button { display: flex; justify-content: space-between; align-items: center; padding: 0 8px; text-align: left; height: 26px; }
    .ins-list button span { color: var(--dim); font-size: 10px; }
    .prop-row { display: grid; grid-template-columns: 82px minmax(0, 1fr); gap: 6px; align-items: center; margin-top: 4px; }
    .prop-row > span { color: var(--dim); font-size: 10.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .prop-row input { width: 100%; height: 26px; background: var(--bg2); border: 1px solid transparent; border-radius: 5px; color: var(--text); font-size: 11px; padding: 0 6px; outline: none; }
    .prop-row input:focus { border-color: var(--accent); }
    .prop-row.changed > span { color: var(--accent2); }
    .eyedrop { flex: none; width: 22px; height: 22px; margin-right: 3px; border: 0; border-radius: 4px; background: transparent; color: var(--dim); cursor: pointer; font-size: 12px; padding: 0; }
    .eyedrop:hover { background: var(--tk-n3a3a3a, #3a3a3a); color: var(--text); }
    .swatch-row { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 4px; }
    .swatch-row button { width: 16px; height: 16px; border-radius: 4px; border: 1px solid rgba(255,255,255,.18); padding: 0; cursor: pointer; }
    .swatch-row button.on { outline: 2px solid var(--accent); outline-offset: 1px; }
    .palette { position: fixed; z-index: 5; background: var(--tk-n1a1a1a, #1a1a1a); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 16px 48px rgba(0,0,0,calc(.55 * var(--tk-sh, 1))); overflow: hidden; pointer-events: auto; }
    .palette input { width: 100%; height: 38px; border: 0; border-bottom: 1px solid var(--line); background: transparent; color: var(--text); font-size: 13px; padding: 0 12px; outline: none; }
    .palette .p-list { max-height: 320px; overflow-y: auto; padding: 4px; }
    .palette .p-item { display: flex; justify-content: space-between; gap: 8px; align-items: center; padding: 7px 8px; border-radius: 6px; cursor: pointer; font-size: 11.5px; }
    .palette .p-item.on { background: rgba(13,153,255,.22); }
    .palette .p-item span { color: var(--dim); font-size: 10px; white-space: nowrap; }
    .palette .p-empty { padding: 10px; color: var(--dim); font-size: 11px; }
    .sp-handle { position: fixed; pointer-events: auto; background: #f24e9e; border: 1px solid #fff; border-radius: 3px; z-index: 1; opacity: .85; }
    .sp-handle:hover, .sp-handle.on { opacity: 1; transform: scale(1.15); }
    .sp-handle.h { width: 18px; height: 5px; margin: -2.5px 0 0 -9px; cursor: ns-resize; }
    .sp-handle.v { width: 5px; height: 18px; margin: -9px 0 0 -2.5px; cursor: ew-resize; }
    .off-token .btn { flex: none; max-width: 60%; overflow: hidden; text-overflow: ellipsis; }
    .ck-pin { position: fixed; pointer-events: auto; min-width: 18px; height: 18px; margin: -9px 0 0 -9px; padding: 0 4px; border-radius: 9px; color: #fff; font: 700 10px/18px system-ui, -apple-system, sans-serif; text-align: center; box-shadow: 0 1px 4px rgba(0,0,0,.4), 0 0 0 1.5px #fff; cursor: pointer; z-index: 2; }
    .ck-pin.ck-bad { background: #e5484d; }
    .ck-outline { display: flex; flex-direction: column; gap: 1px; margin: 6px 0 8px; padding: 4px; border-radius: 8px; background: var(--bg2); }
    .ck-outline button { display: flex; align-items: center; gap: 8px; min-height: 24px; padding: 2px 8px; border: 0; border-radius: 5px; background: transparent; color: var(--text); font-size: 11.5px; text-align: left; cursor: pointer; }
    .ck-outline button:hover { background: var(--hover); }
    .ck-outline .ol-tag { flex: none; min-width: 22px; padding: 1px 5px; border-radius: 4px; background: rgba(13,153,255,.16); color: var(--tk-c6cb8ff, #6cb8ff); font: 600 10px/14px var(--mono, ui-monospace, monospace); text-align: center; }
    .ck-outline .ol-l .ol-tag { background: rgba(255,196,107,.16); color: var(--tk-cffc46b, #ffc46b); }
    .ck-outline button span:last-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .h-shots { display: flex; gap: 6px; margin: 6px 0 2px; }
    .h-shots a { display: flex; flex-direction: column; gap: 3px; color: var(--dim); font-size: 10.5px; text-decoration: none; }
    .h-shots img { width: 96px; height: 72px; object-fit: cover; object-position: top; border-radius: 6px; background: var(--bg2); outline: 1px solid rgba(var(--tk-fg, 255,255,255),.1); outline-offset: -1px; }
    .h-shots a:hover img { outline-color: #0d99ff; }
    .kb-pin { position: fixed; pointer-events: none; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 5px; background: #0d99ff; color: #fff; font: 700 10px/18px system-ui, -apple-system, sans-serif; text-align: center; font-variant-numeric: tabular-nums; box-shadow: 0 1px 4px rgba(0,0,0,.35), 0 0 0 1.5px #fff; z-index: 2; }
    .ck-pin.ck-warn { background: #d97706; }
    .ck-pin:hover, .ck-pin.on { transform: scale(1.2); z-index: 3; }
    .ck-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .ck-fix { width: 100%; margin: 8px 0 4px; }
    .ck-list { display: grid; gap: 2px; margin-top: 6px; }
    .ck-row { display: flex; align-items: center; gap: 8px; padding: 6px; border-radius: 8px; cursor: pointer; }
    .ck-row:hover, .ck-row.on { background: var(--hover); }
    .ck-row.gone { opacity: .45; }
    .ck-row .btn { flex: none; }
    .ck-n { flex: none; min-width: 18px; height: 18px; border-radius: 9px; color: var(--tk-hi, #fff); font: 700 10px/18px system-ui, -apple-system, sans-serif; text-align: center; }
    .ck-n.ck-bad { background: #e5484d; }
    .ck-n.ck-warn { background: #d97706; }
    .ck-text { flex: 1; min-width: 0; display: grid; }
    .ck-text b { font-weight: 600; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ck-text span { color: var(--dim); font-size: 10.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ck-back { display: block; width: 100%; margin-bottom: 8px; padding: 6px 8px; border: 0; border-radius: 8px; background: rgba(229,72,77,.12); color: var(--text); font: 500 11.5px system-ui, -apple-system, sans-serif; text-align: left; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ask-skills { margin: 6px 0 2px; }
    .skill-btn { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; height: 26px; padding: 0 6px 0 9px; border: 0; border-radius: 7px; background: var(--bg2); color: var(--label); font-size: 11.5px; cursor: pointer; }
    .skill-btn:hover, .skill-btn.open { background: var(--hover); color: var(--text); }
    .skill-btn .sk-k { color: var(--dim); }
    .skill-btn .sk-v { color: var(--text); font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .skill-btn .ic { width: 14px; height: 14px; opacity: .6; transition: transform .15s cubic-bezier(0.2, 0, 0, 1); }
    .skill-btn.open .ic { transform: rotate(180deg); }
    .skill-list { display: grid; gap: 1px; margin-top: 6px; padding: 4px; border-radius: 10px; background: var(--bg2); box-shadow: inset 0 0 0 1px var(--line); }
    .skill-row { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 8px; align-items: start; padding: 7px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--text); text-align: left; cursor: pointer; }
    .skill-row:hover { background: var(--hover); }
    .skill-row .sk-check { width: 14px; height: 14px; margin-top: 1px; border-radius: 4px; box-shadow: inset 0 0 0 1.5px rgba(var(--tk-fg, 255,255,255),.3); }
    .skill-row.on .sk-check { background: var(--tk-hi, #fff); box-shadow: none; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23111' stroke-width='3.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E"); background-size: 11px; background-position: center; background-repeat: no-repeat; }
    .skill-row .sk-text { display: grid; gap: 1px; min-width: 0; }
    .skill-row b { font-size: 12px; font-weight: 500; }
    .skill-row .sk-text span { font-size: 11px; color: var(--dim); line-height: 1.35; }
    .img-box { display: grid; gap: 8px; }
    .img-thumb { height: 96px; border-radius: 8px; background: repeating-conic-gradient(var(--tk-n2a2a2a, #2a2a2a) 0 25%, var(--tk-n222222, #222) 0 50%) 0 0 / 12px 12px; background-size: contain; background-repeat: no-repeat; background-position: center; box-shadow: inset 0 0 0 1px var(--line); }
    .img-thumb.dropping { box-shadow: inset 0 0 0 2px var(--accent); }
    .img-meta { display: flex; align-items: center; gap: 8px; color: var(--dim); font-size: 11px; min-width: 0; }
    .img-meta span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sp-handle.r { width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; border-radius: 50%; background: #fff; border-color: #f24e9e; cursor: nwse-resize; }
    .multi-box { position: fixed; pointer-events: none; outline: 2px solid var(--accent); outline-offset: 0; background: rgba(13,153,255,.06); }
    button.btn.ghost.on { background: #3d2f66; border-color: #7b61ff; color: #fff; }
    .hist-item { display: flex; gap: 8px; align-items: center; padding: 6px 4px; border-bottom: 1px dashed var(--tk-n333333, #333); }
    .hist-item:last-child { border-bottom: 0; }
    .hist-item .h-what { flex: 1; min-width: 0; }
    .hist-item .h-what b { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hist-item .h-what span { color: var(--dim); font-size: 10.5px; }
    .hist-item .h-what .h-detail { display: block; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hist-item.now b::after { content: " · now"; color: var(--accent); font-weight: 500; }
    .handle { position: fixed; width: 8px; height: 8px; margin: -4px 0 0 -4px; background: #fff; border: 1px solid var(--accent); border-radius: 1px; pointer-events: auto; z-index: 1; }
    .handle[data-dir=n], .handle[data-dir=s] { cursor: ns-resize; }
    .handle[data-dir=e], .handle[data-dir=w] { cursor: ew-resize; }
    .handle[data-dir=nw], .handle[data-dir=se] { cursor: nwse-resize; }
    .handle[data-dir=ne], .handle[data-dir=sw] { cursor: nesw-resize; }
    .drag-ghost { position: fixed; pointer-events: none; outline: 1px dashed var(--accent); background: rgba(13,153,255,.12); }
    .drop-line { position: fixed; pointer-events: none; background: var(--accent); border-radius: 2px; box-shadow: 0 0 0 1px #fff; }
    .guide { position: fixed; pointer-events: none; background: #f24822; }
    .drag-tip { position: fixed; pointer-events: none; background: var(--tk-n111111, #111); color: var(--tk-hi, #fff); font-size: 10px; padding: 2px 6px; border-radius: 3px; white-space: nowrap; }
    /* ---------- DialKit skin ----------
       After DialKit (github.com/joshpuckett/dialkit, MIT): a dark panel of quiet 36px rows on a 5% white
       surface, 8px corners, 6px gaps, 13px medium labels at 70% white, values in a monospace face,
       semibold section titles over hairline dividers, a single pill for the active segment, and one
       white primary action. Later rules here override the base styles above. */
    :host {
      --bg: var(--tk-n212121, #212121); --bg2: rgba(255,255,255,.05); --hover: rgba(var(--tk-fg, 255,255,255),.1); --active: rgba(var(--tk-fg, 255,255,255),.11);
      --subtle: rgba(var(--tk-fg, 255,255,255),.06); --line: rgba(var(--tk-fg, 255,255,255),.1); --line-hover: rgba(var(--tk-fg, 255,255,255),.15);
      --text: rgba(var(--tk-fg, 255,255,255),.95); --label: rgba(var(--tk-fg, 255,255,255),.7); --dim: rgba(var(--tk-fg, 255,255,255),.5);
      --row: 36px; --radius: 8px; --gap: 6px;
      --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    * { font-family: system-ui, -apple-system, "SF Pro Display", "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
    .panel { width: 320px; border-radius: 14px; border: 1px solid var(--line); box-shadow: 0 8px 32px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); font-size: 13px; background: var(--bg); }
    .scroll { scrollbar-width: thin; scrollbar-color: rgba(var(--tk-fg, 255,255,255),.12) transparent; }

    .bar { padding: 10px 10px 8px 12px; gap: 2px; border-bottom: 1px solid var(--subtle); }
    .bar .title { font-size: 15px; font-weight: 600; color: var(--tk-hi, #fff); letter-spacing: -.01em; padding-left: 0; }
    button.icon { height: 28px; min-width: 28px; padding: 0 7px; border: 0; border-radius: var(--radius); color: var(--label); font-size: 12.5px; font-weight: 500; transition: background .15s, color .15s; }
    button.icon:hover { background: var(--hover); color: var(--text); }
    button.icon.on { background: var(--active); color: var(--tk-hi, #fff); }

    .sec { padding: 10px 12px 12px; border-bottom: 1px solid var(--subtle); }
    .sec h4 { font-size: 13px; font-weight: 600; color: var(--label); letter-spacing: -.01em; margin: 0 0 8px; min-height: 22px; transition: color .15s; }
    .sec h4:hover { color: var(--text); }
    .sec h4 .caret { order: 9; margin-left: 6px; font-size: 9px; opacity: .6; width: auto; }
    .sec.collapsed h4 { margin-bottom: 0; }
    .lbl { font-size: 12px; font-weight: 500; color: var(--dim); margin: 12px 0 6px; }
    .row { margin-top: var(--gap); }
    .grid2, .grid4, .size-row { gap: var(--gap); }

    .el-name { font-size: 14px; font-weight: 600; color: var(--tk-hi, #fff); letter-spacing: -.01em; }
    .el-meta { font-size: 12px; color: var(--dim); }
    .el-meta code { font-family: var(--mono); font-size: 11.5px; color: var(--tk-cc7b8ff, #c7b8ff); }
    .crumbs { gap: 4px; margin-top: 8px; }
    .crumbs button { height: 24px; padding: 0 8px; border-radius: 6px; background: var(--bg2); color: var(--label); font-size: 11.5px; font-weight: 500; transition: background .15s, color .15s; }
    .crumbs button:hover { background: var(--hover); color: var(--text); }

    .layers { border: 0; background: var(--bg2); border-radius: var(--radius); padding: 4px; margin-top: 10px; }
    .layer-row { height: 28px; border-radius: 6px; font-size: 12.5px; color: var(--label); }
    .layer-row:hover { background: var(--hover); color: var(--text); }
    .layer-row.on { background: var(--active); color: var(--tk-hi, #fff); }
    .layer-text { color: var(--dim); }

    /* Rows: label left, value right, like DialKit's labeled controls. */
    .field { height: var(--row); border: 0; border-radius: var(--radius); background: var(--bg2); transition: background .15s, box-shadow .15s; }
    .field:hover { background: var(--hover); border: 0; }
    .field:focus-within { background: var(--active); border: 0; box-shadow: inset 0 0 0 1px var(--line-hover); }
    .field.changed { box-shadow: inset 2px 0 0 var(--accent2); }
    .field label { width: 30px; font-size: 12px; font-weight: 500; color: var(--label); }
    .field input, .field select { font-family: var(--mono); font-size: 12.5px; font-weight: 500; color: var(--label); text-align: right; padding: 0 12px 0 0; text-align-last: right; }
    .field input:focus, .field select:focus { color: var(--tk-hi, #fff); }
    .grid4 .field label { width: 18px; }
    .grid4 .field input { text-align: center; padding: 0 4px 0 0; }
    .swatch { width: 18px; height: 18px; margin: 0 8px 0 10px; border-radius: 5px; border-color: rgba(255,255,255,.15); }

    /* Segmented: one pill on a quiet surface. */
    .seg { background: var(--bg2); border-radius: var(--radius); padding: 2px; gap: 0; }
    .seg button { height: 32px; border-radius: 6px; color: var(--label); font-size: 12.5px; font-weight: 500; transition: color .15s, background .15s; }
    .seg button:hover { color: var(--text); }
    .seg button.on { background: var(--active); color: var(--text); }

    /* Buttons: quiet surfaces; the one primary action is white. */
    button.btn, .quick button, .arrange button, .ask-actions button, .ins-grid button, .ins-list button { border: 0; border-radius: var(--radius); background: var(--bg2); color: rgba(var(--tk-fg, 255,255,255),.6); font-size: 12.5px; font-weight: 500; transition: background .15s, color .15s; }
    button.btn { height: 32px; padding: 0 12px; }
    button.btn:hover, .quick button:hover, .arrange button:hover, .ask-actions button:hover, .ins-grid button:hover, .ins-list button:hover { background: var(--hover); color: var(--text); border: 0; }
    button.btn.ghost { border: 0; }
    button.btn.ghost.on { background: var(--active); color: #fff; }
    button.btn.primary, .ask-actions button.go { background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; }
    button.btn.primary:hover, .ask-actions button.go:hover { background: color-mix(in srgb, var(--tk-hi, #fff) 88%, var(--tk-n212121, #212121)); color: #212121; }
    button.btn.primary:disabled { background: var(--bg2); color: var(--dim); }
    .quick button, .arrange button { height: 32px; }
    .arrange { gap: var(--gap); margin-top: 10px; }
    .arrange button.danger:hover { background: rgba(239,119,119,.15); color: var(--tk-cef7777, #ef7777); }
    .ask-actions { gap: var(--gap); margin-top: var(--gap); }
    .ask-actions button { height: 32px; }
    .ins-grid { gap: var(--gap); }
    .ins-grid button { height: var(--row); }
    .ins-list { gap: 4px; }
    .ins-list button { height: 32px; padding: 0 12px; }
    .ins-list button.on, .ins-grid button.on { background: var(--active); color: var(--tk-hi, #fff); }

    textarea { background: var(--bg2); border: 0; border-radius: var(--radius); color: var(--label); font-size: 13px; line-height: 1.45; padding: 9px 12px; transition: background .15s; }
    textarea:focus { border: 0; background: var(--active); color: var(--tk-hi, #fff); box-shadow: inset 0 0 0 1px var(--line-hover); }
    textarea::placeholder { color: rgba(var(--tk-fg, 255,255,255),.35); }

    .bm { border-color: rgba(var(--tk-fg, 255,255,255),.14); border-radius: 10px; background: rgba(246,178,107,.05); }
    .bm.pad { border-color: rgba(255,255,255,.1); border-radius: 8px; background: rgba(147,196,125,.06); }
    .bm input { font-family: var(--mono); font-size: 12px; color: var(--label); height: 20px; }
    .bm input:focus { color: var(--tk-hi, #fff); background: var(--bg); }
    .bm-c { background: var(--bg2); border-radius: 6px; font-family: var(--mono); font-size: 11px; color: var(--dim); }
    .bm-tag { font-size: 9.5px; color: var(--dim); }

    .prop-row { margin-top: var(--gap); }
    .prop-row > span { font-size: 12.5px; font-weight: 500; color: var(--label); }
    .prop-row input { height: 32px; border-radius: var(--radius); background: var(--bg2); border: 0; font-family: var(--mono); font-size: 12px; color: var(--label); text-align: right; padding: 0 10px; }
    .prop-row input:focus { background: var(--active); color: var(--tk-hi, #fff); box-shadow: inset 0 0 0 1px var(--line-hover); }

    .token-list { gap: 4px; }
    .token { border-radius: 6px; background: var(--bg2); font-size: 11px; color: var(--label); }
    .token:hover { background: var(--hover); color: var(--text); }
    .swatch-row { gap: 4px; margin-top: var(--gap); }
    .swatch-row button { width: 18px; height: 18px; border-radius: 5px; }

    .ask-item { background: var(--bg2); border-radius: var(--radius); padding: 9px 10px; }
    .ask-what { font-size: 12.5px; color: var(--text); }
    .ask-sub { font-size: 12px; }
    .variant { border: 0; background: rgba(var(--tk-fg, 255,255,255),.04); border-radius: var(--radius); padding: 8px 10px; }
    .variant:hover, .variant.on { background: var(--active); }
    .variant .v-text b { font-size: 12.5px; color: var(--text); }
    .variant .v-text span { font-size: 11.5px; }
    .variant button { height: 26px; border-radius: 6px; background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; font-size: 12px; }

    .changes { border-top: 1px solid var(--subtle); padding: 12px; }
    .change { border-bottom: 1px solid var(--subtle); padding: 8px 0; }
    .change .what b { font-size: 12.5px; color: var(--text); }
    .change .what span { font-size: 12px; }
    .foot { padding: 10px 12px 12px; gap: var(--gap); border-top: 1px solid var(--subtle); }

    .hist-item { border-bottom: 1px solid var(--subtle); padding: 8px 2px; }
    .hist-item .h-what b { font-size: 12.5px; color: var(--text); }
    .hist-item .h-what span { font-size: 11.5px; }

    .warn { background: rgba(255,196,107,.08); color: var(--tk-cffc46b, #ffc46b); border-bottom: 1px solid var(--subtle); font-size: 12px; }
    .contrast { font-size: 12px; }
    .empty { font-size: 13px; color: var(--label); line-height: 1.6; padding: 28px 22px; }
    .toast { background: var(--tk-n2a2a2a, #2a2a2a); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); font-size: 13px; font-weight: 500; padding: 9px 14px; }
    .palette { background: var(--tk-n2a2a2a, #2a2a2a); border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); }
    .palette input { height: 40px; font-size: 13.5px; border-bottom: 1px solid var(--subtle); }
    .palette .p-item { padding: 8px 10px; border-radius: var(--radius); font-size: 13px; color: var(--label); }
    .palette .p-item.on { background: var(--hover); color: var(--tk-hi, #fff); }
    .palette .p-item span { font-family: var(--mono); font-size: 11px; }
    .launch { border-radius: 999px; background: var(--tk-n212121, #212121); border-color: var(--line); font-weight: 600; }
    .bar .title { flex: 1; }
    .bar button.icon { min-width: 28px; padding: 0 6px; }
    /* Icons: one stroke weight, optically centred in square buttons. */
    .ic { display: block; flex: none; }
    button.icon:has(> .ic) { width: 28px; padding: 0; display: inline-grid; place-items: center; }
    button.icon.on { background: var(--active); color: var(--tk-hi, #fff); }
    button.icon:disabled { cursor: default; }
    .arrange { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; }
    .arrange button.icon { flex: none; width: 28px; height: 28px; padding: 0; display: inline-grid; place-items: center; background: transparent; color: var(--label); }
    .arrange button.icon:hover { background: var(--hover); color: var(--text); }
    .arrange button.icon.danger:hover { background: rgba(229,72,77,.16); color: var(--tk-cff8a8d, #ff8a8d); }
    .ask-pull { margin-top: 6px; height: 24px; padding: 0 9px; border: 0; border-radius: 6px; background: var(--bg2); color: var(--text); font-size: 11.5px; cursor: pointer; }
    .ask-pull:hover { background: var(--hover); }
    .bar-sep { width: 1px; height: 14px; background: var(--line); margin: 0 4px; flex: none; }
    /* Press feedback on every button, interruptible. */
    button { transition-property: background-color, color, box-shadow, opacity, transform; transition-duration: .15s; transition-timing-function: cubic-bezier(0.2, 0, 0, 1); }
    button:not(:disabled):active { transform: scale(0.96); }
    input, textarea, .field input, .el-meta, .zoom { font-variant-numeric: tabular-nums; }
    h4, .el-name { text-wrap: balance; }
    .empty, .ask-sub, .ex-why, .el-meta { text-wrap: pretty; }
    /* Empty state: a title, one line, and the few moves that matter, left-aligned. */
    .empty { text-align: left; padding: 18px 16px 14px; line-height: 1.45; }
    .empty-title { font-size: 13px; font-weight: 600; color: var(--text); letter-spacing: -.005em; }
    .empty-sub { margin-top: 3px; font-size: 12px; color: var(--dim); }
    .hints { display: grid; grid-template-columns: auto 1fr; gap: 7px 10px; align-items: center; margin: 14px 0 0; }
    .hints dt, .hints dd { margin: 0; }
    .hints dd { font-size: 12px; color: var(--label); }
    kbd { display: inline-block; min-width: 20px; padding: 2px 6px; border-radius: 5px; background: var(--bg2); box-shadow: inset 0 0 0 1px var(--line), 0 1px 0 rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); color: var(--text); font: 500 11px/16px var(--mono); text-align: center; white-space: nowrap; }
    /* The primary action gets the full width under the smaller ones, as in DialKit's panels. */
    .foot { flex-wrap: wrap; }
    .foot button.btn { flex: 1 1 0; min-width: 0; }
    .foot button.btn.primary { flex: 1 1 100%; order: 9; height: var(--row); font-size: 13px; }
    .change.running b { display: flex; align-items: center; gap: 0; }
    /* An apply's row: title and who did it on one line, files under it, Undo centred beside them. */
    .change.applied { align-items: center; }
    .change .what b.with-tag { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .change .what b.with-tag > .by-tag { margin-left: 0; }
    .change .what .by-tag { display: inline-block; flex: none; width: auto; line-height: 18px; padding: 0 8px; }
    .change .what b.with-tag .title { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text); font-size: 12.5px; }
    /* The row's span rules would otherwise win over the tag's own colours. */
    .what .by-tag.by-haiku, .h-what .by-tag.by-haiku { background: rgba(255,196,107,.14); color: var(--tk-cffc46b, #ffc46b); }
    .what .by-tag.by-direct, .what .by-tag.by-tokens, .h-what .by-tag.by-direct, .h-what .by-tag.by-tokens { background: rgba(142,230,168,.12); color: var(--tk-c8ee6a8, #8ee6a8); }
    .what .by-tag.by-claude, .h-what .by-tag.by-claude { background: rgba(103,232,249,.12); color: var(--tk-c67e8f9, #67e8f9); }
    .what .by-tag, .h-what .by-tag { display: inline-block; font: 500 10.5px/18px var(--mono); }
    .change .what span.files.with-tag { display: flex; align-items: center; gap: 6px; margin-top: 4px; }
    .change .what span.files em { font-style: normal; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .change .what span.files { margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .foot button.btn.instant-idle { background: transparent; color: var(--dim); font-size: 12px; font-weight: 500; height: 28px; cursor: default; }
    .foot button.btn.instant-idle:hover { background: transparent; color: var(--dim); }
    .foot button.btn.instant-toggle.on { background: rgba(255,196,107,.14); color: var(--tk-cffc46b, #ffc46b); }
    .spin { width: 11px; height: 11px; margin-right: 8px; border-radius: 50%; border: 1.5px solid rgba(255,196,107,.25); border-top-color: #ffc46b; animation: uit-spin .8s linear infinite; flex: none; }
    @keyframes uit-spin { to { transform: rotate(360deg); } }
    .unheard { margin: 4px 0 8px; padding: 9px 10px; border-radius: var(--radius); background: rgba(255,196,107,.1); color: var(--tk-cffc46b, #ffc46b); font-size: 12px; line-height: 1.45; }
    .unheard b { display: block; font-weight: 600; margin-bottom: 2px; }
    .unheard span { color: rgba(255,196,107,.8); }
    .unheard code { font-family: var(--mono); font-size: 11.5px; }
    .by-tag { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 999px; font: 500 10.5px/16px var(--mono); vertical-align: 1px; background: var(--bg2); color: var(--dim); }
    .by-tag.by-direct, .by-tag.by-tokens { background: rgba(142,230,168,.12); color: var(--tk-c8ee6a8, #8ee6a8); }
    .by-tag.by-haiku { background: rgba(255,196,107,.14); color: var(--tk-cffc46b, #ffc46b); }
    .by-tag.by-claude { background: rgba(103,232,249,.12); color: var(--tk-c67e8f9, #67e8f9); }
    /* Colour picker */
    .scroll { position: relative; }
    .cp { position: absolute; left: 10px; right: 10px; z-index: 30; display: grid; gap: 10px; padding: 12px; background: var(--tk-n2a2a2a, #2a2a2a); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 12px 36px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
    .cp-title { font-size: 12px; font-weight: 600; color: var(--label); }
    .cp-sv { position: relative; height: 150px; border-radius: 8px; cursor: crosshair; background-image: linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent); touch-action: none; }
    .cp-bar { position: relative; height: 12px; border-radius: 6px; cursor: pointer; touch-action: none; }
    .cp-hue { background: linear-gradient(90deg, var(--tk-tff0000, #f00), #ff0, #0f0, #0ff, var(--tk-t0000ff, #00f), #f0f, var(--tk-tff0000, #f00)); }
    .cp-alpha { background: repeating-conic-gradient(#555 0 25%, #888 0 50%) 0 0 / 8px 8px; }
    .cp-alpha span { position: absolute; inset: 0; border-radius: 6px; }
    .cp-knob { position: absolute; top: 50%; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.35), 0 1px 4px rgba(0,0,0,.4); pointer-events: none; }
    .cp-sv .cp-knob { margin: -7px; }
    .cp-row { display: flex; align-items: center; gap: 6px; }
    .cp-chip { width: 26px; height: 26px; flex: none; border-radius: 6px; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.15); }
    .cp-row input { min-width: 0; height: 28px; border: 0; border-radius: 6px; background: var(--bg2); color: var(--text); font: 500 12px var(--mono); padding: 0 8px; outline: none; }
    .cp-row input:focus { background: var(--active); box-shadow: inset 0 0 0 1px var(--line-hover); }
    .cp-hex { flex: 1; text-transform: uppercase; }
    .cp-a { width: 44px; text-align: right; }
    .cp-pct { color: var(--dim); font-size: 12px; margin-left: -2px; }
    .cp-sw, .cp-tokens { display: flex; flex-wrap: wrap; gap: 5px; }
    .cp-label { font-size: 11px; font-weight: 600; color: var(--dim); margin-bottom: -4px; }
    .cp-s, .cp-drop { width: 22px; height: 22px; padding: 0; border: 0; border-radius: 6px; cursor: pointer; background: repeating-conic-gradient(#555 0 25%, #888 0 50%) 0 0 / 8px 8px; overflow: hidden; }
    .cp-s i { display: block; width: 100%; height: 100%; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.12); border-radius: 6px; }
    .cp-s:hover { outline: 2px solid rgba(var(--tk-fg, 255,255,255),.5); }
    .cp-drop { background: var(--bg2); color: var(--label); font-size: 13px; }
    .cp-drop:hover { background: var(--hover); color: var(--tk-hi, #fff); }
    .swatch { cursor: pointer; }
    .swatch:focus-visible { outline: 2px solid #fff; outline-offset: 1px; }
    /* Gradient editor */
    .fill-mode { margin-bottom: var(--gap); }
    .grad { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 10px; border-radius: var(--radius); background: var(--bg2); }
    .grad .seg button { min-width: 0; }
    .cp { grid-template-columns: minmax(0, 1fr); }
    .grad.changed { box-shadow: inset 2px 0 0 var(--accent2); }
    .grad-top { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 6px; }
    .grad-top .seg { flex: 1 1 100%; }
    .grad-angle-label { font-size: 12px; color: var(--dim); margin-right: 2px; }
    .grad-top .seg button { height: 28px; font-size: 12px; }
    .grad-dial { position: relative; width: 26px; height: 26px; flex: none; border-radius: 50%; background: rgba(255,255,255,.08); box-shadow: inset 0 0 0 1px rgba(255,255,255,.12); cursor: grab; touch-action: none; }
    .grad-dial i { position: absolute; left: 50%; top: 3px; width: 2px; height: 10px; margin-left: -1px; border-radius: 1px; background: #fff; transform-origin: 1px 10px; transform: rotate(var(--a)); }
    .grad-deg, .grad-pos { width: 40px; height: 28px; border: 0; border-radius: 6px; background: rgba(255,255,255,.06); color: var(--text); font: 500 12px var(--mono); text-align: right; padding: 0 6px; outline: none; }
    .grad-hex { flex: 1; min-width: 0; height: 28px; border: 0; border-radius: 6px; background: rgba(255,255,255,.06); color: var(--text); font: 500 12px var(--mono); padding: 0 8px; outline: none; }
    .grad-deg:focus, .grad-pos:focus, .grad-hex:focus { background: var(--active); box-shadow: inset 0 0 0 1px var(--line-hover); }
    .grad-unit { color: var(--dim); font-size: 12px; margin-left: -3px; }
    .grad-bar { position: relative; height: 26px; margin: 4px 7px 8px; border-radius: 6px; background: repeating-conic-gradient(#555 0 25%, #888 0 50%) 0 0 / 8px 8px; cursor: copy; touch-action: none; }
    .grad-bar > span { position: absolute; inset: 0; border-radius: 6px; box-shadow: inset 0 0 0 1px rgba(255,255,255,.12); }
    .grad-stop { position: absolute; top: -3px; width: 16px; height: 32px; margin-left: -8px; padding: 2px; border: 0; border-radius: 6px; background: #fff; cursor: grab; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
    .grad-stop i { display: block; width: 100%; height: 100%; border-radius: 4px; box-shadow: inset 0 0 0 1px rgba(0,0,0,.15); }
    .grad-stop.on { outline: 2px solid var(--accent, #0d99ff); outline-offset: 1px; z-index: 1; }
    .grad-stop.leaving { opacity: .35; }
    .grad-row { display: flex; align-items: center; gap: 6px; }
    .grad-row .swatch { margin: 0; width: 26px; height: 26px; }
    .grad-row button.icon:disabled { opacity: .3; }
    .grad-css summary { cursor: pointer; color: var(--dim); font-size: 12px; margin-top: 4px; }
    /* Reference images in Ask Claude */
    .ask-refs { display: flex; flex-wrap: wrap; gap: 6px; margin-top: var(--gap); align-items: center; }
    .ref-chip { position: relative; width: 44px; height: 44px; border-radius: 8px; overflow: hidden; background: var(--bg2); box-shadow: inset 0 0 0 1px var(--line); }
    .ref-chip img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .ref-chip button { position: absolute; top: 2px; right: 2px; width: 16px; height: 16px; padding: 0; border: 0; border-radius: 50%; background: rgba(0,0,0,.65); color: #fff; font-size: 9px; line-height: 16px; cursor: pointer; opacity: 0; transition: opacity .15s; }
    .ref-chip:hover button, .ref-chip button:focus-visible { opacity: 1; }
    .ref-add { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--bg2); color: var(--label); font-size: 12px; font-weight: 500; cursor: pointer; }
    .ref-add:hover { background: var(--hover); color: var(--text); }
    /* Clean panel: properties first, in a fixed order; the rest under "All tools". */
    .bar .tools-toggle { margin-left: auto; height: 24px; padding: 0 9px; border: 0; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.07); color: var(--dim); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; white-space: nowrap; }
    .bar .tools-toggle:hover { color: var(--text); background: rgba(var(--tk-fg, 255,255,255),.11); }
    .bar .tools-toggle.on { color: var(--text); }
    .panel.clean .scroll { display: flex; flex-direction: column; }
    .panel.clean .scroll > * { flex: none; }
    .panel.clean .el-head > :not(.el-name, .linked) { display: none; }
    .panel.clean .el-head { padding-bottom: 4px; border-bottom: 0; }
    .panel.clean .el-name { font-size: 13px; font-weight: 600; text-transform: capitalize; }
    .panel.clean .adv { display: none; }
    .panel.clean .el-name .el-comp { margin-left: 8px; font-size: 11.5px; font-weight: 500; color: var(--dim); text-transform: none; }
    /* Ask Claude: a prompt bar pinned to the bottom of the panel, like a design tool's AI box. */
    .panel.clean .scroll > [data-sec="ask"] { order: 50; margin-top: auto; position: sticky; bottom: 0; z-index: 2; background: var(--bg); padding-top: 10px; padding-bottom: 10px; border-top: 1px solid var(--subtle, rgba(var(--tk-fg, 255,255,255),.08)); box-shadow: 0 -12px 16px -12px rgba(0,0,0,calc(.6 * var(--tk-sh, 1))); }
    .panel.clean [data-sec="ask"] > h4 { display: none; }
    .panel.clean .ask-box { position: relative; }
    .panel.clean .ask-box textarea { padding-right: 64px; }
    .panel.clean .ask-box .ask-actions { position: absolute; right: 5px; top: 5px; margin: 0; }
    .panel.clean .ask-box .ask-actions .go { height: 24px; min-height: 0; padding: 0 10px; font-size: 12px; width: auto; }
    .panel.clean .ask-box .ask-refs, .panel.clean .ask-box .ask-skills, .panel.clean .ask-box .ask-actions .vary { display: none; }
    .panel.clean .ask-box textarea { min-height: 34px; height: 34px; resize: none; }
    .panel.clean .ask-box textarea:focus { height: 64px; }
    .panel.clean [data-sec="size"] { order: 1; }
    .panel.clean [data-sec="layout"] { order: 3; }
    .panel.clean [data-sec="padding"] { order: 5; }
    .panel.clean [data-sec="typography"] { order: 6; }
    .panel.clean [data-sec="border"] { order: 8; }
    .panel.clean [data-sec="appearance"] { order: 10; }
    /* One line per colour: the swatch, the value, the token picker; no palette grid, no Solid/Gradient unless it is one. */
    .panel.clean .swatch-row { display: none; }
    .panel.clean .sec.addable h4 { color: var(--dim); }
    .panel.clean .linked { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; padding: 6px 6px 6px 10px; border-radius: 8px; background: var(--bg2); font-size: 12px; color: var(--label); }
    .panel.clean .linked.on { background: rgba(167,139,250,.14); color: var(--tk-cc4b5fd, #c4b5fd); }
    .panel.clean .linked button { height: 24px; padding: 0 8px; border: 0; border-radius: 6px; background: var(--hover); color: var(--text); font: 500 11.5px system-ui, -apple-system, sans-serif; cursor: pointer; }
    .panel.clean .sec.addable .caret { visibility: hidden; }
    .panel.clean .sec.addable { padding-bottom: 0; }
    .panel.clean [data-sec="position"] { order: 2; }
    .panel.clean [data-sec="auto"], .panel.clean [data-sec="grid"] { order: 3; }
    .panel.clean [data-sec="in"] { order: 4; }
    .panel.clean [data-sec="spacing"] { order: 5; }
    .panel.clean [data-sec="text"] { order: 6; }
    .panel.clean [data-sec="image"] { order: 7; }
    .panel.clean [data-sec="fill"] { order: 8; }
    .panel.clean [data-sec="shadow"] { order: 9; }
    .panel.clean [data-sec="component"] { order: 11; }
    .panel.clean .el-head { order: 0; }
    .panel.clean .clean-empty .hints { display: none; }
    .panel.clean .changes > :not(.unheard) { display: none; }
    .panel.clean .changes:not(:has(.unheard)) { display: none; }
    .panel.clean .foot { flex-wrap: nowrap; align-items: center; }
    .panel.clean .foot .edit-count { flex: none; min-width: 40px; color: var(--dim); font-size: 12px; font-variant-numeric: tabular-nums; }
    .panel.clean .foot button.btn { flex: 0 0 auto; order: 0; }
    .panel.clean .foot button.btn.primary { flex: 1 1 auto; height: 32px; font-size: 13px; }
    .ask-box.dropping { outline: 2px dashed rgba(var(--tk-fg, 255,255,255),.35); outline-offset: 4px; border-radius: var(--radius); }
    /* ---------- layout audit ----------
       One scale: 36px rows (fields), 32px buttons, 28px icon and compact buttons, 24px chips; 8px corners on
       controls, 6px inside them, 4px on the smallest; 13px titles and body, 12px labels and chips, 11px
       meta. Blocks in a section are 8px apart; related lines 4px. */
    .el-meta { margin-top: 4px; }
    .crumbs, .arrange, .layers, .seg.states { margin-top: 8px; }
    .crumbs button { font-size: 12px; }
    /* The path to the element reads as a path (text, › between), not as buttons like the actions under it. */
    .crumbs.path { gap: 0; row-gap: 2px; align-items: center; }
    .crumbs.path button { height: 22px; padding: 0 5px; background: transparent; color: var(--dim); font-family: var(--mono); font-size: 11.5px; }
    .crumbs.path button:hover { background: var(--hover); color: var(--text); }
    .crumbs.path button.here { color: var(--text); }
    .crumbs.path button + button::before { content: "›"; margin: 0 6px 0 -1px; color: rgba(var(--tk-fg, 255,255,255),.25); font-family: system-ui, sans-serif; }
    /* Arrange: fixed icon buttons, then Copy as and Paper at the end, on one line. */
    .arrange { flex-wrap: nowrap; align-items: center; gap: 2px; }
    .arrange > button.icon { flex: none; width: 32px; height: 32px; padding: 0; }
    .copy-as { position: relative; margin-left: auto; padding: 0; background: transparent; }
    .copy-as .copy-btn { display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 8px 0 10px; border: 0; border-radius: var(--radius); background: transparent; color: var(--label); font-size: 12px; font-weight: 500; cursor: pointer; transition: background .15s, color .15s; }
    .copy-as .copy-btn:hover, .copy-as .copy-btn[aria-expanded="true"] { background: var(--hover); color: var(--text); }
    .copy-as .copy-btn .ic { width: 14px; height: 14px; opacity: .6; }
    .copy-pop { position: absolute; z-index: 5; right: 0; top: calc(100% + 4px); width: max-content; padding: 4px; display: grid; gap: 1px; border-radius: 10px; background: var(--tk-n2a2a2a, #2a2a2a); box-shadow: 0 0 0 1px var(--line), 0 12px 32px rgba(0,0,0,calc(.45 * var(--tk-sh, 1))); }
    .copy-pop[hidden] { display: none; }
    .copy-pop button { display: flex; align-items: baseline; gap: 8px; height: 30px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--text); font-size: 12.5px; text-align: left; cursor: pointer; }
    .copy-pop button:hover { background: var(--hover); }
    .copy-pop button b { font-weight: 600; min-width: 64px; }
    .copy-pop button span { color: var(--dim); font-size: 12px; white-space: nowrap; }
    /* Section header actions ("Remove", "Reset"): a small button, not a 17px sliver. */
    .h-btn { height: 22px; padding: 0 8px; border-radius: 6px; font-size: 12px; }
    .h-btn:hover { background: var(--hover); color: var(--text); }
    /* The Ask row: Skills and + Reference the same height and corner. */
    .skill-btn { height: 28px; padding: 0 8px 0 10px; border-radius: var(--radius); font-size: 12px; }
    .changes > h4 { font-size: 13px; min-height: 22px; display: flex; align-items: center; margin: 0 0 4px; }
    .hidden { display: none !important; }
  
  @media (prefers-color-scheme: light) { :host { --tk-fg: 0,0,0; --tk-sh: .35; --tk-float: 255,255,255; --tk-c1abcfe: #017bad; --tk-c67e8f9: #0794a7; --tk-c6cb8ff: #005aad; --tk-c7ee2a8: #208e4e; --tk-c8ee6a8: #1f8e40; --tk-c8fb4ff: #0039ad; --tk-ca6f24a: #5ea20c; --tk-cc7a4ff: #4300ad; --tk-cc7b8ff: #2500ad; --tk-cef7777: #9b1212; --tk-cff8a8d: #ad0004; --tk-cff9b8f: #ad1300; --tk-cffc46b: #ad6800; --tk-hi: #171717; --tk-lo: #ffffff; --tk-n111111: #f2f2f2; --tk-n141414: #f2f2f2; --tk-n1a1a1a: #f2f2f2; --tk-n1e1e1e: #ffffff; --tk-n212121: #ffffff; --tk-n222222: #ffffff; --tk-n262626: #f0f0f0; --tk-n2a2a2a: #f0f0f0; --tk-n333333: #e6e6e6; --tk-n3a3a3a: #e6e6e6; --tk-n444444: #d9d9d9; --tk-t0000ff: #dbdbff; --tk-t163d2a: #e5f6ed; --tk-t3a2a10: #f7f0e3; --tk-t3d2f66: #eae7f4; --tk-t4a2a12: #f8ece2; --tk-t5a1f1f: #f6e4e4; --tk-t5a3a12: #f9eee1; --tk-tff0000: #ffdbdb; } }
</style>
  <div class="hover-box hidden"></div>
  <div class="mar m-t hidden"></div><div class="mar m-r hidden"></div><div class="mar m-b hidden"></div><div class="mar m-l hidden"></div>
  <div class="pad p-t hidden"></div><div class="pad p-r hidden"></div><div class="pad p-b hidden"></div><div class="pad p-l hidden"></div>
  <div class="sel-box hidden"></div>
  <div class="tag hidden"></div>
  <div class="multi-layer"></div><div class="sp-layer"></div><div class="ck-layer"></div><div class="kb-layer"></div>
  <div class="drag-ghost hidden"></div><div class="drop-line hidden"></div><div class="guide gv hidden"></div><div class="guide gh hidden"></div><div class="drag-tip hidden"></div>
  ${["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((d) => `<div class="handle hidden" data-dir="${d}"></div>`).join("")}
  <div class="measure hidden"></div><div class="measure hidden"></div><div class="measure hidden"></div><div class="measure hidden"></div>
  <div class="measure-label hidden"></div><div class="measure-label hidden"></div><div class="measure-label hidden"></div><div class="measure-label hidden"></div>
  <button class="launch" title="UI Tweaks (Alt+T)"><span class="dot"></span><span class="label">Tweak</span><span class="count hidden"></span></button>
  <div class="panel hidden"></div>
  <div class="toast hidden"></div>`;

  // The overlay's own elements never change: look each one up once.
  const found$ = new Map();
  const $ = (sel) => {
    let n = found$.get(sel);
    if (!n || !n.isConnected) found$.set(sel, (n = shadow.querySelector(sel)));
    return n;
  };
  const panel = $(".panel");
  const launch = $(".launch");
  // Shown live on another page (a copy on the studio's canvas, another origin): no launcher over the app;
  // it's edited from its own studio. Alt+T still opens the panel.
  if (window.parent !== window && !STUDIO) launch.style.display = "none";

  function toast(text) {
    const t = $(".toast");
    t.textContent = text;
    t.classList.remove("hidden");
    t.style.opacity = "1";
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
      t.style.opacity = "0";
      setTimeout(() => t.classList.add("hidden"), 200);
    }, 2600);
  }

  function place(node, rect) {
    if (!rect || rect.width <= 0 || rect.height <= 0) return node.classList.add("hidden");
    node.classList.remove("hidden");
    Object.assign(node.style, { left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px" });
  }

  // Figma-style measurements: with Alt held, red lines and distances from the selection to the hovered element.
  function drawMeasures() {
    const lines = [...shadow.querySelectorAll(".measure")];
    const labels = [...shadow.querySelectorAll(".measure-label")];
    lines.concat(labels).forEach((n) => n.classList.add("hidden"));
    const a = state.selected, b = state.hovered;
    if (!state.measuring || !a || !b || a === b || !a.isConnected || !b.isConnected || !ownsPanel()) return false;
    const r = a.getBoundingClientRect(), o = b.getBoundingClientRect();
    const segments = []; // { x1, y1, x2, y2, value }
    const inside = (p, q) => p.left >= q.left && p.right <= q.right && p.top >= q.top && p.bottom <= q.bottom;
    if (inside(r, o) || inside(o, r)) {
      // One holds the other: the four distances between their edges.
      const [inner, outer] = inside(r, o) ? [r, o] : [o, r];
      const cx = inner.left + inner.width / 2, cy = inner.top + inner.height / 2;
      segments.push({ x1: cx, y1: outer.top, x2: cx, y2: inner.top }, { x1: cx, y1: inner.bottom, x2: cx, y2: outer.bottom });
      segments.push({ x1: outer.left, y1: cy, x2: inner.left, y2: cy }, { x1: inner.right, y1: cy, x2: outer.right, y2: cy });
    } else {
      // Side by side: the gaps between them, drawn where they overlap (or from the selection's middle).
      const midY = Math.max(r.top, o.top) < Math.min(r.bottom, o.bottom) ? (Math.max(r.top, o.top) + Math.min(r.bottom, o.bottom)) / 2 : r.top + r.height / 2;
      const midX = Math.max(r.left, o.left) < Math.min(r.right, o.right) ? (Math.max(r.left, o.left) + Math.min(r.right, o.right)) / 2 : r.left + r.width / 2;
      if (o.left >= r.right) segments.push({ x1: r.right, y1: midY, x2: o.left, y2: midY });
      if (o.right <= r.left) segments.push({ x1: o.right, y1: midY, x2: r.left, y2: midY });
      if (o.top >= r.bottom) segments.push({ x1: midX, y1: r.bottom, x2: midX, y2: o.top });
      if (o.bottom <= r.top) segments.push({ x1: midX, y1: o.bottom, x2: midX, y2: r.top });
    }
    segments.slice(0, 4).forEach((g, i) => {
      const length = Math.abs(g.x2 - g.x1) + Math.abs(g.y2 - g.y1);
      if (length < 0.5) return;
      const isVertical = g.x1 === g.x2;
      place(lines[i], isVertical
        ? { left: g.x1, top: Math.min(g.y1, g.y2), width: 1, height: Math.abs(g.y2 - g.y1) }
        : { left: Math.min(g.x1, g.x2), top: g.y1, width: Math.abs(g.x2 - g.x1), height: 1 });
      labels[i].classList.remove("hidden");
      labels[i].textContent = shortNumber(length);
      Object.assign(labels[i].style, {
        left: (isVertical ? g.x1 + 4 : (g.x1 + g.x2) / 2 - 12) + "px",
        top: (isVertical ? (g.y1 + g.y2) / 2 - 8 : g.y1 + 4) + "px",
      });
    });
    return true;
  }

  function drawBoxes() {
    const isMeasuring = drawMeasures();
    const hoverBox = $(".hover-box");
    hoverBox.classList.toggle("measuring", isMeasuring);
    if (state.isOpen && (state.isPicking || state.peek || isMeasuring) && state.hovered && state.hovered !== state.selected) place(hoverBox, state.hovered.getBoundingClientRect());
    else hoverBox.classList.add("hidden");

    const el = state.isOpen && ownsPanel() ? state.selected : null;
    const sel = $(".sel-box");
    const tag = $(".tag");
    const sides = ["t", "r", "b", "l"];
    drawMulti(el);
    if (!el || !el.isConnected) {
      sel.classList.add("hidden");
      tag.classList.add("hidden");
      sides.forEach((s) => { $(".p-" + s).classList.add("hidden"); $(".m-" + s).classList.add("hidden"); });
      drawHandles(null);
      drawSpacing(null);
      return;
    }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const n = (p) => parseFloat(cs.getPropertyValue(p)) || 0;
    place(sel, r);
    drawHandles(state.isPicking && !state.comparing && !(drag && drag.kind === "reorder") && r.width + r.height > 0 ? r : null);
    const [pt, pr, pb, pl] = ["padding-top", "padding-right", "padding-bottom", "padding-left"].map(n);
    const [mt, mr, mb, ml] = ["margin-top", "margin-right", "margin-bottom", "margin-left"].map(n);
    place($(".p-t"), { left: r.left, top: r.top, width: r.width, height: pt });
    place($(".p-b"), { left: r.left, top: r.bottom - pb, width: r.width, height: pb });
    place($(".p-l"), { left: r.left, top: r.top + pt, width: pl, height: r.height - pt - pb });
    place($(".p-r"), { left: r.right - pr, top: r.top + pt, width: pr, height: r.height - pt - pb });
    place($(".m-t"), { left: r.left, top: r.top - mt, width: r.width, height: mt });
    place($(".m-b"), { left: r.left, top: r.bottom, width: r.width, height: mb });
    place($(".m-l"), { left: r.left - ml, top: r.top, width: ml, height: r.height });
    place($(".m-r"), { left: r.right, top: r.top, width: mr, height: r.height });
    drawSpacing(state.isPicking && !state.comparing && !drag && !(state.also && state.also.length) && r.width >= 48 && r.height >= 32 ? { el, r, cs, pad: [pt, pr, pb, pl] } : null);
    tag.classList.remove("hidden");
    tag.textContent = `${shortNumber(r.width)} × ${shortNumber(r.height)}`;
    const tagTop = r.bottom + 6 + 18 < innerHeight ? r.bottom + 6 : r.top - 24;
    Object.assign(tag.style, { left: Math.max(4, r.left + r.width / 2 - 30) + "px", top: tagTop + "px" });

    // Keep the panel off the selected element when possible.
    if (state.popup) return;
    const panelOnRight = !panel.classList.contains("left");
    if (panelOnRight && r.right > innerWidth - 290 && r.left > 300) panel.classList.add("left");
    else if (!panelOnRight && r.left < 290 && r.right < innerWidth - 300) panel.classList.remove("left");
  }

  // Timings for __uiTweaks.stats(): the per-frame drawing and the 600 ms re-check.
  const stats = { draw: { n: 0, total: 0, max: 0 }, tick: { n: 0, total: 0, max: 0 } };
  const time = (bucket, fn) => {
    const t0 = performance.now();
    fn();
    const ms = performance.now() - t0;
    bucket.n++;
    bucket.total += ms;
    if (ms > bucket.max) bucket.max = ms;
  };
  // Draws while the panel is open (or measuring); closed, it clears once and then does nothing.
  let drawnIdle = false;
  requestAnimationFrame(function loop() {
    // In the studio only the screen holding the panel, or under the pointer, has anything to draw.
    const active = (state.isOpen || state.measuring) && !document.hidden && (!STUDIO || ownsPanel() || !!state.hovered);
    if (active || !drawnIdle) time(stats.draw, drawBoxes);
    drawnIdle = !active;
    if (state.showCheck || checkPinsDrawn) { drawCheckPins(); checkPinsDrawn = !!state.showCheck; }
    if (state.showTabOrder || tabPinsDrawn) { drawTabOrder(); tabPinsDrawn = !!state.showTabOrder; }
    requestAnimationFrame(loop);
  });

  // ---------- controls ----------
  // Every value box: clicking selects the value, Enter commits, Esc puts back what was there.
  function wireText(input, shown, commit) {
    input.addEventListener("focus", () => setTimeout(() => input.select(), 0));
    input.addEventListener("change", () => commit(input.value));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") { input.value = shown(); input.blur(); }
    });
  }

  function numberField(el, prop, label, opts = {}) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const tweak = state.tweaks.get(keyOf(el));
    if (tweak && tweak.changes[changeKey(prop)]) wrap.classList.add("changed");
    const lab = document.createElement("label");
    lab.textContent = label;
    lab.title = prop;
    const input = document.createElement("input");
    const raw = computed(el, prop);
    const display = () => {
      const v = computed(el, prop);
      if (prop === "line-height" && v !== "normal") {
        const fs = parseFloat(computed(el, "font-size"));
        return shortNumber(parseFloat(v) / fs);
      }
      const p = parseNumber(v);
      return p && p.unit === "px" ? shortNumber(p.n) : v;
    };
    input.value = display();
    input.spellcheck = false;
    const commit = (val) => {
      setStyle(el, prop, normalizeLength(val, prop));
      input.value = display();
    };
    wireText(input, display, commit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const p = parseNumber(input.value) || { n: 0, unit: "" };
        const step = (opts.step || 1) * (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
        commit(shortNumber(p.n + step) + (p.unit && p.unit !== "px" ? p.unit : ""));
      }
      e.stopPropagation();
    });
    // Figma-style scrubbing: drag the label left/right.
    lab.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const start = parseNumber(input.value) || { n: 0, unit: "" };
      const x0 = e.clientX;
      lab.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const step = (opts.step || 1) * (ev.shiftKey ? 10 : 1);
        let next = start.n + Math.round((ev.clientX - x0) / 2) * step;
        if (opts.min !== undefined) next = Math.max(opts.min, next);
        const val = shortNumber(next) + (start.unit && start.unit !== "px" ? start.unit : "");
        input.value = val;
        setStyle(el, prop, normalizeLength(val, prop), true);
      };
      const up = () => {
        lab.removeEventListener("pointermove", move);
        lab.removeEventListener("pointerup", up);
        renderPanel();
      };
      lab.addEventListener("pointermove", move);
      lab.addEventListener("pointerup", up);
    });
    input.title = `${prop}: ${raw}`;
    wrap.append(lab, input);
    const lengths = designTokens().lengths;
    if (lengths.length && PX_PROPS.has(prop)) {
      // Design tokens as suggestions: pick one to use the variable instead of a raw number.
      const list = document.createElement("datalist");
      list.id = `uit-len-${prop}`;
      for (const t of lengths) {
        const o = document.createElement("option");
        o.value = `var(${t.name})`;
        o.label = t.value;
        list.append(o);
      }
      input.setAttribute("list", list.id);
      input.addEventListener("input", (e) => {
        if (!e.inputType || e.inputType === "insertReplacementText") commit(input.value);
      });
      wrap.append(list);
    }
    return wrap;
  }

  // CSS variables declared on :root / html, split into colors and lengths.
  let tokenCache = null, tokenCacheKey = "";
  // Tokens declared anywhere (:root, a theme class, a component), with the values they have at `el`:
  // themes often set them on an app wrapper rather than :root.
  let tokenNames = null, tokenNamesKey = "";
  function designTokens(el = state.selected && state.selected.isConnected ? state.selected : document.documentElement) {
    const cacheKey = [...document.styleSheets].map((s) => (s.ownerNode && s.ownerNode.dataset && s.ownerNode.dataset.viteDevId) || s.href || "").join("|") + document.styleSheets.length;
    if (tokenCache && cacheKey === tokenCacheKey && tokenCache.el === el) return tokenCache;
    if (tokenNames && tokenNamesKey === cacheKey) return resolveTokens(el, cacheKey);
    const names = new Set();
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && sheet.ownerNode.id === STATE_SHEET_ID) continue;
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      const all = [];
      collectRules(rules, sheet, [], all);
      for (const { rule } of all) for (let i = 0; i < rule.style.length; i++) if (rule.style[i].startsWith("--")) names.add(rule.style[i]);
    }
    tokenNames = names;
    tokenNamesKey = cacheKey;
    return resolveTokens(el, cacheKey);
  }
  function resolveTokens(el, cacheKey) {
    const names = tokenNames;
    const root = getComputedStyle(el);
    const colors = [], lengths = [];
    for (const name of names) {
      const value = root.getPropertyValue(name).trim();
      if (!value) continue;
      if (/^-?[\d.]+(px|rem|em)$/.test(value)) lengths.push({ name, value });
      else if (!/^(inherit|initial|unset|currentcolor|none)$/i.test(value) && CSS.supports("color", value)) colors.push({ name, value });
    }
    tokenCache = { el, colors: colors.slice(0, 80), lengths: lengths.slice(0, 80) };
    tokenCacheKey = cacheKey;
    return tokenCache;
  }

  // ---------- contrast ----------
  function luminance({ r, g, b }) {
    const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }
  const over = (top, under) => ({
    r: top.r * top.a + under.r * (1 - top.a),
    g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a),
    a: 1,
  });
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  /** The colors behind an element's text: one solid color, or a gradient's stops (worst case wins). */
  function backdrops(el) {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (/gradient\(/.test(cs.backgroundImage)) {
        const gradients = splitTopLevel(cs.backgroundImage).filter((l) => /gradient\(/.test(l));
        const stops = (gradients[gradients.length - 1].match(COLOR_TOKEN) || []).map(rgbaOf).filter((c) => c.a > 0.5);
        if (stops.length) return { colors: stops.map((c) => layers.reduceRight((acc, l) => over(l, acc), { ...c, a: 1 })), isGradient: true };
      } else if (cs.backgroundImage !== "none") {
        return { colors: [], isImage: true };
      }
      const c = rgbaOf(cs.backgroundColor);
      if (c.a > 0) layers.push(c);
      if (c.a >= 1) break;
    }
    const base = layers.length && layers[layers.length - 1].a >= 1 ? layers.pop() : { r: 255, g: 255, b: 255, a: 1 };
    return { colors: [layers.reduceRight((acc, l) => over(l, acc), base)] };
  }

  // The text's contrast with what's behind it: null over an image or video.
  function contrastOf(el) {
    const { colors, isImage, isGradient } = backdrops(el);
    if (isImage || !colors.length) return null;
    const fg = rgbaOf(computed(el, "color"));
    const value = Math.min(...colors.map((bg) => ratio(fg.a < 1 ? over(fg, bg) : { ...fg, a: 1 }, bg)));
    const size = parseFloat(computed(el, "font-size"));
    const isLarge = size >= 24 || (size >= 18.66 && parseInt(computed(el, "font-weight"), 10) >= 700);
    return { value, isLarge, isGradient, aa: value >= (isLarge ? 3 : 4.5), aaa: value >= (isLarge ? 4.5 : 7) };
  }
  function contrastRow(el) {
    const row = document.createElement("div");
    row.className = "contrast";
    const c = contrastOf(el);
    if (!c) {
      row.textContent = "Contrast: can't measure over an image";
      return row;
    }
    const { value, isLarge, isGradient, aa, aaa } = c;
    row.innerHTML = `Contrast <b>${value.toFixed(2)}:1</b>${isGradient ? " (lowest over the gradient)" : ""}
      <span class="${aa ? "ok" : "no"}">AA ${aa ? "✓" : "✗"}</span><span class="${aaa ? "ok" : "no"}">AAA ${aaa ? "✓" : "✗"}</span>`;
    row.title = isLarge ? "Large text: AA needs 3:1, AAA 4.5:1" : "Body text: AA needs 4.5:1, AAA 7:1";
    return row;
  }

  // Touch targets: controls smaller than 44x44 CSS px are hard to hit on a phone (Apple's guideline; WCAG 2.2 asks for 24 at least).
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"], [role="menuitem"], [onclick]';
  function tapTargetRow(el) {
    if (!el.matches(INTERACTIVE)) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const w = Math.round(r.width), h = Math.round(r.height);
    const ok = w >= 44 && h >= 44;
    const row = document.createElement("div");
    row.className = "contrast";
    row.innerHTML = `Tap target <b>${w}×${h}</b> <span class="${ok ? "ok" : "no"}">44×44 ${ok ? "✓" : "✗"}</span>`;
    row.title = ok ? "Big enough to hit comfortably on a phone" : "Under 44×44 CSS px: hard to hit on a phone. Grow it, or pad it (padding counts, the visible shape needn't change)";
    return row;
  }

  // ---------- check this screen ----------
  // One pass over what's on screen: text contrast, tap targets, missing labels and hand-written values a
  // token could hold. Each finding is pinned on the page and listed in the panel; a click selects it.
  const CHECK_KINDS = { layout: "Layout", contrast: "Contrast", tap: "Tap targets", label: "Labels", keyboard: "Keyboard", structure: "Structure", motion: "Motion", rtl: "Right-to-left", token: "Off-token values" };
  const shownEl = (el) => {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < Math.max(innerHeight, document.documentElement.scrollHeight) && r.left < innerWidth;
  };
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const accessibleName = (el) => {
    if ((el.getAttribute("aria-label") || "").trim() || el.getAttribute("aria-labelledby") || (el.getAttribute("title") || "").trim()) return true;
    if ((el.innerText || el.textContent || "").trim()) return true;
    return [...el.querySelectorAll("img[alt], svg[aria-label], [aria-label]")].some((n) => (n.getAttribute("alt") || n.getAttribute("aria-label") || "").trim());
  };
  const labelled = (el) => {
    if ((el.getAttribute("aria-label") || "").trim() || el.getAttribute("aria-labelledby") || el.closest("label")) return true;
    try { return !!(el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)); } catch { return false; }
  };
  const nameOf = (el) => {
    const d = describe(el);
    const cls = d.classes.find((c) => !/--t[0-9a-z]{4}$/.test(c));
    return (cls ? `${d.tag}.${cls}` : d.tag) + (d.text ? ` “${d.text.slice(0, 24)}${d.text.length > 24 ? "…" : ""}”` : "");
  };
  // Layout problems: content past the screen's edges (it scrolls sideways or is cut off), text cut off
  // without an ellipsis, and text running over other text.
  function layoutIssues(shown) {
    const issues = [];
    const W = document.documentElement.clientWidth;
    const insideScroller = (el) => {
      for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        if (/hidden|clip|auto|scroll/.test(getComputedStyle(p).overflowX)) return true;
      }
      return false;
    };
    const wide = [];
    for (const el of shown) {
      const r = el.getBoundingClientRect();
      if ((r.right <= W + 1 && r.left >= -1) || getComputedStyle(el).position === "fixed") continue;
      if (wide.some((w) => w.contains(el)) || insideScroller(el)) continue;
      wide.push(el);
      issues.push({ kind: "layout", severe: true, el, what: `${Math.round(r.right > W ? r.right - W : -r.left)}px past the ${r.right > W ? "right" : "left"} edge`, detail: document.documentElement.scrollWidth > W + 1 ? "the screen scrolls sideways" : "cut off at the screen's edge" });
      if (wide.length >= 8) break;
    }
    const texts = [];
    for (const el of shown) {
      if (!ownText(el) || el.closest("svg")) continue;
      const cs = getComputedStyle(el);
      const cutX = /hidden|clip/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1 && cs.textOverflow !== "ellipsis";
      const cutY = /hidden|clip/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1 && !(cs.webkitLineClamp && cs.webkitLineClamp !== "none");
      if (cutX || cutY) issues.push({ kind: "layout", severe: true, el, what: "text cut off", detail: cutX ? "too wide for its box, with no ellipsis" : "too tall for its box" });
      for (const n of el.childNodes) {
        if (n.nodeType !== 3 || !n.textContent.trim() || texts.length >= 250) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        if (r.width && r.height) texts.push({ el, r });
      }
    }
    // Text past the edge of the box it sits in (a card, a pill, a tab): shown outside it, or cut off by it.
    const boxOf = (el) => {
      for (let p = el, d = 0; p && p !== document.body && d < 6; p = p.parentElement, d++) {
        const cs = getComputedStyle(p);
        if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" || cs.backgroundImage !== "none" || parseFloat(cs.borderLeftWidth) > 0 || cs.boxShadow !== "none" || /hidden|clip/.test(cs.overflowX)) return { p, clips: /hidden|clip/.test(cs.overflowX) };
      }
      return null;
    };
    const spilled = new Set();
    for (const t of texts) {
      if (spilled.has(t.el)) continue;
      const b = boxOf(t.el);
      if (!b || b.p === document.documentElement) continue;
      const br = b.p.getBoundingClientRect();
      // The box itself (a pill, a badge) past the box it sits in.
      const outer = b.p !== t.el || b.p.parentElement ? boxOf(b.p.parentElement) : null;
      if (outer && outer.p !== document.documentElement && !spilled.has(b.p)) {
        const or = outer.p.getBoundingClientRect();
        const past = Math.max(br.right - or.right, or.left - br.left);
        if (past > 2 && or.width >= 8) {
          spilled.add(b.p);
          issues.push({ kind: "layout", severe: true, el: b.p, what: outer.clips ? "cut off by its box" : "spills out of its box", detail: `${Math.round(past)}px past ${nameOf(outer.p)}` });
        }
      }
      const out = Math.max(t.r.right - br.right, br.left - t.r.left);
      if (out <= 2 || br.width < 8) continue;
      const cs = getComputedStyle(t.el);
      if (cs.textOverflow === "ellipsis") continue;
      spilled.add(t.el);
      issues.push({ kind: "layout", severe: true, el: t.el, what: b.clips ? "text cut off by its box" : "text spills out of its box", detail: `${Math.round(out)}px past ${nameOf(b.p)}` });
    }
    // Text over text: two runs of text whose boxes cover a fair part of each other.
    const overlapped = new Set();
    for (let i = 0; i < texts.length; i++) {
      for (let j = i + 1; j < texts.length; j++) {
        const a = texts[i], b = texts[j];
        if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el) || overlapped.has(a.el) || overlapped.has(b.el)) continue;
        const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (w <= 2 || h <= 2) continue;
        if (w * h < 0.25 * Math.min(a.r.width * a.r.height, b.r.width * b.r.height)) continue;
        overlapped.add(a.el);
        issues.push({ kind: "layout", severe: true, el: a.el, what: "text overlaps text", detail: `runs into ${nameOf(b.el)}` });
      }
    }
    return issues;
  }
  async function checkScreen({ layoutOnly = false } = {}) {
    const issues = [];
    const all = [...document.body.querySelectorAll("*")].filter((n) => !isOwn(n) && !/^(script|style|template|noscript|link|meta|br|head|title)$/i.test(n.tagName)).slice(0, 2500);
    const shown = all.filter(shownEl);
    issues.push(...layoutIssues(shown));
    if (layoutOnly) return issues;
    const phone = innerWidth < 768;
    for (const el of shown) {
      if (ownText(el) && !el.closest("svg")) {
        const c = contrastOf(el);
        if (c && !c.aa) issues.push({ kind: "contrast", severe: c.value < (c.isLarge ? 2 : 3), el, what: `${c.value.toFixed(2)}:1`, detail: `needs ${c.isLarge ? 3 : 4.5}:1 (AA${c.isLarge ? ", large text" : ""})` });
      }
      if (el.matches(INTERACTIVE) && !el.matches('input[type="hidden"]')) {
        const r = el.getBoundingClientRect();
        const w = Math.round(r.width), h = Math.round(r.height);
        if (w < 24 || h < 24) issues.push({ kind: "tap", severe: true, el, what: `${w}×${h}`, detail: "under 24×24, the WCAG minimum" });
        else if (phone && (w < 44 || h < 44)) issues.push({ kind: "tap", severe: false, el, what: `${w}×${h}`, detail: "under 44×44, hard to hit on a phone" });
      }
      if (el.tagName === "IMG" && !el.hasAttribute("alt")) issues.push({ kind: "label", severe: true, el, what: "image without alt", detail: 'add alt text, or alt="" if it is decoration' });
      else if (el.matches('button, a[href], [role="button"], [role="link"]') && !accessibleName(el)) issues.push({ kind: "label", severe: true, el, what: `${el.tagName === "A" ? "link" : "button"} without a name`, detail: "screen readers announce nothing: add text or aria-label" });
      else if (el.matches('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea') && !labelled(el)) issues.push({ kind: "label", severe: !el.getAttribute("placeholder"), el, what: el.getAttribute("placeholder") ? "placeholder as the only label" : "field without a label", detail: "add a <label> or aria-label" });
    }
    issues.push(...keyboardIssues(shown), ...structureIssues(shown), ...motionIssues(shown));
    if (modes.rtl) issues.push(...rtlIssues(shown));
    // Off-token values on text and controls (the elements people see as the design), grouped per element.
    const scan = await loadTokenScan();
    if (scan && scan.tokens && scan.tokens.length) {
      for (const el of shown.filter((n) => ownText(n) || n.matches(INTERACTIVE)).slice(0, 160)) {
        const list = offTokens(el, scan);
        if (list.length) issues.push({ kind: "token", severe: false, el, what: list.map((o) => `${o.props.length > 1 && o.props.every((p) => p.startsWith("padding")) ? "padding" : o.props[0]} ${o.value}`).join(", "), detail: list.map((o) => (o.exact ? `use ${o.token}` : `≈ ${o.token}`)).join(", "), offs: list });
      }
    }
    // Page order, top to bottom.
    issues.sort((a, b) => a.el.getBoundingClientRect().top - b.el.getBoundingClientRect().top || a.el.getBoundingClientRect().left - b.el.getBoundingClientRect().left);
    return issues;
  }
  // ---------- the page's rules, flattened (cached per stylesheet change) ----------
  let pageRules = null;
  function allRules() {
    if (pageRules && pageRules.version === sheetVersion) return pageRules.list;
    const list = [];
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && (isOwn(sheet.ownerNode) || ourSheet(sheet.ownerNode))) continue;
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      collectRules(rules, sheet, [], list);
    }
    pageRules = { version: sheetVersion, list };
    return list;
  }
  const ruleMatches = (rule, el) => { try { return el.matches(rule.selectorText); } catch { return false; } };

  // ---------- structure: headings and landmarks ----------
  const LANDMARKS = 'header, nav, main, aside, footer, [role="banner"], [role="navigation"], [role="main"], [role="complementary"], [role="contentinfo"], [role="search"], form[aria-label], section[aria-label]';
  const levelOf = (h) => Number(h.getAttribute("aria-level")) || Number((/^H([1-6])$/.exec(h.tagName) || [])[1]) || 2;
  // The screen as a screen reader outlines it: headings by level and the landmark regions, in page order.
  function outline() {
    return [...document.body.querySelectorAll(`h1, h2, h3, h4, h5, h6, [role="heading"], ${LANDMARKS}`)]
      .filter((el) => !isOwn(el) && shownEl(el))
      .map((el) => (/^H[1-6]$/.test(el.tagName) || el.getAttribute("role") === "heading" ? { el, heading: levelOf(el), text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 70) } : { el, landmark: el.getAttribute("role") || { HEADER: "banner", NAV: "navigation", MAIN: "main", ASIDE: "complementary", FOOTER: "contentinfo", FORM: "form", SECTION: "region" }[el.tagName] || el.tagName.toLowerCase(), text: el.getAttribute("aria-label") || "" }));
  }
  function structureIssues(shown) {
    const out = [];
    const items = outline().filter((i) => shown.includes(i.el));
    const heads = items.filter((i) => i.heading);
    const root = screenRoot() || document.body;
    if (!heads.length) out.push({ kind: "structure", severe: false, el: root, what: "no headings", detail: "screen reader users jump between headings: give the screen at least a heading for its title" });
    else {
      const ones = heads.filter((h) => h.heading === 1);
      if (!ones.length) out.push({ kind: "structure", severe: false, el: heads[0].el, what: "no h1", detail: "the screen's title should be the one h1" });
      if (ones.length > 1) out.push({ kind: "structure", severe: false, el: ones[1].el, what: `${ones.length} h1s`, detail: "one h1 per screen, for its title; the rest a level below" });
      for (let i = 1; i < heads.length; i++) if (heads[i].heading > heads[i - 1].heading + 1) out.push({ kind: "structure", severe: false, el: heads[i].el, what: `h${heads[i - 1].heading} → h${heads[i].heading}`, detail: `skips a level after “${heads[i - 1].text.slice(0, 30)}”: use h${heads[i - 1].heading + 1}` });
    }
    if (!items.some((i) => i.landmark === "main")) out.push({ kind: "structure", severe: false, el: root, what: "no main region", detail: "wrap the screen's content in <main> so it can be jumped to" });
    return out;
  }

  // ---------- reduced motion ----------
  // Animations that keep playing for people who asked for less motion: no @media (prefers-reduced-motion)
  // rule reaches them. Endless ones count most.
  function motionIssues(shown) {
    const out = [];
    const reduced = allRules().filter(({ rule, conditions }) => conditions.some((c) => /prefers-reduced-motion/.test(c)) && /animation|transition/.test(rule.style.cssText));
    const handled = (el) => reduced.some(({ rule }) => ruleMatches(rule, el));
    for (const el of shown) {
      const cs = getComputedStyle(el);
      if (cs.animationName === "none" || !cs.animationName) continue;
      const secs = Math.max(...cs.animationDuration.split(",").map((d) => parseFloat(d) * (d.includes("ms") ? 0.001 : 1)));
      if (!(secs > 0)) continue;
      if (handled(el)) continue;
      const endless = cs.animationIterationCount.split(",").some((c) => c.trim() === "infinite");
      out.push({ kind: "motion", severe: endless, el, what: endless ? `“${cs.animationName.split(",")[0].trim()}” loops forever` : `“${cs.animationName.split(",")[0].trim()}” animates`, detail: "no prefers-reduced-motion rule stops or softens it for people who turn motion down" });
      if (out.length >= 20) break;
    }
    return out;
  }

  // ---------- right-to-left ----------
  // With the screen flipped (dir="rtl"), what doesn't follow: sides set as left/right instead of start/end.
  const modes = { rtl: false, large: false };
  const PHYSICAL = [["padding-left", "padding-right", "padding-inline-start/end"], ["margin-left", "margin-right", "margin-inline-start/end"], ["border-left-width", "border-right-width", "border-inline-start/end"], ["left", "right", "inset-inline-start/end"], ["border-top-left-radius", "border-top-right-radius", "border-start-start/start-end-radius"]];
  function rtlIssues(shown) {
    const out = [];
    const sided = allRules().filter(({ rule }) => /(^|[\s;])(padding|margin|border)-(left|right)|(^|[\s;])(left|right)\s*:|text-align\s*:\s*(left|right)|float\s*:\s*(left|right)|border-top-(left|right)-radius/.test(rule.style.cssText));
    for (const el of shown) {
      const cs = getComputedStyle(el);
      const props = [];
      for (const [l, r, use] of PHYSICAL) {
        if (l === "left" && cs.position === "static") continue;
        if (cs.getPropertyValue(l) === cs.getPropertyValue(r)) continue;
        const rules = sided.filter(({ rule }) => (rule.style.getPropertyValue(l) || rule.style.getPropertyValue(r)) && ruleMatches(rule, el));
        if (rules.length) props.push(`${l} ${cs.getPropertyValue(l)} / ${r} ${cs.getPropertyValue(r)} (use ${use})`);
      }
      if (/^(left|right)$/.test(cs.textAlign) && sided.some(({ rule }) => /text-align/.test(rule.style.cssText) && ruleMatches(rule, el))) props.push(`text-align ${cs.textAlign} (use start/end)`);
      if (props.length) out.push({ kind: "rtl", severe: false, el, what: "doesn't flip", detail: props.join("; ") });
      if (out.length >= 30) break;
    }
    return out;
  }
  function rtlMode(on = !modes.rtl) {
    modes.rtl = on;
    const html = document.documentElement;
    if (on) { modes.dirWas = html.getAttribute("dir"); html.setAttribute("dir", "rtl"); }
    else modes.dirWas == null ? html.removeAttribute("dir") : html.setAttribute("dir", modes.dirWas);
    toast(on ? "Right-to-left: the screen is flipped (on the page only). Checking…" : "Left-to-right again");
    runCheck();
  }

  // ---------- 200% text ----------
  // Every text twice as big (what WCAG asks a layout to survive), on the page only, then the layout check.
  const bigText = new Map();
  function largeText(on = !modes.large) {
    modes.large = on;
    if (on) {
      const els = [...document.body.querySelectorAll("*")].filter((n) => !isOwn(n) && shownEl(n) && (ownText(n) || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(n.tagName)));
      const sizes = els.map((el) => { const cs = getComputedStyle(el); return [el, parseFloat(cs.fontSize), cs.lineHeight]; });
      for (const [el, fs, lh] of sizes) {
        bigText.set(el, [el.style.getPropertyValue("font-size"), el.style.getPropertyPriority("font-size"), el.style.getPropertyValue("line-height"), el.style.getPropertyPriority("line-height")]);
        el.style.setProperty("font-size", fs * 2 + "px", "important");
        if (/px$/.test(lh)) el.style.setProperty("line-height", parseFloat(lh) * 2 + "px", "important");
      }
    } else {
      for (const [el, [f, fp, l, lp]] of bigText) {
        f ? el.style.setProperty("font-size", f, fp) : el.style.removeProperty("font-size");
        l ? el.style.setProperty("line-height", l, lp) : el.style.removeProperty("line-height");
      }
      bigText.clear();
    }
    toast(on ? "Text at 200% (on the page only). Checking the layout…" : "Text back to its size");
    runCheck();
  }

  // ---------- keyboard ----------
  const FOCUSABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, [tabindex], [contenteditable=""], [contenteditable="true"]';
  // What Tab visits, in order: positive tabindex first (ascending), then the page order.
  function tabOrder(shown = null) {
    const list = [...document.body.querySelectorAll(FOCUSABLE)].filter((el) => !isOwn(el) && !el.disabled && el.tabIndex >= 0 && !el.closest("[inert], [aria-hidden='true']") && (shown ? shown.includes(el) : shownEl(el)));
    const pos = list.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...pos, ...list.filter((el) => el.tabIndex === 0)];
  }
  // Rules that hide the focus ring, and rules that give focus a look of their own.
  let focusRules = null;
  function focusRuleSets() {
    if (focusRules && focusRules.version === sheetVersion) return focusRules;
    const hide = [], show = [];
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && isOwn(sheet.ownerNode)) continue;
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      const all = [];
      collectRules(rules, sheet, [], all);
      for (const { rule } of all) {
        const st = rule.style;
        if (!st || !rule.selectorText) continue;
        const hides = /^(none|0px|0)$/.test(st.outlineStyle) || /^(none|0|0px)$/.test(st.outline) || st.outlineWidth === "0px" || st.outlineWidth === "0";
        for (const part of rule.selectorText.split(",")) {
          const focusy = /:focus(-visible|-within)?\b/.test(part);
          const plain = part.replace(/:focus(-visible|-within)?\b/g, "").trim() || "*";
          if (hides) hide.push(plain);
          if (focusy && !hides && /outline|box-shadow|border|background|color|text-decoration/.test(st.cssText)) show.push({ sel: plain, within: /:focus-within/.test(part) });
          else if (focusy && hides && /box-shadow|border|background|text-decoration/.test(st.cssText)) show.push({ sel: plain, within: false });
        }
      }
    }
    return (focusRules = { version: sheetVersion, hide, show });
  }
  const matchesAny = (el, sels) => sels.some((sel) => { try { return el.matches(sel); } catch { return false; } });
  function keyboardIssues(shown) {
    const out = [];
    const order = tabOrder(shown);
    const reach = new Set(order);
    // Looks clickable (a pointer cursor, a click handler) but Tab never gets there.
    for (const el of shown) {
      if (reach.has(el) || el.closest(FOCUSABLE) || el.querySelector(FOCUSABLE) || el.closest("label")) continue;
      const cs = getComputedStyle(el);
      const handler = el.hasAttribute("onclick") || el.matches('[role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"]');
      if ((cs.cursor === "pointer" && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== "pointer")) || handler) {
        out.push({ kind: "keyboard", severe: true, el, what: "can't be reached with Tab", detail: "it looks clickable: use a <button> or <a href>, or add tabindex=\"0\" and Enter/Space handling" });
      }
    }
    // No visible focus: the ring is turned off and nothing takes its place.
    const { hide, show } = focusRuleSets();
    for (const el of order) {
      if (!matchesAny(el, hide)) continue;
      const own = show.some((x) => { try { return x.within ? !!el.closest(x.sel) : el.matches(x.sel); } catch { return false; } });
      if (!own) out.push({ kind: "keyboard", severe: true, el, what: "no visible focus", detail: "its outline is turned off and no :focus style replaces it, so keyboard users can't see where they are" });
    }
    // Tab jumps back up the screen: the reading order and the Tab order disagree.
    for (let i = 1; i < order.length; i++) {
      const a = order[i - 1].getBoundingClientRect(), b = order[i].getBoundingClientRect();
      if (b.bottom < a.top - 8 && !(order[i].tabIndex === 0 && order[i - 1].tabIndex > 0)) out.push({ kind: "keyboard", severe: order[i].tabIndex > 0 || order[i - 1].tabIndex > 0, el: order[i], what: `Tab ${i + 1} jumps back up`, detail: `it comes after ${nameOf(order[i - 1])}, below it, so focus moves against the reading order` });
    }
    return out;
  }
  // Tab order on the screen: a numbered pin on everything Tab visits (⌘K: Show tab order).
  function drawTabOrder() {
    const list = state.showTabOrder ? tabOrder() : [];
    reuse(".kb-layer", list.length, "kb-pin").forEach((p, i) => {
      const r = list[i].getBoundingClientRect();
      p.textContent = String(i + 1);
      p.title = `Tab ${i + 1}: ${nameOf(list[i])}`;
      p.style.left = Math.max(10, Math.min(innerWidth - 10, r.left + 2)) + "px";
      p.style.top = Math.max(10, r.top + 2) + "px";
    });
  }
  function toggleTabOrder(on = !state.showTabOrder) {
    state.showTabOrder = on;
    drawTabOrder();
    if (on) toast(`${tabOrder().length} stops for Tab on this screen`);
  }

  // ---------- flow map ----------
  // A click that takes the app to another screen is a step on the studio's flow map: from (URL and main
  // heading, for apps that switch screens in place), via (what was clicked), to. Only real clicks while
  // using the app (not picking), and never during worst-case data.
  function screenKey() {
    const h = [...document.body.querySelectorAll("h1, h2, [role=heading]")].find((n) => !isOwn(n) && shownEl(n) && n.textContent.trim());
    return { url: location.pathname + location.search + location.hash, heading: h ? h.textContent.trim().replace(/\s+/g, " ").slice(0, 80) : "" };
  }
  let flowClick = null;
  document.addEventListener("click", (e) => {
    if (!e.isTrusted || (state.isOpen && state.isPicking) || worst.on || !(e.target instanceof Element) || isOwn(e.target)) return;
    if (STUDIO && !IS_PRIMARY) return; // the frames beside it (other widths) would record it twice
    const el = e.target.closest(INTERACTIVE) || e.target;
    const via = String(el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent || (el.querySelector("img[alt]") || {}).alt || "").trim().replace(/\s+/g, " ").slice(0, 80);
    const from = screenKey();
    const shot = (k) => { try { STUDIO && STUDIO.__studio && STUDIO.__studio.flowShot && STUDIO.__studio.flowShot(k.url + " | " + k.heading); } catch {} };
    shot(from);
    // A later click takes over: the screen change is its doing, not this one's.
    const token = (flowClick = {});
    let sent = false;
    for (const wait of [250, 700, 1500]) setTimeout(() => {
      if (sent || flowClick !== token) return;
      const to = screenKey();
      if (to.url === from.url && to.heading === from.heading) return;
      sent = true;
      setTimeout(() => shot(screenKey()), 600); // once the new screen has settled
      fetch(API + "/flows", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, to, via }) }).catch(() => {});
    }, wait);
  }, true);

  // ---------- worst-case data ----------
  // Every text on the screen swapped for its worst case (long names, unbroken emails, huge numbers, other
  // scripts), on the page only: nothing is a tweak and nothing is written. Off puts the real text back.
  const WORST = {
    word: ["Wolfeschlegelsteinhausenbergerdorff", "Hubert Blaine Wolfeschlegelsteinhausenbergerdorff Sr.", "Maximiliana Alexandrina de los Santos-Villanueva"],
    script: ["Χαράλαμπος Παπαδοπουλόπουλος", "アレクサンドラ・ヴィクトリア・ミラー", "عبد الرحمن بن محمد الشمري", "Nguyễn Thị Minh Khai Phương"],
    email: "maximiliana.alexandrina.delossantosvillanueva@extraordinarily-long-company-domain.example.com",
  };
  const worst = { on: false, nodes: new Map() };
  function worstText(t, i) {
    const s = t.trim();
    if (/^\S+@\S+\.\S+$/.test(s)) return t.replace(s, WORST.email);
    if (/^[^A-Za-z]*\d[\d\s,.:%$€£¥+\-/]*$/.test(s)) return t.replace(/\d[\d,.]*/g, (m) => (m.length > 6 ? "9,999,999,999" : "9,999,999"));
    const words = s.split(/\s+/).length;
    if (words <= 4) return t.replace(s, i % 4 === 3 ? WORST.script[i % WORST.script.length] : s + " " + WORST.word[i % WORST.word.length]);
    return t.replace(s, s + " " + s);
  }
  function worstCase(on = !worst.on) {
    if (on === worst.on) return;
    worst.on = on;
    if (on) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let n, i = 0;
      while ((n = walker.nextNode())) {
        const p = n.parentElement;
        if (!p || isOwn(p) || !n.textContent.trim() || p.closest("script, style, noscript, template, svg, textarea, code, pre") || !shownEl(p)) continue;
        const to = worstText(n.textContent, i++);
        if (to === n.textContent) continue;
        worst.nodes.set(n, { from: n.textContent, to });
        n.textContent = to;
      }
      for (const f of document.querySelectorAll("input:not([type]), input[type=text], input[type=email], input[type=search]")) {
        if (isOwn(f) || !shownEl(f) || !f.value) continue;
        worst.nodes.set(f, { from: f.value, to: f.type === "email" ? WORST.email : f.value + " " + WORST.word[0], field: true });
        f.value = worst.nodes.get(f).to;
      }
      toast(`Worst case on: ${worst.nodes.size} texts and fields swapped (on the page only). Checking the screen…`);
      runCheck();
    } else {
      for (const [n, w] of worst.nodes) {
        if (w.field) { if (n.value === w.to) n.value = w.from; }
        else if (n.isConnected && n.textContent === w.to) n.textContent = w.from;
      }
      worst.nodes.clear();
      toast("Worst case off: the real text is back");
    }
    render();
  }

  let checkPinsDrawn = false, tabPinsDrawn = false;
  function drawCheckPins() {
    const list = state.showCheck && state.check && !state.check.running ? state.check.issues.filter((i) => i.el.isConnected && !state.check.hidden.has(i.kind)) : [];
    reuse(".ck-layer", list.length, "ck-pin").forEach((p, i) => {
      const it = list[i];
      const r = it.el.getBoundingClientRect();
      p.className = "ck-pin " + (it.severe ? "ck-bad" : "ck-warn") + (state.check.focus === it ? " on" : "");
      p.textContent = String(state.check.issues.indexOf(it) + 1);
      p.title = `${CHECK_KINDS[it.kind]}: ${it.what} (${it.detail})`;
      p.style.left = Math.max(10, Math.min(innerWidth - 10, r.left)) + "px";
      p.style.top = Math.max(10, r.top) + "px";
      p.onclick = (e) => { e.stopPropagation(); state.check.focus = it; select(it.el); };
    });
  }
  async function runCheck() {
    if (state.check && state.check.running) return;
    state.showCheck = true;
    state.showHistory = false;
    state.check = { running: true, issues: [], hidden: (state.check && state.check.hidden) || new Set() };
    if (state.selected) select(null); // the findings list shows with nothing selected
    else render();
    try {
      state.check.issues = await checkScreen();
    } catch (error) {
      toast("The check stopped: " + error.message);
    }
    state.check.running = false;
    state.check.at = here();
    render();
  }
  function checkView() {
    const c = state.check;
    const box = document.createElement("div");
    if (!c || c.running) {
      box.append(lbl("Checking this screen…"));
      return [section("Check this screen", box)];
    }
    const counts = {};
    for (const i of c.issues) counts[i.kind] = (counts[i.kind] || 0) + 1;
    const head = document.createElement("div");
    head.className = "ck-head";
    head.append(Object.assign(document.createElement("b"), { textContent: c.issues.length ? `${c.issues.length} to look at` : "Nothing found ✓" }));
    const again = Object.assign(document.createElement("button"), { className: "btn ghost", textContent: "Check again", title: "After changes, or on another screen" });
    again.addEventListener("click", runCheck);
    head.append(again);
    box.append(head);
    // Kinds as filters: click one to hide its pins and rows.
    const kinds = document.createElement("div");
    kinds.className = "crumbs";
    for (const [k, label] of Object.entries(CHECK_KINDS)) {
      if (!counts[k]) continue;
      const b = Object.assign(document.createElement("button"), { textContent: `${label} ${counts[k]}`, title: "Show or hide these" });
      if (c.hidden.has(k)) b.style.opacity = ".45";
      b.addEventListener("click", () => { c.hidden.has(k) ? c.hidden.delete(k) : c.hidden.add(k); render(); });
      kinds.append(b);
    }
    box.append(kinds);
    if (c.at && c.at !== here()) box.append(lbl("This was another screen: check again for this one."));
    // Stress the screen, and see the keyboard's path through it.
    const tools = document.createElement("div");
    tools.className = "crumbs ck-tools";
    if (modes.rtl || modes.large || worst.on) box.append(lbl("Checked " + [worst.on && "with worst-case data", modes.rtl && "right-to-left", modes.large && "at 200% text"].filter(Boolean).join(", ") + "."));
    const wc = Object.assign(document.createElement("button"), { textContent: worst.on ? "Real data" : "Worst-case data", title: worst.on ? "Put the real text back" : "Swap every text for its worst case (long names, unbroken emails, huge numbers, other scripts) on the page only, then check again" });
    wc.addEventListener("click", () => worstCase());
    const to = Object.assign(document.createElement("button"), { textContent: state.showTabOrder ? "Hide tab order" : "Show tab order", title: "Number everything Tab visits, in order" });
    to.addEventListener("click", () => { toggleTabOrder(); render(); });
    const rtl = Object.assign(document.createElement("button"), { textContent: modes.rtl ? "Left-to-right" : "Right-to-left", title: "Flip the screen to right-to-left (on the page only) and list what doesn't follow" });
    rtl.addEventListener("click", () => rtlMode());
    const big = Object.assign(document.createElement("button"), { textContent: modes.large ? "Text 100%" : "Text 200%", title: "Every text twice as big, as WCAG asks a layout to survive (on the page only), then check the layout" });
    big.addEventListener("click", () => largeText());
    const st = Object.assign(document.createElement("button"), { textContent: state.showOutline ? "Hide structure" : "Structure", title: "Headings and regions, as a screen reader outlines the screen" });
    st.addEventListener("click", () => { state.showOutline = !state.showOutline; render(); });
    tools.append(wc, to, rtl, big, st);
    box.append(tools);
    // The outline: headings indented by level, regions as tags; a row selects it.
    if (state.showOutline) {
      const ol = document.createElement("div");
      ol.className = "ck-outline";
      const items = outline();
      if (!items.length) ol.append(lbl("No headings or regions on this screen."));
      for (const it of items) {
        const row = document.createElement("button");
        row.className = it.heading ? "ol-h" : "ol-l";
        if (it.heading) row.style.paddingLeft = 8 + (it.heading - 1) * 12 + "px";
        row.innerHTML = `<span class="ol-tag"></span><span></span>`;
        row.firstChild.textContent = it.heading ? `H${it.heading}` : it.landmark;
        row.lastChild.textContent = it.text || (it.heading ? "(empty heading)" : "");
        row.addEventListener("click", () => select(it.el));
        ol.append(row);
      }
      box.append(ol);
    }
    const fixable = c.issues.filter((i) => ["label", "contrast", "layout", "keyboard", "structure", "motion", "rtl"].includes(i.kind) && !c.hidden.has(i.kind) && i.el.isConnected);
    if (fixable.length) {
      const fix = Object.assign(document.createElement("button"), { className: "btn primary ck-fix", textContent: `Fix ${fixable.length} with Claude`, title: "Claude fixes the layout, contrast, label and keyboard findings in the source (Undo apply reverts it)" });
      fix.addEventListener("click", () => {
        const lines = fixable.map((i) => {
          const d = describe(i.el);
          return `- ${CHECK_KINDS[i.kind]}: ${nameOf(i.el)} ${i.what}, ${i.detail}. Selector: ${d.selector}${d.react && d.react.jsxSource ? `, JSX at ${d.react.jsxSource}` : ""}`;
        });
        ask("edit", null, `Fix these findings from a check of the screen ${here()} at ${innerWidth}px wide, keeping the design's look (for layout, make it fit the width without hiding content; for contrast, adjust the colour as little as needed, preferring the project's tokens; for labels, add real text, alt or aria-label that says what it is; for keyboard, make it a real button or link (or focusable with Enter and Space), give focus a visible style that fits the design, and put the Tab order in reading order; for structure, fix heading levels and add a <main> without changing the look; for motion, add a prefers-reduced-motion rule that stops or softens it; for right-to-left, use logical properties like padding-inline-start instead of left/right):\n${lines.join("\n")}`);
      });
      box.append(fix);
    }
    const rows = document.createElement("div");
    rows.className = "ck-list";
    c.issues.forEach((it, n) => {
      if (c.hidden.has(it.kind)) return;
      const row = document.createElement("div");
      row.className = "ck-row" + (c.focus === it ? " on" : "") + (it.el.isConnected ? "" : " gone");
      const dot = Object.assign(document.createElement("span"), { className: "ck-n " + (it.severe ? "ck-bad" : "ck-warn"), textContent: String(n + 1) });
      const text = document.createElement("div");
      text.className = "ck-text";
      text.append(Object.assign(document.createElement("b"), { textContent: `${CHECK_KINDS[it.kind]} · ${it.what}` }), Object.assign(document.createElement("span"), { textContent: `${nameOf(it.el)} · ${it.detail}` }));
      row.append(dot, text);
      if (it.kind === "token") {
        const use = Object.assign(document.createElement("button"), { className: "btn ghost", textContent: "Use tokens", title: "Set these values to the tokens (nearest ones change the value)" });
        use.addEventListener("click", (e) => {
          e.stopPropagation();
          state.dragStamp = ++stampCounter;
          for (const o of it.offs) for (const p of o.props) setStyle(it.el, p, `var(${o.token})`, true);
          state.dragStamp = 0;
          c.issues = c.issues.filter((x) => x !== it);
          render();
          toast("Using tokens: send to write it to the source");
        });
        row.append(use);
      }
      row.addEventListener("click", () => {
        if (!it.el.isConnected) return toast("That element isn't on the page any more: check again");
        c.focus = it;
        it.el.scrollIntoView({ block: "nearest", behavior: "smooth" });
        state.showCheck = true;
        select(it.el);
      });
      rows.append(row);
    });
    box.append(rows);
    return [section("Check this screen", box)];
  }

  // Changes that cannot show, with why: the panel warns as you edit, and Claude gets them too.
  function opaqueGradient(image) {
    const layers = splitTopLevel(image).filter((l) => /gradient\(/.test(l));
    const last = layers[layers.length - 1];
    const colors = (last && last.match(COLOR_TOKEN)) || [];
    return colors.length > 0 && colors.every((c) => rgbaOf(c).a >= 0.99);
  }

  function hiddenReasons(t) {
    const out = [];
    const cs = getComputedStyle(t.el);
    const parentDisplay = t.el.parentElement ? getComputedStyle(t.el.parentElement).display : "";
    for (const [key, c] of Object.entries(t.changes)) {
      if (c.state) continue;
      const p = changeProp(key, c);
      let text = null;
      if (cs.display === "inline" && /^(width|height|min-width|max-width|min-height|max-height|margin-top|margin-bottom)$/.test(p)) {
        text = `${p} has no effect on an inline element (display: inline)`;
      } else if (/^(row-gap|column-gap|gap|justify-content|align-items|flex-direction)$/.test(p) && !/flex|grid/.test(cs.display)) {
        text = `${p} has no effect: this element is not a flex or grid container`;
      } else if (/^(top|right|bottom|left)$/.test(p) && cs.position === "static") {
        text = `${p} has no effect while position is static`;
      } else if (p === "z-index" && cs.position === "static" && !/flex|grid/.test(parentDisplay)) {
        text = "z-index has no effect while position is static";
      } else if (p === "background-color" && opaqueGradient(cs.backgroundImage)) {
        text = "background-color is hidden under the gradient fill; edit the gradient layers instead";
      }
      if (text) out.push({ prop: p, text });
    }
    return out;
  }

  // ---------- colour picker ----------
  // One picker for every colour in the panel: a saturation/brightness square, hue and opacity sliders,
  // hex and opacity fields, the eyedropper, the project's colour tokens and your recent colours. It edits
  // live (quietly) and the whole session is one undo step; closing it redraws the panel.
  const RECENT_KEY = "ui-tweaks:recent-colors";
  const recentColors = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; } };
  const rememberColor = (c) => { try { localStorage.setItem(RECENT_KEY, JSON.stringify([c, ...recentColors().filter((x) => x !== c)].slice(0, 14))); } catch {} };
  function hsvOf({ r, g, b }) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0;
    if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 + 360) % 360, max ? d / max : 0, max];
  }
  function rgbOfHsv(h, s, v) {
    const f = (n) => { const k = (n + h / 60) % 6; return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255); };
    return { r: f(5), g: f(3), b: f(1) };
  }
  const hexOf = ({ r, g, b }) => "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
  const colorText = (rgb, a) => (a >= 1 ? hexOf(rgb) : `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${+a.toFixed(2)})`);

  let picker = null;
  function closePicker(silent) {
    if (!picker) return;
    const p = picker;
    picker = null;
    p.box.remove();
    for (const [doc, fn] of p.off) doc.removeEventListener("pointerdown", fn, true);
    state.dragStamp = 0;
    if (p.last) rememberColor(p.last);
    if (!silent && p.onClose) p.onClose(p.last);
  }
  /** Opens the picker under `anchor`; onInput(color) on every change, onClose(last) when it closes. */
  function openPicker(anchor, initial, { onInput, onClose, title, contrast }) {
    closePicker(true);
    const host = panel.querySelector(".scroll") || panel;
    const start = rgbaOf(initial || "#000000");
    let [h, sat, val] = hsvOf(start);
    let a = start.a;
    const box = document.createElement("div");
    box.className = "cp";
    box.innerHTML =
      (title ? `<div class="cp-title">${title}</div>` : "") +
      '<div class="cp-sv"><i class="cp-knob"></i></div>' +
      '<div class="cp-bar cp-hue"><i class="cp-knob"></i></div>' +
      '<div class="cp-bar cp-alpha"><span></span><i class="cp-knob"></i></div>' +
      '<div class="cp-row"><span class="cp-chip"></span><input class="cp-hex" spellcheck="false" aria-label="Hex colour" /><input class="cp-a" aria-label="Opacity" /><span class="cp-pct">%</span></div>' +
      (contrast ? '<div class="contrast cp-contrast"></div>' : "") +
      '<div class="cp-sw"></div>';
    const $b = (q) => box.querySelector(q);
    const sv = $b(".cp-sv"), hue = $b(".cp-hue"), alpha = $b(".cp-alpha"), hex = $b(".cp-hex"), ain = $b(".cp-a"), chip = $b(".cp-chip");
    const current = () => colorText(rgbOfHsv(h, sat, val), a);
    const paint = (fromInput) => {
      const rgb = rgbOfHsv(h, sat, val);
      sv.style.backgroundColor = `hsl(${h}, 100%, 50%)`;
      sv.querySelector(".cp-knob").style.cssText = `left:${sat * 100}%;top:${(1 - val) * 100}%;background:${hexOf(rgb)}`;
      hue.querySelector(".cp-knob").style.left = (h / 360) * 100 + "%";
      alpha.querySelector("span").style.background = `linear-gradient(90deg, transparent, ${hexOf(rgb)})`;
      alpha.querySelector(".cp-knob").style.left = a * 100 + "%";
      chip.style.background = current();
      if (fromInput !== "hex") hex.value = hexOf(rgb).slice(1).toUpperCase();
      if (fromInput !== "a") ain.value = String(Math.round(a * 100));
    };
    const emit = (fromInput) => {
      paint(fromInput);
      if (picker) picker.last = current();
      onInput(current());
      if (contrast) $b(".cp-contrast").innerHTML = contrast();
    };
    const drag = (el, at) => el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const r = el.getBoundingClientRect();
        at(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height)));
        emit();
      };
      move(e);
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", () => el.removeEventListener("pointermove", move), { once: true });
    });
    drag(sv, (x, y) => { sat = x; val = 1 - y; });
    drag(hue, (x) => { h = x * 360; });
    drag(alpha, (x) => { a = Math.round(x * 100) / 100; });
    const set = (color, from) => {
      const c = rgbaOf(color);
      [h, sat, val] = hsvOf(c);
      a = c.a;
      emit(from);
    };
    hex.addEventListener("input", () => {
      const t = hex.value.trim().replace(/^#/, "");
      if (/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(t)) { const keep = a; set("#" + t, "hex"); a = keep; emit("hex"); }
    });
    ain.addEventListener("input", () => {
      const n = parseFloat(ain.value);
      if (!isNaN(n)) { a = Math.max(0, Math.min(100, n)) / 100; emit("a"); }
    });
    for (const inp of [hex, ain]) {
      inp.addEventListener("focus", () => inp.select());
      inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter" || e.key === "Escape") closePicker();
        if (inp === ain && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
          e.preventDefault();
          a = Math.max(0, Math.min(1, a + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 0.1 : 0.01)));
          emit();
        }
      });
    }
    // Eyedropper, recent colours, then the project's colour tokens (a token is used as var(--name)).
    const sw = $b(".cp-sw");
    if (window.EyeDropper) {
      const drop = Object.assign(document.createElement("button"), { className: "cp-drop", textContent: "⊙", title: "Pick a colour from the screen" });
      drop.addEventListener("click", async () => { try { set((await new window.EyeDropper().open()).sRGBHex); } catch {} });
      sw.append(drop);
    }
    const swatch = (color, label, use) => {
      const b = document.createElement("button");
      b.className = "cp-s";
      b.title = label;
      b.append(Object.assign(document.createElement("i"), { style: `background:${color}` }));
      b.addEventListener("click", use);
      return b;
    };
    for (const c of recentColors().slice(0, 9)) sw.append(swatch(c, prettyColor(c), () => set(c)));
    const tokens = designTokens().colors;
    if (tokens.length) {
      const tk = document.createElement("div");
      tk.className = "cp-tokens";
      for (const t of tokens.slice(0, 40)) tk.append(swatch(t.value, `var(${t.name}) · ${t.value}`, () => { onInput(`var(${t.name})`); if (picker) picker.last = `var(${t.name})`; closePicker(); }));
      box.append(Object.assign(document.createElement("div"), { className: "cp-label", textContent: "Tokens" }), tk);
    }
    // Under the field, inside the panel's scroll area so it moves with it.
    const hr = host.getBoundingClientRect(), ar = anchor.getBoundingClientRect();
    box.style.top = ar.bottom - hr.top + host.scrollTop + 6 + "px";
    host.append(box);
    const docs = [...new Set([panel.ownerDocument, document])];
    const off = docs.map((doc) => {
      const fn = (e) => { if (!e.composedPath().includes(box) && !e.composedPath().includes(anchor)) closePicker(); };
      doc.addEventListener("pointerdown", fn, true);
      return [doc, fn];
    });
    state.dragStamp = ++stampCounter; // the session is one undo step
    picker = { box, off, onClose, last: null };
    paint();
    if (contrast) $b(".cp-contrast").innerHTML = contrast();
    // Keep it in view.
    requestAnimationFrame(() => box.scrollIntoView({ block: "nearest" }));
    return picker;
  }

  // ---------- gradients ----------
  // A gradient layer as { type, repeating, head, stops: [{ color, pos }] }, or null for one this editor
  // can't represent (colour hints, double positions, lengths): those keep the CSS box.
  const COLOR_START = new RegExp("^(" + COLOR_TOKEN.source + ")\\s*(.*)$", "i");
  function parseGradient(layer) {
    const m = /^(repeating-)?(linear|radial|conic)-gradient\(([\s\S]*)\)$/.exec(String(layer).trim());
    if (!m) return null;
    const parts = splitTopLevel(m[3]);
    const head = parts.length && !COLOR_START.test(parts[0]) ? parts.shift() : null;
    const stops = [];
    for (const p of parts) {
      const cm = COLOR_START.exec(p);
      if (!cm) return null;
      const rest = cm[2].trim();
      if (rest && !/^-?[\d.]+%$/.test(rest)) return null;
      stops.push({ color: cm[1], pos: rest ? parseFloat(rest) : null });
    }
    if (stops.length < 2) return null;
    if (stops[0].pos === null) stops[0].pos = 0;
    if (stops[stops.length - 1].pos === null) stops[stops.length - 1].pos = 100;
    for (let i = 1; i < stops.length - 1; i++) {
      if (stops[i].pos !== null) continue;
      let j = i;
      while (stops[j].pos === null) j++;
      const from = stops[i - 1].pos, to = stops[j].pos;
      for (let k = i; k < j; k++) stops[k].pos = from + ((to - from) * (k - i + 1)) / (j - i + 1);
    }
    return { repeating: !!m[1], type: m[2], head, stops };
  }
  // Stops are written in order of position (CSS needs them that way), wherever a drag left them.
  const gradientCss = (g) => `${g.repeating ? "repeating-" : ""}${g.type}-gradient(${g.head ? g.head + ", " : ""}${[...g.stops].sort((x, y) => x.pos - y.pos).map((s) => `${s.color} ${Math.round(s.pos * 10) / 10}%`).join(", ")})`;
  const SIDES = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270, "to top right": 45, "to right top": 45, "to bottom right": 135, "to right bottom": 135, "to bottom left": 225, "to left bottom": 225, "to top left": 315, "to left top": 315 };
  function gradientAngle(g) {
    if (g.type === "linear") {
      if (!g.head) return 180;
      const d = /^(-?[\d.]+)deg$/.exec(g.head);
      return d ? parseFloat(d[1]) : g.head in SIDES ? SIDES[g.head] : null;
    }
    if (g.type === "conic") { const d = /from\s+(-?[\d.]+)deg/.exec(g.head || ""); return d ? parseFloat(d[1]) : 0; }
    return null;
  }
  function withAngle(g, deg) {
    deg = Math.round(((deg % 360) + 360) % 360);
    if (g.type === "linear") return { ...g, head: `${deg}deg` };
    if (g.type === "conic") return { ...g, head: `from ${deg}deg` + ((g.head || "").match(/\sat\s.*/) || [""])[0] };
    return g;
  }
  // The colour a gradient has at `pos`, for a stop added there.
  function colorAt(g, pos) {
    const st = [...g.stops].sort((x, y) => x.pos - y.pos);
    if (pos <= st[0].pos) return st[0].color;
    if (pos >= st[st.length - 1].pos) return st[st.length - 1].color;
    const i = st.findIndex((x) => x.pos >= pos);
    const A = rgbaOf(st[i - 1].color), B = rgbaOf(st[i].color), t = (pos - st[i - 1].pos) / (st[i].pos - st[i - 1].pos || 1);
    const mix = (x, y) => Math.round(x + (y - x) * t);
    return colorText({ r: mix(A.r, B.r), g: mix(A.g, B.g), b: mix(A.b, B.b) }, Math.round((A.a + (B.a - A.a) * t) * 100) / 100);
  }

  function colorField(el, prop) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const tweak = state.tweaks.get(keyOf(el));
    if (tweak && tweak.changes[changeKey(prop)]) wrap.classList.add("changed");
    const value = computed(el, prop);
    const sw = document.createElement("span");
    sw.className = "swatch";
    const fill = document.createElement("i");
    fill.style.background = value;
    const text = document.createElement("input");
    text.value = prettyColor(value);
    text.spellcheck = false;
    text.title = `${prop}: ${value}`;
    // The swatch opens the panel's colour picker; the text takes a hex, "#hex 50%", a name or var(--token).
    sw.tabIndex = 0;
    sw.setAttribute("role", "button");
    sw.title = "Pick a colour";
    const open = () =>
      openPicker(wrap, computed(el, prop), {
        title: prop,
        onInput: (c) => {
          setStyle(el, prop, c, true);
          fill.style.background = c;
          text.value = /^var\(/.test(c) ? c : prettyColor(c);
        },
        onClose: () => renderPanel(),
        // Live contrast while picking a text or background colour, for an element with text of its own.
        contrast: /^(color|background-color)$/.test(prop) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) ? () => contrastRow(el).innerHTML : undefined,
      });
    sw.addEventListener("click", open);
    sw.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    wireText(text, () => prettyColor(computed(el, prop)), (v) => { setStyle(el, prop, parseColorInput(v)); renderPanel(); });
    sw.append(fill);
    wrap.append(sw, text);
    // Pick a colour from anywhere on screen (Chrome and Edge).
    if (window.EyeDropper) {
      const drop = Object.assign(document.createElement("button"), { className: "eyedrop", textContent: "⊙", title: "Pick a colour from the screen" });
      drop.addEventListener("click", async () => {
        try {
          const { sRGBHex } = await new window.EyeDropper().open();
          setStyle(el, prop, sRGBHex);
        } catch {}
      });
      wrap.append(drop);
    }
    // A colour that comes from a token reads as that token, e.g. var(--primary).
    // Through a shorthand too: background: var(--brand) gives background-color its token.
    const rule = matchedRules(el, prop)[0];
    const authored = el.style.getPropertyValue(prop) || (rule ? rule.value.replace(/\s*!important$/, "") : "");
    const usedVar = /^var\(\s*(--[\w-]+)\s*\)$/.exec(String(authored).trim());
    if (usedVar && !(tweak && tweak.changes[changeKey(prop)])) text.value = `var(${usedVar[1]})`;
    const colors = designTokens().colors;
    if (!colors.length) return wrap;
    const box = document.createElement("div");
    const toggle = document.createElement("button");
    toggle.className = "icon token-toggle";
    toggle.textContent = "◇";
    toggle.title = "Use a color token";
    const list = document.createElement("div");
    list.className = "token-list hidden";
    for (const t of colors) {
      const b = document.createElement("button");
      b.className = "token";
      b.title = `var(${t.name}) · ${t.value}`;
      const chip = document.createElement("i");
      chip.style.background = t.value;
      const name = document.createElement("span");
      name.textContent = t.name.replace(/^--/, "");
      b.append(chip, name);
      b.addEventListener("click", () => setStyle(el, prop, `var(${t.name})`));
      list.append(b);
    }
    toggle.addEventListener("click", () => list.classList.toggle("hidden"));
    const current = state.tweaks.get(keyOf(el))?.changes[changeKey(prop)]?.to;
    if (current && current.startsWith("var(")) text.value = current;
    wrap.append(toggle);
    // The project's colour tokens at a glance: click one to use it (◇ lists them with names).
    const inUse = (current && /^var\(\s*(--[\w-]+)/.exec(current)?.[1]) || (usedVar && usedVar[1]);
    const row = document.createElement("div");
    row.className = "swatch-row";
    for (const t of colors.slice(0, 16)) {
      const b = Object.assign(document.createElement("button"), { title: `var(${t.name}) · ${t.value}` });
      b.style.background = t.value;
      if (t.name === inUse) b.classList.add("on");
      b.addEventListener("click", () => setStyle(el, prop, `var(${t.name})`));
      row.append(b);
    }
    box.append(wrap, row, list);
    return box;
  }

  // ---------- images ----------
  // Replace an <img>'s picture or a background image: the file is saved into the project (public/images/),
  // the page shows it at once, and the source gets the new path on Send (a plain src="…" is written directly).
  async function uploadImage(file) {
    if (!/^image\/(png|jpeg|webp|gif|svg\+xml|avif)$/.test(file.type)) throw new Error("that isn't a PNG, JPEG, WebP, AVIF, GIF or SVG image");
    const res = await fetch(API + "/assets?name=" + encodeURIComponent(file.name || "image"), { method: "POST", headers: { "Content-Type": file.type }, body: file });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || res.statusText);
    return out;
  }
  async function replaceImage(el, file) {
    try {
      const { url, path: saved } = await uploadImage(file);
      if (el.tagName === "IMG") {
        const t = state.tweaks.get(keyOf(el));
        const from = (t && t.props && t.props.src && t.props.src.from) || el.dataset.uitSrc || el.getAttribute("src") || "";
        const jsx = describe(el).react;
        setProp(el, { name: "img", usedAt: jsx && jsx.jsxSource }, "src", from, url);
      } else setStyle(el, "background-image", `url("${url}")`);
      toast(`Saved ${saved}; send to write it to the source`);
    } catch (error) {
      toast("Image not replaced: " + error.message);
    }
  }
  // The page shows an <img>'s new picture while its src change waits to be sent (and the old one after undo).
  function syncImagePreviews() {
    for (const t of state.tweaks.values()) {
      const el = t.el;
      if (!el || el.tagName !== "IMG" || !el.isConnected) continue;
      const want = t.props && t.props.src && t.props.src.to;
      if (want) {
        if (el.dataset.uitSrc === undefined) { el.dataset.uitSrc = el.getAttribute("src") || ""; el.dataset.uitSrcset = el.getAttribute("srcset") || ""; }
        if (el.getAttribute("src") !== want) { el.removeAttribute("srcset"); el.setAttribute("src", want); }
        el.dataset.uitSrcTo = want;
      }
    }
    for (const el of document.querySelectorAll("img[data-uit-src]")) {
      const t = state.tweaks.get(keyOf(el));
      if (t && t.props && t.props.src) continue;
      // Put the old picture back only while the preview is still what it shows: after an apply (or anything the
      // app set since) the page's own src is the right one.
      if (el.getAttribute("src") === el.dataset.uitSrcTo) {
        el.setAttribute("src", el.dataset.uitSrc);
        if (el.dataset.uitSrcset) el.setAttribute("srcset", el.dataset.uitSrcset);
      }
      delete el.dataset.uitSrc;
      delete el.dataset.uitSrcset;
      delete el.dataset.uitSrcTo;
    }
  }
  function imageSection(el) {
    const bg = /url\(/.test(computed(el, "background-image")) ? computed(el, "background-image") : null;
    if (el.tagName !== "IMG" && !bg) return null;
    const box = document.createElement("div");
    box.className = "img-box";
    const thumb = document.createElement("div");
    thumb.className = "img-thumb";
    const src = el.tagName === "IMG" ? el.currentSrc || el.src : (/url\(["']?([^"')]+)/.exec(bg) || [])[1];
    if (src) thumb.style.backgroundImage = `url("${String(src).replace(/"/g, "%22")}")`;
    thumb.title = "Drop an image here to replace it";
    const file = Object.assign(document.createElement("input"), { type: "file", accept: "image/png,image/jpeg,image/webp,image/avif,image/gif,image/svg+xml", hidden: true });
    file.addEventListener("change", () => { if (file.files[0]) replaceImage(el, file.files[0]); file.value = ""; });
    const pick = Object.assign(document.createElement("button"), { className: "btn ghost", textContent: "Replace…", title: "Pick an image file (or drop one on the picture)" });
    pick.addEventListener("click", () => file.click());
    thumb.addEventListener("dragover", (e) => { if ([...e.dataTransfer.items].some((i) => i.kind === "file")) { e.preventDefault(); thumb.classList.add("dropping"); } });
    thumb.addEventListener("dragleave", () => thumb.classList.remove("dropping"));
    thumb.addEventListener("drop", (e) => { e.preventDefault(); thumb.classList.remove("dropping"); const f = e.dataTransfer.files[0]; if (f) replaceImage(el, f); });
    const meta = document.createElement("div");
    meta.className = "img-meta";
    const shown = el.tagName === "IMG" ? `${el.naturalWidth || "?"}×${el.naturalHeight || "?"}` : "background";
    meta.append(Object.assign(document.createElement("span"), { textContent: shown }), Object.assign(document.createElement("span"), { textContent: String(src || "").split("/").pop().slice(0, 40), title: String(src || "") }), pick, file);
    box.append(thumb, meta);
    if (el.tagName === "IMG") {
      // Alt text lives on the same tag; missing alt is what the screen check flags.
      const alt = Object.assign(document.createElement("input"), { value: el.getAttribute("alt") || "", placeholder: "Alt text (empty if it's decoration)", spellcheck: true });
      alt.addEventListener("keydown", (e) => e.stopPropagation());
      alt.addEventListener("change", () => {
        const jsx = describe(el).react;
        setProp(el, { name: "img", usedAt: jsx && jsx.jsxSource }, "alt", el.getAttribute("alt") || "", alt.value);
        el.setAttribute("alt", alt.value);
      });
      box.append(lbl("Alt text"), alt);
    }
    return section("Image", box);
  }

  // ---------- motion ----------
  // Transitions and animations: duration, easing (named curves), delay; Replay restarts animations and
  // plays the hover transition, so a change can be judged in motion.
  const EASINGS = [
    ["Smooth out", "cubic-bezier(0.23, 1, 0.32, 1)", "Fast start, long gentle stop: most things entering or reacting"],
    ["Snappy", "cubic-bezier(0.2, 0, 0, 1)", "Decisive: buttons, toggles, small UI"],
    ["In-out", "cubic-bezier(0.77, 0, 0.175, 1)", "Moving between two places on screen"],
    ["Overshoot", "cubic-bezier(0.34, 1.56, 0.64, 1)", "A little bounce: playful, use sparingly"],
    ["ease-out", "ease-out", ""], ["ease-in-out", "ease-in-out", ""], ["ease", "ease", ""], ["linear", "linear", "Only for constant motion (spinners, marquees)"],
  ];
  const firstOf = (v) => splitTopLevel(String(v || ""))[0] || "";
  const toMs = (v) => { const t = String(v).trim(); const n = parseFloat(t); return isNaN(n) ? 0 : t.endsWith("ms") ? n : n * 1000; };
  function msField(el, prop, label) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const t = state.tweaks.get(keyOf(el));
    if (t && t.changes[changeKey(prop)]) wrap.classList.add("changed");
    const lab = Object.assign(document.createElement("label"), { textContent: label, title: prop });
    const input = Object.assign(document.createElement("input"), { spellcheck: false });
    const shown = () => String(Math.round(toMs(firstOf(computed(el, prop)))));
    input.value = shown();
    wireText(input, shown, (v) => { const n = parseFloat(v); if (!isNaN(n) && n >= 0) setStyle(el, prop, Math.round(n) + "ms"); renderPanel(); });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault();
      const n = Math.max(0, (parseFloat(input.value) || 0) + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 100 : 10));
      input.value = String(n);
      setStyle(el, prop, n + "ms", true);
    });
    input.title = "Milliseconds (↑/↓ by 10, Shift by 100)";
    wrap.append(lab, input);
    return wrap;
  }
  function easingField(el, prop) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const t = state.tweaks.get(keyOf(el));
    if (t && t.changes[changeKey(prop)]) wrap.classList.add("changed");
    const lab = Object.assign(document.createElement("label"), { textContent: "Easing", title: prop });
    const select = document.createElement("select");
    const current = firstOf(computed(el, prop)).replace(/\s+/g, " ");
    const norm = (v) => v.replace(/\s+/g, "").replace(/0\./g, ".");
    let known = false;
    for (const [name, value, hint] of EASINGS) {
      const opt = Object.assign(document.createElement("option"), { value, textContent: name, title: hint });
      if (norm(value) === norm(current)) { opt.selected = true; known = true; }
      select.append(opt);
    }
    if (!known) select.prepend(Object.assign(document.createElement("option"), { value: current, textContent: current, selected: true }));
    select.addEventListener("change", () => setStyle(el, prop, select.value));
    wrap.append(lab, select);
    return wrap;
  }
  function replayMotion(el) {
    // Animations start over; the hover transition plays there and back.
    for (const a of el.getAnimations ? el.getAnimations({ subtree: true }) : []) { try { a.cancel(); a.play(); } catch {} }
    const had = el.getAttribute("data-ui-tweak-force");
    if (!had && !state.editState && state.selected === el) {
      // The hover rules, forced on for a moment (the same sheet the Hover state uses while editing).
      el.setAttribute("data-ui-tweak-force", "hover");
      state.editState = "hover";
      updateStateSheet();
      state.editState = "";
      const back = Math.min(2000, Math.max(250, toMs(firstOf(computed(el, "transition-duration"))) + toMs(firstOf(computed(el, "transition-delay"))) + 250));
      setTimeout(() => {
        if (el.getAttribute("data-ui-tweak-force") === "hover" && state.editState !== "hover") el.removeAttribute("data-ui-tweak-force");
        updateStateSheet();
      }, back);
    }
  }
  function motionSection(el) {
    const box = document.createElement("div");
    const hasTransition = toMs(firstOf(computed(el, "transition-duration"))) > 0;
    const animName = firstOf(computed(el, "animation-name"));
    const hasAnimation = animName && animName !== "none";
    if (hasTransition) {
      const props = Object.assign(document.createElement("input"), { value: computed(el, "transition-property"), spellcheck: false, title: "Which properties animate (list them: \"all\" animates layout too, which is slow)" });
      wireText(props, () => computed(el, "transition-property"), (v) => { setStyle(el, "transition-property", v.trim() || "all"); renderPanel(); });
      box.append(lbl("Transition"), props, grid("grid2", msField(el, "transition-duration", "Dur"), msField(el, "transition-delay", "Delay")), easingField(el, "transition-timing-function"));
    }
    if (hasAnimation) {
      box.append(lbl(`Animation · ${animName}`), grid("grid2", msField(el, "animation-duration", "Dur"), msField(el, "animation-delay", "Delay")), easingField(el, "animation-timing-function"));
    }
    const row = document.createElement("div");
    row.className = "crumbs";
    row.style.marginTop = "6px";
    if (hasTransition || hasAnimation) {
      const replay = Object.assign(document.createElement("button"), { textContent: "▶ Replay", title: "Restart its animations and play the hover transition there and back" });
      replay.addEventListener("click", () => replayMotion(el));
      row.append(replay);
    } else {
      box.append(lbl("No transition or animation"));
      const add = Object.assign(document.createElement("button"), { textContent: "＋ Add transition", title: "Colour, background, shadow, transform and opacity changes ease over 200ms" });
      add.addEventListener("click", () => {
        state.dragStamp = ++stampCounter;
        setStyle(el, "transition-property", "color, background-color, border-color, box-shadow, transform, opacity", true);
        setStyle(el, "transition-duration", "200ms", true);
        setStyle(el, "transition-timing-function", "cubic-bezier(0.23, 1, 0.32, 1)", true);
        state.dragStamp = 0;
        renderPanel();
      });
      row.append(add);
    }
    box.append(row);
    // A long or slow-start curve on small UI feels laggy: say so.
    const dur = Math.max(toMs(firstOf(computed(el, "transition-duration"))), hasAnimation ? toMs(firstOf(computed(el, "animation-duration"))) : 0);
    const ease = firstOf(computed(el, hasTransition ? "transition-timing-function" : "animation-timing-function"));
    const tips = [];
    if (dur > 400 && el.matches(INTERACTIVE)) tips.push(`${Math.round(dur)}ms is long for a control: 150–250ms feels responsive`);
    if (/^(ease-in|cubic-bezier\(0?\.[4-9])/.test(ease) && hasTransition) tips.push("A slow start (ease-in) makes UI feel sluggish: ease-out reacts at once");
    if (/\ball\b/.test(computed(el, "transition-property")) && hasTransition) tips.push("\"all\" also animates layout changes: list the properties instead");
    for (const t of tips) box.append(Object.assign(document.createElement("div"), { className: "el-meta", textContent: "⚑ " + t }));
    return section("Motion", box);
  }

  function selectField(el, prop, label, options) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    const tweak = state.tweaks.get(keyOf(el));
    if (tweak && tweak.changes[changeKey(prop)]) wrap.classList.add("changed");
    const lab = document.createElement("label");
    lab.textContent = label;
    lab.title = prop;
    const select = document.createElement("select");
    const current = computed(el, prop);
    const values = options.includes(current) ? options : [current, ...options];
    for (const o of values) {
      const opt = document.createElement("option");
      opt.value = o;
      opt.textContent = o;
      if (o === current) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => setStyle(el, prop, select.value));
    wrap.append(lab, select);
    return wrap;
  }

  function segmented(el, prop, options) {
    const seg = document.createElement("div");
    seg.className = "seg";
    const current = computed(el, prop);
    for (const [value, label] of options) {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = `${prop}: ${value}`;
      if (current === value) b.classList.add("on");
      b.addEventListener("click", () => setStyle(el, prop, value));
      seg.append(b);
    }
    return seg;
  }

  // Background fill: Solid or Gradient. A gradient gets a bar with its stops (drag to move, click the
  // bar to add one, drag one off or press Remove to delete it), its type and angle, and the picked stop's
  // colour and position; the solid colour underneath stays editable too.
  function fillControls(el) {
    const image = computed(el, "background-image");
    const layers = image && image !== "none" ? splitTopLevel(image) : [];
    const gradients = layers.map((layer, index) => ({ layer, index })).filter(({ layer }) => /gradient\(/.test(layer));
    const tweak = state.tweaks.get(keyOf(el));
    const changed = !!(tweak && tweak.changes["background-image"]);
    const mode = document.createElement("div");
    mode.className = "seg fill-mode";
    for (const [name, on] of [["Solid", !gradients.length], ["Gradient", !!gradients.length]]) {
      const b = Object.assign(document.createElement("button"), { textContent: name, className: on ? "on" : "" });
      b.addEventListener("click", () => {
        if (on) return;
        if (name === "Solid") return makeSolid(el);
        // A starting gradient from the current colour, lighter to darker.
        const base = rgbaOf(computed(el, "background-color")).a ? computed(el, "background-color") : "#6c5ce7";
        const c = rgbaOf(base), [hh, ss, vv] = hsvOf(c);
        const lighter = colorText(rgbOfHsv(hh, Math.max(0, ss - 0.15), Math.min(1, vv + 0.15)), c.a || 1);
        const darker = colorText(rgbOfHsv(hh, Math.min(1, ss + 0.1), Math.max(0, vv - 0.25)), c.a || 1);
        state.gradSel = { key: keyOf(el), stop: 0 };
        setStyle(el, "background-image", `linear-gradient(180deg, ${lighter} 0%, ${darker} 100%)`);
      });
      mode.append(b);
    }
    const out = [lbl("Fill"), mode];
    if (!gradients.length) return [...out, colorField(el, "background-color")];

    const write = (index, css, quiet) => {
      const current = splitTopLevel(computed(el, "background-image"));
      current[index] = css;
      setStyle(el, "background-image", current.join(", "), quiet);
    };
    // The top layer is the one being edited; other layers (rare) are listed below it.
    const { layer, index } = gradients[0];
    const g = parseGradient(layer);
    if (g) {
      const sel = state.gradSel && state.gradSel.key === keyOf(el) ? Math.min(state.gradSel.stop, g.stops.length - 1) : 0;
      const ed = document.createElement("div");
      ed.className = "grad" + (changed ? " changed" : "");
      // Type and angle.
      const top = document.createElement("div");
      top.className = "grad-top";
      const types = document.createElement("div");
      types.className = "seg";
      for (const t of ["linear", "radial", "conic"]) {
        const b = Object.assign(document.createElement("button"), { textContent: t[0].toUpperCase() + t.slice(1), className: g.type === t ? "on" : "" });
        b.addEventListener("click", () => {
          if (g.type === t) return;
          const ang = gradientAngle(g) ?? 180;
          const next = { ...g, type: t, head: t === "linear" ? `${ang}deg` : t === "conic" ? `from ${ang}deg` : "circle" };
          write(index, gradientCss(next));
        });
        types.append(b);
      }
      top.append(types);
      const ang = gradientAngle(g);
      if (ang !== null) {
        const dial = document.createElement("span");
        dial.className = "grad-dial";
        dial.title = "Drag to turn; Shift snaps to 15°";
        dial.innerHTML = "<i></i>";
        dial.style.setProperty("--a", ang + "deg");
        const deg = Object.assign(document.createElement("input"), { className: "grad-deg", value: String(Math.round(ang)), spellcheck: false });
        deg.setAttribute("aria-label", "Angle in degrees");
        wireText(deg, () => String(Math.round(ang)), (v) => { const n = parseFloat(v); if (!isNaN(n)) write(index, gradientCss(withAngle(g, n))); });
        deg.addEventListener("keydown", (e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const n = (parseFloat(deg.value) || 0) + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 15 : 1);
          deg.value = String(((n % 360) + 360) % 360);
          write(index, gradientCss(withAngle(g, n)), true);
        });
        dial.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          dial.setPointerCapture(e.pointerId);
          state.dragStamp = ++stampCounter;
          const move = (ev) => {
            const r = dial.getBoundingClientRect();
            let n = (Math.atan2(ev.clientX - (r.left + r.width / 2), -(ev.clientY - (r.top + r.height / 2))) * 180) / Math.PI;
            n = ((n % 360) + 360) % 360;
            if (ev.shiftKey) n = Math.round(n / 15) * 15;
            dial.style.setProperty("--a", n + "deg");
            deg.value = String(Math.round(n));
            write(index, gradientCss(withAngle(g, n)), true);
          };
          move(e);
          dial.addEventListener("pointermove", move);
          dial.addEventListener("pointerup", () => { dial.removeEventListener("pointermove", move); state.dragStamp = 0; renderPanel(); }, { once: true });
        });
        top.append(Object.assign(document.createElement("span"), { className: "grad-angle-label", textContent: g.type === "conic" ? "Start" : "Angle" }), dial, deg, Object.assign(document.createElement("span"), { className: "grad-unit", textContent: "°" }));
      }
      ed.append(top);

      // The stop bar.
      const bar = document.createElement("div");
      bar.className = "grad-bar";
      bar.title = "Click to add a stop; drag a stop to move it, or down off the bar to remove it";
      const strip = document.createElement("span");
      bar.append(strip);
      const paintBar = () => { strip.style.background = gradientCss({ ...g, type: "linear", repeating: false, head: "90deg", stops: [...g.stops].sort((x, y) => x.pos - y.pos) }); };
      paintBar();
      const handles = g.stops.map((st, i) => {
        const hd = document.createElement("button");
        hd.className = "grad-stop" + (i === sel ? " on" : "");
        hd.style.left = st.pos + "%";
        hd.title = `${prettyColor(st.color)} at ${Math.round(st.pos)}%`;
        hd.append(Object.assign(document.createElement("i"), { style: `background:${st.color}` }));
        hd.addEventListener("pointerdown", (e) => {
          e.preventDefault();
          e.stopPropagation();
          hd.setPointerCapture(e.pointerId);
          state.gradSel = { key: keyOf(el), stop: i };
          for (const o of handles) o.classList.toggle("on", o === hd);
          state.dragStamp = ++stampCounter;
          const y0 = e.clientY;
          let gone = false;
          const move = (ev) => {
            const r = bar.getBoundingClientRect();
            gone = g.stops.length > 2 && ev.clientY - y0 > 36;
            hd.classList.toggle("leaving", gone);
            st.pos = Math.round(Math.max(0, Math.min(100, ((ev.clientX - r.left) / r.width) * 100)));
            hd.style.left = st.pos + "%";
            paintBar();
            write(index, gradientCss(gone ? { ...g, stops: g.stops.filter((x) => x !== st) } : g), true);
          };
          hd.addEventListener("pointermove", move);
          hd.addEventListener("pointerup", () => {
            hd.removeEventListener("pointermove", move);
            state.dragStamp = 0;
            if (gone) state.gradSel = { key: keyOf(el), stop: 0 };
            renderPanel();
          }, { once: true });
        });
        bar.append(hd);
        return hd;
      });
      bar.addEventListener("pointerdown", (e) => {
        const r = bar.getBoundingClientRect();
        const pos = Math.round(Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)));
        const stops = [...g.stops, { color: colorAt(g, pos), pos }].sort((x, y) => x.pos - y.pos);
        state.gradSel = { key: keyOf(el), stop: stops.findIndex((x) => x.pos === pos) };
        write(index, gradientCss({ ...g, stops }));
      });
      ed.append(bar);

      // The picked stop: colour, position, remove; and the whole gradient: reverse.
      const st = g.stops[sel];
      const row = document.createElement("div");
      row.className = "grad-row";
      const sw = document.createElement("span");
      sw.className = "swatch";
      sw.tabIndex = 0;
      sw.title = "Pick this stop's colour";
      const fill = Object.assign(document.createElement("i"), { style: `background:${st.color}` });
      sw.append(fill);
      const hexIn = Object.assign(document.createElement("input"), { className: "grad-hex", value: prettyColor(st.color), spellcheck: false });
      const posIn = Object.assign(document.createElement("input"), { className: "grad-pos", value: String(Math.round(st.pos)), spellcheck: false });
      posIn.setAttribute("aria-label", "Stop position %");
      const openStop = () =>
        openPicker(row, st.color, {
          title: `Stop ${sel + 1}`,
          onInput: (c) => {
            st.color = c;
            fill.style.background = c;
            handles[sel].querySelector("i").style.background = c;
            hexIn.value = prettyColor(c);
            paintBar();
            write(index, gradientCss(g), true);
          },
          onClose: () => renderPanel(),
        });
      sw.addEventListener("click", openStop);
      sw.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openStop(); } });
      wireText(hexIn, () => prettyColor(st.color), (v) => { st.color = parseColorInput(v); write(index, gradientCss(g)); });
      wireText(posIn, () => String(Math.round(st.pos)), (v) => { const n = parseFloat(v); if (!isNaN(n)) { st.pos = Math.max(0, Math.min(100, n)); write(index, gradientCss(g)); } });
      posIn.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        st.pos = Math.max(0, Math.min(100, st.pos + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1)));
        posIn.value = String(Math.round(st.pos));
        handles[sel].style.left = st.pos + "%";
        paintBar();
        write(index, gradientCss(g), true);
      });
      const del = Object.assign(document.createElement("button"), { className: "icon", textContent: "✕", title: "Remove this stop" });
      del.disabled = g.stops.length <= 2;
      del.addEventListener("click", () => { state.gradSel = { key: keyOf(el), stop: Math.max(0, sel - 1) }; write(index, gradientCss({ ...g, stops: g.stops.filter((x) => x !== st) })); });
      const rev = Object.assign(document.createElement("button"), { className: "icon", textContent: "⇄", title: "Reverse the gradient" });
      rev.addEventListener("click", () => write(index, gradientCss({ ...g, stops: g.stops.map((x) => ({ ...x, pos: 100 - x.pos })).reverse() })));
      row.append(sw, hexIn, posIn, Object.assign(document.createElement("span"), { className: "grad-unit", textContent: "%" }), del, rev);
      ed.append(row);
      out.push(ed);
    } else {
      out.push(lbl("This gradient uses features the editor doesn't show (colour hints or lengths); edit it as CSS below."));
    }
    if (gradients.length > 1) out.push(lbl(`+ ${gradients.length - 1} more gradient layer${gradients.length > 2 ? "s" : ""} under this one (edit as CSS)`));

    const raw = document.createElement("textarea");
    raw.value = computed(el, "background-image");
    raw.title = "background-image (advanced)";
    raw.style.cssText = "margin-top:6px;min-height:40px;font-family:ui-monospace,Menlo,monospace;font-size:10px";
    raw.addEventListener("change", () => setStyle(el, "background-image", raw.value.trim()));
    raw.addEventListener("keydown", (e) => e.stopPropagation());
    const details = document.createElement("details");
    details.className = "grad-css";
    const summary = document.createElement("summary");
    summary.textContent = "Edit as CSS";
    details.append(summary, raw);
    out.push(details);

    out.push(lbl("Colour under the gradient"), colorField(el, "background-color"));
    return out;
  }

  // Figma-style layers: the selected element among its siblings, with its children below it.
  // Hovering a row outlines it on the page; clicking selects it.
  function layerLabel(n) {
    const tag = n.tagName.toLowerCase();
    const cls = n.classList[0] ? "." + n.classList[0] : "";
    const own = [...n.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent.trim()).join(" ").trim();
    const text = own || (n.children.length === 0 ? (n.textContent || "").trim() : "");
    return { name: tag + cls, text: text.length > 22 ? text.slice(0, 21) + "…" : text };
  }

  function layerKind(n) {
    const cs = getComputedStyle(n);
    if (cs.backgroundImage.includes("gradient(")) return "gradient";
    if (/^(img|svg|video|picture|canvas)$/i.test(n.tagName)) return "media";
    if (rgbaOf(cs.backgroundColor).a > 0) return "fill";
    if (n.children.length === 0 && (n.textContent || "").trim()) return "text";
    return "frame";
  }

  const KIND_ICON = { gradient: "◐", media: "▣", fill: "■", text: "T", frame: "#" };

  function layerRow(n, depth, selected) {
    const row = document.createElement("button");
    row.className = "layer-row" + (n === selected ? " on" : "");
    row.style.paddingLeft = 6 + depth * 12 + "px";
    const kind = layerKind(n);
    const icon = document.createElement("span");
    icon.className = "layer-icon k-" + kind;
    icon.textContent = KIND_ICON[kind];
    icon.title = kind === "gradient" ? "Has a gradient fill" : kind;
    const { name, text } = layerLabel(n);
    const label = document.createElement("span");
    label.className = "layer-label";
    label.textContent = name;
    row.append(icon, label);
    if (text) {
      const t = document.createElement("span");
      t.className = "layer-text";
      t.textContent = text;
      row.append(t);
    }
    if (state.tweaks.has(elementKeys.get(n))) {
      const dot = document.createElement("span");
      dot.className = "layer-dot";
      dot.title = "Has changes";
      row.append(dot);
    }
    row.addEventListener("mouseenter", () => (state.hovered = n));
    row.addEventListener("mouseleave", () => (state.hovered = null));
    row.addEventListener("click", () => select(n));
    // Drag a layer onto a sibling's row to reorder them.
    if (n.parentElement && n !== document.body) {
      row.draggable = true;
      row.addEventListener("dragstart", (e) => {
        state.layerDrag = n;
        row.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", "");
      });
      row.addEventListener("dragend", () => {
        state.layerDrag = null;
        row.classList.remove("dragging");
      });
      const side = (e) => (e.offsetY < row.offsetHeight / 2 ? "before" : "after");
      row.addEventListener("dragover", (e) => {
        const d = state.layerDrag;
        if (!d || d === n || d.parentElement !== n.parentElement) return;
        e.preventDefault();
        row.classList.toggle("drop-before", side(e) === "before");
        row.classList.toggle("drop-after", side(e) === "after");
      });
      row.addEventListener("dragleave", () => row.classList.remove("drop-before", "drop-after"));
      row.addEventListener("drop", (e) => {
        const d = state.layerDrag;
        row.classList.remove("drop-before", "drop-after");
        if (!d || d === n || d.parentElement !== n.parentElement) return;
        e.preventDefault();
        const list = kids(n.parentElement).filter((c) => c !== d);
        moveElement(d, list.indexOf(n) + (side(e) === "after" ? 1 : 0));
      });
    }
    return row;
  }

  function layersTree(el) {
    const wrap = document.createElement("div");
    wrap.className = "layers";
    const visible = (n) => n !== host && n.getClientRects().length > 0 && !/^(script|style|link|meta|noscript)$/i.test(n.tagName);
    // Expand the path from two levels up down to the selection, so neighbouring blocks show too.
    const path = [el];
    while (path.length < 3 && path[0].parentElement && path[0].parentElement !== document.body) path.unshift(path[0].parentElement);
    const root = path[0];
    let rows = 0;
    const walk = (n, depth) => {
      if (rows > 60) return;
      wrap.append(layerRow(n, depth, el));
      rows++;
      const isOnPath = path.includes(n) && n !== el;
      const kids = n === el || isOnPath ? [...n.children].filter(visible) : [];
      const limit = n === el ? 12 : 20;
      kids.slice(0, limit).forEach((k) => walk(k, depth + 1));
      if (kids.length > limit) {
        const more = document.createElement("div");
        more.className = "layer-more";
        more.style.paddingLeft = 6 + (depth + 1) * 12 + "px";
        more.textContent = `+${kids.length - limit} more`;
        wrap.append(more);
      }
    };
    walk(root, 0);
    requestAnimationFrame(() => wrap.querySelector(".layer-row.on")?.scrollIntoView({ block: "nearest" }));
    return wrap;
  }

  // Sections fold on a click of their title; which ones are folded is remembered.
  const FOLD_KEY = "ui-tweaks:folded";
  // Clean panel (the default): the selected layer's properties first, in a fixed order (Size, Position, Layout,
  // Spacing, Text, Fill & border, Shadow), a one-line Ask, and Discard all / Build. "All tools" shows the rest.
  const CLEAN_KEY = "ui-tweaks:all-tools";
  let cleanPanel = true;
  try { cleanPanel = localStorage.getItem(CLEAN_KEY) !== "1"; } catch {}
  let folded = new Set();
  try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || "[]")); } catch {}
  function section(title, ...children) {
    const sec = document.createElement("div");
    sec.className = "sec" + (folded.has(title) ? " collapsed" : "");
    const h = document.createElement("h4");
    const caret = Object.assign(document.createElement("span"), { className: "caret", textContent: folded.has(title) ? "▸" : "▾" });
    const name = Object.assign(document.createElement("span"), { className: "h-title", textContent: title });
    h.append(caret, name);
    h.addEventListener("click", (e) => {
      if (e.target.closest(".h-btn")) return;
      folded.has(title) ? folded.delete(title) : folded.add(title);
      try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch {}
      sec.classList.toggle("collapsed", folded.has(title));
      caret.textContent = folded.has(title) ? "▸" : "▾";
    });
    sec.dataset.sec = title.split(" ")[0].toLowerCase(); // for the clean panel's order
    sec.append(h, ...children.filter(Boolean));
    return sec;
  }
  // A small action at the right end of a section title.
  function sectionAction(sec, label, title, run) {
    const b = Object.assign(document.createElement("button"), { className: "h-btn", textContent: label, title });
    b.addEventListener("click", run);
    sec.querySelector("h4").append(b);
    return sec;
  }

  // ---------- layout helpers ----------
  function toggleAutoLayout(el) {
    const d = computed(el, "display");
    if (/flex|grid/.test(d)) {
      const own = state.tweaks.get(keyOf(el))?.changes.display;
      return setStyle(el, "display", own && !/flex|grid/.test(own.from) ? own.from : "block");
    }
    // Lay children out the way they already sit: side by side means a row.
    const shown = kids(el).filter((c) => c.getClientRects().length > 0);
    const tops = shown.map((c) => Math.round(c.getBoundingClientRect().top));
    const row = shown.length > 1 && new Set(tops).size === 1;
    setStyle(el, "display", "flex", true);
    setStyle(el, "flex-direction", row ? "row" : "column", true);
    render();
  }

  const AXIS_POS = (v) => (/^(normal|stretch|flex-start|start|left|baseline|self-start)$/.test(v) ? 0 : /center/.test(v) ? 1 : /^(flex-end|end|right|self-end)$/.test(v) ? 2 : -1);
  const POS_VALUE = ["flex-start", "center", "flex-end"];
  function alignPad(el) {
    const cs = getComputedStyle(el);
    // In a grid, justify-content is horizontal, like a flex row.
    const row = cs.display.includes("grid") || cs.flexDirection.startsWith("row");
    const spaced = /space/.test(cs.justifyContent);
    const main = AXIS_POS(cs.justifyContent), cross = /stretch|normal/.test(cs.alignItems) ? -1 : AXIS_POS(cs.alignItems);
    const pad = document.createElement("div");
    pad.className = "pad9";
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const b = document.createElement("button");
        const [m, x] = row ? [c, r] : [r, c];
        if ((spaced || main === m) && cross === x) b.classList.add("on");
        b.title = `${["Top", "Middle", "Bottom"][r]} ${["left", "center", "right"][c]}`;
        b.addEventListener("click", () => {
          if (!spaced) setStyle(el, "justify-content", POS_VALUE[m], true);
          setStyle(el, "align-items", POS_VALUE[x], true);
          render();
        });
        pad.append(b);
      }
    }
    return pad;
  }

  // Figma's resizing per axis: Fixed (a length), Hug (fit the content) or Fill (take the space).
  function sizeContext(el, axis) {
    const parent = el.parentElement;
    const pcs = parent ? getComputedStyle(parent) : null;
    const pFlex = !!pcs && pcs.display.includes("flex");
    const main = pFlex && (axis === "width") === pcs.flexDirection.startsWith("row");
    return { pcs, pFlex, main };
  }
  function sizeMode(el, axis) {
    const { pcs, pFlex, main } = sizeContext(el, axis);
    const cs = getComputedStyle(el);
    const authored = authoredValue(el, axis);
    if (/^(absolute|fixed)$/.test(cs.position) && !authored) return "hug";
    if (pFlex && main && parseFloat(cs.flexGrow) > 0) return "fill";
    if (/^-?[\d.]+(px|rem|em)$/.test(authored)) return "fixed";
    if (authored === "100%") return "fill";
    if (pFlex && !main && (!authored || authored === "auto")) {
      const self = cs.alignSelf === "auto" ? pcs.alignItems : cs.alignSelf;
      return /stretch|normal/.test(self) ? "fill" : "hug";
    }
    if (axis === "width" && !pFlex && !(pcs && pcs.display.includes("grid")) && /^(block|flex|grid|table|list-item)$/.test(cs.display) && (!authored || authored === "auto")) return "fill";
    return "hug";
  }
  function setSizeMode(el, axis, mode, { quiet = false, size } = {}) {
    const { pFlex, main } = sizeContext(el, axis);
    const now = Math.round(size ?? el.getBoundingClientRect()[axis]) + "px";
    const grow = parseFloat(computed(el, "flex-grow")) > 0;
    if (mode === "fixed") {
      setStyle(el, axis, now, true);
      if (pFlex && main) {
        // A fixed size only holds once the element stops growing into the free space.
        if (grow) setStyle(el, "flex-grow", "0", true);
        if (computed(el, "flex-basis") !== "auto") setStyle(el, "flex-basis", "auto", true);
        setStyle(el, "flex-shrink", "0", true);
      }
      if (pFlex && !main && computed(el, "align-self") === "stretch") setStyle(el, "align-self", "auto", true);
    } else if (mode === "hug") {
      if (pFlex && main) {
        if (grow) setStyle(el, "flex-grow", "0", true);
        setStyle(el, "flex-basis", "auto", true);
        setStyle(el, axis, "auto", true);
      } else if (pFlex) {
        setStyle(el, axis, "auto", true);
        setStyle(el, "align-self", "flex-start", true);
      } else setStyle(el, axis, axis === "width" ? "fit-content" : "auto", true);
    } else {
      if (pFlex && main) {
        setStyle(el, "flex-grow", "1", true);
        setStyle(el, "flex-basis", "0px", true);
        setStyle(el, `min-${axis}`, "0px", true);
      } else if (pFlex) {
        setStyle(el, axis, "auto", true);
        setStyle(el, "align-self", "stretch", true);
      } else setStyle(el, axis, "100%", true);
    }
    if (!quiet) render();
  }

  // The size an element would have as Hug and as Fill, measured by trying each for a moment.
  function measureModes(el, axis) {
    const props = [axis, "flex-grow", "flex-basis", "flex-shrink", "align-self", `min-${axis}`];
    const saved = props.map((p) => [p, el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]);
    const restore = () => saved.forEach(([p, v, pr]) => (v ? el.style.setProperty(p, v, pr) : el.style.removeProperty(p)));
    const { pFlex, main } = sizeContext(el, axis);
    const set = (p, v) => el.style.setProperty(p, v, "important");
    if (pFlex && main) { set("flex-grow", "0"); set("flex-basis", "auto"); set(axis, "auto"); }
    else if (pFlex) { set("align-self", "flex-start"); set(axis, "auto"); }
    else set(axis, axis === "width" ? "fit-content" : "auto");
    const hug = el.getBoundingClientRect()[axis];
    restore();
    if (pFlex && main) { set("flex-grow", "1"); set("flex-basis", "0px"); set(`min-${axis}`, "0px"); }
    else if (pFlex) { set("align-self", "stretch"); set(axis, "auto"); }
    else set(axis, "100%");
    const fill = el.getBoundingClientRect()[axis];
    restore();
    return { hug, fill };
  }
  function sizeControl(el, axis, label) {
    const box = document.createElement("div");
    const mode = sizeMode(el, axis);
    const seg = document.createElement("div");
    seg.className = "seg";
    for (const [m, text, title] of [["fixed", "Fixed", "A set length"], ["hug", "Hug", "Fit the content"], ["fill", "Fill", "Take the available space"]]) {
      const b = Object.assign(document.createElement("button"), { textContent: text, title: `${label}: ${title}` });
      if (m === mode) b.classList.add("on");
      b.addEventListener("click", () => setSizeMode(el, axis, m));
      seg.append(b);
    }
    box.append(numberField(el, axis, label === "Width" ? "W" : "H", { min: 0 }), seg);
    seg.style.marginTop = "4px";
    return box;
  }

  function lbl(text) {
    const d = document.createElement("div");
    d.className = "lbl";
    d.textContent = text;
    return d;
  }

  function grid(cls, ...children) {
    const d = document.createElement("div");
    d.className = cls;
    d.append(...children);
    return d;
  }

  function linkedGroup(el, group, labels, linkedLabel) {
    // One field for all four sides when they match, else four fields.
    const props = GROUPS[group];
    const values = props.map((p) => computed(el, p));
    const same = values.every((v) => v === values[0]);
    if (same && !state.expanded?.[group]) {
      const field = numberField(el, props[0], linkedLabel, { min: group === "margin" ? undefined : 0 });
      const input = field.querySelector("input");
      const applyAll = (val, quiet) => props.forEach((p) => setStyle(el, p, normalizeLength(val, p), quiet));
      input.addEventListener("change", (e) => {
        e.stopImmediatePropagation();
        applyAll(input.value);
      }, true);
      field.querySelector("label").addEventListener("pointerdown", () => {
        // Scrubbing the linked field moves all sides together.
        const watch = () => applyAll(input.value, true);
        const lab = field.querySelector("label");
        lab.addEventListener("pointermove", watch);
        lab.addEventListener("pointerup", () => lab.removeEventListener("pointermove", watch), { once: true });
      });
      const expand = document.createElement("button");
      expand.className = "icon";
      expand.textContent = "⊞";
      expand.title = "Edit each side";
      expand.addEventListener("click", () => {
        state.expanded = { ...(state.expanded || {}), [group]: true };
        renderPanel();
      });
      return grid("grid2", field, expand);
    }
    return grid("grid4", ...props.map((p, i) => numberField(el, p, labels[i], { min: group === "margin" ? undefined : 0 })));
  }

  // One side of the box-model diagram. Arrows step (Shift ×10); Alt applies the value to all four sides.
  function boxInput(el, group, side) {
    const props = GROUPS[group];
    const prop = props["trbl".indexOf(side)];
    const input = document.createElement("input");
    const tweak = state.tweaks.get(keyOf(el));
    if (tweak && tweak.changes[changeKey(prop)]) input.classList.add("changed");
    const show = () => {
      const p = parseNumber(computed(el, prop));
      return p && p.unit === "px" ? shortNumber(p.n) : computed(el, prop);
    };
    input.className += " " + side;
    input.value = show();
    input.spellcheck = false;
    input.title = `${prop}: ${computed(el, prop)}${group === "margin" ? " (auto allowed)" : ""}. Arrows step, Shift ×10, Alt sets all four sides.`;
    const commit = (val, all) => {
      const v = normalizeLength(val, prop);
      if (group === "padding" && /^-/.test(v)) return (input.value = show());
      for (const p of all ? props : [prop]) setStyle(el, p, v);
    };
    input.addEventListener("change", () => commit(input.value, false));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        if (e.altKey) commit(input.value, true);
        input.blur();
      }
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const p = parseNumber(input.value) || { n: 0, unit: "" };
        const next = p.n + (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
        commit(shortNumber(group === "padding" ? Math.max(0, next) : next) + (p.unit && p.unit !== "px" ? p.unit : ""), e.altKey);
      }
    });
    return input;
  }

  function boxModel(el) {
    const r = el.getBoundingClientRect();
    const outer = document.createElement("div");
    outer.className = "bm";
    const inner = document.createElement("div");
    inner.className = "bm pad";
    const center = document.createElement("div");
    center.className = "bm-c";
    center.textContent = `${shortNumber(r.width)} × ${shortNumber(r.height)}`;
    const tag = (t) => Object.assign(document.createElement("span"), { className: "bm-tag", textContent: t });
    inner.append(tag("padding"), center, ...[..."trbl"].map((s) => boxInput(el, "padding", s)));
    outer.append(tag("margin"), inner, ...[..."trbl"].map((s) => boxInput(el, "margin", s)));
    return outer;
  }

  function quickRow(...buttons) {
    const row = document.createElement("div");
    row.className = "quick";
    for (const [label, title, run] of buttons) {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", run);
      row.append(b);
    }
    return row;
  }

  // The box an absolute or fixed element is placed against.
  function containingBlock(el) {
    if (computed(el, "position") === "fixed") return { name: "the viewport", rect: { left: 0, top: 0, width: innerWidth, height: innerHeight } };
    const cb = el.offsetParent || document.body;
    const r = cb.getBoundingClientRect(), cs = getComputedStyle(cb);
    const bl = parseFloat(cs.borderLeftWidth) || 0, bt = parseFloat(cs.borderTopWidth) || 0;
    const name = cb === document.body || cb === document.documentElement ? "the page (no positioned ancestor)" : cb.tagName.toLowerCase() + (cb.classList[0] ? "." + cb.classList[0] : "");
    return { name, rect: { left: r.left + bl, top: r.top + bt, width: cb.clientWidth, height: cb.clientHeight } };
  }

  // Switching to absolute/fixed pins the element where it is now, at its current size.
  function setPosition(el, value) {
    if (value === computed(el, "position")) return;
    if (value === "absolute" || value === "fixed") {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      const ml = parseFloat(cs.marginLeft) || 0, mt = parseFloat(cs.marginTop) || 0;
      const base = value === "fixed" ? { left: 0, top: 0 } : containingBlock(el).rect;
      const w = shortNumber(r.width) + "px";
      setStyle(el, "position", value);
      setStyle(el, "left", shortNumber(r.left - base.left - ml) + "px");
      setStyle(el, "top", shortNumber(r.top - base.top - mt) + "px");
      setStyle(el, "right", "auto");
      setStyle(el, "bottom", "auto");
      if (computed(el, "width") !== w) setStyle(el, "width", w);
      // Auto margins (centering) collapse once it's out of the flow: correct for wherever it actually landed.
      const after = el.getBoundingClientRect();
      if (Math.abs(after.left - r.left) > 0.5) setStyle(el, "left", shortNumber(parseFloat(computed(el, "left")) + r.left - after.left) + "px");
      if (Math.abs(after.top - r.top) > 0.5) setStyle(el, "top", shortNumber(parseFloat(computed(el, "top")) + r.top - after.top) + "px");
    } else setStyle(el, "position", value);
  }

  // Pin to one edge or the center of the containing block, Figma constraint style.
  function alignInParent(el, edge) {
    const r = el.getBoundingClientRect();
    const horizontal = edge === "left" || edge === "right" || edge === "hcenter";
    const [a, b, size] = horizontal ? ["left", "right", r.width] : ["top", "bottom", r.height];
    if (edge === "hcenter" || edge === "vcenter") {
      setStyle(el, a, `calc(50% - ${shortNumber(size / 2)}px)`);
      setStyle(el, b, "auto");
    } else {
      setStyle(el, edge, "0px");
      setStyle(el, edge === a ? b : a, "auto");
    }
  }

  // ---------- the simple panel ----------
  // Dessn's right panel: Size, Position (only when it isn't in the flow), Layout, Padding, Typography,
  // Fill, Border & radius, Shadow, Appearance. Sections with nothing set fold to a header with ＋.
  const SHADOWS = [["none", "None"], ["0 1px 2px rgba(0,0,0,.12)", "S"], ["0 4px 12px rgba(0,0,0,.16)", "M"], ["0 12px 32px rgba(0,0,0,.22)", "L"]];
  function addable(title, add, hint) {
    const sec = section(title);
    sec.classList.add("addable");
    return sectionAction(sec, "＋", hint, add);
  }
  function cleanSections(el, cs, scroll) {
    scroll.append(section("Size", grid("size-row", sizeControl(el, "width", "Width"), sizeControl(el, "height", "Height"))));
    if (cs.position !== "static") scroll.append(positionSection(el));

    const isFlex = cs.display.includes("flex"), isGrid = cs.display.includes("grid");
    if (isFlex) {
      const row = cs.flexDirection.startsWith("row");
      const side = document.createElement("div");
      side.className = "align-side";
      side.append(segmented(el, "flex-direction", [["row", "→"], ["column", "↓"]]), numberField(el, row ? "column-gap" : "row-gap", "Gap", { min: 0 }));
      const r = document.createElement("div");
      r.className = "align-row row";
      r.append(alignPad(el), side);
      scroll.append(sectionAction(section("Layout", r), "−", "Back to normal flow (⇧A)", () => toggleAutoLayout(el)));
    } else if (isGrid) {
      scroll.append(section("Layout", grid("grid2", numberField(el, "row-gap", "↕", { min: 0 }), numberField(el, "column-gap", "↔", { min: 0 }))));
    } else if (kids(el).some((c) => c.getClientRects().length > 0) && !/^(inline|contents)$/.test(cs.display)) {
      scroll.append(addable("Layout", () => toggleAutoLayout(el), "Auto layout: the children in a row or column with a gap (⇧A)"));
    }

    const pad = GROUPS.padding.map((p) => parseFloat(cs.getPropertyValue(p)) || 0);
    if (pad.some(Boolean) || !/^inline$/.test(cs.display)) {
      // Horizontal and vertical, like a design tool; ⊞ for each side.
      const pairs = state.expanded?.padding || pad[0] !== pad[2] || pad[1] !== pad[3];
      scroll.append(section("Padding", pairs
        ? grid("grid4", ...GROUPS.padding.map((p, i) => numberField(el, p, "TRBL"[i], { min: 0 })))
        : grid("grid2", axisField(el, ["padding-left", "padding-right"], "↔"), axisField(el, ["padding-top", "padding-bottom"], "↕"))));
    }

    if ((el.innerText || "").trim()) {
      scroll.append(section("Typography",
        grid("grid2", numberField(el, "font-size", "Size", { min: 1 }), selectField(el, "font-weight", "Weight", ["300", "400", "500", "600", "700", "800"])),
        grid("grid2 row", numberField(el, "line-height", "Line", { step: 0.05, min: 0 }), numberField(el, "letter-spacing", "Letter", { step: 0.1 })),
        colorField(el, "color"),
        segmented(el, "text-align", [["left", "Left"], ["center", "Center"], ["right", "Right"]]),
      ));
    }
    const image = imageSection(el);
    if (image) scroll.append(image);

    // A solid fill is one colour line; a gradient keeps its controls (and the way back to solid).
    const fills = fillControls(el);
    const solid = fills[1] && fills[1].querySelector(".on") && fills[1].querySelector(".on").textContent === "Solid";
    scroll.append(section("Fill", ...(solid ? fills.slice(2) : fills.slice(1))));

    const bw = parseFloat(cs.borderTopWidth) || 0, radius = parseFloat(cs.borderTopLeftRadius) || 0;
    if (bw || radius) {
      scroll.append(section("Border & radius",
        linkedGroup(el, "border-radius", ["↖", "↗", "↘", "↙"], "◜"),
        grid("grid2 row", numberField(el, "border-top-width", "W", { min: 0 }), colorField(el, "border-top-color")),
      ));
    } else scroll.append(addable("Border & radius", () => { setStyle(el, "border-radius", "8px"); renderPanel(); }, "Round the corners (and set a border)"));

    const sh = computed(el, "box-shadow");
    if (sh && sh !== "none") scroll.append(section("Shadow", segmented(el, "box-shadow", SHADOWS)));
    else scroll.append(addable("Shadow", () => { setStyle(el, "box-shadow", SHADOWS[2][0]); renderPanel(); }, "Add a drop shadow"));

    scroll.append(section("Appearance", numberField(el, "opacity", "Opacity", { step: 0.05, min: 0 })));
  }
  // One field for two sides (left and right, or top and bottom).
  function axisField(el, props, label) {
    const field = numberField(el, props[0], label, { min: 0 });
    const input = field.querySelector("input");
    const both = (quiet) => props.forEach((p) => setStyle(el, p, normalizeLength(input.value, p), quiet));
    input.addEventListener("change", (e) => { e.stopImmediatePropagation(); both(); }, true);
    const lab = field.querySelector("label");
    if (lab) lab.addEventListener("pointerdown", () => {
      const watch = () => both(true);
      lab.addEventListener("pointermove", watch);
      lab.addEventListener("pointerup", () => lab.removeEventListener("pointermove", watch), { once: true });
    });
    return field;
  }

  function positionSection(el) {
    const pos = computed(el, "position");
    const seg = document.createElement("div");
    seg.className = "seg";
    for (const [value, label] of [["static", "Auto"], ["relative", "Relative"], ["absolute", "Absolute"], ["fixed", "Fixed"], ["sticky", "Sticky"]]) {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = value === "static" ? "position: static (in the flow)" : `position: ${value}` + (value === "absolute" || value === "fixed" ? " — keeps its current spot and size" : "");
      if (pos === value) b.classList.add("on");
      b.addEventListener("click", () => setPosition(el, value));
      seg.append(b);
    }
    const out = [seg];
    if (pos !== "static") {
      out.push(lbl(pos === "sticky" ? "Stick at" : "Offsets"));
      out.push(grid("grid4", ...["top", "right", "bottom", "left"].map((p, i) => numberField(el, p, "TRBL"[i]))));
      out.push(grid("grid2 row", numberField(el, "z-index", "Z", { step: 1 }), document.createElement("span")));
    }
    if (pos === "absolute" || pos === "fixed") {
      out.push(lbl("Align in parent"));
      out.push(quickRow(
        ["⇤", "Pin to the left edge", () => alignInParent(el, "left")],
        ["↔", "Center horizontally", () => alignInParent(el, "hcenter")],
        ["⇥", "Pin to the right edge", () => alignInParent(el, "right")],
        ["⤒", "Pin to the top edge", () => alignInParent(el, "top")],
        ["↕", "Center vertically", () => alignInParent(el, "vcenter")],
        ["⤓", "Pin to the bottom edge", () => alignInParent(el, "bottom")],
      ));
      const note = document.createElement("div");
      note.className = "cb-note";
      note.textContent = "Positioned against " + containingBlock(el).name;
      out.push(note);
    }
    return section("Position", ...out);
  }

  // Arrow keys on the page: move a positioned element by its offsets, a static one by its margins.
  let nudgeTimer = 0;
  function nudge(el, key, big) {
    const d = (big ? 10 : 1) * (key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1);
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    if (computed(el, "position") === "static") {
      const prop = horizontal ? "margin-left" : "margin-top";
      const now = parseNumber(computed(el, prop));
      if (!now || now.unit !== "px") return toast(`Can't nudge: ${prop} is ${computed(el, prop)}`);
      setStyle(el, prop, shortNumber(now.n + d) + "px", true);
    } else {
      const a = offsetAxes(el)[horizontal ? "h" : "v"];
      setStyle(el, a.prop, shortNumber(a.start + a.sign * d) + "px", true);
    }
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(renderPanel, 150);
  }

  // How many elements on the page the "Everywhere" rules of this element's changes reach.
  function reachCount(el) {
    const t = state.tweaks.get(keyOf(el));
    const seen = new Set();
    for (const c of Object.values((t && t.changes) || {})) {
      const r = !c.state && c.authoredIn && c.authoredIn[0];
      if (!r) continue;
      try { document.querySelectorAll(r.part || r.selector).forEach((n) => seen.add(n)); } catch {}
    }
    return seen.size || null;
  }

  // ---------- Breakpoints ----------
  // "Only at this width" becomes the project's own breakpoint (from its @media rules) when there is one.
  const breakpointCache = new Map(); // width -> { query, label } | null; undefined while loading
  function breakpointScope(width) {
    if (breakpointCache.has(width)) return breakpointCache.get(width);
    breakpointCache.set(width, undefined);
    fetch(API + "/breakpoints?width=" + width, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        breakpointCache.set(width, d.scope || null);
        if (state.isOpen) renderPanel();
      })
      .catch(() => breakpointCache.set(width, null));
    return undefined;
  }

  // ---------- Tokens on this element ----------
  // The tokens behind this element's styles, editable here: saving rewrites the token itself, so
  // everything that uses it changes (in the theme that applies to this element).
  const TOKEN_PROPS = ["color", "background-color", "background-image", "border-top-color", "border-color", "box-shadow", "padding-top", "padding-left", "gap", "row-gap", "column-gap", "border-top-left-radius", "border-radius", "font-size", "font-family", "font-weight", "line-height", "width", "height"];
  let tokenScan = null, tokenScanAt = 0, tokenScanning = null;
  function loadTokenScan() {
    if (tokenScan && Date.now() - tokenScanAt < 5000) return Promise.resolve(tokenScan);
    if (!tokenScanning) tokenScanning = fetch(API + "/tokens", { cache: "no-store" }).then((r) => r.json()).then((d) => (tokenScan = d, tokenScanAt = Date.now(), tokenScanning = null, d)).catch(() => (tokenScanning = null, null));
    return tokenScanning;
  }
  function tokensUsedBy(el) {
    const used = new Map(); // name -> props
    for (const p of TOKEN_PROPS) {
      const own = state.tweaks.get(keyOf(el));
      const rule = matchedRules(el, p)[0];
      const v = (own && own.changes[p] && own.changes[p].to) || el.style.getPropertyValue(p) || (rule && rule.value) || "";
      for (const m of String(v || "").matchAll(/var\(\s*(--[\w-]+)/g)) used.set(m[1], [...(used.get(m[1]) || []), p]);
    }
    return used;
  }
  // The declaration that gives the token its value here: the mode whose selector is the nearest ancestor.
  function declarationFor(token, el) {
    let best = null, bestDepth = Infinity;
    for (const [key, v] of Object.entries(token.values)) {
      const parts = key.split(" › ");
      const media = parts.filter((p) => p.startsWith("@media"));
      if (media.some((m) => { try { return !matchMedia(m.replace(/^@media\s*/, "")).matches; } catch { return false; } })) continue;
      const sel = parts[parts.length - 1];
      let n = null;
      // :root, html, :host and Tailwind v4's @theme all put tokens on the document root.
      if (/^@theme\b/.test(sel.trim()) || sel.split(",").some((p) => /^(:root|html|:host)$/.test(p.trim()))) n = document.documentElement;
      else try { n = el.closest(sel); } catch {}
      if (!n) continue;
      let depth = 0;
      for (let x = el; x && x !== n; x = x.parentElement) depth++;
      if (depth <= bestDepth) { best = { key, ...v }; bestDepth = depth; }
    }
    return best;
  }
  function tokensSection(el) {
    const used = tokensUsedBy(el);
    if (!used.size) return null;
    const box = document.createElement("div");
    box.append(lbl("Changes here apply everywhere the token is used"));
    const rows = document.createElement("div");
    box.append(rows);
    loadTokenScan().then((scan) => {
      if (!scan) return rows.append(lbl("Couldn't read the tokens"));
      for (const [name, props] of used) {
        const token = scan.tokens.find((t) => t.name === name) || null;
        const decl = token && declarationFor(token, el);
        const row = document.createElement("div");
        row.className = "prop-row";
        row.append(Object.assign(document.createElement("span"), { textContent: name, title: `${name}, used for ${props.join(", ")}${decl ? ` · ${decl.file}:${decl.line}` : ""}` }));
        if (!decl) {
          row.append(lbl("declared in a selector the kit can't edit"));
          rows.append(row);
          continue;
        }
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;gap:4px;align-items:center;min-width:0";
        const isColor = token.category === "color";
        if (isColor) {
          const sw = document.createElement("label");
          sw.className = "swatch";
          sw.style.margin = "0";
          const fill = document.createElement("i");
          fill.style.background = getComputedStyle(el).getPropertyValue(name) || decl.value;
          const pick = Object.assign(document.createElement("input"), { type: "color", value: toHex(fill.style.background || "#000") });
          pick.addEventListener("change", () => saveToken(name, decl, inNotation(decl.value, pick.value, alphaOf(getComputedStyle(el).getPropertyValue(name).trim() || decl.value))));
          sw.append(fill, pick);
          wrap.append(sw);
        }
        const input = Object.assign(document.createElement("input"), { value: decl.value, spellcheck: false, title: `Saved to ${decl.file}:${decl.line}` });
        input.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter") input.blur();
        });
        input.addEventListener("change", () => saveToken(name, decl, input.value.trim()));
        wrap.append(input);
        row.append(wrap);
        rows.append(row);
      }
    });
    return section("Tokens on this element", box);
  }
  // ---------- Off-token values ----------
  // Hand-written values on this element where the project has a token: the same value (swap it in)
  // or the nearest one of the same kind. "Use" sets the property to var(--token).
  const OFF_PROPS = [
    ["color", "color"], ["background-color", "color"], ["border-top-color", "color"],
    ["padding-top", "spacing"], ["padding-right", "spacing"], ["padding-bottom", "spacing"], ["padding-left", "spacing"],
    ["row-gap", "spacing"], ["column-gap", "spacing"],
    ["border-top-left-radius", "radius"], ["font-size", "type"],
  ];
  function tokenPx(v, el) {
    const t = String(v).trim();
    const n = parseFloat(t);
    if (isNaN(n) || !/^-?[\d.]+(px|rem|em)?$/.test(t)) return null;
    if (t.endsWith("rem")) return n * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    if (t.endsWith("em")) return n * (parseFloat(getComputedStyle(el).fontSize) || 16);
    return n;
  }
  function offTokens(el, scan) {
    const own = state.tweaks.get(keyOf(el));
    const cs = getComputedStyle(el);
    const found = new Map(); // `${cat}|${value}` -> { props, value, exact, token, tokenValue }
    for (const [prop, cat] of OFF_PROPS) {
      const rule = matchedRules(el, prop)[0];
      const authored = (own && own.changes[prop] && own.changes[prop].to) || el.style.getPropertyValue(prop) || (rule && rule.value) || "";
      if (!authored || /var\(|inherit|initial|unset|currentcolor|transparent|auto|none/i.test(authored)) continue;
      if (prop === "border-top-color" && !(parseFloat(cs.borderTopWidth) > 0)) continue; // no border to see
      const value = cs.getPropertyValue(prop).trim();
      const candidates = scan.tokens.filter((t) => t.category === cat).map((t) => ({ name: t.name, value: cs.getPropertyValue(t.name).trim() })).filter((t) => t.value);
      let best = null;
      if (cat === "color") {
        const c = rgbaOf(value);
        if (!c || c.a === 0) continue;
        for (const t of candidates) {
          const d = rgbaOf(t.value);
          if (!d) continue;
          const dist = Math.hypot(c.r - d.r, c.g - d.g, c.b - d.b) + Math.abs(c.a - d.a) * 255;
          if (!best || dist < best.dist) best = { ...t, dist };
        }
        if (!best || best.dist > 20) continue;
        best.exact = best.dist < 2;
      } else {
        const px = parseFloat(value);
        if (!px) continue;
        for (const t of candidates) {
          const tp = tokenPx(t.value, el);
          if (tp === null) continue;
          const dist = Math.abs(tp - px);
          if (!best || dist < best.dist) best = { ...t, dist };
        }
        if (!best || best.dist > Math.max(4, px * 0.25)) continue;
        best.exact = best.dist < 0.5;
      }
      const key = `${cat}|${value}|${best.name}`;
      const entry = found.get(key) || { props: [], value: cat === "color" ? prettyColor(value) : value, exact: best.exact, token: best.name, tokenValue: best.value };
      entry.props.push(prop);
      found.set(key, entry);
    }
    return [...found.values()];
  }
  function offTokenSection(el) {
    const box = document.createElement("div");
    const sec = section("Off-token values", box);
    sec.style.display = "none";
    loadTokenScan().then((scan) => {
      if (!scan || !scan.tokens || !scan.tokens.length || !el.isConnected) return;
      const list = offTokens(el, scan);
      if (!list.length) return;
      sec.style.display = "";
      box.append(lbl("Hand-written values a token could hold"));
      for (const o of list) {
        const row = document.createElement("div");
        row.className = "prop-row off-token";
        const name = o.props.length > 1 && o.props.every((p) => p.startsWith("padding")) ? "padding" : o.props.join(", ");
        row.append(Object.assign(document.createElement("span"), { textContent: `${name} ${o.value}`, title: o.props.join(", ") }));
        const use = Object.assign(document.createElement("button"), {
          className: "btn ghost",
          textContent: o.exact ? `Use ${o.token}` : `≈ ${o.token}`,
          title: o.exact ? `${o.token} is the same value: use the token instead` : `Nearest token: ${o.token} (${o.tokenValue}); using it changes the value`,
        });
        use.addEventListener("click", () => {
          state.dragStamp = ++stampCounter;
          for (const p of o.props) setStyle(el, p, `var(${o.token})`, true);
          state.dragStamp = 0;
          renderPanel();
          toast(`${name} now uses ${o.token}`);
        });
        row.append(use);
        box.append(row);
      }
    });
    return sec;
  }
  async function saveToken(name, decl, to) {
    if (!to || to === decl.value) return;
    try {
      const res = await fetch(API + "/tokens", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, file: decl.file, line: decl.line, from: decl.value, to }) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      tokenScanAt = 0;
      toast(`${name} → ${to}: changed everywhere it's used. Undo apply puts it back.`);
      setTimeout(render, 600);
    } catch (error) {
      toast(`Not saved: ${error.message}`);
    }
  }
  // A picked colour in the token's own notation (oklch stays oklch).
  function inNotation(original, hex, alpha) {
    const o = String(original).trim().toLowerCase();
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    if (o.startsWith("oklch")) {
      const lin = (u) => ((u /= 255) <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
      const [R, G, B] = [r, g, b].map(lin);
      const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B), m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B), s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
      const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, Bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
      const C = Math.hypot(A, Bb);
      let H = (Math.atan2(Bb, A) * 180) / Math.PI;
      if (H < 0) H += 360;
      const f = (n, d) => +n.toFixed(d);
      return `oklch(${f(L * 100, 1)}% ${f(C, 3)} ${f(C < 0.002 ? 0 : H, 1)}${alpha < 1 ? ` / ${f(alpha, 2)}` : ""})`;
    }
    if (o.startsWith("rgb")) return alpha < 1 ? `rgba(${r}, ${g}, ${b}, ${+alpha.toFixed(2)})` : `rgb(${r}, ${g}, ${b})`;
    return alpha < 1 ? hex + Math.round(alpha * 255).toString(16).padStart(2, "0") : hex;
  }

  // ---------- Insert ----------
  function insertSection() {
    const basics = document.createElement("div");
    basics.className = "ins-grid";
    for (const [key, b] of Object.entries(BASICS)) {
      const btn = Object.assign(document.createElement("button"), { textContent: b.label, title: `Insert a ${b.label.toLowerCase()}: then click where it goes` });
      if (state.placing && state.placing.basic === key) btn.classList.add("on");
      btn.addEventListener("click", () => armInsert({ label: b.label.toLowerCase(), basic: key }));
      basics.append(btn);
    }
    const list = document.createElement("div");
    list.className = "ins-list";
    const comps = pageComponents();
    for (const c of comps) {
      const btn = document.createElement("button");
      btn.title = `Insert a <${c.name}> like the one at ${c.usedAt || "?"}: then click where it goes`;
      btn.append(Object.assign(document.createElement("b"), { textContent: c.name }), Object.assign(document.createElement("span"), { textContent: c.count > 1 ? `×${c.count}` : "" }));
      if (state.placing && state.placing.component && state.placing.component.name === c.name) btn.classList.add("on");
      btn.addEventListener("click", () => armInsert({ label: c.name, component: c }));
      list.append(btn);
    }
    const hint = lbl(state.placing ? `Click on the page where the ${state.placing.label} goes. Over empty space it goes inside; over an element, beside it. Shift: one level up. Esc cancels.` : "Pick one, then click where it goes on the page");
    return section("Insert", hint, basics, lbl(comps.length ? "Components on this page" : "No React components found on this page"), list);
  }

  // ---------- Component props ----------
  function componentInstance(el) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    const fiber = key && el[key];
    const owner = fiber && fiber.return;
    const type = owner && owner.type;
    if (!type || typeof type === "string" || owner.child !== fiber) return null;
    const name = type.displayName || type.name || (type.render && (type.render.displayName || type.render.name));
    if (!name || /^[a-z_]/.test(name)) return null;
    const usedAt = sourceOf(owner);
    return { name, usedAt, props: owner.memoizedProps || {} };
  }

  function setProp(el, inst, name, from, to) {
    const tweak = tweakFor(el);
    recordUndo({ el, key: tweak.key, propsKey: name, before: tweak.props && tweak.props[name] ? { ...tweak.props[name] } : null });
    if (tweak.batchId) withdraw(tweak.batchId);
    tweak.props = { ...(tweak.props || {}) };
    const original = tweak.props[name] ? tweak.props[name].from : from;
    if (to === original) delete tweak.props[name];
    else tweak.props[name] = { from: original, to };
    tweak.component = { name: inst.name, usedAt: inst.usedAt };
    cleanup(tweak);
    persist();
    render();
  }

  function componentSection(el) {
    const inst = componentInstance(el);
    if (!inst) return null;
    const tweak = state.tweaks.get(keyOf(el));
    const rows = [];
    for (const [name, raw] of Object.entries(inst.props)) {
      if (rows.length >= 14 || name === "key" || name === "ref") continue;
      const value = tweak && tweak.props && tweak.props[name] ? tweak.props[name].to : raw;
      if (!["string", "number", "boolean"].includes(typeof raw)) continue;
      const row = document.createElement("div");
      row.className = "prop-row" + (tweak && tweak.props && tweak.props[name] ? " changed" : "");
      row.append(Object.assign(document.createElement("span"), { textContent: name, title: name }));
      if (typeof raw === "boolean") {
        const seg = document.createElement("div");
        seg.className = "seg";
        for (const v of [true, false]) {
          const b = Object.assign(document.createElement("button"), { textContent: String(v) });
          if (value === v) b.classList.add("on");
          b.addEventListener("click", () => setProp(el, inst, name, raw, v));
          seg.append(b);
        }
        row.append(seg);
      } else {
        const input = Object.assign(document.createElement("input"), { value: String(value), spellcheck: false });
        input.addEventListener("keydown", (e) => {
          e.stopPropagation();
          if (e.key === "Enter") input.blur();
        });
        input.addEventListener("change", () => setProp(el, inst, name, raw, typeof raw === "number" && input.value.trim() !== "" && !isNaN(+input.value) ? +input.value : input.value));
        row.append(input);
      }
      rows.push(row);
    }
    const sub = lbl(inst.usedAt ? `Used at ${inst.usedAt}. Prop changes apply when you send.` : "Prop changes apply when you send.");
    return section(`Component · ${inst.name}`, sub, ...(rows.length ? rows : [lbl("No simple props to edit.")]));
  }

  // ---------- Ask Claude ----------
  // The element's subtree with the styles that shape it, for the variations agent.
  const CONTEXT_PROPS = ["display", "flex-direction", "gap", "justify-content", "align-items", "padding", "margin", "width", "height", "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "color", "background-color", "background-image", "border", "border-radius", "box-shadow", "opacity", "text-align"];
  function subtreeContext(el, { screen = false } = {}) {
    const nodes = [];
    const walk = (n, target, depth) => {
      if (nodes.length >= (screen ? 60 : 24) || n === host) return;
      const cs = getComputedStyle(n);
      const styles = {};
      for (const p of CONTEXT_PROPS) {
        const v = cs.getPropertyValue(p).trim();
        if (v && !/^(normal|none|auto|0px|rgba\(0, 0, 0, 0\)|0px none.*|static)$/.test(v)) styles[p] = v.length > 120 ? v.slice(0, 117) + "..." : v;
      }
      const own = [...n.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent.trim()).join(" ").trim();
      nodes.push({ target, tag: n.tagName.toLowerCase(), classes: [...n.classList].slice(0, 4), text: own.slice(0, 40) || undefined, styles });
      if (depth >= (screen ? 5 : 3)) return;
      [...n.children].forEach((c, i) => c.getClientRects().length && walk(c, `${target} > :nth-child(${i + 1})`, depth + 1));
    };
    walk(el, ":scope", 0);
    const t = designTokens();
    const markup = elementMarkup(el, screen ? 40000 : 12000);
    const jsx = describe(el).react;
    return {
      width: innerWidth,
      nodes,
      tokens: [...t.colors.slice(0, 40), ...t.lengths.slice(0, 30)].map((x) => `${x.name}: ${x.value}`),
      files: jsx && jsx.jsxSource ? [jsx.jsxSource.replace(/:\d+$/, "")] : [],
      ...(markup ? { html: markup } : {}),
    };
  }
  // The element's markup for layout variations: the kit's own attributes out, long values and icons shortened.
  function elementMarkup(el, max = 12000) {
    const clone = el.cloneNode(true);
    for (const n of [clone, ...clone.querySelectorAll("*")]) {
      for (const a of [...n.attributes]) {
        if (/^data-(uit|ui-tweak)/.test(a.name)) n.removeAttribute(a.name);
        else if (a.value.length > 300) n.setAttribute(a.name, a.value.slice(0, 120) + "…");
      }
      if (n.tagName && n.tagName.toLowerCase() === "svg" && n.innerHTML.length > 400) n.innerHTML = "<!-- icon -->";
    }
    const html = clone.outerHTML;
    return html.length <= max ? html : null;
  }
  // A layout variation's markup as a node, with anything that could run taken out (the mod cleans it too).
  function safeMarkup(html, doc = document) {
    const parsed = new DOMParser().parseFromString("<body>" + html, "text/html");
    for (const n of parsed.querySelectorAll("script, style, iframe, object, embed, link, meta, base, form, noscript, template")) n.remove();
    for (const n of parsed.body.querySelectorAll("*")) {
      for (const a of [...n.attributes]) if (/^on/i.test(a.name) || (/^(href|src|action|formaction|xlink:href)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
    }
    const first = parsed.body.firstElementChild;
    return first ? doc.importNode(first, true) : null;
  }
  // Using a layout variation: it changes the markup, so Claude builds it in the component.
  function buildLayoutAsk(v, el) {
    if (v.state) return `Add the missing “${v.name}” state to this element's component: when ${v.when || `it is ${v.state}`}, render it like this target markup from a live preview (built from the existing classes and tokens):\n${v.html}\nWire it to the component's real data and status (add the condition, or the loading/error status it needs, where the data comes from). Keep the current look for every other state, and don't hardcode the copy if the component takes it from data.`;
    const changes = (v.changes || []).map((c) => `${c.target} { ${c.prop}: ${c.value} }`).join("; ");
    return `Rebuild this element to match the layout variation “${v.name}”${v.why ? ` (${v.why})` : ""}. Make it real in the component: keep its data, props, handlers and existing components (don't hardcode content that comes from data), and match this target markup from a live preview:\n${v.html}${changes ? `\nPlus these styles: ${changes}` : ""}`;
  }

  // The screen exactly as it is now, as a static page, for the studio's Explore board: screens reached by
  // clicking around (same URL, different state) can't be loaded fresh. Scripts are left out, styles kept
  // (including ones added through the CSSOM, which aren't in the markup), the element is marked.
  function snapshotHtml(el) {
    el.setAttribute("data-uit-target", "");
    // Typed values live in properties, not attributes: copy them over so the snapshot shows them.
    const fields = [...document.querySelectorAll("input, textarea, select")];
    const saved = fields.map((f) => [f, f.getAttribute("value"), f.getAttribute("checked")]);
    for (const f of fields) {
      if (f.type === "checkbox" || f.type === "radio") f.checked ? f.setAttribute("checked", "") : f.removeAttribute("checked");
      else if (f.tagName !== "SELECT" && f.type !== "file" && f.type !== "password") f.setAttribute("value", f.value);
    }
    // Videos become their current frame: a snapshot is a picture, and a playing video in every card is heavy.
    const vids = [...document.querySelectorAll("video")].map((v) => videoFrame(v));
    const clone = document.documentElement.cloneNode(true);
    el.removeAttribute("data-uit-target");
    [...clone.querySelectorAll("video")].forEach((v, i) => {
      const img = document.createElement("img");
      if (vids[i]) img.src = vids[i];
      for (const a of ["class", "style", "width", "height"]) if (v.getAttribute(a) != null) img.setAttribute(a, v.getAttribute(a));
      v.replaceWith(img);
    });
    for (const [f, v, c] of saved) { v === null ? f.removeAttribute("value") : f.setAttribute("value", v); if (f.type === "checkbox" || f.type === "radio") c === null ? f.removeAttribute("checked") : f.setAttribute("checked", c); }
    // A select shows its chosen option in a snapshot only when that option carries the selected attribute:
    // set on the copy (the live page's selects are left as they are).
    const liveSelects = [...document.querySelectorAll("select")], copySelects = [...clone.querySelectorAll("select")];
    if (liveSelects.length === copySelects.length) liveSelects.forEach((sel, i) => [...copySelects[i].options].forEach((o, j) => (sel.options[j] && sel.options[j].selected ? o.setAttribute("selected", "") : o.removeAttribute("selected"))));
    for (const n of clone.querySelectorAll("script, noscript, ui-tweaks-overlay, iframe")) n.remove();
    const head = clone.querySelector("head") || clone;
    const extra = [];
    for (const sheet of document.styleSheets) {
      try {
        const node = sheet.ownerNode;
        if (node && node.tagName === "STYLE" && !node.textContent.trim() && sheet.cssRules.length) extra.push([...sheet.cssRules].map((r) => r.cssText).join("\n"));
      } catch {}
    }
    if (extra.length) head.insertAdjacentHTML("beforeend", "<style>" + extra.join("\n").replace(/<\/style/gi, "<\\/style") + "</style>");
    head.insertAdjacentHTML("afterbegin", '<base href="' + location.href.replace(/"/g, "&quot;") + '">');
    return "<!doctype html>\n" + clone.outerHTML;
  }

  // The element that is the screen: from the body down, while one child covers most of the viewport.
  function screenRoot() {
    const area = (n) => { const r = n.getBoundingClientRect(); return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)); };
    const full = innerWidth * innerHeight;
    let n = document.body, best = null;
    for (let depth = 0; depth < 8 && n; depth++) {
      const kids = [...n.children].filter((c) => !isOwn(c) && !/^(script|style|link|template|noscript)$/i.test(c.tagName) && shownEl(c)).map((c) => [c, area(c)]).sort((a, b) => b[1] - a[1]);
      if (!kids.length || kids[0][1] < full * 0.6) break;
      // Two big children (a sidebar and a main area): this element is the screen.
      if (kids[1] && kids[1][1] > full * 0.25) break;
      n = kids[0][0];
      best = n;
    }
    return best;
  }
  async function ask(kind, el, instruction, opts = {}) {
    try {
      const refs = (state.askRefs || []).map((r) => r.path);
      const body = { kind, instruction, refs, element: el ? describe(el) : null, page: { url: here(), path: location.pathname }, context: kind === "variations" && el ? subtreeContext(el, opts) : null, count: 2, ...(opts.screen ? { scope: "screen" } : {}), ...(state.askSkills && state.askSkills.length ? { skills: state.askSkills } : {}) };
      const res = await fetch(API + "/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      // In the studio, variations open on the Explore board, each shown live and cropped to the element.
      const board = kind === "variations" && el && STUDIO && STUDIO.__studio && STUDIO.__studio.explore;
      if (board) {
        const d = describe(el);
        // The board shows the screen as it is now (a snapshot); without one it falls back to a fresh load.
        let snapshot = null;
        try {
          const snap = await fetch(API + "/snapshots", { method: "POST", headers: { "Content-Type": "text/html" }, body: snapshotHtml(el) });
          if (snap.ok) snapshot = (await snap.json()).url;
        } catch {}
        STUDIO.__studio.explore({ askId: out.ask.id, instruction, snapshot, refs: state.askRefs || [], skills: body.skills, scope: body.scope, selector: body.element.selector, label: opts.screen ? "Whole screen" : (d.react && d.react.components && d.react.components[0] ? d.react.components[0].name + " · " : "") + (d.classes[0] ? "." + d.classes[0] : d.tag), element: body.element, page: body.page, context: body.context, url: here() });
      } else {
        state.asks = [...(state.asks || []), { id: out.ask.id, kind, instruction, status: "waiting", page: here(), selector: body.element && body.element.selector }];
      }
      if (kind === "edit") state.askDraft = "";
      toast(kind === "states" ? "Sent to Claude: it renders every state of the component on a throwaway page, then adds them to your screens." : kind === "edit" ? "Sent to Claude. It edits the code in the background." : board ? "Claude is sketching variations on the Explore board…" : "Claude is sketching variations…");
      render();
    } catch (error) {
      toast("Couldn't reach the tweaks server (" + error.message + ")");
    }
  }

  // ---------- send to Paper ----------
  // The element (or the whole screen) as Paper-ready HTML: every style inline from what the browser computed,
  // no classes or scripts, block flows turned into flex columns, fixed things placed absolutely. The dev
  // server saves it and Claude Code writes it into the open Paper file with Paper's own tools.
  const PAPER_TEXT = ["color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-transform", "text-decoration-line", "white-space"];
  const PAPER_BOX = {
    "flex-direction": "row", "flex-wrap": "nowrap", "justify-content": "normal", "align-items": "normal", "align-self": "auto", "align-content": "normal",
    "row-gap": "normal", "column-gap": "normal", "flex-grow": "0", "flex-shrink": "1", "flex-basis": "auto",
    "padding-top": "0px", "padding-right": "0px", "padding-bottom": "0px", "padding-left": "0px",
    "margin-top": "0px", "margin-right": "0px", "margin-bottom": "0px", "margin-left": "0px",
    "background-color": "rgba(0, 0, 0, 0)", "background-image": "none", "box-shadow": "none", "opacity": "1",
    "backdrop-filter": "none", "filter": "none", "overflow-x": "visible", "overflow-y": "visible", "z-index": "auto", "object-fit": "fill",
  };
  const PAPER_TEXT_DEFAULT = { "font-style": "normal", "line-height": "normal", "letter-spacing": "normal", "text-align": "start", "text-transform": "none", "text-decoration-line": "none", "white-space": "normal" };
  // A video's current frame (or its poster) as an image.
  function videoFrame(v) {
    try {
      if (v.readyState >= 2 && v.videoWidth) {
        const c = document.createElement("canvas");
        const scale = Math.min(1, 1600 / v.videoWidth);
        c.width = Math.round(v.videoWidth * scale);
        c.height = Math.round(v.videoHeight * scale);
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        return c.toDataURL("image/jpeg", 0.85);
      }
    } catch {}
    return v.poster || "";
  }
  // How tall the element's own text runs are (two lines or more means its width decides the wrapping).
  function textHeight(el) {
    const range = document.createRange();
    let top = Infinity, bottom = -Infinity;
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.textContent.trim()) continue;
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
    return bottom > top ? bottom - top : 0;
  }
  // Layer names: a component's name on its root element, else the first class (or id), made readable.
  function paperName(el) {
    const compOf = (n) => { const r = n && n !== document.body ? reactInfo(n) : null; return (r && r.components && r.components[0] && r.components[0].name) || ""; };
    const comp = compOf(el);
    if (comp && comp !== compOf(el.parentElement)) return comp;
    const raw = (el.classList[0] || el.id || "").replace(/[-_]+/g, " ").trim();
    return raw ? raw[0].toUpperCase() + raw.slice(1) : "";
  }
  function paperHtml(root) {
    const rootBox = root.getBoundingClientRect();
    const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const abs = (u) => { try { return new URL(u, location.href).href; } catch { return u; } };
    const px = (n) => Math.round(n * 100) / 100 + "px";
    const nameOf = paperName;
    let count = 0;
    const placed = (n) => { const p = getComputedStyle(n).position; return p === "absolute" || p === "fixed"; };
    // Absolute things are placed against their parent's padding box (the parent is made relative).
    const offset = (box, el) => {
      const parent = el.parentElement, pb = parent.getBoundingClientRect(), pcs = getComputedStyle(parent);
      return `left:${px(box.left - pb.left - parseFloat(pcs.borderLeftWidth))};top:${px(box.top - pb.top - parseFloat(pcs.borderTopWidth))}`;
    };
    const walk = (el, parentCs, depth) => {
      if (isOwn(el) || /^(script|style|link|template|noscript|meta|head|title|iframe|object|embed)$/i.test(el.tagName)) return "";
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return "";
      if (++count > 4000 || depth > 40) return "";
      const tag = el.tagName.toLowerCase();
      const box = el.getBoundingClientRect();
      const st = [];
      const set = (p, v) => st.push(p + ":" + v);
      // An icon: kept as SVG, its currentColor resolved.
      if (tag === "svg") {
        const clone = el.cloneNode(true);
        for (const n of [clone, ...clone.querySelectorAll("*")]) for (const a of [...n.attributes]) if (/^(data-|class$|style$|on)/i.test(a.name)) n.removeAttribute(a.name);
        clone.setAttribute("width", Math.round(box.width));
        clone.setAttribute("height", Math.round(box.height));
        const color = cs.color;
        let svg = clone.outerHTML.replace(/currentColor/g, color);
        if (cs.fill && cs.fill !== "none" && !clone.getAttribute("fill")) svg = svg.replace(/^<svg/, `<svg fill="${cs.fill.replace(/currentcolor/i, color)}"`);
        if (placed(el) && el !== root) svg = svg.replace(/^<svg/, `<svg style="position:absolute;${offset(box, el)}"`);
        return svg;
      }
      // Layout: flex stays flex; a block flow becomes a flex column; inline things become text spans.
      const flexish = /flex/.test(cs.display);
      const inline = /^inline(?!-(flex|grid|block))/.test(cs.display) && el !== root;
      const textOnly = [...el.childNodes].every((n) => n.nodeType === 3 || (n.nodeType === 1 && /^inline(?!-(flex|grid|block))/.test(getComputedStyle(n).display)) || n.nodeType === 8);
      const grid = /grid/.test(cs.display);
      if (flexish) set("display", "flex");
      else if (grid) {
        // A grid becomes flex: one row stays a row; more rows wrap. Its children keep their cell widths.
        const tops = new Set([...el.children].filter((c) => !placed(c)).map((c) => Math.round(c.getBoundingClientRect().top)));
        set("display", "flex");
        if (tops.size > 1) set("flex-wrap", "wrap");
        if (cs.alignItems !== "normal") set("align-items", cs.alignItems);
        if (cs.justifyContent !== "normal") set("justify-content", cs.justifyContent);
        // place-items: centre: the cells' own centring, as the flex row's.
        else if (/center/.test(cs.justifyItems) && tops.size <= 1) set("justify-content", "center");
      }
      else if (!inline && !textOnly && tag !== "img") { set("display", "flex"); set("flex-direction", "column"); }
      for (const [p, d] of Object.entries(PAPER_BOX)) {
        const v = cs.getPropertyValue(p);
        if (!v || v === d) continue;
        // Pairs that agree go out as one: gap, overflow.
        if (p === "column-gap" && v === cs.rowGap) continue;
        if (p === "overflow-y" && v === cs.overflowX) continue;
        if (p === "row-gap" && v === cs.columnGap && (flexish || /grid/.test(cs.display))) { set("gap", v); continue; }
        if (p === "overflow-x" && v === cs.overflowY) { set("overflow", v); continue; }
        if ((p === "flex-direction" || p === "flex-wrap" || p === "justify-content" || p === "align-items" || p === "align-content") && !flexish) continue;
        if ((p === "row-gap" || p === "column-gap") && !flexish && !grid) continue;
        if (p.startsWith("margin") && inline) continue;
        set(p, v);
      }
      // A block flow's spacing: equal gaps between its children become the column's gap.
      if (!flexish && !/grid/.test(cs.display) && !textOnly) {
        const kids = [...el.children].filter((c) => !isOwn(c) && getComputedStyle(c).display !== "none" && !/absolute|fixed/.test(getComputedStyle(c).position));
        const gaps = kids.slice(1).map((c, i) => Math.round(c.getBoundingClientRect().top - kids[i].getBoundingClientRect().bottom));
        if (gaps.length && gaps.every((g) => g === gaps[0]) && gaps[0] > 0) set("gap", gaps[0] + "px");
        set("align-items", "stretch");
      }
      // Borders and corners, short when all sides agree.
      const sides = ["top", "right", "bottom", "left"].map((s) => [cs.getPropertyValue(`border-${s}-width`), cs.getPropertyValue(`border-${s}-style`), cs.getPropertyValue(`border-${s}-color`)]);
      if (sides.every((s) => s.join() === sides[0].join())) { if (sides[0][1] !== "none" && parseFloat(sides[0][0])) set("border", sides[0].join(" ")); }
      else ["top", "right", "bottom", "left"].forEach((s, i) => { if (sides[i][1] !== "none" && parseFloat(sides[i][0])) set(`border-${s}`, sides[i].join(" ")); });
      const corners = ["top-left", "top-right", "bottom-right", "bottom-left"].map((c) => cs.getPropertyValue(`border-${c}-radius`));
      if (corners.some((c) => parseFloat(c))) set("border-radius", corners.every((c) => c === corners[0]) ? corners[0] : corners.join(" "));
      if (cs.backgroundImage !== "none") {
        // Layered backgrounds list each value per layer: left out when every layer has the default.
        const allAre = (v, d) => v.split(/,(?![^(]*\))/).every((x) => x.trim() === d);
        if (!allAre(cs.backgroundSize, "auto")) set("background-size", cs.backgroundSize);
        if (!allAre(cs.backgroundPosition, "0% 0%")) set("background-position", cs.backgroundPosition);
        if (!allAre(cs.backgroundRepeat, "repeat")) set("background-repeat", cs.backgroundRepeat);
      }
      // Placement: absolute and fixed things placed against the captured root.
      const absolute = placed(el) && el !== root;
      if (absolute) { set("position", "absolute"); st.push(offset(box, el)); }
      else if (el === root || cs.position === "relative" || cs.position === "sticky" || [...el.children].some(placed)) set("position", "relative");
      // Sizes: the root, media and decorative boxes keep theirs; so does wrapping text and anything placed absolutely.
      const media = tag === "img" || tag === "video" || tag === "canvas" || tag === "picture";
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
      const empty = !el.children.length && !hasText;
      const inGrid = parentCs && /grid/.test(parentCs.display) && !absolute;
      if (el === root || media || empty || absolute) { set("width", px(box.width)); set("height", px(box.height)); }
      else if (inGrid) { set("width", px(box.width)); set("height", px(box.height)); }
      else if (hasText && !inline && textHeight(el) > (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2) * 1.6 && box.height <= textHeight(el) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2) set("width", px(box.width));
      else if (!inline && parentCs) {
        // Wider than its content and not just stretched to the parent: the width is part of the design
        // (a full-width button in a centred column, a sidebar in a row).
        const range = document.createRange();
        range.selectNodeContents(el);
        const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
        const hug = range.getBoundingClientRect().width + pad;
        const parent = el.parentElement.getBoundingClientRect();
        const pcs = parentCs;
        const inner = parent.width - parseFloat(pcs.paddingLeft) - parseFloat(pcs.paddingRight) - parseFloat(pcs.borderLeftWidth) - parseFloat(pcs.borderRightWidth);
        const parentColumn = !/flex|grid/.test(pcs.display) || /column/.test(pcs.flexDirection);
        const stretched = parentColumn && Math.abs(box.width - inner) < 1 && (!/flex/.test(pcs.display) || /normal|stretch/.test(cs.alignSelf === "auto" ? pcs.alignItems : cs.alignSelf));
        const grows = !parentColumn && parseFloat(cs.flexGrow) > 0;
        // Children that grow along a row fill whatever width it has, so the width isn't its content's.
        const rowFills = /flex/.test(cs.display) && !/column/.test(cs.flexDirection) && [...el.children].some((c) => parseFloat(getComputedStyle(c).flexGrow) > 0);
        if ((box.width > hug + 2 || rowFills) && !stretched && !grows) set("width", px(box.width));
        // Taller than its content (a min-height, a fixed height), unless a row stretches it or it grows in a column.
        const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        const hugY = range.getBoundingClientRect().height + padY;
        const inRow = /flex/.test(pcs.display) && /row/.test(pcs.flexDirection);
        const stretchedY = inRow && /normal|stretch/.test(cs.alignSelf === "auto" ? pcs.alignItems : cs.alignSelf);
        const growsY = parentColumn && /flex/.test(pcs.display) && parseFloat(cs.flexGrow) > 0;
        if (box.height > hugY + 2 && !stretchedY && !growsY) set("height", px(box.height));
        // A narrower child of a block flow (which becomes a stretching column) that sat centred.
        if (!/flex|grid/.test(pcs.display) && box.width < inner - 1) {
          const left = box.left - parent.left - parseFloat(pcs.paddingLeft) - parseFloat(pcs.borderLeftWidth);
          if (Math.abs(left - (inner - box.width - left)) < 2) set("align-self", "center");
          else if (left > 1) set("align-self", "flex-end");
          else set("align-self", "flex-start");
        }
      }
      // Text styles: where they differ from the parent's (and all of them on the root).
      for (const p of PAPER_TEXT) {
        const v = cs.getPropertyValue(p);
        if (parentCs ? v === parentCs.getPropertyValue(p) : PAPER_TEXT_DEFAULT[p] === v) continue;
        set(p, v);
      }
      const name = nameOf(el);
      const layer = name ? ` layer-name="${esc(name)}"` : "";
      const style = st.length ? ` style="${esc(st.join(";"))}"` : "";
      if (media) {
        const src = tag === "img" ? (el.currentSrc || el.src) : tag === "video" ? videoFrame(el) : "";
        if (src) return `<img${layer} src="${esc(abs(src))}" alt="${esc(el.alt || "")}"${style}>`;
        return `<div${layer}${style}></div>`;
      }
      // Form fields: their value (or the placeholder, dimmed) as text.
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (/^(checkbox|radio)$/.test(el.type)) return `<div${layer}${style}></div>`;
        const val = tag === "select" ? (el.selectedOptions[0] ? el.selectedOptions[0].text : "") : el.type === "password" && el.value ? "•".repeat(Math.min(12, el.value.length)) : el.value;
        const ph = !val && el.placeholder;
        const phColor = ph ? getComputedStyle(el, "::placeholder").color : "";
        return `<div${layer}${style}><span${ph ? ` style="color:${esc(phColor)}"` : ""}>${esc(val || el.placeholder || "")}</span></div>`;
      }
      let inner = "";
      for (const n of el.childNodes) {
        if (n.nodeType === 3) { const t = n.textContent.replace(/\s+/g, " "); if (t.trim() || (textOnly && t)) inner += esc(cs.whiteSpace.startsWith("pre") ? n.textContent : t); }
        else if (n.nodeType === 1) inner += n.tagName === "BR" ? "<br>" : walk(n, cs, depth + 1);
      }
      if (!inner && !st.length) return "";
      const out = inline ? "span" : /^h[1-6]$|^p$|^pre$/.test(tag) ? tag : "div";
      return `<${out}${layer}${style}>${inner}</${out}>`;
    };
    // The root carries its background down from the page when it has none of its own.
    let html = walk(root, null, 0);
    if (getComputedStyle(root).backgroundColor === "rgba(0, 0, 0, 0)") {
      const bg = getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)" ? getComputedStyle(document.body).backgroundColor : getComputedStyle(document.documentElement).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)") html = html.replace(/style="/, `style="background-color:${bg};`);
    }
    return { html, width: Math.round(rootBox.width), height: Math.round(Math.max(rootBox.height, root === document.body ? root.scrollHeight : 0)), nodes: count };
  }
  // The whole screen for Paper: from the body down while there's one visible child filling its parent
  // (#root, the app shell), so headers and tab bars come along.
  function paperScreenRoot() {
    let n = document.body;
    for (let depth = 0; depth < 10; depth++) {
      const kids = [...n.children].filter((c) => !isOwn(c) && !/^(script|style|link|template|noscript)$/i.test(c.tagName) && shownEl(c));
      if (kids.length !== 1) break;
      const a = kids[0].getBoundingClientRect(), b = n === document.body ? { width: innerWidth, height: innerHeight } : n.getBoundingClientRect();
      if (a.width < b.width * 0.95 || a.height < Math.min(b.height, innerHeight) * 0.95) break;
      n = kids[0];
    }
    return n;
  }
  // An element's other looks, for a designer: each state with rules of its own (forced on the element, the
  // way the panel previews states), and the other colour scheme. Each one that looks different is captured.
  async function captureStates(el, base) {
    const out = [];
    for (const [st, label] of [["hover", "Hover"], ["focus-visible", "Focus"], ["active", "Pressed"]]) {
      const lines = [];
      for (const sheet of document.styleSheets) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        const all = [];
        collectRules(rules, sheet, [], all);
        for (const { rule } of all) {
          if (!rule.selectorText || !rule.selectorText.includes(`:${st}`)) continue;
          const parts = rule.selectorText.split(",").filter((p) => p.includes(`:${st}`)).map((p) => p.trim().split(`:${st}`).join(FORCE(st)));
          if (parts.length) lines.push(`${parts.join(", ")} { ${rule.style.cssText} }`);
        }
      }
      if (!lines.length) continue;
      const tag = Object.assign(document.createElement("style"), { textContent: lines.join("\n") });
      const had = el.getAttribute("data-ui-tweak-force");
      el.setAttribute("data-ui-tweak-force", st);
      document.head.append(tag);
      try {
        const cap = paperHtml(el);
        if (cap.html !== base.html) out.push({ ...cap, label });
      } finally {
        tag.remove();
        had === null ? el.removeAttribute("data-ui-tweak-force") : el.setAttribute("data-ui-tweak-force", had);
      }
    }
    out.push(...(await captureOtherScheme(el, base)));
    return out;
  }
  // The other colour scheme (dark when it's light): switched for a moment, captured, switched back.
  async function captureOtherScheme(el, base) {
    const was = forcedScheme;
    const now = forcedScheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const other = now === "dark" ? "light" : "dark";
    setScheme(other);
    try {
      await new Promise((r) => setTimeout(r, 350)); // the app re-renders for its theme
      const cap = paperHtml(el);
      return cap.html !== base.html ? [{ ...cap, label: other === "dark" ? "Dark" : "Light" }] : [];
    } finally {
      setScheme(was);
    }
  }
  // opts.target: "paper" (default) or "figma"; opts.states: also each state and the other colour scheme.
  async function sendToPaper(el, opts = {}) {
    const target = el || paperScreenRoot();
    const tool = opts.target === "figma" ? "Figma" : "Paper";
    const d = describe(target);
    const label = el && (el.innerText || "").trim().replace(/\s+/g, " ");
    const title = el ? paperName(el) || (label && label.length <= 40 ? label : d.tag) : (document.title || "Screen") + " · " + location.pathname;
    try {
      const cap = paperHtml(target);
      const screens = [{ ...cap, title }];
      if (opts.states) for (const x of await captureStates(target, cap)) screens.push({ ...x, title: title + " · " + x.label });
      if (screens.some((x) => x.html.length > 900000)) return toast("That's too big to send in one go: pick a smaller part");
      const res = await fetch(API + "/paper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screens: screens.map(({ html, width, height, title }) => ({ html, width, height, title })), target: opts.target === "figma" ? "figma" : "paper", title, whole: !el, page: { url: here(), path: location.pathname } }) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      state.asks = [...(state.asks || []), { id: out.ask.id, kind: "paper", instruction: out.ask.instruction, status: "waiting", page: here() }];
      toast(`Sent to Claude Code: it places ${screens.length > 1 ? `all ${screens.length}` : el ? "this element" : "the screen"} in your open ${tool} file`);
      render();
    } catch (error) {
      toast("Couldn't send it (" + error.message + ")");
    }
  }
  // Pull changes back: what was designed in Paper (or Figma) on a capture goes into the source.
  async function pullFromDesign(opts = {}) {
    const tool = opts.target === "figma" ? "Figma" : "Paper";
    try {
      const res = await fetch(API + "/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "paper-pull", target: opts.target === "figma" ? "figma" : "paper", file: opts.capture || undefined, title: opts.title || "", page: { url: opts.page || here(), path: location.pathname }, instruction: `Bring the ${tool} changes${opts.title ? ` to “${opts.title}”` : ""} into the code` }) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      state.asks = [...(state.asks || []), { id: out.ask.id, kind: "paper-pull", instruction: out.ask.instruction, status: "waiting", page: here() }];
      toast(`Sent to Claude Code: it reads ${opts.title ? "that design" : `what you have selected in ${tool}`} and changes the code to match`);
      render();
    } catch (error) {
      toast("Couldn't ask for it (" + error.message + ")");
    }
  }

  // ---------- every state of a component ----------
  // Jakub Krehel's state-machine skill, run by Claude: the component's reachable states on a throwaway page with
  // mock data and a __state switcher. When it's built, the studio adds each state to the screens (and so to
  // checks and the canvas).
  // The component's name when this element is its root, else a readable name from its class ("Events timeline").
  function componentName(el) {
    return paperName(el) || el.tagName.toLowerCase();
  }
  function askStates(el) {
    if (!el) return toast("Select the component first");
    ask("states", el, `Every state of ${componentName(el)}`);
  }
  // A finished states page goes onto the studio's screens once (the studio checks it hasn't already).
  function placeStates(a) {
    if (!(a.kind === "states" && a.status === "done" && a.url && a.states && a.states.length)) return;
    try { if (STUDIO && STUDIO.__studio && STUDIO.__studio.addStates) STUDIO.__studio.addStates({ id: a.id, name: (a.instruction || "").replace(/^Every state of /, "") || "Component", url: a.url, states: a.states, missing: a.missing || [], folder: a.folder || "" }); } catch {}
  }

  // ---------- design skills ----------
  // What "Do it" and Explore work from: the design skills installed in Claude Code (impeccable, Emil
  // Kowalski's, ones from the ui-skills registry…). Auto lets Claude pick the one that fits; or pick up to 3.
  const SKILLS_KEY = "ui-tweaks:ask-skills";
  try { state.askSkills = JSON.parse(localStorage.getItem(SKILLS_KEY) || "[]"); } catch { state.askSkills = []; }
  function skillPicker() {
    const wrap = document.createElement("div");
    wrap.className = "ask-skills";
    const skills = state.designSkills || [];
    if (!skills.length) return wrap;
    const chosen = (state.askSkills || []).filter((n) => skills.some((s) => s.name === n));
    const labelOf = (n) => (skills.find((s) => s.name === n) || {}).label || n;
    const save = (list) => { state.askSkills = list; try { localStorage.setItem(SKILLS_KEY, JSON.stringify(list)); } catch {} renderPanel(); };
    // One quiet control: "Skills · Auto ▾"; the list opens under it.
    const btn = Object.assign(document.createElement("button"), { className: "skill-btn" + (state.skillsOpen ? " open" : ""), title: "Design skills Claude works from for Do it and Explore" });
    btn.innerHTML = `<span class="sk-k">Skills</span><span class="sk-v"></span>`;
    btn.querySelector(".sk-v").textContent = chosen.length ? chosen.map(labelOf).join(", ") : "Auto";
    btn.append(setIcon(document.createElement("span"), "chevron-down", "▾"));
    btn.addEventListener("click", () => { state.skillsOpen = !state.skillsOpen; renderPanel(); });
    wrap.append(btn);
    if (!state.skillsOpen) return wrap;
    const list = document.createElement("div");
    list.className = "skill-list";
    const row = (label, lens, on, run) => {
      const r = document.createElement("button");
      r.className = "skill-row" + (on ? " on" : "");
      r.innerHTML = `<span class="sk-check"></span><span class="sk-text"><b></b><span></span></span>`;
      r.querySelector("b").textContent = label;
      r.querySelector(".sk-text span").textContent = lens;
      r.addEventListener("click", run);
      list.append(r);
    };
    row("Auto", "Claude picks the installed skill that fits each request", !chosen.length, () => save([]));
    for (const s of skills) {
      const on = chosen.includes(s.name);
      row(s.label, s.lens, on, () => {
        if (on) save(chosen.filter((n) => n !== s.name));
        else if (chosen.length < 3) save([...chosen, s.name]);
        else toast("Three skills at most: unpick one first");
      });
    }
    wrap.append(list);
    return wrap;
  }

  function askSection(el) {
    const box = document.createElement("div");
    box.className = "ask-box";
    const input = document.createElement("textarea");
    input.placeholder = cleanPanel ? (el ? "Ask Claude to change this…" : "Ask Claude to change this screen…") : el ? "Ask Claude to change this, e.g. \"make it a card with an avatar and a status pill\"" : "Ask Claude to change this screen, e.g. \"add a notifications row under Settings\"";
    input.value = state.askDraft || "";
    input.addEventListener("input", () => (state.askDraft = input.value));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && input.value.trim()) ask("edit", el, input.value.trim());
    });
    // Reference images: what it should look like. Click to add, paste into the box, or drop on it.
    const refs = document.createElement("div");
    refs.className = "ask-refs";
    const drawRefs = () => {
      refs.innerHTML = "";
      for (const r of state.askRefs || []) {
        const chip = document.createElement("span");
        chip.className = "ref-chip";
        chip.title = r.name || "Reference";
        chip.append(Object.assign(document.createElement("img"), { src: r.url, alt: r.name || "Reference" }));
        const x = Object.assign(document.createElement("button"), { textContent: "✕", title: "Remove this reference" });
        x.addEventListener("click", () => { state.askRefs = state.askRefs.filter((o) => o !== r); drawRefs(); });
        chip.append(x);
        refs.append(chip);
      }
      const add = Object.assign(document.createElement("button"), { className: "ref-add", textContent: (state.askRefs || []).length ? "＋" : "＋ Reference", title: "Add a reference image (or paste or drop one): Claude looks at it for the look you want" });
      const file = Object.assign(document.createElement("input"), { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif", multiple: true, hidden: true });
      add.addEventListener("click", () => file.click());
      file.addEventListener("change", () => { addRefs([...file.files]); file.value = ""; });
      refs.append(add, file);
    };
    const addRefs = async (files) => {
      for (const f of files.filter((x) => /^image\/(png|jpeg|webp|gif)$/.test(x.type)).slice(0, 6 - (state.askRefs || []).length)) {
        try {
          const res = await fetch(API + "/refs", { method: "POST", headers: { "Content-Type": f.type }, body: f });
          const out = await res.json();
          if (!res.ok) throw new Error(out.error);
          state.askRefs = [...(state.askRefs || []), { path: out.path, url: API.replace(/\/__ui-tweaks$/, "") + out.url, name: f.name }];
        } catch (error) {
          toast("Couldn't add that image: " + error.message);
        }
      }
      drawRefs();
    };
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData ? e.clipboardData.files : [])];
      if (files.length) { e.preventDefault(); addRefs(files); }
    });
    box.addEventListener("dragover", (e) => { if ([...e.dataTransfer.items].some((i) => i.kind === "file")) { e.preventDefault(); box.classList.add("dropping"); } });
    box.addEventListener("dragleave", () => box.classList.remove("dropping"));
    box.addEventListener("drop", (e) => { e.preventDefault(); box.classList.remove("dropping"); addRefs([...e.dataTransfer.files]); });
    drawRefs();
    const actions = document.createElement("div");
    actions.className = "ask-actions";
    const go = Object.assign(document.createElement("button"), { className: "go", textContent: cleanPanel ? (IS_MAC ? "Ask ⌘↵" : "Ask") : "Do it", title: "Claude edits the code (⌘Enter). Undo with Undo apply" });
    go.addEventListener("click", () => input.value.trim() ? ask("edit", el, input.value.trim()) : toast("Say what to change first"));
    const vary = Object.assign(document.createElement("button"), {
      textContent: STUDIO ? "Explore" : "Variations",
      title: STUDIO
        ? "Put this element on a board and explore variations from Claude: see them side by side, ask for more like one, and use one on the screen. The text above, if any, sets the direction"
        : "Claude proposes a couple of looks for this element (styles only; say how many in the box for more); preview them and pick one. The text above, if any, sets the direction",
    });
    // With nothing selected, the whole screen is explored: its layout and hierarchy, not one element.
    if (!el) vary.title = "Explore the whole screen: Claude proposes other layouts for it, side by side. The text above, if any, sets the direction";
    vary.addEventListener("click", () => {
      const target = el || screenRoot();
      if (!target) return toast("Nothing on this screen to explore");
      ask("variations", target, input.value.trim(), { screen: !el });
    });
    vary.classList.add("vary");
    actions.append(go, vary);
    const list = document.createElement("div");
    list.className = "ask-list";
    box.append(input, refs, skillPicker(), actions, list);
    renderAskList(list);
    return section("Ask Claude", box);
  }

  // Previewing a variation: its styles go on as inline styles, which come off again when it's closed.
  function previewVariant(a, v) {
    clearVariantPreview();
    const root = a.selector && document.querySelector(a.selector);
    if (!root) return toast("That element isn't on this screen any more");
    const undo = [];
    let base = root, added = null;
    if (v.html) {
      // The app's element is hidden, not replaced, so the framework that owns it never notices.
      added = safeMarkup(v.html);
      if (!added) return toast("That layout couldn't be shown");
      undo.push([root, "display", root.style.getPropertyValue("display"), root.style.getPropertyPriority("display")]);
      root.style.setProperty("display", "none", "important");
      root.after(added);
      base = added;
    }
    for (const c of v.changes) {
      let node = null;
      try { node = c.target === ":scope" ? base : base.querySelector(c.target); } catch {}
      if (!node) continue;
      undo.push([node, c.prop, node.style.getPropertyValue(c.prop), node.style.getPropertyPriority(c.prop)]);
      node.style.setProperty(c.prop, c.value, "important");
    }
    state.variantPreview = { id: a.id, name: v.name, undo, added };
  }
  function clearVariantPreview() {
    const p = state.variantPreview;
    if (!p) return;
    if (p.added) p.added.remove();
    for (const [node, prop, value, priority] of p.undo.reverse()) value ? node.style.setProperty(prop, value, priority) : node.style.removeProperty(prop);
    state.variantPreview = null;
  }
  // Using a variation turns its styles into ordinary tweaks (one undo), ready to send.
  function useVariant(a, v) {
    clearVariantPreview();
    const root = a.selector && document.querySelector(a.selector);
    if (!root) return toast("That element isn't on this screen any more");
    if (v.html) return ask("edit", root, buildLayoutAsk(v, root));
    state.dragStamp = ++stampCounter;
    let n = 0;
    for (const c of v.changes) {
      let node = null;
      try { node = c.target === ":scope" ? root : root.querySelector(c.target); } catch {}
      if (node) {
        setStyle(node, c.prop, c.value, true);
        n++;
      }
    }
    state.dragStamp = 0;
    select(root);
    toast(`Using "${v.name}": ${n} change${n === 1 ? "" : "s"}, ready to send`);
  }

  function renderAskList(list) {
    if (!list) return;
    list.innerHTML = "";
    const mine = (state.asks || []).filter((a) => !a.page || a.page === here()).slice(-4).reverse();
    for (const a of mine) {
      const item = document.createElement("div");
      item.className = "ask-item";
      const top = document.createElement("div");
      top.className = "ask-top";
      const what = Object.assign(document.createElement("div"), { className: "ask-what", textContent: a.kind === "variations" ? `Variations${a.instruction ? `: ${a.instruction}` : ""}` : a.instruction });
      const label = { waiting: "Queued", running: "Working…", done: a.kind === "edit" ? "Done" : "Ready", failed: a.needs ? "Question" : "Failed" }[a.status] || a.status;
      const st = Object.assign(document.createElement("span"), { className: "ask-state " + a.status, textContent: label });
      const x = Object.assign(document.createElement("button"), { className: "ask-x", textContent: "✕", title: a.status === "done" || a.status === "failed" ? "Dismiss" : "Cancel (a running request still finishes)" });
      x.addEventListener("click", () => {
        if (state.variantPreview && state.variantPreview.id === a.id) clearVariantPreview();
        state.asks = state.asks.filter((o) => o.id !== a.id);
        fetch(API + "/ask/" + encodeURIComponent(a.id), { method: "DELETE" }).catch(() => {});
        renderAskList(list);
      });
      top.append(what, st, x);
      item.append(top);
      if (a.status === "done" && a.kind === "edit") item.append(Object.assign(document.createElement("div"), { className: "ask-sub", textContent: `${a.summary ? a.summary + " · " : ""}${(a.files || []).join(", ")}. Undo apply puts it back.` }));
      if (a.status === "done" && (a.kind === "paper" || a.kind === "paper-pull") && a.summary) item.append(Object.assign(document.createElement("div"), { className: "ask-sub", textContent: a.summary }));
      if (a.status === "done" && a.kind === "states") {
        const n = (a.states || []).length;
        item.append(Object.assign(document.createElement("div"), { className: "ask-sub", textContent: n ? `${n} state${n === 1 ? "" : "s"} on a throwaway page (${a.url}), added to your screens.${a.missing && a.missing.length ? ` Missing in the code: ${a.missing.join(", ")} (Explore → States can design them).` : ""}` : a.summary || "" }));
        if (n) {
          const rm = Object.assign(document.createElement("button"), { className: "ask-pull", textContent: "Remove the states page", title: "Claude deletes the throwaway page, its fixtures and what opens it (nothing else), and the states leave your screens" });
          rm.addEventListener("click", () => {
            ask("edit", null, `Remove the throwaway states page built for ${(a.instruction || "").replace(/^Every state of /, "") || "the component"}: its folder${a.folder ? ` (${a.folder})` : ""} and the dev-only route or hook that opens it at ${a.url}, nothing else. Then search the codebase for the route and fixture names and check nothing of the setup is left.`);
            try { STUDIO && STUDIO.__studio && STUDIO.__studio.removeStates && STUDIO.__studio.removeStates(a.id); } catch {}
          });
          item.append(rm);
        }
      }
      if (a.status === "done" && a.kind === "paper") {
        const tool = a.target === "figma" ? "Figma" : "Paper";
        const pull = Object.assign(document.createElement("button"), { className: "ask-pull", textContent: `Pull changes back from ${tool}`, title: `Once you've designed on it in ${tool}: Claude reads the ${tool === "Figma" ? "frame" : "artboard"} (the one selected, or “${a.title || ""}”), compares it with this capture and changes the code to match` });
        pull.addEventListener("click", () => pullFromDesign({ target: a.target, title: a.title, capture: a.capture, page: a.page }));
        item.append(pull);
      }
      if (a.status === "failed") item.append(Object.assign(document.createElement("div"), { className: "ask-sub", textContent: a.needs ? `Claude asks: ${a.needs}` : a.error || "It didn't work out." }));
      if (a.status === "done" && a.kind === "variations") {
        for (const v of a.variants || []) {
          const row = document.createElement("div");
          row.className = "variant" + (state.variantPreview && state.variantPreview.id === a.id && state.variantPreview.name === v.name ? " on" : "");
          const t = document.createElement("div");
          t.className = "v-text";
          t.append(Object.assign(document.createElement("b"), { textContent: v.html ? `${v.name} · layout` : v.name }), Object.assign(document.createElement("span"), { textContent: v.why }));
          const use = Object.assign(document.createElement("button"), { textContent: v.html ? "Build" : "Use", title: v.html ? "A new layout: Claude builds it in the component" : "Turn it into tweaks, ready to send" });
          use.addEventListener("click", (e) => {
            e.stopPropagation();
            useVariant(a, v);
          });
          row.title = "Click to preview it on the page; click again to go back";
          row.addEventListener("click", () => {
            const on = state.variantPreview && state.variantPreview.id === a.id && state.variantPreview.name === v.name;
            on ? clearVariantPreview() : previewVariant(a, v);
            renderAskList(list);
          });
          row.append(t, use);
          item.append(row);
        }
      }
      list.append(item);
    }
  }

  // ---------- history ----------
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  };
  // One line per undo step: the elements and what changed in it.
  function stepLabel(entries) {
    const parts = new Set(), els = new Set();
    for (const e of entries) {
      const t = state.tweaks.get(e.key);
      const d = (t && t.element) || (e.el && e.el.isConnected ? describe(e.el) : null);
      if (d) els.add(d.classes[0] ? "." + d.classes[0] : d.tag);
      parts.add(e.move ? "moved" : e.removal ? "removed" : e.inserted ? "inserted" : e.propsKey ? `prop ${e.propsKey}` : e.prop ? changeProp(e.prop, null).replace(/:.*$/, "") : "text");
    }
    return { what: [...parts].slice(0, 4).join(", ") + (parts.size > 4 ? "…" : ""), where: [...els].slice(0, 3).join(", ") + (els.size > 3 ? ` +${els.size - 3}` : "") };
  }
  function historyView() {
    const out = [];
    // This session: undo steps newest first; rewinding undoes everything after the chosen step.
    const groups = [];
    for (const u of state.undo) {
      const g = groups[groups.length - 1];
      if (g && g.stamp === u.stamp) g.entries.push(u);
      else groups.push({ stamp: u.stamp, at: u.at, entries: [u] });
    }
    const box = document.createElement("div");
    if (!groups.length) box.append(lbl("No edits yet in this session."));
    groups.slice().reverse().slice(0, 60).forEach((g, i) => {
      const row = document.createElement("div");
      row.className = "hist-item" + (i === 0 ? " now" : "");
      const { what, where } = stepLabel(g.entries);
      const w = document.createElement("div");
      w.className = "h-what";
      w.append(Object.assign(document.createElement("b"), { textContent: what || "edit" }), Object.assign(document.createElement("span"), { textContent: `${where}${where ? " · " : ""}${ago(g.at)}` }));
      row.append(w);
      if (i > 0) {
        const back = Object.assign(document.createElement("button"), { className: "btn ghost", textContent: "Rewind", title: "Undo every edit after this one (Redo brings them back)" });
        back.addEventListener("click", () => {
          for (let n = 0; n < i; n++) undoPreview();
          toast(`Rewound ${i} step${i === 1 ? "" : "s"}`);
        });
        row.append(back);
      }
      box.append(row);
    });
    if (state.redo && state.redo.length) box.append(lbl(`${state.redo.length} step${state.redo.length === 1 ? "" : "s"} to redo (⌘⇧Z)`));
    out.push(section("This session", box));
    // Applied to the source: filled in from the dev server.
    const applied = document.createElement("div");
    applied.append(lbl("Loading…"));
    fetch(API + "/history", { cache: "no-store" }).then((r) => r.json()).then(({ entries = [], log = [] }) => {
      applied.innerHTML = "";
      if (!entries.length) applied.append(lbl("Nothing applied yet."));
      entries.slice().reverse().forEach((e, i) => {
        const row = document.createElement("div");
        row.className = "hist-item";
        const w = document.createElement("div");
        w.className = "h-what";
        const head = Object.assign(document.createElement("b"), { textContent: `${e.count} change${e.count === 1 ? "" : "s"}` });
        head.append(byTag(e.by));
        if (e.what) w.append(Object.assign(document.createElement("span"), { className: "h-detail", textContent: e.what, title: e.what }));
        // Before and after, side by side; a click opens one full size.
        if (e.shots) {
          const pics = document.createElement("div");
          pics.className = "h-shots";
          for (const side of ["before", "after"]) {
            const a = Object.assign(document.createElement("a"), { href: `${API}/history-shots/${e.id}-${side}.svg`, target: "_blank", rel: "noopener", title: side === "before" ? "Before this apply" : "After it" });
            a.append(Object.assign(document.createElement("img"), { src: `${API}/history-shots/${e.id}-${side}.svg`, alt: side, loading: "lazy" }), Object.assign(document.createElement("span"), { textContent: side === "before" ? "Before" : "After" }));
            pics.append(a);
          }
          w.append(pics);
        }
        w.append(Object.assign(document.createElement("span"), { textContent: `${e.files.map((f) => f.split("/").pop()).join(", ")} · ${ago(e.at)}` }));
        w.prepend(head);
        row.append(w);
        const u = Object.assign(document.createElement("button"), {
          className: "btn ghost",
          textContent: i === 0 ? "Undo" : "Revert",
          title: i === 0 ? "Put those files back (only while nothing else changed them)" : `Undo this apply and the ${i} after it, newest first (each only while nothing else changed its files)`,
        });
        u.addEventListener("click", async () => {
          if (i > 0 && !confirm(`Revert this apply and the ${i} newer one${i === 1 ? "" : "s"}?`)) return;
          await undoLastApply(e.id);
          state.showHistory = true;
          render();
        });
        row.append(u);
        applied.append(row);
      });
      const recent = log.slice().reverse().filter((l) => l.outcome !== "applied").slice(0, 8);
      if (recent.length) {
        applied.append(lbl("Recent outcomes"));
        for (const l of recent) applied.append(Object.assign(document.createElement("div"), { className: "el-meta", textContent: `${l.element || "?"}: ${l.outcome}${l.reason ? ` (${l.reason})` : ""}` }));
      }
    }).catch(() => (applied.innerHTML = "", applied.append(lbl("Couldn't reach the dev server."))));
    out.push(section("Applied to source", applied));
    return out;
  }

  // ---------- command palette (⌘K) ----------
  function paletteCommands() {
    const el = state.selected && state.selected.isConnected ? state.selected : null;
    const cmds = [];
    const add = (label, hint, run) => cmds.push({ label, hint, run });
    // Fields and sections in the panel as it is now.
    for (const sec of panel.querySelectorAll(".sec")) {
      const title = sec.querySelector("h4 .h-title");
      if (!title) continue;
      const name = title.textContent;
      add(`Go to ${name}`, "section", () => {
        if (sec.classList.contains("collapsed")) sec.querySelector("h4").click();
        sec.scrollIntoView({ block: "start" });
        const first = sec.querySelector("input:not([type=color]), textarea, select, button");
        first && first.focus();
      });
      for (const input of sec.querySelectorAll(".field input, .field select, .bm input, .prop-row input")) {
        const field = input.closest(".field, .prop-row");
        const prop = (field && field.querySelector("label") && field.querySelector("label").title) || (input.title || "").split(":")[0];
        if (!prop || /\s/.test(prop.trim()) && !/^--/.test(prop)) continue;
        add(`Edit ${prop}`, name, () => {
          if (sec.classList.contains("collapsed")) sec.querySelector("h4").click();
          input.scrollIntoView({ block: "center" });
          input.focus();
          input.select && input.select();
        });
      }
    }
    if (el) {
      const kid = kids(el).find((c) => c.getClientRects().length > 0);
      add("Select parent", "⇧↵", () => el.parentElement && el.parentElement !== document.body && select(el.parentElement));
      if (kid) add("Select first child", "↵", () => select(kid));
      add("Select next sibling", "Tab", () => { const f = flowSiblings(el); select(f[(f.indexOf(el) + 1) % f.length]); });
      add("Select previous sibling", "⇧Tab", () => { const f = flowSiblings(el); select(f[(f.indexOf(el) - 1 + f.length) % f.length]); });
      add("Move earlier", "⌘↑", () => moveBy(el, -1));
      add("Move later", "⌘↓", () => moveBy(el, 1));
      add("Duplicate", "⌘D", () => selection().forEach(duplicateElement));
      add("Select matching elements", "", () => selectMatching(el));
      if (state.also && state.also.length) add("Clear multi-selection", "", () => select(el));
      add("Remove element", "Delete", () => removeElement(el));
      add(/flex|grid/.test(computed(el, "display")) ? "Remove auto layout" : "Add auto layout", "⇧A", () => toggleAutoLayout(el));
      add("Copy CSS", "", () => copyCode(el, "css"));
      add("Copy Tailwind classes", "", () => copyCode(el, "tailwind"));
      add("Copy JSX", "", () => copyCode(el, "jsx"));
      add("Send to Paper", "", () => sendToPaper(el));
      add("Send to Paper with its states", "hover, focus, pressed, dark", () => sendToPaper(el, { states: true }));
      add("Send to Figma", "", () => sendToPaper(el, { target: "figma" }));
      add("Copy style", "⌘⌥C", () => copyStyle(el));
      add("Paste style", "⌘⌥V", () => pasteStyle(el));
      add("Apply to everywhere this style is used", "", () => setReach(el, "all"));
      add("Apply to this element only", "", () => setReach(el, "one"));
      add("3 variations of this element", "Ask Claude", () => ask("variations", el, ""));
    }
    add("Ask Claude…", "", () => {
      const ta = panel.querySelector(".ask-box textarea");
      if (ta) { ta.scrollIntoView({ block: "center" }); ta.focus(); }
    });
    for (const [key, b] of Object.entries(BASICS)) add(`Insert ${b.label.toLowerCase()}`, "click to place", () => armInsert({ label: b.label.toLowerCase(), basic: key }));
    add("History", "🕘", () => { state.showHistory = true; render(); });
    add(worst.on ? "Real data" : "Worst-case data", "long names, huge numbers, other scripts", () => worstCase());
    add(state.showTabOrder ? "Hide tab order" : "Show tab order", "Tab", () => toggleTabOrder());
    add(modes.rtl ? "Left-to-right" : "Right-to-left", "flip and check", () => rtlMode());
    add(modes.large ? "Text at 100%" : "Text at 200%", "WCAG resize", () => largeText());
    add("Headings and regions", "structure", () => { state.showOutline = true; runCheck(); });
    if (el) add("Every state of this component", "state-machine skill", () => askStates(el));
    add("Send this screen to Paper", "", () => sendToPaper(null));
    add("Send this screen to Figma", "", () => sendToPaper(null, { target: "figma" }));
    add("Pull changes from Paper", "what's selected in Paper", () => pullFromDesign({ title: "" }));
    add("Pull changes from Figma", "what's selected in Figma", () => pullFromDesign({ target: "figma", title: "" }));
    add("Check this screen", "✓", runCheck);
    add("Undo", "⌘Z", undoPreview);
    add("Redo", "⌘⇧Z", redoPreview);
    add("Send to Claude", "", () => { const b = [...panel.querySelectorAll(".foot button")].find((x) => /Send/.test(x.textContent)); b && b.click(); });
    add("Reset all previews", "", () => resetAll());
    add("Inspect: click to select", "V", () => setPickMode(true));
    add("Interact: use the app", "C", () => setPickMode(false));
    add("Design system (tokens)", "", () => { const url = API + "/system"; if (STUDIO) STUDIO.location.href = url; else if (!window.open(url, "_blank")) location.href = url; });
    try {
      for (const sc of (STUDIO && STUDIO.__studio && STUDIO.__studio.screens && STUDIO.__studio.screens()) || []) if (!sc.shown) add(`Go to screen: ${sc.name}`, "screen", () => STUDIO.__studio.show(sc.id));
    } catch {}
    return cmds;
  }
  // Every query character in order; earlier, word-start and contiguous matches rank higher.
  function score(label, q) {
    const l = label.toLowerCase();
    if (!q) return 1;
    const at = l.indexOf(q);
    if (at >= 0) return 1000 - at - (/\b/.test(l[at - 1] || " ") ? 0 : 50);
    let i = 0, s = 0;
    for (const ch of q) {
      const j = l.indexOf(ch, i);
      if (j < 0) return 0;
      s += j === i ? 3 : 1;
      i = j + 1;
    }
    return s;
  }
  function openPalette() {
    closePalette();
    const doc = panel.ownerDocument;
    const box = doc.createElement("div");
    box.className = "palette";
    const r = panel.getBoundingClientRect();
    Object.assign(box.style, { left: r.left + 8 + "px", top: r.top + 44 + "px", width: Math.max(220, r.width - 16) + "px" });
    const input = doc.createElement("input");
    input.placeholder = state.selected ? "Search actions and properties…" : "Search actions…";
    const list = doc.createElement("div");
    list.className = "p-list";
    box.append(input, list);
    panel.append(box);
    const all = paletteCommands();
    let shown = [], index = 0;
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      shown = all.map((c) => ({ c, s: score(c.label + " " + c.hint, q) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 40).map((x) => x.c);
      index = Math.min(index, Math.max(0, shown.length - 1));
      list.innerHTML = "";
      if (!shown.length) list.append(Object.assign(doc.createElement("div"), { className: "p-empty", textContent: "Nothing matches" }));
      shown.forEach((c, i) => {
        const row = doc.createElement("div");
        row.className = "p-item" + (i === index ? " on" : "");
        row.append(doc.createTextNode(c.label), Object.assign(doc.createElement("span"), { textContent: c.hint }));
        row.addEventListener("mousedown", (e) => { e.preventDefault(); run(c); });
        list.append(row);
      });
      list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    };
    const run = (c) => {
      closePalette();
      c.run();
    };
    input.addEventListener("input", () => { index = 0; draw(); });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "ArrowDown") { e.preventDefault(); index = Math.min(shown.length - 1, index + 1); draw(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); index = Math.max(0, index - 1); draw(); }
      else if (e.key === "Enter") { e.preventDefault(); shown[index] && run(shown[index]); }
      else if (e.key === "Escape") { e.preventDefault(); closePalette(); }
    });
    input.addEventListener("blur", () => setTimeout(() => state.paletteBox === box && closePalette(), 150));
    state.paletteBox = box;
    draw();
    input.focus();
  }
  function closePalette() {
    if (state.paletteBox) state.paletteBox.remove();
    state.paletteBox = null;
  }

  function renderPanel() {
    closePalette();
    matchCache = new WeakMap(); // one rule match per element per render; the DOM may have changed since
    panel.innerHTML = "";
    panel.classList.toggle("clean", cleanPanel);
    const bar = document.createElement("div");
    bar.className = "bar";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = cleanPanel ? "Design" : "Tweaks";
    const pick = document.createElement("button");
    pick.className = "icon" + (state.isPicking ? " on" : "");
    pick.title = state.isPicking ? "Inspect (V): clicks select elements. Press C, or click, to interact with the app" : "Interact (C): clicks reach the app. Press V, or click, to inspect";
    setIcon(pick, "pointer", "⌖");
    pick.addEventListener("click", () => setPickMode(!state.isPicking));
    const close = document.createElement("button");
    close.className = "icon";
    close.title = "Close (Alt+T). Previews stay until you reset them.";
    setIcon(close, "x", "✕");
    close.addEventListener("click", () => (STUDIO ? leaveStudio() : toggle(false)));
    const pop = document.createElement("button");
    pop.className = "icon";
    if (STUDIO) {
      pop.title = "Leave docked mode";
      setIcon(pop, "undock", "⇱");
    } else {
      pop.title = state.popup ? "Put the panel back on the page" : CAN_DOCK ? "Dock the panel beside the page (Shift: pop out into a window)" : "Pop the panel out into its own window";
      setIcon(pop, state.popup ? "dock" : "undock", state.popup ? "⇲ Dock" : "⧉");
    }
    pop.addEventListener("click", (e) => {
      if (STUDIO || state.popup) return dock();
      if (CAN_DOCK && !e.shiftKey) return openStudio();
      popOut();
    });
    const undo = document.createElement("button");
    undo.className = "icon";
    undo.title = "Undo the last preview edit (⌘Z / Ctrl+Z)";
    setIcon(undo, "undo", "↶");
    undo.disabled = state.undo.length === 0;
    undo.style.opacity = undo.disabled ? "0.35" : "1";
    undo.addEventListener("click", undoPreview);
    const redo = document.createElement("button");
    redo.className = "icon";
    redo.title = "Redo (⌘⇧Z / Ctrl+Y)";
    setIcon(redo, "redo", "↷");
    redo.disabled = !(state.redo && state.redo.length);
    redo.style.opacity = redo.disabled ? "0.35" : "1";
    redo.addEventListener("click", redoPreview);
    const system = document.createElement("button");
    system.className = "icon";
    system.title = "Design system: every token in your CSS, editable";
    setIcon(system, "palette", "◧");
    system.addEventListener("click", () => {
      const url = API + "/system";
      if (STUDIO) STUDIO.location.href = url;
      else if (!window.open(url, "_blank")) location.href = url;
    });
    const ins = document.createElement("button");
    ins.className = "icon" + (state.showInsert ? " on" : "");
    ins.title = "Insert an element or one of this page's components";
    setIcon(ins, "plus", "＋");
    ins.addEventListener("click", () => {
      state.showInsert = !state.showInsert;
      render();
    });
    const hist = document.createElement("button");
    hist.className = "icon" + (state.showHistory ? " on" : "");
    hist.title = "History: this session's edits (rewind to any step) and what was applied to the source";
    setIcon(hist, "history", "🕘");
    hist.addEventListener("click", () => {
      state.showHistory = !state.showHistory;
      if (state.showHistory) state.showCheck = false;
      render();
    });
    const chk = document.createElement("button");
    chk.className = "icon" + (state.showCheck ? " on" : "");
    chk.title = "Check this screen: layout, contrast, tap targets, labels and off-token values, pinned on the page";
    setIcon(chk, "check-circle", "✓");
    chk.addEventListener("click", () => {
      if (state.showCheck) { state.showCheck = false; render(); } else runCheck();
    });
    // In the studio its toolbar already has Interact / Inspect and the way out: the bar keeps to the panel's own tools.
    const sep = Object.assign(document.createElement("span"), { className: "bar-sep" });
    const tools = Object.assign(document.createElement("button"), { className: "tools-toggle" + (cleanPanel ? "" : " on"), textContent: cleanPanel ? "All tools" : "Simple", title: cleanPanel ? "Show every tool: layers, states, copy as code, tokens, motion, where a change applies" : "Back to the simple panel: just the properties" });
    tools.addEventListener("click", () => { cleanPanel = !cleanPanel; try { localStorage.setItem(CLEAN_KEY, cleanPanel ? "" : "1"); } catch {} render(); });
    bar.append(title, undo, redo, sep, ...(cleanPanel ? [] : [hist, chk, ins, system]), tools, ...(STUDIO ? [] : [pick, pop, close]));
    // A narrow panel has no room for the title: drop it rather than show "T…".
    requestAnimationFrame(() => { if (title.isConnected && title.scrollWidth > title.clientWidth + 1) title.style.visibility = "hidden"; });
    panel.append(bar);

    const scroll = document.createElement("div");
    scroll.className = "scroll";
    panel.append(scroll);
    const el = state.selected;

    if (state.showHistory) {
      scroll.append(...historyView());
    } else if (state.showCheck && (!el || !el.isConnected)) {
      scroll.append(...checkView());
    } else if (!el || !el.isConnected) {
      const empty = document.createElement("div");
      empty.className = "empty";
      const key = IS_MAC ? "⌘" : "Ctrl";
      const hints = state.isPicking
        ? [["Click", "Select an element to edit it"], ["Drag", "Move it, or resize it from its handles"], ["Double-click", "Edit its text"], ["C", "Use the app (Interact)"]]
        : [[`${key}-click`, "Pick an element without leaving Interact"], ["V", "Pick with every click (Inspect)"], ["Double-click", "Edit text, once something is picked"]];
      if (cleanPanel) empty.classList.add("clean-empty");
      empty.innerHTML = cleanPanel && state.isPicking ? `<div class="empty-title">Click anything to edit it</div><div class="empty-sub">Double-click text to change the words, drag to move. Or ask Claude below (${key}↵).</div>` : `<div class="empty-title">${state.isPicking ? "Nothing selected" : "Interacting with the app"}</div><div class="empty-sub">${state.isPicking ? "Edits preview here first; Send to Claude writes them to your source." : "Clicks reach the app, so you can get to the screen you want."}</div><dl class="hints">${hints.map(([k, v]) => `<dt><kbd>${k}</kbd></dt><dd>${v}</dd>`).join("")}</dl>`;
      if (state.showInsert) scroll.append(insertSection());
      scroll.append(empty);
      scroll.append(askSection(null));
    } else {
      if (state.showInsert) scroll.append(insertSection());
      if (state.showCheck && state.check && !state.check.running) {
        const back = Object.assign(document.createElement("button"), { className: "ck-back", textContent: `‹ Check: ${state.check.issues.length} to look at` });
        const f = state.check.focus;
        if (f && f.el === el) back.textContent += ` · ${CHECK_KINDS[f.kind]}: ${f.what}`;
        back.title = "Back to the list (Esc)";
        back.addEventListener("click", () => select(null));
        scroll.append(back);
      }
      const info = describe(el);
      const cs = getComputedStyle(el);
      const head = document.createElement("div");
      head.className = "sec el-head";
      const name = document.createElement("div");
      name.className = "el-name";
      const comp = info.react && info.react.components[0];
      name.textContent = comp ? `<${comp.name}> ${info.tag}` : info.tag;
      if (cleanPanel) {
        // A layer name, as a design tool would put it, with the component it sits in beside it.
        const t = info.tag.toLowerCase();
        const kind = /^h[1-6]$/.test(t) ? "Heading" : /^(p|span|label|strong|em|small|b|i)$/.test(t) ? "Text" : t === "button" ? "Button" : t === "a" ? "Link" : /^(img|picture|svg)$/.test(t) ? (t === "svg" ? "Icon" : "Image") : /^(input|textarea|select)$/.test(t) ? "Field" : t === "ul" || t === "ol" ? "List" : t === "li" ? "List item" : info.classes[0] ? info.classes[0].replace(/[-_]+/g, " ") : "Frame";
        name.textContent = kind;
        if (comp && comp.name.toLowerCase() !== kind.toLowerCase()) name.append(Object.assign(document.createElement("span"), { className: "el-comp", textContent: comp.name })); name.title = [comp ? `<${comp.name}> ${info.tag}` : info.tag, info.classes.length ? "." + info.classes.slice(0, 4).join(" .") : "", info.react && info.react.jsxSource || ""].filter(Boolean).join("\n");
      }
      const extra = (state.also || []).filter((n) => n.isConnected).length;
      if (extra) name.textContent += ` + ${extra} more selected`;
      const meta = document.createElement("div");
      meta.className = "el-meta";
      const cls = info.classes.length ? `<code>.${info.classes.slice(0, 4).join(" .")}</code>` : "";
      const src = info.react && info.react.jsxSource ? `<br/><code>${info.react.jsxSource}</code>` : "";
      meta.innerHTML = cls + src;
      const crumbs = document.createElement("div");
      crumbs.className = "crumbs path";
      const chain = [];
      for (let n = el; n && n !== document.body && chain.length < 5; n = n.parentElement) chain.unshift(n);
      chain.forEach((n) => {
        const b = document.createElement("button");
        b.textContent = n.classList[0] ? "." + n.classList[0] : n.tagName.toLowerCase();
        if (n === el) b.classList.add("here");
        b.addEventListener("click", () => select(n));
        crumbs.append(b);
      });
      const styleTools = document.createElement("div");
      styleTools.className = "crumbs actions";
      for (const [label, title, run] of [
        ["Copy style", "Copy this element's type, fill, border, radius, shadow and padding (⌘⌥C)", copyStyle],
        ["Paste style", "Paste the copied style onto this element (⌘⌥V)", pasteStyle],
        ["Matching", "Select every instance of this component (or every element with the same tag and classes): edits apply to all", (n) => selectMatching(n)],
        ["Make component", "Claude turns this into a reusable component, uses it here and replaces copies of it in the source (Undo apply reverts it)", (n) => makeComponent(n)],
        ["Every state", "Claude renders every state of this component (loading, empty, error, roles, limits…) on a throwaway page with mock data, following Jakub Krehel's state-machine skill; each state is added to your screens", (n) => askStates(n)],
      ]) {
        const b = document.createElement("button");
        b.textContent = label;
        b.title = title;
        b.addEventListener("click", () => run(el));
        styleTools.append(b);
      }
      // Arrange: icon buttons (move, parent, duplicate, remove), then "Copy as" for code.
      const arrange = document.createElement("div");
      arrange.className = "arrange";
      for (const [icon, label, title, run, cls] of [
        ["arrow-up", "↑", "Move before its previous sibling (⌘↑), or drag it on the page", () => moveBy(el, -1)],
        ["arrow-down", "↓", "Move after its next sibling (⌘↓), or drag it on the page", () => moveBy(el, 1)],
        ["parent", "Parent", "Select the parent (Shift+Enter). Enter selects the first child, Tab the next sibling", () => el.parentElement && el.parentElement !== document.body && select(el.parentElement)],
        ["copy", "Duplicate", "Duplicate it (⌘D). Claude writes the copy into the source on Send", () => duplicateElement(el)],
        ["trash", "Remove", "Remove this element (Delete). Claude deletes it from the source on Send", () => removeElement(el), "danger"],
      ]) {
        const b = setIcon(Object.assign(document.createElement("button"), { title, className: "icon" + (cls ? " " + cls : "") }), icon, label);
        b.addEventListener("click", run);
        arrange.append(b);
      }
      // Copy as code: one button, a small menu (CSS, Tailwind, JSX), so the row stays on one line.
      const copyAs = document.createElement("span");
      copyAs.className = "copy-as";
      const copyBtn = Object.assign(document.createElement("button"), { className: "copy-btn", title: "Copy its code: CSS, Tailwind classes or JSX" });
      copyBtn.append(Object.assign(document.createElement("span"), { textContent: "Copy as" }));
      copyBtn.append(setIcon(document.createElement("span"), "chevron-down", "▾"));
      const copyPop = Object.assign(document.createElement("div"), { className: "copy-pop", hidden: true });
      for (const [label, kind, hint] of [["CSS", "css", "its styles as a CSS block"], ["Tailwind", "tailwind", "its styles as classes"], ["JSX", "jsx", "as written in the source"]]) {
        const b = document.createElement("button");
        b.append(Object.assign(document.createElement("b"), { textContent: label }), Object.assign(document.createElement("span"), { textContent: hint }));
        b.addEventListener("click", () => { copyPop.hidden = true; copyBtn.setAttribute("aria-expanded", "false"); copyCode(el, kind); });
        copyPop.append(b);
      }
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        copyPop.hidden = !copyPop.hidden;
        copyBtn.setAttribute("aria-expanded", String(!copyPop.hidden));
        if (!copyPop.hidden) {
          const away = (ev) => { if (!ev.composedPath().includes(copyAs)) { copyPop.hidden = true; copyBtn.setAttribute("aria-expanded", "false"); panel.removeEventListener("pointerdown", away, true); } };
          panel.addEventListener("pointerdown", away, true);
        }
      });
      copyAs.append(copyBtn, copyPop);
      arrange.append(copyAs);
      const toPaper = setIcon(Object.assign(document.createElement("button"), { className: "icon", title: "Send to Paper: Claude Code places it in your open Paper file as editable layers. Shift-click: with its hover, focus and pressed states and the other colour scheme" }), "send", "Paper");
      toPaper.addEventListener("click", (e) => sendToPaper(el, { states: e.shiftKey }));
      arrange.append(toPaper);
      head.append(name, meta, crumbs, arrange, styleTools, layersTree(el));
      if (cleanPanel) {
        // Connected, as in code: an edit goes to the component (or the shared style), so every instance changes.
        const key = keyOf(el), tw = twins(el).length;
        let shared = reachCount(el) || 0;
        try { if (info.classes[0]) shared = Math.max(shared, [...document.querySelectorAll("." + CSS.escape(info.classes[0]))].filter((n) => !isOwn(n)).length); } catch {}
        const all = state.tweaks.has(key) ? state.tweaks.get(key).reach === "all" : !(state.oneOnly && state.oneOnly.has(key));
        const n = Math.max(tw + 1, shared);
        if (n > 1 || comp) {
          const row = Object.assign(document.createElement("div"), { className: "linked" + (all ? " on" : "") });
          const label = Object.assign(document.createElement("span"), { textContent: all ? (n > 1 ? `◇ Edits all ${n} on this screen` : `◇ Edits ${comp ? comp.name : "the shared style"}`) : "Only this one" });
          label.title = all ? "Your edits go into the component's code (or the style it shares), so every place it's used changes, here and on every screen" : "An override just for this element";
          const flip = Object.assign(document.createElement("button"), { textContent: all ? "Just this one" : n > 1 ? `All ${n}` : "The component" });
          flip.addEventListener("click", () => setReach(el, all ? "one" : "all"));
          row.append(label, flip);
          head.append(row);
        }
      }
      const states = document.createElement("div");
      states.className = "seg";
      states.classList.add("states");
      for (const [st, label] of [["", "Default"], ["hover", "Hover"], ["active", "Active"], ["focus-visible", "Focus"]]) {
        const b = document.createElement("button");
        b.textContent = label;
        b.title = st ? `Edit the :${st} state (shown on the page while selected)` : "Edit the resting look";
        if (state.editState === st) b.classList.add("on");
        b.addEventListener("click", () => setEditState(st));
        states.append(b);
      }
      head.append(states);
      scroll.append(head);
      scroll.append(askSection(el));
      const props = componentSection(el);
      if (props) scroll.append(props);
      const tokensHere = tokensSection(el);
      if (tokensHere) scroll.append(Object.assign(tokensHere, { className: tokensHere.className + " adv" }));
      const offToken = offTokenSection(el);
      if (offToken) { offToken.classList.add("adv"); scroll.append(offToken); }

      const current = state.tweaks.get(keyOf(el));
      const warnings = current && el.isConnected ? hiddenReasons(current) : [];
      if (warnings.length) {
        const warn = document.createElement("div");
        warn.className = "warn";
        warn.textContent = warnings.map((w) => "⚠ " + w.text).join("\n");
        scroll.append(warn);
      }

      if (cleanPanel) cleanSections(el, cs, scroll);
      else {
      const isFlex = cs.display.includes("flex");
      const isGrid = cs.display.includes("grid");
      if (isFlex || isGrid) {
        const children = [];
        if (isFlex) {
          children.push(segmented(el, "flex-direction", [["row", "→ Row"], ["column", "↓ Column"]]));
        }
        const side = document.createElement("div");
        side.className = "align-side";
        side.append(
          segmented(el, "justify-content", [["flex-start", "Packed"], ["space-between", "Spread"]]),
          numberField(el, isFlex && cs.flexDirection.startsWith("row") ? "column-gap" : "row-gap", "Gap", { min: 0 }),
        );
        if (isFlex) side.append(segmented(el, "flex-wrap", [["nowrap", "No wrap"], ["wrap", "Wrap"]]));
        const row = document.createElement("div");
        row.className = "align-row row";
        row.append(alignPad(el), side);
        children.push(row);
        if (isGrid || (isFlex && cs.flexWrap !== "nowrap")) {
          children.push(lbl(isGrid ? "Row and column gap" : "Gap between lines"));
          children.push(grid("grid2", numberField(el, "row-gap", "↕", { min: 0 }), numberField(el, "column-gap", "↔", { min: 0 })));
        }
        scroll.append(sectionAction(section(isFlex ? "Auto layout" : "Grid layout", ...children), "Remove", "Back to normal flow (⇧A)", () => toggleAutoLayout(el)));
      } else if (kids(el).some((c) => c.getClientRects().length > 0) && !/^(inline|contents)$/.test(cs.display)) {
        scroll.append(sectionAction(section("Auto layout"), "＋ Add", "Lay the children out in a row or column with a gap (⇧A)", () => toggleAutoLayout(el)));
      }

      // How it sits inside a flex or grid parent.
      const pcs = el.parentElement ? getComputedStyle(el.parentElement) : null;
      if (pcs && /flex|grid/.test(pcs.display) && !/^(absolute|fixed)$/.test(cs.position)) {
        const across = pcs.display.includes("grid") || pcs.flexDirection.startsWith("row") ? "Vertical" : "Horizontal";
        scroll.append(section("In parent layout",
          lbl(`${across} alignment`),
          segmented(el, "align-self", [["auto", "Auto"], ["flex-start", "Start"], ["center", "Center"], ["flex-end", "End"], ["stretch", "Stretch"]]),
        ));
      }

      scroll.append(section("Size",
        grid("size-row", sizeControl(el, "width", "Width"), sizeControl(el, "height", "Height")),
        tapTargetRow(el),
        ...(cleanPanel ? [] : [
          lbl("Min / max width"),
          grid("grid2", numberField(el, "min-width", "↤", { min: 0 }), numberField(el, "max-width", "↦", { min: 0 })),
          lbl("Content"),
          segmented(el, "overflow", [["visible", "Visible"], ["hidden", "Clip"], ["auto", "Scroll"]]),
        ]),
      ));

      scroll.append(positionSection(el));

      const setMargins = (pairs) => pairs.forEach(([p, v]) => setStyle(el, p, v));
      scroll.append(section("Spacing",
        boxModel(el),
        quickRow(
          ["Center", "Center horizontally with auto side margins", () => setMargins([["margin-left", "auto"], ["margin-right", "auto"]])],
          ["Margin 0", "Remove all margins", () => setMargins(GROUPS.margin.map((p) => [p, "0px"]))],
          ["Pad 0", "Remove all padding", () => setMargins(GROUPS.padding.map((p) => [p, "0px"]))],
        ),
      ));

      const hasText = (el.innerText || "").trim().length > 0;
      if (hasText) {
        scroll.append(section("Text",
          grid("grid2", numberField(el, "font-size", "Sz", { min: 1 }), selectField(el, "font-weight", "Wt", ["300", "400", "500", "600", "700", "800"])),
          grid("grid2 row", numberField(el, "line-height", "LH", { step: 0.05, min: 0 }), numberField(el, "letter-spacing", "LS", { step: 0.1 })),
          lbl("Color"),
          colorField(el, "color"),
          contrastRow(el),
          lbl("Align"),
          segmented(el, "text-align", [["left", "Left"], ["center", "Center"], ["right", "Right"]]),
        ));
      }

      const image = imageSection(el);
      if (image) scroll.append(image);
      scroll.append(section("Fill & border",
        ...fillControls(el),
        lbl("Corner radius"),
        linkedGroup(el, "border-radius", ["↖", "↗", "↘", "↙"], "◜"),
        lbl("Border"),
        grid("grid2", numberField(el, "border-top-width", "W", { min: 0 }), colorField(el, "border-top-color")),
        lbl("Opacity"),
        numberField(el, "opacity", "%", { step: 0.05, min: 0 }),
      ));

      const shadowInput = document.createElement("textarea");
      shadowInput.value = computed(el, "box-shadow");
      shadowInput.style.minHeight = "40px";
      shadowInput.addEventListener("change", () => setStyle(el, "box-shadow", shadowInput.value.trim()));
      shadowInput.addEventListener("keydown", (e) => e.stopPropagation());
      scroll.append(section("Shadow", shadowInput));
      const motion = motionSection(el);
      if (motion) { motion.classList.add("adv"); scroll.append(motion); }

      const tweak = state.tweaks.get(keyOf(el));
      const note = document.createElement("textarea");
      note.placeholder = "Note for Claude about this element, e.g. \"apply to every card like this\"";
      note.value = tweak ? tweak.note : "";
      note.addEventListener("input", () => {
        const t = tweakFor(el);
        if (t.batchId) withdraw(t.batchId);
        t.note = note.value;
        cleanup(t);
        persist();
        renderChanges();
      });
      note.addEventListener("keydown", (e) => e.stopPropagation());
      const scope = document.createElement("div");
      scope.className = "seg";
      scope.style.marginBottom = "6px";
      const isNarrow = !!(tweak && tweak.scope && tweak.scope.kind === "viewport");
      const bp = breakpointScope(innerWidth);
      for (const [kind, label] of [["all", "All screen widths"], ["viewport", bp ? bp.label : `Only at ${innerWidth}px`]]) {
        const b = document.createElement("button");
        b.textContent = label;
        b.title = kind === "all" ? "Change it everywhere" : bp ? `Written as @media ${bp.query}, a breakpoint this project already uses` : "Change it only around this screen width (Claude adds a media query)";
        if ((kind === "viewport") === isNarrow) b.classList.add("on");
        b.addEventListener("click", () => {
          const t = tweakFor(el);
          if (t.batchId) withdraw(t.batchId);
          t.scope = kind === "viewport" ? { kind, width: innerWidth, query: bp ? bp.query : undefined, label: bp ? bp.label : undefined } : undefined;
          cleanup(t);
          persist();
          render();
        });
        scope.append(b);
      }
      const reach = document.createElement("div");
      reach.className = "seg";
      reach.style.marginBottom = "6px";
      const everywhere = tweak ? tweak.reach === "all" : state.pendingReach === keyOf(el);
      for (const [kind, label, title] of [["one", "This element", "Only this element changes (shared styles get an override for it)"], ["all", "Everywhere", "Edit the CSS rule itself: every element and component instance that uses it changes"]]) {
        const b = Object.assign(document.createElement("button"), { textContent: label, title });
        if ((kind === "all") === everywhere) b.classList.add("on");
        b.addEventListener("click", () => setReach(el, kind));
        reach.append(b);
      }
      const shared = everywhere ? reachCount(el) : null;
      const reachNote = shared ? lbl(`Previewing on ${shared} element${shared === 1 ? "" : "s"} on this screen`) : null;
      const applyTo = section("Apply to", reach, reachNote, scope, note);
      applyTo.classList.add("adv");
      scroll.append(applyTo);
      }
    }

    const changes = document.createElement("div");
    changes.className = "changes";
    panel.append(changes);
    const foot = document.createElement("div");
    foot.className = "foot";
    panel.append(foot);
    renderChanges();
  }

  function summarize(tweak) {
    const parts = Object.entries(tweak.changes).map(([k, c]) => `${c.state ? ":" + c.state + " " : ""}${changeProp(k, c)} ${short(c.from)} → ${short(c.to)}`);
    if (tweak.scope && tweak.scope.kind === "viewport") parts.push(`only at ${tweak.scope.width}px wide`);
    if (tweak.reach === "all") parts.push("everywhere this style is used");
    if (tweak.text) parts.push(`text → "${tweak.text.to.slice(0, 30)}"`);
    if (tweak.move && tweak.el.parentElement) {
      const list = kids(tweak.el.parentElement), i = list.indexOf(tweak.el);
      const n = list[i > 0 ? i - 1 : i + 1];
      parts.push(`moved ${i > 0 ? "after" : "before"} ${n ? n.tagName.toLowerCase() + (n.classList[0] ? "." + n.classList[0] : "") : "its sibling"}`);
    }
    if (tweak.removed) parts.push("removed");
    if (tweak.insert) parts.push(tweak.insert.kind === "copy" ? "new copy" : tweak.insert.kind === "component" ? `new <${tweak.insert.component.name}>` : `new ${tweak.insert.basic || tweak.insert.tag}`);
    for (const [name, p] of Object.entries(tweak.props || {})) parts.push(`${name}: ${short(String(p.from))} → ${short(String(p.to))}`);
    if (tweak.note) parts.push(`note: ${tweak.note.slice(0, 40)}`);
    return parts;
  }

  function short(v) {
    if (v === undefined) return "";
    if (/^rgba?\(/.test(v)) return prettyColor(v);
    return v.length > 24 ? v.slice(0, 22) + "…" : v;
  }

  function renderChanges() {
    const box = panel.querySelector(".changes");
    const foot = panel.querySelector(".foot");
    if (!box || !foot) return;
    box.innerHTML = "";
    foot.innerHTML = "";
    const list = [...state.tweaks.values()];
    const drafts = list.filter((t) => !t.batchId);
    const h = document.createElement("h4");
    h.style.cssText = "margin:0 0 4px;font-size:11px;font-weight:600;display:flex;justify-content:space-between;align-items:center";
    h.textContent = list.length ? `Changes · ${list.length} element${list.length > 1 ? "s" : ""}` : "No changes yet";
    box.append(h);
    if (state.unheard) {
      const w = document.createElement("div");
      w.className = "unheard";
      w.innerHTML = "<b>No Claude Code session is picking these up.</b><span>Open Claude Code in this project with the ui-tweaks mod (or run <code>/studio</code> there), and what's waiting is applied.</span>";
      box.append(w);
    }
    let others = [];
    try { others = (JSON.parse(localStorage.getItem(STORE_KEY) || "null") || { drafts: [] }).drafts.filter((d) => d.at && d.at !== here() && !list.some((t) => t.at === d.at && t.element.selector === d.selector)); } catch {}
    if (others.length) {
      const o = document.createElement("div");
      o.className = "el-meta";
      o.style.margin = "0 0 6px";
      const screens = [...new Set(others.map((d) => d.at))];
      o.textContent = `+ ${others.length} unsent on ${screens.length === 1 ? "another screen" : screens.length + " other screens"}: open ${screens.length === 1 ? "it" : "them"} to see and send.`;
      o.title = screens.join("\n");
      box.append(o);
    }
    for (const t of list) {
      const row = document.createElement("div");
      row.className = "change";
      const what = document.createElement("div");
      what.className = "what";
      const b = document.createElement("b");
      const comp = t.element.react && t.element.react.components[0];
      b.textContent = (comp ? comp.name + " · " : "") + (t.element.classes[0] ? "." + t.element.classes[0] : t.element.tag);
      if (t.batchId) {
        const pill = document.createElement("span");
        pill.className = "pill" + (t.skipped ? " warn" : "");
        pill.textContent = t.skipped ? "skipped" : "applying…";
        b.append(pill);
      }
      const s = document.createElement("span");
      s.textContent = summarize(t).join(" · ") + (t.skipped ? ` — skipped: ${t.skipped}` : "");
      what.append(b, s);
      what.addEventListener("click", () => t.el.isConnected && select(t.el));
      const undo = document.createElement("button");
      undo.className = "icon";
      undo.textContent = "↺";
      undo.title = "Revert this element";
      undo.addEventListener("click", () => {
        if (t.batchId) withdraw(t.batchId);
        revertTweak(t);
        persist();
        render();
      });
      row.append(what, undo);
      box.append(row);
    }
    for (const issue of state.verifyIssues) {
      const row = document.createElement("div");
      row.className = "change";
      const what = document.createElement("div");
      what.className = "what";
      const b = document.createElement("b");
      b.textContent = issue.label;
      const pill = document.createElement("span");
      pill.className = "pill warn";
      pill.textContent = "source differs";
      b.append(pill);
      const s = document.createElement("span");
      s.textContent = `${issue.prop}: the preview had ${issue.expected}, the source gives ${issue.got}`;
      what.append(b, s);
      what.addEventListener("click", () => issue.el && issue.el.isConnected && select(issue.el));
      const fix = document.createElement("button");
      fix.className = "btn ghost";
      fix.textContent = "Re-apply";
      fix.title = "Put the preview back as a draft with a note, so Haiku finds why the written rule doesn't win";
      fix.addEventListener("click", () => {
        const el = issue.el && issue.el.isConnected ? issue.el : document.querySelector(issue.selector);
        state.verifyIssues = state.verifyIssues.filter((i) => i !== issue);
        if (!el) return render();
        setStyle(el, issue.prop, issue.expected);
        const t = tweakFor(el);
        t.note = `A previous write left ${issue.prop} at ${issue.got} but the design wants ${issue.expected}. Find which rule wins and fix that one.`;
        persist();
        render();
      });
      const dismiss = document.createElement("button");
      dismiss.className = "icon";
      dismiss.textContent = "×";
      dismiss.title = "Dismiss";
      dismiss.addEventListener("click", () => {
        state.verifyIssues = state.verifyIssues.filter((i) => i !== issue);
        renderChanges();
      });
      row.append(what, fix, dismiss);
      box.append(row);
    }
    if (state.codePreview) {
      const cp = state.codePreview;
      const wrap = document.createElement("div");
      wrap.className = "code-preview";
      const head = document.createElement("div");
      head.className = "el-meta";
      const direct = cp.direct.length, queued = cp.queued.length;
      head.textContent = (direct ? `${direct} written directly` : "Nothing written directly") + (queued ? ` · ${queued} for Haiku (${[...new Set(cp.queued.map((q) => q.reason))].filter(Boolean).join("; ")})` : "") + " · ";
      const close = document.createElement("a");
      close.textContent = "close";
      close.href = "#";
      close.style.color = "var(--accent)";
      close.addEventListener("click", (e) => {
        e.preventDefault();
        state.codePreview = null;
        renderChanges();
      });
      head.append(close);
      wrap.append(head);
      for (const f of cp.files) {
        const file = document.createElement("div");
        file.className = "diff-file";
        const name = document.createElement("div");
        name.className = "diff-name";
        name.textContent = f.path;
        const pre = document.createElement("pre");
        for (const line of f.diff.split("\n").slice(2)) {
          const span = document.createElement("span");
          span.className = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : "";
          span.textContent = line + "\n";
          pre.append(span);
        }
        file.append(name, pre);
        wrap.append(file);
      }
      box.append(wrap);
    }
    if (state.update) {
      const u = state.update;
      const row = document.createElement("div");
      row.className = "change";
      const what = document.createElement("div");
      what.className = "what";
      const b = document.createElement("b");
      const s = document.createElement("span");
      if (u.installing) {
        b.textContent = "Updating Tweak Kit…";
        s.textContent = u.command;
      } else if (u.installed) {
        b.textContent = "Tweak Kit updated";
        s.textContent = "Restart the dev server to use it";
      } else {
        b.textContent = u.moved ? "Tweak Kit moved" : `Tweak Kit: ${u.behind} update${u.behind === 1 ? "" : "s"}`;
        s.textContent = u.error ? "Couldn't install: " + u.error : (u.latest || []).join(" · ") || "Reinstall from the new repo";
      }
      what.append(b, s);
      row.append(what);
      if (!u.installing && !u.installed) {
        const copy = document.createElement("button");
        copy.className = "btn ghost";
        copy.textContent = "Copy command";
        copy.title = u.command + ", then restart the dev server";
        copy.addEventListener("click", async () => {
          await navigator.clipboard.writeText(u.command).catch(() => {});
          toast("Copied: " + u.command);
        });
        row.append(copy);
      }
      box.append(row);
    }
    // Applying right now, in Claude Code: say who, so it's clear when an AI agent is doing the work.
    if (state.running) {
      const row = document.createElement("div");
      row.className = "change running";
      const what = document.createElement("div");
      what.className = "what";
      const b = document.createElement("b");
      const n = state.running.count;
      b.append(Object.assign(document.createElement("i"), { className: "spin" }), `Applying ${n} tweak${n === 1 ? "" : "s"}`, byTag(state.running.by));
      const s = document.createElement("span");
      s.textContent = state.running.by === "claude" ? "Claude is editing the source in your Claude Code session" : "A Haiku agent is editing the source in Claude Code; previews stay until it's done";
      what.append(b, s);
      row.append(what);
      box.append(row);
    }
    if (state.lastApply) {
      const row = document.createElement("div");
      row.className = "change applied";
      const what = document.createElement("div");
      what.className = "what";
      const b = document.createElement("b");
      const n = state.lastApply.count;
      // An agent can edit files without any tweak checking out (e.g. a class added but no rule): say so.
      b.textContent = n ? `Applied ${n} tweak${n === 1 ? "" : "s"}` : "Edited, nothing verified";
      if (!n) b.title = "The agent changed these files but none of its tweaks checked out; Undo apply reverts them";
      // Who did it, then the files it touched.
      const s = document.createElement("span");
      s.className = "files with-tag";
      s.append(byTag(state.lastApply.by), Object.assign(document.createElement("em"), { textContent: state.lastApply.files.join(", ") }));
      s.title = state.lastApply.files.join(", ");
      what.append(b, s);
      const undoApply = document.createElement("button");
      undoApply.className = "btn ghost";
      undoApply.textContent = "Undo apply";
      undoApply.title = "Put those files back as they were before this apply";
      undoApply.addEventListener("click", () => {
        undoApply.disabled = true;
        void undoLastApply();
      });
      row.append(what, undoApply);
      box.append(row);
    }
    const general = document.createElement("textarea");
    general.placeholder = "Overall note for Claude (optional)";
    general.value = state.note;
    general.style.marginTop = "6px";
    general.style.minHeight = "34px";
    general.addEventListener("input", () => {
      state.note = general.value;
      persist();
    });
    general.addEventListener("keydown", (e) => e.stopPropagation());
    if (list.length) box.append(general);

    const reset = document.createElement("button");
    reset.className = "btn ghost";
    reset.textContent = "Reset";
    reset.title = "Revert every preview";
    reset.disabled = !list.length;
    reset.addEventListener("click", resetAll);
    const copy = document.createElement("button");
    copy.className = "btn ghost";
    copy.textContent = "Copy";
    copy.title = "Copy the tweaks as JSON (paste into any chat)";
    copy.disabled = !list.length;
    copy.addEventListener("click", async () => {
      await navigator.clipboard.writeText(JSON.stringify(buildBatch(list), null, 2));
      toast("Copied tweaks as JSON");
    });
    const sendBtn = document.createElement("button");
    sendBtn.className = "btn primary";
    sendBtn.textContent = drafts.length ? `Send ${drafts.length} to Claude` : "Send to Claude";
    sendBtn.disabled = !drafts.length;
    sendBtn.addEventListener("click", () => send(drafts));
    const codeBtn = document.createElement("button");
    codeBtn.className = "btn ghost";
    codeBtn.textContent = "Code";
    codeBtn.title = "Show the code a Send would write directly, as a diff (nothing is written)";
    codeBtn.disabled = !drafts.length;
    codeBtn.addEventListener("click", previewCode);
    const instant = document.createElement("button");
    instant.className = "btn ghost instant-toggle" + (state.instant ? " on" : "");
    instant.textContent = state.instant ? "⚡ On" : "⚡";
    instant.title = state.instant ? "Instant mode is on: each change is applied to the source about a second after you make it. Click to turn off" : "Instant mode: apply each change to the source about a second after you make it, without pressing Send";
    instant.addEventListener("click", () => {
      state.instant = !state.instant;
      try { localStorage.setItem(INSTANT_KEY, state.instant ? "1" : ""); } catch {}
      toast(state.instant ? "Instant mode on: changes apply as you make them" : "Instant mode off: press Send to apply");
      if (state.instant) scheduleInstant();
      renderChanges();
    });
    if (state.instant) {
      sendBtn.textContent = drafts.length ? `Applying ${drafts.length}…` : "Changes apply as you make them";
      if (!drafts.length) sendBtn.classList.add("instant-idle");
      sendBtn.title = "Instant mode sends each change by itself; click to send now";
    }
    if (cleanPanel) {
      // Like a design tool: how many edits, throw them away, or build them into the code.
      const count = Object.assign(document.createElement("span"), { className: "edit-count", textContent: "✎ " + list.length, title: list.length ? summarize(list[list.length - 1]).join(" · ") : "No edits yet" });
      reset.textContent = "Discard all";
      if (!state.instant) { sendBtn.textContent = drafts.length ? `Build ${drafts.length}` : "Build"; sendBtn.title = "Write your edits into the code"; }
      foot.append(count, reset, sendBtn);
      return;
    }
    foot.append(reset, copy, codeBtn, instant, sendBtn);
  }

  // ---------- instant mode ----------
  // Sends what you changed once you've paused (no drag, no field being typed in) for a moment.
  const INSTANT_KEY = "ui-tweaks:instant";
  try { state.instant = localStorage.getItem(INSTANT_KEY) === "1"; } catch {}
  let instantTimer = 0;
  function scheduleInstant() {
    if (!state.instant || !ownsPanel()) return;
    clearTimeout(instantTimer);
    instantTimer = setTimeout(() => {
      const typing = panel.ownerDocument.activeElement && /^(INPUT|TEXTAREA)$/.test(panel.ownerDocument.activeElement.tagName) && panel.contains(panel.ownerDocument.activeElement) && panel.ownerDocument.activeElement.closest(".ask-box, .changes");
      if (state.dragStamp || drag || spacingDrag || state.placing || typing) return scheduleInstant();
      const drafts = [...state.tweaks.values()].filter((t) => !t.batchId && t.el.isConnected && (!t.at || t.at === here()));
      if (drafts.length) send(drafts);
    }, 1100);
  }

  function buildBatch(list) {
    return {
      page: { url: location.href, path: location.pathname, title: document.title },
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio: devicePixelRatio },
      root: ROOT || undefined,
      note: state.note || undefined,
      tweaks: list.map((t) => ({
        element: t.element,
        changes: Object.fromEntries(Object.entries(t.changes).map(([k, c]) => [k, { prop: changeProp(k, c), state: c.state, from: c.from, to: c.to, authoredIn: c.authoredIn, inlineBefore: c.inlineBefore }])),
        scope: t.scope && t.scope.kind === "viewport" ? t.scope : undefined,
        warnings: t.el.isConnected ? hiddenReasons(t).map((w) => w.text) : undefined,
        text: t.text || undefined,
        move: t.move || undefined,
        remove: t.removed || undefined,
        insert: t.insert ? { ...t.insert, html: undefined, parentSelector: undefined, ...(t.el.isConnected ? { ...insertWhere(t.el), parent: describe(t.el.parentElement) } : {}) } : undefined,
        props: t.props && Object.keys(t.props).length ? t.props : undefined,
        component: t.component || undefined,
        reach: t.reach || undefined,
        note: t.note || undefined,
      })),
    };
  }

  // Refresh descriptions: the DOM may have changed since the first edit.
  // A moved element keeps the selector of its original place, which is where the source has it.
  function refreshDescriptions(list) {
    list.forEach((t) => {
      if (!t.el.isConnected) return;
      t.element = describe(t.el);
      if (t.move) t.move = moveInfo(t.el, t.move.fromIndex);
    });
  }

  // Dry run of a Send: the code it would write, as diffs, and what is left for Haiku.
  async function previewCode() {
    const drafts = [...state.tweaks.values()].filter((t) => !t.batchId);
    if (!drafts.length) return;
    try {
      refreshDescriptions(drafts);
      const res = await fetch(API + "/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(buildBatch(drafts)) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || res.statusText);
      state.codePreview = body;
      renderChanges();
    } catch (error) {
      toast("Couldn't preview the code. (" + error.message + ")");
    }
  }

  // A sent tweak that has left the queue is in the source now, so its preview is dropped and the page shows
  // what the source says. Compare that with what the preview showed: a difference means the write didn't
  // reproduce the design (a rule that wins, a token that resolves differently, a selector that missed).
  const sameValue = (a, b) => {
    if (a === b) return true;
    const num = /-?\d*\.?\d+/g;
    const na = String(a).match(num), nb = String(b).match(num);
    if (!na || !nb || na.length !== nb.length || String(a).replace(num, "#") !== String(b).replace(num, "#")) return false;
    const tolerance = /px/.test(String(a)) ? 0.5 : 0.01;
    return na.every((n, i) => Math.abs(parseFloat(n) - parseFloat(nb[i])) <= tolerance);
  };
  function verifyApplied(checks, attempt = 0) {
    setTimeout(() => {
      const bad = [];
      for (const c of checks) {
        let el = c.el;
        if (!el.isConnected) {
          try { el = document.querySelector(c.selector); } catch { el = null; }
        }
        if (!el) continue; // gone or re-rendered elsewhere: nothing to compare
        const got = computed(el, c.prop);
        if (!sameValue(got, c.expected)) bad.push({ ...c, el, got });
      }
      if (!bad.length) return;
      if (attempt < 6) return verifyApplied(bad, attempt + 1); // a transition, or a big stylesheet still reloading
      for (const b of bad) {
        state.verifyIssues = state.verifyIssues.filter((i) => !(i.selector === b.selector && i.prop === b.prop));
        state.verifyIssues.push({ selector: b.selector, label: b.label, prop: b.prop, expected: b.expected, got: b.got, at: here(), el: b.el });
      }
      renderChanges();
      toast(`The source doesn't match the preview: ${bad[0].prop} is ${bad[0].got}, the preview had ${bad[0].expected}${bad.length > 1 ? ` (+${bad.length - 1} more)` : ""}`);
    }, attempt ? 900 : 1200);
  }

  // ---------- pictures for History ----------
  // The screen as an SVG (the page's markup and styles in a foreignObject), at the window's size.
  // A picture of the screen as a PNG (⇧⌘C / Export on the canvas): the SVG above with its images inlined, drawn at `scale`.
  async function screenPng(scale = 2) {
    const body = document.body.cloneNode(true);
    const live = [...document.body.querySelectorAll("img")], copies = [...body.querySelectorAll("img")];
    await Promise.all(copies.map(async (img, i) => {
      const src = live[i] && (live[i].currentSrc || live[i].src);
      if (!src || src.startsWith("data:")) return;
      try {
        const blob = await (await fetch(src)).blob();
        const data = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
        img.setAttribute("src", data);
        img.removeAttribute("srcset");
      } catch {}
    }));
    // Entry animations would be caught at their first frame: jump them to the end.
    const svg = screenSvg(body).replace("<head><style>", "<head><style>*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important}</style><style>");
    const pic = new Image();
    pic.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await pic.decode();
    const c = document.createElement("canvas");
    c.width = innerWidth * scale;
    c.height = innerHeight * scale;
    const g = c.getContext("2d");
    g.fillStyle = getComputedStyle(document.body).backgroundColor === "rgba(0, 0, 0, 0)" ? getComputedStyle(document.documentElement).backgroundColor : getComputedStyle(document.body).backgroundColor;
    if (g.fillStyle !== "rgba(0, 0, 0, 0)") g.fillRect(0, 0, c.width, c.height);
    g.scale(scale, scale);
    g.drawImage(pic, 0, 0);
    return await new Promise((r) => c.toBlob(r, "image/png"));
  }
  function screenSvg(clone) {
    const xml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const css = [];
    for (const sheet of document.styleSheets) {
      if (sheet.ownerNode && isOwn(sheet.ownerNode)) continue;
      try { css.push([...sheet.cssRules].map((r) => r.cssText).join("\n")); } catch {}
    }
    const body = clone || document.body.cloneNode(true);
    body.querySelectorAll("script, ui-tweaks-overlay, iframe, video, canvas, noscript, template").forEach((n) => n.remove());
    const html = document.documentElement;
    const attrs = ["class", "style", "data-theme", "dir"].map((k) => (html.getAttribute(k) ? " " + k + '="' + xml(html.getAttribute(k)).replace(/"/g, "&quot;") + '"' : "")).join("");
    const w = innerWidth, h = innerHeight;
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + " " + h + '"><foreignObject width="100%" height="100%"><html xmlns="http://www.w3.org/1999/xhtml"' + attrs + "><head><style>" + xml(css.join("\n")) + "</style></head>" + new XMLSerializer().serializeToString(body) + "</html></foreignObject></svg>";
  }
  // Before (the source as it is: previews off) and after (with them), sent just ahead of an apply; the dev
  // server pins them to the History entry that apply makes.
  function shootForHistory() {
    if (!ownsPanel()) return;
    try {
      const was = !!state.comparing;
      compare(true);
      const before = screenSvg();
      compare(was);
      const after = screenSvg();
      if (before.length + after.length > 8_000_000) return;
      fetch(API + "/history-shots", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ before, after }) }).catch(() => {});
    } catch {}
  }

  async function send(list) {
    if (!list.length) return;
    shootForHistory();
    try {
      refreshDescriptions(list);
      state.codePreview = null;
      const res = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(buildBatch(list)) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || res.statusText);
      list.forEach((t, i) => Object.assign(t, { batchId: body.id, sentId: `${body.id}-${i}`, skipped: null }));
      state.sentBatches.set(body.id, list.map((t) => t.key));
      state.note = "";
      persist();
      render();
      const direct = (body.direct || []).length, queued = (body.queued || []).length;
      const c = body.commit;
      const committed = c ? (c.ok ? ` · committed ${c.sha}` : ` · not committed: ${c.reason}`) : "";
      toast(
        (queued === 0 ? `Applied ${direct} directly ✓`
        : direct === 0 ? "Sent. Haiku is applying it to the source…"
        : `Applied ${direct} directly · Haiku is doing the other ${queued}…`) + committed,
      );
    } catch (error) {
      toast("Couldn't reach the tweaks server. Use Copy instead. (" + error.message + ")");
    }
  }

  // Take a sent batch back from Claude's queue; its other tweaks become drafts again.
  function withdraw(id) {
    state.sentBatches.delete(id);
    for (const t of state.tweaks.values()) if (t.batchId === id) Object.assign(t, { batchId: null, sentId: null, skipped: null });
    fetch(API + "/" + encodeURIComponent(id), { method: "DELETE" }).catch(() => {});
  }

  // Once Claude has applied a batch (it leaves pending.json), drop its previews: the source has them now.
  let lastVersion = null;
  async function poll() {
    try {
      const res = await fetch(API + "/status", { cache: "no-store" });
      const { pendingIds, pendingTweaks = [], version, lastApply = null, update = null, asks = [], running = null, listener = null } = await res.json();
      const skillsNow = JSON.stringify((listener && listener.skills) || []);
      if (listener && listener.skills && skillsNow !== JSON.stringify(state.designSkills || [])) {
        state.designSkills = listener.skills;
        if (STUDIO && STUDIO.__studio && STUDIO.__studio.designSkills) STUDIO.__studio.designSkills(listener.skills);
        if (state.isOpen && !state.selected) renderPanel();
      }
      // Nobody to apply what's waiting: no Claude Code session with the mod has checked in for 30s.
      const waitingOnClaude = pendingTweaks.some((p) => !p.skipped) || asks.some((a) => a.status === "waiting");
      const unheard = waitingOnClaude && !running && (!listener || listener.ago > 30000);
      if (unheard !== !!state.unheard) {
        state.unheard = unheard;
        if (state.isOpen) renderChanges();
      }
      if (JSON.stringify(running) !== JSON.stringify(state.running)) {
        state.running = running;
        if (state.isOpen) renderChanges();
      }
      const asksNow = JSON.stringify(asks);
      if (asksNow !== state.asksJson) {
        state.asksJson = asksNow;
        for (const a of asks) {
          if (ownsPanel()) placeStates(a);
          const before = (state.asks || []).find((o) => o.id === a.id);
          if (ownsPanel() && before && before.status !== a.status && a.page === here()) {
            if (a.status === "done") toast(a.kind === "states" ? `Every state is ready: ${(a.states || []).length} added to your screens` : a.kind === "edit" ? `Claude finished: ${a.summary || (a.files || []).join(", ")}` : a.kind === "paper" || a.kind === "paper-pull" ? a.summary || "Sent to Claude Code" : "Variations are ready in the panel");
            if (a.status === "failed") toast(a.needs ? `Claude has a question: ${a.needs}` : `Claude couldn't do it: ${a.error || ""}`);
          }
        }
        state.asks = asks;
        if (state.isOpen) renderAskList(panel.querySelector(".ask-list"));
      }
      if (JSON.stringify(update) !== JSON.stringify(state.update)) {
        state.update = update;
        if (state.isOpen) renderChanges();
      }
      if (JSON.stringify(lastApply) !== JSON.stringify(state.lastApply)) {
        state.lastApply = lastApply;
        if (state.isOpen) renderChanges();
      }
      if (LIVE_RELOAD && version && lastVersion && version !== lastVersion) {
        persist();
        location.reload();
        return;
      }
      lastVersion = version;
      if (!ownsPanel()) return; // the owning frame settles the queue; this one mirrors it
      // A sent tweak that left the queue is in the source now: drop its preview.
      const waiting = new Map(pendingTweaks.map((p) => [p.id, p.skipped || null]));
      let applied = 0, structural = false;
      const newlySkipped = [];
      const verify = [];
      for (const t of [...state.tweaks.values()]) {
        if (!t.sentId) continue;
        if (waiting.has(t.sentId)) {
          const reason = waiting.get(t.sentId);
          if (reason !== (t.skipped || null)) {
            t.skipped = reason;
            if (reason) newlySkipped.push(reason);
          }
          continue;
        }
        state.tweaks.delete(t.key);
        if (t.el.isConnected && !t.insert && !t.removed) {
          const label = (t.element.classes[0] ? "." + t.element.classes[0] : t.element.tag);
          for (const [key, change] of Object.entries(t.changes)) {
            if (change.state || change.to === undefined) continue; // state previews can't be read without forcing the state
            const prop = changeProp(key, change);
            verify.push({ el: t.el, selector: t.element.selector, label, prop, expected: computed(t.el, prop) });
          }
        }
        for (const [key, change] of Object.entries(t.changes)) clearChange(t.el, key, change);
        if (t.insert) t.el.remove();
        if (t.move || t.removed || t.insert) structural = true;
        state.undo = state.undo.filter((u) => u.key !== t.key);
        applied++;
      }
      for (const id of [...state.sentBatches.keys()]) if (!pendingIds.includes(id)) state.sentBatches.delete(id);
      if (structural) {
        // React reuses nodes by position, so a moved or removed node can't be squared with the new source in place.
        persist();
        location.reload();
        return;
      }
      if (verify.length) verifyApplied(verify);
      if (applied || newlySkipped.length) {
        persist();
        render();
        const parts = [];
        if (applied) parts.push(`Applied ${applied} tweak${applied > 1 ? "s" : ""} to the source ✓`);
        if (newlySkipped.length) parts.push(`${newlySkipped.length} skipped: ${newlySkipped[0]}`);
        toast(parts.join(" · "));
      }
    } catch {}
  }
  // The frame showing the panel checks often; studio frames in the background less.
  (function tick() {
    (document.hidden ? Promise.resolve() : poll()).finally(() => setTimeout(tick, !STUDIO || ownsPanel() ? 1500 : 5000));
  })();

  function resetAll() {
    state.restoring = null; // drafts never matched on this screen go too
    [...state.sentBatches.keys()].forEach(withdraw);
    [...state.tweaks.values()].forEach(revertTweak);
    state.undo = [];
    state.note = "";
    persist();
    render();
  }

  /** Replaces a gradient fill with a solid color: the base color, else the gradient's last stop. */
  function makeSolid(el) {
    const base = rgbaOf(computed(el, "background-color")).a === 0
      ? toHex(splitTopLevel(computed(el, "background-image")).map((l) => (l.match(COLOR_TOKEN) || []).slice(-1)[0]).filter(Boolean).slice(-1)[0] || "#000")
      : computed(el, "background-color");
    setStyle(el, "background-color", base, true);
    setStyle(el, "background-image", "none");
  }

  async function undoLastApply(id) {
    try {
      const res = await fetch(API + "/undo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(id ? { id } : {}) });
      const body = await res.json();
      toast(res.ok ? `Undid ${body.undone > 1 ? body.undone + " applies" : "the apply"}: ${body.files.join(", ")} restored` : `Not undone: ${body.error}`);
      if (res.ok) state.lastApply = null;
    } catch (error) {
      toast("Couldn't reach the tweaks server (" + error.message + ")");
    }
    render();
  }

  function renderQuiet() {
    const count = launch.querySelector(".count");
    count.textContent = String(state.tweaks.size);
    count.classList.toggle("hidden", state.tweaks.size === 0);
    renderChanges();
  }

  function render() {
    if (STUDIO) state.isOpen = true;
    launch.classList.toggle("hidden", state.isOpen || !!STUDIO);
    // In the studio, a frame that doesn't own the docked panel shows none of its own.
    panel.classList.toggle("hidden", !state.isOpen || (STUDIO && !ownsPanel()));
    const count = launch.querySelector(".count");
    count.textContent = String(state.tweaks.size);
    count.classList.toggle("hidden", state.tweaks.size === 0);
    syncImagePreviews();
    if (state.isOpen) renderPanel();
  }

  function select(el, { keepAlso = false } = {}) {
    if (!keepAlso) state.also = [];
    if (state.selected && state.selected !== el) state.selected.removeAttribute("data-ui-tweak-force");
    state.selected = el;
    if (el && state.editState) el.setAttribute("data-ui-tweak-force", state.editState);
    updateStateSheet();
    state.expanded = {};
    if (STUDIO && el) {
      try {
        STUDIO.__studio && STUDIO.__studio.focus(window.frameElement);
      } catch {}
    }
    try { STUDIO && STUDIO.__studio && STUDIO.__studio.layerPicked && STUDIO.__studio.layerPicked(window.frameElement, el); } catch {}
    if (STUDIO && el && !ownsPanel()) return attachPopup(STUDIO);
    render();
  }

  function toggle(open = !state.isOpen) {
    if (STUDIO) return; // docked: the panel stays; Exit (⇱ or ✕) leaves the studio
    if (!open && state.popup) return dock(false);
    state.isOpen = open;
    if (!open) { state.hovered = null; state.showCheck = false; }
    render();
  }

  // ---------- pop-out window ----------
  // The panel moves into a same-origin window and keeps driving this page directly.
  // The window re-attaches to the page after reloads (HMR, live reload) by polling opener.__uiTweaks.
  const POPUP_NAME = "ui-tweaks-panel";
  const POPUP_SCRIPT = `
    let api = null;
    setInterval(() => {
      try {
        const next = window.opener && !window.opener.closed ? window.opener.__uiTweaks : null;
        if (next && next !== api) { api = next; api.attachPopup(window); }
        document.title = next ? "UI Tweaks · " + window.opener.location.pathname : "UI Tweaks (page closed)";
      } catch (e) {}
    }, 400);`;

  function popOut() {
    const height = Math.min(screen.availHeight - 40, 980);
    const win = window.open("", POPUP_NAME, `popup,width=320,height=${height},left=${Math.max(0, screen.availWidth - 340)},top=20`);
    if (!win) return toast("The browser blocked the pop-out window. Allow pop-ups for this page.");
    attachPopup(win);
  }

  function attachPopup(win) {
    const doc = win.document;
    if (!doc.getElementById("ui-tweaks-root")) {
      const css = shadow.querySelector("style").textContent.replace(/:host(?=\s*\{)/g, ":root");
      doc.open();
      doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>UI Tweaks</title><style>${css}
        html, body { margin: 0; height: 100%; background: #1e1e1e; overflow: hidden; }
        .panel { position: static; inset: auto; width: 100%; height: 100vh; border: 0; border-radius: 0; box-shadow: none; }
      </style></head><body><div id="ui-tweaks-root"></div><script>${POPUP_SCRIPT}<\/script></body></html>`);
      doc.close();
    }
    {
      // A page that brought its own root (the studio) still needs the panel's styles; refreshed on every
      // attach, so a frame with a newer kit (after an update or a reload) brings its styles along.
      let style = doc.getElementById("ui-tweaks-style");
      if (!style) {
        style = doc.createElement("style");
        style.id = "ui-tweaks-style";
        doc.head.appendChild(style);
      }
      const css = shadow.querySelector("style").textContent.replace(/:host(?=\s*\{)/g, ":root") +
        "\n.panel { position: static; inset: auto; width: 100%; height: 100vh; border: 0; border-radius: 0; box-shadow: none; }";
      if (style.textContent !== css) style.textContent = css;
    }
    const root = doc.getElementById("ui-tweaks-root");
    if (panel.ownerDocument !== doc || panel.parentNode !== root) root.replaceChildren(doc.adoptNode(panel));
    panel.classList.remove("left");
    if (state.popup !== win) {
      doc.addEventListener("keydown", onKey, true);
      doc.addEventListener("keydown", (e) => ownsPanel() && onAlt(e), true);
      doc.addEventListener("keyup", (e) => ownsPanel() && onKeyUp(e), true);
    }
    state.popup = win;
    state.isOpen = true;
    render();
  }

  // Who wrote an apply to the source: the kit itself (no model involved), a Haiku agent, Claude, or a token edit.
  function byTag(by) {
    const tag = document.createElement("span");
    const [text, title] = {
      direct: ["direct · no AI", "Written straight to your CSS/JSX by the kit; no model involved"],
      tokens: ["tokens · no AI", "A design token edit, written straight to your stylesheet"],
      claude: ["Claude", "Applied by Claude in your Claude Code session"],
    }[by] || ["Haiku agent", "Applied by a small Haiku agent in Claude Code (checked, logged and undoable)"];
    tag.className = "by-tag by-" + (by || "haiku");
    tag.textContent = text;
    tag.title = title;
    return tag;
  }

  function openStudio() {
    location.href = `${API}/studio?path=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
  }

  function leaveStudio() {
    persist();
    STUDIO.location.href = location.href;
  }

  function dock(keepOpen = true) {
    if (STUDIO) return leaveStudio();
    const win = state.popup;
    state.popup = null;
    shadow.appendChild(document.adoptNode(panel));
    state.isOpen = keepOpen;
    if (!keepOpen) state.hovered = null;
    try { if (win && !win.closed) win.close(); } catch {}
    render();
  }

  // The person closed the pop-out window: the panel comes back closed.
  setInterval(() => {
    if (state.popup && state.popup !== STUDIO && state.popup.closed) dock(false);
  }, 500);

  // ---------- spacing handles (Figma's pink ones) ----------
  // Drag a handle in a padding band to change that padding (Alt: all four sides, Shift: steps of 8),
  // or one between the children of a flex/grid element to change the gap.
  const reuse = (layer, n, cls) => {
    const box = $(layer);
    while (box.children.length < n) box.append(Object.assign(document.createElement("div"), { className: cls }));
    [...box.children].forEach((c, i) => c.classList.toggle("hidden", i >= n));
    return [...box.children].slice(0, n);
  };
  let spacingDrag = null;
  function drawSpacing(at) {
    if (!at) return void reuse(".sp-layer", 0, "sp-handle");
    if (spacingDrag) return; // the handle under the pointer stays put while it's dragged
    const { el, r, cs, pad: [pt, pr, pb, pl] } = at;
    const spots = [
      { prop: "padding-top", axis: "y", sign: 1, x: r.left + r.width / 2, y: r.top + Math.max(4, pt / 2) },
      { prop: "padding-bottom", axis: "y", sign: -1, x: r.left + r.width / 2, y: r.bottom - Math.max(4, pb / 2) },
      { prop: "padding-left", axis: "x", sign: 1, x: r.left + Math.max(4, pl / 2), y: r.top + r.height / 2 },
      { prop: "padding-right", axis: "x", sign: -1, x: r.right - Math.max(4, pr / 2), y: r.top + r.height / 2 },
    ];
    // Corner radius: a dot inside the top-left corner, dragged inward to round (Alt: that corner only).
    const rad = parseFloat(cs.borderTopLeftRadius) || 0;
    const inset = Math.min(Math.max(10, rad * 0.3 + 6), r.width / 4, r.height / 4);
    spots.push({ prop: "border-top-left-radius", axis: "xy", sign: 1, x: r.left + inset, y: r.top + inset, max: Math.min(r.width, r.height) / 2 });
    if (/flex|grid/.test(cs.display)) {
      const shown = kids(el).filter((c) => c.getClientRects().length > 0 && !/^(absolute|fixed)$/.test(getComputedStyle(c).position)).slice(0, 9);
      for (let i = 0; i + 1 < shown.length; i++) {
        const a = shown[i].getBoundingClientRect(), b = shown[i + 1].getBoundingClientRect();
        if (b.left >= a.right - 1 && Math.abs(a.top - b.top) < Math.max(a.height, b.height)) spots.push({ prop: "column-gap", axis: "x", sign: 1, x: (a.right + b.left) / 2, y: (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2 });
        else if (b.top >= a.bottom - 1) spots.push({ prop: "row-gap", axis: "y", sign: 1, x: (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2, y: (a.bottom + b.top) / 2 });
      }
    }
    reuse(".sp-layer", spots.length, "sp-handle").forEach((h, i) => {
      const sp = spots[i];
      const cls = "sp-handle " + (sp.axis === "xy" ? "r" : sp.axis === "y" ? "h" : "v");
      if (h.className !== cls) h.className = cls;
      h.style.left = sp.x + "px";
      h.style.top = sp.y + "px";
      h.title = sp.axis === "xy" ? "Corner radius: drag inward to round (Alt: this corner only), Shift for steps of 8" : `${sp.prop}: drag to change${sp.prop.startsWith("padding") ? " (Alt: all sides)" : ""}, Shift for steps of 8`;
      h.onpointerdown = (e) => startSpacingDrag(e, h, el, sp);
    });
  }
  function startSpacingDrag(e, h, el, sp) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    h.setPointerCapture(e.pointerId);
    h.classList.add("on");
    const v0 = parseFloat(computed(el, sp.prop)) || 0;
    const x0 = e.clientX, y0 = e.clientY;
    spacingDrag = sp;
    state.dragStamp = ++stampCounter;
    const move = (ev) => {
      if (sp.axis === "xy") {
        // Inward along the diagonal rounds more; the handle follows the pointer.
        const d = ((ev.clientX - x0) + (ev.clientY - y0)) / 2;
        let v = Math.max(0, Math.min(sp.max, Math.round(v0 + d * 1.5)));
        if (ev.shiftKey) v = Math.round(v / 8) * 8;
        for (const p of ev.altKey ? [sp.prop] : GROUPS["border-radius"]) setStyle(el, p, v + "px", true);
        h.style.left = sp.x + d + "px";
        h.style.top = sp.y + d + "px";
        tip(`${ev.altKey ? "top-left radius" : "radius"} ${v}`, ev.clientX, ev.clientY);
        return;
      }
      const d = (sp.axis === "y" ? ev.clientY - y0 : ev.clientX - x0) * sp.sign;
      let v = Math.max(0, Math.round(v0 + d));
      if (ev.shiftKey) v = Math.round(v / 8) * 8;
      const props = ev.altKey && sp.prop.startsWith("padding") ? GROUPS.padding : [sp.prop];
      for (const p of props) setStyle(el, p, v + "px", true);
      h.style[sp.axis === "y" ? "top" : "left"] = (sp.axis === "y" ? sp.y + (ev.clientY - y0) : sp.x + (ev.clientX - x0)) + "px";
      tip(`${ev.altKey && sp.prop.startsWith("padding") ? "padding" : sp.prop} ${v}`, ev.clientX, ev.clientY);
    };
    const up = () => {
      h.removeEventListener("pointermove", move);
      h.removeEventListener("pointerup", up);
      h.removeEventListener("pointercancel", up);
      h.classList.remove("on");
      spacingDrag = null;
      state.dragStamp = 0;
      tip("", 0, 0);
      render();
    };
    h.addEventListener("pointermove", move);
    h.addEventListener("pointerup", up);
    h.addEventListener("pointercancel", up);
  }

  // ---------- multi-select ----------
  // Shift-click adds elements; edits in the panel go to every selected element.
  function drawMulti(primary) {
    const also = (state.also || []).filter((n) => n.isConnected && n !== primary);
    reuse(".multi-layer", state.isOpen && primary ? also.length : 0, "multi-box").forEach((b, i) => place(b, also[i].getBoundingClientRect()));
  }
  function toggleAlso(t) {
    const also = state.also || [];
    state.also = also.includes(t) ? also.filter((n) => n !== t) : [...also, t];
    render();
  }
  // Every instance of the same component, or else every element with the same tag and classes.
  // ---------- make a component ----------
  // Claude turns the selected element into a reusable component (in the project's own style), uses it here,
  // and replaces copies of the same markup elsewhere in the source.
  function makeComponent(el) {
    const inst = componentInstance(el);
    if (inst && inst.usedAt) return toast(`This is already <${inst.name}>: edit that component, or select something inside it`);
    const d = describe(el);
    const guess = (d.classes.find((c) => !/--t[0-9a-z]{4}$/.test(c)) || d.tag).replace(/[-_]+(\w)/g, (_, c) => c.toUpperCase()).replace(/^\w/, (c) => c.toUpperCase());
    const name = (prompt("Name for the new component", guess) || "").trim();
    if (!name) return;
    if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) return toast("A component name starts with a capital letter, letters and digits only");
    const sig = (n) => n.tagName + "|" + [...n.classList].filter((c) => !/--t[0-9a-z]{4}$/.test(c)).sort().join(" ");
    const twins = [...document.body.querySelectorAll(el.tagName)].filter((n) => n !== el && !isOwn(n) && sig(n) === sig(el) && n.getClientRects().length).length;
    const instruction = `Make a reusable component named ${name} from this element (${d.selector}${d.react && d.react.jsxSource ? `, JSX at ${d.react.jsxSource}` : ""}). Put it in its own file next to the project's other components, following their conventions (file naming, styling approach, exports, types). Turn what differs between uses (text, images, links, handlers, variants) into props with sensible names and defaults; keep its look exactly the same. Replace this usage with <${name} …/>, and also replace copies of the same markup elsewhere in the source${twins ? ` (this screen has ${twins} other element${twins === 1 ? "" : "s"} that look the same)` : ""}, keeping each one's content. Don't change anything else.`;
    ask("edit", el, instruction);
  }

  function selectMatching(el) {
    const inst = componentInstance(el);
    const sig = (n) => n.tagName + "|" + [...n.classList].sort().join(" ");
    const same = [];
    for (const n of document.body.querySelectorAll(el.tagName)) {
      if (n === el || n === host || host.contains(n) || n.getClientRects().length === 0) continue;
      if (inst ? (componentInstance(n) || {}).name === inst.name : sig(n) === sig(el)) same.push(n);
      if (same.length >= 200) break;
    }
    state.also = same;
    toast(same.length ? `Selected ${same.length + 1} matching ${inst ? `<${inst.name}>` : el.tagName.toLowerCase() + (el.classList[0] ? "." + el.classList[0] : "")}: edits apply to all` : "Nothing else matches");
    render();
  }
  const selection = () => [state.selected, ...(state.also || [])].filter((n) => n && n.isConnected);

  // ---------- mouse: resize, move, reorder ----------
  const handles = [...shadow.querySelectorAll(".handle")];
  function drawHandles(r) {
    for (const h of handles) {
      const d = h.dataset.dir;
      // Small elements get corner handles only, so the element itself stays grabbable.
      const show = r && (d.length === 2 || (/[ns]/.test(d) ? r.width >= 28 : r.height >= 28));
      h.classList.toggle("hidden", !show);
      if (!show) continue;
      h.style.left = (d.includes("w") ? r.left : d.includes("e") ? r.right : r.left + r.width / 2) + "px";
      h.style.top = (d.includes("n") ? r.top : d.includes("s") ? r.bottom : r.top + r.height / 2) + "px";
    }
  }

  // Which offset moves an element on each axis: left/top, or right/bottom when it's pinned to that side.
  function authoredValue(el, prop) {
    const t = state.tweaks.get(keyOf(el));
    const own = t && t.changes[prop] && t.changes[prop].to;
    if (own !== undefined && own !== null) return own;
    const inline = el.style.getPropertyValue(prop);
    if (inline) return inline;
    const rule = matchedRules(el, prop)[0];
    return rule && rule.property === prop ? rule.value.replace(/\s*!important$/, "") : "";
  }
  function offsetAxes(el) {
    const set = (p) => { const v = authoredValue(el, p); return !!v && !/^auto/.test(v); };
    const pinned = computed(el, "position") !== "relative";
    const h = pinned && !set("left") && set("right") ? { prop: "right", sign: -1 } : { prop: "left", sign: 1 };
    const v = pinned && !set("top") && set("bottom") ? { prop: "bottom", sign: -1 } : { prop: "top", sign: 1 };
    for (const a of [h, v]) a.start = parseFloat(computed(el, a.prop)) || 0;
    return { h, v };
  }

  function tip(text, x, y) {
    const t = $(".drag-tip");
    if (!text) return t.classList.add("hidden");
    t.textContent = text;
    t.classList.remove("hidden");
    Object.assign(t.style, { left: x + 14 + "px", top: y + 16 + "px" });
  }
  function guide(cls, rect) {
    const g = $(cls);
    if (!rect) return g.classList.add("hidden");
    place(g, rect);
  }

  let drag = null; // pointer down on the selection, maybe dragging
  let suppressClickUntil = 0;

  function beginDrag(e, el) {
    drag = { el, x0: e.clientX, y0: e.clientY, started: false, free: e.metaKey || e.ctrlKey, kind: null };
    addEventListener("pointermove", dragMove, true);
    addEventListener("pointerup", dragEnd, true);
    addEventListener("pointercancel", dragEnd, true);
  }

  function startDrag() {
    const el = drag.el;
    const pos = computed(el, "position");
    state.dragStamp = ++stampCounter;
    drag.rect = el.getBoundingClientRect();
    if (pos === "absolute" || pos === "fixed" || drag.free) {
      // ⌘-drag frees an element in the flow: position: relative plus offsets, so nothing else moves.
      if (pos === "static") setStyle(el, "position", "relative", true);
      drag.kind = "offset";
      drag.axes = offsetAxes(el);
      drag.cb = pos === "absolute" || pos === "fixed" ? containingBlock(el).rect : null;
      // Snap targets: the containing block and the element's visible siblings (their edges and centres).
      const box = (r) => ({ left: r.left, top: r.top, width: r.width, height: r.height });
      drag.targets = [
        ...(drag.cb ? [box(drag.cb)] : el.parentElement ? [box(el.parentElement.getBoundingClientRect())] : []),
        ...kids(el.parentElement || document.body).filter((c) => c !== el && c.getClientRects().length > 0).slice(0, 40).map((c) => box(c.getBoundingClientRect())),
      ];
      return;
    }
    const flow = flowSiblings(el);
    if (flow.length < 2) {
      drag.kind = "none";
      toast("Nothing to reorder it with here. ⌘-drag to nudge it freely.");
      return;
    }
    const pcs = getComputedStyle(el.parentElement);
    const dir = pcs.flexDirection;
    const isFlex = pcs.display.includes("flex"), isGrid = pcs.display.includes("grid");
    let axis = "y";
    if (isGrid || (isFlex && dir.startsWith("row") && pcs.flexWrap !== "nowrap")) axis = "grid";
    else if (isFlex && dir.startsWith("row")) axis = "x";
    else if (!isFlex) {
      // Inline-level children sit on lines; treat them like a wrapping row.
      const tops = flow.map((c) => Math.round(c.getBoundingClientRect().top));
      if (new Set(tops).size < tops.length) axis = "grid";
    }
    drag.kind = "reorder";
    drag.axis = axis;
    drag.reverse = isFlex && dir.endsWith("reverse");
    drag.others = flow.filter((c) => c !== drag.el).map((c) => ({ el: c, r: c.getBoundingClientRect() }));
  }

  function dragMove(e) {
    if (!drag) return;
    let dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.started) {
      if (Math.hypot(dx, dy) < 4) return;
      drag.started = true;
      startDrag();
    }
    e.preventDefault();
    e.stopPropagation();
    if (drag.kind === "offset") return dragOffset(dx, dy, e);
    if (drag.kind === "reorder") return dragReorder(dx, dy, e);
  }

  function dragOffset(dx, dy, e) {
    const { el, axes, rect, cb } = drag;
    if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
    let snapX = null, snapY = null;
    if (drag.targets && drag.targets.length && !drag.free && !(e.metaKey || e.ctrlKey)) {
      // Snap the element's edges and centre to the parent's and the siblings' (hold ⌘/Ctrl to place freely).
      const best = (mine, theirs) => {
        let found = null;
        for (const t of drag.targets) for (const to of theirs(t)) for (const at of mine) {
          const d = to - at;
          if (Math.abs(d) < 5 && (!found || Math.abs(d) < Math.abs(found.d))) found = { d, to, t };
        }
        return found;
      };
      const bx = best([rect.left + dx, rect.left + dx + rect.width / 2, rect.right + dx], (t) => [t.left, t.left + t.width / 2, t.left + t.width]);
      const by = best([rect.top + dy, rect.top + dy + rect.height / 2, rect.bottom + dy], (t) => [t.top, t.top + t.height / 2, t.top + t.height]);
      if (bx) { dx += bx.d; snapX = bx; }
      if (by) { dy += by.d; snapY = by; }
    }
    // Guides run from the element to what it lines up with.
    const span = (a0, a1, t0, t1) => ({ from: Math.min(a0, t0), to: Math.max(a1, t1) });
    if (snapX) { const v = span(rect.top + dy, rect.bottom + dy, snapX.t.top, snapX.t.top + snapX.t.height); guide(".gv", { left: snapX.to, top: v.from, width: 1, height: v.to - v.from }); }
    else guide(".gv", null);
    if (snapY) { const v = span(rect.left + dx, rect.right + dx, snapY.t.left, snapY.t.left + snapY.t.width); guide(".gh", { left: v.from, top: snapY.to, width: v.to - v.from, height: 1 }); }
    else guide(".gh", null);
    const hv = Math.round(axes.h.start + axes.h.sign * dx), vv = Math.round(axes.v.start + axes.v.sign * dy);
    setStyle(el, axes.h.prop, hv + "px", true);
    setStyle(el, axes.v.prop, vv + "px", true);
    tip(`${axes.h.prop} ${hv} · ${axes.v.prop} ${vv}`, e.clientX, e.clientY);
  }

  function dragReorder(dx, dy, e) {
    const { rect, others, axis, reverse } = drag;
    place($(".drag-ghost"), { left: rect.left + dx, top: rect.top + dy, width: rect.width, height: rect.height });
    const x = e.clientX, y = e.clientY;
    const before = (r) => {
      let b;
      if (axis === "x") b = x < r.left + r.width / 2;
      else if (axis === "y") b = y < r.top + r.height / 2;
      else b = y < r.top || (y <= r.bottom && x < r.left + r.width / 2);
      return reverse ? !b : b;
    };
    const at = others.findIndex((o) => before(o.r));
    drag.target = at === -1 ? null : others[at].el;
    // Where it would land, unless that's where it already is.
    const flow = flowSiblings(drag.el);
    const next = flow[flow.indexOf(drag.el) + 1] || null;
    const line = $(".drop-line");
    if (drag.target === next || (!drag.target && !next)) {
      drag.noop = true;
      line.classList.add("hidden");
      tip("", 0, 0);
      return;
    }
    drag.noop = false;
    const ref = drag.target ? others[at].r : others[others.length - 1].r;
    const prev = drag.target ? others[at - 1] && others[at - 1].r : null;
    const end = !drag.target;
    if (axis === "y") {
      const yy = end ? ref.bottom + 2 : prev && prev.bottom <= ref.top ? (prev.bottom + ref.top) / 2 : ref.top - 2;
      place(line, { left: ref.left, top: yy - 1, width: ref.width, height: 3 });
    } else {
      const xx = end !== reverse ? ref.right + 2 : ref.left - 2;
      place(line, { left: xx - 1, top: ref.top, width: 3, height: ref.height });
    }
    tip("Move here", x, y);
  }

  function dragEnd(e) {
    removeEventListener("pointermove", dragMove, true);
    removeEventListener("pointerup", dragEnd, true);
    removeEventListener("pointercancel", dragEnd, true);
    const d = drag;
    drag = null;
    if (!d || !d.started) return;
    suppressClickUntil = performance.now() + 400;
    ["drag-ghost", "drop-line", "gv", "gh"].forEach((c) => $("." + c).classList.add("hidden"));
    tip("", 0, 0);
    if (d.kind === "reorder" && !d.noop && e.type === "pointerup") {
      const list = kids(d.el.parentElement).filter((c) => c !== d.el);
      const others = d.others.map((o) => o.el);
      const toIndex = d.target ? list.indexOf(d.target) : list.indexOf(others[others.length - 1]) + 1;
      moveElement(d.el, toIndex);
    }
    state.dragStamp = 0;
    render();
  }

  // Resize from the selection's handles. Shift on a corner keeps the proportions.
  for (const h of handles) {
    h.addEventListener("pointerdown", (e) => {
      const el = state.selected;
      if (!el || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      const dir = h.dataset.dir;
      const w0 = parseFloat(computed(el, "width")) || el.getBoundingClientRect().width;
      const h0 = parseFloat(computed(el, "height")) || el.getBoundingClientRect().height;
      const positioned = /^(absolute|fixed)$/.test(computed(el, "position"));
      // Border-box sizes to compare with Hug and Fill, which are measured as border boxes.
      const box0 = el.getBoundingClientRect();
      const snaps = positioned ? null : { width: measureModes(el, "width"), height: measureModes(el, "height") };
      const modeNow = { width: null, height: null };
      // Resize one axis: snap to Fill or Hug near those sizes, else a fixed length.
      const sizeAxis = (axis, contentSize, borderSize) => {
        if (!snaps) {
          // Absolute or fixed: not a flex item, so just the length (no Fill/Hug, no flex properties).
          setStyle(el, axis, contentSize + "px", true);
          return "fixed";
        }
        const s = snaps && snaps[axis];
        const mode = s && Math.abs(borderSize - s.fill) < 6 && s.fill > s.hug + 6 ? "fill" : s && Math.abs(borderSize - s.hug) < 6 ? "hug" : "fixed";
        if (mode !== "fixed") {
          if (modeNow[axis] !== mode) setSizeMode(el, axis, mode, { quiet: true });
        } else {
          if (modeNow[axis] !== "fixed") setSizeMode(el, axis, "fixed", { quiet: true });
          setStyle(el, axis, contentSize + "px", true);
        }
        modeNow[axis] = mode;
        return mode;
      };
      const axes = positioned ? offsetAxes(el) : null;
      const x0 = e.clientX, y0 = e.clientY;
      state.dragStamp = ++stampCounter;
      const move = (ev) => {
        let dx = ev.clientX - x0, dy = ev.clientY - y0;
        const sx = dir.includes("e") ? 1 : dir.includes("w") ? -1 : 0;
        const sy = dir.includes("s") ? 1 : dir.includes("n") ? -1 : 0;
        let w = w0 + sx * dx, hh = h0 + sy * dy;
        if (ev.shiftKey && sx && sy) {
          const k = Math.max(w / w0, hh / h0);
          w = w0 * k;
          hh = h0 * k;
        }
        w = Math.max(1, Math.round(w));
        hh = Math.max(1, Math.round(hh));
        const mw = sx ? sizeAxis("width", w, box0.width + (w - w0)) : null;
        const mh = sy ? sizeAxis("height", hh, box0.height + (hh - h0)) : null;
        // Dragging the side an absolute element is pinned to moves that offset too.
        if (axes && sx && (axes.h.prop === "left") === (sx < 0)) setStyle(el, axes.h.prop, Math.round(axes.h.start - (w - w0)) + "px", true);
        if (axes && sy && (axes.v.prop === "top") === (sy < 0)) setStyle(el, axes.v.prop, Math.round(axes.v.start - (hh - h0)) + "px", true);
        const label = (m, v) => (m === "fill" ? "Fill" : m === "hug" ? "Hug" : v);
        tip(`${sx ? "W " + label(mw, w) : ""}${sx && sy ? " · " : ""}${sy ? "H " + label(mh, hh) : ""}`, ev.clientX, ev.clientY);
      };
      const up = () => {
        h.removeEventListener("pointermove", move);
        h.removeEventListener("pointerup", up);
        h.removeEventListener("pointercancel", up);
        state.dragStamp = 0;
        tip("", 0, 0);
        render();
      };
      h.addEventListener("pointermove", move);
      h.addEventListener("pointerup", up);
      h.addEventListener("pointercancel", up);
    });
  }

  // ---------- page interaction ----------
  const picking = () => state.isOpen && state.isPicking;
  const target = (e) => {
    const path = e.composedPath ? e.composedPath() : [e.target];
    if (path.some((n) => n === host)) return null;
    const t = path[0];
    return t && t.nodeType === 1 && t !== document.documentElement && t !== document.body ? t : null;
  };

  // In Interact, ⌘-click (Ctrl-click) picks the element under the pointer without leaving Interact;
  // holding ⌘ outlines what it would pick.
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const peeking = (e) => state.isOpen && !state.isPicking && (IS_MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !state.placing;
  document.addEventListener("pointermove", (e) => {
    if (!picking()) {
      const was = state.peek;
      state.peek = peeking(e);
      if (state.peek) state.hovered = target(e);
      else if (was) state.hovered = null;
      return;
    }
    state.hovered = target(e);
    if (state.placing) showDrop(dropTarget(placingOver(state.hovered, e), e.clientX, e.clientY, e.shiftKey));
  }, true);

  for (const type of ["pointerdown", "mousedown", "mouseup", "click", "pointerup"]) {
    document.addEventListener(type, (e) => {
      if (!picking()) {
        if (!peeking(e)) return;
        const t = target(e);
        if (!t) return;
        // Nothing reaches the app: no click, no link opening in a new tab.
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type === "click") select(t);
        return;
      }
      const t = target(e);
      if (!t) return;
      if (t.isContentEditable && t.dataset.uiTweaksEditing) return;
      e.preventDefault();
      e.stopPropagation();
      if (state.placing) {
        if (type === "click") placeAt_(dropTarget(placingOver(t, e), e.clientX, e.clientY, e.shiftKey));
        return;
      }
      // Press on the selection (or inside it) and drag to move it; a plain click still selects.
      if (type === "pointerdown" && e.button === 0 && state.selected && state.selected.contains(t) && ownsPanel()) beginDrag(e, state.selected);
      if (type === "click" && performance.now() > suppressClickUntil) {
        if (e.shiftKey && state.selected && state.selected.isConnected && t !== state.selected) toggleAlso(t);
        else select(t);
      }
    }, true);
  }

  document.addEventListener("dblclick", (e) => {
    if (!picking()) return;
    const t = target(e);
    if (!t || t.children.length > 0 || !(t.textContent || "").trim()) return;
    e.preventDefault();
    e.stopPropagation();
    const before = t.textContent;
    t.dataset.uiTweaksEditing = "1";
    t.contentEditable = "true";
    t.focus();
    const range = document.createRange();
    range.selectNodeContents(t);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    const finish = () => {
      t.contentEditable = "false";
      delete t.dataset.uiTweaksEditing;
      t.removeEventListener("blur", finish);
      const after = t.textContent;
      if (after === before) return;
      const tweak = tweakFor(t);
      recordUndo({ el: t, key: tweak.key, before: tweak.text ? { ...tweak.text } : null, prevText: before });
      tweak.text = { from: tweak.text ? tweak.text.from : before, to: after };
      if (tweak.text.from === after) tweak.text = null;
      if (tweak.batchId) withdraw(tweak.batchId);
      cleanup(tweak);
      persist();
      render();
    };
    t.addEventListener("blur", finish);
    t.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        t.blur();
      }
      if (ev.key === "Escape") {
        t.textContent = before;
        t.blur();
      }
    });
  }, true);

  function onKey(e) {
    if (STUDIO && e.currentTarget === STUDIO.document && !ownsPanel()) return;
    const typing = e.composedPath().some((n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.isContentEditable);
    if (state.isOpen && !typing && state.selected && (e.metaKey || e.ctrlKey) && e.altKey && (e.code === "KeyC" || e.code === "KeyV")) {
      e.preventDefault();
      e.stopPropagation();
      return e.code === "KeyC" ? copyStyle(state.selected) : pasteStyle(state.selected);
    }
    if (state.isOpen && !typing && e.key === "\\" && !e.repeat) {
      e.preventDefault();
      return compare(true);
    }
    if (e.altKey && e.code === "KeyT") {
      e.preventDefault();
      if (STUDIO) return leaveStudio();
      if (CAN_DOCK && !state.isOpen) return openStudio();
      toggle();
      return;
    }
    if (!state.isOpen || typing) return;
    if (state.isOpen && ownsPanel() && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      e.stopPropagation();
      return state.paletteBox ? closePalette() : openPalette();
    }
    if (state.placing && e.key === "Escape") {
      e.preventDefault();
      state.placing = null;
      $(".drop-line").classList.add("hidden");
      return render();
    }
    const sel = state.selected && state.selected.isConnected && state.isPicking ? state.selected : null;
    const own = (run) => { e.preventDefault(); e.stopPropagation(); run(); };
    const path = e.composedPath();
    // Tab and Enter work normally on the panel's own buttons; arrows and Delete leave dropdowns alone.
    const inPanel = path.some((n) => n === host || n === panel);
    const onSelect = path.some((n) => n.tagName === "SELECT");
    if (sel && ownsPanel() && !onSelect) {
      if ((e.metaKey || e.ctrlKey) && /^Arrow(Up|Down|Left|Right)$/.test(e.key)) return own(() => moveBy(sel, /Up|Left/.test(e.key) ? -1 : 1));
      if ((e.key === "Delete" || e.key === "Backspace") && !e.metaKey && !e.ctrlKey && !inPanel) return own(() => selection().slice().reverse().forEach(removeElement));
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d" && !e.shiftKey) return own(() => selection().forEach(duplicateElement));
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !inPanel) {
        const next = e.shiftKey ? sel.parentElement : kids(sel).find((c) => c.getClientRects().length > 0);
        return own(() => next && next !== document.body && next !== document.documentElement ? select(next) : toast(e.shiftKey ? "No parent to select" : "No children"));
      }
      if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey && !inPanel) {
        const flow = flowSiblings(sel);
        const next = flow[(flow.indexOf(sel) + (e.shiftKey ? -1 : 1) + flow.length) % flow.length];
        return own(() => next !== sel && select(next));
      }
      if (e.key === "A" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) return own(() => toggleAutoLayout(sel));
    }
    if (sel && !onSelect && /^Arrow(Up|Down|Left|Right)$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      return nudge(state.selected, e.key, e.shiftKey);
    }
    if (((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "z") || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "y")) {
      e.preventDefault();
      e.stopPropagation();
      redoPreview();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.stopPropagation();
      undoPreview();
      return;
    }
    if (e.key === "Escape") {
      if (state.selected) select(null);
      else toggle(false);
    } else if (!e.metaKey && !e.ctrlKey && !e.altKey && (e.key.toLowerCase() === "v" || e.key.toLowerCase() === "c")) {
      // V: Inspect (clicks pick elements). C, beside it: Interact (clicks reach the app).
      e.preventDefault();
      setPickMode(e.key.toLowerCase() === "v");
    }
  }
  // Inspect or Interact. In the studio the studio holds the mode (its toolbar switch, these keys and the
  // ⌖ button all agree, and it outlasts reloads); on a page the panel holds it.
  function setPickMode(on) {
    if (STUDIO && STUDIO.__studio && STUDIO.__studio.setMode) return STUDIO.__studio.setMode(on ? "inspect" : "interact");
    state.isPicking = on;
    if (!on) state.hovered = null;
    render();
    toast(on ? "Inspect: click to select (C to interact)" : "Interact: use the page (V to inspect)");
  }
  document.addEventListener("keydown", onKey, true);

  // Alt held: measure from the selection to what the pointer is over. \ released: back to the previews.
  function onKeyUp(e) {
    if ((e.key === "Meta" || e.key === "Control") && state.peek) { state.peek = false; state.hovered = null; }
    if (e.key === "\\") compare(false);
    if (e.key === "Alt") state.measuring = false;
  }
  function onAlt(e) {
    if (e.key === "Alt") state.measuring = true;
  }
  document.addEventListener("keyup", onKeyUp, true);
  document.addEventListener("keydown", onAlt, true);

  // On the studio's canvas, pinch-zoom (⌘/Ctrl + scroll) and Space-to-pan belong to the canvas, not the page.
  if (STUDIO) {
    const studio = () => {
      try {
        return STUDIO.__studio || null;
      } catch {
        return null;
      }
    };
    addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey) || !studio()) return;
      e.preventDefault();
      studio().wheel({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, deltaX: e.deltaX, deltaY: e.deltaY, clientX: e.clientX, clientY: e.clientY }, window.frameElement);
    }, { passive: false });
    const isTyping = (e) => e.composedPath().some((n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA" || n.isContentEditable);
    document.addEventListener("keydown", (e) => {
      if (e.code !== "Space" || e.repeat || isTyping(e) || !studio()) return;
      e.preventDefault();
      studio().hand(true);
    }, true);
    document.addEventListener("keyup", (e) => {
      if (e.code === "Space" && studio()) studio().hand(false);
    }, true);
  }
  addEventListener("blur", () => {
    state.measuring = false;
    compare(false);
  });

  // Apps often cancel wheel events (custom scrollers, scroll-snap); scroll the panel ourselves.
  panel.addEventListener("wheel", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const scroller = e.composedPath().find((n) => n.classList && (n.classList.contains("scroll") || n.classList.contains("changes")));
    if (scroller) scroller.scrollTop += e.deltaY;
  }, { passive: false });

  // Docked beside the page by default; the in-page panel where docking isn't possible.
  launch.addEventListener("click", () => (CAN_DOCK ? openStudio() : toggle(true)));
  addEventListener("resize", () => state.isOpen && renderPanel());

  function mount() {
    document.body.appendChild(host);
    restore();
    // In the studio the screen on show holds the panel, also when it reloads; older studios used a fixed flag.
    let shown = IS_PRIMARY;
    try {
      if (STUDIO && STUDIO.__studio && STUDIO.__studio.isShown) shown = STUDIO.__studio.isShown(window.frameElement);
    } catch {}
    if (STUDIO && shown) attachPopup(STUDIO);
    else render();
  }
  if (document.body) mount();
  else addEventListener("DOMContentLoaded", mount);

  // For Claude (via the browser tools) and for debugging.
  window.__uiTweaks = {
    get tweaks() { return buildBatch([...state.tweaks.values()]); },
    open: () => toggle(true),
    attachPopup,
    close: () => toggle(false),
    select: (selector) => select(document.querySelector(selector)),
    // Scripted edits, for tests and automation: the same path as typing a value in the panel.
    setStyle: (selector, prop, value) => setStyle(document.querySelector(selector), prop, value),
    previewCode,
    verifyApplied,
    send: () => send([...state.tweaks.values()].filter((t) => !t.batchId)),
    compare,
    // The studio's Explore board: put a variation on the real screen as ordinary tweaks.
    useVariant: (selector, changes, name, html, why, more = {}) => useVariant({ selector }, { name, changes, html, why, state: more.state, when: more.when }),
    // For the studio's board: the same cleaning the page uses before showing a layout variation.
    safeMarkup,
    // Picking on or off (off: clicks reach the app, as when the studio's comparison is set to Interact).
    get isPicking() { return state.isPicking; },
    setPicking: (on) => { state.isPicking = !!on; if (!on) { state.hovered = null; } render(); },
    // The studio's Layers panel (Dessn's left panel): a layer's name (its component when it is one's root),
    // text, kind and whether it has changes; select or highlight one; which one is selected.
    layerInfo: (n) => {
      const { name, text } = layerLabel(n);
      let comp = "";
      try {
        const r = reactInfo(n), c = r && r.jsxSource && r.components && r.components[0] && r.components[0].name;
        const pr = c && n.parentElement ? reactInfo(n.parentElement) : null;
        if (c && !(pr && pr.components && pr.components[0] && pr.components[0].name === c)) comp = c;
      } catch {}
      const kind = layerKind(n);
      return { name: comp || name, comp: !!comp, text, kind, icon: KIND_ICON[kind], changed: state.tweaks.has(elementKeys.get(n)) };
    },
    selectEl: (n) => { if (!n) return; state.isPicking = true; toggle(true); select(n); },
    hoverEl: (n) => { state.hovered = n || null; render(); },
    get selected() { return state.selected; },
    isOwn: (n) => isOwn(n),
    // Drag a layer before or after a sibling in the studio's Layers tree (an ordinary, undoable move).
    moveLayer: (n, target, after) => {
      if (!n || !target || n === target || n.parentElement !== target.parentElement) return false;
      const list = kids(n.parentElement).filter((c) => c !== n);
      const ok = moveElement(n, list.indexOf(target) + (after ? 1 : 0));
      select(n);
      return ok;
    },
    // The studio's canvas: double-clicking a screen goes straight to the layer under the pointer (page px).
    pickAt: (x, y) => {
      const el = document.elementsFromPoint(x, y).find((n) => !isOwn(n) && n !== document.body && n !== document.documentElement);
      if (!el) return false;
      state.isPicking = true;
      toggle(true);
      select(el);
      return true;
    },
    // Worst-case data on the page (true/false, or toggles), and the Tab order (true shows its pins).
    worstCase: (on) => worstCase(on === undefined ? undefined : !!on),
    // The screen as a static page (the studio canvas's picture of it) and its main heading.
    snapshotHtml: () => snapshotHtml(document.body),
    screenKey: () => screenKey(),
    // The screen as History pictures it (an SVG), for checking the pictures.
    screenSvg: () => screenSvg(),
    screenPng: (scale) => screenPng(scale),
    rtl: (on) => rtlMode(on === undefined ? undefined : !!on),
    // The components on the screen, for the studio's gallery: each instance's root captured as static
    // HTML with its styles inline (as for Paper), its name and where its JSX is. Screen-sized ones are left out.
    components: () => {
      const out = [];
      const vw = innerWidth, vh = innerHeight;
      for (const el of document.body.querySelectorAll("*")) {
        if (isOwn(el) || !shownEl(el)) continue;
        const r = reactInfo(el);
        const name = r && r.components && r.components[0] && r.components[0].name;
        if (!name) continue;
        const pr = el.parentElement && el.parentElement !== document.body ? reactInfo(el.parentElement) : null;
        if (pr && pr.components && pr.components[0] && pr.components[0].name === name) continue; // not its root
        if (!r.jsxSource) continue; // a library's (icons, UI kits): not one of the project's components
        const b = el.getBoundingClientRect();
        if (b.width < 8 || b.height < 8 || (b.width > vw * 0.9 && b.height > vh * 0.6)) continue;
        try {
          const cap = paperHtml(el);
          if (cap.html.length > 80000) continue;
          out.push({ name, html: cap.html, width: cap.width, height: cap.height, selector: cssPath(el), source: r.jsxSource || "" });
        } catch {}
        if (out.length >= 40) break;
      }
      return out;
    },
    // Every text on the screen, for the studio's copy table: the text, where it is, and its JSX.
    texts: () => {
      const out = [], seen = new Set();
      for (const el of document.body.querySelectorAll("*")) {
        if (isOwn(el) || !ownText(el) || el.closest("script, style, noscript, template, svg") || !shownEl(el)) continue;
        const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").trim().replace(/\s+/g, " ");
        if (!text || text.length > 400 || seen.has(text) || /^[\d\s.,:%$€£¥+\-/()#·•|]+$/.test(text)) continue;
        seen.add(text);
        const r = reactInfo(el);
        out.push({ text, selector: cssPath(el), tag: el.tagName.toLowerCase(), source: (r && r.jsxSource) || "" });
        if (out.length >= 400) break;
      }
      return out;
    },
    largeText: (on) => largeText(on === undefined ? undefined : !!on),
    outline: () => outline().map((i) => (i.heading ? "h" + i.heading + " " + i.text : "[" + i.landmark + "]" + (i.text ? " " + i.text : ""))),
    tabOrder: (show) => { if (show !== undefined) toggleTabOrder(!!show); return tabOrder().map((el) => nameOf(el)); },
    // The Paper-ready HTML of a selector (or the screen), without sending it.
    paperHtml: (selector) => paperHtml(selector ? document.querySelector(selector) : paperScreenRoot()),
    // The findings without the panel (the studio's check of every screen), as plain data.
    checkData: async (opts = {}) => (await checkScreen(opts)).map((i) => ({ kind: i.kind, severe: !!i.severe, what: i.what, detail: i.detail, element: nameOf(i.el), selector: (() => { try { return cssPath(i.el); } catch { return ""; } })() })),
    // Check this screen (the studio's toolbar runs it); resolves to the findings.
    check: async () => { if (!state.isOpen) toggle(true); await runCheck(); return (state.check.issues || []).map((i) => ({ kind: i.kind, severe: i.severe, what: i.what, detail: i.detail, element: nameOf(i.el) })); },
    // The studio's light / dark preview: "light", "dark", or null for the system's.
    setScheme,
    get scheme() { return forcedScheme; },
    // Hides outlines and the launcher (for snapshots).
    hideOverlay: (on) => (host.style.visibility = on ? "hidden" : ""),
    // Average and worst times (ms) of the overlay's background work, for checking it stays light.
    stats: () => Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, { runs: v.n, avg: v.n ? +(v.total / v.n).toFixed(3) : 0, max: +v.max.toFixed(3) }])),
  };
})();
