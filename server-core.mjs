// Shared request handler for the UI Tweaks overlay.
// Serves the overlay script and stores batches of tweaks in <root>/.ui-tweaks/pending.json,
// which the Claude Code "ui-tweaks" mod watches.
import { updateStatus } from "./update.mjs";
import { adoptToken, createToken, scanTokens, setToken } from "./tokens.mjs";
import { systemPage } from "./system-page.mjs";
import { addAsk, askStatus, cancelAsk } from "./asks.mjs";
import { applyCopy, undoApply, trackVersions, restoreVersion, versionDiff, copyDiff, copyAt, createCopy, deleteCopy, listCopies, moveCopy, startCopy, stopCopy } from "./copies.mjs";
import { queueTokens, sendToPaper } from "./paper.mjs";
import net from "node:net";
import { jsxAt, toTailwind } from "./code.mjs";
import { findRoutes as findAppRoutes } from "./routes.mjs";
import { listRefs, startVersion, stopVersion, versionStatus, worktreeDir } from "./versions.mjs";
import { listReviews, readReview, saveReview } from "./review.mjs";
import { promises as fs, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyDirect, sourceFiles } from "./direct-apply.mjs";
import { unifiedDiff } from "./diff.mjs";
import { ICONS, iconSvg } from "./icons.mjs";
import { scanBreakpoints, scopeFor } from "./breakpoints.mjs";
import { commitFiles, filesAreClean } from "./git.mjs";

const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const OVERLAY_PATH = path.join(KIT_DIR, "overlay.js");
const PREFIX = "/__ui-tweaks";

export function tweaksDir(root) {
  return path.join(root, ".ui-tweaks");
}

// .ui-tweaks/ stays out of git, except the canvas layout, which is part of the project.
import { GITIGNORE } from "./ignore.mjs";

// ---------- the canvas ----------
// .ui-tweaks/canvas.json: the studio's artboards (a screen + state + device each), notes and arrows.
// The studio writes it as you arrange things; Claude can write it too, and the studio picks that up.
const DEFAULT_CANVAS = { version: 1, artboards: [{ id: "a1", name: "Home", device: "i16", url: "/", x: 0, y: 0 }], notes: [], arrows: [] };

export async function readCanvas(root) {
  const file = path.join(tweaksDir(root), "canvas.json");
  try {
    const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    const canvas = JSON.parse(text);
    if (!Array.isArray(canvas.artboards)) throw new Error("no artboards");
    return { canvas: { notes: [], arrows: [], ...canvas }, version: stat.mtimeMs };
  } catch {
    return { canvas: DEFAULT_CANVAS, version: 0 };
  }
}

export async function writeCanvas(root, canvas) {
  if (!canvas || !Array.isArray(canvas.artboards)) throw new Error("canvas.artboards must be an array");
  const dir = tweaksDir(root);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, ".gitignore"), GITIGNORE);
  const file = path.join(dir, "canvas.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, ...canvas }, null, 2) + "\n");
  return (await fs.stat(file)).mtimeMs;
}

async function readPending(root) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(tweaksDir(root), "pending.json"), "utf8"));
    return Array.isArray(parsed.batches) ? parsed : { version: 1, batches: [] };
  } catch {
    return { version: 1, batches: [] };
  }
}

async function writePending(root, pending) {
  const dir = tweaksDir(root);
  await fs.mkdir(dir, { recursive: true });
  // Keep the folder out of git without touching the project's .gitignore.
  await fs.writeFile(path.join(dir, ".gitignore"), GITIGNORE);
  const file = path.join(dir, "pending.json");
  if (pending.batches.length === 0) {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.writeFile(file, JSON.stringify(pending, null, 2) + "\n");
}

// Undo history written by the Claude Code mod: history.json lists Haiku's applies,
// each apply's file copies sit in history/slot-N.json.
async function readHistory(root) {
  try {
    return JSON.parse(await fs.readFile(path.join(tweaksDir(root), "history.json"), "utf8")).entries || [];
  } catch {
    return [];
  }
}

const SLOTS = 10;

/** Records an apply for undo, in the same format the Claude Code mod writes. */
export async function recordHistory(root, { by, count, files, what }) {
  if (!files.length) return null;
  const dir = tweaksDir(root);
  const entries = await readHistory(root);
  const lastSlot = Number((/(\d+)\.json$/.exec(entries.length ? entries[entries.length - 1].slot : "") || [])[1] ?? -1);
  const slot = `.ui-tweaks/history/slot-${(lastSlot + 1) % SLOTS}.json`;
  const at = Date.now();
  const id = `h${at.toString(36)}`;
  await fs.mkdir(path.join(dir, "history"), { recursive: true });
  await fs.writeFile(path.resolve(root, slot), JSON.stringify({ id, files }));
  const next = [...entries.filter((e) => e.slot !== slot), { id, at, by, count, slot, files: files.map((f) => f.path), ...(what ? { what } : {}) }].slice(-SLOTS);
  await fs.writeFile(path.join(dir, "history.json"), JSON.stringify({ entries: next }, null, 2) + "\n");
  return id;
}

// ---------- pictures for History ----------
// The panel sends the screen before and after just ahead of an apply; they wait as "pending" until the History
// entry that apply makes shows up, then take its id. Pictures of entries that are gone are removed.
const shotsDir = (root) => path.join(tweaksDir(root), "history", "shots");
export async function saveShots(root, { before, after }) {
  if (typeof before !== "string" || typeof after !== "string" || !before.startsWith("<svg") || !after.startsWith("<svg")) throw Object.assign(new Error("Two SVG pictures are needed"), { status: 400 });
  const dir = shotsDir(root);
  await fs.mkdir(dir, { recursive: true });
  const at = Date.now();
  await fs.writeFile(path.join(dir, `pending-${at}-before.svg`), before);
  await fs.writeFile(path.join(dir, `pending-${at}-after.svg`), after);
  return at;
}
export async function matchShots(root, entries) {
  const dir = shotsDir(root);
  const names = await fs.readdir(dir).catch(() => []);
  const pending = [...new Set(names.map((n) => (/^pending-(\d+)-before\.svg$/.exec(n) || [])[1]).filter(Boolean))].map(Number).sort((a, b) => a - b);
  const has = new Set(names.filter((n) => /^h[a-z0-9]+-before\.svg$/.test(n)).map((n) => n.split("-")[0]));
  for (const e of entries) {
    if (has.has(e.id)) continue;
    // The pictures taken last before this apply (within two minutes of it).
    const at = pending.filter((t) => t <= e.at + 2000 && t >= e.at - 120000).pop();
    if (!at) continue;
    for (const side of ["before", "after"]) await fs.rename(path.join(dir, `pending-${at}-${side}.svg`), path.join(dir, `${e.id}-${side}.svg`)).catch(() => {});
    pending.splice(pending.indexOf(at), 1);
    has.add(e.id);
  }
  const ids = new Set(entries.map((e) => e.id));
  const now = Date.now();
  for (const n of await fs.readdir(dir).catch(() => [])) {
    const id = n.split("-")[0];
    const old = /^pending-(\d+)-/.exec(n);
    if ((old && now - Number(old[1]) > 10 * 60_000) || (!old && /^h[a-z0-9]+-(before|after)\.svg$/.test(n) && !ids.has(id))) { await fs.rm(path.join(dir, n), { force: true }); has.delete(id); }
  }
  return has;
}

const clip = (v, n) => String(v ?? "").slice(0, n);

// ---------- flow map ----------
// .ui-tweaks/flows.json: which tap leads from which screen to which, recorded as you click through the app
// (kept in git). A screen is its URL plus its main heading, for apps that switch screens in place.
async function readFlows(root) {
  try {
    return JSON.parse(await fs.readFile(path.join(tweaksDir(root), "flows.json"), "utf8")).flows || [];
  } catch {
    return [];
  }
}
const screenOf = (x) => ({ url: clip((x && x.url) || "/", 500), heading: clip(x && x.heading, 80) });
/** Records a step (from, to, via), counting repeats; DELETE clears the map. Returns the list. */
export async function changeFlows(root, method, body = {}) {
  let flows = await readFlows(root);
  if (method === "DELETE") flows = [];
  else {
    const from = screenOf(body.from), to = screenOf(body.to), via = clip(body.via, 80).trim();
    if (from.url + from.heading === to.url + to.heading) throw Object.assign(new Error("A step goes to another screen."), { status: 400 });
    const same = flows.find((f) => f.from.url === from.url && f.from.heading === from.heading && f.to.url === to.url && f.to.heading === to.heading && f.via === via);
    if (same) { same.count = (same.count || 1) + 1; same.at = Date.now(); }
    else flows.push({ from, to, via, count: 1, at: Date.now() });
    flows = flows.slice(-400);
  }
  await fs.mkdir(tweaksDir(root), { recursive: true });
  await fs.writeFile(path.join(tweaksDir(root), ".gitignore"), GITIGNORE);
  await fs.writeFile(path.join(tweaksDir(root), "flows.json"), JSON.stringify({ flows }, null, 2) + "\n");
  return flows;
}

// ---------- open on your phone ----------
/** This machine's addresses on the local network (Wi-Fi first), and whether the dev server answers there. */
export async function lanAddress(port) {
  const all = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === "IPv4" && !a.internal && !/^169\.254\./.test(a.address)) all.push({ name, address: a.address });
  }
  // en0 is Wi-Fi on a Mac; private ranges before anything else (VPNs, Docker bridges).
  const rank = (x) => (x.name === "en0" ? 0 : /^(192\.168|10\.)/.test(x.address) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(x.address) ? 2 : 3);
  all.sort((a, b) => rank(a) - rank(b));
  const pick = all[0];
  if (!pick || !port) return { address: null, reachable: false };
  const reachable = await new Promise((resolve) => {
    const sock = net.connect({ host: pick.address, port, timeout: 800 }, () => { sock.destroy(); resolve(true); });
    sock.on("error", () => resolve(false));
    sock.on("timeout", () => { sock.destroy(); resolve(false); });
  });
  return { address: pick.address, reachable };
}

/** Appends outcomes to .ui-tweaks/log.json (newest last, last 300 kept). */
export async function appendLog(root, items) {
  if (!items.length) return;
  const file = path.join(tweaksDir(root), "log.json");
  let log = [];
  try {
    log = JSON.parse(await fs.readFile(file, "utf8")).entries || [];
  } catch {}
  await fs.writeFile(file, JSON.stringify({ entries: [...log, ...items].slice(-300) }, null, 2) + "\n");
}

/**
 * Reverts applies newest first, up to and including the one with this id (just the newest without one).
 * Each step restores its files only while nothing else changed them since; it stops at the first that can't.
 */
export async function undoApplies(root, id) {
  const entries = await readHistory(root);
  if (id && !entries.some((e) => e.id === id)) return { status: 404, body: { error: "That apply is no longer in the history." } };
  const files = new Set();
  let undone = 0;
  for (;;) {
    const last = (await readHistory(root)).at(-1);
    const step = await undoLastApply(root);
    if (step.status !== 200) {
      if (!undone) return step;
      return { status: 409, body: { error: `Reverted ${undone}, then stopped: ${step.body.error}`, files: [...files], undone } };
    }
    undone++;
    step.body.files.forEach((f) => files.add(f));
    if (!id || last.id === id) return { status: 200, body: { ok: true, files: [...files], undone } };
  }
}

/** Restores the files of the newest apply, unless one changed since; same rules as the mod's undo. */
async function undoLastApply(root) {
  const entries = await readHistory(root);
  const last = entries[entries.length - 1];
  if (!last) return { status: 404, body: { error: "There is no apply to undo." } };
  const saved = JSON.parse(await fs.readFile(path.resolve(root, last.slot), "utf8"));
  if (saved.id !== last.id) return { status: 409, body: { error: "The undo history is out of date." } };
  const changed = [];
  for (const f of saved.files) {
    const now = await fs.readFile(path.resolve(root, f.path), "utf8").catch(() => null);
    if (now !== f.after) changed.push(path.basename(f.path));
  }
  if (changed.length) return { status: 409, body: { error: `${changed.join(", ")} changed after the apply.`, changed } };
  for (const f of saved.files) await fs.writeFile(path.resolve(root, f.path), f.before);
  await fs.writeFile(path.join(tweaksDir(root), "history.json"), JSON.stringify({ entries: entries.slice(0, -1) }, null, 2) + "\n");
  return { status: 200, body: { ok: true, files: saved.files.map((f) => path.basename(f.path)) } };
}

function readBody(req, limit = 5_000_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > limit) reject(Object.assign(new Error("body too large"), { status: 413 }));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// The body as bytes (images), up to `limit`.
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) reject(Object.assign(new Error(`That file is too big (${Math.round(limit / 1_000_000)} MB at most)`), { status: 413 }));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res, status, body, type = "application/json") {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "no-store");
  // The overlay may be served by a sidecar on another port (Next.js and other dev servers).
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/**
 * The studio: an infinite canvas of artboards (each a live frame of the app at one screen, state and
 * device, kept in .ui-tweaks/canvas.json) with the overlay's own panel docked on the right.
 * The overlay in the first artboard docks its panel here; clicking in any artboard moves it there.
 */
export function studioPage(appPath, copy = null, project = "") {
  const safe = typeof appPath === "string" && appPath.startsWith("/") && !appPath.startsWith("//") ? appPath : "/";
  const src = JSON.stringify(safe).replace(/</g, "\\u003c");
  // In a canvas copy's own studio: which copy, and the project's studio to go back to.
  const copyJson = JSON.stringify(copy || null).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en" data-ui-tweaks-studio>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>UI Tweaks</title>
<style>
  :root { --bg: var(--tk-n141414, #141414); --bar: var(--tk-n1e1e1e, #1e1e1e); --line: var(--tk-n2c2c2c, #2c2c2c); --text: #e6e6e6; --dim: #9a9a9a; --accent: #0d99ff; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 12px/1.4 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; overflow: hidden; }
  button, select, input { font: inherit; color: var(--text); }
  .studio { display: flex; height: 100vh; }
  .stage { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .toolbar { height: 40px; flex: none; display: flex; align-items: center; gap: 2px; padding: 0 6px; background: var(--bar); border-bottom: 1px solid var(--line); min-width: 0; overflow: hidden; }
  .toolbar button { height: 26px; padding: 0 7px; border: 1px solid transparent; border-radius: 5px; background: transparent; cursor: pointer; flex: none; white-space: nowrap; }
  .toolbar button:hover, .toolbar a.tb:hover { background: var(--tk-n2c2c2c, #2c2c2c); }
  .toolbar a.tb { height: 26px; padding: 0 7px; border-radius: 5px; display: inline-flex; align-items: center; flex: none; white-space: nowrap; text-decoration: none; color: var(--text); }
  .toolbar button.on { background: var(--accent); color: var(--tk-hi, #fff); }
  .toolbar select { height: 26px; min-width: 0; max-width: 170px; padding: 0 6px; border: 1px solid var(--line); border-radius: 5px; background: var(--tk-n2c2c2c, #2c2c2c); cursor: pointer; flex: 0 1 auto; }
  .sep { width: 1px; height: 16px; background: var(--line); margin: 0 4px; flex: none; }
  .zoom { min-width: 44px; text-align: center; color: var(--dim); font-variant-numeric: tabular-nums; }
  .modes { display: flex; gap: 2px; background: var(--tk-n2c2c2c, #2c2c2c); border-radius: 6px; padding: 2px; flex: none; }
  .modes button { height: 22px; }
  .canvas-tools, .focus-tools { display: flex; align-items: center; gap: 2px; min-width: 0; }
  .canvas-tools[hidden], .focus-tools[hidden] { display: none; }
  .focus-name { font-weight: 600; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 4px; }
  .viewport.focus .dots, .viewport.focus .minimap { display: none; }
  .viewport.focus .ab-head { display: none; }
  .ab.hidden { display: none; }
  .note { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); background: var(--tk-n2c2c2c, #2c2c2c); border: 1px solid var(--line); padding: 7px 12px; border-radius: 7px; opacity: 0; transition: opacity .2s; pointer-events: none; z-index: 10; }
  .note.show { opacity: 1; }
  .body { flex: 1; min-height: 0; display: flex; }
  .width-slider { width: 120px; accent-color: var(--accent); flex: none; }
  .overview-pop { position: fixed; top: 44px; left: 12px; right: 300px; max-height: 72vh; overflow: auto; z-index: 20; background: var(--bar); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); padding: 12px; display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; }
  .overview-pop[hidden] { display: none; }
  .ov-head { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px; }
  .overview-pop.flow { display: block; }
  .overview-pop.flow .ov-head { margin-bottom: 10px; }
  .ov-seg { display: inline-flex; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); }
  .ov-seg button { height: 22px !important; background: transparent !important; color: rgba(var(--tk-fg, 255,255,255),.6) !important; }
  .ov-seg button.on { background: rgba(var(--tk-fg, 255,255,255),.14) !important; color: var(--tk-hi, #fff) !important; }
  .fm { position: relative; min-width: 100%; }
  .fm-lines { position: absolute; left: 0; top: 0; pointer-events: none; overflow: visible; }
  .fm-lines path { fill: none; stroke: rgba(var(--tk-fg, 255,255,255),.4); stroke-width: 1.5; }
  .fm-lines text { fill: rgba(var(--tk-fg, 255,255,255),.85); font: 500 11px system-ui, -apple-system, sans-serif; text-anchor: middle; paint-order: stroke; stroke: #212121; stroke-width: 4px; stroke-linejoin: round; }
  .fm-card { position: absolute; display: flex; flex-direction: column; padding: 0; border: 0; border-radius: 10px; overflow: hidden; background: var(--tk-n2a2a2a, #2a2a2a); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.1), 0 6px 20px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); cursor: pointer; transition: box-shadow .15s; text-align: left; }
  .fm-card:hover { box-shadow: 0 0 0 1.5px #0d99ff, 0 6px 20px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); }
  .fm-card.off { cursor: default; opacity: .7; }
  .fm-shot { flex: 1; min-height: 0; background: var(--tk-n1a1a1a, #1a1a1a); overflow: hidden; }
  .fm-shot img { width: 100%; display: block; }
  .fm-name { flex: none; padding: 7px 9px; font: 500 11.5px/1.3 system-ui, -apple-system, sans-serif; color: var(--tk-hi, #fff); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fm-empty { max-width: 420px; padding: 24px 4px; color: rgba(var(--tk-fg, 255,255,255),.6); font: 13px/1.5 system-ui, -apple-system, sans-serif; text-wrap: pretty; }
  .fm-empty b { display: block; margin-bottom: 4px; color: var(--tk-hi, #fff); font-weight: 600; }
  .ov-head b { flex: 1; font-weight: 600; font-size: 12.5px; color: rgba(var(--tk-fg, 255,255,255),.8); }
  .ov-head button { height: 26px; padding: 0 10px; border: 0; border-radius: 7px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; transition: background-color .15s; }
  .ov-head button:hover { background: rgba(var(--tk-fg, 255,255,255),.14); }
  .ov-head button:active { transform: scale(0.96); }
  .ov-card { border: 1px solid var(--line); border-radius: 8px; overflow: hidden; cursor: pointer; background: var(--tk-n1b1b1b, #1b1b1b); text-align: left; padding: 0; color: var(--text); }
  .ov-card:hover, .ov-card.on { border-color: var(--accent); }
  .ov-card .ov-shot { height: 190px; background: var(--tk-n111111, #111); display: grid; place-items: center; overflow: hidden; color: #555; font-size: 11px; }
  .ov-card .ov-shot img { width: 100%; height: 100%; object-fit: cover; object-position: top; }
  .ov-card .ov-meta { padding: 6px 8px; font-size: 11px; }
  .ov-card .ov-meta span { display: block; color: var(--dim); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pages { width: 200px; flex: none; border-right: 1px solid var(--line); background: var(--bar); overflow-y: auto; padding: 8px 0; }
  .pages h4 { margin: 10px 12px 4px; font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: var(--dim); font-weight: 600; }
  .pages button { display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 12px; border: 0; background: transparent; text-align: left; cursor: pointer; }
  .pages button:hover { background: var(--tk-n2c2c2c, #2c2c2c); }
  .pages button i { width: 6px; height: 6px; border-radius: 3px; background: #7b61ff; flex: none; }
  .pages .src { color: var(--dim); font-size: 10px; margin-left: auto; }
  .pages .src + .src { margin-left: 6px; }
  .pages button[data-params] span:first-of-type { color: var(--dim); }
  .pages-actions { display: grid; gap: 6px; padding: 4px 12px 8px; }
  .pages-actions button { justify-content: center; height: 30px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); font-size: 12px; font-weight: 500; }
  .pages-actions button:hover { background: rgba(var(--tk-fg, 255,255,255),.1); }
  .pages-actions button:disabled { opacity: .45; cursor: default; }
  .pages .pages-empty { padding: 4px 12px; color: var(--dim); }
  .viewport { position: relative; flex: 1; min-width: 0; overflow: hidden; background: var(--bg); cursor: default; }
  .viewport.panning, .viewport.hand { cursor: grab; }
  .viewport.panning { cursor: grabbing; }
  .dots { position: absolute; inset: 0; pointer-events: none; background-image: radial-gradient(rgba(var(--dot, var(--tk-fg, 255,255,255)), .09) 1px, transparent 1px); }
  .world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  .shield { position: absolute; inset: 0; z-index: 5; display: none; }
  .viewport.hand .shield, .viewport.panning .shield { display: block; }
  .ab { position: absolute; }
  .ab-head { position: absolute; left: 0; bottom: 100%; display: flex; align-items: center; gap: 4px; height: calc(30px * var(--iz)); font-size: calc(12px * var(--iz)); white-space: nowrap; color: var(--dim); cursor: grab; user-select: none; max-width: 100%; padding-bottom: calc(4px * var(--iz)); }
  .ab.selected .ab-head { color: var(--accent); }
  .ab-head .name { color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; flex: 0 0 auto; max-width: 75%; }
  .ab.selected .ab-head .name { color: var(--accent); }
  .ab-head .url { overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
  .ab-head > span:nth-child(3) { flex: none; }
  .ab-head { overflow: hidden; }
  .ab-head .tools { display: none; gap: 2px; margin-left: 4px; flex: 0 1 auto; min-width: 0; }
  .ab:hover .ab-head .tools, .ab.selected .ab-head .tools { display: flex; }
  /* With the tools showing, the URL and size step aside so nothing spills onto the next artboard. */
  .ab:hover .ab-head .url, .ab.selected .ab-head .url, .ab:hover .ab-head > span:nth-child(3), .ab.selected .ab-head > span:nth-child(3) { display: none; }
  .ab-head button, .ab-head select { height: 1.9em; padding: 0 .45em; border: 1px solid var(--line); border-radius: .4em; background: var(--tk-n2c2c2c, #2c2c2c); cursor: pointer; font-size: 1em; }
  .ab-head select { max-width: 13em; }
  .ab-head input { font-size: 1em; height: 1.8em; background: var(--tk-n2c2c2c, #2c2c2c); border: 1px solid var(--accent); border-radius: .3em; padding: 0 .4em; color: var(--text); }
  .ab-frame { position: relative; overflow: hidden; border-radius: 10px; background: var(--tk-hi, #fff); box-shadow: 0 0 0 1px var(--line), 0 12px 40px rgba(0,0,0,calc(.45 * var(--tk-sh, 1))); }
  .ab.selected .ab-frame { box-shadow: 0 0 0 calc(2px * var(--iz)) var(--accent), 0 12px 40px rgba(0,0,0,calc(.45 * var(--tk-sh, 1))); }
  .ab-frame iframe { display: block; width: 100%; height: 100%; border: 0; }
  .ab-layer { position: absolute; inset: 0; pointer-events: none; }
  .fold { position: absolute; top: 0; bottom: 0; left: 50%; width: 2px; transform: translateX(-50%); background: linear-gradient(90deg, transparent, rgba(0,0,0,.18), transparent); box-shadow: 0 0 12px rgba(0,0,0,calc(.25 * var(--tk-sh, 1))); }
  .grid-cols { position: absolute; inset: 0; display: flex; }
  .grid-cols div { flex: 1; background: rgba(242, 72, 34, .1); }
  .baseline { position: absolute; inset: 0; background-image: repeating-linear-gradient(to bottom, rgba(13, 153, 255, .22) 0 1px, transparent 1px 8px); }
  .minimap { position: absolute; right: 12px; bottom: 12px; width: 180px; height: 120px; background: rgba(var(--tk-float, 30,30,30), .92); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; z-index: 6; cursor: pointer; }
  .minimap div { position: absolute; }
  .minimap .mini-ab { background: var(--tk-n3a3a3a, #3a3a3a); border-radius: 1px; }
  .minimap .mini-ab.selected { background: var(--accent); }
  .minimap .mini-view { border: 1px solid var(--accent); background: rgba(13,153,255,.08); }
  #ui-tweaks-root { width: 336px; flex: none; background: var(--tk-n212121, #212121); border-left: 1px solid var(--line); overflow: hidden; }
  /* Another version side by side: a second frame to the right, each with its label above. */
  .vs-label { display: none; position: absolute; left: 0; right: 0; bottom: 100%; padding-bottom: calc(8px * var(--iz)); font-size: calc(13px * var(--iz)); line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
  .vs-label b { color: var(--text); font-weight: 600; }
  .viewport.versus .vs-label { display: block; }
  .vs-ab .ab-frame { background: var(--tk-hi, #fff); }
  .wd-ab .ab-frame { background: var(--tk-hi, #fff); box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(var(--tk-fg, 255,255,255),.14), 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .wd-label { position: absolute; left: 0; right: 0; bottom: 100%; padding-bottom: calc(10px * var(--iz)); font: 500 calc(12px * var(--iz))/1.3 system-ui, -apple-system, sans-serif; color: var(--dim); white-space: nowrap; }
  .wd-label b { color: var(--text); font-weight: 600; margin-right: .4em; }
  .viewport:not(.widths) .wd-ab { display: none; }
  .vs-wait { position: absolute; inset: 0; display: grid; place-items: center; background: var(--tk-n1b1b1b, #1b1b1b); color: var(--dim); font-size: calc(14px * var(--iz)); text-align: center; padding: 24px; white-space: pre-wrap; }
  .vs-wait[hidden] { display: none; }
  .vs-pop { position: fixed; top: 44px; right: 348px; width: 340px; max-height: 70vh; display: flex; flex-direction: column; z-index: 20; background: var(--bar); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); overflow: hidden; }
  .vs-pop[hidden] { display: none; }
  .vs-pop .vs-now { padding: 10px 12px; border-bottom: 1px solid var(--line); font-size: 12px; color: var(--dim); }
  .vs-pop .vs-now b { color: var(--text); }
  .vs-pop .vs-now button { margin-top: 8px; width: 100%; height: 28px; border-radius: 7px; border: 0; background: rgba(var(--tk-fg, 255,255,255),.08); cursor: pointer; }
  .vs-pop input { margin: 8px 12px; height: 28px; border-radius: 7px; border: 1px solid var(--line); background: var(--tk-n1b1b1b, #1b1b1b); color: var(--text); padding: 0 8px; }
  .vs-pop .vs-list { overflow-y: auto; padding-bottom: 6px; }
  .vs-pop h4 { margin: 8px 12px 4px; font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: var(--dim); font-weight: 600; }
  .vs-pop .vs-ref { display: block; width: 100%; text-align: left; border: 0; background: transparent; padding: 6px 12px; cursor: pointer; }
  .vs-pop .vs-ref:hover, .vs-pop .vs-ref.on { background: var(--tk-n2c2c2c, #2c2c2c); }
  .vs-pop .vs-ref span { display: block; color: var(--dim); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .vs-pop .vs-err { padding: 10px 12px; color: var(--tk-cff8a80, #ff8a80); white-space: pre-wrap; font-size: 11px; }
  .vs-toggle.on { color: var(--accent); }
  /* Explore board: an element and its variations, each a live copy of the screen cropped to it. */
  .body { position: relative; }
  .explore { position: absolute; inset: 0; z-index: 8; display: flex; flex-direction: column; background: var(--tk-n171717, #171717); }
  .explore[hidden] { display: none; }
  .ex-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); background: var(--tk-n1c1c1c, #1c1c1c); }
  .ex-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--tk-hi, #fff); letter-spacing: -.01em; }
  .ex-head .ex-el { font: 12px var(--mono); color: var(--dim); max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ex-head input { flex: 1 1 220px; min-width: 160px; height: 32px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); color: var(--text); padding: 0 10px; font: 500 12.5px system-ui, -apple-system, sans-serif; outline: none; }
  .ex-head input:focus { background: rgba(var(--tk-fg, 255,255,255),.1); box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.15); }
  .ex-head button { height: 32px; padding: 0 12px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 12.5px system-ui, -apple-system, sans-serif; cursor: pointer; white-space: nowrap; }
  .ex-head button:hover { background: rgba(var(--tk-fg, 255,255,255),.1); color: var(--text); }
  .ex-refs { display: inline-flex; gap: 4px; }
  .ex-ref { position: relative; width: 32px; height: 32px; border-radius: 6px; overflow: hidden; box-shadow: inset 0 0 0 1px var(--line); }
  .ex-ref img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .ex-ref button { position: absolute; inset: 0; width: 100%; height: 100%; padding: 0; border: 0; border-radius: 0; background: rgba(0,0,0,.55); color: #fff; font-size: 11px; opacity: 0; }
  .ex-ref:hover button { opacity: 1; }
  .ex-head button.ex-more { background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; }
  .ex-head button.ex-more:hover { background: #e4e4e4; }
  .ex-grid { flex: 1; overflow: auto; padding: 20px 16px 40px; display: flex; flex-wrap: wrap; gap: 20px; align-content: flex-start; align-items: flex-start; }
  .ex-card { flex: none; display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: 14px; background: var(--tk-n212121, #212121); border: 1px solid var(--line); max-width: 100%; }
  .ex-card.original { border-color: rgba(108,184,255,.35); }
  .ex-card .ex-name { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--tk-hi, #fff); }
  .ex-card.original .ex-name::before { content: "Original"; font: 600 10.5px system-ui, sans-serif; color: var(--tk-c6cb8ff, #6cb8ff); background: rgba(13,153,255,.16); padding: 2px 7px; border-radius: 999px; }
  .ex-card .ex-why { font-size: 12px; color: var(--dim); line-height: 1.45; max-width: 360px; }
  .ex-view { position: relative; overflow: hidden; border-radius: 10px; background: repeating-conic-gradient(var(--tk-n1e1e1e, #1e1e1e) 0 25%, var(--tk-n191919, #191919) 0 50%) 0 0 / 16px 16px; min-width: 120px; min-height: 60px; }
  .ex-view iframe { position: absolute; left: 0; top: 0; border: 0; transform-origin: 0 0; pointer-events: none; background: transparent; }
  .ex-view .ex-msg { position: absolute; inset: 0; display: grid; place-items: center; padding: 12px; text-align: center; color: var(--dim); font-size: 12px; }
  .ex-card .ex-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .ex-card .ex-actions button.on { background: rgba(var(--tk-fg, 255,255,255),.14); color: var(--tk-hi, #fff); }
  .ex-edit { display: grid; gap: 4px; max-width: 360px; }
  .ex-edit .ex-html { width: 100%; min-height: 90px; resize: vertical; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); color: var(--text); padding: 8px; font: 11px/1.45 var(--mono); outline: none; }
  .ex-edit .ex-html:focus { box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.25); }
  .ex-card .ex-name .ex-kind { padding: 1px 6px; border-radius: 5px; background: rgba(132,204,22,.16); color: var(--tk-ca3e635, #a3e635); font-size: 10.5px; font-weight: 600; }
  .ex-skills { display: inline-flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .ex-skills[hidden] { display: none; }
  .ex-skills > span { color: var(--dim); font-size: 11.5px; margin: 0 2px 0 4px; }
  .ex-head .ex-skills button { height: 26px; padding: 0 9px; font-size: 11.5px; }
  .ex-head .ex-skills button.on { background: rgba(var(--tk-fg, 255,255,255),.14); color: var(--tk-hi, #fff); }
  .ex-card .ex-name .ex-skill { padding: 1px 6px; border-radius: 5px; background: rgba(147,197,253,.14); color: var(--tk-c93c5fd, #93c5fd); font-size: 10.5px; font-weight: 600; }
  .ex-mode { display: inline-flex; padding: 2px; border-radius: 9px; background: rgba(var(--tk-fg, 255,255,255),.05); }
  .ex-head .ex-mode button { height: 28px; padding: 0 10px; background: transparent; }
  .ex-head .ex-mode button.on { background: rgba(var(--tk-fg, 255,255,255),.12); color: var(--tk-hi, #fff); }
  .ex-head .ex-mode button:not(.on):hover { color: var(--tk-hi, #fff); }
  .ex-edit[hidden] { display: none; }
  .ex-edit-row { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1.2fr) 24px; gap: 4px; align-items: center; font: 11px var(--mono); color: var(--dim); }
  .ex-edit-row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ex-edit-row input:not(.ex-swatch) { min-width: 0; height: 26px; border: 0; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.05); color: var(--text); padding: 0 8px; font: 11.5px var(--mono); outline: none; }
  .ex-edit-row input:not(.ex-swatch):focus { box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.25); }
  .ex-edit-row .ex-swatch { width: 22px; height: 22px; padding: 0; border: 0; border-radius: 5px; background: none; cursor: pointer; }
  .ex-edit-row:not(:has(.ex-swatch)) { grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) 24px; }
  .ex-card .ex-edit-row button { height: 24px; border: 0; border-radius: 6px; background: transparent; color: var(--dim); cursor: pointer; }
  .ex-card .ex-edit-row button:hover { background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); }
  .ex-card .ex-edit .ex-keep { height: 28px; margin-top: 2px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .ex-full { position: absolute; inset: 0; z-index: 3; display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 16px; background: rgba(var(--tk-float, 12,12,12), .92); overflow: auto; }
  .ex-full-head { display: flex; align-items: center; gap: 10px; color: var(--tk-hi, #fff); font-size: 13px; }
  .ex-full-head span { color: var(--dim); font-size: 12px; }
  .ex-full-head button { height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .ex-full-head button.use { background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; }
  .ex-full .ex-view { flex: none; box-shadow: 0 8px 40px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .ex-card .ex-actions button { flex: 1; height: 30px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; white-space: nowrap; }
  .ex-card .ex-actions button:hover { background: rgba(var(--tk-fg, 255,255,255),.1); color: var(--text); }
  .ex-card .ex-actions button.use { background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; }
  .ex-card .ex-actions button.use:hover { background: #e4e4e4; }
  .ex-card.pending { width: 260px; }
  .ex-card.used { border-color: rgba(142,230,168,.45); }
  .ex-card.used .ex-name::after { content: "Used"; font: 600 10.5px system-ui, sans-serif; color: var(--tk-c8ee6a8, #8ee6a8); background: rgba(142,230,168,.14); padding: 2px 7px; border-radius: 999px; }
  .ex-pop { position: fixed; z-index: 20; width: 300px; max-height: 60vh; overflow: auto; padding: 6px; background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 8px 32px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); display: grid; gap: 2px; }
  .ex-pop[hidden] { display: none; }
  .ex-pop button { display: grid; gap: 2px; text-align: left; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--text); cursor: pointer; font: 500 12.5px system-ui, -apple-system, sans-serif; }
  .ex-pop button:hover { background: rgba(var(--tk-fg, 255,255,255),.08); }
  .ex-pop button span { color: var(--dim); font: 11px var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ck-all { position: fixed; z-index: 30; right: 16px; top: 64px; width: min(520px, calc(100vw - 32px)); max-height: calc(100vh - 96px); display: flex; flex-direction: column; background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 12px 48px rgba(0,0,0,calc(.55 * var(--tk-sh, 1))); }
  .ck-all[hidden] { display: none; }
  .ck-all-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
  .ck-all-head h3 { margin: 0; font-size: 13px; color: var(--tk-hi, #fff); }
  .ck-all-sum { flex: 1; color: var(--dim); font-size: 12px; }
  .ck-all-head button { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .ck-all-list { overflow: auto; padding: 6px; display: grid; gap: 2px; }
  .ck-all-row { display: grid; grid-template-columns: 26px minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 8px; border: 0; border-radius: 8px; background: transparent; color: var(--text); text-align: left; cursor: pointer; font: 12px system-ui, -apple-system, sans-serif; }
  .ck-all-row:hover { background: rgba(var(--tk-fg, 255,255,255),.06); }
  .ck-all-n { width: 22px; height: 22px; border-radius: 11px; display: grid; place-items: center; font-weight: 700; font-size: 11px; color: var(--tk-hi, #fff); background: var(--tk-n3a3a3a, #3a3a3a); }
  .ck-all-n.bad { background: #e5484d; } .ck-all-n.warn { background: #d97706; } .ck-all-n.ok { background: #2f7d4f; }
  .ck-all-name { display: grid; min-width: 0; }
  .ck-all-name b { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ck-all-name span, .ck-all-kinds { color: var(--dim); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ck-all-wait { padding: 10px; color: var(--dim); font-size: 12px; }
  .copy-deck { width: min(640px, calc(100vw - 32px)); }
  .gallery { position: fixed; z-index: 30; left: 12px; right: 312px; top: 64px; bottom: 16px; display: flex; flex-direction: column; background: var(--tk-n1c1c1c, #1c1c1c); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 12px 48px rgba(0,0,0,calc(.55 * var(--tk-sh, 1))); }
  .gallery[hidden] { display: none; }
  .phone-pop { position: fixed; z-index: 30; top: 64px; width: 260px; padding: 16px; background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 12px 48px rgba(0,0,0,calc(.55 * var(--tk-sh, 1))); color: var(--text); font: 12.5px/1.45 system-ui, -apple-system, sans-serif; text-wrap: pretty; }
  .phone-pop[hidden] { display: none; }
  .phone-pop .qr { display: grid; place-items: center; width: 228px; height: 228px; border-radius: 10px; background: var(--tk-hi, #fff); }
  .phone-pop .qr svg { width: 204px; height: 204px; }
  .phone-pop b { display: block; margin: 12px 0 2px; color: var(--tk-hi, #fff); font-weight: 600; }
  .phone-pop code { display: block; padding: 6px 8px; margin-top: 6px; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--tk-hi, #fff); font: 11.5px var(--mono, ui-monospace, monospace); word-break: break-all; user-select: all; }
  .phone-pop .warn { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(255,178,32,.12); color: var(--tk-cffcf70, #ffcf70); }
  .gal-body { flex: 1; overflow: auto; padding: 8px 16px 24px; }
  .gal-comp { margin-top: 18px; }
  .gal-comp h4 { display: flex; align-items: baseline; gap: 10px; margin: 0 0 10px; font: 600 13px system-ui, -apple-system, sans-serif; color: var(--tk-hi, #fff); }
  .gal-comp h4 span { color: var(--dim); font: 400 11px var(--mono, ui-monospace, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .gal-row { display: flex; flex-wrap: wrap; gap: 12px; }
  .gal-card { width: 260px; display: flex; flex-direction: column; border-radius: 10px; overflow: hidden; background: var(--tk-n262626, #262626); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.08); }
  .gal-prev { height: 170px; display: grid; place-items: center; overflow: hidden; background: repeating-conic-gradient(var(--tk-n2c2c2c, #2c2c2c) 0 25%, var(--tk-n262626, #262626) 0 50%) 0 0 / 16px 16px; }
  .gal-prev > div { transform-origin: center; flex: none; }
  .gal-meta { display: flex; align-items: center; gap: 6px; padding: 8px 10px; }
  .gal-meta span { flex: 1; min-width: 0; color: var(--dim); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .gal-meta button { height: 24px; padding: 0 8px; border: 0; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 500 11.5px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .gal-meta button:hover { background: rgba(var(--tk-fg, 255,255,255),.14); }
  .cd-search { margin: 8px 10px 2px; height: 30px; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.04); color: var(--tk-hi, #fff); font: 12.5px system-ui, -apple-system, sans-serif; }
  .cd-row { display: grid; grid-template-columns: minmax(0, 1fr) 150px; gap: 10px; align-items: start; padding: 6px 8px; border-radius: 8px; }
  .cd-row:hover { background: rgba(var(--tk-fg, 255,255,255),.04); }
  .cd-row textarea { width: 100%; min-height: 30px; padding: 6px 8px; border: 1px solid transparent; border-radius: 7px; background: rgba(var(--tk-fg, 255,255,255),.05); color: var(--tk-hi, #fff); font: 12.5px/1.4 system-ui, -apple-system, sans-serif; resize: vertical; field-sizing: content; text-wrap: pretty; }
  .cd-row textarea:focus { outline: none; border-color: #0d99ff; }
  .cd-row.changed textarea { border-color: rgba(255,196,107,.6); background: rgba(255,196,107,.08); }
  .cd-where { color: var(--dim); font-size: 11px; line-height: 1.35; padding-top: 7px; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
  .cd-foot { display: flex; gap: 8px; align-items: center; padding: 10px 14px; border-top: 1px solid var(--line); }
  .cd-foot span { flex: 1; color: var(--dim); font-size: 12px; }
  .cd-foot button { height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .cd-foot button.primary { background: #0d99ff; }
  .cd-foot button:disabled { opacity: .4; cursor: default; }
  .ex-pop .ex-forget { color: var(--dim); font-size: 11.5px; text-align: center; }
  .ex-card.pending .ex-view { height: 140px; display: grid; place-items: center; color: var(--dim); font-size: 12px; }
  .ex-card.pending .ex-view::after { content: ""; width: 16px; height: 16px; border-radius: 50%; border: 2px solid rgba(var(--tk-fg, 255,255,255),.15); border-top-color: #fff; animation: ex-spin .8s linear infinite; }
  @keyframes ex-spin { to { transform: rotate(360deg); } }
  .ex-card.failed .ex-view { height: 80px; }
  .rv-pop { position: fixed; z-index: 20; width: 320px; padding: 12px; background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 8px 32px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); display: grid; gap: 8px; }
  .rv-pop[hidden], .rv-progress[hidden] { display: none; }
  .rv-pop h4 { margin: 0; font-size: 13px; font-weight: 600; color: var(--label); }
  .rv-pop p { margin: 0; color: var(--dim); font-size: 12px; line-height: 1.45; }
  .rv-pop input, .rv-pop textarea { width: 100%; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); color: var(--text); font: 500 12.5px system-ui, -apple-system, sans-serif; padding: 9px 10px; outline: none; resize: vertical; }
  .rv-pop input:focus, .rv-pop textarea:focus { background: rgba(var(--tk-fg, 255,255,255),.1); box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.15); }
  .rv-pop .rv-seg { display: flex; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); }
  .rv-pop .rv-seg button { flex: 1; height: 28px; border: 0; border-radius: 6px; background: transparent; color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .rv-pop .rv-seg button.on { background: rgba(var(--tk-fg, 255,255,255),.14); color: var(--tk-hi, #fff); }
  .rv-pop .rv-go { height: 34px; border: 0; border-radius: 8px; background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font: 600 13px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .rv-pop .rv-go:hover { background: #e4e4e4; }
  .rv-pop .rv-done { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--line); }
  .rv-pop .rv-done b { font-size: 12.5px; color: var(--tk-hi, #fff); }
  .rv-pop .rv-row { display: flex; gap: 6px; }
  .rv-pop .rv-row a, .rv-pop .rv-row button { flex: 1; height: 30px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; text-decoration: none; cursor: pointer; }
  .rv-pop .rv-row a:hover, .rv-pop .rv-row button:hover { background: rgba(var(--tk-fg, 255,255,255),.1); color: var(--text); }
  .rv-pop .rv-recent { display: grid; gap: 2px; max-height: 120px; overflow: auto; }
  .rv-pop .rv-recent a { color: var(--label); font-size: 12px; text-decoration: none; padding: 4px 6px; border-radius: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rv-pop .rv-recent a:hover { background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--text); }
  .rv-progress { position: fixed; top: 10px; left: 50%; transform: translateX(-50%); z-index: 30; display: flex; align-items: center; gap: 10px; padding: 8px 10px 8px 14px; background: var(--tk-n2a2a2a, #2a2a2a); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); font-size: 13px; }
  .rv-progress button { height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--label); cursor: pointer; }
  .guides-pop { position: fixed; z-index: 20; width: 260px; padding: 10px; background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 8px 32px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .guides-pop[hidden] { display: none; }
  .guides-pop h4 { margin: 2px 2px 6px; font-size: 13px; font-weight: 600; color: var(--label); }
  .guides-pop h4 + .gd-row { margin-bottom: 10px; }
  .gd-row { display: flex; gap: 0; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); }
  .gd-opt { flex: 1; height: 28px; border: 0; border-radius: 6px; background: transparent; color: var(--label); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; transition: background .15s, color .15s; }
  .gd-opt:hover { color: var(--text); }
  .gd-opt.on { background: rgba(var(--tk-fg, 255,255,255),.14); color: var(--tk-hi, #fff); }
  .gd-hint { margin: 2px 2px 0; color: var(--dim); font-size: 11.5px; line-height: 1.45; }
  .toolbar .guides-toggle.on { background: rgba(13,153,255,.16); color: var(--tk-c6cb8ff, #6cb8ff); }
  .vs-modes { display: inline-flex; gap: 0; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); flex: none; }
  .vs-modes[hidden], .vs-mirror[hidden] { display: none; }
  .scheme-seg { display: inline-flex; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.05); flex: none; }
  .toolbar .scheme-seg button { height: 26px; padding: 0 9px; border-radius: 6px; }
  .toolbar .scheme-seg button.on { background: rgba(var(--tk-fg, 255,255,255),.12); color: var(--tk-hi, #fff); }
  .toolbar .vs-modes button { height: 26px; padding: 0 10px; border-radius: 6px; }
  .toolbar .vs-modes button.on { background: rgba(var(--tk-fg, 255,255,255),.12); color: var(--tk-hi, #fff); }
  .waiting { padding: 24px 18px; color: var(--dim); line-height: 1.5; text-align: center; }
  @media (max-width: 720px) { #ui-tweaks-root { width: 300px; } .minimap { display: none; } }
  /* ---------- DialKit skin ----------
     The studio's chrome in the panel's language (after DialKit): #212121 surfaces, quiet 5% white fills,
     8px corners, 13px medium labels at 70% white, monospace values, semibold sentence-case titles,
     a soft pill for what's on, and one white primary action. Later rules override the ones above. */
  :root {
    --bg: var(--tk-n171717, #171717); --bar: var(--tk-n212121, #212121); --line: rgba(var(--tk-fg, 255,255,255),.08); --text: rgba(var(--tk-fg, 255,255,255),.95); --dim: rgba(var(--tk-fg, 255,255,255),.5);
    --label: rgba(var(--tk-fg, 255,255,255),.7); --fill: rgba(var(--tk-fg, 255,255,255),.05); --hover: rgba(var(--tk-fg, 255,255,255),.1); --active: rgba(var(--tk-fg, 255,255,255),.12);
    --radius: 8px; --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  html, body { font: 500 12.5px/1.4 system-ui, -apple-system, "SF Pro Display", "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
  .toolbar { height: auto; min-height: 48px; flex-wrap: wrap; align-content: center; gap: 6px 0; padding: 8px 10px; overflow: visible; background: var(--bar); border-bottom: 1px solid var(--line); }
  .tb-group { display: flex; align-items: center; gap: 2px; flex: none; max-width: 100%; }
  .tb-group:first-child { flex: 0 1 auto; min-width: 0; }
  .tb-group .focus-pick { min-width: 72px; flex: 0 1 auto; }
  .tb-group .focus-tools { min-width: 0; }
  .tb-group + .tb-group { margin-left: 10px; } /* spacing, not divider lines: a wrapped row would start with one */
  .tb-group.tb-end { margin-left: auto; }
  .tb-group[hidden], .toolbar button[hidden] { display: none; }
  .focus-tools { min-width: auto; }
  .toolbar button, .toolbar a.tb { height: 30px; padding: 0 9px; border: 0; border-radius: var(--radius); color: var(--label); font-weight: 500; transition: background .15s, color .15s; }
  .toolbar button:hover, .toolbar a.tb:hover { background: var(--hover); color: var(--text); }
  .toolbar button.on, .vs-toggle.on { background: var(--active); color: var(--tk-hi, #fff); }
  .toolbar select { height: 30px; border: 0; border-radius: var(--radius); background: var(--fill); color: var(--label); padding: 0 8px; transition: background .15s; }
  .toolbar select:hover { background: var(--hover); color: var(--text); }
  .sep { height: 18px; background: var(--line); margin: 0 4px; }
  .zoom, .focus-zoom { font-family: var(--mono); font-size: 11.5px; color: var(--dim); padding: 0 4px; white-space: nowrap; flex: none; }
  /* Width slider, DialKit style: a slim track filled up to the thumb, breakpoints as ticks on the track. */
  .ws { position: relative; display: flex; align-items: center; width: 140px; height: 30px; margin: 0 6px; flex: none; }
  .ws .width-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 20px; margin: 0; background: transparent; cursor: pointer; accent-color: var(--tk-hi, #fff); }
  .ws .width-slider:focus { outline: none; }
  .ws .width-slider::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: linear-gradient(rgba(var(--tk-fg, 255,255,255),.7), rgba(var(--tk-fg, 255,255,255),.7)) 0 / var(--p, 50%) 100% no-repeat, rgba(var(--tk-fg, 255,255,255),.12); }
  .ws .width-slider::-moz-range-track { height: 4px; border-radius: 2px; background: rgba(var(--tk-fg, 255,255,255),.12); }
  .ws .width-slider::-moz-range-progress { height: 4px; border-radius: 2px; background: rgba(var(--tk-fg, 255,255,255),.7); }
  .ws .width-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4px; border-radius: 50%; background: var(--tk-hi, #fff); border: 0; box-shadow: 0 1px 4px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); transition: transform .12s; }
  .ws .width-slider::-moz-range-thumb { width: 12px; height: 12px; border-radius: 50%; background: var(--tk-hi, #fff); border: 0; box-shadow: 0 1px 4px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .ws .width-slider:hover::-webkit-slider-thumb, .ws .width-slider:active::-webkit-slider-thumb { transform: scale(1.15); }
  .ws-ticks { position: absolute; left: 6px; right: 6px; top: 50%; height: 0; pointer-events: none; }
  .ws-ticks i { position: absolute; top: -4px; width: 2px; height: 8px; margin-left: -1px; border-radius: 1px; background: rgba(var(--tk-fg, 255,255,255),.35); }
  .ab-frame { border-radius: 12px; box-shadow: 0 0 0 1px var(--line), 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .ab.selected .ab-frame { box-shadow: 0 0 0 1px var(--line), 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  /* Comparing: a badge per screen saying which version it is, in that side's colour (yours blue,
     the other amber), with its role and commit; the frame gets a matching outline. */
  .vs-label { --vs: #6cb8ff; --vs-bg: rgba(13,153,255,.16); display: none; align-items: center; gap: calc(8px * var(--iz)); padding-bottom: calc(12px * var(--iz)); font: 500 calc(12px * var(--iz))/1.3 var(--mono); color: var(--dim); }
  .vs-ab .vs-label { --vs: #ffc46b; --vs-bg: rgba(255,196,107,.16); }
  .viewport.versus .vs-label { display: flex; }
  .vs-label .vs-branch { display: inline-flex; align-items: center; gap: .5em; flex: none; max-width: 60%; padding: .35em .8em; border-radius: 999px; background: var(--vs-bg); color: var(--vs); font: 600 calc(15px * var(--iz))/1.2 system-ui, -apple-system, sans-serif; letter-spacing: -.01em; }
  .vs-label .vs-branch span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vs-label .vs-branch::before { content: ""; width: .55em; height: .55em; border-radius: 50%; background: var(--vs); flex: none; }
  .vs-label .vs-role { flex: none; padding: .25em .6em; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--label); font: 500 calc(11.5px * var(--iz))/1.2 system-ui, -apple-system, sans-serif; }
  .vs-label .vs-meta { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .viewport.versus .ab .ab-frame { box-shadow: 0 0 0 calc(2px * var(--iz)) rgba(13,153,255,.55), 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .viewport.versus .vs-ab .ab-frame { box-shadow: 0 0 0 calc(2px * var(--iz)) rgba(255,196,107,.55), 0 16px 48px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .note { background: var(--tk-n2a2a2a, #2a2a2a); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); font-size: 13px; padding: 9px 14px; }
  .note.has-action { pointer-events: auto; display: flex; align-items: center; gap: 12px; padding-right: 8px; }
  .note.has-action button { flex: none; height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: #4ade80; color: #08210f; font: inherit; font-weight: 600; cursor: pointer; }
  .note.has-action button:active { scale: .96; }

  /* Routes sidebar */
  .pages { width: 240px; padding: 12px; background: var(--bar); border-right: 1px solid var(--line); scrollbar-width: thin; scrollbar-color: rgba(var(--tk-fg, 255,255,255),.12) transparent; }
  .pages-actions { display: grid; gap: 6px; padding: 0 0 12px; border-bottom: 1px solid var(--line); }
  .pages-actions button { height: 32px; border-radius: var(--radius); background: var(--fill); color: var(--label); font-size: 12.5px; font-weight: 500; justify-content: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: background .15s, color .15s; }
  .pages-actions button:hover { background: var(--hover); color: var(--text); }
  .pages-actions button.primary { background: var(--tk-hi, #fff); color: var(--tk-lo, #212121); font-weight: 600; }
  .pages-actions button.primary:hover { background: color-mix(in srgb, var(--tk-hi, #fff) 88%, var(--tk-n212121, #212121)); color: #212121; }
  .pages-actions button:disabled, .pages-actions button.primary:disabled { background: var(--fill); color: var(--dim); opacity: 1; }
  .pages h4 { display: flex; align-items: baseline; gap: 6px; margin: 14px 0 8px; font-size: 13px; font-weight: 600; color: var(--label); text-transform: none; letter-spacing: -.01em; }
  .pages h4 span { font-family: var(--mono); font-size: 11px; font-weight: 500; color: var(--dim); }
  .pages .pg-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .pages button.pg-route { height: 32px; padding: 0 10px; border-radius: var(--radius); background: var(--fill); color: var(--label); gap: 8px; transition: background .15s, color .15s; }
  .pages button.pg-route:hover { background: var(--hover); color: var(--text); }
  .pages button.pg-route .path { font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .pages button.pg-route[data-params] .path { color: var(--dim); }
  .pages button.pg-route .src { margin-left: auto; flex: none; font-size: 11px; color: var(--dim); }
  .pages button.pg-route .src + .src { margin-left: 0; }
  .pages button.pg-route.have { background: transparent; box-shadow: inset 0 0 0 1px var(--line); }
  .pages button.pg-route .tick { color: var(--tk-c8ee6a8, #8ee6a8); font-size: 11px; }
  .pages button.pg-route i { width: 6px; height: 6px; border-radius: 3px; background: #a78bfa; flex: none; }
  .pages .pages-empty { padding: 4px 2px; color: var(--dim); font-size: 12px; line-height: 1.5; }
  .pages button.pg-screen .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; font-size: 12.5px; }
  .pages button.pg-screen .src { font-family: var(--mono); max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pages button.pg-screen.on { background: var(--active); color: var(--tk-hi, #fff); }
  .pages .pg-last { font-size: 11.5px; line-height: 1.45; color: var(--dim); padding: 2px 2px 0; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .pages .pg-last.err { color: var(--tk-cef9a9a, #ef9a9a); }
  .vs-pages { order: 3; border-right: 0; border-left: 1px solid var(--line); }
  .vs-pages .vs-head { margin: 0 0 10px; font-size: 12px; line-height: 1.45; color: var(--dim); }
  .vs-pages .vs-head b { display: block; color: var(--tk-cfbbf24, #fbbf24); font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pages button.pg-screen .miss { margin-left: auto; flex: none; font-size: 10.5px; color: var(--dim); }
  /* Layers, Dessn's left panel: the screen's tree beside its list of screens. */
  .lyr-tabs { display: flex; gap: 2px; margin: 0 0 8px; padding: 2px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255), .06); }
  .pages .lyr-tabs button { flex: 1; justify-content: center; padding: 5px 0; border-radius: 6px; color: var(--dim); font-size: 12px; font-weight: 500; }
  .pages .lyr-tabs button:hover { background: transparent; color: var(--tk-hi, #fff); }
  .pages .lyr-tabs button.on { background: rgba(var(--tk-fg, 255,255,255), .1); color: var(--tk-hi, #fff); }
  .studio.on-canvas .pages .lyr-tabs, .studio.on-canvas .pages .lyr-body, .pages:not(.lt-layers) .lyr-body, .studio:not(.on-canvas) .pages.lt-layers .pg-body { display: none; }
  .lyr-body { position: relative; margin: 0 -6px; font-size: 12px; }
  .lyr-body.lyr-dragging, .lyr-body.lyr-dragging .lyr-row { cursor: grabbing; }
  .pages .lyr-body button.lyr-row.lyr-src { opacity: .45; }
  .lyr-line { position: absolute; right: 6px; height: 2px; border-radius: 1px; background: #0d99ff; pointer-events: none; }
  .lyr-line::before { content: ""; position: absolute; left: -4px; top: -2px; width: 6px; height: 6px; box-sizing: border-box; border: 1.5px solid #0d99ff; border-radius: 50%; background: var(--bar); }
  .lyr-line[hidden] { display: none; }
  .pages .lyr-body button.lyr-row { gap: 5px; height: 26px; padding-top: 0; padding-bottom: 0; padding-right: 8px; border-radius: 6px; color: rgba(var(--tk-fg, 255,255,255), .8); white-space: nowrap; }
  .pages .lyr-body button.lyr-row:hover { background: rgba(var(--tk-fg, 255,255,255), .06); }
  .pages .lyr-body button.lyr-row.on { background: rgba(13,153,255,.2); color: var(--tk-hi, #fff); }
  .lyr-row .lc { flex: none; display: grid; place-items: center; width: 14px; height: 18px; border-radius: 4px; color: var(--dim); }
  .lyr-row .lc svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; transition: rotate .12s; }
  .lyr-row.open .lc svg { rotate: 90deg; }
  .lyr-row .lc:hover { color: var(--tk-hi, #fff); }
  .lyr-row .li { flex: none; width: 14px; text-align: center; font-size: 10px; color: var(--dim); }
  .lyr-row .ln { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .lyr-row.comp .ln, .lyr-row.comp .li { color: #b18cff; }
  .lyr-row .lt { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
  .lyr-row .ld { flex: none; width: 6px; height: 6px; border-radius: 3px; background: #0d99ff; }
  /* On the canvas a screen's row offers Open on hover (and on the selected one): one click to its screen view. */
  .pages button.pg-screen .pg-open { display: none; flex: none; margin-left: auto; padding: 3px 8px; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255), .1); color: var(--tk-hi, #fff); font-size: 11.5px; font-weight: 500; line-height: 1.2; transition-property: background-color, scale; transition-duration: .12s; }
  .pages button.pg-screen .pg-open:hover { background: #0d99ff; color: #fff; }
  .pages button.pg-screen .pg-open:active { scale: .96; }
  .on-canvas .pages button.pg-screen:hover .pg-open, .on-canvas .pages button.pg-screen.on .pg-open { display: block; }
  .on-canvas .pages button.pg-screen:hover .miss, .on-canvas .pages button.pg-screen.on .miss { display: none; }

  /* Popovers */
  .overview-pop, .vs-pop { background: var(--tk-n212121, #212121); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 8px 32px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .ov-card { border: 0; border-radius: 10px; background: var(--fill); }
  .ov-card:hover, .ov-card.on { border: 0; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.25); }
  .ov-card .ov-meta { font-size: 12.5px; color: var(--text); padding: 8px 10px; }
  .ov-card .ov-meta span { font-family: var(--mono); font-size: 11px; }
  .vs-pop { width: min(340px, calc(100vw - 24px)); padding: 6px; }
  .vs-pop .vs-now { padding: 10px; border-bottom: 1px solid var(--line); font-size: 12.5px; color: var(--label); line-height: 1.5; }
  .vs-pop .vs-now b { color: var(--tk-hi, #fff); font-weight: 600; }
  .vs-pop .vs-now button { margin-top: 10px; height: 32px; border-radius: var(--radius); background: var(--fill); color: var(--label); font-weight: 500; transition: background .15s, color .15s; }
  .vs-pop .vs-now button:hover { background: var(--hover); color: var(--text); }
  .vs-pop input { margin: 8px 4px; height: 32px; border: 0; border-radius: var(--radius); background: var(--fill); color: var(--text); padding: 0 10px; font-size: 12.5px; outline: none; }
  .vs-pop input:focus { background: var(--active); box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.15); }
  .vs-pop input::placeholder { color: rgba(var(--tk-fg, 255,255,255),.35); }
  .vs-pop .vs-list { padding: 0 4px 4px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; overflow-x: hidden; }
  .vs-pop h4 { margin: 10px 6px 6px; font-size: 13px; font-weight: 600; color: var(--label); text-transform: none; letter-spacing: -.01em; }
  .vs-pop .vs-ref { padding: 7px 10px; border-radius: var(--radius); color: var(--text); font-size: 12.5px; font-weight: 500; transition: background .15s; }
  .vs-pop .vs-ref:hover { background: var(--hover); }
  .vs-pop .vs-ref.on { background: var(--active); }
  .vs-pop .vs-ref span { margin-top: 2px; font-family: var(--mono); font-size: 11px; font-weight: 400; color: var(--dim); }
  .vs-pop .vs-err { margin: 6px 4px; padding: 10px; border-radius: var(--radius); background: rgba(239,119,119,.1); color: var(--tk-cef9a9a, #ef9a9a); font-family: var(--mono); font-size: 11px; }
  .vs-wait { background: var(--tk-n1c1c1c, #1c1c1c); color: var(--dim); font-size: calc(14px * var(--iz)); }
  #ui-tweaks-root { background: var(--tk-n212121, #212121); border-left: 1px solid var(--line); }
  .waiting { color: var(--dim); font-size: 13px; }

  /* ---------- premium pass ----------
     One icon set at one weight; square 30px icon buttons; words only where a word reads better;
     quiet hairline separators between groups; press feedback; tabular numbers. */
  .ic { display: block; flex: none; }
  .toolbar [hidden] { display: none !important; }
  .toolbar button[data-icon], .toolbar a[data-icon] { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
  .toolbar button[data-icon]:not(:has(.lbl)), .toolbar a[data-icon]:not(:has(.lbl)) { width: 30px; padding: 0; }
  .toolbar button[data-icon]:has(.lbl), .toolbar a[data-icon]:has(.lbl) { padding: 0 10px 0 8px; }
  /* The label sits on the icon's centre line (the pop-ups' .lbl headings have margins of their own). */
  .toolbar [data-icon] .lbl { margin: 0; line-height: 16px; }
  .toolbar .lbl { font-size: 12.5px; }
  .toolbar .count { min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.12); color: var(--tk-hi, #fff); font: 600 10.5px/16px system-ui, -apple-system, sans-serif; text-align: center; font-variant-numeric: tabular-nums; }
  .toolbar button:has(> .count):not(:has(.lbl)) { width: auto; padding: 0 8px 0 7px; }
  .toolbar button, .toolbar a.tb { color: rgba(var(--tk-fg, 255,255,255),.62); }
  .toolbar button:not(:disabled):active, .toolbar a.tb:active { transform: scale(0.96); }
  .toolbar button, .toolbar a.tb, .toolbar select { transition-property: background-color, color, transform; transition-duration: .15s; transition-timing-function: cubic-bezier(0.2, 0, 0, 1); }
  .tb-group + .tb-group { margin-left: 6px; padding-left: 6px; box-shadow: inset 1px 0 0 rgba(var(--tk-fg, 255,255,255),.07); }
  .tb-group.tb-end { box-shadow: none; }
  .scheme-seg button[data-icon], .vs-modes button { height: 26px; }
  .scheme-seg button[data-icon] { width: 28px; padding: 0; }
  .toolbar .scheme-seg button.on .ic { color: var(--tk-hi, #fff); }
  .toolbar select { font-weight: 500; }
  .focus-zoom, .zoom { font-variant-numeric: tabular-nums; }
  .sep { display: none; }

  /* ---------- canvas ----------
     Cards are the screen's real size inside the zoomed world; their labels and buttons are counter-scaled
     (--iz) so they read the same at any zoom. Screens have a hairline; variations a violet one. */
  .cv-layer { position: absolute; left: 0; top: 0; }
  .cv-links { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  .cv-links path { fill: none; }
  .cv-branch path { stroke: rgba(167,139,250,.55); }
  .cv-flow path { stroke: rgba(var(--tk-fg, 255,255,255),.35); }
  #cv-head path { fill: rgba(var(--tk-fg, 255,255,255),.55); }
  .cv-flow text { fill: rgba(var(--tk-fg, 255,255,255),.8); font-family: system-ui, -apple-system, sans-serif; font-weight: 500; text-anchor: middle; paint-order: stroke; stroke: #171717; stroke-linejoin: round; }
  .cv-card { position: absolute; }
  .cv-head { position: absolute; left: 0; right: 0; bottom: 100%; display: flex; align-items: baseline; gap: calc(8px * var(--iz)); padding-bottom: calc(8px * var(--iz)); font: 500 calc(12.5px * var(--iz))/1.2 system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255),.75); white-space: nowrap; cursor: grab; user-select: none; }
  .cv-head:active { cursor: grabbing; }
  .cv-name { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .cv-far .cv-screen .cv-meta, .cv-far .cv-meta, .cv-far .cv-actions, .cv-far .cv-flag { display: none; }
  .cv-variant .cv-body::after { content: ""; position: absolute; inset: 0; background: rgba(167,139,250,.0); pointer-events: none; transition: background-color .2s; }
  .cv-far .cv-variant .cv-body::after { background: rgba(167,139,250,.28); }
  .cv-far .cv-variant .cv-body { box-shadow: 0 0 0 calc(3px * var(--iz)) #a78bfa, 0 16px 48px rgba(0,0,0,.45); }
  .cv-flag { white-space: nowrap; }
  .cv-meta { flex: none; color: rgba(var(--tk-fg, 255,255,255),.4); font-size: calc(11.5px * var(--iz)); font-variant-numeric: tabular-nums; }
  .cv-body { position: relative; overflow: hidden; background: #fff; box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(255,255,255,.12), 0 16px 48px rgba(0,0,0,.45); transition: box-shadow .15s; }
  .cv-body iframe { border: 0; display: block; pointer-events: none; }
  .cv-variant .cv-head .cv-meta { padding: 0 calc(6px * var(--iz)); border-radius: calc(4px * var(--iz)); background: rgba(167,139,250,.16); color: var(--tk-cc4b5fd, #c4b5fd); }
  .cv-variant .cv-body { box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(167,139,250,.55), 0 16px 48px rgba(0,0,0,.45); }
  .cv-card.selected .cv-body { box-shadow: 0 0 0 calc(2px * var(--iz)) var(--accent), 0 16px 48px rgba(0,0,0,.45); }
  .cv-card.selected .cv-head { color: var(--tk-hi, #fff); }
  .cv-pending .cv-body { background: rgba(255,255,255,.03); box-shadow: inset 0 0 0 calc(1px * var(--iz)) rgba(167,139,250,.4); }
  .cv-wait { position: absolute; inset: 0; display: grid; place-items: center; background: var(--tk-n1b1b1b, #1b1b1b); color: rgba(var(--tk-fg, 255,255,255),.45); font: 500 calc(13px * var(--iz)) system-ui, -apple-system, sans-serif; }
  .cv-pending .cv-wait { background: transparent; }
  .cv-actions { position: absolute; left: 0; top: 100%; display: flex; gap: calc(6px * var(--iz)); padding-top: calc(10px * var(--iz)); white-space: nowrap; }
  .cv-actions button { height: calc(28px * var(--iz)); padding: 0 calc(10px * var(--iz)); border: 0; border-radius: calc(8px * var(--iz)); background: rgba(var(--tk-fg, 255,255,255),.08); color: rgba(var(--tk-fg, 255,255,255),.85); font: 500 calc(12px * var(--iz)) system-ui, -apple-system, sans-serif; cursor: pointer; transition: background-color .15s; }
  .cv-actions button:hover { background: rgba(var(--tk-fg, 255,255,255),.14); color: var(--tk-hi, #fff); }
  .cv-actions button.primary { background: var(--tk-hi, #fff); color: var(--tk-lo, #171717); font-weight: 600; }
  .cv-bar { position: absolute; left: 12px; top: 12px; z-index: 3; display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 6px 0 14px; border-radius: 12px; background: rgba(var(--tk-float, 33,33,33), .92); backdrop-filter: blur(8px); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.1), 0 8px 24px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); font: 12.5px system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255),.6); }
  .cv-bar[hidden] { display: none; }
  .cv-bar, .cv-bar * { white-space: nowrap; }
  .cv-bar { max-width: calc(100% - 24px); }
  .cv-bar .cv-hint { display: none; }
  .cv-bar b { color: var(--tk-hi, #fff); font-weight: 600; }
  .cv-bar .cv-count { font-variant-numeric: tabular-nums; }
  .cv-bar button { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .cv-bar button:hover { background: rgba(var(--tk-fg, 255,255,255),.14); }
  .cv-bar .cv-legend { display: inline-flex; align-items: center; gap: 6px; padding: 0 6px 0 8px; color: rgba(var(--tk-fg, 255,255,255),.6); font-size: 12px; }
  .cv-bar .cv-legend i { width: 10px; height: 10px; border-radius: 3px; box-shadow: inset 0 0 0 1.5px rgba(var(--tk-fg, 255,255,255),.45); }
  .cv-bar .cv-legend i.lg-copy { margin-left: 8px; box-shadow: inset 0 0 0 1.5px #4ade80; background: rgba(74,222,128,.16); }
  .cv-bar .cv-legend i.ex { margin-left: 8px; box-shadow: inset 0 0 0 1.5px #a78bfa; background: rgba(167,139,250,.18); }
  .cv-tag { flex: none; padding: 0 calc(6px * var(--iz)); border-radius: calc(4px * var(--iz)); background: #a78bfa; color: #1b1530; font-weight: 600; font-size: calc(11px * var(--iz)); line-height: calc(18px * var(--iz)); align-self: center; }
  /* Under the card, first in its actions row: it never covers the design. */
  .cv-flag { display: inline-flex; align-items: center; height: calc(28px * var(--iz)); padding: 0 calc(10px * var(--iz)); border-radius: calc(8px * var(--iz)); background: rgba(167,139,250,.14); color: var(--tk-cddd6fe, #ddd6fe); font: 600 calc(12px * var(--iz)) system-ui, -apple-system, sans-serif; box-shadow: inset 0 0 0 calc(1px * var(--iz)) rgba(167,139,250,.5); pointer-events: none; }
  .cv-flag.sent { background: var(--tk-tsent, rgba(16,40,26,.9)); color: var(--tk-ca7f3c4, #a7f3c4); box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(110,231,160,.55); }
  .cv-bar .cv-hint { padding: 0 8px 0 4px; color: rgba(var(--tk-fg, 255,255,255),.4); font-size: 12px; }
  .cv-bar button.primary { background: #a78bfa; color: #1b1530; font-weight: 600; }
  .cv-bar button.primary:hover { background: #b9a2fc; }
  .cv-branch path.cv-reach { stroke: rgba(167,139,250,.7); }
  /* The canvas is home: only what works on it shows; screen tools and the panel come back with an open screen. */
  .on-canvas .focus-only, .on-canvas .toolbar .prev, .on-canvas .toolbar .next, .on-canvas .focus-pick, .on-canvas .vs-modes, .on-canvas .guides-toggle, .on-canvas .scheme-seg, .on-canvas .wd-toggle, .on-canvas .phone-toggle, .on-canvas .vs-toggle, .on-canvas .toolbar .sep { display: none !important; }
  .on-canvas #ui-tweaks-root { display: none; }
  .on-canvas .tb-break { display: none; } /* one row is enough */
  .on-canvas .tb-group.tb-end { order: 10; }
  /* Over the project's canvas (Edit on a copy): transparent, so the canvas shows around the screen; Play/Design, Done and the panel. */
  .embed .toolbar .tb-group:not(:has(.vs-modes)), .embed .tb-break, .embed .pages, .embed .minimap, .embed .cv-bar, .embed .dots { display: none !important; }
  .embed { color-scheme: light dark; }
  .embed, .embed body, .embed .studio, .embed .main, .embed .body, .embed .viewport, .embed .toolbar { background: transparent !important; }
  .embed .toolbar { border-bottom-color: transparent !important; box-shadow: none !important; }
  .embed .vs-modes { background: rgba(var(--tk-float, 33,33,33), .95); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.1), 0 8px 24px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); }
  .embed .embed-done { height: 28px; margin-left: 8px; padding: 0 14px; border: 0; border-radius: 8px; background: #4ade80; color: #0b2414; font: 600 12px system-ui, -apple-system, sans-serif; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,calc(.35 * var(--tk-sh, 1))); }
  /* Canvas copies: live, on their own branch. Green: running code, unlike the violet explorations. */
  .cv-copy .cv-tag { background: #4ade80; color: #0b2414; }
  .cv-copy .cv-head .cv-meta { padding: 0 calc(6px * var(--iz)); border-radius: calc(4px * var(--iz)); background: rgba(74,222,128,.14); color: var(--tk-c86efac, #86efac); }
  .cv-copy .cv-body { box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(74,222,128,.55), 0 16px 48px rgba(0,0,0,.45); }
  .cv-copy.live .cv-body { box-shadow: 0 0 0 calc(2px * var(--iz)) #4ade80, 0 16px 48px rgba(0,0,0,.45); }
  .cv-copy.live .cv-body iframe { pointer-events: auto; }
  .cv-copy .cv-flag { background: rgba(74,222,128,.1); color: var(--tk-cbbf7d0, #bbf7d0); box-shadow: inset 0 0 0 calc(1px * var(--iz)) rgba(74,222,128,.4); }
  .cv-copy .cv-flag.busy { background: rgba(167,139,250,.14); color: var(--tk-cddd6fe, #ddd6fe); box-shadow: inset 0 0 0 calc(1px * var(--iz)) rgba(167,139,250,.5); }
  .cv-copy .cv-actions button.primary { background: #4ade80; color: #0b2414; }
  .cv-screen .cv-actions { opacity: 0; transition: opacity .15s; }
  .cv-screen:hover .cv-actions, .cv-screen.selected .cv-actions { opacity: 1; }
  .cv-far .cv-screen.selected .cv-actions { display: flex; }
  /* A page's states under the selected screen (below its actions), at screen size whatever the zoom. */
  .cv-states { position: absolute; z-index: 1001; transform-origin: 0 0; scale: var(--iz); padding: 8px 10px 9px; border-radius: 12px; background: var(--tk-n262626, #262626); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .1), 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); font: 500 11px/1.2 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: rgba(var(--tk-fg, 255,255,255), .7); white-space: nowrap; }
  .cv-states:has(.cs-add.solo) { padding: 4px; }
  .cv-states[hidden], body.cv-dragging .cv-states, body.cv-sizing .cv-states { display: none; }
  .cv-states .cs-title { display: block; margin: 0 0 6px 2px; font-weight: 600; white-space: nowrap; }
  .cv-states .cs-row { display: flex; gap: 8px; align-items: flex-start; }
  .cv-states button { border: 0; padding: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
  .cv-states .cs-thumb { display: flex; flex-direction: column; align-items: center; gap: 5px; width: 64px; }
  .cv-states .cs-pic { position: relative; display: block; width: 56px; height: 64px; overflow: hidden; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255), .08); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .14); transition-property: box-shadow, scale; transition-duration: .12s; }
  .cv-states .cs-pic iframe { position: absolute; left: 0; top: 0; border: 0; transform-origin: 0 0; pointer-events: none; }
  .cv-states .cs-thumb:hover .cs-pic { box-shadow: 0 0 0 1.5px rgba(13,153,255,.6); }
  .cv-states .cs-thumb.on .cs-pic { box-shadow: 0 0 0 2px #0d99ff; }
  .cv-states .cs-thumb:active .cs-pic, .cv-states .cs-add:active { scale: .96; }
  .cv-states .cs-name { max-width: 64px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cv-states .cs-thumb.on .cs-name { color: var(--tk-hi, #fff); font-weight: 600; }
  .cv-states .cs-add { display: grid; place-items: center; width: 40px; height: 64px; border-radius: 8px; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .2); font-size: 18px; font-weight: 400; transition-property: background-color, scale; transition-duration: .12s; }
  .cv-states .cs-add.solo { width: auto; height: 28px; padding: 0 12px; border-radius: 8px; box-shadow: none; font-size: 12px; font-weight: 500; }
  .cv-states .cs-add:hover { background: rgba(13,153,255,.14); color: #0d99ff; }
  .cv-states-tag { margin-right: calc(6px * var(--iz)); padding: 0 calc(5px * var(--iz)); border-radius: calc(4px * var(--iz)); background: rgba(13,153,255,.16); color: #3aa8ff; font-weight: 600; }
  .pages button.pg-screen .pg-states { flex: none; min-width: 16px; padding: 1px 5px; border-radius: 8px; background: rgba(13,153,255,.16); color: #3aa8ff; font-size: 10.5px; font-weight: 600; text-align: center; font-variant-numeric: tabular-nums; }
  .cp-pop .cs-in { width: 100%; box-sizing: border-box; height: 32px; padding: 0 10px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255), .07); color: inherit; font: inherit; outline: none; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .12); }
  .cp-pop .cs-in:focus { box-shadow: inset 0 0 0 1.5px #0d99ff; }
  .cp-pop .cs-sugg { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0 4px; }
  .cp-pop .cs-sugg button { height: 24px; padding: 0 9px; border: 0; border-radius: 12px; background: rgba(var(--tk-fg, 255,255,255), .08); color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
  .cp-pop .cs-sugg button:hover { background: rgba(var(--tk-fg, 255,255,255), .14); }
  .cp-state { display: grid; justify-items: center; gap: calc(10px * var(--iz)); max-width: 80%; text-align: center; }
  .cp-state small { color: rgba(var(--tk-fg, 255,255,255),.4); font-size: calc(11.5px * var(--iz)); text-wrap: pretty; }
  .cp-state button { height: calc(30px * var(--iz)); padding: 0 calc(14px * var(--iz)); border: 0; border-radius: calc(8px * var(--iz)); background: #4ade80; color: #0b2414; font: 600 calc(12.5px * var(--iz)) system-ui, -apple-system, sans-serif; cursor: pointer; }
  .pages button.pg-copy i { flex: none; width: 8px; height: 8px; margin-right: 8px; border-radius: 2px; box-shadow: inset 0 0 0 1.5px #4ade80; background: rgba(74,222,128,.2); }
  .pages button.pg-copy .src { display: inline; margin-left: auto; color: var(--dim); font-family: inherit; font-size: 11px; }
  .cv-layer { user-select: none; -webkit-user-select: none; }
  .cv-copy.editing { z-index: 20; }
  .cv-copy.editing .cv-body { background: var(--bg); }
  /* The frame bar: under the selected (or hovered) frame, its main actions. */
  .cv-copy .cv-actions, .cv-screen .cv-actions { margin-top: calc(10px * var(--iz)); padding: calc(4px * var(--iz)); gap: calc(2px * var(--iz)); border-radius: calc(10px * var(--iz)); background: rgba(var(--tk-float, 30,30,30), .96); box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(var(--tk-fg, 255,255,255),.1), 0 calc(8px * var(--iz)) calc(24px * var(--iz)) rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); opacity: 0; pointer-events: none; transition: opacity .15s; }
  .cv-copy:hover .cv-actions, .cv-copy.selected .cv-actions, .cv-copy.live .cv-actions, .cv-screen:hover .cv-actions, .cv-screen.selected .cv-actions { opacity: 1; pointer-events: auto; }
  .cv-copy .cv-actions button, .cv-screen .cv-actions button { background: transparent; height: calc(28px * var(--iz)); }
  .cv-copy .cv-actions button:hover, .cv-screen .cv-actions button:hover { background: rgba(var(--tk-fg, 255,255,255),.1); }
  .cv-copy .cv-actions button.on { background: #4ade80; color: #0b2414; font-weight: 600; }
  .cv-copy .cv-actions .cv-flag { margin-left: calc(4px * var(--iz)); }
  .cv-copy.editing .cv-body, .cv-copy.editing .cv-actions { visibility: hidden; }
  /* The panel on the canvas's right edge: the selected frame. */
  .cv-side { position: absolute; top: 0; right: 0; bottom: 0; width: 336px; z-index: 4; display: flex; flex-direction: column; background: var(--tk-n212121, #212121); border-left: 1px solid var(--line); font: 12.5px/1.4 system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255),.85); }
  .cv-side[hidden] { display: none; }
  .side-open .minimap { right: 348px; }
  .cv-side .sd-sec { padding: 14px 16px; border-bottom: 1px solid rgba(var(--tk-fg, 255,255,255),.06); }
  .cv-side .sd-grow { flex: 1; min-height: 0; overflow: auto; border-bottom: 0; }
  .cv-side .sd-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .cv-side .cv-tag { font-size: 11px; line-height: 18px; padding: 0 6px; border-radius: 4px; background: #4ade80; color: #0b2414; }
  .cv-side .sd-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; color: var(--tk-hi, #fff); }
  .cv-side .sd-meta { margin-top: 4px; color: rgba(var(--tk-fg, 255,255,255),.45); font-size: 11.5px; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cv-side .sd-modes { display: flex; gap: 6px; margin-top: 12px; }
  .cv-side button { border: 0; font: 500 12px system-ui, -apple-system, sans-serif; cursor: pointer; transition: background-color .15s, color .15s; }
  .cv-side button:active { scale: .96; }
  .cv-side button:disabled { opacity: .4; cursor: default; scale: 1; }
  .cv-side .sd-modes button { flex: 1; height: 30px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); }
  .cv-side .sd-modes button:hover { background: rgba(var(--tk-fg, 255,255,255),.14); }
  .cv-side .sd-modes button.on { background: #4ade80; color: #0b2414; font-weight: 600; }
  .cv-side h5 { margin: 0 0 8px; font: 600 11px system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255),.5); }
  .cv-side .sd-ask { position: relative; }
  .cv-side .sd-ask textarea { display: block; width: 100%; box-sizing: border-box; min-height: 76px; resize: none; padding: 9px 10px 36px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 12.5px/1.45 system-ui, -apple-system, sans-serif; outline: none; }
  .cv-side .sd-ask textarea:focus { box-shadow: inset 0 0 0 1px #4ade80; }
  .cv-side .sd-ask button { position: absolute; right: 6px; bottom: 6px; height: 24px; padding: 0 10px; border-radius: 6px; background: #4ade80; color: #0b2414; font-weight: 600; }
  .cv-side .sd-busy { margin-top: 8px; color: var(--tk-cc4b5fd, #c4b5fd); font-size: 12px; }
  .cv-side .sd-hint { margin-top: 8px; color: rgba(var(--tk-fg, 255,255,255),.4); font-size: 11.5px; text-wrap: pretty; }
  .cv-side .sd-v { display: flex; align-items: flex-start; gap: 10px; padding: 7px 8px; margin: 0 -8px; border-radius: 8px; }
  .cv-side .sd-v:hover { background: rgba(var(--tk-fg, 255,255,255),.04); }
  .cv-side .sd-v i { flex: none; width: 8px; height: 8px; margin-top: 5px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px rgba(var(--tk-fg, 255,255,255),.3); }
  .cv-side .sd-v.now i { background: #4ade80; box-shadow: 0 0 0 3px rgba(74,222,128,.18); }
  .cv-side .sd-v.pending i { background: #a78bfa; box-shadow: 0 0 0 3px rgba(167,139,250,.2); }
  .cv-side .sd-v > div { flex: 1; min-width: 0; }
  .cv-side .sd-v b { display: block; font-weight: 500; color: var(--tk-hi, #fff); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cv-side .sd-v small { color: rgba(var(--tk-fg, 255,255,255),.4); font-size: 11px; font-variant-numeric: tabular-nums; }
  .cv-side .sd-v button { flex: none; height: 24px; padding: 0 9px; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font-size: 11.5px; opacity: 0; }
  .cv-side .sd-v:hover button, .cv-side .sd-v button:focus-visible { opacity: 1; }
  .cv-side .sd-foot { display: flex; align-items: center; gap: 6px; padding: 12px 16px; border-top: 1px solid rgba(var(--tk-fg, 255,255,255),.08); }
  .cv-side .sd-count { flex: 1; color: rgba(var(--tk-fg, 255,255,255),.5); font-variant-numeric: tabular-nums; }
  .cv-side .sd-foot button { height: 30px; padding: 0 12px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); }
  .cv-side .sd-foot button.primary { background: #4ade80; color: #0b2414; font-weight: 600; }
  .cv-side .sd-foot button.danger:hover { background: rgba(248,113,113,.16); color: var(--tk-cfca5a5, #fca5a5); }
  .cv-side .sd-tabs { display: flex; gap: 2px; padding: 8px 10px 0; border-bottom: 1px solid rgba(var(--tk-fg, 255,255,255), .06); }
  .cv-side .sd-tabs button { height: 32px; padding: 0 10px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .5); font-weight: 600; box-shadow: inset 0 -2px 0 transparent; border-radius: 0; }
  .cv-side .sd-tabs button:hover { color: rgba(var(--tk-fg, 255,255,255), .85); }
  .cv-side .sd-tabs button.on { color: var(--tk-hi, #fff); box-shadow: inset 0 -2px 0 var(--tk-hi, #fff); }
  .cv-side .sd-tabs button:active { scale: 1; }
  .cv-side .sd-pane { display: flex; flex-direction: column; flex: 1; min-height: 0; }
  .cv-side .sd-pane[hidden] { display: none; }
  .cv-side .sd-file, .av-files .sd-file { margin: 0 -8px 4px; border-radius: 8px; }
  .cv-side .sd-file-top, .av-files .sd-file-top { display: flex; align-items: baseline; gap: 6px; width: 100%; padding: 7px 8px; border-radius: 8px; background: transparent; color: var(--tk-hi, #fff); text-align: left; }
  .cv-side .sd-file-top:hover, .av-files .sd-file-top:hover { background: rgba(var(--tk-fg, 255,255,255), .05); }
  .cv-side .sd-file-top:active, .av-files .sd-file-top:active { scale: 1; }
  .cv-side .sd-chev, .av-files .sd-chev { display: inline-block; width: 8px; color: rgba(var(--tk-fg, 255,255,255), .4); transition: rotate .15s; }
  .cv-side .sd-file.open .sd-chev, .av-files .sd-file.open .sd-chev { rotate: 90deg; }
  .cv-side .sd-fname, .av-files .sd-fname { font-weight: 600; white-space: nowrap; }
  .cv-side .sd-fdir, .av-files .sd-fdir { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; color: rgba(var(--tk-fg, 255,255,255), .4); font-size: 11px; }
  .cv-side .sd-add, .cv-side .sd-del, .av-files .sd-add, .av-files .sd-del { font: 500 11px var(--mono); font-variant-numeric: tabular-nums; }
  .cv-side .sd-add, .av-files .sd-add { color: var(--tk-c4ade80, #4ade80); }
  .cv-side .sd-del, .av-files .sd-del { color: var(--tk-cfca5a5, #fca5a5); }
  .cv-side .sd-file pre, .av-files .sd-file pre { display: none; margin: 2px 0 8px; padding: 6px 0; overflow: auto; max-height: 420px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255), .04); font: 11px/1.55 var(--mono); color: rgba(var(--tk-fg, 255,255,255), .7); }
  .cv-side .sd-file.open pre, .av-files .sd-file.open pre { display: block; }
  .cv-side .sd-file pre div, .av-files .sd-file pre div { padding: 0 10px; white-space: pre; min-width: max-content; }
  .cv-side .sd-file pre .add, .av-files .sd-file pre .add { background: rgba(74,222,128,.13); color: var(--tk-hi, #fff); }
  .cv-side .sd-file pre .del, .av-files .sd-file pre .del { background: rgba(248,113,113,.13); color: rgba(var(--tk-fg, 255,255,255), .6); text-decoration: line-through; text-decoration-color: rgba(248,113,113,.4); }
  .cv-side .sd-file pre .hunk, .av-files .sd-file pre .hunk { color: rgba(var(--tk-fg, 255,255,255), .35); padding-top: 4px; }
  /* The canvas, Dessn's way: sidebar on the left, the selection's panel on the right, tools at the bottom, no top bar. */
  .on-canvas .toolbar, .on-canvas .cv-bar { display: none !important; }
  .on-canvas .pages:not(.vs-pages) { display: block !important; width: 248px; padding: 0 10px 12px; }
  .studio:not(.on-canvas) .sb-top { display: none; }
  .sb-top { position: sticky; top: 0; z-index: 2; margin: 0 -10px 8px; padding: 10px 10px 8px; background: var(--bar); }
  .sb-head { display: flex; align-items: center; gap: 6px; height: 32px; }
  .sb-head b { flex: 1; min-width: 0; text-align: left; font-size: 13px; font-weight: 600; color: var(--tk-hi, #fff); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sb-exit { width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .6); cursor: pointer; }
  .sb-exit:hover { background: rgba(var(--tk-fg, 255,255,255), .08); color: var(--tk-hi, #fff); }
  .sb-search { display: flex; align-items: center; height: 30px; margin: 6px 0 10px; padding: 0 8px; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255), .06); }
  .sb-search:focus-within { box-shadow: inset 0 0 0 1px #0d99ff; }
  .sb-search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--tk-hi, #fff); font: 500 12.5px system-ui, -apple-system, sans-serif; }
  .sb-search kbd { font: 500 11px system-ui, sans-serif; color: rgba(var(--tk-fg, 255,255,255), .35); }
  .sb-lib h4, .pages .pg-body h4 { margin: 10px 0 4px; padding: 0 6px; font: 600 11px system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255), .45); }
  .sb-lib { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; }
  .sb-lib h4 { grid-column: 1 / -1; margin-top: 0; }
  .sb-lib button, .sb-lib a { height: 28px; padding: 0 6px; border: 0; border-radius: 6px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .75); font: 500 12.5px system-ui, -apple-system, sans-serif; text-align: left; text-decoration: none; display: flex; align-items: center; cursor: pointer; }
  .sb-lib button:hover, .sb-lib a:hover { background: rgba(var(--tk-fg, 255,255,255), .07); color: var(--tk-hi, #fff); }
  .on-canvas .pages .pg-route { background: transparent; }
  .on-canvas .pages .pg-route:hover { background: rgba(var(--tk-fg, 255,255,255), .06); }
  .on-canvas .pages .pg-route.on { background: rgba(13,153,255,.18); }
  .on-canvas .pages .pages-actions { display: none; }
  .cv-side { display: flex; }
  .cv-side .sd-zoom { display: flex; align-items: center; justify-content: flex-end; gap: 2px; height: 44px; padding: 0 10px; border-bottom: 1px solid rgba(var(--tk-fg, 255,255,255), .06); flex: none; }
  .cv-side .sd-zoom button { height: 28px; min-width: 28px; padding: 0 6px; border-radius: 6px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .7); font-variant-numeric: tabular-nums; }
  .cv-side .sd-zoom button:hover { background: rgba(var(--tk-fg, 255,255,255), .08); color: var(--tk-hi, #fff); }
  .cv-side .sd-body { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: auto; }
  .cv-side .sd-colors { display: flex; gap: 6px; }
  .cv-side .sw { position: relative; width: 26px; height: 26px; padding: 0; border-radius: 7px; box-shadow: inset 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .15); cursor: pointer; }
  .cv-side .sw.auto { background: linear-gradient(135deg, #f5f5f5 50%, #1e1e1e 50%); }
  .cv-side .sw.pick { background: conic-gradient(#f87171, #fbbf24, #4ade80, #60a5fa, #c084fc, #f87171); overflow: hidden; }
  .cv-side .sw.pick input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
  .cv-side .sw.on { box-shadow: 0 0 0 2px var(--tk-n212121, #212121), 0 0 0 4px #0d99ff; }
  .cv-side .sd-align { display: grid; grid-template-columns: repeat(8, 1fr); gap: 2px; margin: 0 -4px; }
  .cv-side .sd-align button { height: 30px; display: grid; place-items: center; border-radius: 6px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .75); }
  .cv-side .sd-align button:hover { background: rgba(var(--tk-fg, 255,255,255), .08); color: rgba(var(--tk-fg, 255,255,255), 1); }
  .cv-side .sd-align button:active { scale: .96; }
  .cv-side .sd-align svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linejoin: round; }
  .cv-selbox { position: absolute; z-index: 35; pointer-events: none; box-shadow: 0 0 0 calc(1px * var(--iz)) #0d99ff; }
  .cv-selbox span { position: absolute; left: 50%; top: 100%; transform: translate(-50%, calc(8px * var(--iz))) scale(var(--iz)); transform-origin: 50% 0; padding: 1px 6px; border-radius: 4px; background: #0d99ff; color: #fff; font: 500 11px/16px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .cv-side .sd-list { display: flex; flex-direction: column; margin: 0 -8px; }
  .cv-side .sd-list button { display: flex; justify-content: space-between; height: 30px; padding: 0 8px; border-radius: 6px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .85); text-align: left; }
  .cv-side .sd-list button:hover { background: rgba(var(--tk-fg, 255,255,255), .07); }
  .cv-side .sd-list kbd { all: unset; color: rgba(var(--tk-fg, 255,255,255), .35); font-size: 11.5px; }
  .cv-side .sd-legend { display: flex; flex-direction: column; gap: 6px; color: rgba(var(--tk-fg, 255,255,255), .65); }
  .cv-side .sd-legend i { display: inline-block; width: 10px; height: 10px; margin-right: 8px; border-radius: 3px; vertical-align: -1px; }
  .cv-side .sd-legend .code { box-shadow: inset 0 0 0 2px #4ade80; }
  .cv-side .sd-legend .lg-copy { background: #4ade80; }
  .cv-side .sd-legend .ex { background: #a78bfa; }
  .cv-tools { position: absolute; left: calc((100% - 336px) / 2); bottom: 16px; translate: -50% 0; z-index: 5; display: flex; align-items: center; gap: 2px; padding: 4px; border-radius: 12px; background: var(--tk-n262626, #262626); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .1), 0 8px 24px rgba(0,0,0,calc(.4 * var(--tk-sh, 1))); }
  .cv-tools[hidden], .editing-copy .cv-tools, .full .cv-tools { display: none; }
  .panels-off .cv-tools { left: 50%; }
  /* Where you are, and the way out of the canvas: Canvas, one Screen at full size, or Versions side by side. */
  .cv-views { position: absolute; left: calc((100% - 336px) / 2); top: 12px; translate: -50% 0; z-index: 5; display: flex; gap: 2px; padding: 3px; border-radius: 10px; background: var(--tk-n262626, #262626); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .1), 0 4px 16px rgba(0,0,0,calc(.25 * var(--tk-sh, 1))); font: 500 12.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
  .cv-views[hidden], .editing-copy .cv-views, .full .cv-views { display: none; }
  .panels-off .cv-views { left: 50%; }
  .cv-views button { height: 28px; padding: 0 12px; border: 0; border-radius: 7px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .7); font: inherit; cursor: pointer; transition-property: background-color, color, scale; transition-duration: .12s; }
  .cv-views button:hover { background: rgba(var(--tk-fg, 255,255,255), .08); color: var(--tk-hi, #fff); }
  .cv-views button.on { background: rgba(var(--tk-fg, 255,255,255), .12); color: var(--tk-hi, #fff); }
  .cv-views button:active { scale: .96; }
  .cv-views button:disabled { opacity: .4; cursor: default; }
  .cv-tools button { width: 34px; height: 32px; display: grid; place-items: center; border: 0; border-radius: 8px; background: transparent; color: rgba(var(--tk-fg, 255,255,255), .75); cursor: pointer; transition: background-color .15s, color .15s; }
  .cv-tools button:hover { background: rgba(var(--tk-fg, 255,255,255), .08); color: var(--tk-hi, #fff); }
  .cv-tools button.on { background: #0d99ff; color: #fff; }
  .cv-tools button:active { scale: .96; }
  .cv-tools svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .cv-tools i { width: 1px; height: 18px; margin: 0 4px; background: rgba(var(--tk-fg, 255,255,255), .12); }
  .panels-off .pages:not(.vs-pages), .panels-off .cv-side, .full .pages:not(.vs-pages), .full .cv-side { display: none !important; }
  .on-canvas .minimap { display: none; }
  .pages .sb-head .sb-exit { flex: none; width: 28px; padding: 0; text-align: center; }
  .pages .sb-head b { flex: 1; min-width: 0; }
  /* Frame names read on any canvas colour. */
  .viewport .cv-head .cv-name { color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .8); }
  .viewport .cv-head .cv-size { color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .45); }
  .af-pop { padding: 8px; width: 280px; }
  .af-pop input { width: 100%; box-sizing: border-box; height: 30px; padding: 0 8px; border: 0; border-radius: 6px; outline: 0; background: rgba(var(--tk-fg, 255,255,255), .07); box-shadow: inset 0 0 0 1px #0d99ff; color: var(--tk-hi, #fff); font: 500 12.5px var(--mono); }
  .af-hint { margin: 6px 2px 0; color: rgba(var(--tk-fg, 255,255,255), .4); font-size: 11px; }
  /* On the board: sections (behind the frames), text (above), your arrows. */
  .cv-sections, .cv-texts { position: absolute; left: 0; top: 0; }
  .cv-texts { z-index: 100000; }
  .ins-layer { position: absolute; inset: 0; pointer-events: none; z-index: 25; overflow: hidden; }
  .ins-layer > div { position: absolute; box-sizing: border-box; }
  .av-sheet { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; background: rgba(0,0,0,.45); }
  .av-sheet[hidden] { display: none; }
  .av-card { width: min(1080px, calc(100vw - 64px)); height: min(720px, calc(100vh - 64px)); display: flex; flex-direction: column; border-radius: 14px; background: var(--tk-n1e1e1e, #1e1e1e); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255),.08), 0 24px 64px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); overflow: hidden; }
  .av-top { display: flex; align-items: baseline; gap: 10px; padding: 14px 16px; border-bottom: 1px solid rgba(var(--tk-fg, 255,255,255),.08); }
  .av-top b { font-size: 14px; }
  .av-sub { color: rgba(var(--tk-fg, 255,255,255),.5); font-size: 12px; }
  .av-x { margin-left: auto; width: 28px; height: 28px; border: 0; border-radius: 6px; background: none; color: inherit; font-size: 18px; cursor: pointer; }
  .av-x:hover { background: rgba(var(--tk-fg, 255,255,255),.08); }
  .av-main { flex: 1; min-height: 0; display: grid; grid-template-columns: 280px 1fr; }
  .av-list { overflow-y: auto; padding: 8px; border-right: 1px solid rgba(var(--tk-fg, 255,255,255),.08); display: flex; flex-direction: column; gap: 2px; }
  .av-v { display: flex; gap: 10px; align-items: flex-start; padding: 8px; border: 0; border-radius: 8px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .av-v:hover { background: rgba(var(--tk-fg, 255,255,255),.05); }
  .av-v.on { background: rgba(13,153,255,.16); }
  .av-v i { flex: none; width: 8px; height: 8px; margin-top: 5px; border-radius: 4px; background: rgba(var(--tk-fg, 255,255,255),.3); }
  .av-v.now i { background: #4ade80; }
  .av-v span { display: grid; gap: 2px; min-width: 0; }
  .av-v b { font-weight: 500; font-size: 12px; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .av-v small { color: rgba(var(--tk-fg, 255,255,255),.45); font-size: 11px; }
  .av-detail { overflow-y: auto; padding: 16px; min-width: 0; }
  .av-head { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; margin-bottom: 14px; }
  .av-head b { display: block; font-size: 14px; font-weight: 600; line-height: 1.4; text-wrap: pretty; }
  .av-head small { color: rgba(var(--tk-fg, 255,255,255),.5); font-size: 12px; }
  .av-head button { flex: none; height: 30px; padding: 0 12px; border: 0; border-radius: 7px; background: #0d99ff; color: #fff; font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; }
  .av-head button:disabled { opacity: .5; }
  .sd-allv { float: right; height: 18px; padding: 0 6px; border: 0; border-radius: 4px; background: none; color: rgba(var(--tk-fg, 255,255,255),.55); font: inherit; font-size: 11px; text-transform: none; letter-spacing: 0; cursor: pointer; }
  .sd-allv:hover { background: rgba(var(--tk-fg, 255,255,255),.08); color: rgba(var(--tk-fg, 255,255,255),.9); }
  .pt-box { box-shadow: inset 0 0 0 2px #a78bfa; background: rgba(167,139,250,.08); border-radius: 2px; }
  .pt-hover { box-shadow: inset 0 0 0 1.5px #a78bfa; }
  .pt-num { width: 18px; height: 18px; border-radius: 9px; background: #a78bfa; color: #fff; font: 700 10px/18px system-ui, -apple-system, sans-serif; text-align: center; box-shadow: 0 1px 3px rgba(0,0,0,.4); }
  .viewport[data-tool="point"], .viewport[data-tool="point"] .cv-card { cursor: default; }
  .viewport[data-tool="point"] .cv-actions { display: none !important; }
  .sd-points { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
  .sd-points .sd-hint { margin: 0; }
  .sd-pt { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; height: 22px; padding: 0 2px 0 3px; border-radius: 11px; background: rgba(167,139,250,.16); color: rgba(var(--tk-fg, 255,255,255),.9); font-size: 11px; }
  .sd-pt i { flex: none; width: 16px; height: 16px; border-radius: 8px; background: #a78bfa; color: #fff; font: 700 9px/16px system-ui, sans-serif; font-style: normal; text-align: center; }
  .sd-pt button { flex: none; width: 18px; height: 18px; border: 0; border-radius: 9px; background: none; color: inherit; opacity: .6; cursor: pointer; padding: 0; }
  .sd-pt button:hover { opacity: 1; background: rgba(var(--tk-fg, 255,255,255),.1); }
  .sd-modes button.on { background: rgba(167,139,250,.22); }
  .sd-modes kbd { opacity: .5; font: inherit; font-size: 10px; margin-left: 2px; }
  .ins-hover { box-shadow: inset 0 0 0 1px #0d99ff; }
  .ins-pin { box-shadow: inset 0 0 0 1.5px #0d99ff; }
  .ins-pad { border-style: solid; border-color: rgba(98, 196, 98, .32); }
  .ins-margin { border-style: solid; border-color: rgba(246, 166, 74, .3); }
  .ins-line { background: #f24822; }
  .ins-tag { padding: 1px 5px; border-radius: 3px; background: #0d99ff; color: #fff; font: 600 10px/16px system-ui, -apple-system, sans-serif; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .ins-tag.dist { background: #f24822; }
  .viewport[data-tool="inspect"], .viewport[data-tool="inspect"] .cv-card { cursor: crosshair; }
  .viewport[data-tool="inspect"] .cv-actions { display: none !important; }
  .viewport.ins-nope { cursor: not-allowed; }
  .ins-rows { display: grid; gap: 2px; }
  .ins-row { display: flex; justify-content: space-between; gap: 12px; height: 24px; padding: 0 6px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; font-size: 12px; cursor: copy; text-align: left; }
  .ins-row span { color: rgba(var(--tk-fg, 255,255,255),.5); flex: none; }
  .ins-row b { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .ins-row:hover { background: rgba(var(--tk-fg, 255,255,255),.06); }
  .ins-css { margin: 0; padding: 8px; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.05); font: 11px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-all; user-select: text; }
  .ins-copy { float: right; height: 20px; padding: 0 8px; border: 0; border-radius: 5px; background: rgba(var(--tk-fg, 255,255,255),.08); color: inherit; font: inherit; font-size: 11px; cursor: pointer; text-transform: none; letter-spacing: 0; }
  body:has(.studio.on-canvas) .note { bottom: 72px; left: calc((100% - 336px) / 2 + 124px); z-index: 30; }
  .cv-card.locked .cv-name::before { content: "🔒 "; font-size: .85em; opacity: .7; }
  .cv-card.locked .cv-head { cursor: default; }
  .ask-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .ask-chips button { height: 22px; padding: 0 8px; border: 0; border-radius: 11px; background: rgba(var(--tk-fg, 255,255,255),.06); color: rgba(var(--tk-fg, 255,255,255),.7); font: inherit; font-size: 11px; cursor: pointer; }
  .ask-chips button:hover { background: rgba(var(--tk-fg, 255,255,255),.12); color: rgba(var(--tk-fg, 255,255,255),.95); }
  .cv-sec { position: absolute; --sec: rgba(var(--dot, var(--tk-fg, 255,255,255)), .05); background: var(--sec); border-radius: calc(12px * var(--iz)); box-shadow: inset 0 0 0 calc(1px * var(--iz)) rgba(var(--dot, var(--tk-fg, 255,255,255)), .1); }
  .cv-sec.selected { box-shadow: inset 0 0 0 calc(2px * var(--iz)) #0d99ff; }
  .cv-sec-name { position: absolute; left: 0; bottom: 100%; margin-bottom: calc(6px * var(--iz)); padding: calc(2px * var(--iz)) calc(8px * var(--iz)); border-radius: calc(6px * var(--iz)); background: rgba(var(--dot, var(--tk-fg, 255,255,255)), .1); color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .85); font: 600 calc(12px * var(--iz))/1.5 system-ui, -apple-system, sans-serif; white-space: nowrap; cursor: default; outline: none; }
  .cv-sec.selected .cv-sec-name { background: #0d99ff; color: #fff; }
  .cv-sec-size { position: absolute; right: 0; bottom: 0; width: calc(16px * var(--iz)); height: calc(16px * var(--iz)); cursor: nwse-resize; }
  .cv-sec.selected .cv-sec-size { background: linear-gradient(135deg, transparent 50%, #0d99ff 50%); border-bottom-right-radius: calc(12px * var(--iz)); }
  .cv-text { position: absolute; min-width: 40px; color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .9); font: 600 32px/1.2 system-ui, -apple-system, sans-serif; white-space: pre; cursor: default; outline: none; padding: 2px 4px; border-radius: 4px; }
  .cv-text.selected { box-shadow: 0 0 0 calc(1.5px * var(--iz)) #0d99ff; }
  .cv-text[contenteditable="plaintext-only"], .cv-sec-name[contenteditable="plaintext-only"] { cursor: text; user-select: text; -webkit-user-select: text; }
  .cv-img { position: absolute; border-radius: calc(4px * var(--iz)); }
  .cv-img img { display: block; width: 100%; height: 100%; object-fit: cover; border-radius: inherit; outline: 1px solid rgba(var(--dot, var(--tk-fg, 255,255,255)), .1); outline-offset: -1px; pointer-events: none; }
  .cv-img.selected { box-shadow: 0 0 0 calc(2px * var(--iz)) #0d99ff; }
  .cv-img.selected .cv-sec-size { background: linear-gradient(135deg, transparent 50%, #0d99ff 50%); }
  .cv-img .cv-sec-size { cursor: nwse-resize; }
  .sd-frame select { width: 100%; height: 28px; margin-bottom: 8px; border-radius: 6px; border: 0; padding: 0 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: inherit; font: inherit; font-size: 12px; }
  .sd-cmp { width: 100%; margin-top: 8px; height: 28px; border: 0; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.06); color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
  .sd-cmp:hover { background: rgba(var(--tk-fg, 255,255,255),.1); }
  .sd-xy { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .sd-xy label { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border-radius: 6px; background: rgba(var(--tk-fg, 255,255,255),.06); color: rgba(var(--tk-fg, 255,255,255),.5); font-size: 11px; }
  .sd-xy input { flex: 1; min-width: 0; border: 0; background: none; color: rgba(var(--tk-fg, 255,255,255),.9); font: inherit; font-size: 12px; font-variant-numeric: tabular-nums; outline: none; }
  .sd-xy label:focus-within { box-shadow: inset 0 0 0 1px #0d99ff; }
  .viewport.multi .cv-actions { display: none !important; }
  .cv-marquee { position: absolute; z-index: 20; border: 1px solid #0d99ff; background: rgba(13,153,255,.08); pointer-events: none; }
  .cv-user .hit { stroke: transparent; pointer-events: stroke; cursor: pointer; }
  .cv-user .ua { stroke: rgba(var(--dot, var(--tk-fg, 255,255,255)), .7); pointer-events: none; }
  .cv-user .ua.on { stroke: #0d99ff; }
  #cv-head-u path { fill: rgba(var(--dot, var(--tk-fg, 255,255,255)), .7); }
  .viewport[data-tool="text"] { cursor: text; }
  .viewport[data-tool="section"], .viewport[data-tool="arrow"] { cursor: crosshair; }
  .viewport[data-tool="text"] .cv-card, .viewport[data-tool="section"] .cv-card, .viewport[data-tool="arrow"] .cv-card { cursor: inherit; }
  /* Right-click menu and the shortcuts sheet. */
  .ctx-menu { position: fixed; z-index: 50; min-width: 220px; padding: 5px; border-radius: 10px; background: var(--tk-n262626, #262626); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .1), 0 12px 32px rgba(0,0,0,calc(.45 * var(--tk-sh, 1))); font: 500 12.5px system-ui, -apple-system, sans-serif; }
  .ctx-menu[hidden] { display: none; }
  .ctx-menu button { display: flex; align-items: center; gap: 16px; width: 100%; height: 28px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--tk-hi, #fff); text-align: left; cursor: pointer; }
  .ctx-menu button span { flex: 1; }
  .ctx-menu button:hover:not(:disabled) { background: #0d99ff; color: #fff; }
  .ctx-menu button:hover:not(:disabled) kbd { color: rgba(255,255,255,.8); }
  .ctx-menu button.danger:hover:not(:disabled) { background: #e5484d; }
  .ctx-menu button:disabled { opacity: .4; cursor: default; }
  .ctx-menu kbd, .kb-sheet kbd { all: unset; font: 500 11.5px system-ui, -apple-system, sans-serif; color: rgba(var(--tk-fg, 255,255,255), .45); }
  .ctx-menu hr { margin: 4px 6px; border: 0; border-top: 1px solid rgba(var(--tk-fg, 255,255,255), .08); }
  .kb-sheet { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; background: rgba(0,0,0,.25); }
  .kb-sheet[hidden] { display: none; }
  .kb-card { width: 360px; padding: 16px 18px 12px; border-radius: 14px; background: var(--tk-n212121, #212121); box-shadow: 0 0 0 1px rgba(var(--tk-fg, 255,255,255), .1), 0 24px 64px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); color: var(--tk-hi, #fff); font: 500 12.5px system-ui, -apple-system, sans-serif; }
  .kb-card h4 { margin: 0 0 6px; font-size: 14px; }
  .kb-card h5 { margin: 12px 0 4px; font-size: 11px; color: rgba(var(--tk-fg, 255,255,255), .45); }
  .kb-row { display: flex; justify-content: space-between; padding: 4px 0; color: rgba(var(--tk-fg, 255,255,255), .8); }
  /* Editing a copy: its studio over the canvas, transparent. */
  .cp-editor { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; z-index: 6; background: transparent; color-scheme: light dark; }
  .editing-copy .cv-bar, .editing-copy .cv-side, .editing-copy .minimap { display: none !important; }
  /* Swipe: before and after in one frame. */
  .cp-swipe { position: relative; overflow: hidden; cursor: ew-resize; touch-action: none; }
  .cp-swipe iframe { position: absolute; left: 0; top: 0; border: 0; pointer-events: none; }
  .cp-after { position: absolute; inset: 0; clip-path: inset(0 0 0 var(--pos)); }
  .cp-handle { position: absolute; top: 0; bottom: 0; left: var(--pos); width: calc(2px * var(--iz)); margin-left: calc(-1px * var(--iz)); background: #fff; box-shadow: 0 0 calc(12px * var(--iz)) rgba(0,0,0,.5); pointer-events: none; }
  .cp-handle::after { content: "⇆"; position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: calc(30px * var(--iz)); height: calc(30px * var(--iz)); display: grid; place-items: center; border-radius: 50%; background: #fff; color: #171717; font: 600 calc(14px * var(--iz)) system-ui, sans-serif; box-shadow: 0 calc(4px * var(--iz)) calc(12px * var(--iz)) rgba(0,0,0,.4); }
  .cp-lbl { position: absolute; top: calc(10px * var(--iz)); padding: 0 calc(8px * var(--iz)); border-radius: calc(6px * var(--iz)); background: rgba(0,0,0,.65); color: #fff; font: 600 calc(11px * var(--iz))/calc(22px * var(--iz)) system-ui, sans-serif; pointer-events: none; }
  .cp-lbl.l { left: calc(10px * var(--iz)); }
  .cp-lbl.r { right: calc(10px * var(--iz)); background: #4ade80; color: #0b2414; }
  .cv-ghost { position: absolute; display: none; pointer-events: none; border-radius: calc(6px * var(--iz)); box-shadow: inset 0 0 0 calc(2px * var(--iz)) #4ade80; background: rgba(74,222,128,.08); z-index: 5; }
  .cv-ghost.on { display: block; }
  .cv-ghost span { position: absolute; left: 0; top: calc(-22px * var(--iz)); font-size: calc(12px * var(--iz)); font-weight: 600; color: var(--tk-c4ade80, #4ade80); white-space: nowrap; }
  .dup-mode .cv-screen, .dup-mode .cv-screen * { cursor: copy !important; }
  .cv-screen.is-live .cv-body { box-shadow: 0 0 0 calc(2px * var(--iz)) rgba(74,222,128,.55); }
  .cv-live-tag { display: inline-flex; align-items: center; gap: calc(5px * var(--iz)); margin-right: calc(6px * var(--iz)); color: var(--tk-c4ade80, #4ade80); font-weight: 600; }
  .cv-live-tag::before { content: ""; width: calc(6px * var(--iz)); height: calc(6px * var(--iz)); border-radius: 50%; background: #4ade80; box-shadow: 0 0 0 calc(3px * var(--iz)) rgba(74,222,128,.2); }
  .cv-rename { width: calc(180px * var(--iz)); height: calc(20px * var(--iz)); padding: 0 calc(6px * var(--iz)); border: 0; border-radius: calc(4px * var(--iz)); background: rgba(var(--tk-fg, 255,255,255),.1); color: var(--tk-hi, #fff); font: inherit; outline: none; box-shadow: inset 0 0 0 calc(1px * var(--iz)) #4ade80; }
  .cn-actions button.danger { background: #f87171; color: #2a0b0b; font-weight: 600; }
  .cn-actions button:disabled { opacity: .5; cursor: default; }
  .cp-pop p b { color: var(--tk-hi, #fff); font-weight: 600; }
  .cp-pop .cn-actions button.primary { background: #4ade80; color: #0b2414; }
  .copy-label { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 8px; margin-left: 4px; border-radius: 6px; background: rgba(74,222,128,.12); color: var(--tk-c86efac, #86efac); font-weight: 600; white-space: nowrap; }
  .copy-label[hidden] { display: none; }
  .copy-label b { color: var(--tk-hi, #fff); font-weight: 600; }
  .copy-label span { color: rgba(134,239,172,.75); font-weight: 500; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .toolbar .dup { margin-left: 4px; }
  .toolbar .dup[hidden], .toolbar .canvas-toggle[hidden] { display: none; }
  .cv-new { width: 320px; display: grid; gap: 10px; }
  .cv-new h4 { margin: 0; font: 600 13px system-ui, -apple-system, sans-serif; color: var(--tk-hi, #fff); }
  .cv-new p { margin: -4px 0 0; color: rgba(var(--tk-fg, 255,255,255),.55); font: 12px/1.45 system-ui, -apple-system, sans-serif; text-wrap: pretty; }
  .cv-new textarea { width: 100%; min-height: 84px; padding: 9px 11px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--tk-hi, #fff); font: 13px/1.45 system-ui, -apple-system, sans-serif; resize: vertical; outline: none; box-sizing: border-box; }
  .cv-new textarea:focus { box-shadow: inset 0 0 0 1px rgba(167,139,250,.7); }
  .cv-new label { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: 8px; color: rgba(var(--tk-fg, 255,255,255),.6); font: 12px system-ui, -apple-system, sans-serif; }
  .cv-new select { height: 30px; min-width: 0; padding: 0 8px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.06); color: var(--tk-hi, #fff); font: 12.5px system-ui, -apple-system, sans-serif; }
  .cn-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 2px; }
  .cn-actions button { height: 30px; padding: 0 12px; border: 0; border-radius: 8px; background: rgba(var(--tk-fg, 255,255,255),.08); color: var(--tk-hi, #fff); font: 500 12.5px system-ui, -apple-system, sans-serif; cursor: pointer; }
  .cn-actions button.primary { background: #a78bfa; color: #1b1530; font-weight: 600; }
  .canvas-toggle.on { background: rgba(var(--tk-fg, 255,255,255),.11); color: var(--tk-hi, #fff); }
  /* The way back to the canvas: first in the toolbar, tinted so it reads as the place you came from. */
  .toolbar button.canvas-toggle { height: 30px; margin-right: 6px; padding: 0 10px 0 6px; border-radius: 8px; background: rgba(13,153,255,.16); box-shadow: inset 0 0 0 1px rgba(13,153,255,.35); color: light-dark(#0a6fc2, #4db2ff); font-weight: 600; transition-property: background-color, scale; transition-duration: .12s; }
  .toolbar button.canvas-toggle:hover { background: rgba(13,153,255,.26); color: light-dark(#075a9e, #7cc6ff); }
  .toolbar button.canvas-toggle .lbl, .toolbar button.canvas-toggle svg { color: inherit; opacity: 1; }
  .toolbar button.canvas-toggle:active { scale: .96; }
  .toolbar button.canvas-toggle kbd { all: unset; margin-left: 2px; padding: 1px 5px; border-radius: 4px; background: rgba(13,153,255,.18); font: 500 10.5px/14px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: inherit; opacity: .8; }

  /* ---------- pop-ups ----------
     One surface: #212121, a 1px hairline, 14px corners, one shadow. List menus have 6px padding (rows inside
     at 8px corners, concentric); content pop-ups 12px. Panels open 8px under the top bar and stop 12px
     short of the docked panel; menus open 6px under their button. */
  .overview-pop, .vs-pop, .ex-pop, .rv-pop, .guides-pop, .phone-pop, .ck-all, .gallery { border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 16px 40px rgba(0,0,0,calc(.5 * var(--tk-sh, 1))); }
  .ex-pop, .vs-pop { padding: 6px; }
  .rv-pop, .guides-pop, .phone-pop { padding: 12px; }
  .phone-pop { width: 252px; }
  .overview-pop { top: calc(var(--tb-bottom, 90px) + 8px); left: 12px; right: calc(var(--panel-w, 336px) + 12px); max-height: calc(100vh - var(--tb-bottom, 90px) - 24px); padding: 12px; }
  .ck-all { top: calc(var(--tb-bottom, 90px) + 8px); right: calc(var(--panel-w, 336px) + 12px); max-height: calc(100vh - var(--tb-bottom, 90px) - 24px); }
  .gallery { top: calc(var(--tb-bottom, 90px) + 8px); right: calc(var(--panel-w, 336px) + 12px); bottom: 12px; }
  .vs-pop { top: calc(var(--tb-bottom, 90px) + 6px); right: auto; }
  /* Inside them: header actions 28px / 8px corners like the top bar, and the overview's header stays put. */
  .ov-head { position: sticky; top: -12px; z-index: 2; margin: -12px -12px 0; padding: 12px; background: var(--tk-n212121, #212121); }
  .overview-pop.flow .ov-head { margin-bottom: 10px; }
  .ov-head button { height: 28px; border-radius: 8px; padding: 0 12px; }
  .ov-seg { padding: 2px; border-radius: 8px; }
  .ov-seg button { height: 24px !important; border-radius: 6px; padding: 0 10px; }
  .ov-card .ov-shot { font-size: 12px; color: rgba(var(--tk-fg, 255,255,255),.3); }
  .ex-pop .ex-forget { font-size: 12px; }
  .vs-pop .vs-close { width: 100%; }
  .cd-foot button { height: 32px; padding: 0 14px; }
  .ck-all-head { min-height: 52px; padding: 10px 12px 10px 16px; }

  /* ---------- layout audit ----------
     Two deliberate rows. Row 1 is 46px to its hairline, the same as the panel header, so one rule runs
     across the window; row 2 sits 6px under it. Controls are 30px, 8px corners, 2px apart in a group and
     12px between groups (6px each side of a hairline divider). */
  .toolbar { row-gap: 6px; padding: 8px 10px 6px; }
  .tb-break { flex-basis: 100%; height: 1px; margin: 2px -10px 0; background: rgba(var(--tk-fg, 255,255,255),.1); }
  .tb-break + .tb-group { margin-left: 0; padding-left: 0; box-shadow: none; }
  .toolbar .focus-pick { width: 140px; }
  .toolbar .focus-device { width: 132px; }
  .toolbar .width-slider { width: 112px; }
  .toolbar .focus-zoom { min-width: 40px; padding: 0 2px; text-align: center; color: rgba(var(--tk-fg, 255,255,255),.7); font-size: 12px; }
  /* Sidebar: the screen's name gets the row; its URL is in the tooltip. */
  .pages button.pg-screen .src { display: none; }
  .pages button.pg-screen .name { flex: 1; }
  .pages .pg-all:disabled { background: transparent; box-shadow: none; color: var(--dim); justify-content: flex-start; padding-left: 2px; cursor: default; }
  .pages .pg-all:disabled::before { content: "✓"; margin-right: 6px; color: var(--tk-c8ee6a8, #8ee6a8); }

  @media (prefers-color-scheme: light) { :root { --tk-fg: 0,0,0; --tk-sh: .35; --tk-float: 255,255,255; --tk-tsent: #dcfce7; --tk-c4ade80: #1b9346; --tk-c6cb8ff: #005aad; --tk-c86efac: #149944; --tk-c8ee6a8: #1f8e40; --tk-c93c5fd: #0352aa; --tk-ca3e635: #679a13; --tk-ca7f3c4: #159947; --tk-cbbf7d0: #129b42; --tk-cc4b5fd: #2705a9; --tk-cddd6fe: #2104a9; --tk-cef9a9a: #961818; --tk-cfbbf24: #aa7c03; --tk-cfca5a5: #a80606; --tk-cff8a80: #ad0e00; --tk-cffcf70: #ad7300; --tk-hi: #171717; --tk-lo: #ffffff; --tk-n111111: #f2f2f2; --tk-n141414: #f2f2f2; --tk-n171717: #f2f2f2; --tk-n191919: #f2f2f2; --tk-n1a1a1a: #f2f2f2; --tk-n1b1b1b: #ffffff; --tk-n1c1c1c: #ffffff; --tk-n1e1e1e: #ffffff; --tk-n212121: #ffffff; --tk-n262626: #f0f0f0; --tk-n2a2a2a: #f0f0f0; --tk-n2c2c2c: #f0f0f0; --tk-n3a3a3a: #e6e6e6; } }

  /* ---------- Premium pass: one set of surfaces, type and controls for the canvas ---------- */
  :root { --pm-canvas: #161616; --pm-panel: #1c1c1c; --pm-raise: #242424; --pm-line: rgba(255,255,255,.07); --pm-hover: rgba(255,255,255,.055); --pm-active: rgba(255,255,255,.09); --pm-text: rgba(255,255,255,.92); --pm-muted: rgba(255,255,255,.52); --pm-faint: rgba(255,255,255,.32); --pm-accent: #0d99ff; --pm-shadow: 0 1px 2px rgba(0,0,0,.3), 0 8px 24px rgba(0,0,0,.35), 0 24px 64px rgba(0,0,0,.3); }
  @media (prefers-color-scheme: light) { :root { --pm-canvas: #f1f1ef; --pm-panel: #ffffff; --pm-raise: #ffffff; --pm-line: rgba(0,0,0,.08); --pm-hover: rgba(0,0,0,.04); --pm-active: rgba(0,0,0,.07); --pm-text: #161616; --pm-muted: rgba(0,0,0,.55); --pm-faint: rgba(0,0,0,.36); --pm-shadow: 0 1px 2px rgba(0,0,0,.06), 0 8px 24px rgba(0,0,0,.08), 0 24px 64px rgba(0,0,0,.08); } }
  .studio.on-canvas, .ctx-menu, .kb-sheet, .av-sheet, .note { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; }
  .studio.on-canvas .viewport { background: var(--pm-canvas); }
  .studio.on-canvas button { transition-property: background-color, color, box-shadow, scale; transition-duration: .12s; }
  .studio.on-canvas button:active:not(:disabled) { scale: .96; }

  /* Sidebar */
  .studio.on-canvas .pages { width: 248px; padding: 0; background: var(--pm-panel); border-right: 1px solid var(--pm-line); }
  .studio.on-canvas .pages .sb-top { padding: 10px 10px 4px; }
  .studio.on-canvas .pages .sb-head { height: 32px; gap: 6px; margin-bottom: 8px; }
  .studio.on-canvas .pages .sb-head b { font-size: 13px; font-weight: 600; letter-spacing: -.01em; color: var(--pm-text); }
  .studio.on-canvas .pages .sb-head .sb-exit { width: 28px; height: 28px; border-radius: 7px; color: var(--pm-muted); background: transparent; }
  .studio.on-canvas .pages .sb-head .sb-exit:hover { background: var(--pm-hover); color: var(--pm-text); }
  .studio.on-canvas .sb-search { position: relative; height: 32px; padding: 0 8px 0 30px; border-radius: 8px; background: var(--pm-hover); box-shadow: inset 0 0 0 1px var(--pm-line); }
  .studio.on-canvas .sb-search::before { content: ""; position: absolute; left: 9px; top: 50%; width: 14px; height: 14px; translate: 0 -50%; background: var(--pm-faint); -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='6.5'/%3E%3Cpath d='M20 20l-4-4'/%3E%3C/svg%3E") center / contain no-repeat; mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='6.5'/%3E%3Cpath d='M20 20l-4-4'/%3E%3C/svg%3E") center / contain no-repeat; }
  .studio.on-canvas .sb-search:focus-within { box-shadow: inset 0 0 0 1px var(--pm-accent), 0 0 0 3px rgba(13,153,255,.18); }
  .studio.on-canvas .sb-search input { font-size: 12.5px; color: var(--pm-text); }
  .studio.on-canvas .sb-search input::placeholder { color: var(--pm-faint); }
  .studio.on-canvas .sb-search kbd { padding: 1px 5px; border-radius: 4px; background: var(--pm-hover); color: var(--pm-faint); font: 500 10.5px -apple-system, system-ui, sans-serif; }
  .studio.on-canvas .sb-lib { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; margin-top: 12px; }
  .studio.on-canvas .sb-lib h4 { grid-column: 1 / -1; }
  .studio.on-canvas .sb-lib button, .studio.on-canvas .sb-lib a { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 8px; border-radius: 7px; color: var(--pm-text); font-size: 12.5px; font-weight: 450; opacity: .85; }
  .studio.on-canvas .sb-lib button:hover, .studio.on-canvas .sb-lib a:hover { background: var(--pm-hover); opacity: 1; }
  .studio.on-canvas .sb-lib [data-p]::before, .studio.on-canvas .sb-lib a::before { content: ""; flex: none; width: 14px; height: 14px; background: var(--pm-muted); -webkit-mask: var(--ic) center / contain no-repeat; mask: var(--ic) center / contain no-repeat; }
  .studio.on-canvas .sb-lib [data-p="gal-toggle"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 3l4 4-4 4-4-4zM12 13l4 4-4 4-4-4zM7 8l4 4-4 4-4-4zM17 8l4 4-4 4-4-4z'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sb-lib a { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='4'/%3E%3Ccircle cx='16' cy='16' r='4'/%3E%3Cpath d='M16 4h4v4h-4zM4 16h4v4H4z'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sb-lib [data-p*="text"], .studio.on-canvas .sb-lib [data-p*="copy"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 7V5h14v2M12 5v14M9 19h6'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sb-lib [data-p="ck-all-toggle"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 12.5l5 5L20 6.5'/%3E%3C/svg%3E"); }
  .studio.on-canvas .pages h4 { display: flex; justify-content: space-between; align-items: center; margin: 14px 0 4px; padding: 0 8px; font-size: 11px; font-weight: 500; letter-spacing: 0; text-transform: none; color: var(--pm-muted); }
  .studio.on-canvas .pages h4 span { color: var(--pm-faint); font-variant-numeric: tabular-nums; }
  .studio.on-canvas .pages .pg-body { padding: 0 10px 12px; }
  .studio.on-canvas .pages .pg-route { position: relative; height: 28px; padding: 0 8px 0 28px; border-radius: 7px; font-size: 12.5px; font-weight: 400; color: var(--pm-text); opacity: .82; }
  .studio.on-canvas .pages .pg-route::before { content: ""; position: absolute; left: 9px; top: 50%; width: 12px; height: 12px; translate: 0 -50%; background: var(--pm-faint); -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='6' y='2.5' width='12' height='19' rx='2.5'/%3E%3Cpath d='M10.5 18.5h3'/%3E%3C/svg%3E") center / contain no-repeat; mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='6' y='2.5' width='12' height='19' rx='2.5'/%3E%3Cpath d='M10.5 18.5h3'/%3E%3C/svg%3E") center / contain no-repeat; }
  .studio.on-canvas .pages .pg-route.pg-copy::before { display: none; }
  .studio.on-canvas .pages .pg-route.pg-copy { padding-left: 8px; }
  .studio.on-canvas .pages .pg-route:hover { background: var(--pm-hover); opacity: 1; }
  .studio.on-canvas .pages .pg-route.on { background: rgba(13,153,255,.14); color: var(--pm-text); opacity: 1; }
  .studio.on-canvas .pages .pg-route.on::before { background: var(--pm-accent); }

  /* Right panel */
  .studio.on-canvas .cv-side { background: var(--pm-panel); border-left: 1px solid var(--pm-line); color: var(--pm-text); font-size: 12.5px; }
  .studio.on-canvas .sd-zoom { height: 44px; padding: 0 10px; border-bottom: 1px solid var(--pm-line); }
  .studio.on-canvas .sd-zoom button { height: 26px; min-width: 26px; border-radius: 6px; color: var(--pm-muted); font-variant-numeric: tabular-nums; }
  .studio.on-canvas .sd-zoom button:hover { background: var(--pm-hover); color: var(--pm-text); }
  .studio.on-canvas .sd-sec { padding: 14px 16px; border-bottom: 1px solid var(--pm-line); }
  .studio.on-canvas .sd-sec.sd-grow { border-bottom: 0; }
  .studio.on-canvas .sd-sec h5 { margin: 0 0 8px; font-size: 11px; font-weight: 500; letter-spacing: 0; text-transform: none; color: var(--pm-muted); }
  .studio.on-canvas .sd-name { font-size: 13px; font-weight: 600; letter-spacing: -.01em; color: var(--pm-text); }
  .studio.on-canvas .sd-meta { margin-top: 3px; font-size: 11.5px; color: var(--pm-muted); font-variant-numeric: tabular-nums; }
  .studio.on-canvas .sd-hint { font-size: 11.5px; line-height: 1.5; color: var(--pm-faint); text-wrap: pretty; }
  .studio.on-canvas .sd-list { display: grid; gap: 1px; margin: 0 -8px; }
  .studio.on-canvas .sd-list button { position: relative; display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 8px 0 30px; border-radius: 7px; background: transparent; color: var(--pm-text); font-size: 12.5px; font-weight: 450; }
  .studio.on-canvas .sd-list button:hover { background: var(--pm-hover); }
  .studio.on-canvas .sd-list button::before { content: ""; position: absolute; left: 9px; top: 50%; width: 14px; height: 14px; translate: 0 -50%; background: var(--pm-muted); -webkit-mask: var(--ic, url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 5v14M5 12h14'/%3E%3C/svg%3E")) center / contain no-repeat; mask: var(--ic, url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 5v14M5 12h14'/%3E%3C/svg%3E")) center / contain no-repeat; }
  .studio.on-canvas .sd-list kbd { margin-left: auto; color: var(--pm-faint); font: 500 11px -apple-system, system-ui, sans-serif; }
  .studio.on-canvas .sd-list [data-c="frame"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 3v18M17 3v18M3 7h18M3 17h18'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-c="routes"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6h16M4 12h16M4 18h10'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-c="find"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-c="concept"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3' y='3' width='18' height='18' rx='3'/%3E%3Cpath d='M12 8v8M8 12h8'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-c="refresh"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-m="row"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6h16M4 12h16M4 18h10'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-m="col"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6h16M4 12h16M4 18h10'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-m="col"]::before { rotate: 90deg; }
  .studio.on-canvas .sd-list [data-m="section"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3' y='3' width='18' height='18' rx='3'/%3E%3Cpath d='M12 8v8M8 12h8'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-list [data-a="png-copy"], .studio.on-canvas .sd-list [data-a="png-save"] { --ic: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 3v18M17 3v18M3 7h18M3 17h18'/%3E%3C/svg%3E"); }
  .studio.on-canvas .sd-modes { gap: 6px; }
  .studio.on-canvas .sd-modes button, .studio.on-canvas .sd-cmp, .studio.on-canvas .sd-foot button { height: 30px; border-radius: 8px; background: var(--pm-hover); box-shadow: inset 0 0 0 1px var(--pm-line); color: var(--pm-text); font-size: 12px; font-weight: 500; }
  .studio.on-canvas .sd-modes button:hover, .studio.on-canvas .sd-cmp:hover, .studio.on-canvas .sd-foot button:hover { background: var(--pm-active); }
  .studio.on-canvas .sd-modes button.on { background: rgba(13,153,255,.16); box-shadow: inset 0 0 0 1px rgba(13,153,255,.45); color: var(--pm-text); }
  .studio.on-canvas .sd-foot { padding: 12px 16px; border-top: 1px solid var(--pm-line); gap: 8px; }
  .studio.on-canvas .sd-foot button.primary { background: var(--pm-accent); box-shadow: none; color: #fff; }
  .studio.on-canvas .sd-foot button.primary:hover { background: #2aa5ff; }
  .studio.on-canvas .sd-foot button.primary:disabled { opacity: .45; }
  .studio.on-canvas .sd-foot button.danger { background: transparent; box-shadow: none; color: var(--pm-muted); }
  .studio.on-canvas .sd-foot button.danger:hover { background: rgba(229,72,77,.12); color: #e5484d; }
  .studio.on-canvas .sd-ask { border-radius: 10px; background: var(--pm-hover); box-shadow: inset 0 0 0 1px var(--pm-line); }
  .studio.on-canvas .sd-ask:focus-within { box-shadow: inset 0 0 0 1px var(--pm-accent), 0 0 0 3px rgba(13,153,255,.16); }
  .studio.on-canvas .sd-ask textarea { background: transparent; color: var(--pm-text); font-size: 12.5px; line-height: 1.5; }
  .studio.on-canvas .sd-ask textarea::placeholder { color: var(--pm-faint); }
  .studio.on-canvas .sd-ask button { border-radius: 7px; background: var(--pm-accent); color: #fff; font-weight: 500; }
  .studio.on-canvas .sd-colors { gap: 6px; }
  .studio.on-canvas .sd-colors .sw { width: 26px; height: 26px; border-radius: 8px; box-shadow: inset 0 0 0 1px var(--pm-line); }
  .studio.on-canvas .sd-colors .sw.on { box-shadow: inset 0 0 0 1px var(--pm-line), 0 0 0 2px var(--pm-panel), 0 0 0 3.5px var(--pm-accent); }
  .studio.on-canvas .sd-tabs { gap: 2px; padding: 2px; border-radius: 8px; background: var(--pm-hover); }
  .studio.on-canvas .sd-tabs button { height: 26px; border-radius: 6px; color: var(--pm-muted); font-weight: 500; }
  .studio.on-canvas .sd-tabs button.on { background: var(--pm-raise); color: var(--pm-text); box-shadow: 0 1px 2px rgba(0,0,0,.2), inset 0 0 0 1px var(--pm-line); }
  .studio.on-canvas .ask-chips button { background: transparent; box-shadow: inset 0 0 0 1px var(--pm-line); color: var(--pm-muted); }
  .studio.on-canvas .ask-chips button:hover { background: var(--pm-hover); color: var(--pm-text); }

  /* Frames on the canvas */
  .studio.on-canvas .cv-body { border-radius: calc(6px * var(--iz)); box-shadow: 0 0 0 calc(1px * var(--iz)) var(--pm-line), 0 calc(1px * var(--iz)) calc(3px * var(--iz)) rgba(0,0,0,.18), 0 calc(16px * var(--iz)) calc(48px * var(--iz)) rgba(0,0,0,.28); }
  .studio.on-canvas .cv-body iframe { border-radius: inherit; }
  .studio.on-canvas .cv-screen.is-live .cv-body { box-shadow: 0 0 0 calc(1.5px * var(--iz)) rgba(74,222,128,.6), 0 calc(16px * var(--iz)) calc(48px * var(--iz)) rgba(0,0,0,.28); }
  .studio.on-canvas .cv-copy .cv-body { box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(74,222,128,.45), 0 calc(16px * var(--iz)) calc(48px * var(--iz)) rgba(0,0,0,.28); }
  .studio.on-canvas .cv-card.selected .cv-body { box-shadow: 0 0 0 calc(2px * var(--iz)) var(--pm-accent), 0 calc(16px * var(--iz)) calc(48px * var(--iz)) rgba(0,0,0,.3); }
  .studio.on-canvas .cv-head { font-weight: 500; font-size: calc(12px * var(--iz)); color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .55); }
  .studio.on-canvas .cv-card:hover .cv-head, .studio.on-canvas .cv-card.selected .cv-head { color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .9); }
  .studio.on-canvas .cv-card.selected .cv-name { color: var(--pm-accent); }
  .studio.on-canvas .cv-meta { color: rgba(var(--dot, var(--tk-fg, 255,255,255)), .32); font-size: calc(11px * var(--iz)); }

  /* Floating tool bar */
  .studio.on-canvas .cv-tools { gap: 2px; padding: 5px; border-radius: 14px; background: var(--pm-raise); box-shadow: 0 0 0 1px var(--pm-line), var(--pm-shadow); }
  .studio.on-canvas .cv-tools button { width: 34px; height: 34px; border-radius: 9px; color: var(--pm-muted); background: transparent; }
  .studio.on-canvas .cv-tools button:hover { background: var(--pm-hover); color: var(--pm-text); }
  .studio.on-canvas .cv-tools button.on { background: var(--pm-accent); color: #fff; }
  .studio.on-canvas .cv-tools svg { width: 18px; height: 18px; stroke-width: 1.7; }
  .studio.on-canvas .cv-tools i { width: 1px; height: 18px; margin: 0 4px; background: var(--pm-line); }


  /* Playing a screen in place */
  .cv-screen.playing .cv-body iframe { pointer-events: auto; }
  .studio.on-canvas .cv-screen.playing .cv-body { box-shadow: 0 0 0 calc(2px * var(--iz)) var(--pm-accent), 0 calc(24px * var(--iz)) calc(64px * var(--iz)) rgba(0,0,0,.4); }
  .cv-playbar { position: absolute; left: 50%; bottom: 100%; translate: -50% 0; margin-bottom: calc(10px * var(--iz)); transform-origin: bottom center; scale: var(--iz); display: flex; align-items: center; gap: 4px; padding: 4px 4px 4px 10px; border-radius: 12px; background: var(--pm-raise, #262626); box-shadow: 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)), var(--pm-shadow, 0 8px 24px rgba(0,0,0,.4)); white-space: nowrap; font: 500 12px/1 -apple-system, system-ui, sans-serif; color: var(--pm-text, #fff); z-index: 5; }
  .cv-playbar b { font-weight: 600; margin-right: 6px; }
  .cv-screen.playing .cv-head { visibility: hidden; }
  .cv-playbar button { border: 0; cursor: pointer; }
  .cv-playbar .pb-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--pm-accent, #0d99ff); margin-right: 6px; box-shadow: 0 0 0 3px rgba(13,153,255,.2); }
  .cv-playbar button { height: 28px; padding: 0 10px; border-radius: 8px; background: transparent; color: var(--pm-text, #fff); font: inherit; transition-property: background-color, color, scale; transition-duration: .12s; }
  .cv-playbar button:hover { background: var(--pm-hover, rgba(255,255,255,.06)); }
  .cv-playbar button:active { scale: .96; }
  .cv-playbar button:disabled { opacity: .5; }
  .cv-playbar button.pb-icon { width: 28px; padding: 0; color: var(--pm-muted, rgba(255,255,255,.55)); }
  .cv-playbar button[data-p="stop"] { background: var(--pm-accent, #0d99ff); color: #fff; }
  .cv-playbar button[data-p="stop"]:hover { background: #2aa5ff; }
  .cv-playbar button[data-p="rec"]::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 50%; background: #e5484d; vertical-align: 0; }
  .cv-playbar button[data-p="rec"].on { background: rgba(229,72,77,.14); color: #ff6b70; }
  .cv-playbar button[data-p="rec"].on::before { border-radius: 2px; animation: pb-blink 1.2s ease-in-out infinite; }
  @keyframes pb-blink { 50% { opacity: .35; } }
  @media (prefers-reduced-motion: reduce) { .cv-playbar button[data-p="rec"].on::before { animation: none; } }

  /* Frame bar: the selected screen's actions, above the tool bar */
  .cv-framebar { position: absolute; left: calc((100% - 336px) / 2); bottom: 72px; translate: -50% 0; z-index: 5; display: flex; align-items: center; gap: 2px; padding: 4px; border-radius: 12px; background: var(--pm-raise, #262626); box-shadow: 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)), var(--pm-shadow, 0 8px 24px rgba(0,0,0,.4)); font: 500 12.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; white-space: nowrap; }
  .cv-framebar[hidden], .editing-copy .cv-framebar, .full .cv-framebar { display: none; }
  .panels-off .cv-framebar { left: 50%; }
  .cv-framebar button { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: var(--pm-text, #fff); font: inherit; cursor: pointer; transition-property: background-color, color, scale; transition-duration: .12s; }
  .cv-framebar button:hover { background: var(--pm-hover, rgba(255,255,255,.06)); }
  .cv-framebar button:active { scale: .96; }
  .cv-framebar button.on { background: rgba(13,153,255,.16); color: var(--pm-text, #fff); }
  .cv-framebar svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; color: var(--pm-muted, rgba(255,255,255,.6)); }
  .cv-framebar button.on svg, .cv-framebar button:hover svg { color: inherit; }
  .cv-framebar button[data-f="play"] svg { fill: currentColor; stroke-width: 1.2; }
  .cv-framebar .fb-caret { width: 12px; height: 12px; margin-left: -2px; }
  .cv-framebar i { width: 1px; height: 18px; margin: 0 4px; background: var(--pm-line, rgba(255,255,255,.1)); }
  .cv-framebar .fb-ask { background: var(--pm-accent, #0d99ff); color: #fff; }
  .cv-framebar .fb-ask svg { color: #fff; }
  .cv-framebar .fb-ask:hover { background: #2aa5ff; }
  .ctx-menu .ctx-h { padding: 8px 10px 4px; font-size: 11px; font-weight: 500; color: var(--pm-muted, rgba(255,255,255,.5)); }
  .ctx-menu .ctx-h:first-child { padding-top: 4px; }
  /* Find: frames without the text step back */
  .cv-card { transition: opacity .15s; }
  .cv-card.cv-dim { opacity: .22; }
  .pages .pg-route[hidden] { display: none !important; }
  .studio.on-canvas .pages .pg-route:has(.pg-hit) { flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; height: auto; min-height: 28px; padding-block: 5px; }
  .studio.on-canvas .pages .pg-route:has(.pg-hit)::before { top: 14px; }
  .studio.on-canvas .pages .pg-route:has(.pg-hit) > span { flex: none; width: 100%; line-height: 16px; height: auto; }
  .pages .pg-route .pg-hit { display: block; width: 100%; white-space: nowrap; margin-left: 0 !important; }
  .pages .pg-route .pg-hit { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11.5px; margin-left: 6px; }

  /* Full screen: step through saved states */
  .cv-fullhud { position: absolute; left: 50%; bottom: 20px; translate: -50% 0; z-index: 6; display: flex; align-items: center; gap: 2px; padding: 4px; border-radius: 12px; background: var(--pm-raise, #262626); box-shadow: 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)), var(--pm-shadow, 0 8px 24px rgba(0,0,0,.4)); font: 500 12.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: var(--pm-text, #fff); white-space: nowrap; }
  .cv-fullhud[hidden] { display: none; }
  .full .cv-card:not(.selected) { opacity: .12; }
  .full .cv-card .cv-actions, .full .cv-sections, .full .cv-texts { display: none; }
  .cv-fullhud button { height: 30px; min-width: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; transition-property: background-color, scale; transition-duration: .12s; }
  .cv-fullhud button:hover { background: var(--pm-hover, rgba(255,255,255,.06)); }
  .cv-fullhud button:active { scale: .96; }
  .cv-fullhud button[data-h="prev"], .cv-fullhud button[data-h="next"] { padding: 0; font-size: 18px; color: var(--pm-muted, rgba(255,255,255,.6)); }
  .cv-fullhud .fh-pos { margin: 0 4px; color: var(--pm-faint, rgba(255,255,255,.4)); font-variant-numeric: tabular-nums; }
  .cv-fullhud b { max-width: 260px; overflow: hidden; text-overflow: ellipsis; font-weight: 600; margin-right: 4px; }
  .cv-fullhud i { width: 1px; height: 18px; margin: 0 4px; background: var(--pm-line, rgba(255,255,255,.1)); }
  .cv-fullhud kbd { all: unset; margin-left: 6px; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11px; }
  .cv-fullhud button[data-h="play"] { background: var(--pm-accent, #0d99ff); color: #fff; }
  .cv-fullhud button[data-h="play"] kbd { color: rgba(255,255,255,.75); }

  /* Threads */
  .studio.on-canvas .pages .th-row { padding-left: 26px; }
  .studio.on-canvas .pages .th-row::before { display: none; }
  .th-row .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .th-row .th-at { flex: none; margin-left: 8px; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11px; font-variant-numeric: tabular-nums; }
  .th-dot { flex: none; box-sizing: border-box; padding: 0; width: 7px; height: 7px; border-radius: 50%; background: var(--pm-faint, rgba(255,255,255,.35)); }
  .pages .th-row i.th-dot { padding: 0; width: 7px; height: 7px; border-radius: 50%; background: var(--pm-faint, rgba(255,255,255,.35)); position: absolute; left: 11px; top: 50%; translate: 0 -50%; }
  .th-dot.th-s-done, .pages .th-row i.th-dot.th-s-done { background: #4ade80; }
  .th-dot.th-s-failed, .pages .th-row i.th-dot.th-s-failed { background: #e5484d; }
  .th-dot.th-s-waiting, .th-dot.th-s-running, .pages .th-row i.th-dot.th-s-waiting, .pages .th-row i.th-dot.th-s-running { background: var(--pm-accent, #0d99ff); box-shadow: 0 0 0 3px rgba(13,153,255,.2); animation: th-pulse 1.4s ease-in-out infinite; }
  @keyframes th-pulse { 50% { box-shadow: 0 0 0 5px rgba(13,153,255,.06); } }
  @media (prefers-reduced-motion: reduce) { .th-dot.th-s-waiting, .th-dot.th-s-running { animation: none; } }
  .th-more { display: block; height: 26px; margin: 2px 0 0; padding: 0 8px 0 26px; border: 0; border-radius: 7px; background: transparent; color: var(--pm-muted, rgba(255,255,255,.55)); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
  .th-more:hover { background: var(--pm-hover, rgba(255,255,255,.06)); color: var(--pm-text, #fff); }
  .th-pop { position: fixed; z-index: 55; width: 340px; max-height: min(560px, calc(100vh - 16px)); overflow: auto; padding: 14px 16px 12px; border-radius: 12px; background: var(--pm-raise, #262626); box-shadow: 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)), var(--pm-shadow, 0 8px 24px rgba(0,0,0,.4)); color: var(--pm-text, #fff); font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  .th-pop[hidden] { display: none; }
  .th-pop .th-head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
  .th-pop .th-head span { margin-left: auto; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .th-pop h6 { margin: 0 0 4px; font-size: 11px; font-weight: 500; color: var(--pm-muted, rgba(255,255,255,.55)); }
  .th-pop p { margin: 0; white-space: pre-wrap; word-break: break-word; text-wrap: pretty; }
  .th-pop .th-you { padding: 10px 12px; border-radius: 10px; background: var(--pm-hover, rgba(255,255,255,.05)); }
  .th-pop .th-you p { max-height: 160px; overflow: auto; }
  .th-pop .th-claude { margin-top: 12px; }
  .th-pop .th-vars { margin: 6px 0 0; padding-left: 16px; color: var(--pm-muted, rgba(255,255,255,.6)); }
  .th-pop .th-vars b { color: var(--pm-text, #fff); font-weight: 600; }
  .th-pop .th-files { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 10px; }
  .th-pop code { padding: 2px 6px; border-radius: 5px; background: var(--pm-hover, rgba(255,255,255,.06)); font: 11px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--pm-muted, rgba(255,255,255,.7)); }
  .th-pop .th-foot { display: flex; align-items: center; gap: 6px; margin-top: 14px; }
  .th-pop .th-foot button { height: 28px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--pm-hover, rgba(255,255,255,.06)); box-shadow: inset 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)); color: var(--pm-text, #fff); font: inherit; font-weight: 500; cursor: pointer; transition-property: background-color, scale; transition-duration: .12s; }
  .th-pop .th-foot button:hover { background: var(--pm-active, rgba(255,255,255,.1)); }
  .th-pop .th-foot button:active { scale: .96; }
  .th-pop .th-foot .th-go { background: var(--pm-accent, #0d99ff); box-shadow: none; color: #fff; }
  .th-pop .th-foot .th-go:hover { background: #2aa5ff; }
  .th-pop .th-page { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11.5px; }
  .th-pop .th-foot .th-copy { margin-left: auto; }
  .th-pop .th-note { margin-top: 12px; padding: 8px 10px; border-radius: 8px; background: rgba(13,153,255,.1); color: var(--pm-muted, rgba(255,255,255,.7)); font-size: 12px; }
  .th-pop .th-foot .th-cancel { color: #ff6b70; }
  .th-pop .th-foot .th-cancel:hover { background: rgba(229,72,77,.14); }
  .studio.on-canvas .pages h4.th-h { justify-content: flex-start; gap: 6px; }
  .studio.on-canvas .pages h4.th-h span { margin-right: auto; }
  .pages .th-add { position: relative; width: 20px; height: 20px; margin: -2px -4px -2px 0; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--pm-muted, rgba(255,255,255,.55)); cursor: pointer; transition-property: background-color, color, scale; transition-duration: .12s; }
  .pages .th-add::before, .pages .th-add::after { content: ""; position: absolute; left: 50%; top: 50%; width: 10px; height: 1.5px; border-radius: 1px; background: currentColor; translate: -50% -50%; }
  .pages .th-add::after { rotate: 90deg; }
  .pages .th-add:hover { background: var(--pm-hover, rgba(255,255,255,.08)); color: var(--pm-text, #fff); }
  .pages .th-add:active { scale: .96; }
  .pages .th-empty { color: var(--pm-faint, rgba(255,255,255,.4)); }
  .th-new .th-field { border-radius: 10px; background: var(--pm-hover, rgba(255,255,255,.05)); box-shadow: inset 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)); transition-property: box-shadow; transition-duration: .12s; }
  .th-new .th-field:focus-within { box-shadow: inset 0 0 0 1px var(--pm-accent, #0d99ff), 0 0 0 3px rgba(13,153,255,.18); }
  .th-new textarea { display: block; width: 100%; box-sizing: border-box; min-height: 68px; max-height: 220px; padding: 10px 12px; border: 0; outline: 0; resize: vertical; background: transparent; color: var(--pm-text, #fff); font: inherit; field-sizing: content; }
  .th-new textarea::placeholder { color: var(--pm-faint, rgba(255,255,255,.4)); }
  .th-new .th-chips { display: flex; flex-wrap: wrap; gap: 4px; padding: 8px 8px 0; }
  .th-new .th-chips[hidden] { display: none; }
  .th-new .th-chip { display: inline-flex; align-items: center; gap: 2px; height: 22px; padding: 0 2px 0 8px; border-radius: 6px; background: rgba(13,153,255,.14); color: #8cc8ff; font-size: 11.5px; font-weight: 500; }
  .th-new .th-chip button { width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: inherit; font: inherit; cursor: pointer; opacity: .7; }
  .th-new .th-chip button:hover { opacity: 1; background: rgba(13,153,255,.2); }
  .th-new .th-at-list { margin-top: 6px; padding: 4px; border-radius: 10px; background: var(--pm-panel, #1c1c1c); box-shadow: 0 0 0 1px var(--pm-line, rgba(255,255,255,.08)); }
  .th-new .th-at-list[hidden] { display: none; }
  .th-new .th-at-list button { display: flex; align-items: baseline; gap: 8px; width: 100%; height: 28px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--pm-text, #fff); font: inherit; text-align: left; cursor: pointer; }
  .th-new .th-at-list button b { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .th-new .th-at-list button span { margin-left: auto; flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pm-faint, rgba(255,255,255,.4)); font-size: 11px; }
  .th-new .th-at-list button.on, .th-new .th-at-list button:hover { background: var(--pm-accent, #0d99ff); }
  .th-new .th-at-list button.on span, .th-new .th-at-list button:hover span { color: rgba(255,255,255,.75); }
  .th-new .th-foot .th-send { margin-left: auto; }
  .th-new .th-foot .th-send:disabled { opacity: .4; cursor: default; }
  body:not(.cv-dragging) .studio.on-canvas .cv-card:not(.selected):not(.cv-pending):hover .cv-body { box-shadow: 0 0 0 calc(1.5px * var(--iz)) var(--pm-accent, #0d99ff), 0 calc(16px * var(--iz)) calc(48px * var(--iz)) rgba(0,0,0,.3); }
  body:not(.cv-dragging) .cv-text:not(.selected):hover, body:not(.cv-dragging) .cv-img:not(.selected):hover { box-shadow: 0 0 0 calc(1px * var(--iz)) #0d99ff; }
  body:not(.cv-dragging) .cv-sec:not(.selected):hover { box-shadow: inset 0 0 0 calc(1px * var(--iz)) #0d99ff; }
  .cv-guides { position: absolute; left: 0; top: 0; z-index: 40; pointer-events: none; }
  body.cv-dragging, body.cv-dragging * { cursor: grabbing !important; user-select: none; -webkit-user-select: none; }
  body.cv-dragging iframe, body.cv-sizing iframe { pointer-events: none; }
  body.cv-sizing, body.cv-sizing * { cursor: nwse-resize !important; user-select: none; -webkit-user-select: none; }
  .cv-card.lifted { z-index: 30; }
  .cv-card.lifted .cv-body { box-shadow: 0 0 0 calc(1px * var(--iz)) rgba(255,255,255,.16), 0 28px 80px rgba(0,0,0,.55); }
  .cv-snap { position: absolute; z-index: 40; background: #f24e6b; pointer-events: none; }
  .cv-snap.cv-gap { background: #f24e6b; opacity: .9; }
  .cv-snap.cv-size-n { background: #0d99ff; }
  .cv-snap.cv-gap-n { padding: 1px 5px; border-radius: 4px; background: #f24e6b; color: #fff; font: 600 11px/16px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; font-variant-numeric: tabular-nums; white-space: nowrap; transform-origin: 0 0; }
  .th-row .th-dot.th-s-running ~ .th-at, .th-row .th-dot.th-s-waiting ~ .th-at { color: var(--pm-accent, #0d99ff); }
  /* Menus, sheets and toasts */
  .ctx-menu { padding: 5px; border-radius: 11px; background: var(--pm-raise); box-shadow: 0 0 0 1px var(--pm-line), var(--pm-shadow); color: var(--pm-text); }
  .ctx-menu button { height: 28px; border-radius: 6px; font-size: 12.5px; }
  .ctx-menu hr { border-top-color: var(--pm-line); }
  .kb-card, .av-card { background: var(--pm-raise); box-shadow: 0 0 0 1px var(--pm-line), var(--pm-shadow); color: var(--pm-text); }
  .kb-sheet, .av-sheet { background: rgba(0,0,0,.35); backdrop-filter: blur(2px); }
  body:has(.studio.on-canvas) .note { border: 0; border-radius: 10px; background: var(--pm-raise); box-shadow: 0 0 0 1px var(--pm-line), var(--pm-shadow); color: var(--pm-text); font-size: 12.5px; }
  :root { color-scheme: light dark; }
</style>
</head>
<body>
<div class="studio">
  <div class="stage">
    <div class="toolbar">
      <!-- Row 1: where you are (screen, device, zoom). Groups never break apart; on a narrow window they wrap. -->
      <span class="tb-group">
        <button class="canvas-toggle" data-icon="chevron-left" data-label="Canvas" title="Back to the canvas with every screen (Esc)">Canvas</button>
        <button class="exit" data-icon="x" title="Leave the studio">✕</button>
        <button class="reload" data-icon="reload" title="Reload every artboard">↻</button>
        <span class="sep"></span>
        <span class="focus-tools">
          <button class="prev" data-icon="chevron-left" title="Previous screen (←)">‹</button>
          <select class="focus-pick" title="Screen"></select>
          <button class="next" data-icon="chevron-right" title="Next screen (→)">›</button>
          <button class="pages-toggle" data-icon="list" title="Screens and routes">☰</button>
          <button class="overview" data-icon="grid" title="All screens at a glance">▦</button>
          <span class="copy-label" hidden title="A copy of your app on its own branch: changes here stay in it until you apply it from the canvas">Copy <b></b><span></span></span>
          <button class="dup" title="Duplicate this screen: a real copy of your app on its own branch, live on the canvas, to change by hand or by prompt">Duplicate</button>
        </span>
      </span>
      <span class="tb-group focus-tools focus-only">
        <select class="focus-device" title="Device"></select>
        <button class="focus-turn" data-icon="rotate" title="Rotate">⟲</button>
        <span class="ws"><input type="range" class="width-slider" min="280" max="1920" step="1" title="Width: drag to watch the layout respond (ticks are your breakpoints); pick a device to reset" /><span class="ws-ticks"></span></span>
      </span>
      <span class="tb-group focus-tools">
        <button class="fz-out" data-icon="minus" title="Zoom out (⌘−)">−</button>
        <span class="zoom focus-zoom" title="Pinch or ⌘-scroll to zoom; scroll or drag to pan"></span>
        <button class="fz-in" data-icon="plus" title="Zoom in (⌘+)">+</button>
        <button class="fz-fit" data-icon="fit" title="Fit the screen (⇧1)">Fit</button>
        <button class="fz-100" title="Actual size (⇧0)">1:1</button>
      </span>
      <span class="tb-group tb-end">
        <a class="tb" data-icon="palette" data-label="Tokens" href="/__ui-tweaks/system" title="Design system: every token in your CSS, editable">Tokens</a>
      </span>
      <!-- Row 2: how you work on the screen. The rule between the rows lines up with the panel header's. -->
      <div class="tb-break"></div>
      <span class="tb-group">
        <span class="vs-modes"><button data-mode="interact" title="Interact (C): use the app; clicks go to it, not the panel">Interact</button><button data-mode="inspect" title="Inspect (V): click elements to select and tweak them">Inspect</button></span>
      </span>
      <span class="tb-group">
        <button class="guides-toggle" data-icon="guides" title="Layout guides over the screen: columns and a baseline grid">Guides</button>
        <span class="scheme-seg" title="Show the screens light or dark, whatever your system is set to"><button data-scheme="" data-icon="contrast" title="As your system is set">Auto</button><button data-scheme="light" data-icon="sun" title="Light">☀︎</button><button data-scheme="dark" data-icon="moon" title="Dark">☾</button></span>
        <button class="wd-toggle" data-icon="widths" title="Every width at once: this screen at phone, tablet and laptop widths side by side; your edits show on all of them">Widths</button>
        <button class="phone-toggle" data-icon="smartphone" title="Open this screen on your phone: scan the code (same Wi-Fi)">Phone</button>
        <!-- Capture (📷 and Review) is on hold: hidden until CAPTURE is turned on below. -->
        <button class="shot" data-icon="camera" hidden title="Copy a picture of the screen to the clipboard (both versions when comparing). Shift-click also saves a PNG">📷</button>
        <button class="review-toggle" hidden title="Make a review page: every screen captured (side by side with the other version when comparing), which ones changed, and a note; open it or publish it with Claude">Review</button>
      </span>
      <span class="tb-group">
        <button class="gal-toggle" data-icon="components" data-label="Components" title="Every component in the app, as it appears on your screens, side by side with its variants">Components</button>
        <button class="copy-toggle" data-icon="type" data-label="Text" title="Every text on every screen in one table: fix typos and wording in bulk, then send the changes as one batch">Copy</button>
        <button class="ck-all-toggle" data-icon="check-circle" data-label="Check all" title="Check every screen: layout (also at 320px wide), contrast, tap targets, labels, keyboard and off-token values, with the worst screens first">✓ All screens</button>
        <button class="ex-toggle" data-icon="sparkles" data-label="Explorations" hidden title="Your explorations: reopen the variations Claude made for an element">✦ Explorations</button>
      </span>
      <span class="tb-group">
        <button class="vs-toggle" data-icon="branch" data-label="Versions" title="Compare with another branch or commit, side by side">⑂ Versions</button>
        <button class="vs-mirror" data-icon="mirror" hidden title="Mirror clicks: repeat your clicks and typing on the other version, so both walk through the same flow">⇆ Mirror clicks</button>
        <button class="vs-match" data-icon="match" hidden title="Match: both sides drifted apart? Reload both at this screen's starting state (its URL, fixture and screen)">⟲ Match</button>
      </span>
    </div>
    <div class="body">
      <div class="pages" hidden><div class="sb-top"><div class="sb-head"><button class="sb-exit" title="Leave the studio">←</button><b class="sb-name"></b></div><label class="sb-search"><input placeholder="Search screens" spellcheck="false" /><kbd>⌘K</kbd></label><div class="sb-lib"><h4>Library</h4><button data-p="gal-toggle" title="Every component, drawn live from your screens">Components</button><a href="/__ui-tweaks/system" title="Every token in your CSS">Tokens</a><button data-p="copy-toggle" title="Every text on every screen">Text</button><button data-p="ck-all-toggle" title="Check every screen">Check all</button></div></div><div class="lyr-tabs"><button data-lt="layers" title="Every layer of this screen: click to select, hover to find it">Layers</button><button data-lt="screens" title="Your screens and routes">Screens</button></div><div class="lyr-body"></div><div class="pg-body"></div></div>
      <div class="pages vs-pages" hidden></div>
      <div class="explore" hidden></div>
      <div class="viewport">
        <div class="dots"></div>
        <div class="world"></div>
        <div class="cv-bar" hidden><b>Canvas</b><span class="cv-count"></span><button class="cv-concept primary" title="A screen for a feature your app doesn't have yet: describe it, Claude designs it in your app's look">New concept</button><button class="cv-refresh" title="Take a fresh picture of every screen">Refresh pictures</button><span class="cv-legend"><i class="code"></i>Your app<i class="lg-copy"></i>Copy (live, own branch)<i class="ex"></i>Exploration</span><span class="cv-hint">Double-click to work on a screen</span></div>
        <aside class="cv-side" hidden><div class="sd-zoom"><button class="z-out" title="Zoom out (⌘−)">−</button><button class="z-val" title="Zoom options"></button><button class="z-in" title="Zoom in (⌘+)">+</button></div><div class="sd-body"></div></aside>
        <div class="cv-tools" hidden><button data-t="select" class="on" title="Select (V)"><svg viewBox="0 0 24 24"><path d="M5 3l6.5 17 2.4-7.1L21 10.5z"/></svg></button><button data-t="hand" title="Hand (H, or hold Space)"><svg viewBox="0 0 24 24"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg></button><button data-t="text" title="Text (T)"><svg viewBox="0 0 24 24"><path d="M5 7V5h14v2M12 5v14M9 19h6"/></svg></button><button data-t="section" title="Section (⇧S): a labelled area to group frames"><svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 3h6"/></svg></button><button data-t="inspect" title="Inspect (⇧D): sizes, spacing and type; click a layer, hover another to measure"><svg viewBox="0 0 24 24"><path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5"/><path d="M8 12h8M12 8v8"/></svg></button><button data-t="image" title="Image (I): pick one, or paste or drop it on the canvas"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/></svg></button><button data-t="arrow" title="Arrow (⇧L): drag from one frame to another"><svg viewBox="0 0 24 24"><path d="M5 19L19 5M10 5h9v9"/></svg></button><i></i><button data-t="frame" title="Add frame: a page of your app by its address (A)"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 8v8M8 12h8"/></svg></button><button data-t="concept" title="New concept: describe a screen, Claude designs it in your app's look"><svg viewBox="0 0 24 24"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg></button><i></i><button data-t="help" title="Keyboard shortcuts (?)"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01"/></svg></button></div><div class="cv-framebar" hidden></div><div class="cv-fullhud" hidden></div><div class="cv-views" hidden><button data-v="canvas" class="on" title="Every screen on one board">Canvas</button><button data-v="screen" title="Work on the selected screen at full size: inspect and change its layers (O, or double-click it). Canvas or Esc comes back">Screen</button><button data-v="versions" title="The selected screen beside another branch or commit, side by side">Versions</button></div>
        <div class="shield"></div>
      </div>
    </div>
  </div>
  <div id="ui-tweaks-root"><div class="waiting">Loading your app…<br />The panel docks here once it's up.</div></div>
</div>
<div class="note"></div>
<div class="overview-pop" hidden></div>
<div class="guides-pop" hidden></div>
<div class="rv-pop" hidden></div>
<div class="ex-pop" hidden></div>
<div class="ck-all" hidden></div>
<div class="ck-all copy-deck" hidden></div>
<div class="gallery" hidden></div>
<div class="phone-pop" hidden></div>
<div class="guides-pop cv-new" hidden></div>
<div class="guides-pop cv-new cp-pop" hidden></div>
<div class="rv-progress" hidden></div>
<div class="vs-pop" hidden></div>
<script>
  // Icons (Lucide outlines): every toolbar button with data-icon gets its icon, plus data-label text if any.
  const ICONS = ${JSON.stringify(ICONS)};
  const iconSvg = (n) => '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[n] || "") + "</svg>";
  function setLabel(el, label, count) {
    el.innerHTML = (el.dataset.icon ? iconSvg(el.dataset.icon) : "") + (label ? '<span class="lbl"></span>' : "") + (count ? '<span class="count"></span>' : "");
    if (label) el.querySelector(".lbl").textContent = label;
    if (count) el.querySelector(".count").textContent = count;
    if (!el.getAttribute("aria-label")) el.setAttribute("aria-label", (el.title || label || "").split(/[.:(]/)[0].trim());
  }
  for (const el of document.querySelectorAll("[data-icon]")) setLabel(el, el.dataset.label || "");

  // Screen sizes in CSS px (portrait), and what each device draws over the page.
  const DEVICES = [
    ["iPhone", [
      ["duo-open", "iPhone Duo, open", 890, 626, "fold"],
      ["duo-folded", "iPhone Duo, folded", 466, 678, "island"],
      ["pro-max", "iPhone 18 / 17 / 16 Pro Max", 440, 956, "island"],
      ["air", "iPhone Air", 420, 912, "island"],
      ["pro", "iPhone 18 Pro · 17 Pro · 17", 402, 874, "island"],
      ["i16", "iPhone 16 · 15", 393, 852, "island"],
      ["i14", "iPhone 17e · 14 · 13", 390, 844, "notch"],
      ["plus", "iPhone 16 Plus · 15 Plus", 430, 932, "island"],
      ["mini", "iPhone 13 mini", 375, 812, "notch"],
      ["se", "iPhone SE", 375, 667, "home"],
    ]],
    ["iPad", [
      ["ipad-mini", "iPad mini", 744, 1133, "tablet"],
      ["ipad-air", "iPad Air 11″", 820, 1180, "tablet"],
      ["ipad-pro-11", "iPad Pro 11″", 834, 1210, "tablet"],
      ["ipad-pro-13", "iPad Pro 13″", 1032, 1376, "tablet"],
      ["ipad-classic", "iPad (classic)", 768, 1024, "tablet"],
    ]],
    ["Android", [
      ["pixel", "Pixel", 412, 915, "android"],
      ["zfold-folded", "Galaxy Z Fold 5, folded", 344, 882, "android"],
    ]],
    ["Desktop", [
      ["laptop", "Laptop", 1280, 800, "desktop"],
      ["mba-13", "MacBook Air 13″", 1470, 956, "desktop"],
      ["desktop-1440", "Desktop 1440", 1440, 900, "desktop"],
      ["desktop-1080", "Desktop 1080p", 1920, 1080, "desktop"],
    ]],
  ];
  const BY_ID = Object.fromEntries(DEVICES.flatMap(([, list]) => list.map((d) => [d[0], d])));
  const options = (selected) =>
    DEVICES.map(([group, list]) => '<optgroup label="' + group + '">' + list.map(([id, name, w, h]) =>
      '<option value="' + id + '"' + (id === selected ? " selected" : "") + ">" + name + "  " + w + "×" + h + "</option>").join("") + "</optgroup>").join("");
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  const $ = (s) => document.querySelector(s);
  const COPY = ${copyJson};
  const PROJECT = ${JSON.stringify(String(project || "")).replace(/</g, "\\u003c")};
  // Inside its card on the project's canvas (Edit): just the screen, Interact/Inspect and the docked panel.
  const EMBED = !!COPY && new URLSearchParams(location.search).has("embed");
  if (EMBED) document.documentElement.classList.add("embed");
  const viewport = $(".viewport"), world = $(".world");
  const VIEW_KEY = "ui-tweaks:studio-view";
  let view = { grid: false, base: false, pages: false, cam: null, mode: "focus", focus: null };
  try { view = { ...view, ...JSON.parse(localStorage.getItem(VIEW_KEY) || "{}") }; } catch {}
  view.vsMode = "interact"; // the studio opens in Interact: the app works as usual until V (or Inspect) picks elements
  // The canvas is home; a screen opens from it at its real size (Canvas, or Esc, goes back). A copy's own studio is one screen.
  view.mode = COPY ? "focus" : "canvas";
  if (EMBED) {
    view.pages = false;
    view.vsMode = "inspect"; // Edit means editing: clicks pick elements
    // Named as a design tool would: Play uses the app, Design picks layers.
    const [play, design] = document.querySelectorAll(".vs-modes button");
    play.textContent = "Play";
    design.textContent = "Design";
    // Back to the canvas: Done, Esc, or a click beside the screen.
    const exit = () => parent.postMessage({ uit: "embed-exit" }, "*");
    const done = Object.assign(document.createElement("button"), { className: "embed-done", textContent: "Done", title: "Back to the canvas (Esc)" });
    done.addEventListener("click", exit);
    document.querySelector(".vs-modes").after(done);
    let down = null;
    const beside = (t) => t === viewport || t === world || t.classList.contains("shield") || t.classList.contains("dots");
    viewport.addEventListener("pointerdown", (e) => { down = beside(e.target) ? [e.clientX, e.clientY] : null; }, true);
    viewport.addEventListener("pointerup", (e) => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 4) exit(); down = null; }, true);
    addEventListener("keydown", (e) => { if (e.key === "Escape" && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) exit(); });
  }
  const saveView = () => { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch {} };
  // Layers arrive in the left panel: shown (on the Layers tab) the first time, after that as you left it.
  if (!view.leftTab) view.leftTab = "layers";
  if (!EMBED && !view.layersSeen) { view.layersSeen = true; view.pages = true; saveView(); }

  // ---------- pop-up placement ----------
  // The top bar's height and the docked panel's width, live, as CSS variables: panels open under the bar
  // and left of the panel; menus open under their button, kept on screen and clear of the panel.
  function measureChrome() {
    const tb = document.querySelector(".toolbar"), panelCol = document.getElementById("ui-tweaks-root");
    const root = document.documentElement.style;
    if (tb) root.setProperty("--tb-bottom", Math.round(tb.getBoundingClientRect().bottom) + "px");
    root.setProperty("--panel-w", (panelCol ? Math.round(panelCol.getBoundingClientRect().width) : 0) + "px");
  }
  function anchorPop(pop, button, width) {
    const r = button.getBoundingClientRect();
    const panelW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--panel-w")) || 0;
    const maxLeft = innerWidth - panelW - width - 12;
    pop.style.left = Math.max(12, Math.min(r.left, maxLeft)) + "px";
    pop.style.top = Math.round(r.bottom + 6) + "px";
  }
  addEventListener("resize", measureChrome);
  requestAnimationFrame(() => {
    measureChrome();
    try { const ro = new ResizeObserver(measureChrome); ro.observe(document.querySelector(".toolbar")); ro.observe(document.getElementById("ui-tweaks-root")); } catch {}
  });

  // A passing message; with an action (Undo, say) it has a button and stays a while longer.
  function note(text, action) {
    const n = $(".note");
    n.textContent = text;
    n.classList.toggle("has-action", !!action);
    if (action) {
      const b = Object.assign(document.createElement("button"), { textContent: action.label });
      b.addEventListener("click", () => { n.classList.remove("show"); action.run(); });
      n.append(b);
    }
    n.classList.add("show");
    clearTimeout(note.t);
    note.t = setTimeout(() => n.classList.remove("show"), action ? 9000 : 2600);
  }

  // ---------- the canvas file ----------
  let canvas = { artboards: [], notes: [], arrows: [] };
  let version = -1, saving = null, dirty = false;
  // Undo and redo on the canvas (⌘Z, ⇧⌘Z): every saved change to frames and the board, not new pictures.
  const PICTURE_KEYS = new Set(["snap", "snapAt", "heading"]);
  const undoStack = [], redoStack = [];
  let undoBase = null;
  function canvasShape() {
    const json = JSON.stringify({ artboards: canvas.artboards, notes: canvas.notes || [], arrows: canvas.arrows || [], deleted: canvas.deleted || [] });
    return { json, sig: JSON.stringify(JSON.parse(json), (k, v) => (PICTURE_KEYS.has(k) ? undefined : v)) };
  }
  function undoRebase() { undoBase = canvasShape(); }
  function undoRecord() {
    const cur = canvasShape();
    if (undoBase && cur.sig !== undoBase.sig) { undoStack.push(undoBase); if (undoStack.length > 100) undoStack.shift(); redoStack.length = 0; }
    undoBase = cur;
  }
  function undoStep(back) {
    const from = back ? undoStack : redoStack, to = back ? redoStack : undoStack;
    const prev = from.pop();
    if (!prev) return note(back ? "Nothing to undo on the canvas." : "Nothing to redo.");
    to.push(canvasShape());
    const pics = new Map(canvas.artboards.map((a) => [a.id, a])); // keep the newest pictures
    const st = JSON.parse(prev.json);
    for (const a of st.artboards) { const cur = pics.get(a.id); if (cur) for (const k of PICTURE_KEYS) if (cur[k] !== undefined) a[k] = cur[k]; }
    Object.assign(canvas, st);
    undoBase = canvasShape();
    cv.note = null;
    saveRaw();
    drawCanvas();
    drawNotes();
    drawLinks();
    loadPages();
  }
  function save() {
    undoRecord();
    saveRaw();
  }
  function saveRaw() {
    if (COPY) return; // a copy's studio shows its one screen; the canvas is the project's
    dirty = true;
    clearTimeout(saving);
    saving = setTimeout(async () => {
      try {
        const res = await fetch("/__ui-tweaks/canvas", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(canvas) });
        version = (await res.json()).version;
      } catch {}
      dirty = false;
    }, 300);
  }
  // Claude (or you, in an editor) can change canvas.json: pick that up.
  setInterval(async () => {
    if (dirty || COPY) return;
    try {
      const data = await fetch("/__ui-tweaks/canvas", { cache: "no-store" }).then((r) => r.json());
      if (data.version !== version && !dirty) {
        version = data.version;
        canvas = data.canvas;
        undoRebase(); // a change from Claude or an editor isn't yours to undo here
        render();
      }
    } catch {}
  }, 1500);

  // ---------- camera ----------
  let cam = view.cam || { x: 60, y: 80, z: 0.5 };
  // Panning and zooming move the canvas on every event; the arrows (sized by zoom) redraw once a frame and only
  // when the zoom changed, and the view is saved once things settle.
  let camRaf = 0, linksZ = null, viewSaveT = 0;
  addEventListener("pagehide", () => saveView());
  function applyCam() {
    if (ins.layer && !ins.layer.hidden) requestAnimationFrame(insDraw);
    if (isFocus()) return layoutFocus();
    world.style.transform = "translate(" + cam.x + "px," + cam.y + "px) scale(" + cam.z + ")";
    const dots = $(".dots");
    const step = 24 * cam.z;
    dots.style.backgroundSize = step + "px " + step + "px";
    dots.style.backgroundPosition = cam.x + "px " + cam.y + "px";
    $(".zoom").textContent = Math.round(cam.z * 100) + "%";
    const zv = $(".sd-zoom .z-val");
    if (zv) zv.textContent = Math.round(cam.z * 100) + "%";
    view.cam = cam;
    clearTimeout(viewSaveT);
    viewSaveT = setTimeout(saveView, 250);
    if (!camRaf) camRaf = requestAnimationFrame(() => {
      camRaf = 0;
      // Labels and handles keep their screen size: restyled once a frame (a pinch sends several events per frame).
      if (!isFocus()) world.style.setProperty("--iz", String(1 / cam.z));
      const key = typeof isCanvas === "function" && isCanvas() && cv.layer ? cam.z : null;
      if (key === null || key !== linksZ) { linksZ = key; drawMinimap(); }
    });
  }
  // Focus: one artboard alone, at actual size (100%) on its device. Centered when it fits; scroll or drag
  // to see the rest when it doesn't. The canvas camera is kept for when you switch back.
  // One screen on a canvas of its own: it opens at 100% when it fits and scaled to fit when it doesn't
  // (a 1920×1080 desktop on a laptop), and you can zoom (pinch, ⌘-scroll, − + Fit 1:1) and pan around it.
  // Each screen keeps its zoom until you change its size.
  let focusPan = { x: 0, y: 0, id: null };
  const focusZoom = new Map(); // artboard id -> { z, size }
  const fitZoom = (w, h) => Math.min(1, (viewport.clientWidth - 48) / w, (viewport.clientHeight - (versusOn() || widthsOn() ? 110 : 48)) / h);
  // With another version open, the canvas holds both screens and the gap between them; with Widths on,
  // the screen and the other widths beside it.
  const VS_GAP = 64;
  const spanW = (w) => (versusOn() ? w * 2 + VS_GAP : widthsOn() ? w + otherWidths(w).reduce((t, x) => t + x.w + VS_GAP, 0) : w);
  const spanH = (w, h) => (widthsOn() ? Math.max(h, ...otherWidths(w).map((x) => x.h)) : h);
  function zoomOf(a) {
    const [w, h] = size(a);
    const key = w + "x" + h + (versusOn() ? ":vs" : widthsOn() ? ":wd" : "");
    let z = focusZoom.get(a.id);
    if (!z || z.size !== key) focusZoom.set(a.id, (z = { z: Math.max(0.05, fitZoom(spanW(w), spanH(w, h))), size: key, auto: true }));
    return z.z;
  }
  function layoutFocus() {
    if (!isFocus()) return; // the canvas has its own camera (polls that redraw the focus view leave it alone)
    const a = canvas.artboards.find((x) => x.id === focusedId());
    if (!a) return;
    const [w, h] = size(a);
    const z = zoomOf(a);
    placeVersus(a);
    placeWidths(a);
    const sw = spanW(w) * z, sh = spanH(w, h) * z;
    const vw = viewport.clientWidth, vh = viewport.clientHeight, pad = versusOn() || widthsOn() ? 60 : 24;
    const clamp = (v, size, room) => (size + pad * 2 <= room ? (room - size) / 2 : Math.min(pad, Math.max(room - size - pad, v)));
    const id = a.id + ":" + w + "x" + h + (versusOn() ? ":vs" : widthsOn() ? ":wd" : "");
    if (focusPan.id !== id) focusPan = { x: (vw - sw) / 2, y: sh + pad * 2 <= vh ? (vh - sh) / 2 : pad, id };
    focusPan.x = clamp(focusPan.x, sw, vw);
    focusPan.y = clamp(focusPan.y, sh, vh);
    world.style.transform = "translate(" + focusPan.x + "px," + focusPan.y + "px) scale(" + z + ") translate(" + -a.x + "px," + -a.y + "px)";
    world.style.setProperty("--iz", String(1 / z));
    $(".focus-zoom").textContent = Math.round(z * 100) + "%";
    $(".focus-zoom").title = w + "×" + h + " at " + Math.round(z * 100) + "%. Pinch or ⌘-scroll to zoom; scroll or drag to pan";
  }
  // Zoom the shown screen keeping the point under (mx, my) in place.
  function zoomFocus(z, mx = viewport.clientWidth / 2, my = viewport.clientHeight / 2) {
    const a = canvas.artboards.find((x) => x.id === focusedId());
    if (!a) return;
    const cur = zoomOf(a);
    z = Math.min(4, Math.max(0.05, z));
    focusPan.x = mx - ((mx - focusPan.x) * z) / cur;
    focusPan.y = my - ((my - focusPan.y) * z) / cur;
    focusZoom.set(a.id, { ...focusZoom.get(a.id), z, auto: false });
    layoutFocus();
  }
  function fitFocus() {
    const a = canvas.artboards.find((x) => x.id === focusedId());
    if (!a) return;
    focusZoom.delete(a.id);
    focusPan.id = null;
    layoutFocus();
  }

  function setMode(mode, id) {
    view.mode = mode;
    if (id) view.focus = id;
    if (mode === "focus" && !canvas.artboards.some((a) => a.id === view.focus)) view.focus = focusedId();
    saveView();
    render();
    applyCam();
    dockShown();
  }
  // The panel belongs to the screen on show (once its app has loaded).
  function dockShown(tries = 0) {
    const f = frames.get(focusedId());
    if (!f) return;
    try {
      const t = f.iframe.contentWindow.__uiTweaks;
      if (t && f.iframe.contentDocument.readyState !== "loading") { const r = t.attachPopup(window); if (pendingPick) pickWhenDrawn(f, t, pendingPick); pendingPick = null; lyrDraw(true); return r; }
    } catch {}
    if (tries < 40) setTimeout(() => f === frames.get(focusedId()) && dockShown(tries + 1), 150);
  }
  // Double-clicking a screen on the canvas opens it with the layer under the pointer selected, as Dessn
  // dives into a frame: the point is picked once the app has drawn (it may still be rendering when it loads).
  var pendingPick = null;
  if (EMBED) { const p = (new URLSearchParams(location.search).get("pick") || "").split(",").map(Number); if (p.length === 2 && p.every(isFinite)) pendingPick = p; }
  function pickWhenDrawn(f, t, at, tries = 0) {
    if (f !== frames.get(focusedId())) return;
    let ok = false;
    try { ok = t.pickAt(at[0], at[1]); } catch {}
    if (!ok && tries < 12) setTimeout(() => pickWhenDrawn(f, t, at, tries + 1), 150);
  }
  function step(dir) {
    const list = canvas.artboards;
    const i = list.findIndex((a) => a.id === focusedId());
    view.focus = list[(i + dir + list.length) % list.length].id;
    select(view.focus);
    saveView();
    render();
    applyCam();
    dockShown();
  }

  // Jumps (zoom to fit, to a frame, ⌘+ ⌘−, the zoom menu) glide there as in Dessn; pinch, scroll and drag stay
  // direct. The point at the middle of the canvas travels in a straight line while the zoom eases evenly.
  let camAnim = 0, camGoal = null;
  function glideCam(to, ms = 300) {
    cancelAnimationFrame(camAnim);
    if (document.hidden || performance.now() < 1500 || matchMedia("(prefers-reduced-motion: reduce)").matches) { camGoal = null; cam = to; return applyCam(); }
    const from = { ...cam }, t0 = performance.now(), W = viewport.clientWidth / 2, H = viewport.clientHeight / 2;
    const c0 = { x: (W - from.x) / from.z, y: (H - from.y) / from.z }, c1 = { x: (W - to.x) / to.z, y: (H - to.y) / to.z };
    camGoal = to;
    const tick = (now) => {
      const k = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      const z = Math.exp(Math.log(from.z) + (Math.log(to.z) - Math.log(from.z)) * e);
      const cx = c0.x + (c1.x - c0.x) * e, cy = c0.y + (c1.y - c0.y) * e;
      cam = k < 1 ? { z, x: W - cx * z, y: H - cy * z } : to;
      applyCam();
      if (k < 1) camAnim = requestAnimationFrame(tick);
      else camGoal = null;
    };
    camAnim = requestAnimationFrame(tick);
  }
  const stopGlide = () => { if (camGoal) { cancelAnimationFrame(camAnim); camGoal = null; } };
  function zoomAt(z, mx, my, glide = true) {
    const base = camGoal || cam;
    z = Math.min(4, Math.max(0.05, z));
    const to = { x: mx - ((mx - base.x) * z) / base.z, y: my - ((my - base.y) * z) / base.z, z };
    if (glide) return glideCam(to, 200);
    cam = to;
    applyCam();
  }
  const center = () => [viewport.clientWidth / 2, viewport.clientHeight / 2];

  function bounds(list = canvas.artboards) {
    if (!list.length) return { x: 0, y: 0, w: 400, h: 400 };
    const rects = list.map((a) => { const [w, h] = size(a); return { x: a.x, y: a.y - 40, w, h: h + 40 }; });
    const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y));
    return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
  }
  function fitTo(list) {
    const b = bounds(list);
    const z = Math.min(1, (viewport.clientWidth - 80) / b.w, (viewport.clientHeight - 80) / b.h);
    glideCam({ z, x: (viewport.clientWidth - b.w * z) / 2 - b.x * z, y: (viewport.clientHeight - b.h * z) / 2 - b.y * z });
  }

  // Where the canvas sits on the page, kept until it changes size (measuring it on every pinch event forced a relayout).
  let vpRectC = null;
  new ResizeObserver(() => { vpRectC = null; }).observe(viewport);
  addEventListener("resize", () => { vpRectC = null; });
  const vpRect = () => vpRectC || (vpRectC = viewport.getBoundingClientRect());
  // Trackpad: two fingers pan, pinch (or ⌘/Ctrl + scroll) zooms at the pointer.
  function onWheel(e) {
    e.preventDefault();
    stopGlide();
    if (isFocus()) {
      if (e.ctrlKey || e.metaKey) {
        const r = viewport.getBoundingClientRect();
        const a = canvas.artboards.find((x) => x.id === focusedId());
        // Trackpads send small deltas, mouse wheels big ones: cap a step so one notch is a gentle zoom.
        return a && zoomFocus(zoomOf(a) * Math.exp(-Math.max(-25, Math.min(25, e.deltaY)) * 0.01), e.clientX - r.left, e.clientY - r.top);
      }
      focusPan.x -= e.deltaX;
      focusPan.y -= e.deltaY;
      return layoutFocus();
    }
    if (e.ctrlKey || e.metaKey) {
      const r = vpRect();
      zoomAt(cam.z * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top, false);
    } else {
      cam = { ...cam, x: cam.x - e.deltaX, y: cam.y - e.deltaY };
      applyCam();
    }
  }
  viewport.addEventListener("wheel", onWheel, { passive: false });

  // Drag the empty canvas (or anything, while Space or ✋ is on) to pan.
  let hand = false;
  function setHand(on) {
    hand = on;
    viewport.classList.toggle("hand", on || false);
  }
  viewport.addEventListener("pointerdown", (e) => {
    const onEmpty = e.target === viewport || e.target === world || e.target.classList.contains("shield") || e.target.classList.contains("dots") || e.target.classList.contains("cv-layer") || e.target.classList.contains("cv-sections");
    stopGlide();
    if (!onEmpty) return;
    // On the canvas, dragging empty space draws a selection box (pan with Space, H or the trackpad).
    if (isCanvas() && !hand && e.button === 0) return cvMarquee(e);
    if (onEmpty && isCanvas()) cvSelect(null);
    if (!hand && !false && !isFocus()) select(null);
    const start = { x: e.clientX, y: e.clientY, cx: isFocus() ? focusPan.x : cam.x, cy: isFocus() ? focusPan.y : cam.y };
    viewport.setPointerCapture(e.pointerId);
    viewport.classList.add("panning");
    const move = (ev) => {
      if (isFocus()) {
        focusPan.x = start.cx + ev.clientX - start.x;
        focusPan.y = start.cy + ev.clientY - start.y;
        return layoutFocus();
      }
      cam = { ...cam, x: start.cx + ev.clientX - start.x, y: start.cy + ev.clientY - start.y };
      applyCam();
    };
    const up = () => { viewport.classList.remove("panning"); viewport.removeEventListener("pointermove", move); viewport.removeEventListener("pointerup", up); };
    viewport.addEventListener("pointermove", move);
    viewport.addEventListener("pointerup", up);
  });
  addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (e.code === "Space" && !e.repeat) { e.preventDefault(); setHand(true); }
    const shown = canvas.artboards.find((x) => x.id === focusedId());
    if ((e.metaKey || e.ctrlKey) && (e.key === "=" || e.key === "+")) { e.preventDefault(); isFocus() ? shown && zoomFocus(zoomOf(shown) * 1.25) : zoomAt(cam.z * 1.25, ...center()); }
    if ((e.metaKey || e.ctrlKey) && e.key === "-") { e.preventDefault(); isFocus() ? shown && zoomFocus(zoomOf(shown) / 1.25) : zoomAt(cam.z / 1.25, ...center()); }
    if (e.shiftKey && e.code === "Digit1") isFocus() ? fitFocus() : fitCanvas();
    if (e.shiftKey && e.code === "Digit0") isFocus() ? zoomFocus(1) : zoomAt(1, ...center());
    if (isFocus() && e.key === "ArrowLeft") step(-1);
    if (isFocus() && e.key === "ArrowRight") step(1);
    // (On the canvas, Delete removes a selected variation; screens are removed with 🗑 in the top bar.)
  });

  // The app's frames forward pinch-zoom and Space to the canvas (the overlay calls these).
  window.__studio = {
    // A layer was selected on the screen: the Layers tree opens down to it.
    layerPicked(frame, el) { const f = frames.get(focusedId()); if (f && f.iframe === frame) lyrDraw(true); },
    // Every state of a component (a states page Claude built): each state becomes a screen, in a row under the
    // others, named "Component · state", opened with __state=<state>. Once per page.
    addStates({ id, name, url, states, missing }) {
      if (!id || !url || !states || !states.length || canvas.artboards.some((a) => a.statesAsk === id)) return;
      const base = current() || canvas.artboards[0] || {};
      const device = base.device || "i16";
      const bottom = canvas.artboards.length ? Math.max(...canvas.artboards.map((a) => a.y + size(a)[1])) + 240 : 0;
      const left = canvas.artboards.length ? Math.min(...canvas.artboards.map((a) => a.x)) : 0;
      let x = left;
      for (const st of states) {
        const a = { id: newId(), name: name + " · " + st.name, device, url: url + (url.includes("?") ? "&" : "?") + "__state=" + encodeURIComponent(st.name), x, y: bottom, group: "states:" + name, state: st.name, stateGroup: st.group || "States", statesAsk: id };
        canvas.artboards.push(a);
        x += size(a)[0] + 80;
      }
      save();
      render();
      note("Added " + states.length + " states of " + name + " to your screens" + (missing && missing.length ? ". Missing in the code: " + missing.join(", ") : "") + ".");
    },
    removeStates(id) {
      const before = canvas.artboards.length;
      canvas.artboards = canvas.artboards.filter((a) => a.statesAsk !== id);
      if (canvas.artboards.length !== before) { save(); render(); }
    },
    // The flow map's pictures: the screen on show, sketched as it is now, under its step key (URL | heading).
    flowShot(key) {
      if (flowShots.has(key)) return;
      const a = current(), f = a && frames.get(a.id);
      if (!f) return;
      const [w, h] = size(a);
      setTimeout(() => { const url = sketch(f, w, h); if (url) flowShots.set(key, url); }, 0);
    },
    wheel(e, frame) {
      const r = viewport.getBoundingClientRect(), f = frame.getBoundingClientRect();
      const scale = f.width / frame.offsetWidth;
      onWheel({ preventDefault() {}, ctrlKey: e.ctrlKey, metaKey: e.metaKey, deltaX: e.deltaX, deltaY: e.deltaY, clientX: f.left + e.clientX * scale, clientY: f.top + e.clientY * scale });
      void r;
    },
    hand: setHand,
    // The design skills installed in Claude Code (a screen's panel passes them on), for the board's picker.
    designSkills(list) { exSkills = list || []; if (ex.req) drawExSkills(); },
    // The panel's Explore: open the board for an element, with its first variations request.
    explore(req) {
      const a = current();
      const fresh = { id: req.askId, instruction: req.instruction || "", status: "waiting" };
      // The same element on the same screen again: carry on in its exploration, with the new batch added.
      const earlier = loadExplorations().find((x) => x.selector === req.selector && x.url === req.url);
      if (earlier) {
        openExploration({ ...earlier, snapshot: req.snapshot || earlier.snapshot, context: req.context || earlier.context, element: req.element || earlier.element, size: a ? size(a) : earlier.size, asks: [...(earlier.asks || []), ...(req.askId ? [fresh] : [])] });
      } else {
        const { askId, ...rest } = req;
        openExploration({ ...rest, sid: "x" + Date.now().toString(36), size: a ? size(a) : [393, 852], asks: askId ? [fresh] : [] });
      }
      saveExploration();
    },
    // Inspect / Interact, for the panel's keys (V, C) and its ⌖ button.
    mode: () => view.vsMode || "interact",
    setMode: (m) => setVsMode(m === "interact" ? "interact" : "inspect"),
    // The command palette lists and opens screens.
    screens() {
      return canvas.artboards.map((a) => ({ id: a.id, name: a.name || a.url, shown: a.id === focusedId() }));
    },
    show(id) {
      select(id);
      setMode("focus", id);
    },
    // A frame's overlay asks this when it loads (also after a reload): the screen on show holds the panel.
    isShown(frame) {
      const f = frames.get(focusedId());
      return !!f && f.iframe === frame;
    },
    focus(frame) {
      const a = canvas.artboards.find((x) => frames.get(x.id) && frames.get(x.id).iframe === frame);
      if (a && selected !== a.id) select(a.id, false);
    },
  };

  // ---------- artboards ----------
  const frames = new Map(); // id -> { el, head, frame, iframe, layer, url }
  let selected = null;
  function size(a) {
    const d = BY_ID[a.device] || BY_ID.i16;
    const [w, h] = a.turned ? [d[3], d[2]] : [d[2], d[3]];
    return a.w ? [a.w, h] : [w, h]; // the width slider overrides the device's width
  }
  const isFocus = () => view.mode === "focus";
  const focusedId = () => (canvas.artboards.some((a) => a.id === view.focus) ? view.focus : (canvas.artboards.find((a) => a.id === selected) || canvas.artboards[0] || {}).id);
  const newId = () => "a" + Math.random().toString(36).slice(2, 8);

  // Only the Duo's fold is drawn; simulated status bars and notches clip the app's own header.
  function fold(a) {
    const d = BY_ID[a.device];
    if (!d || d[4] !== "fold") return "";
    return '<div class="fold" style="' + (a.turned ? "left:0;right:0;top:50%;bottom:auto;width:auto;height:2px;transform:translateY(-50%)" : "") + '"></div>';
  }
  function overlays(w) {
    let html = "";
    const g = guides();
    if (g.cols) {
      // Auto: 4 columns on phones, 8 on tablets, 12 on desktops, with margins and gutters to match.
      const [auto, margin, gutter] = w < 600 ? [4, 16, 16] : w < 1024 ? [8, 24, 24] : [12, 32, 24];
      const n = g.cols === "auto" ? auto : g.cols;
      html += '<div class="grid-cols" style="padding:0 ' + margin + "px;gap:" + gutter + 'px">' + "<div></div>".repeat(n) + "</div>";
    }
    if (g.base) html += '<div class="baseline" style="background-size:100% ' + g.base + 'px;background-image:repeating-linear-gradient(to bottom, rgba(13,153,255,.22) 0 1px, transparent 1px ' + g.base + 'px)"></div>';
    return html;
  }

  function makeFrame(a, isPrimary) {
    const el = document.createElement("div");
    el.className = "ab";
    el.innerHTML = '<div class="ab-head"></div><div class="vs-label"></div><div class="ab-frame"><iframe title="Artboard"></iframe><div class="ab-layer"></div></div>';
    const f = { el, head: el.querySelector(".ab-head"), frame: el.querySelector(".ab-frame"), iframe: el.querySelector("iframe"), layer: el.querySelector(".ab-layer"), url: null };
    if (isPrimary) f.iframe.dataset.primary = "1";
    world.append(el);
    return f;
  }

  function head(a, f) {
    const [w, h] = size(a);
    f.head.innerHTML = '<span class="name" title="Double-click to rename">' + esc(a.name || "Artboard") + '</span><span class="url" title="Double-click to change the screen (URL)">' + esc(a.url) + "</span><span>" + w + "×" + h + '</span><span class="tools"><select class="dev" title="Device">' + options(a.device) + '</select><button class="turn" title="Rotate">⟲</button><button class="dup" title="Duplicate">⧉</button><button class="del" title="Remove">✕</button></span>';
    const edit = (cls, key) => f.head.querySelector(cls).addEventListener("dblclick", (e) => {
      e.stopPropagation();
      const input = document.createElement("input");
      input.value = a[key] || "";
      input.size = Math.max(8, input.value.length);
      e.target.replaceWith(input);
      input.focus();
      input.select();
      const done = (keep) => {
        if (keep && input.value.trim()) {
          a[key] = key === "url" && !input.value.trim().startsWith("/") ? "/" + input.value.trim() : input.value.trim();
          save();
        }
        render();
      };
      input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") done(true); if (ev.key === "Escape") done(false); ev.stopPropagation(); });
      input.addEventListener("blur", () => done(true));
    });
    edit(".name", "name");
    edit(".url", "url");
    f.head.querySelector("span:nth-child(3)").title = "Double-click to focus this screen";
    f.head.querySelector("span:nth-child(3)").addEventListener("dblclick", (e) => { e.stopPropagation(); setMode("focus", a.id); });
    f.head.querySelector(".dev").addEventListener("change", (e) => { a.device = e.target.value; a.turned = false; save(); render(); });
    f.head.querySelector(".turn").addEventListener("click", () => { a.turned = !a.turned; save(); render(); });
    f.head.querySelector(".dup").addEventListener("click", () => duplicate(a));
    f.head.querySelector(".del").addEventListener("click", () => removeArtboard(a.id));
    for (const c of f.head.querySelectorAll("select, button")) c.addEventListener("pointerdown", (e) => e.stopPropagation());
    // Drag the header to move the artboard (snaps to 8px).
    f.head.onpointerdown = (e) => {
      if (e.target.tagName === "INPUT") return;
      select(a.id);
      const start = { x: e.clientX, y: e.clientY, ax: a.x, ay: a.y };
      f.head.setPointerCapture(e.pointerId);
      const move = (ev) => {
        a.x = Math.round((start.ax + (ev.clientX - start.x) / cam.z) / 8) * 8;
        a.y = Math.round((start.ay + (ev.clientY - start.y) / cam.z) / 8) * 8;
        f.el.style.left = a.x + "px";
        f.el.style.top = a.y + "px";
        drawMinimap();
      };
      const up = () => { f.head.removeEventListener("pointermove", move); f.head.removeEventListener("pointerup", up); save(); };
      f.head.addEventListener("pointermove", move);
      f.head.addEventListener("pointerup", up);
    };
  }

  function render() {
    // Drop frames whose artboard is gone; keep the rest running (no reload).
    const ids = new Set(canvas.artboards.map((a) => a.id));
    for (const [id, f] of frames) if (!ids.has(id)) { f.el.remove(); frames.delete(id); }
    const shown = focusedId();
    canvas.artboards.forEach((a, i) => {
      if (!a.id) a.id = newId();
      let f = frames.get(a.id);
      // The screen on show first holds the panel.
      if (!f) { f = makeFrame(a, a.id === shown && ![...frames.values()].some((x) => x.iframe.dataset.primary)); frames.set(a.id, f); }
      const [w, h] = size(a);
      Object.assign(f.el.style, { left: a.x + "px", top: a.y + "px" });
      Object.assign(f.frame.style, { width: w + "px", height: h + "px" });
      f.el.classList.toggle("selected", a.id === selected);
      // A screen loads the first time it's shown, then stays loaded so switching back is instant.
      if (a.id === shown) f.seen = true;
      if (f.seen && f.url !== a.url) { f.url = a.url; f.iframe.src = a.url; }
      f.layer.innerHTML = overlays(w) + fold(a);
      head(a, f);
    });
    const focus = isFocus(), fid = focusedId();
    // On the canvas the live screens step aside: it shows pictures (drawCanvas), and a double-click goes live.
    for (const [id, f] of frames) f.el.classList.toggle("hidden", !focus || id !== fid);
    viewport.classList.toggle("focus", focus);
    const a = canvas.artboards.find((x) => x.id === fid);
    $(".focus-pick").innerHTML = canvas.artboards.map((x) => '<option value="' + esc(x.id) + '"' + (x.id === fid ? " selected" : "") + ">" + esc(x.name || x.url) + "</option>").join("");
    $(".focus-pick").title = a ? a.url : "";
    $(".focus-device").innerHTML = options(a && a.device);
    if (a) { $(".width-slider").value = String(size(a)[0]); fillSlider(); }
    $(".pages-toggle").classList.toggle("on", !!view.pages);
    // The Screens list on the left already names every screen: the picker only when it's closed.
    $(".focus-pick").hidden = !!view.pages;
    drawGuidesButton();
    $(".pages").hidden = !view.pages;
    // Comparing: the other version's screens on the right, as this one's are on the left.
    try {
      const vsKey = view.pages && versusOn() ? versus.ref : "";
      if (vsKey !== render.vsKey) { render.vsKey = vsKey; loadVsPages(); }
    } catch {} // the first render runs before the comparison code is set up
    saveView();
    drawMinimap();
    dockPanel();
    // The canvas's own cards; the comparison and Widths frames belong to the focus view.
    // (A render during start-up can come before these are set up; the next one draws them.)
    try {
      if (!focus) { viewport.classList.remove("versus", "widths"); vs.el.classList.add("hidden"); }
      drawCanvas();
    } catch {}
  }

  // If the frame that held the panel went away, let the first artboard take it.
  function dockPanel() {
    const root = document.getElementById("ui-tweaks-root");
    if (root.querySelector(".panel")) return;
    const first = frames.get(focusedId());
    try { first && first.iframe.contentWindow.__uiTweaks && first.iframe.contentWindow.__uiTweaks.attachPopup(window); } catch {}
  }

  function select(id, focus = false) {
    selected = id;
    for (const [aid, f] of frames) f.el.classList.toggle("selected", aid === id);
    drawMinimap();
    if (focus && id) fitTo(canvas.artboards.filter((a) => a.id === id));
  }

  function place(w) {
    // To the right of everything, top-aligned with the first artboard.
    const b = canvas.artboards.length ? bounds() : { x: 0, y: 40, w: -80 };
    return { x: Math.round((b.x + b.w + 80) / 8) * 8, y: canvas.artboards.length ? canvas.artboards[0].y : 0 };
  }
  function addArtboard(partial) {
    const base = canvas.artboards.find((a) => a.id === selected) || canvas.artboards[canvas.artboards.length - 1];
    const a = { id: newId(), name: partial.name || "Artboard", device: partial.device || (base && base.device) || "i16", url: partial.url || (base && base.url) || "/", ...place() };
    canvas.artboards.push(a);
    save();
    render();
    select(a.id);
    return a;
  }
  function duplicate(a) {
    const [w] = size(a);
    const copy = { ...a, id: newId(), name: a.name + " copy", x: a.x + w + 80 };
    canvas.artboards.push(copy);
    save();
    render();
    select(copy.id);
  }
  function removeArtboard(id) {
    if (canvas.artboards.length <= 1) return note("Keep at least one artboard.");
    canvas.artboards = canvas.artboards.filter((a) => a.id !== id);
    if (selected === id) selected = null;
    save();
    render();
  }

  function drawMinimap() {
    if (typeof isCanvas !== "function" || !isCanvas() || !cv.layer) return;
    // Far out, the size labels would run into each other: names only.
    cv.layer.classList.toggle("cv-far", cam.z < 0.25);
    drawLinks();
  }

  // ---------- pages ----------
  // The app's routes, with ways to add them as screens. Routes with parameters ask for values.
  const FIND_SCREENS = "Find the screens of this app and set them up for the UI tweak kit's studio. " +
    "1) Find every distinct screen, and the states worth designing for each (empty, loading, error, signed out, a long list…). " +
    "2) If screens or states can't be reached by URL, add a small development-only hook: ?screen=<name> opens a screen, and ?fixture=<name> loads a named, made-up data state instead of the saved one and never writes it back; both are ignored outside development (e.g. behind import.meta.env.DEV). In development, also keep ?screen= in the URL in step as people move between screens (history.replaceState), so the studio can follow the screen you're on. Keep it to one small new file plus the few lines where the app picks its first screen and loads its state, and don't change what users see. " +
    '3) Write .ui-tweaks/canvas.json as {"version":1,"artboards":[{"id":"a1","name":"Home","device":"i16","url":"/","x":0,"y":0}, …],"notes":[],"arrows":[]}: one artboard per screen or state, named like "Wallet · verified", keeping the artboards already there.';
  const fillParams = (p) => {
    let cancelled = false;
    const out = p.replace(/\\[\\.\\.\\.(\\w+)\\]|\\[\\[\\.\\.\\.(\\w+)\\]\\]|\\[(\\w+)\\]|:(\\w+)\\??|\\$(\\w+)|\\*/g, (m, a, b, c, d, e) => {
      if (cancelled) return m;
      const v = prompt("Value for " + (a || b || c || d || e || "the rest of the path") + " in " + p, "");
      if (v === null) cancelled = true;
      return v === null ? m : v.replace(/^\\/+/, "");
    });
    return cancelled ? null : out;
  };
  // ---------- Threads: what you've asked Claude, as Dessn lists them ----------
  const th = { asks: [], all: false, open: null };
  const thAgo = (t) => { const s = Math.round((Date.now() - +t) / 1000); return !+t ? "" : s < 60 ? "now" : s < 3600 ? Math.round(s / 60) + "m" : s < 86400 ? Math.round(s / 3600) + "h" : Math.round(s / 86400) + "d"; };
  const TH_KIND = { variations: "Variations", states: "All the states", edit: "Change", concept: "New screen" };
  function threadTitle(a) {
    const first = (a.instruction || "").split("\\n")[0].trim();
    if (first.startsWith("Find the screens")) return "Find screens";
    if (first.startsWith("Apply these tweaks")) return "Build hand edits";
    if (first.startsWith("Fix these findings")) return "Fix check findings";
    return first || TH_KIND[a.kind] || "Ask";
  }
  function threadWhere(a) {
    if (a.dir) {
      // Asked on a copy: that copy, or say it's gone (its page is the copy's, not your app's).
      const copy = cv.copies.find((c) => c.dir === a.dir);
      return copy ? { item: copy, label: copy.name } : { item: null, label: "On a copy that's since been deleted" };
    }
    const page = (a.page || "").trim();
    const screen = page && canvas.artboards.find((x) => x.url === page);
    return screen ? { item: screen, label: screen.name } : { item: null, label: page || "" };
  }
  function threadsHtml() {
    const list = th.all ? th.asks : th.asks.slice(0, 5);
    const busy = th.asks.filter((a) => a.status === "waiting" || a.status === "running").length;
    return '<h4 class="th-h">Threads <span>' + (busy ? busy + " working" : th.asks.length || "") + '</span><button class="th-add" title="New thread: ask Claude about the project (⌘↵ with nothing selected)" aria-label="New thread"></button></h4>' + '<div class="pg-list th-list">' +
      (th.asks.length ? "" : '<button class="th-more th-empty">Ask Claude about this project…</button>') +
      list.map((a) => '<button class="pg-route th-row" data-thread="' + esc(a.id) + '" title="' + esc((a.instruction || "").slice(0, 300)) + '"><i class="th-dot th-s-' + esc(a.status || "") + '"></i><span class="name">' + esc(threadTitle(a)) + '</span><span class="th-at">' + esc(a.status === "running" ? "working" : a.status === "waiting" ? "queued" : thAgo(a.at)) + "</span></button>").join("") +
      (th.asks.length > 5 ? '<button class="th-more">' + (th.all ? "Show fewer" : "Show all " + th.asks.length) + "</button>" : "") + "</div>";
  }
  // A thread's card, beside the sidebar: what was asked, what Claude did, where.
  function threadOpen(id, row, refresh) {
    const a = th.asks.find((x) => x.id === id);
    let pop = $(".th-pop");
    if (!pop) {
      pop = Object.assign(document.createElement("div"), { className: "th-pop" });
      document.body.append(pop);
      addEventListener("pointerdown", (e) => { if (!pop.hidden && !e.target.closest(".th-pop, .th-row")) pop.hidden = true; }, true);
      addEventListener("keydown", (e) => { if (e.key === "Escape") pop.hidden = true; });
    }
    if (!a || (!refresh && th.open === id && !pop.hidden)) { pop.hidden = true; th.open = null; return; }
    th.open = id;
    const where = threadWhere(a);
    const STATUS = { waiting: "Queued: Claude takes it next", running: "Claude is working", done: "Done", failed: "Didn't finish" };
    const variants = Array.isArray(a.variants) ? a.variants : [];
    const files = Array.isArray(a.files) ? a.files : [];
    pop.innerHTML = '<div class="th-head"><i class="th-dot th-s-' + esc(a.status || "") + '"></i><b>' + esc(STATUS[a.status] || a.status || "") + '</b><span>' + esc(a.at ? new Date(+a.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "") + '</span></div>' +
      '<div class="th-you"><h6>You asked</h6><p></p></div>' +
      (a.summary || a.error || variants.length ? '<div class="th-claude"><h6>Claude</h6><p class="th-sum"></p>' + (variants.length ? '<ul class="th-vars">' + variants.map((v) => "<li><b>" + esc(v.name || "") + "</b> " + esc(v.why || "") + "</li>").join("") + "</ul>" : "") + "</div>" : "") +
      (files.length ? '<div class="th-files">' + files.map((f) => "<code>" + esc(f) + "</code>").join("") + "</div>" : "") +
      (a.status === "running" ? '<div class="th-note">Claude has started on this, so it can’t be stopped from here. Stop it in the Claude Code session that’s running it.</div>' : "") +
      '<div class="th-foot">' + (a.status === "waiting" ? '<button class="th-cancel">Cancel</button>' : "") + (where.item ? '<button class="th-go">Go to ' + esc(where.label) + "</button>" : where.label ? '<span class="th-page">' + esc(where.label) + "</span>" : "") + '<button class="th-copy">Copy request</button></div>';
    // Requests the kit wrote for you carry data after their first line: show the sentence, not the data.
    const raw = a.instruction || TH_KIND[a.kind] || "";
    const made = threadTitle(a) !== raw.split("\\n")[0].trim();
    const said = made ? raw.split("\\n")[0].split("[{")[0].trim() : raw;
    pop.querySelector(".th-you p").textContent = said.slice(0, 1200) + (said.length > 1200 ? "…" : "");
    const sum = pop.querySelector(".th-sum");
    if (sum) sum.textContent = a.summary || a.error || "";
    const go = pop.querySelector(".th-go");
    if (go) go.addEventListener("click", () => { pop.hidden = true; cvSelect(where.item.id); cvFlyTo(where.item); });
    pop.querySelector(".th-copy").addEventListener("click", () => copyText(a.instruction || "", "Request copied."));
    const cancel = pop.querySelector(".th-cancel");
    if (cancel) cancel.addEventListener("click", async () => {
      cancel.disabled = true;
      try {
        const r = await fetch("/__ui-tweaks/ask/" + encodeURIComponent(a.id), { method: "DELETE" });
        if (!r.ok) throw new Error(r.statusText);
        pop.hidden = true;
        th.open = null;
        note("Cancelled: Claude won't pick it up.");
        loadPages();
      } catch (e) { cancel.disabled = false; note("Couldn't cancel: " + e.message); }
    });
    pop.hidden = false;
    if (refresh || !row) return;
    const r = row.getBoundingClientRect();
    pop.style.left = r.right + 10 + "px";
    pop.style.top = Math.max(8, Math.min(r.top - 8, innerHeight - pop.offsetHeight - 8)) + "px";
  }
  // New thread (Dessn's composer): ask Claude about the project rather than one frame. The selected
  // screen or copy comes along; @ points at others. Claude answers in the Claude Code session with the mod.
  function threadNew(anchor) {
    if ($(".th-pop")) $(".th-pop").hidden = true;
    th.open = null;
    let box = $(".th-new");
    if (!box) {
      box = Object.assign(document.createElement("div"), { className: "th-pop th-new" });
      document.body.append(box);
      addEventListener("pointerdown", (e) => { if (!box.hidden && !e.target.closest(".th-new, .th-add, .th-empty")) box.hidden = true; }, true);
    }
    const pickable = () => [...canvas.artboards, ...cv.copies];
    const label = (x) => x.name || x.url || "screen";
    const cur = cv.sel ? itemById(cv.sel) : null;
    const on = [];
    if (cur && pickable().includes(cur)) on.push(cur.id);
    box.innerHTML = '<div class="th-head"><b>New thread</b><span>Claude answers in Claude Code</span></div>' +
      '<div class="th-field"><div class="th-chips"></div><textarea rows="3" placeholder="Ask Claude about this project. Type @ to point at a screen."></textarea></div>' +
      '<div class="th-at-list" hidden></div>' +
      '<div class="th-foot"><span class="th-page">↵ send · ⇧↵ new line</span><button class="th-send th-go" disabled>Send</button></div>';
    const ta = box.querySelector("textarea"), chips = box.querySelector(".th-chips"), list = box.querySelector(".th-at-list"), go = box.querySelector(".th-send");
    let hits = [], hi = 0, q = null;
    const drawChips = () => {
      chips.innerHTML = on.map((id) => { const x = itemById(id); return x ? '<span class="th-chip" data-id="' + esc(id) + '">' + (cv.copies.includes(x) ? "Copy · " : "") + esc(label(x)) + '<button aria-label="Remove">×</button></span>' : ""; }).join("");
      chips.hidden = !on.length;
      for (const b of chips.querySelectorAll("button")) b.addEventListener("click", () => { on.splice(on.indexOf(b.parentNode.dataset.id), 1); drawChips(); ta.focus(); });
    };
    const drawList = () => {
      list.hidden = !hits.length;
      list.innerHTML = hits.map((x, i) => '<button class="' + (i === hi ? "on" : "") + '" data-id="' + esc(x.id) + '"><b>' + esc(label(x)) + "</b><span>" + esc(cv.copies.includes(x) ? "copy · " + (x.branch || "") : (x.url || "/")) + "</span></button>").join("");
      for (const b of list.querySelectorAll("button")) b.addEventListener("pointerdown", (e) => { e.preventDefault(); pick(itemById(b.dataset.id)); });
    };
    const mention = () => {
      const before = ta.value.slice(0, ta.selectionStart);
      const m = before.match(/(^|[ \\n])@([^@\\n]{0,30})$/);
      q = m ? m[2] : null;
      hits = q === null ? [] : pickable().filter((x) => label(x).toLowerCase().includes(q.toLowerCase().trim())).slice(0, 6);
      hi = 0;
      drawList();
    };
    const pick = (x) => {
      if (!x) return;
      const at = ta.selectionStart, start = at - q.length - 1;
      ta.value = ta.value.slice(0, start) + "@" + label(x) + " " + ta.value.slice(at);
      ta.selectionStart = ta.selectionEnd = start + label(x).length + 2;
      if (!on.includes(x.id)) on.push(x.id);
      hits = []; drawList(); drawChips(); ta.focus();
    };
    const send = async () => {
      const text = ta.value.trim();
      if (!text) return;
      go.disabled = true;
      const items = on.map(itemById).filter(Boolean);
      const copy = items.find((x) => cv.copies.includes(x));
      const about = items.filter((x) => x !== copy).map((x) => "“" + label(x) + "” (" + (x.url || "/") + ")");
      const instruction = text + (about.length ? "\\n\\nScreens this is about, as they’re named on the studio canvas: " + about.join("; ") + "." : "");
      try {
        const body = copy ? { kind: "edit", instruction, dir: copy.dir, page: { url: copy.path } } : { kind: "edit", instruction, page: { url: (items[0] && items[0].url) || "/" } };
        const out = await cpCall("POST", "/__ui-tweaks/ask", body);
        box.hidden = true;
        note("Sent to Claude" + (copy ? " (on " + label(copy) + ")" : "") + ". It’s under Threads.");
        await loadPages();
        const id = out && out.ask && out.ask.id;
        const row = id && document.querySelector('.th-row[data-thread="' + CSS.escape(id) + '"]');
        if (row) threadOpen(id, row);
      } catch (e) { go.disabled = false; note("Couldn't ask Claude: " + e.message); }
    };
    ta.addEventListener("input", () => { go.disabled = !ta.value.trim(); mention(); });
    ta.addEventListener("click", mention);
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); hi = (hi + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; return drawList(); }
      if (hits.length && (e.key === "Enter" || e.key === "Tab")) { e.preventDefault(); return pick(hits[hi]); }
      if (e.key === "Escape") { e.preventDefault(); if (hits.length) { hits = []; return drawList(); } box.hidden = true; return; }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    });
    go.addEventListener("click", send);
    drawChips();
    box.hidden = false;
    const r = (anchor || $(".pages .th-h") || $(".pages") || document.body).getBoundingClientRect();
    box.style.left = (anchor || $(".pages .th-h") ? r.right + 10 : Math.max(8, innerWidth / 2 - 170)) + "px";
    box.style.top = Math.max(8, Math.min(r.top - 8, innerHeight - box.offsetHeight - 8)) + "px";
    ta.focus();
  }
  // ---------- Layers: the screen's tree in the left panel, as in Dessn ----------
  // Click a row to select the layer (the Design panel follows), hover to find it on the screen, ▸ to open it.
  // Selecting on the screen opens the tree down to that layer. Components show by name, in purple.
  const lyr = { open: new WeakSet(), closed: new WeakSet(), rows: [], doc: null, mo: null, t: 0, retry: 0 };
  function lyrApi() {
    const f = frames.get(focusedId());
    try { const t = f.iframe.contentWindow.__uiTweaks, doc = f.iframe.contentDocument; if (t && t.layerInfo && doc && doc.body) return { f, t, doc }; } catch {}
    return { f };
  }
  function lyrDraw(reveal) {
    const pages = $(".pages:not(.vs-pages)");
    if (!pages) return;
    pages.classList.toggle("lt-layers", view.leftTab === "layers");
    for (const b of document.querySelectorAll(".lyr-tabs button")) b.classList.toggle("on", b.dataset.lt === view.leftTab);
    if (isCanvas() || view.leftTab !== "layers" || !view.pages) return;
    const box = $(".lyr-body");
    const { f, t, doc } = lyrApi();
    clearTimeout(lyr.retry);
    if (!t) { box.innerHTML = '<div class="pages-empty">Layers show once the screen has loaded.</div>'; lyr.retry = setTimeout(lyrDraw, 400); return; }
    if (f && !f.lyrHooked) { f.lyrHooked = true; f.iframe.addEventListener("load", () => setTimeout(lyrDraw, 300)); }
    if (lyr.doc !== doc) {
      if (lyr.mo) lyr.mo.disconnect();
      lyr.doc = doc;
      lyr.mo = new MutationObserver((recs) => { if (recs.every((r) => t.isOwn(r.target))) return; clearTimeout(lyr.t); lyr.t = setTimeout(lyrDraw, 300); });
      lyr.mo.observe(doc.body, { childList: true, subtree: true });
    }
    const sel = t.selected && doc.contains(t.selected) ? t.selected : null;
    if (sel && reveal) for (let n = sel.parentElement; n && n !== doc.body; n = n.parentElement) { lyr.open.add(n); lyr.closed.delete(n); }
    const shown = (n) => !t.isOwn(n) && !/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|BR)$/.test(n.tagName) && n.getClientRects().length > 0;
    const isOpen = (n, d, solo) => !lyr.closed.has(n) && (lyr.open.has(n) || d < 3 || solo); // wrapper chains open through
    const frag = document.createDocumentFragment();
    lyr.rows = [];
    let selRow = null;
    const walk = (n, d, solo) => {
      if (lyr.rows.length > 800) return;
      const kids = n.tagName.toLowerCase() === "svg" ? [] : [...n.children].filter(shown); // an icon is one layer
      const info = t.layerInfo(n), open = kids.length && isOpen(n, d, solo || kids.length === 1);
      const row = document.createElement("button");
      row.className = "lyr-row" + (n === sel ? " on" : "") + (info.comp ? " comp" : "") + (open ? " open" : "");
      row.dataset.i = lyr.rows.length;
      row.style.paddingLeft = 6 + d * 12 + "px";
      row.innerHTML = '<span class="lc">' + (kids.length ? '<svg viewBox="0 0 10 10"><path d="M3.5 2l3 3-3 3"/></svg>' : "") + '</span><span class="li">' + (info.comp ? "◇" : esc(info.icon || "#")) + '</span><span class="ln"></span><span class="lt"></span>' + (info.changed ? '<span class="ld" title="Has changes"></span>' : "");
      row.querySelector(".ln").textContent = info.name;
      row.querySelector(".lt").textContent = info.text || "";
      row.title = info.name + (info.text ? " · " + info.text : "");
      lyr.rows.push(n);
      if (n === sel) selRow = row;
      frag.append(row);
      if (open) for (const k of kids) walk(k, d + 1, kids.length === 1);
    };
    for (const k of [...doc.body.children].filter(shown)) walk(k, 0, true);
    box.replaceChildren(frag);
    if (!lyr.rows.length) box.innerHTML = '<div class="pages-empty">Nothing on this screen yet.</div>';
    if (selRow && reveal) selRow.scrollIntoView({ block: "nearest" });
  }
  function lyrSetup() {
    const box = $(".lyr-body");
    if (!box || box.dataset.ready) return;
    box.dataset.ready = "1";
    const nodeOf = (e) => { const r = e.target.closest(".lyr-row"); return r ? lyr.rows[+r.dataset.i] : null; };
    // Drag a row onto a sibling's row to reorder them (a line shows where it lands; other rows refuse).
    let drag = null, justDragged = false;
    box.addEventListener("pointerdown", (e) => {
      const n = nodeOf(e);
      if (!n || e.button !== 0 || e.target.closest(".lc")) return;
      drag = { n, x: e.clientX, y: e.clientY, on: false, to: null, after: false };
    });
    addEventListener("pointermove", (e) => {
      if (!drag) return;
      if (!drag.on && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) return;
      if (!drag.on) { drag.on = true; box.classList.add("lyr-dragging"); const r = box.querySelector('.lyr-row[data-i="' + lyr.rows.indexOf(drag.n) + '"]'); if (r) r.classList.add("lyr-src"); }
      let line = box.querySelector(".lyr-line");
      if (!line) box.append((line = Object.assign(document.createElement("div"), { className: "lyr-line" })));
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest(".lyr-row");
      const tgt = row && box.contains(row) ? lyr.rows[+row.dataset.i] : null;
      drag.to = tgt && tgt !== drag.n && tgt.parentElement === drag.n.parentElement ? tgt : null;
      line.hidden = !drag.to;
      if (!drag.to) return;
      const rr = row.getBoundingClientRect(), br = box.getBoundingClientRect();
      drag.after = e.clientY > rr.top + rr.height / 2;
      Object.assign(line.style, { top: (drag.after ? rr.bottom : rr.top) - br.top - 1 + "px", left: parseFloat(row.style.paddingLeft) + 18 + "px" });
    });
    addEventListener("pointerup", () => {
      if (!drag) return;
      const d = drag;
      drag = null;
      box.classList.remove("lyr-dragging");
      box.querySelector(".lyr-line")?.remove();
      for (const r of box.querySelectorAll(".lyr-src")) r.classList.remove("lyr-src");
      if (!d.on) return;
      justDragged = true;
      setTimeout(() => (justDragged = false), 0);
      const { t } = lyrApi();
      if (d.to && t && t.moveLayer(d.n, d.to, d.after)) { note("Moved. Undo in the Design panel puts it back; Build puts it in the code."); lyrDraw(true); }
    });
    box.addEventListener("click", (e) => {
      const n = nodeOf(e), { t } = lyrApi();
      if (!n || !t || justDragged) return;
      const lc = e.target.closest(".lc");
      if (lc && lc.firstChild) {
        const was = lc.parentElement.classList.contains("open");
        if (was) { lyr.closed.add(n); lyr.open.delete(n); } else { lyr.open.add(n); lyr.closed.delete(n); }
        return lyrDraw();
      }
      if ((view.vsMode || "interact") === "interact") setVsMode("inspect");
      t.selectEl(n);
    });
    box.addEventListener("mouseover", (e) => { const n = nodeOf(e), { t } = lyrApi(); if (t) t.hoverEl(n); });
    box.addEventListener("mouseleave", () => { const { t } = lyrApi(); if (t) t.hoverEl(null); });
    for (const b of document.querySelectorAll(".lyr-tabs button")) b.addEventListener("click", () => { view.leftTab = b.dataset.lt; saveView(); lyrDraw(true); loadPages(); });
  }
  async function loadPages() {
    lyrSetup();
    lyrDraw(true);
    if (!view.pages && !isCanvas()) return;
    const box = $(".pages .pg-body");
    let data = { routes: [], pending: [] }, asks = [];
    try {
      [data, { asks = [] }] = await Promise.all([fetch("/__ui-tweaks/routes").then((r) => r.json()), fetch("/__ui-tweaks/status", { cache: "no-store" }).then((r) => r.json())]);
    } catch {}
    // The latest Find screens request: running ones block another, a finished one shows what it did.
    const find = asks.filter((a) => (a.instruction || "").startsWith(FIND_SCREENS.slice(0, 40))).sort((x, y) => (y.at || 0) - (x.at || 0))[0];
    const finding = find && (find.status === "waiting" || find.status === "running");
    clearTimeout(loadPages.t);
    if (finding) loadPages.t = setTimeout(loadPages, 2000);
    // Threads (Dessn's list under "This file"): every ask, newest first; it refreshes while one is working.
    th.asks = asks.slice().sort((x, y) => (+y.at || 0) - (+x.at || 0));
    // A thread that was working and has finished: say so, as Dessn does.
    const was = th.status;
    th.status = new Map(th.asks.map((a) => [a.id, a.status]));
    if (was) for (const a of th.asks) {
      const before = was.get(a.id);
      if ((before === "waiting" || before === "running") && (a.status === "done" || a.status === "failed")) {
        note((a.status === "done" ? "Claude finished: " : "Claude couldn't finish: ") + "“" + threadTitle(a).slice(0, 60) + "”", { label: "Show", run: () => { const row = document.querySelector('.th-row[data-thread="' + CSS.escape(a.id) + '"]'); if (row) threadOpen(a.id, row); } });
      }
    }
    if (th.open && $(".th-pop") && !$(".th-pop").hidden) setTimeout(() => threadOpen(th.open, null, true), 0); // the open card follows along, where it is
    if (!finding && th.asks.some((a) => a.status === "waiting" || a.status === "running")) loadPages.t = setTimeout(loadPages, 3000);
    const fid = focusedId();
    const screens = canvas.artboards;
    const have = new Set(canvas.artboards.map((a) => (a.url || "/").split(/[?#]/)[0]));
    const fresh = data.routes.filter((r) => !r.params && !have.has(r.path));
    const needValues = data.routes.filter((r) => r.params).length;
    box.innerHTML = '<div class="pages-actions"><button class="pg-all primary"' + (fresh.length ? "" : " disabled") + ">" + (fresh.length ? "Add all " + fresh.length + " routes" : "All routes added") + '</button><button class="pg-find"' + (finding ? " disabled" : "") + ' title="For apps that switch screens without URLs: Claude adds a dev-only ?screen= / ?fixture= hook and adds every screen and state to the Screens list (needs the ui-tweaks mod in an open Claude Code session)">' + (finding ? (find.status === "running" ? "Claude is finding screens…" : "Waiting for Claude Code…") : "Find screens with Claude") + "</button>" +
      // A run that changed nothing but says why (older ones were filed as failed) reads as its summary.
      (find && !finding ? (() => { const bad = find.status === "failed" && !(find.summary && !find.needs); return '<div class="pg-last' + (bad ? " err" : "") + '" title="' + esc(find.summary || find.error || "") + '">' + esc("Last run: " + (bad ? find.needs || find.error || "didn't finish" : find.summary || "done")) + "</div>"; })() : "") + "</div>" +
      // Every screen in canvas.json: the app's routes, plus the screens and states reached by ?screen= / ?fixture=.
      // Canvas copies, each a live copy of the app on its own branch: a pick flies to it.
      (isCanvas() ? threadsHtml() : "") +
      (cv.copies.length ? "<h4>Copies <span>" + cv.copies.length + "</span></h4>" + '<div class="pg-list">' + cv.copies.map((c) => '<button class="pg-route pg-screen pg-copy' + (c.id === cv.sel ? " on" : "") + '" data-copy="' + esc(c.id) + '" title="' + esc(c.branch) + '"><i></i><span class="name">' + esc(c.name) + '</span><span class="src">' + esc(c.status === "ready" ? (c.changed ? c.changed + " changed" : "") : CP_STATUS[c.status] || c.status) + "</span></button>").join("") + "</div>" : "") +
      "<h4>Screens <span>" + screens.length + "</span></h4>" +
      '<div class="pg-list">' + screens.map((a) => '<button class="pg-route pg-screen' + (a.id === (isCanvas() ? cv.sel : fid) ? " on" : "") + '" data-screen="' + esc(a.id) + '" title="' + esc(a.url) + '"><span class="name">' + esc(a.name || a.url) + '</span>' + (hasThere(a) === false ? '<span class="miss" title="Not a screen in the version on the right">only here</span>' : "") + (statesOf(a).length > 1 ? '<span class="pg-states" title="' + statesOf(a).length + ' states of ' + esc(stateBase(a)) + '">' + statesOf(a).length + "</span>" : "") + '<span class="src">' + esc((a.url || "/").replace(/^\\/\\??/, "") || "/") + '</span><span class="pg-open" title="Open this screen to inspect and change it">Open</span></button>').join("") + "</div>" +
      "<h4>Routes <span>" + data.routes.length + "</span></h4>" +
      (data.routes.length === 1 && screens.length > 1 ? '<div class="pages-empty">One URL: this app switches screens without changing the path, so they\\'re listed under Screens.</div>' : "") +
      (data.routes.length ? '<div class="pg-list">' + data.routes.map((r) => '<button class="pg-route' + (have.has(r.path) ? " have" : "") + '" data-path="' + esc(r.path) + '"' + (r.params ? ' data-params="1" title="Has a parameter: click to give it a value"' : have.has(r.path) ? ' title="Already a screen: click to add another"' : "") + ">" + (data.pending.includes(r.path) ? "<i title='Has pending tweaks'></i>" : "") + '<span class="path">' + esc(r.path) + "</span>" + (have.has(r.path) ? '<span class="src tick">✓</span>' : "") + '<span class="src">' + (r.params ? "needs value" : esc(r.source)) + "</span></button>").join("") + "</div>" : '<div class="pages-empty">No routes found. If the app switches screens without URLs, use Find screens.</div>');
    // On the canvas a pick flies to the screen's card (double-click or Enter opens it); on a screen it switches screens.
    sbFilter();
    sbSync(false);
    for (const b of box.querySelectorAll("button[data-thread]")) b.addEventListener("click", () => threadOpen(b.dataset.thread, b));
    const more = box.querySelector(".th-more:not(.th-empty)");
    if (more) more.addEventListener("click", () => { th.all = !th.all; loadPages(); });
    for (const b of box.querySelectorAll(".th-add, .th-empty")) b.addEventListener("click", (e) => { e.stopPropagation(); threadNew(b); });
    for (const b of box.querySelectorAll("button[data-copy]")) {
      b.addEventListener("click", () => { if (!isCanvas()) setMode("canvas"); cvSelect(b.dataset.copy); cvFlyTo(itemById(b.dataset.copy)); loadPages(); });
      b.addEventListener("dblclick", () => cpOpen(itemById(b.dataset.copy)));
    }
    for (const b of box.querySelectorAll("button[data-screen]")) {
      b.addEventListener("click", (e) => { if (isCanvas() && e.target.closest(".pg-open")) { select(b.dataset.screen); setMode("focus", b.dataset.screen); loadPages(); return; } if (isCanvas()) { cvSelect(b.dataset.screen); cvFlyTo(itemById(b.dataset.screen)); loadPages(); return; } select(b.dataset.screen); setMode("focus", b.dataset.screen); loadPages(); });
      b.addEventListener("dblclick", () => { if (isCanvas()) { select(b.dataset.screen); setMode("focus", b.dataset.screen); loadPages(); } });
    }
    for (const b of box.querySelectorAll("button[data-path]")) b.addEventListener("click", () => {
      const p = b.dataset.params ? fillParams(b.dataset.path) : b.dataset.path;
      if (!p) return;
      const a = addArtboard({ url: p, name: p === "/" ? "Home" : p });
      setMode("focus", a.id);
      loadPages();
    });
    box.querySelector(".pg-all").addEventListener("click", () => {
      for (const r of fresh) addArtboard({ url: r.path, name: r.path === "/" ? "Home" : r.path });
      note("Added " + fresh.length + " screen" + (fresh.length === 1 ? "" : "s") + (needValues ? "; routes with parameters need a value: click them" : ""));
      loadPages();
    });
    box.querySelector(".pg-find").addEventListener("click", async () => {
      try {
        const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "edit", instruction: FIND_SCREENS, page: { url: "/", path: "/" } }) });
        if (!res.ok) throw new Error((await res.json()).error);
        note("Claude is finding the screens; they'll appear under Screens as it adds them (keep a Claude Code session with the ui-tweaks mod open).");
        loadPages();
      } catch (e) {
        note("Couldn't ask Claude: " + e.message);
      }
    });
  }

  // ---------- toolbar ----------
  const current = () => canvas.artboards.find((x) => x.id === focusedId());

  // Width slider: resize the screen live; ticks mark the project's breakpoints.
  const slider = $(".width-slider");
  // The track's fill up to the thumb (WebKit has no progress part of its own).
  function fillSlider() {
    const el = $(".width-slider");
    el.style.setProperty("--p", ((el.value - el.min) / (el.max - el.min)) * 100 + "%");
  }
  let saveTimer = 0;
  slider.addEventListener("input", () => {
    fillSlider();
    const a = current();
    if (!a) return;
    a.w = Number(slider.value);
    render();
    applyCam();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  });
  fetch("/__ui-tweaks/breakpoints").then((r) => r.json()).then((b) => {
    const px = [...new Set([...(b.max || []), ...(b.min || [])].map((x) => x.px))].sort((x, y) => x - y);
    const [lo, hi] = [Number(slider.min), Number(slider.max)];
    $(".ws-ticks").innerHTML = px.filter((v) => v > lo && v < hi).map((v) => '<i style="left:' + ((v - lo) / (hi - lo)) * 100 + '%" title="' + v + 'px"></i>').join("");
    if (px.length) slider.title += " · breakpoints: " + px.join(", ") + "px";
  }).catch(() => {});

  // Screens at a glance: a sketch of each screen that has been opened, drawn from its page.
  const sketches = new Map(); // artboard id -> { at, url }
  const flowShots = new Map(); // flow map screen (URL | heading) -> sketch
  function sketch(f, w, h) {
    try {
      const d = f.iframe.contentDocument;
      if (!d || !d.body) return null;
      const xml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const css = [...d.querySelectorAll("style")].map((s) => s.textContent).join("\\n");
      const body = d.body.cloneNode(true);
      body.querySelectorAll("script, ui-tweaks-overlay, iframe, video, canvas").forEach((n) => n.remove());
      const html = d.documentElement;
      const attrs = ["class", "style", "data-theme"].map((k) => html.getAttribute(k) ? " " + k + '="' + xml(html.getAttribute(k)).replace(/"/g, "&quot;") + '"' : "").join("");
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><foreignObject width="100%" height="100%"><html xmlns="http://www.w3.org/1999/xhtml"' + attrs + "><head><style>" + xml(css) + "</style></head>" + new XMLSerializer().serializeToString(body) + "</html></foreignObject></svg>";
      return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    } catch {
      return null;
    }
  }
  function drawOverview() {
    const pop = $(".overview-pop");
    pop.innerHTML = "";
    // Every screen into a design tool, in this order, as editable layers.
    const headRow = document.createElement("div");
    headRow.className = "ov-head";
    headRow.innerHTML = '<span class="ov-seg"><button data-view="grid"' + (view.flowMap ? "" : ' class="on"') + '>Screens</button><button data-view="flow"' + (view.flowMap ? ' class="on"' : "") + ' title="Which tap leads where, recorded as you click through the app in Interact">Flow map</button></span><b>' + canvas.artboards.length + ' screens</b><button data-target="paper" title="Each screen loads on its own and is captured; Claude Code places them side by side in your open Paper file">Send all to Paper</button><button data-target="figma" title="The same, into your open Figma file (needs the Figma MCP server authorized in Claude Code)">Send all to Figma</button>';
    for (const b of headRow.querySelectorAll("button[data-target]")) b.addEventListener("click", () => { pop.hidden = true; sendAll(b.dataset.target); });
    for (const b of headRow.querySelectorAll("button[data-view]")) b.addEventListener("click", () => { view.flowMap = b.dataset.view === "flow"; saveView(); drawOverview(); });
    pop.append(headRow);
    pop.classList.toggle("flow", !!view.flowMap);
    if (view.flowMap) return void drawFlowMap(pop);
    for (const a of canvas.artboards) {
      const f = frames.get(a.id);
      const [w, h] = size(a);
      const card = document.createElement("button");
      card.className = "ov-card" + (a.id === focusedId() ? " on" : "");
      const shot = document.createElement("div");
      shot.className = "ov-shot";
      let s = sketches.get(a.id);
      if (f && f.seen && (!s || Date.now() - s.at > 8000)) {
        const url = sketch(f, w, h);
        if (url) sketches.set(a.id, (s = { at: Date.now(), url }));
      }
      if (s) shot.innerHTML = '<img alt="" src="' + s.url + '">';
      else shot.textContent = "Not opened yet";
      card.innerHTML = "";
      card.append(shot);
      const meta = document.createElement("div");
      meta.className = "ov-meta";
      meta.innerHTML = esc(a.name || a.url) + "<span>" + w + "×" + h + " · " + esc(a.url) + "</span>";
      card.append(meta);
      card.addEventListener("click", () => {
        pop.hidden = true;
        select(a.id);
        setMode("focus", a.id);
      });
      pop.append(card);
    }
  }
  // The flow map: every screen reached by a recorded tap, in columns by how many taps from the first one,
  // with an arrow per tap labelled with what was tapped. A card opens its screen when it's one of yours.
  async function drawFlowMap(pop) {
    let flows = [];
    try { flows = (await fetch("/__ui-tweaks/flows", { cache: "no-store" }).then((r) => r.json())).flows || []; } catch {}
    if (!view.flowMap || pop.hidden) return;
    const area = document.createElement("div");
    area.className = "fm";
    pop.append(area);
    if (!flows.length) {
      area.innerHTML = '<div class="fm-empty"><b>No steps yet</b>Switch to Interact (C) and click through your app: every tap that opens another screen is drawn here, with what you tapped. It is saved in .ui-tweaks/flows.json, so the team sees the same map.</div>';
      return;
    }
    const key = (x) => x.url + " | " + x.heading;
    const nodes = new Map();
    for (const f of flows) for (const x of [f.from, f.to]) if (!nodes.has(key(x))) nodes.set(key(x), { ...x, out: [], col: -1 });
    for (const f of flows) nodes.get(key(f.from)).out.push(f);
    // Columns: taps from the first screen recorded (then from any screen not reached yet).
    const queue = [];
    const start = (n) => { if (n.col < 0) { n.col = 0; queue.push(n); } };
    start(nodes.get(key(flows[0].from)));
    const walk = () => { while (queue.length) { const n = queue.shift(); for (const f of n.out) { const t = nodes.get(key(f.to)); if (t.col < 0) { t.col = n.col + 1; queue.push(t); } } } };
    walk();
    for (const n of nodes.values()) if (n.col < 0) { start(n); walk(); }
    const CW = 150, CH = 150, GX = 130, GY = 40, PAD = 16;
    const cols = [];
    for (const n of nodes.values()) (cols[n.col] ||= []).push(n);
    cols.forEach((list, c) => list.forEach((n, r) => { n.x = PAD + c * (CW + GX); n.y = PAD + 18 + r * (CH + GY); }));
    const W = PAD * 2 + cols.length * (CW + GX) - GX, H = PAD * 2 + 18 + Math.max(...cols.map((l) => l.length)) * (CH + GY) - GY + 30;
    area.style.width = W + "px";
    area.style.height = H + "px";
    const shotFor = (a) => { const f = a && frames.get(a.id); let s = a && sketches.get(a.id); if (!s && f && f.seen) { const [w, h] = size(a); const url = sketch(f, w, h); if (url) sketches.set(a.id, (s = { at: Date.now(), url })); } return s; };
    const boardFor = (n) => canvas.artboards.find((a) => urlPath(a.url) === n.url) || canvas.artboards.find((a) => urlPath(a.url).split("?")[0] === n.url.split("?")[0]);
    let svg = '<svg class="fm-lines" width="' + W + '" height="' + H + '"><defs><marker id="fm-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z" fill="rgba(255,255,255,.55)"/></marker></defs>';
    const seen = new Map();
    for (const f of flows) {
      const a = nodes.get(key(f.from)), b = nodes.get(key(f.to));
      const pair = key(f.from) + ">" + key(f.to);
      const k = seen.get(pair) || 0;
      seen.set(pair, k + 1);
      const lift = k * 16;
      let d, lx, ly;
      if (b.col > a.col) {
        const x1 = a.x + CW, y1 = a.y + CH / 2 + lift, x2 = b.x, y2 = b.y + CH / 2 + lift, mx = (x1 + x2) / 2;
        d = "M" + x1 + " " + y1 + " C" + mx + " " + y1 + " " + mx + " " + y2 + " " + (x2 - 2) + " " + y2;
        lx = mx; ly = (y1 + y2) / 2 - 6;
      } else {
        // Back (or across the same column): a loop under the cards.
        const x1 = a.x + CW / 2 + lift, y1 = a.y + CH, x2 = b.x + CW / 2 - lift, y2 = b.y + CH, dip = Math.max(y1, y2) + 34 + lift;
        d = "M" + x1 + " " + y1 + " C" + x1 + " " + dip + " " + x2 + " " + dip + " " + x2 + " " + (y2 + 2);
        lx = (x1 + x2) / 2; ly = dip - 8;
      }
      svg += '<path d="' + d + '" marker-end="url(#fm-head)"/>';
      if (f.via) svg += '<text x="' + lx + '" y="' + ly + '">' + esc(f.via.length > 22 ? f.via.slice(0, 21) + "…" : f.via) + (f.count > 1 ? " ×" + f.count : "") + "</text>";
    }
    area.innerHTML = svg + "</svg>";
    for (const n of nodes.values()) {
      const a = boardFor(n);
      const card = document.createElement("button");
      card.className = "fm-card" + (a ? "" : " off");
      Object.assign(card.style, { left: n.x + "px", top: n.y + "px", width: CW + "px", height: CH + "px" });
      const own = flowShots.get(n.url + " | " + n.heading);
      const s = own ? { url: own } : shotFor(a);
      card.innerHTML = '<div class="fm-shot">' + (s ? '<img alt="" src="' + s.url + '">' : "") + '</div><div class="fm-name"></div>';
      card.querySelector(".fm-name").textContent = n.heading || (a && a.name) || n.url;
      card.title = n.url + (n.heading ? " · " + n.heading : "") + (a ? "\\nOpen this screen" : "\\nNot one of your screens: add it with ＋ to work on it");
      if (a) card.addEventListener("click", () => { pop.hidden = true; select(a.id); setMode("focus", a.id); });
      area.append(card);
    }
    const clear = Object.assign(document.createElement("button"), { className: "fm-clear", textContent: "Clear the map" });
    clear.addEventListener("click", async () => { if (!confirm("Clear the recorded flow map?")) return; await fetch("/__ui-tweaks/flows", { method: "DELETE" }).catch(() => {}); drawOverview(); });
    pop.querySelector(".ov-head").append(clear);
  }
  // Each screen loads in a hidden frame at its size (as Check all does), its panel captures it for Paper.
  let sendingAll = false;
  async function sendAll(target) {
    if (sendingAll) return note("Already capturing the screens…");
    sendingAll = true;
    const tool = target === "figma" ? "Figma" : "Paper";
    const screens = [];
    try {
      for (const [i, a] of canvas.artboards.entries()) {
        note("Capturing " + (i + 1) + " of " + canvas.artboards.length + ": " + (a.name || a.url) + "…");
        const [w, h] = size(a);
        const frame = await loadHidden(a.url, w, h);
        try {
          const cap = await Promise.race([Promise.resolve().then(() => frame.contentWindow.__uiTweaks.paperHtml()), sleep(15000).then(() => null)]);
          if (cap && cap.html && cap.html.length <= 900000) screens.push({ html: cap.html, width: cap.width, height: cap.height, title: a.name || a.url });
        } catch {}
        frame.remove();
      }
      if (!screens.length) return note("Couldn't capture any screen.");
      const res = await fetch("/__ui-tweaks/paper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screens: screens.slice(0, 30), target, whole: true, title: document.title }) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error || res.statusText);
      note("Sent " + Math.min(30, screens.length) + " screens to Claude Code: it places them in your open " + tool + " file" + (screens.length > 30 ? " (the first 30)" : "") + (screens.length < canvas.artboards.length ? "; " + (canvas.artboards.length - screens.length) + " couldn't be captured" : ""));
    } catch (error) {
      note("Couldn't send them (" + error.message + ")");
    } finally {
      sendingAll = false;
    }
  }
  // Zoom acts on the screen in focus, or on the canvas.
  const zoomBy = (k) => { if (!isFocus()) { const [mx, my] = center(); return zoomAt(cam.z * k, mx, my); } const a = current(); a && zoomFocus(zoomOf(a) * k); };
  $(".fz-out").addEventListener("click", () => zoomBy(1 / 1.25));
  $(".fz-in").addEventListener("click", () => zoomBy(1.25));
  $(".fz-fit").addEventListener("click", () => (isFocus() ? fitFocus() : fitCanvas()));
  $(".fz-100").addEventListener("click", () => { if (isFocus()) return zoomFocus(1); const [mx, my] = center(); zoomAt(1, mx, my); });
  $(".overview").addEventListener("click", () => {
    const pop = $(".overview-pop");
    pop.hidden = !pop.hidden;
    if (!pop.hidden) drawOverview();
  });
  addEventListener("keydown", (e) => { if (e.key === "Escape") $(".overview-pop").hidden = true; });
  $(".focus-pick").addEventListener("change", (e) => { select(e.target.value); setMode("focus", e.target.value); });
  $(".prev").addEventListener("click", () => step(-1));
  $(".next").addEventListener("click", () => step(1));
  $(".focus-device").addEventListener("change", (e) => {
    const a = canvas.artboards.find((x) => x.id === focusedId());
    if (!a) return;
    a.device = e.target.value;
    a.turned = false;
    delete a.w;
    save();
    render();
    applyCam();
  });
  $(".focus-turn").addEventListener("click", () => {
    const a = canvas.artboards.find((x) => x.id === focusedId());
    if (!a) return;
    a.turned = !a.turned;
    save();
    render();
    applyCam();
  });
  // Guides: columns (auto by width, or 4/8/12) and a baseline grid (4 or 8px), picked from a small menu.
  function guides() {
    // Older saved views had on/off flags: grid meant auto columns, base meant an 8px baseline.
    const cols = view.gridCols !== undefined ? view.gridCols : view.grid ? "auto" : 0;
    const base = view.baseStep !== undefined ? view.baseStep : view.base ? 8 : 0;
    return { cols, base };
  }
  function drawGuidesButton() {
    const g = guides();
    const parts = [g.cols ? (g.cols === "auto" ? "cols" : g.cols + " col") : "", g.base ? g.base + "px" : ""].filter(Boolean);
    const b = $(".guides-toggle");
    setLabel(b, parts.length ? parts.join(" · ") : "");
    b.classList.toggle("on", parts.length > 0);
  }
  function drawGuides() {
    const g = guides();
    const opt = (key, value, label, hint) => '<button class="gd-opt' + (g[key] === value ? " on" : "") + '" data-key="' + key + '" data-value="' + value + '" title="' + hint + '">' + label + "</button>";
    $(".guides-pop").innerHTML =
      '<h4>Columns</h4><div class="gd-row">' + opt("cols", 0, "Off", "No column guides") + opt("cols", "auto", "Auto", "4 on phones, 8 on tablets, 12 on desktops") + opt("cols", 4, "4", "4 columns") + opt("cols", 8, "8", "8 columns") + opt("cols", 12, "12", "12 columns") + "</div>" +
      '<h4>Baseline</h4><div class="gd-row">' + opt("base", 0, "Off", "No baseline grid") + opt("base", 4, "4px", "A line every 4px") + opt("base", 8, "8px", "A line every 8px: check spacing and type sit on an 8-point rhythm") + "</div>" +
      '<p class="gd-hint">Columns show the layout grid; the baseline draws a line every 4 or 8px to check vertical rhythm.</p>';
    for (const b of document.querySelectorAll(".gd-opt")) b.addEventListener("click", () => {
      const v = b.dataset.value === "auto" ? "auto" : Number(b.dataset.value);
      if (b.dataset.key === "cols") view.gridCols = v;
      else view.baseStep = v;
      render();
      drawGuides();
    });
  }
  $(".guides-toggle").addEventListener("click", (e) => {
    const pop = $(".guides-pop");
    pop.hidden = !pop.hidden;
    if (!pop.hidden) {
      const r = e.currentTarget.getBoundingClientRect();
      anchorPop(pop, { getBoundingClientRect: () => r }, 260);
      drawGuides();
    }
  });
  addEventListener("pointerdown", (e) => { const pop = $(".guides-pop"); if (!pop.hidden && !e.target.closest(".guides-pop, .guides-toggle")) pop.hidden = true; });
  addEventListener("keydown", (e) => { if (e.key === "Escape") $(".guides-pop").hidden = true; });
  $(".pages-toggle").addEventListener("click", () => { view.pages = !view.pages; render(); loadPages(); loadVsPages(true); });
  $(".reload").addEventListener("click", () => frames.forEach((f) => f.iframe.contentWindow.location.reload()));
  $(".exit").addEventListener("click", () => {
    const a = canvas.artboards.find((x) => x.id === focusedId()) || canvas.artboards[0];
    location.href = a ? a.url : ${src};
  });


  // Snapshot: the browser captures this tab (Chrome asks which tab each time), cropped to the screen, or to
  // both screens when another version is open, laid side by side with their labels. It goes to the clipboard,
  // ready to paste; Shift-click also saves a PNG (and so does a browser that won't allow the copy).
  $(".shot").addEventListener("click", async (e) => {
    const a = current();
    const f = a && frames.get(a.id);
    if (!f) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return note("This browser can't capture the page; use Chrome.");
    const download = e.shiftKey;
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "browser" }, audio: false, preferCurrentTab: true, selfBrowserSurface: "include" });
    } catch { return note("Snapshot cancelled."); }
    const hide = (on) => frames.forEach((x) => { try { x.iframe.contentWindow.__uiTweaks.hideOverlay(on); } catch {} });
    // Fit the screen(s) in view for the capture, then put the zoom back.
    const kept = { zoom: focusZoom.get(a.id), pan: { ...focusPan } };
    fitFocus();
    hide(true);
    try {
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      await new Promise((r) => setTimeout(r, 300));
      const sx = video.videoWidth / innerWidth, sy = video.videoHeight / innerHeight;
      // Each side's badge colours, on the light card: yours blue, the other amber.
      const shots = [{ box: f.frame.getBoundingClientRect(), label: versusOn() ? labelParts("here") : null, ink: "#1d4ed8", tint: "#dbeafe" }];
      if (versusOn()) shots.push({ box: vs.frame.getBoundingClientRect(), label: labelParts("there"), ink: "#b45309", tint: "#fef3c7" });
      const crops = shots.map((s) => ({ ...s, w: Math.round(s.box.width * sx), h: Math.round(s.box.height * sy) }));
      const out = document.createElement("canvas");
      const ctx = out.getContext("2d");
      if (crops.length === 1) {
        out.width = crops[0].w;
        out.height = crops[0].h;
        ctx.drawImage(video, crops[0].box.left * sx, crops[0].box.top * sy, crops[0].w, crops[0].h, 0, 0, crops[0].w, crops[0].h);
      } else {
        // Side by side on a light card: each screen under its label (version, commit, when).
        const u = Math.max(1, crops[0].w / 600), pad = Math.round(32 * u), gap = Math.round(32 * u), lh = Math.round(64 * u);
        out.width = pad * 2 + crops.reduce((n, c) => n + c.w, 0) + gap * (crops.length - 1);
        out.height = pad * 2 + lh + Math.max(...crops.map((c) => c.h));
        ctx.fillStyle = "#f4f4f5";
        ctx.fillRect(0, 0, out.width, out.height);
        let x = pad;
        for (const c of crops) {
          // The branch as a pill with a dot, then its commit underneath.
          ctx.font = "600 " + Math.round(16 * u) + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          const ph = Math.round(30 * u), px = Math.round(12 * u), dot = Math.round(4 * u);
          const pw = Math.min(c.w, Math.ceil(ctx.measureText(c.label[0]).width) + px * 2 + dot * 2 + Math.round(8 * u));
          ctx.fillStyle = c.tint;
          ctx.beginPath();
          ctx.roundRect(x, pad, pw, ph, ph / 2);
          ctx.fill();
          ctx.fillStyle = c.ink;
          ctx.beginPath();
          ctx.arc(x + px + dot, pad + ph / 2, dot, 0, Math.PI * 2);
          ctx.fill();
          ctx.textBaseline = "middle";
          ctx.fillText(c.label[0], x + px + dot * 2 + Math.round(8 * u), pad + ph / 2 + 1, pw - px * 2 - dot * 2 - Math.round(8 * u));
          ctx.fillStyle = "#71717a";
          ctx.font = Math.round(13 * u) + "px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          ctx.fillText(c.label[1], x, pad + ph + Math.round(16 * u), c.w);
          ctx.textBaseline = "alphabetic";
          ctx.drawImage(video, c.box.left * sx, c.box.top * sy, c.w, c.h, x, pad + lh, c.w, c.h);
          ctx.strokeStyle = c.ink;
          ctx.lineWidth = Math.max(1, u);
          ctx.strokeRect(x - 0.5, pad + lh - 0.5, c.w + 1, c.h + 1);
          x += c.w + gap;
        }
      }
      const blob = await new Promise((r) => out.toBlob(r, "image/png"));
      const name = (a.name || "screen").replace(/[^\\w-]+/g, "-") + (versusOn() ? "-vs-" + versus.ref.replace(/[^\\w-]+/g, "-") : "") + ".png";
      const save = () => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        link.click();
      };
      let copied = false;
      try {
        window.focus();
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        copied = true;
      } catch {}
      if (download || !copied) save();
      note(copied ? (download ? "Copied to the clipboard and saved." : "Copied to the clipboard, ready to paste.") : "Couldn't copy (the browser refused), so it's saved as a PNG instead.");
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      hide(false);
      if (kept.zoom) focusZoom.set(a.id, kept.zoom);
      focusPan = kept.pan;
      layoutFocus();
    }
  });

  // On hold: the 📷 snapshot and the Review page. Set to true to bring both back.
  const CAPTURE = false;
  for (const b of document.querySelectorAll(".shot, .review-toggle")) b.hidden = !CAPTURE;

  // ---------- explore ----------
  // An element on a board of its own, with variations from Claude: each card is a live copy of the screen
  // (a hidden frame of the app at the same URL), the variation's styles put on the element, cropped to it.
  // Use on screen hands the variation to the panel as ordinary tweaks; More like this asks for more from it.
  // Explorations are kept (in this browser) so you can come back to the variations after using one:
  // the element, its screen, each batch of variations Claude made, and which one you used.
  const EX_KEY = "ui-tweaks:explorations";
  const ex = { req: null, asks: [], cards: [], timer: 0 };
  const loadExplorations = () => { try { return JSON.parse(localStorage.getItem(EX_KEY) || "[]"); } catch { return []; } };
  function saveExploration() {
    if (!ex.req) return;
    const keep = { ...ex.req, at: Date.now(), asks: ex.asks.map(({ id, instruction, status, variants, error }) => ({ id, instruction, status, variants, error })) };
    const list = [keep, ...loadExplorations().filter((x) => x.sid !== ex.req.sid)].slice(0, 15);
    try { localStorage.setItem(EX_KEY, JSON.stringify(list)); } catch {}
    drawExToggle();
  }
  function drawExToggle() {
    const n = loadExplorations().length;
    const b = $(".ex-toggle");
    b.hidden = !n;
    setLabel(b, "Explorations", n ? String(n) : "");
  }
  function openExploration(saved) {
    clearTimeout(ex.timer);
    // The installed design skills, for the board's picker (also kept fresh while variations are on the way).
    fetch("/__ui-tweaks/status", { cache: "no-store" }).then((r) => r.json()).then(({ listener }) => {
      if (listener && listener.skills) { exSkills = listener.skills; drawExSkills(); }
    }).catch(() => {});
    ex.req = { ...saved };
    delete ex.req.asks;
    ex.asks = (saved.asks || []).map((a) => ({ ...a, drawn: null, placeholder: null }));
    $(".explore").innerHTML = "";
    drawExplore();
    pollExplore();
  }
  $(".ex-toggle").addEventListener("click", (e) => {
    const pop = $(".ex-pop");
    pop.hidden = !pop.hidden;
    if (pop.hidden) return;
    const r = e.currentTarget.getBoundingClientRect();
    anchorPop(pop, { getBoundingClientRect: () => r }, 300);
    const list = loadExplorations();
    const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago"; };
    pop.innerHTML = list.map((x, i) => {
      const n = (x.asks || []).reduce((t, a) => t + ((a.variants || []).length), 0);
      return '<button data-i="' + i + '">' + esc(x.label || x.selector) + "<span>" + esc((x.url || "") + " · " + n + " variation" + (n === 1 ? "" : "s") + (x.used ? " · used “" + x.used + "”" : "") + " · " + ago(x.at)) + "</span></button>";
    }).join("") + '<button class="ex-forget">Forget these</button>';
    for (const b of pop.querySelectorAll("button[data-i]")) b.addEventListener("click", () => { pop.hidden = true; openExploration(list[Number(b.dataset.i)]); });
    pop.querySelector(".ex-forget").addEventListener("click", () => { try { localStorage.removeItem(EX_KEY); } catch {} pop.hidden = true; drawExToggle(); });
  });
  addEventListener("pointerdown", (e) => { const pop = $(".ex-pop"); if (!pop.hidden && !e.target.closest(".ex-pop, .ex-toggle")) pop.hidden = true; });
  drawExToggle();

  // ---------- check every screen ----------
  // Each screen loads in a hidden frame of its own size (and again at 320px wide, for layout only); its panel
  // runs the same check as ✓ in the panel. The report lists screens with the most failures first.
  const ckAll = { running: false, cancel: false, results: [] };
  const CK_KINDS = { layout: "Layout", contrast: "Contrast", tap: "Tap targets", label: "Labels", keyboard: "Keyboard", structure: "Structure", motion: "Motion", rtl: "RTL", token: "Off-token" };
  function loadHidden(url, w, h) {
    return new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.name = "uit-check";
      frame.tabIndex = -1;
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = "position:fixed;left:-20000px;top:0;border:0;width:" + w + "px;height:" + h + "px";
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      frame.addEventListener("load", async () => {
        // Wait for the app and its panel, then for it to settle (data, fonts, entrance animations).
        for (let i = 0; i < 50; i++) { try { if (frame.contentWindow.__uiTweaks) break; } catch {} await sleep(100); }
        await sleep(1200);
        finish(frame);
      });
      setTimeout(() => finish(frame), 15000);
      document.body.append(frame);
      frame.src = url;
    });
  }
  function drawCkAll() {
    const box = $(".ck-all");
    const done = ckAll.results;
    const total = canvas.artboards.length;
    const sev = (r) => r.issues.filter((i) => i.severe).length;
    const rows = done.slice().sort((a, b) => sev(b) - sev(a) || b.issues.length - a.issues.length);
    box.innerHTML = '<div class="ck-all-head"><h3>Check every screen</h3><span class="ck-all-sum"></span><button class="ck-all-again" hidden>Check again</button><button class="ck-all-close">Close</button></div><div class="ck-all-list"></div>';
    box.querySelector(".ck-all-sum").textContent = ckAll.running ? "Checking " + (done.length + 1) + " of " + total + "…" : (ckAll.cancelled ? "Stopped after " + done.length + " of " + total + " · " : done.length + " screens · ") + done.reduce((t, r) => t + sev(r), 0) + " failing · " + done.reduce((t, r) => t + r.issues.length - sev(r), 0) + " to look at";
    box.querySelector(".ck-all-again").hidden = ckAll.running;
    box.querySelector(".ck-all-again").addEventListener("click", checkAll);
    box.querySelector(".ck-all-close").textContent = ckAll.running ? "Stop" : "Close";
    box.querySelector(".ck-all-close").addEventListener("click", () => { if (ckAll.running) ckAll.cancel = true; else box.hidden = true; });
    const list = box.querySelector(".ck-all-list");
    for (const r of rows) {
      const kinds = {};
      for (const i of r.issues) kinds[i.kind] = (kinds[i.kind] || 0) + 1;
      const row = document.createElement("button");
      row.className = "ck-all-row";
      row.innerHTML = '<span class="ck-all-n ' + (sev(r) ? "bad" : r.issues.length ? "warn" : "ok") + '">' + (sev(r) || r.issues.length || "✓") + '</span><span class="ck-all-name"><b></b><span></span></span><span class="ck-all-kinds"></span>';
      row.querySelector("b").textContent = r.name;
      row.querySelector(".ck-all-name span").textContent = r.issues.slice(0, 3).map((i) => i.element + ": " + i.what + (i.at ? " (" + i.at + ")" : "")).join(" · ") || "Nothing found";
      row.querySelector(".ck-all-kinds").textContent = Object.entries(kinds).map(([k, n]) => CK_KINDS[k] + " " + n).join(" · ");
      row.title = "Open this screen and its findings";
      row.addEventListener("click", () => {
        box.hidden = true;
        if (r.id !== focusedId()) setMode("focus", r.id);
        // Its findings, pinned on the screen, once its panel is up.
        const show = (n = 0) => { const f = frames.get(r.id); let t = null; try { t = f && f.iframe.contentWindow.__uiTweaks; } catch {} if (t && t.check) t.check(); else if (n < 40) setTimeout(() => show(n + 1), 200); };
        setTimeout(show, 600);
      });
      list.append(row);
    }
    if (ckAll.running) list.append(Object.assign(document.createElement("div"), { className: "ck-all-wait", textContent: "Each screen loads on its own (it doesn't change the one you're on)…" }));
  }
  async function checkAll() {
    if (ckAll.running) return;
    Object.assign(ckAll, { running: true, cancel: false, cancelled: false, results: [] });
    $(".ck-all").hidden = false;
    drawCkAll();
    for (const a of canvas.artboards) {
      if (ckAll.cancel) break;
      const [w, h] = size(a);
      const issues = [];
      for (const width of w > 360 ? [w, 320] : [w]) {
        const frame = await loadHidden(a.url, width, h);
        // A screen that never answers (its app stuck loading) is skipped after 15s.
        try { for (const i of await Promise.race([frame.contentWindow.__uiTweaks.checkData({ layoutOnly: width !== w }), sleep(15000).then(() => [])])) issues.push(width !== w ? { ...i, at: width + "px" } : i); } catch {}
        frame.remove();
        if (ckAll.cancel) break;
      }
      // The same finding at both widths counts once.
      const seen = new Set();
      ckAll.results.push({ id: a.id, name: a.name || a.url, issues: issues.filter((i) => { const k = i.kind + i.selector + i.what; return !seen.has(k) && seen.add(k); }) });
      drawCkAll();
    }
    ckAll.cancelled = ckAll.cancel;
    ckAll.running = false;
    drawCkAll();
  }
  $(".ck-all-toggle").addEventListener("click", () => {
    const box = $(".ck-all");
    if (!box.hidden && !ckAll.running) { box.hidden = true; return; }
    if (ckAll.running) { box.hidden = false; return; }
    if (ckAll.results.length && box.hidden) { box.hidden = false; drawCkAll(); return; }
    checkAll();
  });

  // ---------- open on your phone ----------
  // A QR code for this screen at the machine's Wi-Fi address. The code is drawn by qrcode-generator (loaded
  // once from cdnjs); without it the address is still there to type.
  let qrLib = null;
  function loadQrLib() {
    if (window.qrcode) return Promise.resolve(window.qrcode);
    return (qrLib ||= new Promise((resolve) => {
      const tag = document.createElement("script");
      tag.src = "https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js";
      tag.onload = () => resolve(window.qrcode || null);
      tag.onerror = () => { qrLib = null; resolve(null); };
      document.head.append(tag);
    }));
  }
  $(".phone-toggle").addEventListener("click", async (e) => {
    const pop = $(".phone-pop");
    if (!pop.hidden) { pop.hidden = true; return; }
    const r = e.currentTarget.getBoundingClientRect();
    anchorPop(pop, e.currentTarget, 260);
    pop.innerHTML = '<div class="qr">…</div>';
    pop.hidden = false;
    let lan = null;
    try { lan = await fetch("/__ui-tweaks/lan", { cache: "no-store" }).then((x) => x.json()); } catch {}
    const f = frames.get(focusedId());
    const url = lan && lan.url ? lan.url + (f ? pathOf(f) : "/") : null;
    if (!url) { pop.innerHTML = '<b>No network address</b>This computer isn\u2019t on a local network, so a phone can\u2019t reach it.'; return; }
    const lib = await loadQrLib();
    let svg = "";
    if (lib) { try { const q = lib(0, "M"); q.addData(url); q.make(); svg = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); } catch {} }
    pop.innerHTML = '<div class="qr">' + (svg || "<span style='color:#000'>Couldn\u2019t draw the code</span>") + '</div><b>Scan with your phone</b>Same Wi-Fi as this computer. It opens this screen; the panel works there too.<code></code>' + (lan.reachable ? "" : '<div class="warn">The dev server only listens on this computer, so your phone can\u2019t reach it yet. Start it with <code>--host</code> (Vite: <code>vite --host</code>, or <code>server: { host: true }</code> in vite.config).</div>');
    pop.querySelector("code").textContent = url;
  });
  addEventListener("pointerdown", (e) => { const pop = $(".phone-pop"); if (!pop.hidden && !e.target.closest(".phone-pop, .phone-toggle")) pop.hidden = true; });

  // ---------- component gallery ----------
  // Each screen loads on its own; its panel captures the root of every component on it (styles inline, as for
  // Paper). They're grouped by component, the distinct looks side by side: a Storybook made from your screens.
  const gal = { loading: false, cancel: false, comps: new Map() };
  async function loadGallery() {
    if (gal.loading) return;
    Object.assign(gal, { loading: true, cancel: false, comps: new Map() });
    drawGallery();
    for (const [i, a] of canvas.artboards.entries()) {
      if (gal.cancel) break;
      gal.progress = (i + 1) + " of " + canvas.artboards.length;
      const sum = $(".gallery .ck-all-sum");
      if (sum) sum.textContent = "Reading screen " + gal.progress + "…";
      const [w, h] = size(a);
      const frame = await loadHidden(a.url, w, h);
      try {
        const list = await Promise.race([Promise.resolve().then(() => frame.contentWindow.__uiTweaks.components()), sleep(15000).then(() => [])]);
        for (const c of list) {
          const entry = gal.comps.get(c.name) || { name: c.name, source: c.source.replace(/:\\d+(:\\d+)?$/, ""), looks: [] };
          // Distinct looks only (the same markup and styles once), four at most.
          if (entry.looks.length < 4 && !entry.looks.some((l) => l.html === c.html)) entry.looks.push({ ...c, screen: a.name || a.url, artboard: a.id });
          gal.comps.set(c.name, entry);
        }
      } catch {}
      frame.remove();
      drawGallery();
    }
    gal.loading = false;
    drawGallery();
  }
  function drawGallery() {
    const box = $(".gallery");
    const comps = [...gal.comps.values()].sort((a, b) => b.looks.length - a.looks.length || a.name.localeCompare(b.name));
    box.innerHTML = '<div class="ck-all-head"><h3>Components</h3><span class="ck-all-sum"></span><button class="gal-reload">Read again</button><button class="ck-all-close">Close</button></div><div class="gal-body"></div>';
    box.querySelector(".ck-all-sum").textContent = gal.loading ? "Reading screen " + (gal.progress || "") + "…" : comps.length + " components on " + canvas.artboards.length + " screens";
    box.querySelector(".gal-reload").hidden = gal.loading;
    box.querySelector(".gal-reload").addEventListener("click", loadGallery);
    box.querySelector(".ck-all-close").addEventListener("click", () => { if (gal.loading) gal.cancel = true; box.hidden = true; });
    const body = box.querySelector(".gal-body");
    if (!comps.length) body.append(Object.assign(document.createElement("div"), { className: "ck-all-wait", textContent: gal.loading ? "Each screen loads on its own (it doesn't change the one you're on)…" : "No React components found on your screens." }));
    for (const c of comps) {
      const sec = document.createElement("div");
      sec.className = "gal-comp";
      sec.innerHTML = "<h4><b></b><span></span></h4><div class='gal-row'></div>";
      sec.querySelector("b").textContent = c.name;
      sec.querySelector("h4 span").textContent = c.source;
      for (const look of c.looks) {
        const card = document.createElement("div");
        card.className = "gal-card";
        card.innerHTML = '<div class="gal-prev"><div></div></div><div class="gal-meta"><span></span><button class="gal-open" title="Open the screen it\u2019s on, with it selected">Open</button><button class="gal-paper" title="Send this look to your open Paper file">Paper</button></div>';
        // The capture renders in a shadow root: its inline styles only, nothing from the studio.
        const holder = card.querySelector(".gal-prev > div");
        const shadow = holder.attachShadow({ mode: "open" });
        // Nothing inherited from the studio, no default margins: the capture's inline styles are all there is.
        shadow.innerHTML = "<style>:host { all: initial; display: block; } * { box-sizing: border-box; margin: 0; }</style>" + look.html;
        const z = Math.min(1, 240 / Math.max(1, look.width), 150 / Math.max(1, look.height));
        Object.assign(holder.style, { width: look.width + "px", height: look.height + "px", transform: "scale(" + z + ")" });
        card.querySelector(".gal-meta span").textContent = look.screen + " · " + look.width + "×" + look.height;
        card.querySelector(".gal-open").addEventListener("click", () => {
          box.hidden = true;
          setMode("focus", look.artboard);
          const pick = (n = 0) => { const f = frames.get(look.artboard); let t = null; try { t = f && f.iframe.contentWindow.__uiTweaks; } catch {} if (t && t.select) t.select(look.selector); else if (n < 40) setTimeout(() => pick(n + 1), 200); };
          setTimeout(pick, 800);
        });
        card.querySelector(".gal-paper").addEventListener("click", async () => {
          try {
            const res = await fetch("/__ui-tweaks/paper", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screens: [{ html: look.html, width: look.width, height: look.height, title: c.name }], target: "paper", title: c.name }) });
            const out = await res.json();
            if (!res.ok) throw new Error(out.error || res.statusText);
            note("Sent “" + c.name + "” to Claude Code: it places it in your open Paper file");
          } catch (error) { note("Couldn't send it (" + error.message + ")"); }
        });
        sec.querySelector(".gal-row").append(card);
      }
      body.append(sec);
    }
  }
  $(".gal-toggle").addEventListener("click", () => {
    const box = $(".gallery");
    if (!box.hidden) { box.hidden = true; return; }
    box.hidden = false;
    if (!gal.comps.size && !gal.loading) loadGallery();
    else drawGallery();
  });

  // ---------- copy table ----------
  // Every text on every screen, one row per distinct text (with the screens it's on). Edit any; the edits go
  // to Claude as one batch that changes the source (or the data or translation file the text comes from).
  const cd = { loading: false, cancel: false, rows: [], edits: new Map(), filter: "" };
  async function loadCopy() {
    if (cd.loading) return;
    Object.assign(cd, { loading: true, cancel: false, rows: [] });
    const byText = new Map();
    drawCopy();
    for (const [i, a] of canvas.artboards.entries()) {
      if (cd.cancel) break;
      cd.progress = (i + 1) + " of " + canvas.artboards.length;
      drawCopy(true);
      const [w, h] = size(a);
      const frame = await loadHidden(a.url, w, h);
      try {
        const list = await Promise.race([Promise.resolve().then(() => frame.contentWindow.__uiTweaks.texts()), sleep(15000).then(() => [])]);
        for (const t of list) {
          const row = byText.get(t.text) || { text: t.text, screens: [], sources: new Set(), selectors: [] };
          if (!row.screens.includes(a.name || a.url)) row.screens.push(a.name || a.url);
          if (t.source) row.sources.add(t.source);
          if (row.selectors.length < 3) row.selectors.push(t.selector);
          byText.set(t.text, row);
        }
      } catch {}
      frame.remove();
      cd.rows = [...byText.values()];
    }
    cd.loading = false;
    drawCopy();
  }
  function drawCopy(progressOnly) {
    const box = $(".copy-deck");
    const changed = [...cd.edits.entries()].filter(([from, to]) => to.trim() && to !== from);
    if (progressOnly && box.querySelector(".ck-all-sum")) { box.querySelector(".ck-all-sum").textContent = "Reading screen " + cd.progress + "…"; return; }
    box.innerHTML = '<div class="ck-all-head"><h3>Copy</h3><span class="ck-all-sum"></span><button class="cd-reload">Read again</button><button class="ck-all-close">Close</button></div><input class="cd-search" placeholder="Find text…" /><div class="ck-all-list cd-list"></div><div class="cd-foot"><span></span><button class="cd-fix" title="Claude fixes typos, inconsistent terms and capitalisation across all of it in the source (Undo apply reverts it)">Fix typos with Claude</button><button class="primary cd-send">Send changes</button></div>';
    box.querySelector(".ck-all-sum").textContent = cd.loading ? "Reading screen " + (cd.progress || "") + "…" : cd.rows.length + " texts on " + canvas.artboards.length + " screens";
    box.querySelector(".ck-all-close").addEventListener("click", () => { if (cd.loading) cd.cancel = true; box.hidden = true; });
    box.querySelector(".cd-reload").addEventListener("click", loadCopy);
    box.querySelector(".cd-reload").hidden = cd.loading;
    const search = box.querySelector(".cd-search");
    search.value = cd.filter;
    search.addEventListener("input", () => { cd.filter = search.value; drawRows(); });
    const list = box.querySelector(".cd-list");
    const foot = box.querySelector(".cd-foot span");
    const send = box.querySelector(".cd-send");
    const drawFoot = () => {
      const n = [...cd.edits.entries()].filter(([from, to]) => to.trim() && to !== from).length;
      foot.textContent = n ? n + " changed" : "Edit any text, then send the changes as one batch";
      send.disabled = !n;
      send.textContent = n ? "Send " + n + " change" + (n === 1 ? "" : "s") : "Send changes";
    };
    const drawRows = () => {
      list.innerHTML = "";
      const q = cd.filter.trim().toLowerCase();
      const rows = cd.rows.filter((r) => !q || r.text.toLowerCase().includes(q) || (cd.edits.get(r.text) || "").toLowerCase().includes(q));
      for (const r of rows.slice(0, 500)) {
        const row = document.createElement("div");
        row.className = "cd-row" + (cd.edits.has(r.text) && cd.edits.get(r.text) !== r.text ? " changed" : "");
        const ta = document.createElement("textarea");
        ta.rows = 1;
        ta.value = cd.edits.has(r.text) ? cd.edits.get(r.text) : r.text;
        ta.addEventListener("input", () => { ta.value === r.text ? cd.edits.delete(r.text) : cd.edits.set(r.text, ta.value); row.classList.toggle("changed", cd.edits.has(r.text)); drawFoot(); });
        const where = document.createElement("div");
        where.className = "cd-where";
        where.textContent = r.screens.length > 2 ? r.screens.slice(0, 2).join(", ") + " +" + (r.screens.length - 2) : r.screens.join(", ");
        where.title = r.screens.join("\\n");
        row.append(ta, where);
        list.append(row);
      }
      if (cd.loading && !rows.length) list.append(Object.assign(document.createElement("div"), { className: "ck-all-wait", textContent: "Each screen loads on its own (it doesn't change the one you're on)…" }));
    };
    drawRows();
    drawFoot();
    const ask = async (instruction, done) => {
      try {
        const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "edit", instruction, element: null, page: { url: (current() || {}).url || "/" } }) });
        const out = await res.json();
        if (!res.ok) throw new Error(out.error || res.statusText);
        done();
      } catch (error) { note("Couldn't send it (" + error.message + ")"); }
    };
    send.addEventListener("click", () => {
      const changes = cd.rows.filter((r) => cd.edits.has(r.text) && cd.edits.get(r.text).trim() && cd.edits.get(r.text) !== r.text);
      const lines = changes.map((r) => "- “" + r.text + "” → “" + cd.edits.get(r.text).trim() + "” (on " + r.screens.join(", ") + (r.sources.size ? "; JSX at " + [...r.sources].slice(0, 3).join(", ") : "") + ")");
      ask("Copy edit across the app: change these texts in the source, every place each one appears. Change only the wording; if a text comes from data, a constant or a translation file, change it there (in every language file only if the translation is the same text). Keep markup and styling as they are.\\n" + lines.join("\\n"), () => { cd.edits.clear(); note("Sent " + changes.length + " text change" + (changes.length === 1 ? "" : "s") + " to Claude; Undo apply reverts them."); drawCopy(); });
    });
    box.querySelector(".cd-fix").addEventListener("click", () => {
      const texts = cd.rows.map((r) => "- “" + r.text + "”").join("\\n").slice(0, 20000);
      ask("Proofread the app's copy and fix it in the source: typos, grammar, inconsistent terms for the same thing, and inconsistent capitalisation of buttons and headings (use the style most of them already follow). Don't rewrite for tone or change meaning, and leave names, codes and numbers alone. The texts on its screens:\\n" + texts, () => note("Claude is proofreading; Undo apply reverts it."));
    });
  }
  $(".copy-toggle").addEventListener("click", () => {
    const box = $(".copy-deck");
    if (!box.hidden) { box.hidden = true; return; }
    $(".ck-all:not(.copy-deck)").hidden = true;
    box.hidden = false;
    if (!cd.rows.length && !cd.loading) loadCopy();
    else drawCopy();
  });

  // ---------- light / dark ----------
  // Every screen shown light or dark (each frame's panel does the work; new frames read the choice as they load).
  const SCHEME_KEY = "ui-tweaks:studio-scheme";
  const scheme = () => { try { return localStorage.getItem(SCHEME_KEY) || ""; } catch { return ""; } };
  function drawScheme() { for (const b of document.querySelectorAll(".scheme-seg button")) b.classList.toggle("on", b.dataset.scheme === scheme()); }
  for (const b of document.querySelectorAll(".scheme-seg button")) b.addEventListener("click", () => {
    try { b.dataset.scheme ? localStorage.setItem(SCHEME_KEY, b.dataset.scheme) : localStorage.removeItem(SCHEME_KEY); } catch {}
    for (const f of frames.values()) { try { f.iframe.contentWindow.__uiTweaks.setScheme(b.dataset.scheme || null); } catch {} }
    drawScheme();
  });
  drawScheme();

  // ---------- the canvas ----------
  // Every screen as a picture (a static snapshot, light enough for dozens), your pinned explorations beside
  // the screen they came from with a line back to it, and the flow map's taps as arrows between screens.
  // Double-click a screen to work on it live; a variation's More like this branches off it.
  const cv = { cards: new Map(), queue: [], capturing: false, sel: null, timer: null, flows: [], flowsAt: 0, copies: [], live: null, copiesAt: 0, autoStarted: false };
  const isCanvas = () => view.mode === "canvas";
  const urlPath = (u) => { try { const x = new URL(u || "/", location.origin); return x.pathname + x.search; } catch { return u || "/"; } };
  const CV_GAP = 64;
  const cvVariants = () => (canvas.variants ||= []);
  const cvPending = () => (canvas.pending ||= []);
  const itemById = (id) => canvas.artboards.find((a) => a.id === id) || cvVariants().find((v) => v.id === id) || (cv.copies || []).find((c) => c.id === id) || null;
  const isScreen = (it) => canvas.artboards.includes(it);
  function itemRect(it) {
    const [w, h] = isScreen(it) ? size(it) : (it.req && it.req.size) || [390, 844];
    return { x: it.x, y: it.y, w, h };
  }
  function rootArtboard(it) {
    for (let i = 0; it && !isScreen(it) && i < 30; i++) it = itemById(it.parent);
    return it && isScreen(it) ? it : null;
  }
  // The first free place to the right of (x, y), clear of every screen, variation and placeholder.
  function freeSpot(x, y, w, h) {
    const rects = [...canvas.artboards.filter(onBoard), ...cvVariants(), ...(cv.copies || [])].map(itemRect).concat(cvPending().map((p) => ({ x: p.x, y: p.y, w: p.w || 390, h: p.h || 844 })));
    for (let i = 0; i < 400; i++) {
      if (!rects.some((r) => x < r.x + r.w + 40 && x + w + 40 > r.x && y < r.y + r.h + 72 && y + h + 72 > r.y)) return { x: Math.round(x / 8) * 8, y };
      x += 40;
    }
    return { x, y };
  }
  const cvReq = (r) => ({ snapshot: r.snapshot, selector: r.selector, url: r.url, size: r.size, element: r.element, page: r.page, context: r.context, mode: r.mode, skills: r.skills, scope: r.scope, label: r.label, ...(r.reference ? { reference: r.reference, replaceBody: true } : {}) });
  // A variation onto the canvas, beside its parent (a screen, or the variation it branched from).
  // extra.concept: a new screen (not of an existing one): no parent unless it branched from a concept;
  // it sits beside extra.anchor (the screen it's reached from, or its reference) with a dashed arrow from extra.from.
  function pinVariant(v, req, parentId, extra = {}) {
    const parent = itemById(parentId);
    const anchor = parent || itemById(extra.anchor);
    if (!anchor || !req || !req.size) return null;
    const pr = itemRect(anchor);
    const [w, h] = req.size;
    const spot = freeSpot(pr.x + pr.w + CV_GAP, pr.y, w, h);
    const item = { id: "v" + Math.random().toString(36).slice(2, 9), parent: parent ? parent.id : null, x: spot.x, y: spot.y, name: v.name, why: v.why || "", changes: v.changes || [], at: Date.now(), req: cvReq(req) };
    for (const k of ["html", "state", "when", "skill"]) if (v[k]) item[k] = v[k];
    if (extra.concept) Object.assign(item, { concept: true, from: extra.from || null, description: extra.description || "" });
    cvVariants().push(item);
    save();
    if (isCanvas()) drawCanvas();
    return item;
  }
  // From the Explore board: the screen it explored is the parent.
  function pinFromExplore(v) {
    const r = ex.req;
    if (!r) return;
    const a = canvas.artboards.find((x) => urlPath(x.url) === urlPath(r.url)) || current();
    if (!a) return note("No screen to pin it to.");
    pinVariant(v, r, a.id);
    note("Pinned “" + v.name + "” to the canvas, beside " + (a.name || a.url) + ".");
  }

  // ---------- pictures ----------
  // Each screen loads on its own (as Check all does) and its panel snapshots it; the dev server keeps the
  // snapshots the canvas uses. One at a time, in the background.
  function queuePictures(force) {
    for (const a of canvas.artboards) if ((force || !a.snap) && !cv.queue.includes(a.id)) cv.queue.push(a.id);
    takePictures();
  }
  async function takePictures() {
    if (cv.capturing) return;
    cv.capturing = true;
    try {
      while (cv.queue.length) {
        const a = canvas.artboards.find((x) => x.id === cv.queue[0]);
        drawCvBar();
        if (a) {
          const [w, h] = size(a);
          const frame = await loadHidden(a.url, w, h);
          try {
            const t = frame.contentWindow.__uiTweaks;
            const html = await Promise.race([Promise.resolve().then(() => t.snapshotHtml()), sleep(15000).then(() => null)]);
            const key = t.screenKey ? t.screenKey() : null;
            if (html) {
              const res = await fetch("/__ui-tweaks/snapshots", { method: "POST", headers: { "Content-Type": "text/html" }, body: html });
              const out = await res.json();
              if (res.ok && out.url) { a.snap = out.url; a.snapAt = Date.now(); if (key) a.heading = key.heading; save(); }
            }
          } catch {}
          frame.remove();
          if (isCanvas()) drawCanvas();
        }
        cv.queue.shift();
      }
    } finally {
      cv.capturing = false;
      drawCvBar();
    }
  }

  // ---------- cards ----------
  function cvSelect(id, keepMulti) {
    const waiting = id && itemById(id);
    if (waiting && waiting.stateOff) return showState(waiting), cvSelect(id, keepMulti);
    if (id && cv.note) noteSelect(null);
    if (!keepMulti || !cv.multi) cv.multi = new Set(id ? [id] : []);
    cv.sel = id;
    for (const [cid, c] of cv.cards) c.el.classList.toggle("selected", cv.multi.has(cid) || cid === id);
    viewport.classList.toggle("multi", cv.multi.size > 1);
    sbSync(true);
    drawFrameBar();
    renderSide();
  }
  // The sidebar follows the selection, as Dessn's layers list does.
  function sbSync(scroll) {
    if (!isCanvas() || !cv.multi) return;
    for (const b of document.querySelectorAll(".pages .pg-route")) {
      const rid = b.dataset.screen || b.dataset.copy;
      const on = !!rid && (cv.multi.has(rid) || rid === cv.sel);
      b.classList.toggle("on", on);
      if (scroll && on && rid === cv.sel) b.scrollIntoView({ block: "nearest" });
    }
  }
  // Several selected (⇧-click, or drag a box on empty canvas): they move and delete together.
  function cvMultiSet(ids) {
    cv.multi = new Set(ids);
    cvSelect(ids.length === 1 ? ids[0] : null, true);
    drawSelBox();
    drawStates();
    for (const [cid, c] of cv.cards) c.el.classList.toggle("selected", cv.multi.has(cid));
  }
  const cvMultiOn = () => cv.multi && cv.multi.size > 1;
  function cvOpen(it, at) {
    if (it && cv.copies.includes(it)) return cpOpen(it);
    const a = rootArtboard(it);
    if (!a) return;
    select(a.id);
    if (at && a === it) {
      pendingPick = at;
      if ((view.vsMode || "interact") === "interact") setVsMode("inspect");
    }
    setMode("focus", a.id);
  }
  // Where a pointer event falls on a frame's picture, in the page's own pixels (null outside it).
  function cvPointIn(card, it, e) {
    if (!card.body || e.target.closest(".cv-head")) return null;
    const br = card.body.getBoundingClientRect(), r = itemRect(it);
    if (!br.width || !br.height) return null;
    const x = ((e.clientX - br.left) * r.w) / br.width, y = ((e.clientY - br.top) * r.h) / br.height;
    return x >= 0 && y >= 0 && x <= r.w && y <= r.h ? [Math.round(x), Math.round(y)] : null;
  }
  // Smart guides, as in Dessn and Figma: what's being moved lines up with the edges and centres of the
  // frames, sections, images and text around it, and snaps to the spacing already used between frames.
  // One update per screen frame while dragging, whatever rate the pointer sends (the last move is never lost).
  function perFrame(fn) {
    let ev = null, id = 0;
    const run = () => { id = 0; const e = ev; ev = null; if (e) fn(e); };
    const h = (e) => { ev = e; if (!id) id = requestAnimationFrame(run); };
    h.flush = () => { if (id) cancelAnimationFrame(id); run(); };
    return h;
  }
  // What a drag snaps to, measured once when it starts rather than on every move.
  function snapCtx(group) {
    const others = snapOthers(group);
    return { others, known: knownGaps(others), sizes: new Map(group.map(([g]) => [g.id, rectOf(g)])) };
  }
  const dragLift = (group, on) => {
    document.body.classList.toggle("cv-dragging", on);
    for (const [g] of group) { const c = cv.cards.get(g.id); if (c) c.el.classList.toggle("lifted", on); }
  };
  const noteEl = (n) => cv.layer && cv.layer.querySelector('[data-id="' + CSS.escape(n.id) + '"]');
  const rectOf = (g) => {
    if (!cvNotes().includes(g)) return itemRect(g);
    if (g.w && g.h) return { x: g.x, y: g.y, w: g.w, h: g.h };
    const el = noteEl(g);
    return { x: g.x, y: g.y, w: el ? el.offsetWidth : 0, h: el ? el.offsetHeight : 0 };
  };
  const movedBox = (group, dx, dy, ctx) => {
    const rs = group.map(([g, gx, gy]) => { const r = (ctx && ctx.sizes.get(g.id)) || rectOf(g); return { x: gx + dx, y: gy + dy, w: r.w, h: r.h }; });
    const x = Math.min(...rs.map((r) => r.x)), y = Math.min(...rs.map((r) => r.y));
    return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y };
  };
  const snapOthers = (group) => {
    const ids = new Set(group.map(([g]) => g.id));
    return [...canvas.artboards.filter(onBoard), ...cvVariants(), ...cv.copies].filter((x) => !ids.has(x.id) && cv.cards.has(x.id))
      .concat(cvNotes().filter((n) => !ids.has(n.id)))
      .map(rectOf).filter((r) => r.w > 0 && r.h > 0);
  };
  const xs = (r) => [r.x, r.x + r.w / 2, r.x + r.w], ys = (r) => [r.y, r.y + r.h / 2, r.y + r.h];
  const overlap = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);
  // The nearest thing on each side that the box faces, with the gap to it.
  function neighbours(box, others) {
    const near = { l: null, r: null, u: null, d: null };
    for (const o of others) {
      if (overlap(box.y, box.y + box.h, o.y, o.y + o.h) > 0) {
        const gl = box.x - (o.x + o.w), gr = o.x - (box.x + box.w);
        if (gl > 0 && (!near.l || gl < near.l.g)) near.l = { g: gl, o };
        if (gr > 0 && (!near.r || gr < near.r.g)) near.r = { g: gr, o };
      }
      if (overlap(box.x, box.x + box.w, o.x, o.x + o.w) > 0) {
        const gu = box.y - (o.y + o.h), gd = o.y - (box.y + box.h);
        if (gu > 0 && (!near.u || gu < near.u.g)) near.u = { g: gu, o };
        if (gd > 0 && (!near.d || gd < near.d.g)) near.d = { g: gd, o };
      }
    }
    return near;
  }
  // Gaps already used between neighbouring frames, each with where to show it.
  function knownGaps(others) {
    const h = [], v = [];
    for (const a of others) {
      const n = neighbours(a, others);
      if (n.r && n.r.g <= 1600) h.push({ g: n.r.g, x: a.x + a.w, y: (Math.max(a.y, n.r.o.y) + Math.min(a.y + a.h, n.r.o.y + n.r.o.h)) / 2 });
      if (n.d && n.d.g <= 1600) v.push({ g: n.d.g, y: a.y + a.h, x: (Math.max(a.x, n.d.o.x) + Math.min(a.x + a.w, n.d.o.x + n.d.o.w)) / 2 });
    }
    return { h, v };
  }
  function snapMove(group, dx, dy, ctx) {
    ctx = ctx || snapCtx(group);
    const box = movedBox(group, dx, dy, ctx), tol = 6 / cam.z, others = ctx.others;
    let bx = null, by = null;
    const take = (cur, d, extra) => (Math.abs(d) <= tol && (!cur || Math.abs(d) < Math.abs(cur.d)) ? { d, ...extra } : cur);
    for (const o of others) {
      for (const a of xs(box)) for (const b of xs(o)) bx = take(bx, b - a, { at: b });
      for (const a of ys(box)) for (const b of ys(o)) by = take(by, b - a, { at: b });
    }
    // Equal spacing: the same gap on both sides, or a gap already used between other frames.
    const near = neighbours(box, others), known = ctx.known;
    if (near.l && near.r) bx = take(bx, (near.r.g - near.l.g) / 2, { eq: "mid" });
    if (near.u && near.d) by = take(by, (near.d.g - near.u.g) / 2, { eq: "mid" });
    for (const k of known.h) {
      if (near.l) bx = take(bx, k.g - near.l.g, { eq: k });
      if (near.r) bx = take(bx, near.r.g - k.g, { eq: k });
    }
    for (const k of known.v) {
      if (near.u) by = take(by, k.g - near.u.g, { eq: k });
      if (near.d) by = take(by, near.d.g - k.g, { eq: k });
    }
    return { bx, by };
  }
  // While resizing: its size under it, and a line where its edge met another frame's.
  function sizeDraw(r, gx, gy) {
    if (!cv.layer) return;
    let gl = cv.layer.querySelector(".cv-guides");
    if (!gl) cv.layer.append((gl = Object.assign(document.createElement("div"), { className: "cv-guides" })));
    const t = 1 / cam.z;
    let html = "";
    if (gx && gx.d === gx.d) html += '<div class="cv-snap" style="left:' + (gx.at - t / 2) + "px;top:" + (r.y - 40) + "px;width:" + t + "px;height:" + (r.h + 80) + 'px"></div>';
    if (gy && gy.d === gy.d) html += '<div class="cv-snap" style="left:' + (r.x - 40) + "px;top:" + (gy.at - t / 2) + "px;width:" + (r.w + 80) + "px;height:" + t + 'px"></div>';
    html += '<div class="cv-snap cv-gap-n cv-size-n" style="left:' + (r.x + r.w / 2) + "px;top:" + (r.y + r.h + 10 * t) + "px;transform:scale(" + t + ') translate(-50%,0)">' + Math.round(r.w) + " × " + Math.round(r.h) + "</div>";
    gl.innerHTML = html;
  }
  function snapDraw(group, dx, dy, sn, ctx) {
    if (!cv.layer) return;
    let gl = cv.layer.querySelector(".cv-guides");
    if (!group || !sn) { if (gl) gl.innerHTML = ""; return; }
    if (!gl) cv.layer.append((gl = Object.assign(document.createElement("div"), { className: "cv-guides" })));
    ctx = ctx || snapCtx(group);
    const box = movedBox(group, dx, dy, ctx), others = ctx.others, t = 1 / cam.z;
    let html = "";
    const line = (x, y, w, h, cls) => { html += '<div class="cv-snap' + (cls || "") + '" style="left:' + x + "px;top:" + y + "px;width:" + w + "px;height:" + h + 'px"></div>'; };
    // The gap to the nearest frame on each side that it faces, measured as in Dessn (a line and the number).
    const tag = (x, y, n) => { html += '<div class="cv-snap cv-gap-n" style="left:' + x + "px;top:" + y + "px;transform:scale(" + t + ') translate(-50%,-50%)">' + Math.round(n) + "</div>"; };
    const near = neighbours(box, others);
    for (const [k, n] of Object.entries(near)) {
      if (!n || n.g > 1600) continue;
      const o = n.o;
      if (k === "l" || k === "r") {
        const y = (Math.max(box.y, o.y) + Math.min(box.y + box.h, o.y + o.h)) / 2, x0 = k === "l" ? o.x + o.w : box.x + box.w;
        line(x0, y - t / 2, n.g, t, " cv-gap");
        tag(x0 + n.g / 2, y, n.g);
      } else {
        const x = (Math.max(box.x, o.x) + Math.min(box.x + box.w, o.x + o.w)) / 2, y0 = k === "u" ? o.y + o.h : box.y + box.h;
        line(x - t / 2, y0, t, n.g, " cv-gap");
        tag(x, y0 + n.g / 2, n.g);
      }
    }
    // The spacing it matched elsewhere, measured too.
    for (const e of [sn.bx && sn.bx.eq, sn.by && sn.by.eq]) if (e && e !== "mid") {
      if (sn.bx && e === sn.bx.eq) { line(e.x, e.y - t / 2, e.g, t, " cv-gap"); tag(e.x + e.g / 2, e.y, e.g); }
      else { line(e.x - t / 2, e.y, t, e.g, " cv-gap"); tag(e.x, e.y + e.g / 2, e.g); }
    }
    // A line for every edge or centre now lined up (left and centre can both match), across all the frames on it.
    if (sn.bx) for (const at of xs(box)) {
      const on = others.filter((o) => xs(o).some((v) => Math.abs(v - at) < 0.5));
      if (!on.length) continue;
      on.push(box);
      const top = Math.min(...on.map((r) => r.y)), bot = Math.max(...on.map((r) => r.y + r.h));
      line(at - t / 2, top - 16, t, bot - top + 32);
    }
    if (sn.by) for (const at of ys(box)) {
      const on = others.filter((o) => ys(o).some((v) => Math.abs(v - at) < 0.5));
      if (!on.length) continue;
      on.push(box);
      const l = Math.min(...on.map((r) => r.x)), r = Math.max(...on.map((r) => r.x + r.w));
      line(l - 16, at - t / 2, r - l + 32, t);
    }
    gl.innerHTML = html;
  }
  function makeCard(kind, it) {
    const el = document.createElement("div");
    el.className = "cv-card cv-" + kind;
    // Your app's screens (in code) are plain; explorations say so in the header and on the card.
    el.innerHTML = '<div class="cv-head">' + (kind === "screen" ? "" : '<span class="cv-tag">' + (kind === "copy" ? "Copy" : it.concept ? "Concept" : "Exploration") + "</span>") + '<span class="cv-name"></span><span class="cv-meta"></span></div><div class="cv-body"></div>' + (kind === "variant" || kind === "copy" ? '<div class="cv-actions"><span class="cv-flag"></span></div>' : kind === "screen" ? '<div class="cv-actions"></div>' : "");
    const card = { el, kind, id: it.id, body: el.querySelector(".cv-body"), shown: null };
    // Drag the header to move it (8px grid); its branch lines follow.
    el.querySelector(".cv-head").addEventListener("pointerdown", (e) => {
      if (kind === "pending" || e.button !== 0) return;
      e.stopPropagation();
      if (kind === "screen" && (e.altKey || e.metaKey)) return cvDupDrag(e, it.id);
      if (e.shiftKey) { const m = new Set(cv.multi || []); if (cv.sel) m.add(cv.sel); m.has(it.id) ? m.delete(it.id) : m.add(it.id); return cvMultiSet([...m]); }
      if (!(cvMultiOn() && cv.multi.has(it.id))) cvSelect(it.id);
      const target = itemById(it.id);
      if (!target) return;
      // Everything selected moves together (each keeps its offset).
      const group = (cvMultiOn() ? [...cv.multi] : [it.id]).map(itemById).filter((x) => x && !x.locked && !cvPending().includes(x)).map((x) => [x, x.x, x.y]);
      if (!group.length) return note("Locked: unlock it from its right-click menu to move it.");
      const start = { x: e.clientX, y: e.clientY, ix: target.x, iy: target.y };
      const head = e.currentTarget;
      head.setPointerCapture(e.pointerId);
      // A click doesn't move it: the drag starts after 3px. Then one update a frame, against guides measured once.
      let moved = false, ctx = null;
      const move = perFrame((ev) => {
        if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return;
        if (!moved) { moved = true; ctx = snapCtx(group); dragLift(group, true); }
        const rx = (ev.clientX - start.x) / cam.z, ry = (ev.clientY - start.y) / cam.z;
        // Smart guides: snap to another frame's edge or centre when close; otherwise the 8px grid. ⌃ skips snapping.
        const sn = ev.ctrlKey ? {} : snapMove(group, rx, ry, ctx);
        const dx = sn.bx ? rx + sn.bx.d : Math.round((start.ix + rx) / 8) * 8 - start.ix;
        const dy = sn.by ? ry + sn.by.d : Math.round((start.iy + ry) / 8) * 8 - start.iy;
        snapDraw(group, dx, dy, sn, ctx);
        for (const [g, gx, gy] of group) {
          g.x = gx + dx; g.y = gy + dy;
          const c = cv.cards.get(g.id);
          if (c) { c.el.style.left = g.x + "px"; c.el.style.top = g.y + "px"; }
        }
        drawLinks();
      });
      for (const [g] of group) if (cv.copies.includes(g)) g.dragging = true;
      const up = () => {
        move.flush();
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", up);
        head.removeEventListener("pointercancel", up);
        snapDraw();
        dragLift(group, false);
        if (!moved) { for (const [g] of group) g.dragging = false; return; }
        for (const [g] of group) { g.x = Math.round(g.x); g.y = Math.round(g.y); }
        save();
        for (const [g] of group) if (cv.copies.includes(g)) cpCall("PATCH", "/__ui-tweaks/copies/" + g.id, { x: g.x, y: g.y }).catch(() => {}).finally(() => { g.dragging = false; });
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", up);
      head.addEventListener("pointercancel", up);
    });
    if (kind !== "pending") {
      el.addEventListener("pointerdown", (e) => {
        if (e.target.closest("button")) return;
        // Option- or ⌘-drag a screen: drop a copy of the app where you let go (Figma's duplicate gesture).
        if (kind === "screen" && e.button === 0 && (e.altKey || e.metaKey)) { e.stopPropagation(); return cvDupDrag(e, it.id); }
        if (e.shiftKey && kind !== "pending") { const m = new Set(cv.multi || []); if (cv.sel) m.add(cv.sel); m.has(it.id) ? m.delete(it.id) : m.add(it.id); return cvMultiSet([...m]); }
        if (cvMultiOn() && cv.multi.has(it.id)) return;
        cvSelect(it.id);
      });
      el.addEventListener("dblclick", (e) => {
        if (e.target.closest("button, input")) return;
        if (kind === "copy" && e.target.closest(".cv-head")) return card.rename && card.rename(); // its name: rename
        // Double-click into a frame: it opens with the layer under the pointer selected, ready to design.
        const cur = itemById(it.id), at = cur && cvPointIn(card, cur, e);
        if (kind === "copy" && cur && cur.status === "ready" && at) return cpEdit(cur, at);
        cvOpen(cur, kind === "screen" ? at : null);
      });
    }
    if (kind === "screen") {
      const b = Object.assign(document.createElement("button"), { textContent: "Duplicate", title: "A real copy of your app, live beside this screen (or Option-drag the screen to place it): change it by hand or by prompt, then apply it to your app" });
      b.addEventListener("click", (e) => { e.stopPropagation(); cpDuplicate(itemById(it.id)); });
      const open = Object.assign(document.createElement("button"), { textContent: "Open", title: "Work on it at full size (or double-click it)" });
      open.addEventListener("click", (e) => { e.stopPropagation(); cvOpen(itemById(it.id)); });
      const askB = Object.assign(document.createElement("button"), { textContent: "Ask ⌘↵", title: "Ask Claude to change it (on a copy, live beside it)" });
      askB.addEventListener("click", (e) => { e.stopPropagation(); cvSelect(it.id); sideAsk(); });
      el.querySelector(".cv-actions").append(open, b, askB);
    }
    if (kind === "copy") {
      const actions = el.querySelector(".cv-actions");
      const btn = (text, title, run, cls) => { const b = Object.assign(document.createElement("button"), { textContent: text, title }); if (cls) b.className = cls; b.addEventListener("click", (e) => { e.stopPropagation(); const c = itemById(it.id); if (c) run(c, b); }); actions.insertBefore(b, actions.querySelector(".cv-flag")); return b; };
      // Double-click its name to rename it (the branch keeps its name).
      const nameEl = el.querySelector(".cv-name");
      el.querySelector(".cv-head").title = "Drag to move · double-click to rename";
      card.rename = () => {
        const c = itemById(it.id);
        if (!c) return;
        const input = Object.assign(document.createElement("input"), { className: "cv-rename", value: c.name, spellcheck: false });
        nameEl.replaceChildren(input);
        input.focus();
        input.select();
        let done = false;
        const finish = async (keep) => {
          if (done) return;
          done = true;
          const name = input.value.trim();
          nameEl.textContent = keep && name ? name : c.name;
          if (keep && name && name !== c.name) { c.name = name; try { await cpCall("PATCH", "/__ui-tweaks/copies/" + c.id, { name }); } catch (err) { note("Couldn\u2019t rename it: " + err.message); } cpLoad(); }
        };
        input.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); if (ev.key === "Escape") finish(false); });
        input.addEventListener("pointerdown", (ev) => ev.stopPropagation());
        input.addEventListener("blur", () => finish(true));
      };
      btn("Play", "Use the copy right here (↵)", (c) => (cv.live === c.id ? cpLive(null) : cpOpen(c))).dataset.role = "play";
      btn("Edit", "Design it: select layers and change them in the panel (or double-click a layer)", cpEdit).dataset.role = "edit";
      btn("Compare", "Swipe between your live app and this copy", cpCompare).dataset.role = "compare";
      btn("Ask ⌘↵", "Ask Claude to change this copy", (c) => { cvSelect(c.id); sideAsk(); }).dataset.role = "ask";
    }
    if (kind === "variant") {
      const actions = el.querySelector(".cv-actions");
      const btn = (text, title, run, cls) => { const b = Object.assign(document.createElement("button"), { textContent: text, title }); if (cls) b.className = cls; b.addEventListener("click", (e) => { e.stopPropagation(); run(); }); actions.append(b); };
      if (it.concept) btn("Build it", "Claude builds this as a real screen in your app (route or screen state, component, how it's reached) and adds it to the canvas", () => cvBuildConcept(itemById(it.id)).catch((err) => note("Couldn't ask Claude: " + err.message)), "primary");
      else btn(it.state ? "Build it" : it.html ? "Build it" : "Use", it.state ? "Claude adds this state to the component" + (it.when ? ", shown when " + it.when : "") : it.html ? "Claude builds this layout in the component" : "Put it on the real screen as tweaks", () => cvUse(itemById(it.id)), "primary");
      btn("More like this", "Two more that push this one further, branching off it", () => cvMore(itemById(it.id)).catch((err) => note("Couldn't ask Claude: " + err.message)));
      btn("Remove", "Take it (and what branched off it) off the canvas", () => cvRemove(it.id));
    }
    cv.layer.append(el);
    cv.cards.set(it.id, card);
    return card;
  }
  function fillCard(card, it) {
    const r = itemRect(it);
    Object.assign(card.el.style, { left: r.x + "px", top: r.y + "px", zIndex: it.z ? String(1000 + it.z) : "" });
    card.el.classList.toggle("locked", !!it.locked);
    Object.assign(card.body.style, { width: r.w + "px", height: r.h + "px" });
    if (card.kind === "copy") return fillCopy(card, it);
    if (card.kind === "screen") {
      // A screen with copies made from it shows your app live (it changes when a copy is applied); the rest are pictures.
      const live = cv.copies.some((c) => c.from === it.id) || !!(cv.wasLive && cv.wasLive.has(it.id)); // stays live after its copy is applied, to watch it change
      card.el.classList.toggle("is-live", live);
      card.el.querySelector(".cv-name").textContent = it.name || it.url;
      const nStates = statesOf(it).length;
      card.el.querySelector(".cv-meta").innerHTML = (live ? '<span class="cv-live-tag">Live</span>' : "") + (nStates > 1 ? '<span class="cv-states-tag" title="This page has ' + nStates + ' states: select it to see them">' + nStates + " states</span>" : "") + r.w + "×" + r.h;
      card.el.title = it.url + (live ? "\\nYour app, live: applying a copy of it updates it here" : "") + "\\nDouble-click to work on it · Option-drag to duplicate";
      const playing = cv.play === it.id;
      card.el.classList.toggle("playing", playing);
      const want = playing ? "play:" + it.url : live ? "live:" + it.url : it.snap || "";
      if (card.shown !== want) {
        card.shown = want;
        card.body.innerHTML = "";
        if (playing) {
          // Played in place, as Dessn's Play: your app, usable right on the canvas.
          const f = Object.assign(document.createElement("iframe"), { name: "uit-play", src: it.url || "/", title: (it.name || "Screen") + " (playing)" });
          Object.assign(f.style, { width: r.w + "px", height: r.h + "px" });
          card.body.append(f);
          f.addEventListener("load", () => playWatch(card, f));
        } else if (live) {
          // Named so the kit doesn't load in it: just your app as it is.
          const f = Object.assign(document.createElement("iframe"), { name: "uit-explore", src: it.url || "/", tabIndex: -1, title: (it.name || "Screen") + " (live)" });
          Object.assign(f.style, { width: r.w + "px", height: r.h + "px" });
          card.body.append(f);
        } else if (it.snap) {
          const f = Object.assign(document.createElement("iframe"), { name: "uit-explore", src: it.snap, tabIndex: -1, title: it.name || "Screen" });
          f.setAttribute("aria-hidden", "true");
          Object.assign(f.style, { width: r.w + "px", height: r.h + "px" });
          card.body.append(f);
        } else card.body.append(Object.assign(document.createElement("div"), { className: "cv-wait", textContent: "Taking its picture…" }));
      }
      drawPlayBar(card, it);
    } else if (card.kind === "variant") {
      card.el.querySelector(".cv-name").textContent = it.name;
      card.el.querySelector(".cv-meta").textContent = it.concept ? "New screen" : it.state ? "State" : it.html ? "Layout" : "Styles";
      card.el.title = "Exploration, not in your code" + (it.sentAt ? " (sent to code)" : "") + ": " + (it.why || it.name) + "\\nDouble-click to open its screen";
      const flag = card.el.querySelector(".cv-flag");
      flag.textContent = it.sentAt ? "Sent to code" : "Not in your code";
      flag.classList.toggle("sent", !!it.sentAt);
      const key = JSON.stringify([it.changes, it.html]);
      if (card.shown !== key) {
        card.shown = key;
        card.body.innerHTML = "";
        if (it.req && it.req.snapshot) exPreview(card.body, it, false, it.req, { canvas: true });
        else card.body.append(Object.assign(document.createElement("div"), { className: "cv-wait", textContent: "Its snapshot is gone" }));
      }
    } else {
      card.el.querySelector(".cv-name").textContent = it.concept ? "Claude is designing…" : "Claude is sketching…";
      card.el.querySelector(".cv-meta").textContent = "";
      if (!card.shown) { card.shown = "1"; card.body.append(Object.assign(document.createElement("div"), { className: "cv-wait", textContent: it.concept ? (it.description ? "“" + it.description.slice(0, 60) + (it.description.length > 60 ? "…" : "") + "”" : "A new screen") : "Two more, branching off this one" })); }
    }
  }
  function drawCanvas() {
    if (!cv.layer) {
      cv.layer = document.createElement("div");
      cv.layer.className = "cv-layer";
      cv.layer.innerHTML = '<svg class="cv-links" width="1" height="1"><defs><marker id="cv-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z"/></marker></defs><g class="cv-flow"></g><g class="cv-branch"></g><g class="cv-user"></g></svg>';
      world.prepend(cv.layer);
    }
    cv.layer.hidden = !isCanvas();
    if (cv.secEl) cv.secEl.hidden = cv.textEl.hidden = !isCanvas();
    // On the canvas the toolbar keeps what works there, and the panel steps aside (it belongs to an open screen).
    const studioEl = document.querySelector(".studio");
    if (studioEl.classList.contains("on-canvas") !== isCanvas()) { studioEl.classList.toggle("on-canvas", isCanvas()); measureChrome(); renderSide(); loadPages(); $(".cv-tools").hidden = !isCanvas(); if ($(".cv-views")) $(".cv-views").hidden = !isCanvas() || !!COPY; drawFrameBar(); }
    $(".canvas-toggle").hidden = isCanvas();
    $(".dup").hidden = isCanvas() || !!COPY; // on the canvas each screen has its own Duplicate
    drawCvBar();
    if (!isCanvas()) return;
    collapseStates();
    // Placeholders for asks still on the way take their spot beside their parent.
    for (const p of cvPending()) if (p.x === undefined) { const par = itemById(p.parent) || itemById(p.anchor); if (par) { const r = itemRect(par); const [w, h] = (p.req && p.req.size) || [r.w, r.h]; Object.assign(p, freeSpot(r.x + r.w + CV_GAP, r.y, w, h), { w, h }); } }
    const items = [...canvas.artboards.filter(onBoard).map((it) => ["screen", it]), ...cvVariants().map((it) => ["variant", it]), ...cvPending().map((p) => ["pending", { ...p, req: { size: [p.w || 390, p.h || 844] } }]), ...cv.copies.map((it) => ["copy", it])];
    const ids = new Set(items.map(([, it]) => it.id));
    for (const [id, c] of cv.cards) if (!ids.has(id)) { c.el.remove(); cv.cards.delete(id); }
    for (const [kind, it] of items) fillCard(cv.cards.get(it.id) || makeCard(kind, it), it);
    if (cv.multi) for (const id of [...cv.multi]) if (!ids.has(id)) cv.multi.delete(id);
    cvSelect(cv.sel, true);
    // Opened from a frame's link (Copy link): straight to that frame.
    if (!cv.hashDone) {
      // Copies arrive after the screens: keep looking until the frame is there.
      const m = /frame=([^&]+)/.exec(location.hash);
      const it = m && itemById(decodeURIComponent(m[1]));
      if (!m || it) cv.hashDone = true;
      if (it) { cvSelect(it.id); cvFlyTo(it, true); }
    }
    cpLive(cv.live && cv.copies.some((c) => c.id === cv.live && c.status === "ready") ? cv.live : null);
    drawNotes();
    drawLinks();
    if (canvas.artboards.some((a) => !a.snap)) queuePictures(false);
    if (cvPending().length) { clearTimeout(cv.timer); cv.timer = setTimeout(pollCanvas, 1500); }
    if (Date.now() - cv.flowsAt > 10000) {
      cv.flowsAt = Date.now();
      fetch("/__ui-tweaks/flows", { cache: "no-store" }).then((r) => r.json()).then((d) => { cv.flows = d.flows || []; drawLinks(); }).catch(() => {});
    }
  }
  // Branch lines (parent → variation) and flow arrows (a tap from one screen to another), redrawn as things move.
  function drawLinks() {
    if (!cv.layer || !isCanvas()) return;
    const z = cam.z, sw = 1.5 / z;
    const curve = (a, b) => {
      // Right edge to left edge when b is to the right; otherwise over the top.
      if (b.x > a.x + a.w) { const x1 = a.x + a.w, y1 = a.y + Math.min(a.h / 2, 160), x2 = b.x - 2 / z, y2 = b.y + Math.min(b.h / 2, 160), mx = (x1 + x2) / 2; return ["M" + x1 + " " + y1 + " C" + mx + " " + y1 + " " + mx + " " + y2 + " " + x2 + " " + y2, mx, (y1 + y2) / 2]; }
      const x1 = a.x + a.w / 2, y1 = a.y - 36 / z, x2 = b.x + b.w / 2, y2 = b.y - 36 / z, top = Math.min(y1, y2) - 120 / z;
      return ["M" + x1 + " " + y1 + " C" + x1 + " " + top + " " + x2 + " " + top + " " + x2 + " " + y2, (x1 + x2) / 2, top + 20 / z];
    };
    let branch = "";
    for (const v of [...cvVariants(), ...cvPending(), ...cv.copies]) {
      const p = shownState(itemById(v.parent));
      if (!p) continue;
      const [d] = curve(itemRect(p), { x: v.x, y: v.y, w: v.w || itemRect(v).w, h: v.h || itemRect(v).h });
      branch += '<path d="' + d + '" stroke-width="' + sw + '"' + (v.req || v.name ? "" : ' stroke-dasharray="' + 6 / z + " " + 4 / z + '"') + "/>";
    }
    // Flow taps: a screen is its URL plus its main heading (what the flow map records).
    const boardFor = (n) => {
      const same = canvas.artboards.filter((a) => urlPath(a.url) === n.url);
      return same.find((a) => a.heading && a.heading === n.heading) || (same.length === 1 ? same[0] : null);
    };
    let flow = "";
    const seen = new Set();
    for (const f of cv.flows) {
      const a = shownState(boardFor(f.from)), b = shownState(boardFor(f.to));
      if (!a || !b || a === b || seen.has(a.id + ">" + b.id)) continue;
      seen.add(a.id + ">" + b.id);
      const [d, lx, ly] = curve(itemRect(a), itemRect(b));
      flow += '<path d="' + d + '" stroke-width="' + sw + '" marker-end="url(#cv-head)"/>';
      if (f.via) flow += '<text x="' + lx + '" y="' + ly + '" style="font-size:' + 12 / z + "px;stroke-width:" + 4 / z + 'px">' + esc(f.via.length > 24 ? f.via.slice(0, 23) + "…" : f.via) + "</text>";
    }
    // A concept and the screen it's reached from: dashed, it isn't a real tap yet.
    for (const v of [...cvVariants(), ...cvPending()]) {
      if (!v.concept || !v.from || v.parent) continue;
      const f = itemById(v.from);
      if (!f) continue;
      const [d] = curve(itemRect(f), { x: v.x, y: v.y, w: v.w || itemRect(v).w, h: v.h || itemRect(v).h });
      branch += '<path class="cv-reach" d="' + d + '" stroke-width="' + sw + '" stroke-dasharray="' + 6 / z + " " + 5 / z + '" marker-end="url(#cv-head)"/>';
    }
    // Your arrows (⇧L): frame to frame, selectable, kept in canvas.json.
    let user = "";
    for (const a of cvArrows()) {
      const f = shownState(itemById(a.from)), t = shownState(itemById(a.to));
      if (!f || !t) continue;
      const [d] = curve(itemRect(f), itemRect(t));
      user += '<path class="hit" data-id="' + esc(a.id) + '" d="' + d + '" stroke-width="' + 14 / z + '"/><path class="ua' + (cv.note === a.id ? " on" : "") + '" d="' + d + '" stroke-width="' + 2 / z + '" marker-end="url(#cv-head-u)"/>';
    }
    cv.layer.querySelector(".cv-user").innerHTML = user;
    if (!cv.layer.querySelector("#cv-head-u")) cv.layer.querySelector("defs").insertAdjacentHTML("beforeend", '<marker id="cv-head-u" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z"/></marker>');
    const mu = cv.layer.querySelector("#cv-head-u");
    mu.setAttribute("markerWidth", 11 / z);
    mu.setAttribute("markerHeight", 11 / z);
    cv.layer.querySelector(".cv-branch").innerHTML = branch;
    cv.layer.querySelector(".cv-flow").innerHTML = flow;
    const m = cv.layer.querySelector("#cv-head");
    m.setAttribute("markerWidth", 9 / z);
    m.setAttribute("markerHeight", 9 / z);
    drawSelBox();
    drawStates();
  }
  // Several selected: one box around them all with its size under it, as in Dessn.
  // ---------- States: a page's states under it, as in Dessn ----------
  // Frames named "Page · state" (or made from one states page) are the states of one page. The selected screen
  // shows them in a strip under it: click one to go to it, + to add one (capture it yourself, or ask Claude).
  const stateBase = (a) => (a.group && a.group.startsWith("states:") ? a.group.slice(7) : (a.name || a.url || "").split(" · ")[0].trim());
  function statesOf(a) {
    const b = stateBase(a);
    return canvas.artboards.filter((x) => stateBase(x) === b); // in the order they were added
  }
  // One frame per page: the state on show sits on the canvas, the others wait in its tray (stateOff).
  const onBoard = (a) => !a.stateOff;
  const shownState = (a) => (a && a.stateOff ? statesOf(a).find(onBoard) || a : a);
  // Each page keeps exactly one state on the canvas: the selected one, else the one already shown, else the first.
  function collapseStates() {
    const groups = new Map();
    for (const a of canvas.artboards) { const b = stateBase(a); if (!groups.has(b)) groups.set(b, []); groups.get(b).push(a); }
    let changed = false;
    for (const list of groups.values()) {
      const on = list.filter(onBoard);
      const keep = list.length < 2 ? list[0] : on.find((a) => a.id === cv.sel) || on[0] || list[0];
      for (const a of list) { const off = a !== keep; if (!!a.stateOff !== off) { if (off) a.stateOff = true; else delete a.stateOff; changed = true; } }
    }
    if (changed) save();
  }
  // Switch a page to one of its states: it takes the page's place on the canvas.
  function showState(a) {
    if (!a || !a.stateOff) return;
    const cur = statesOf(a).find((x) => x !== a && onBoard(x));
    if (cur) { const p = { x: cur.x, y: cur.y }; cur.x = a.x; cur.y = a.y; a.x = p.x; a.y = p.y; cur.stateOff = true; }
    delete a.stateOff;
    // The selection moves with the page to the state now on show (else redrawing would switch it back).
    if (cv.sel && statesOf(a).some((x) => x.id === cv.sel)) { cv.sel = a.id; if (cv.multi) cv.multi = new Set([a.id]); }
    save();
    drawCanvas();
  }
  const stateName = (a) => (a.state || (a.name || "").split(" · ").slice(1).join(" · ") || "Default");
  function drawStates() {
    if (!cv.layer) return;
    let st = cv.layer.querySelector(".cv-states");
    const it = !cvMultiOn() && itemById(cv.sel);
    if (!it || !canvas.artboards.includes(it) || cv.play || cv.editing) { if (st) st.hidden = true; return; }
    if (!st) {
      st = Object.assign(document.createElement("div"), { className: "cv-states" });
      cv.layer.append(st);
      st.addEventListener("pointerdown", (e) => e.stopPropagation());
      st.addEventListener("dblclick", (e) => { e.stopPropagation(); const b = e.target.closest("[data-state]"); if (b) cvOpen(itemById(b.dataset.state)); });
      st.addEventListener("click", (e) => {
        e.stopPropagation();
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.state) { const a = itemById(b.dataset.state); if (a && a.id !== cv.sel) cvSelect(a.id); return; }
        if (b.classList.contains("cs-add")) addStatePop(itemById(cv.sel), b);
      });
    }
    const list = statesOf(it), r = itemRect(it);
    st.hidden = false;
    Object.assign(st.style, { left: r.x + "px", top: "calc(" + (r.y + r.h) + "px + 48px * var(--iz))" }); // under the frame's actions
    const key = list.map((a) => a.id + ":" + (a.snap || "") + ":" + a.name).join("|");
    if (st.dataset.key !== key) {
      st.dataset.key = key;
      const [w, h] = size(it);
      const k = 56 / w;
      st.innerHTML = (list.length > 1 ? '<span class="cs-title">' + esc(stateBase(it)) + " · " + list.length + " states</span>" : "") + '<div class="cs-row">' +
        (list.length > 1 ? list.map((a) => '<button class="cs-thumb" data-state="' + esc(a.id) + '" title="Show ' + esc(a.name || "") + ' here (double-click to open it)"><span class="cs-pic">' + (a.snap ? '<iframe tabindex="-1" aria-hidden="true" src="' + esc(a.snap) + '" style="width:' + size(a)[0] + "px;height:" + size(a)[1] + "px;scale:" + k + '"></iframe>' : "") + '</span><span class="cs-name">' + esc(stateName(a)) + "</span></button>").join("") : "") +
        '<button class="cs-add' + (list.length > 1 ? "" : " solo") + '" title="Add a state of this page: empty, loading, error…">' + (list.length > 1 ? "<span>+</span>" : "+ Add state") + "</button></div>";
      void h;
    }
    for (const b of st.querySelectorAll("[data-state]")) b.classList.toggle("on", b.dataset.state === it.id);
  }
  // Add a state: name it, then capture it from the app (Play, reach it, Extract) or ask Claude to make it.
  function addStatePop(it, button) {
    if (!it) return;
    const base = stateBase(it);
    const pop = cpPop(button, '<h4>Add a state to “' + esc(base) + '”</h4><p>Like empty, loading or an error. Capture it from your app, or ask Claude to make it reachable and add it here.</p><input class="cs-in" placeholder="Name it: Empty, Loading, Error…" spellcheck="false" /><div class="cs-sugg"><button>Empty</button><button>Loading</button><button>Error</button><button>Long text</button></div><div class="cn-actions"><button class="cn-cancel">Cancel</button><button class="cs-cap" title="Play the screen here; use it until it shows the state, then Extract state">Capture it</button><button class="cn-go">Ask Claude ⌘↵</button></div>');
    const input = pop.querySelector(".cs-in");
    input.focus();
    for (const b of pop.querySelectorAll(".cs-sugg button")) b.addEventListener("click", () => { input.value = b.textContent; input.focus(); });
    const name = () => input.value.trim();
    const need = () => { if (name()) return true; input.focus(); note("Name the state first."); return false; };
    pop.querySelector(".cs-cap").addEventListener("click", () => {
      if (!need()) return;
      pop.hidden = true;
      cv.addState = { src: it.id, name: name() };
      cvPlay(it.id);
      note("Use the screen until it shows “" + name() + "”, then Extract state: it's saved as “" + base + " · " + name() + "”.");
    });
    const askIt = async () => {
      if (!need()) return;
      const list = statesOf(it), last = list.reduce((m, a) => (a.x > m.x ? a : m), it), [w, h] = size(it);
      const spot = freeSpot(last.x + w + 80, last.y, w, h);
      const instruction = "Add a “" + name() + "” state to the “" + base + "” screen for the UI tweak kit's studio (it is at " + (it.url || "/") + "). " +
        "If that state can't be reached by URL, use the app's development-only hooks (?screen=<name>, ?fixture=<name> with made-up data that is never written back and is ignored outside development), adding a fixture if needed. " +
        'Then add it to .ui-tweaks/canvas.json as one artboard named "' + base + " · " + name() + '" with its URL, "device": "' + (it.device || "i16") + '", "x": ' + spot.x + ', "y": ' + spot.y + ", keeping every other artboard as it is.";
      try {
        const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "edit", instruction, element: null, page: { url: it.url || "/" } }) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
        pop.hidden = true;
        note("Asked Claude for “" + name() + "”: it appears beside the other states when it's done (Threads shows progress).");
        loadPages();
      } catch (err) { note("Couldn't ask Claude: " + err.message); }
    };
    pop.querySelector(".cn-go").addEventListener("click", askIt);
    input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) askIt(); if (e.key === "Escape") pop.hidden = true; });
  }
  function drawSelBox() {
    if (!cv.layer) return;
    let b = cv.layer.querySelector(".cv-selbox");
    const items = cvMultiOn() ? [...cv.multi].map(itemById).filter(Boolean) : [];
    if (items.length < 2) { if (b) b.hidden = true; return; }
    if (!b) { b = Object.assign(document.createElement("div"), { className: "cv-selbox" }); b.innerHTML = "<span></span>"; cv.layer.append(b); }
    const rs = items.map(itemRect), x = Math.min(...rs.map((r) => r.x)), y = Math.min(...rs.map((r) => r.y));
    const w = Math.max(...rs.map((r) => r.x + r.w)) - x, h = Math.max(...rs.map((r) => r.y + r.h)) - y;
    b.hidden = false;
    Object.assign(b.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" });
    b.firstChild.textContent = Math.round(w) + " × " + Math.round(h);
  }
  function drawCvBar() {
    const bar = $(".cv-bar");
    if (!bar) return;
    bar.hidden = !isCanvas();
    if (!isCanvas()) return;
    const n = cvVariants().length;
    const nc = cv.copies.length;
    bar.querySelector(".cv-count").textContent = canvas.artboards.length + " screens" + (nc ? " · " + nc + " cop" + (nc === 1 ? "y" : "ies") : "") + (n ? " · " + n + " variation" + (n === 1 ? "" : "s") : "") + (cv.queue.length ? " · picturing " + cv.queue.length + "…" : "");
  }
  // The canvas area left of the panel (all of it with the panels hidden).
  function openW() { return viewport.clientWidth - (viewport.classList.contains("side-open") && !document.querySelector(".studio.full") ? 336 : 0); }
  // Canvas colour: yours, kept with the view; empty follows the theme.
  function paintCanvas() {
    viewport.style.background = isCanvas() && view.cvBg ? view.cvBg : "";
    if (!view.cvBg) return viewport.style.removeProperty("--dot");
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(view.cvBg.slice(i, i + 2), 16));
    viewport.style.setProperty("--dot", (r * 299 + g * 587 + b * 114) / 1000 > 140 ? "0,0,0" : "255,255,255");
  }
  function fitCanvas(tries = 0) {
    // Not laid out yet (the first frame of a page load): once it is.
    if (viewport.clientHeight < 240 || viewport.clientWidth < 240) { if (tries < 30) setTimeout(() => fitCanvas(tries + 1), 100); return; }
    const rects = [...canvas.artboards.filter(onBoard), ...cvVariants(), ...cv.copies].map(itemRect);
    if (!rects.length) return;
    const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y)) - 40;
    const w = Math.max(...rects.map((r) => r.x + r.w)) - x, h = Math.max(...rects.map((r) => r.y + r.h)) - y;
    const z = Math.max(0.02, Math.min(1, (openW() - 96) / w, (viewport.clientHeight - 140) / h));
    glideCam({ z, x: (openW() - w * z) / 2 - x * z, y: 48 - y * z });
  }

  // ---------- copies ----------
  // Duplicate a screen: a real copy of the app (its own branch tweak/<name>, checkout and dev server) on the
  // canvas, live. Double-click it to use it in place; Prompt asks Claude to change it, Edit opens it in its own
  // studio for hand tweaks; Apply puts what changed into your app (the live original updates; Undo takes it out) and keeps it on its branch, Delete drops it.
  const CP_STATUS = { copying: "Copying the app…", preparing: "Getting it ready…", installing: "Installing its dependencies…", starting: "Starting its dev server…", stopped: "Paused", failed: "It didn’t start" };
  function cpSize(c) {
    const parent = canvas.artboards.find((a) => a.id === c.from);
    return parent ? size(parent) : size({ device: c.device || "i16" });
  }
  async function cpLoad() {
    clearTimeout(cpLoad.timer);
    try {
      const [list, status] = await Promise.all([
        fetch("/__ui-tweaks/copies", { cache: "no-store" }).then((r) => r.json()),
        fetch("/__ui-tweaks/status", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      const asks = status.asks || [];
      const old = new Map(cv.copies.map((c) => [c.id, c]));
      cv.copies = (list.copies || []).map((c) => {
        const mine = asks.filter((a) => a.dir === c.dir);
        const busy = mine.some((a) => a.status === "waiting" || a.status === "running");
        const was = old.get(c.id);
        // A drag in progress keeps its place until it's saved.
        const pos = was && was.dragging ? { x: was.x, y: was.y, dragging: true } : {};
        return { ...c, ...pos, parent: c.from, busy, req: { size: cpSize(c) } };
      });
      if (!cv.autoStarted) {
        cv.autoStarted = true;
        // After a restart the copies are paused: the newest few start again on their own.
        cv.copies.filter((c) => c.status === "stopped" && !c.missing).sort((a, b) => b.at - a.at).slice(0, 3).forEach((c) => cpStart(c, true));
      }
    } catch {}
    cv.copiesAt = Date.now();
    // Asks made on a screen go to its new copy once the copy's files are there.
    for (const [id, text] of cv.pendingAsks || []) {
      const c = cv.copies.find((x) => x.id === id);
      if (!c) { cv.pendingAsks.delete(id); continue; }
      if (c.status === "copying") continue;
      cv.pendingAsks.delete(id);
      sideSend(c, "copy", text);
    }
    if (isCanvas()) drawCanvas();
    renderSide();
    // The Screens list names the copies too: redrawn when one comes, goes, is renamed or changes state.
    const sig = cv.copies.map((c) => [c.id, c.name, c.status, c.changed].join(":")).join("|");
    if (sig !== cv.copiesSig) { cv.copiesSig = sig; if (view.pages) loadPages(); }
    const settling = cv.copies.some((c) => c.busy || !["ready", "stopped", "failed"].includes(c.status));
    cpLoad.timer = setTimeout(cpLoad, settling ? 1500 : 5000);
  }
  async function cpCall(method, url, body) {
    const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || "Something went wrong");
    return out;
  }
  // Option/⌘-drag: an outline of the screen follows the pointer; letting go makes the copy there.
  function cvDupDrag(e, id) {
    const a = itemById(id);
    if (!a) return;
    e.preventDefault();
    cvSelect(id);
    const r = itemRect(a);
    const ghost = Object.assign(document.createElement("div"), { className: "cv-ghost" });
    ghost.innerHTML = '<span></span>';
    ghost.querySelector("span").textContent = "Copy of " + (a.name || a.url);
    Object.assign(ghost.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
    cv.layer.append(ghost);
    const start = { x: e.clientX, y: e.clientY };
    let at = { x: r.x, y: r.y }, moved = false;
    const target = e.currentTarget;
    try { target.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
      moved = true;
      ghost.classList.add("on");
      at = { x: Math.round((r.x + (ev.clientX - start.x) / cam.z) / 8) * 8, y: Math.round((r.y + (ev.clientY - start.y) / cam.z) / 8) * 8 };
      ghost.style.left = at.x + "px";
      ghost.style.top = at.y + "px";
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      ghost.remove();
      if (moved) cpDuplicate(a, at);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  }
  // Holding Option or ⌘ over the canvas shows the copy cursor on screens.
  const dupKeys = (e) => viewport.classList.toggle("dup-mode", isCanvas() && (e.altKey || e.metaKey));
  addEventListener("keydown", dupKeys);
  addEventListener("keyup", dupKeys);
  addEventListener("blur", () => viewport.classList.remove("dup-mode"));
  async function cpDuplicate(a, at) {
    if (!a) return;
    const [w, h] = size(a);
    const pr = itemRect(a);
    const spot = at || freeSpot(pr.x + pr.w + CV_GAP, pr.y, w, h);
    try {
      const c = await cpCall("POST", "/__ui-tweaks/copies", { name: (a.name || a.url) + " copy", url: a.url, device: a.device, from: a.id, x: spot.x, y: spot.y });
      note("Copying the app for “" + c.name + "” on the branch " + c.branch + ". It appears live on the canvas when its dev server is up.");
      if (!isCanvas()) setMode("canvas");
      await cpLoad();
      return c;
    } catch (e) { note("Couldn’t make a copy: " + e.message); return null; }
  }
  async function cpStart(c, quiet) {
    try { await cpCall("POST", "/__ui-tweaks/copies/" + c.id + "/start"); if (!quiet) note("Starting “" + c.name + "”…"); } catch (e) { if (!quiet) note("Couldn’t start it: " + e.message); }
    cpLoad();
  }
  function cpLive(id) {
    cv.live = id;
    for (const [cid, card] of cv.cards) card.el.classList.toggle("live", card.kind === "copy" && cid === id);
  }
  // Centre the camera on a card, zoomed so it fits (not past 100%).
  function cvFlyTo(it, live) {
    if (!it) return;
    const r = itemRect(it);
    const z = live ? Math.min(1, (openW() - 120) / r.w, (viewport.clientHeight - 150) / r.h) : Math.max(cam.z, Math.min(0.6, (viewport.clientHeight - 200) / r.h));
    glideCam({ z, x: (openW() - r.w * z) / 2 - r.x * z, y: live ? 56 - r.y * z : (viewport.clientHeight - 80 - r.h * z) / 2 - r.y * z });
  }
  function cpOpen(c) {
    if (!c) return;
    if (c.status !== "ready") return c.status === "stopped" || c.status === "failed" ? cpStart(c) : note(CP_STATUS[c.status] || "Not ready yet");
    cvSelect(c.id);
    cpLive(c.id);
    cvFlyTo(c, true); // zoom in on it: the canvas is the focus view
  }
  function cpPop(button, html) {
    const pop = $(".cp-pop");
    pop.innerHTML = html;
    anchorPop(pop, button, 320);
    pop.hidden = false;
    // The actions sit under the copy, often near the bottom: open upward when there's no room below.
    const r = button.getBoundingClientRect();
    if (r.bottom + 6 + pop.offsetHeight > innerHeight - 8) pop.style.top = Math.max(8, Math.round(r.top - 6 - pop.offsetHeight)) + "px";
    pop.querySelector(".cn-cancel").addEventListener("click", () => { pop.hidden = true; });
    return pop;
  }
  function cpPrompt(c, button) {
    const pop = cpPop(button, '<h4>Ask Claude to change this copy</h4><p>Claude edits the copy on <b>' + esc(c.branch) + '</b>; you see it change live. Your checkout isn’t touched.</p><textarea rows="4" placeholder="e.g. Make the QR card the hero: bigger, centred, with the next event under it"></textarea><div class="cn-actions"><button class="cn-cancel">Cancel</button><button class="cn-go primary">Ask Claude</button></div>');
    const ta = pop.querySelector("textarea");
    ta.focus();
    ta.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) pop.querySelector(".cn-go").click(); if (e.key === "Escape") pop.hidden = true; });
    pop.querySelector(".cn-go").addEventListener("click", async () => {
      const instruction = ta.value.trim();
      if (!instruction) return ta.focus();
      try {
        await cpCall("POST", "/__ui-tweaks/ask", { kind: "edit", instruction, dir: c.dir, page: { url: c.path } });
        pop.hidden = true;
        note("Claude is changing “" + c.name + "”. It updates live on the canvas.");
        cpLoad();
      } catch (e) { note("Couldn’t ask Claude: " + e.message); }
    });
  }
  function cpApply(c, button) {
    if (!c.changed) return note("Nothing has changed in “" + c.name + "” yet: tweak it or ask Claude first.");
    const pop = cpPop(button, '<h4>Apply to your app</h4><p>Puts the ' + c.changed + ' changed file' + (c.changed === 1 ? "" : "s") + ' into your app, so the live screen updates (uncommitted: review and commit as usual), and puts the copy away. It’s also kept on <b>' + esc(c.branch) + '</b>.</p><div class="cn-actions"><button class="cn-cancel">Cancel</button><button class="cn-go primary">Apply</button></div>');
    pop.querySelector(".cn-go").addEventListener("click", async (e) => {
      const go = e.currentTarget;
      go.disabled = true;
      try {
        const out = await cpCall("POST", "/__ui-tweaks/copies/" + c.id + "/apply", {});
        pop.hidden = true;
        note("Applied “" + c.name + "” to your app: " + out.files.length + " file" + (out.files.length === 1 ? "" : "s") + " changed. Also on " + out.branch + ".", { label: "Undo", run: async () => {
          try { await cpCall("POST", "/__ui-tweaks/copies/" + out.undo + "/undo"); note("Took “" + c.name + "” back out of your app. It’s still on " + out.branch + "."); } catch (err) { note("Couldn’t undo it: " + err.message); }
          drawCanvas();
        } });
        if (cv.live === c.id) cpLive(null);
        if (c.from) (cv.wasLive = cv.wasLive || new Set()).add(c.from);
        cpLoad();
      } catch (err) { go.disabled = false; note("Couldn’t apply it: " + err.message); }
    });
  }
  function cpDelete(c, button) {
    const pop = cpPop(button, '<h4>Delete “' + esc(c.name) + '”?</h4><p>Removes the copy and its branch <b>' + esc(c.branch) + '</b>, with everything explored in it. This can’t be undone.</p><div class="cn-actions"><button class="cn-cancel">Cancel</button><button class="cn-go danger">Delete</button></div>');
    pop.querySelector(".cn-go").addEventListener("click", async () => {
      try {
        await cpCall("DELETE", "/__ui-tweaks/copies/" + c.id);
        pop.hidden = true;
        if (cv.live === c.id) cpLive(null);
        note("Deleted “" + c.name + "” and its branch.");
        cpLoad();
      } catch (e) { note("Couldn’t delete it: " + e.message); }
    });
  }
  // Edit: the copy's own studio (its dev server runs the kit) opens over the canvas, transparent, with the
  // copy's screen where its card is and the design panel on the right edge, where the canvas's panel sits.
  // Done, Esc or a click beside the screen closes it.
  const SIDE_W = 336;
  function cpEdit(c, at) {
    if (cv.editing === c.id) return cpEditDone();
    if (c.status !== "ready") return cpOpen(c);
    cv.compare = null;
    cpLive(null);
    cv.editing = c.id;
    // Put the card where the editor will show the screen: centred left of the panel, fitted, at most 100%.
    const r = itemRect(c);
    const [w, h] = c.req.size;
    const availW = viewport.clientWidth - SIDE_W, availH = viewport.clientHeight - 48;
    const z = Math.min(1, (availW - 96) / w, (availH - 64) / h);
    cam = { z, x: availW / 2 - (r.x + w / 2) * z, y: 48 + availH / 2 - (r.y + h / 2) * z };
    applyCam();
    const f = Object.assign(document.createElement("iframe"), { className: "cp-editor", title: "Editing " + c.name, src: c.url + "/__ui-tweaks/studio?embed=1&path=" + encodeURIComponent(c.path || "/") + (at ? "&pick=" + at.join(",") : "") });
    f.allow = "clipboard-read; clipboard-write";
    viewport.append(f);
    cv.editor = { frame: f, origin: new URL(c.url).origin };
    viewport.classList.add("editing-copy");
    drawCanvas();
  }
  function cpEditDone() {
    if (!cv.editing) return;
    if (cv.editor) cv.editor.frame.remove();
    cv.editor = null;
    const id = cv.editing;
    cv.editing = null;
    viewport.classList.remove("editing-copy");
    cvSelect(id);
    drawCanvas();
  }
  addEventListener("message", (e) => { if (cv.editor && e.origin === cv.editor.origin && e.data && e.data.uit === "embed-exit") cpEditDone(); });

  // Swipe: your live app and the copy in one frame, a handle between them.
  function cpCompare(c) {
    if (c.status !== "ready") return cpOpen(c);
    cv.compare = cv.compare === c.id ? null : c.id;
    if (cv.compare) cpLive(null);
    drawCanvas();
  }
  function swipe(card, c, w, h) {
    const wrap = Object.assign(document.createElement("div"), { className: "cp-swipe", title: "Drag to compare: your live app on the left, the copy on the right" });
    Object.assign(wrap.style, { width: w + "px", height: h + "px" });
    wrap.style.setProperty("--pos", "50%");
    const before = Object.assign(document.createElement("iframe"), { name: "uit-explore", src: c.path || "/", tabIndex: -1, title: "Your app (live)" });
    const afterBox = Object.assign(document.createElement("div"), { className: "cp-after" });
    const after = Object.assign(document.createElement("iframe"), { src: c.url + (c.path || "/"), tabIndex: -1, title: c.name });
    for (const f of [before, after]) Object.assign(f.style, { width: w + "px", height: h + "px" });
    afterBox.append(after);
    wrap.append(before, afterBox, Object.assign(document.createElement("div"), { className: "cp-handle" }), Object.assign(document.createElement("span"), { className: "cp-lbl l", textContent: "Your app" }), Object.assign(document.createElement("span"), { className: "cp-lbl r", textContent: "Copy" }));
    const at = (e) => { const r = wrap.getBoundingClientRect(); wrap.style.setProperty("--pos", Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)) + "%"); };
    wrap.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      cvSelect(c.id);
      try { wrap.setPointerCapture(e.pointerId); } catch {}
      at(e);
      const move = (ev) => at(ev);
      const up = () => { wrap.removeEventListener("pointermove", move); wrap.removeEventListener("pointerup", up); };
      wrap.addEventListener("pointermove", move);
      wrap.addEventListener("pointerup", up);
    });
    card.body.append(wrap);
  }

  // ---------- the canvas's panel: what's selected, on the right edge ----------
  const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : new Date(t).toLocaleDateString(); };
  var side = { key: null, tab: "design" };
  function sideTab(tab) {
    side.tab = tab;
    for (const t of document.querySelectorAll(".cv-side .sd-tabs button")) t.classList.toggle("on", t.dataset.tab === tab);
    for (const p of document.querySelectorAll(".cv-side .sd-pane")) p.hidden = p.dataset.pane !== tab;
    side.codeSig = null;
    const it = cv.sel ? itemById(cv.sel) : null;
    if (tab === "code" && it) sideCode(it);
  }
  // Code: what the copy changed, file by file, the way it will go into your app.
  async function sideCode(it) {
    const sig = it.id + "|" + (it.versions || []).length + "|" + it.changed;
    if (side.codeSig === sig) return;
    side.codeSig = sig;
    const box = $(".cv-side .sd-code");
    if (!box) return;
    if (!box.childElementCount) box.innerHTML = '<div class="sd-hint">Loading…</div>';
    let d;
    try { d = await cpCall("GET", "/__ui-tweaks/copies/" + it.id + "/diff"); } catch (e) { box.innerHTML = ""; box.append(Object.assign(document.createElement("div"), { className: "sd-hint", textContent: "Couldn’t read the changes: " + e.message })); return; }
    if (side.codeSig !== sig) return;
    const open = new Set([...box.querySelectorAll(".sd-file.open")].map((f) => f.dataset.path));
    box.innerHTML = "";
    if (!d.files.length) { box.append(Object.assign(document.createElement("div"), { className: "sd-hint", textContent: "Nothing changed yet. Ask Claude or Edit the copy; what changes shows here as code, exactly as Apply will put it into your app." })); return; }
    const head = Object.assign(document.createElement("h5"), { textContent: d.files.length + " file" + (d.files.length === 1 ? "" : "s") + " changed" + (d.more ? " (+" + d.more + " more)" : "") });
    box.append(head);
    drawPatches(box, d.files, open);
  } // var: renderSide can run before this line does
  // Changed files as collapsible diffs (the Code tab and See all versions).
  function drawPatches(box, files, open) {
    for (const f of files) {
      const el = Object.assign(document.createElement("div"), { className: "sd-file" + (open.has(f.path) || d.files.length === 1 ? " open" : "") });
      el.dataset.path = f.path;
      const top = Object.assign(document.createElement("button"), { className: "sd-file-top", title: f.path });
      const name = f.path.split("/").pop();
      top.innerHTML = '<span class="sd-chev">›</span><span class="sd-fname"></span><span class="sd-fdir"></span><span class="sd-add"></span><span class="sd-del"></span>';
      top.querySelector(".sd-fname").textContent = name;
      top.querySelector(".sd-fdir").textContent = f.path.slice(0, -name.length);
      top.querySelector(".sd-add").textContent = "+" + f.added;
      top.querySelector(".sd-del").textContent = "−" + f.removed;
      top.addEventListener("click", () => el.classList.toggle("open"));
      const pre = document.createElement("pre");
      for (const line of f.patch.split("\\n")) {
        if (/^(diff --git|index |--- |\\+\\+\\+ |new file mode|deleted file mode|similarity|rename )/.test(line)) continue;
        const l = document.createElement("div");
        l.className = line.startsWith("@@") ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "del" : "";
        l.textContent = line.startsWith("@@") ? line.replace(/^@@[^@]*@@ ?/, "⋯ ") : line.slice(1) || " ";
        pre.append(l);
      }
      if (f.cut) pre.append(Object.assign(document.createElement("div"), { className: "hunk", textContent: "⋯ (cut short: a long change)" }));
      el.append(top, pre);
      box.append(el);
    }
  }
  // ---------- See all versions (⇧⌘Y), as in Dessn ----------
  async function allVersions(it) {
    if (!it || !cv.copies.includes(it)) return note("Select a copy to see its versions.");
    let m = $(".av-sheet");
    if (!m) {
      m = Object.assign(document.createElement("div"), { className: "av-sheet" });
      m.innerHTML = '<div class="av-card"><div class="av-top"><b class="av-title"></b><span class="av-sub"></span><button class="av-x" title="Close (Esc)">×</button></div><div class="av-main"><div class="av-list"></div><div class="av-detail"></div></div></div>';
      m.addEventListener("pointerdown", (e) => { if (e.target === m) m.hidden = true; });
      m.querySelector(".av-x").addEventListener("click", () => (m.hidden = true));
      addEventListener("keydown", (e) => { if (e.key === "Escape" && !m.hidden) { e.stopPropagation(); m.hidden = true; } }, true);
      document.body.append(m);
    }
    m.hidden = false;
    m.querySelector(".av-title").textContent = it.name;
    const vs = (it.versions || []).slice().reverse();
    m.querySelector(".av-sub").textContent = vs.length + " version" + (vs.length === 1 ? "" : "s") + " · " + it.branch;
    const list = m.querySelector(".av-list"), detail = m.querySelector(".av-detail");
    list.innerHTML = "";
    if (!vs.length) { detail.innerHTML = '<div class="sd-hint">No versions yet: each change Claude or you make to the copy is kept here.</div>'; return; }
    const show = async (v, i, row) => {
      for (const r of list.children) r.classList.toggle("on", r === row);
      detail.innerHTML = '<div class="av-head"><div><b></b><small></small></div></div><div class="av-files"><div class="sd-hint">Loading…</div></div>';
      detail.querySelector("b").textContent = v.label;
      detail.querySelector("small").textContent = (i === 0 ? "Now · " : "") + new Date(v.at).toLocaleString() + " · version " + v.n;
      if (i > 0) {
        const r = Object.assign(document.createElement("button"), { className: "primary", textContent: "Restore this version", title: "Bring the copy back to this version (what's there now is kept as a version too)" });
        r.addEventListener("click", async () => {
          r.disabled = true;
          try { await cpCall("POST", "/__ui-tweaks/copies/" + it.id + "/restore", { n: v.n }); note("Restored “" + v.label + "”."); m.hidden = true; } catch (e) { note("Couldn’t restore it: " + e.message); r.disabled = false; }
          cpLoad();
        });
        detail.querySelector(".av-head").append(r);
      }
      const files = detail.querySelector(".av-files");
      try {
        const d = await cpCall("GET", "/__ui-tweaks/copies/" + it.id + "/versions/" + v.n);
        if (!row.classList.contains("on")) return;
        files.innerHTML = "";
        if (!d.files.length) return files.append(Object.assign(document.createElement("div"), { className: "sd-hint", textContent: d.start ? "Where the copy started: your app as it was when you made it, uncommitted changes included. Later versions show what changed from here." : "No file changes in this version." }));
        files.append(Object.assign(document.createElement("h5"), { textContent: "What changed · " + d.files.length + " file" + (d.files.length === 1 ? "" : "s") + (d.more ? " (+" + d.more + " more)" : "") }));
        drawPatches(files, d.files, new Set(d.files.length <= 3 ? d.files.map((f) => f.path) : []));
      } catch (e) { files.innerHTML = ""; files.append(Object.assign(document.createElement("div"), { className: "sd-hint", textContent: "Couldn’t read it: " + e.message })); }
    };
    vs.forEach((v, i) => {
      const row = Object.assign(document.createElement("button"), { className: "av-v" + (i === 0 ? " now" : "") });
      row.innerHTML = "<i></i><span><b></b><small></small></span>";
      row.querySelector("b").textContent = v.label;
      row.querySelector("small").textContent = (i === 0 ? "Now · " : "") + ago(v.at);
      row.addEventListener("click", () => show(v, i, row));
      list.append(row);
    });
    show(vs[0], 0, list.firstChild);
  } // var: renderSide can run before this line does
  function sideAsk() {
    renderSide();
    const ta = $(".cv-side textarea");
    if (ta) ta.focus();
  }
  async function sideSend(it, kind, text) {
    if (!text) return;
    const parts = kind === "screen" ? pointsText(it.id) : "";
    if (parts) { text += parts; cv.points = []; if (cvTool === "point") setTool("select"); insDraw(); }
    if (kind === "copy") {
      try {
        await cpCall("POST", "/__ui-tweaks/ask", { kind: "edit", instruction: text, dir: it.dir, page: { url: it.path } });
        note("Claude is changing “" + it.name + "”. It updates live, and each change is kept as a version.");
        cpLoad();
        loadPages(); // the new thread shows, and the list keeps itself current while Claude works
        return true;
      } catch (e) { note("Couldn’t ask Claude: " + e.message); return false; }
    }
    // A screen: Claude works on a copy of it, never on your app directly.
    const c = await cpDuplicate(it);
    if (!c) return false;
    cv.pendingAsks = cv.pendingAsks || new Map();
    cv.pendingAsks.set(c.id, text);
    cvSelect(c.id);
    note("Making a copy of “" + (it.name || it.url) + "”; Claude changes it as soon as it's ready.");
    return true;
  }
  function renderSide() {
    drawSelBox();
    drawStates();
    const aside = $(".cv-side");
    const box = aside.querySelector(".sd-body");
    const it = cv.sel ? itemById(cv.sel) : null;
    const kind = !it ? null : cv.copies.includes(it) ? "copy" : canvas.artboards.includes(it) ? "screen" : null;
    const show = isCanvas() && !cv.editing;
    aside.hidden = !show;
    viewport.classList.toggle("side-open", show);
    if (!show) { side.key = null; return; }
    if (cvTool === "inspect") return sideInspect(box);
    if (cvMultiOn()) return sideMulti(box);
    if (!kind) return sideCanvas(box);
    const key = kind + ":" + it.id;
    if (side.key !== key) {
      side.key = key;
      side.vsig = null;
      side.codeSig = null;
      box.innerHTML = kind === "copy"
        ? '<div class="sd-tabs"><button class="on" data-tab="design">Design</button><button data-tab="code">Code</button></div><div class="sd-pane" data-pane="design">' +
          '<div class="sd-sec"><div class="sd-head"><span class="cv-tag">Copy</span><b class="sd-name" title="Double-click to rename"></b></div><div class="sd-meta"></div><div class="sd-modes"><button data-a="play" title="Use the copy right here (↵)">Play</button><button data-a="edit" title="Design it: select layers and change them in the panel (or double-click a layer)">Edit</button><button data-a="compare" title="Swipe between your live app and this copy">Compare</button></div></div>' +
          '<div class="sd-sec"><h5>Ask Claude</h5><div class="sd-ask"><textarea placeholder="Ask Claude to change this copy…"></textarea><button title="Send (⌘↵)">Ask ⌘↵</button></div><div class="sd-busy" hidden>Claude is working on it…</div></div>' +
          '<div class="sd-sec sd-grow"><h5>Versions <button class="sd-allv" title="See all versions (⇧⌘Y)">See all</button></h5><div class="sd-versions"></div></div></div>' +
          '<div class="sd-pane" data-pane="code" hidden><div class="sd-sec sd-grow sd-code"></div></div>' +
          '<div class="sd-foot"><span class="sd-count"></span><button class="danger" data-a="delete" title="Delete the copy and its branch">Delete</button><button class="primary" data-a="apply" title="Put what changed into your app (the live screen updates); it’s kept on its branch too">Apply to app</button></div>'
        : '<div class="sd-sec"><div class="sd-head"><b class="sd-name"></b></div><div class="sd-meta"></div><div class="sd-modes"><button data-a="splay" title="Use the screen right here, then extract its states or record a flow (↵)">Play</button><button data-a="open" title="Work on it at full size (or double-click it)">Open</button><button data-a="dup" title="A real copy of your app to change (or Option-drag the screen)">Duplicate</button><button data-a="point" title="Point at parts of the screen to ask Claude about (E)">Select</button></div><button class="sd-cmp" data-a="versions" title="Open this screen beside another branch or commit, side by side">⑂ Compare versions…</button></div>' +
          '<div class="sd-sec sd-frame"><h5>Frame</h5><select class="sd-dev"></select><div class="sd-xy"><label>X<input data-k="x" inputmode="numeric"></label><label>Y<input data-k="y" inputmode="numeric"></label></div></div>' +
          '<div class="sd-sec"><h5>Export</h5><div class="sd-list"><button data-a="png-copy">Copy as PNG<kbd>⇧⌘C</kbd></button><button data-a="png-save">Export PNG @2×</button></div></div>' +
          '<div class="sd-sec"><h5>Ask Claude</h5><div class="sd-ask"><textarea placeholder="Ask Claude to change this screen…"></textarea><button title="Send (⌘↵)">Ask ⌘↵</button></div><div class="sd-hint">Claude works on a copy of the screen, live beside it: your app only changes when you apply the copy.</div></div>';
      const ta = box.querySelector("textarea");
      const go = box.querySelector(".sd-ask button");
      // Starting points, as in Dessn: they fill the box; you send.
      const chips = Object.assign(document.createElement("div"), { className: "ask-chips" });
      for (const [label, text] of [["3 variants", "Create 3 variants of this screen, each a different direction."], ["All the states", "Show me all the states of this screen: empty, loading, error, and full."], ["Review and fix", "Review this screen for spacing, alignment, contrast and consistency with the rest of the app, and fix what's off."], ["Map the flow", "Map out the entire flow this screen is part of: every screen before and after it, as frames joined by arrows, including the ones that don't exist yet."]]) {
        const b = Object.assign(document.createElement("button"), { textContent: label, title: text });
        b.addEventListener("click", () => { ta.value = text; ta.focus(); });
        chips.append(b);
      }
      // More starting points, grouped (Dessn's prompts page).
      const more = Object.assign(document.createElement("button"), { textContent: "More…", title: "More prompts to start from" });
      more.addEventListener("click", () => {
        const fill = (t) => () => { ta.value = t; ta.focus(); };
        const r = more.getBoundingClientRect();
        ctxMenu(r.left, r.bottom + 4, [
          { heading: "Explore" },
          { label: "Three directions, side by side", run: fill("Design three clearly different directions for this screen, side by side, each with a one-line reason for it.") },
          { label: "Borrow from great apps", run: fill("Look at how the best apps handle a screen like this one, and make a version that borrows what works for us.") },
          { heading: "States and edge cases" },
          { label: "Zero, a few, too many", run: fill("Show this screen with no items, with a few, and with far too many, and make each one work.") },
          { label: "Messy real data", run: fill("Fill this screen with messy real-world data (very long names, missing photos, huge numbers, other languages) and fix whatever breaks.") },
          { label: "Every role", run: fill("Show this screen as each kind of user sees it (new, regular, admin, signed out) and make each version make sense.") },
          { heading: "Polish" },
          { label: "Easier to scan", run: fill("Make this screen easier to scan: clearer hierarchy, grouping and emphasis, nothing new added.") },
          { label: "Rewrite the copy", run: fill("Rewrite the text on this screen to be shorter, clearer and friendlier, in the voice of the rest of the app.") },
          { heading: "Organise" },
          { label: "Pull out a component", run: fill("Find the part of this screen that repeats elsewhere in the app and pull it out into a shared component.") },
        ]);
      });
      chips.append(more);
      box.querySelector(".sd-ask").after(chips);
      const send = async () => {
        const cur = itemById(it.id);
        if (!cur || !ta.value.trim()) return ta.focus();
        go.disabled = true;
        if (await sideSend(cur, kind, ta.value.trim())) ta.value = "";
        go.disabled = false;
      };
      ta.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } if (e.key === "Escape") ta.blur(); });
      go.addEventListener("click", send);
      for (const b of box.querySelectorAll("[data-a]")) b.addEventListener("click", () => {
        const cur = itemById(it.id);
        if (!cur) return;
        const a = b.dataset.a;
        if (a === "play") cv.live === cur.id ? cpLive(null) : cpOpen(cur);
        if (a === "edit") cpEdit(cur);
        if (a === "compare") cpCompare(cur);
        if (a === "apply") cpApply(cur, b);
        if (a === "delete") cpDelete(cur, b);
        if (a === "open") cvOpen(cur);
        if (a === "splay") cvPlay(cv.play === cur.id ? null : cur.id);
        if (a === "dup") cpDuplicate(cur);
        if (a === "versions") return compareVersions(cur);
        if (a === "point") return setTool(cvTool === "point" ? "select" : "point");
        if (a === "png-copy") return exportPng(cur, "copy");
        if (a === "png-save") return exportPng(cur, "download");
        renderSide();
      });
      for (const t of box.querySelectorAll(".sd-tabs button")) t.addEventListener("click", () => sideTab(t.dataset.tab));
      if (kind === "screen") {
        const dev = box.querySelector(".sd-dev");
        dev.innerHTML = options(it.device);
        dev.addEventListener("change", () => {
          const cur = itemById(it.id);
          if (!cur) return;
          cur.device = dev.value;
          cur.turned = false;
          delete cur.w;
          delete cur.snap; // a new picture at the new size
          save();
          drawCanvas();
          renderSide();
        });
        for (const inp of box.querySelectorAll(".sd-xy input")) {
          const commit = () => {
            const cur = itemById(it.id), v = Math.round(Number(inp.value));
            if (!cur || !Number.isFinite(v)) return renderSide();
            cur[inp.dataset.k] = v;
            const c = cv.cards.get(cur.id);
            if (c) { c.el.style.left = cur.x + "px"; c.el.style.top = cur.y + "px"; }
            save();
            drawLinks();
          };
          inp.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") { commit(); inp.blur(); }
            if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); inp.value = Number(inp.value || 0) + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1); commit(); }
          });
          inp.addEventListener("blur", commit);
        }
      }
      if (kind === "copy") box.querySelector(".sd-allv").addEventListener("click", () => allVersions(itemById(it.id)));
      if (kind === "copy") box.querySelector(".sd-name").addEventListener("dblclick", () => { const card = cv.cards.get(it.id); if (card && card.rename) card.rename(); });
    }
    // What changes as it goes.
    box.querySelector(".sd-name").textContent = it.name || it.url;
    if (kind === "screen") {
      const [w, h] = size(it);
      const live = cv.copies.some((c) => c.from === it.id) || !!(cv.wasLive && cv.wasLive.has(it.id));
      box.querySelector(".sd-meta").textContent = w + "×" + h + " · " + (live ? "live" : "picture") + " · " + (it.url || "/");
      const pb = box.querySelector('[data-a="point"]');
      if (pb) pb.classList.toggle("on", cvTool === "point");
      const pts = (cv.points || []).filter((p) => p.id === it.id);
      const psig = pts.map((p) => p.long).join("|") + cvTool;
      if (side.points !== psig) {
        side.points = psig;
        let list = box.querySelector(".sd-points");
        if (!list) { list = Object.assign(document.createElement("div"), { className: "sd-points" }); box.querySelector(".sd-ask").before(list); }
        list.innerHTML = pts.length ? pts.map((p, i) => '<span class="sd-pt" title="' + esc(p.long) + '"><i>' + (i + 1) + "</i>" + esc(p.short) + '<button data-i="' + i + '" title="Remove">×</button></span>').join("") : cvTool === "point" ? '<div class="sd-hint">Click parts of the screen to point at them (click again to drop one), then ask Claude below.</div>' : "";
        for (const b of list.querySelectorAll("button[data-i]")) b.addEventListener("click", () => { cv.points.splice(Number(b.dataset.i), 1); side.points = null; renderSide(); insDraw(); });
        const ta = box.querySelector(".sd-ask textarea");
        if (ta) ta.placeholder = pts.length ? "Ask Claude about " + (pts.length === 1 ? "this part" : "these " + pts.length + " parts") + "…" : "Ask Claude to change this screen…";
      }
      for (const inp of box.querySelectorAll(".sd-xy input")) if (document.activeElement !== inp) inp.value = it[inp.dataset.k];
      const dev = box.querySelector(".sd-dev");
      if (dev && dev.value !== it.device && BY_ID[it.device]) dev.value = it.device;
      return;
    }
    const [w, h] = it.req.size;
    box.querySelector(".sd-meta").textContent = it.branch + " · " + w + "×" + h + (it.status === "ready" ? "" : " · " + (CP_STATUS[it.status] || it.status));
    for (const b of box.querySelectorAll(".sd-modes button")) b.classList.toggle("on", (b.dataset.a === "play" && cv.live === it.id) || (b.dataset.a === "splay" && cv.play === it.id) || (b.dataset.a === "compare" && cv.compare === it.id));
    box.querySelector(".sd-busy").hidden = !it.busy;
    if (box.dataset.tabbed !== key) { box.dataset.tabbed = key; sideTab(side.tab); }
    box.querySelector(".sd-count").textContent = "✎ " + (it.changed || 0) + " file" + (it.changed === 1 ? "" : "s");
    box.querySelector("[data-a=apply]").disabled = !it.changed;
    if (side.tab === "code") sideCode(it);
    const vs = (it.versions || []).slice().reverse();
    const vsig = JSON.stringify([vs.map((v) => v.n), it.busy, Math.floor(Date.now() / 60000)]);
    if (side.vsig === vsig) return;
    side.vsig = vsig;
    const list = box.querySelector(".sd-versions");
    list.innerHTML = "";
    if (it.busy) list.append(Object.assign(document.createElement("div"), { className: "sd-v pending", innerHTML: "<i></i><div><b>Claude is working…</b><small>saved as a version when it’s done</small></div>" }));
    if (!vs.length) list.append(Object.assign(document.createElement("div"), { className: "sd-hint", textContent: "Every change is kept here as a version, ready to restore." }));
    vs.forEach((v, i) => {
      const row = Object.assign(document.createElement("div"), { className: "sd-v" + (i === 0 ? " now" : "") });
      row.innerHTML = "<i></i><div><b></b><small></small></div>";
      row.querySelector("b").textContent = v.label;
      row.querySelector("b").title = v.label;
      row.querySelector("small").textContent = (i === 0 ? "Now · " : "") + ago(v.at);
      if (i > 0) {
        const r = Object.assign(document.createElement("button"), { textContent: "Restore", title: "Bring the copy back to this version (what's there now is kept as a version too)" });
        r.addEventListener("click", async () => {
          r.disabled = true;
          try { await cpCall("POST", "/__ui-tweaks/copies/" + it.id + "/restore", { n: v.n }); note("Restored “" + v.label + "”."); } catch (e) { note("Couldn’t restore it: " + e.message); }
          cpLoad();
        });
        row.append(r);
      }
      list.append(row);
    });
  }
  // Nothing selected: the canvas itself, like a design tool's page panel.
  const CV_COLORS = ["", "#f5f5f5", "#ffffff", "#e8e4dc", "#1e1e1e", "#0a0a0a"];
  function sideCanvas(box) {
    if (side.key !== "canvas") {
      side.key = "canvas";
      box.innerHTML = '<div class="sd-sec"><div class="sd-head"><b class="sd-name"></b></div><div class="sd-meta"></div></div>' +
        '<div class="sd-sec"><h5>Canvas</h5><div class="sd-colors"></div></div>' +
        '<div class="sd-sec"><h5>Frames</h5><div class="sd-list"><button data-c="frame">Add frame…<kbd>A</kbd></button><button data-c="routes">Add all routes</button><button data-c="find">Find screens with Claude</button><button data-c="concept">New concept…</button><button data-c="refresh">Refresh pictures</button></div></div>' +
        '<div class="sd-sec"><h5>Legend</h5><div class="sd-legend"><span><i class="code"></i>Your app, live</span><span><i class="lg-copy"></i>Copy on its own branch</span><span><i class="ex"></i>Exploration</span></div></div>' +
        '<div class="sd-sec sd-grow"><div class="sd-hint">Click a frame to select it, double-click to open it, ⌥-drag to duplicate, right-click for more. ? lists the shortcuts.</div></div>';
      box.querySelector(".sd-name").textContent = PROJECT || "Canvas";
      const sw = box.querySelector(".sd-colors");
      for (const c of CV_COLORS) {
        const b = Object.assign(document.createElement("button"), { className: "sw" + (c ? "" : " auto"), title: c ? c : "Follows light or dark" });
        if (c) b.style.background = c;
        b.dataset.c = c;
        b.addEventListener("click", () => { view.cvBg = c; saveView(); paintCanvas(); side.key = null; renderSide(); });
        sw.append(b);
      }
      const pick = Object.assign(document.createElement("label"), { className: "sw pick", title: "Any colour" });
      const input = Object.assign(document.createElement("input"), { type: "color", value: view.cvBg || "#1e1e1e" });
      input.addEventListener("input", () => { view.cvBg = input.value; saveView(); paintCanvas(); });
      input.addEventListener("change", () => { side.key = null; renderSide(); });
      pick.append(input);
      sw.append(pick);
      for (const b of sw.querySelectorAll(".sw")) b.classList.toggle("on", b.classList.contains("pick") ? !!view.cvBg && !CV_COLORS.includes(view.cvBg) : (b.dataset.c || "") === (view.cvBg || ""));
      for (const b of box.querySelectorAll("[data-c]")) if (b.closest(".sd-list")) b.addEventListener("click", () => {
        const a = b.dataset.c;
        if (a === "frame") addFramePop(b);
        if (a === "routes" || a === "find") { const t = $(".pages .pg-body " + (a === "routes" ? ".pg-all" : ".pg-find")); if (t && !t.disabled) t.click(); else note(a === "routes" ? "Every route is already on the canvas." : "Claude is already finding screens."); }
        if (a === "concept") openConceptForm(b);
        if (a === "refresh") { queuePictures(true); note("Taking a fresh picture of every screen, one at a time…"); }
      });
    }
    const n = cvVariants().length, nc = cv.copies.length;
    box.querySelector(".sd-meta").textContent = canvas.artboards.length + " screens" + (nc ? " · " + nc + " cop" + (nc === 1 ? "y" : "ies") : "") + (n ? " · " + n + " variation" + (n === 1 ? "" : "s") : "") + (cv.queue.length ? " · picturing " + cv.queue.length + "…" : "");
  }
  // Add frame: a page of your app by its address, like /settings or /?screen=wallet.
  function addFramePop(anchor) {
    let pop = $(".af-pop");
    if (!pop) {
      pop = Object.assign(document.createElement("div"), { className: "af-pop ctx-menu" });
      pop.innerHTML = '<input placeholder="/settings or /?screen=wallet" spellcheck="false" /><div class="af-hint">↵ to add · Esc to cancel</div>';
      document.body.append(pop);
      const input = pop.querySelector("input");
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") pop.hidden = true;
        if (e.key !== "Enter" || !input.value.trim()) return;
        let url = input.value.trim().replace(/^https?:\\/\\/[^/]+/, "");
        if (!url.startsWith("/")) url = "/" + url;
        pop.hidden = true;
        const a = addArtboard({ url, name: url === "/" ? "Home" : url.replace(/^\\/\\??/, "") });
        if (!isCanvas()) setMode("canvas");
        drawCanvas();
        cvSelect(a.id);
        cvFlyTo(a);
        loadPages();
      });
    }
    const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: innerWidth / 2 - 130, top: innerHeight / 2, bottom: innerHeight / 2 };
    pop.hidden = false;
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + "px";
    pop.style.top = Math.max(8, Math.min(r.bottom + 6, innerHeight - pop.offsetHeight - 8)) + "px";
    const input = pop.querySelector("input");
    input.value = "";
    input.focus();
  }
  addEventListener("pointerdown", (e) => { const p = $(".af-pop"); if (p && !p.hidden && !e.target.closest(".af-pop")) p.hidden = true; }, true);

  // Arrow keys move what's selected 1px (⇧ 10px), showing the gaps around it; saved once you stop.
  let nudgeT = 0;
  function cvNudge(key, d) {
    const n = cv.note && cvNotes().find((x) => x.id === cv.note);
    const items = n ? [n] : (cvMultiOn() ? [...cv.multi] : cv.sel ? [cv.sel] : []).map(itemById).filter((x) => x && !x.locked && !cvPending().includes(x));
    if (!items.length) return false;
    const dx = key === "ArrowLeft" ? -d : key === "ArrowRight" ? d : 0, dy = key === "ArrowUp" ? -d : key === "ArrowDown" ? d : 0;
    for (const g of items) {
      g.x = Math.round(g.x + dx); g.y = Math.round(g.y + dy);
      const c = cv.cards.get(g.id);
      if (c) { c.el.style.left = g.x + "px"; c.el.style.top = g.y + "px"; }
    }
    if (n) drawNotes();
    drawLinks();
    const group = items.map((g) => [g, g.x, g.y]);
    snapDraw(group, 0, 0, {});
    clearTimeout(nudgeT);
    nudgeT = setTimeout(() => {
      snapDraw();
      save();
      for (const g of items) if (cv.copies.includes(g)) cpCall("PATCH", "/__ui-tweaks/copies/" + g.id, { x: g.x, y: g.y }).catch(() => {});
    }, 700);
    return true;
  }
  function cvMarquee(e) {
    const additive = e.shiftKey;
    const before = additive ? new Set(cv.multi || []) : new Set();
    if (!additive) { cvSelect(null); if (cv.note) noteSelect(null); }
    const box = Object.assign(document.createElement("div"), { className: "cv-marquee" });
    const vr = viewport.getBoundingClientRect();
    const sx = e.clientX - vr.left, sy = e.clientY - vr.top;
    let shown = false, last = "", rects = null;
    try { viewport.setPointerCapture(e.pointerId); } catch {}
    const move = perFrame((ev) => {
      const x = ev.clientX - vr.left, y = ev.clientY - vr.top;
      if (!shown && Math.hypot(x - sx, y - sy) < 4) return;
      if (!shown) { viewport.append(box); shown = true; }
      const l = Math.min(sx, x), t = Math.min(sy, y), w = Math.abs(x - sx), h = Math.abs(y - sy);
      Object.assign(box.style, { left: l + "px", top: t + "px", width: w + "px", height: h + "px" });
      const ids = new Set(before);
      rects = rects || [...cv.cards].filter(([, c]) => c.kind !== "pending").map(([id, c]) => [id, c.el.getBoundingClientRect()]);
      for (const [id, r] of rects) if (r.right > vr.left + l && r.left < vr.left + l + w && r.bottom > vr.top + t && r.top < vr.top + t + h) ids.add(id);
      const key = [...ids].sort().join("|");
      if (key !== last) { last = key; cvMultiSet([...ids]); }
    });
    const up = () => { move.flush(); box.remove(); viewport.removeEventListener("pointermove", move); viewport.removeEventListener("pointerup", up); };
    viewport.addEventListener("pointermove", move);
    viewport.addEventListener("pointerup", up);
  }
  // Delete what's selected: screens go to Recently deleted, copies keep their own Delete (their branch).
  function cvDeleteSelection() {
    const ids = [...(cv.multi || [])];
    const screens = canvas.artboards.filter((a) => ids.includes(a.id) && !a.locked);
    const vars = cvVariants().filter((v) => ids.includes(v.id));
    if (!screens.length && !vars.length) return note("Copies are deleted one at a time from their panel (that removes their branch).");
    const now = Date.now();
    canvas.artboards = canvas.artboards.filter((a) => !screens.includes(a));
    canvas.deleted = [...(canvas.deleted || []).filter((d) => now - d.deletedAt < 30 * DAY), ...screens.map((a) => ({ ...a, deletedAt: now }))];
    for (const v of vars) cvRemove(v.id);
    cvSelect(null);
    save();
    drawCanvas();
    loadPages();
    note("Deleted " + screens.length + " screen" + (screens.length === 1 ? "" : "s") + ". They’re in Recently deleted for 30 days.", { label: "Undo", run: () => { for (const a of screens) restoreScreen(a.id); } });
  }
  // Line the selected frames up in a row (or a column), 80 apart, like Dessn's tidy.
  function cvArrange(dir) {
    const items = [...(cv.multi || [])].map(itemById).filter((x) => x && !cvPending().includes(x));
    if (items.length < 2) return;
    items.sort((a, b) => (dir === "row" ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x));
    const x0 = Math.min(...items.map((i) => i.x)), y0 = Math.min(...items.map((i) => i.y));
    let at = dir === "row" ? x0 : y0;
    for (const i of items) {
      const r = itemRect(i);
      if (dir === "row") { i.x = at; i.y = y0; at += snap8(r.w + 80); } else { i.y = at; i.x = x0; at += snap8(r.h + 80); }
      if (cv.copies.includes(i)) cpCall("PATCH", "/__ui-tweaks/copies/" + i.id, { x: i.x, y: i.y }).catch(() => {});
    }
    save();
    drawCanvas();
  }
  // Align and distribute what's selected (Dessn's align bar; ⌥A ⌥H ⌥D, ⌥W ⌥V ⌥S, ⌥⇧H ⌥⇧V).
  function cvAlign(how) {
    const items = [...(cv.multi || [])].map(itemById).filter((x) => x && !x.locked && !cvPending().includes(x));
    if (items.length < 2) return;
    const rs = new Map(items.map((i) => [i, itemRect(i)])), all = [...rs.values()];
    const L = Math.min(...all.map((r) => r.x)), T = Math.min(...all.map((r) => r.y));
    const R = Math.max(...all.map((r) => r.x + r.w)), B = Math.max(...all.map((r) => r.y + r.h));
    if (how === "dh" || how === "dv") {
      if (items.length < 3) return note("Distribute needs three or more.");
      const hz = how === "dh";
      items.sort((a, b) => (hz ? a.x - b.x : a.y - b.y));
      const total = items.reduce((t, i) => t + (hz ? rs.get(i).w : rs.get(i).h), 0);
      const gap = ((hz ? R - L : B - T) - total) / (items.length - 1);
      let at = hz ? L : T;
      for (const i of items) { if (hz) i.x = Math.round(at); else i.y = Math.round(at); at += (hz ? rs.get(i).w : rs.get(i).h) + gap; }
    } else for (const [i, r] of rs) {
      if (how === "l") i.x = L;
      if (how === "c") i.x = Math.round((L + R) / 2 - r.w / 2);
      if (how === "r") i.x = R - r.w;
      if (how === "t") i.y = T;
      if (how === "m") i.y = Math.round((T + B) / 2 - r.h / 2);
      if (how === "b") i.y = B - r.h;
    }
    for (const i of items) if (cv.copies.includes(i)) cpCall("PATCH", "/__ui-tweaks/copies/" + i.id, { x: i.x, y: i.y }).catch(() => {});
    save();
    drawCanvas();
    drawLinks();
  }
  const ALIGN_ICONS = [
    ["l", "Align left (⌥A)", "M4 3v18M8 7h10v4H8zM8 13h6v4H8z"],
    ["c", "Align centres (⌥H)", "M12 3v18M6 7h12v4H6zM8 13h8v4H8z"],
    ["r", "Align right (⌥D)", "M20 3v18M6 7h10v4H6zM10 13h6v4h-6z"],
    ["t", "Align tops (⌥W)", "M3 4h18M7 8h4v10H7zM13 8h4v6h-4z"],
    ["m", "Align middles (⌥V)", "M3 12h18M7 6h4v12H7zM13 8h4v8h-4z"],
    ["b", "Align bottoms (⌥S)", "M3 20h18M7 6h4v10H7zM13 10h4v6h-4z"],
    ["dh", "Space evenly across (⌥⇧H)", "M4 4v16M20 4v16M10 8h4v8h-4z"],
    ["dv", "Space evenly down (⌥⇧V)", "M4 4h16M4 20h16M8 10h8v4H8z"],
  ];
  function sideMulti(box) {
    const ids = [...cv.multi];
    const key = "multi:" + ids.sort().join(",");
    if (side.key === key) return;
    side.key = key;
    const n = ids.length, ns = ids.filter((id) => canvas.artboards.some((a) => a.id === id)).length;
    box.innerHTML = '<div class="sd-sec"><div class="sd-head"><b class="sd-name"></b></div><div class="sd-meta"></div></div>' +
      '<div class="sd-sec"><h5>Align</h5><div class="sd-align">' + ALIGN_ICONS.map(([k, t, d]) => '<button data-al="' + k + '" title="' + t + '" aria-label="' + t + '"><svg viewBox="0 0 24 24"><path d="' + d + '"/></svg></button>').join("") + "</div></div>" +
      '<div class="sd-sec"><h5>Arrange</h5><div class="sd-list"><button data-m="row">In a row</button><button data-m="col">In a column</button><button data-m="section">Wrap in a section</button></div></div>' +
      '<div class="sd-sec sd-grow"><div class="sd-hint">Drag any of them by its name to move them together. ⇧-click to add or take one out; Esc to clear.</div></div>' +
      '<div class="sd-foot"><span class="sd-count"></span><button class="danger" data-m="delete"' + (ns ? "" : " disabled") + '>Delete</button></div>';
    box.querySelector(".sd-name").textContent = n + " selected";
    box.querySelector(".sd-meta").textContent = ns + " screen" + (ns === 1 ? "" : "s") + (n - ns ? " · " + (n - ns) + " other" : "");
    for (const b of box.querySelectorAll("[data-al]")) b.onclick = () => cvAlign(b.dataset.al);
    box.querySelector('[data-m="row"]').onclick = () => cvArrange("row");
    box.querySelector('[data-m="col"]').onclick = () => cvArrange("col");
    box.querySelector('[data-m="delete"]').onclick = () => cvDeleteSelection();
    box.querySelector('[data-m="section"]').onclick = () => {
      const rs = [...cv.multi].map(itemById).filter(Boolean).map(itemRect);
      const x = Math.min(...rs.map((r) => r.x)) - 80, y = Math.min(...rs.map((r) => r.y)) - 120;
      const n2 = { id: noteId(), kind: "section", name: "Section", x: snap8(x), y: snap8(y), w: snap8(Math.max(...rs.map((r) => r.x + r.w)) + 80 - x), h: snap8(Math.max(...rs.map((r) => r.y + r.h)) + 80 - y) };
      cvNotes().push(n2);
      save();
      drawNotes();
      noteSelect(n2.id);
      setTimeout(() => editNote(n2.id));
    };
  }
  // ---------- on the board: text, sections and arrows (Dessn's T, ⇧S, ⇧L) ----------
  const cvNotes = () => (canvas.notes = canvas.notes || []);
  const cvArrows = () => (canvas.arrows = canvas.arrows || []);
  const noteId = () => "n" + Math.random().toString(36).slice(2, 9);
  const snap8 = (v) => Math.round(v / 8) * 8;
  function toWorld(e) { const r = viewport.getBoundingClientRect(); return { x: (e.clientX - r.left - cam.x) / cam.z, y: (e.clientY - r.top - cam.y) / cam.z }; }
  function frameAt(e) {
    for (const [id, card] of cv.cards) { const r = card.el.getBoundingClientRect(); if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return id; }
    return null;
  }
  function noteSelect(id) {
    cv.note = id;
    if (id && (cv.sel || cvMultiOn())) { cv.sel = null; cv.multi = new Set(); viewport.classList.remove("multi"); for (const [, c] of cv.cards) c.el.classList.remove("selected"); renderSide(); }
    for (const el of document.querySelectorAll(".cv-sec, .cv-text")) el.classList.toggle("selected", el.dataset.id === id);
    drawLinks();
  }
  // What's inside a section moves with it.
  function framesIn(n) {
    return [...canvas.artboards.filter(onBoard), ...cvVariants(), ...cv.copies].filter((it) => { const r = itemRect(it); return r.x >= n.x && r.y >= n.y && r.x + r.w <= n.x + n.w && r.y + r.h <= n.y + n.h; });
  }
  function drawNotes() {
    if (!cv.secEl) {
      cv.secEl = Object.assign(document.createElement("div"), { className: "cv-sections" });
      cv.textEl = Object.assign(document.createElement("div"), { className: "cv-texts" });
      world.prepend(cv.secEl);
      world.append(cv.textEl);
    }
    const ids = new Set(cvNotes().map((n) => n.id));
    for (const el of [...cv.secEl.children, ...cv.textEl.children]) if (!ids.has(el.dataset.id)) el.remove();
    for (const n of cvNotes()) {
      const box = n.kind === "section" ? cv.secEl : cv.textEl;
      let el = box.querySelector('[data-id="' + n.id + '"]');
      if (!el) el = makeNote(n, box);
      if (el.contains(document.activeElement) && document.activeElement.isContentEditable) continue; // being typed in
      Object.assign(el.style, { left: n.x + "px", top: n.y + "px" });
      if (n.kind === "section") {
        Object.assign(el.style, { width: n.w + "px", height: n.h + "px" });
        el.querySelector(".cv-sec-name").textContent = n.name || "Section";
        if (n.color) el.style.setProperty("--sec", n.color);
      } else if (n.kind === "image") {
        Object.assign(el.style, { width: n.w + "px", height: n.h + "px" });
        const img = el.querySelector("img");
        if (img.getAttribute("src") !== n.url) img.src = n.url;
      } else {
        el.textContent = n.text || "";
        el.style.fontSize = (n.size || 32) + "px";
      }
      el.classList.toggle("selected", cv.note === n.id);
    }
  }
  function makeNote(n, box) {
    const el = document.createElement("div");
    el.dataset.id = n.id;
    if (n.kind === "section") {
      el.className = "cv-sec";
      el.innerHTML = '<div class="cv-sec-name"></div><div class="cv-sec-size"></div>';
    } else if (n.kind === "image") {
      el.className = "cv-img";
      el.innerHTML = '<img draggable="false" alt=""><div class="cv-sec-size"></div>';
    } else el.className = "cv-text";
    box.append(el);
    // Drag to move (a section takes what's inside along); double-click to type.
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || cvTool !== "select" || hand || (e.target.isContentEditable)) return;
      e.stopPropagation();
      const cur = cvNotes().find((x) => x.id === n.id);
      if (!cur) return;
      noteSelect(n.id);
      const sizing = e.target.classList.contains("cv-sec-size");
      const start = { x: e.clientX, y: e.clientY, nx: cur.x, ny: cur.y, w: cur.w, h: cur.h };
      const inside = cur.kind === "section" && !sizing ? framesIn(cur).map((it) => [it, it.x, it.y]) : [];
      try { el.setPointerCapture(e.pointerId); } catch {}
      let moved = false, ctx = null;
      const group = [[cur, start.nx, start.ny], ...inside];
      const move = perFrame((ev) => {
        const dx = (ev.clientX - start.x) / cam.z, dy = (ev.clientY - start.y) / cam.z;
        if (!moved && Math.hypot(dx, dy) * cam.z < 3) return;
        if (!moved) { moved = true; document.body.classList.add(sizing ? "cv-sizing" : "cv-dragging"); ctx = snapCtx(group); if (!sizing) dragLift(group, true); }
        if (sizing && cur.kind === "image") { cur.w = Math.max(40, Math.round(start.w + dx)); cur.h = Math.round(cur.w * start.h / start.w); sizeDraw(cur); } // keeps its proportions
        else if (sizing) {
          // The corner snaps to the edges and centres of the frames around it (⌃ skips), its size shown as you go.
          const w = start.w + dx, h = start.h + dy, tol = 6 / cam.z;
          let gx = null, gy = null;
          if (!ev.ctrlKey) for (const o of ctx.others) {
            for (const v of xs(o)) { const d = v - (cur.x + w); if (Math.abs(d) <= tol && (!gx || Math.abs(d) < Math.abs(gx.d))) gx = { d, at: v }; }
            for (const v of ys(o)) { const d = v - (cur.y + h); if (Math.abs(d) <= tol && (!gy || Math.abs(d) < Math.abs(gy.d))) gy = { d, at: v }; }
          }
          cur.w = Math.max(120, gx ? Math.round(w + gx.d) : snap8(w)); cur.h = Math.max(80, gy ? Math.round(h + gy.d) : snap8(h));
          sizeDraw(cur, gx, gy);
        }
        else {
          const sn = ev.ctrlKey ? {} : snapMove(group, dx, dy, ctx);
          cur.x = sn.bx ? Math.round(start.nx + dx + sn.bx.d) : snap8(start.nx + dx); cur.y = sn.by ? Math.round(start.ny + dy + sn.by.d) : snap8(start.ny + dy);
          snapDraw(group, cur.x - start.nx, cur.y - start.ny, sn, ctx);
          for (const [it, ix, iy] of inside) {
            it.x = ix + cur.x - start.nx; it.y = iy + cur.y - start.ny;
            const card = cv.cards.get(it.id);
            if (card) Object.assign(card.el.style, { left: it.x + "px", top: it.y + "px" });
          }
        }
        drawNotes();
        drawLinks();
      });
      const up = () => {
        move.flush();
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
        snapDraw();
        dragLift(group, false);
        document.body.classList.remove("cv-sizing");
        if (!moved) return;
        save();
        for (const [it] of inside) if (cv.copies.includes(it)) cpCall("PATCH", "/__ui-tweaks/copies/" + it.id, { x: it.x, y: it.y }).catch(() => {});
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    el.addEventListener("dblclick", (e) => { e.stopPropagation(); if (n.kind !== "image") editNote(n.id); });
    return el;
  }
  // Type into a text, or rename a section; empty text goes away.
  function editNote(id) {
    const n = cvNotes().find((x) => x.id === id);
    const el = document.querySelector('[data-id="' + id + '"]');
    if (!n || !el) return;
    const target = n.kind === "section" ? el.querySelector(".cv-sec-name") : el;
    target.contentEditable = "plaintext-only";
    target.focus();
    getSelection().selectAllChildren(target);
    const done = () => {
      target.contentEditable = "false";
      target.removeEventListener("blur", done);
      const text = target.textContent.trim();
      if (n.kind === "section") n.name = text || "Section";
      else if (!text) { canvas.notes = cvNotes().filter((x) => x.id !== id); cv.note = null; }
      else n.text = target.innerText.replace(/\\n+$/, "");
      save();
      drawNotes();
    };
    target.addEventListener("blur", done);
    target.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" || (e.key === "Enter" && (n.kind === "section" || e.metaKey || e.ctrlKey))) { e.preventDefault(); target.blur(); }
    });
  }
  function removeNote(id) {
    const n = cvNotes().find((x) => x.id === id), a = cvArrows().find((x) => x.id === id);
    if (n) canvas.notes = cvNotes().filter((x) => x.id !== id);
    if (a) canvas.arrows = cvArrows().filter((x) => x.id !== id);
    cv.note = null;
    save();
    drawNotes();
    drawLinks();
    note((n ? ({ section: "Section", image: "Image" }[n.kind] || "Text") : "Arrow") + " deleted.", { label: "Undo", run: () => { if (n) cvNotes().push(n); if (a) cvArrows().push(a); save(); drawNotes(); drawLinks(); } });
  }
  // Lock a frame (it can't be moved or deleted until unlocked); bring it in front of or behind the others.
  function cvLock(it) {
    it.locked = !it.locked;
    if (!it.locked) delete it.locked;
    save();
    drawCanvas();
    note((it.name || it.url) + (it.locked ? " is locked." : " is unlocked."));
  }
  function cvOrder(it, dir) {
    const zs = [...canvas.artboards, ...cvVariants()].map((x) => x.z || 0);
    it.z = dir > 0 ? Math.max(0, ...zs) + 1 : Math.min(0, ...zs) - 1;
    save();
    drawCanvas();
  }
  // Compare a screen with another branch or commit (the Versions picker, side by side).
  function compareVersions(a) {
    cvOpen(a);
    setTimeout(() => { const pop = $(".vs-pop"); if (pop.hidden) $(".vs-toggle").click(); }, 350);
  }
  // Export a screen as a PNG at 2×: copied to the clipboard, or downloaded.
  async function exportPng(a, how) {
    if (!a) return;
    const [w, h] = size(a);
    note("Making a PNG of “" + (a.name || a.url) + "”…");
    const frame = await loadHidden(a.url, w, h);
    try {
      const t = frame.contentWindow.__uiTweaks;
      const blob = await Promise.race([t.screenPng(2), sleep(20000).then(() => null)]);
      if (!blob) throw new Error("the screen took too long");
      if (how === "copy") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        note("Copied “" + (a.name || a.url) + "” as a PNG (" + w * 2 + "×" + h * 2 + ").");
      } else {
        const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: String(a.name || "screen").replace(/[^\\w· -]+/g, "").trim().replace(/\\s+/g, "-") + "@2x.png" });
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        note("Saved a PNG of “" + (a.name || a.url) + "”.");
      }
    } catch (err) { note("Couldn’t make the PNG: " + (err.message || err)); }
    frame.remove();
  }
  // Images on the board (I, paste, or drop a file): saved in .ui-tweaks/board/, shown at up to 640 wide.
  async function addBoardImage(file, at) {
    if (!file || !/^image\\/(png|jpeg|webp|gif)$/.test(file.type)) return note("Add a PNG, JPEG, WebP or GIF image.");
    try {
      const r = await fetch("/__ui-tweaks/board-images", { method: "POST", headers: { "Content-Type": file.type }, body: file });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "couldn’t save it");
      const img = new Image();
      img.src = d.url;
      await img.decode().catch(() => {});
      const w0 = img.naturalWidth || 400, h0 = img.naturalHeight || 300, k = Math.min(1, 640 / w0);
      const vr = viewport.getBoundingClientRect();
      const p = at || { x: (vr.width / 2 - cam.x) / cam.z, y: (vr.height / 2 - cam.y) / cam.z };
      const n = { id: noteId(), kind: "image", url: d.url, path: d.path, x: snap8(p.x - (w0 * k) / 2), y: snap8(p.y - (h0 * k) / 2), w: Math.round(w0 * k), h: Math.round(h0 * k) };
      cvNotes().push(n);
      save();
      drawNotes();
      noteSelect(n.id);
    } catch (err) { note("Couldn’t add the image: " + err.message); }
  }
  function pickBoardImage() {
    if (!isCanvas()) return;
    const input = Object.assign(document.createElement("input"), { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif" });
    input.onchange = () => input.files[0] && addBoardImage(input.files[0]);
    input.click();
  }
  addEventListener("paste", (e) => {
    if (!isCanvas() || cv.editing || /^(INPUT|TEXTAREA)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const f = [...(e.clipboardData ? e.clipboardData.files : [])].find((x) => x.type.startsWith("image/"));
    if (f) { e.preventDefault(); addBoardImage(f); }
  });
  viewport.addEventListener("dragover", (e) => { if (isCanvas() && e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
  viewport.addEventListener("drop", (e) => {
    if (!isCanvas()) return;
    const files = [...(e.dataTransfer ? e.dataTransfer.files : [])].filter((x) => x.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    const p = toWorld(e);
    files.forEach((f, i) => addBoardImage(f, { x: p.x + i * 40, y: p.y + i * 40 }));
  });
  // Delete a screen: kept in Recently deleted for 30 days (right-click the canvas).
  const DAY = 864e5;
  function removeScreen(id) {
    const a = canvas.artboards.find((x) => x.id === id);
    if (!a) return;
    if (a.locked) return note("Locked: unlock it to delete it.");
    canvas.artboards = canvas.artboards.filter((x) => x.id !== id);
    canvas.deleted = [...(canvas.deleted || []).filter((d) => Date.now() - d.deletedAt < 30 * DAY), { ...a, deletedAt: Date.now() }];
    cvSelect(null);
    save();
    drawCanvas();
    loadPages();
    note("Deleted “" + (a.name || a.url) + "”. It’s in Recently deleted for 30 days.", { label: "Undo", run: () => restoreScreen(id) });
  }
  function restoreScreen(id) {
    const d = (canvas.deleted || []).find((x) => x.id === id);
    if (!d) return;
    canvas.deleted = canvas.deleted.filter((x) => x.id !== id);
    const { deletedAt, ...a } = d;
    canvas.artboards.push(a);
    save();
    drawCanvas();
    loadPages();
    cvSelect(a.id);
    cvFlyTo(a);
  }
  function recentlyDeleted(x, y) {
    const list = (canvas.deleted || []).filter((d) => Date.now() - d.deletedAt < 30 * DAY).sort((p, q) => q.deletedAt - p.deletedAt);
    ctxMenu(x, y, list.length ? list.slice(0, 15).map((d) => ({ label: "Restore “" + (d.name || d.url) + "”", key: ago(d.deletedAt), run: () => restoreScreen(d.id) })) : [{ label: "Nothing deleted in the last 30 days", disabled: true, run: () => {} }]);
  }
  addEventListener("keydown", (e) => {
    if (!isCanvas() || cv.editing || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    if (e.key !== "Backspace" && e.key !== "Delete") return;
    if (cv.note) { e.preventDefault(); return removeNote(cv.note); }
    if (cvMultiOn()) { e.preventDefault(); return cvDeleteSelection(); }
    if (cv.sel && canvas.artboards.some((a) => a.id === cv.sel)) { e.preventDefault(); return removeScreen(cv.sel); }
  });

  // ---------- Inspect (⇧D), like Dessn's (and Figma's Dev Mode) ----------
  // Hover a screen to see a layer's size, padding and margin; click to pin it (its specs go in the panel);
  // then hover another to measure the distance between them.
  const ins = { pin: null, hover: null, layer: null };
  function insFrame(e) {
    for (const [id, card] of cv.cards) {
      const r = card.body.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) continue;
      const f = card.body.querySelector("iframe");
      let doc = null;
      try { doc = f && f.contentDocument; } catch {}
      return { id, card, f, doc, r };
    }
    return null;
  }
  function insAt(e) {
    const hit = insFrame(e);
    if (!hit || !hit.doc) return hit ? { ...hit, el: null } : null;
    const k = hit.r.width / hit.f.offsetWidth;
    const el = hit.doc.elementFromPoint((e.clientX - hit.r.left) / k, (e.clientY - hit.r.top) / k);
    return { ...hit, el: el && el !== hit.doc.documentElement ? el : null, k };
  }
  // A layer's box in viewport coordinates.
  function insBox(t) {
    if (!t || !t.el || !t.el.isConnected) return null;
    const r = t.el.getBoundingClientRect(), fr = t.f.getBoundingClientRect(), vr = viewport.getBoundingClientRect(), k = fr.width / t.f.offsetWidth;
    return { x: fr.left - vr.left + r.left * k, y: fr.top - vr.top + r.top * k, w: r.width * k, h: r.height * k, k, r };
  }
  function insDraw() {
    if (!ins.layer) { ins.layer = Object.assign(document.createElement("div"), { className: "ins-layer" }); viewport.append(ins.layer); }
    const pointing = cvTool === "point", pts = (cv.points || []).filter((p) => p.el.isConnected);
    const on = isCanvas() && (cvTool === "inspect" || pointing || pts.length > 0);
    ins.layer.hidden = !on;
    if (!on) return;
    let html = "";
    if (cvTool !== "inspect") {
      // Select (E): the parts you've pointed at, numbered, and the one under the pointer.
      pts.forEach((p, i) => { const b = insBox(p); if (b) html += '<div class="pt-box" style="left:' + b.x + "px;top:" + b.y + "px;width:" + b.w + "px;height:" + b.h + 'px"></div><div class="pt-num" style="left:' + (b.x - 9) + "px;top:" + (b.y - 9) + 'px">' + (i + 1) + "</div>"; });
      const hb = pointing && insBox(ins.hover);
      if (hb && !pts.some((p) => p.el === ins.hover.el)) html += '<div class="pt-hover" style="left:' + hb.x + "px;top:" + hb.y + "px;width:" + hb.w + "px;height:" + hb.h + 'px"></div>';
      ins.layer.innerHTML = html;
      return;
    }
    const box = (b, cls) => '<div class="' + cls + '" style="left:' + b.x + "px;top:" + b.y + "px;width:" + b.w + "px;height:" + b.h + 'px"></div>';
    const label = (x, y, text, cls) => '<div class="ins-tag ' + (cls || "") + '" style="left:' + x + "px;top:" + y + 'px">' + esc(text) + "</div>";
    const px = (v) => Math.round(v * 10) / 10;
    // Padding and margin of the hovered layer (or the pinned one), as Dev Mode tints them.
    const show = ins.hover && ins.hover.el !== (ins.pin && ins.pin.el) ? ins.hover : ins.pin;
    const sb = insBox(show);
    if (sb) {
      const cs = show.f.contentWindow.getComputedStyle(show.el), k = sb.k;
      const p = ["Top", "Right", "Bottom", "Left"].map((d) => parseFloat(cs["padding" + d]) || 0), m = ["Top", "Right", "Bottom", "Left"].map((d) => parseFloat(cs["margin" + d]) || 0);
      if (m.some(Boolean)) html += '<div class="ins-margin" style="left:' + (sb.x - m[3] * k) + "px;top:" + (sb.y - m[0] * k) + "px;width:" + (sb.w + (m[1] + m[3]) * k) + "px;height:" + (sb.h + (m[0] + m[2]) * k) + "px;border-width:" + m.map((v) => v * k + "px").join(" ") + '"></div>';
      if (p.some(Boolean)) html += '<div class="ins-pad" style="left:' + sb.x + "px;top:" + sb.y + "px;width:" + sb.w + "px;height:" + sb.h + "px;border-width:" + p.map((v) => v * k + "px").join(" ") + '"></div>';
    }
    const pb = insBox(ins.pin), hb = insBox(ins.hover);
    if (hb && (!pb || ins.hover.el !== ins.pin.el)) { html += box(hb, "ins-hover"); html += label(hb.x, hb.y + hb.h + 4, px(hb.r.width) + " × " + px(hb.r.height)); }
    if (pb) { html += box(pb, "ins-pin"); html += label(pb.x, pb.y - 20, px(pb.r.width) + " × " + px(pb.r.height), "pin"); }
    // Distances between the pinned layer and the hovered one (same screen).
    if (pb && hb && ins.hover.el !== ins.pin.el && ins.hover.f === ins.pin.f) {
      const a = pb.r, b = hb.r, k = pb.k, ox = pb.x - a.left * k, oy = pb.y - a.top * k;
      const line = (x1, y1, x2, y2, d) => {
        if (d <= 0.5) return;
        const X = ox + Math.min(x1, x2) * k, Y = oy + Math.min(y1, y2) * k, W = Math.max(1, Math.abs(x2 - x1) * k), H = Math.max(1, Math.abs(y2 - y1) * k);
        html += '<div class="ins-line" style="left:' + X + "px;top:" + Y + "px;width:" + W + "px;height:" + H + 'px"></div>';
        html += label(X + W / 2 + 4, Y + H / 2 - 9, px(d), "dist");
      };
      const inside = (o, i) => i.left >= o.left && i.right <= o.right && i.top >= o.top && i.bottom <= o.bottom;
      if (inside(b, a) || inside(a, b)) {
        const [o, i] = inside(b, a) ? [b, a] : [a, b], cx = i.left + i.width / 2, cy = i.top + i.height / 2;
        line(cx, o.top, cx, i.top, i.top - o.top); line(cx, i.bottom, cx, o.bottom, o.bottom - i.bottom);
        line(o.left, cy, i.left, cy, i.left - o.left); line(i.right, cy, o.right, cy, o.right - i.right);
      } else {
        const my = (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2, mx = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
        const ly = Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom) ? my : a.top + a.height / 2;
        const lx = Math.max(a.left, b.left) < Math.min(a.right, b.right) ? mx : a.left + a.width / 2;
        if (b.left >= a.right) line(a.right, ly, b.left, ly, b.left - a.right);
        if (a.left >= b.right) line(b.right, ly, a.left, ly, a.left - b.right);
        if (b.top >= a.bottom) line(lx, a.bottom, lx, b.top, b.top - a.bottom);
        if (a.top >= b.bottom) line(lx, b.bottom, lx, a.top, a.top - b.bottom);
      }
    }
    ins.layer.innerHTML = html;
  }
  viewport.addEventListener("pointermove", (e) => {
    if ((cvTool !== "inspect" && cvTool !== "point") || !isCanvas() || hand) return;
    const t = insAt(e);
    ins.hover = t && t.el ? t : null;
    viewport.classList.toggle("ins-nope", !!(t && !t.doc));
    insDraw();
  });
  viewport.addEventListener("pointerleave", () => { if (cvTool === "inspect" || cvTool === "point") { ins.hover = null; insDraw(); } });
  // ---------- Select (E): point at parts of a screen, then ask Claude about them ----------
  function describePart(el) {
    const txt = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("alt") || "").trim().replace(/\\s+/g, " ");
    const cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3) : [];
    const path = [];
    for (let n = el.parentElement, i = 0; n && n.tagName !== "BODY" && i < 3; n = n.parentElement, i++) {
      const c = typeof n.className === "string" && n.className.trim() ? "." + n.className.trim().split(/\\s+/)[0] : "";
      path.unshift(n.tagName.toLowerCase() + c);
    }
    let source = "";
    try {
      const key = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
      for (let f = key && el[key], i = 0; f && i < 6; f = f.return, i++) if (f._debugSource) { source = f._debugSource.fileName.replace(/^.*\\/src\\//, "src/") + ":" + f._debugSource.lineNumber; break; }
    } catch {}
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase() + (cls.length ? "." + cls.join(".") : "");
    return {
      short: (txt ? "“" + (txt.length > 28 ? txt.slice(0, 27) + "…" : txt) + "”" : tag),
      long: tag + (txt ? " with the text “" + (txt.length > 80 ? txt.slice(0, 79) + "…" : txt) + "”" : "") + (path.length ? ", inside " + path.join(" > ") : "") + ", at " + Math.round(r.left) + "," + Math.round(r.top) + " (" + Math.round(r.width) + "×" + Math.round(r.height) + ")" + (source ? ", drawn in " + source : ""),
    };
  }
  function pointPick(e) {
    const t = insAt(e);
    if (t && !t.doc) return note("A copy runs on its own server: open it with Edit and select layers there.");
    if (!t || !t.el) return;
    const frame = itemById(t.id);
    if (!frame || !canvas.artboards.includes(frame)) return note("Point at parts of your app's screens.");
    cv.points = (cv.points || []).filter((p) => p.id === t.id); // one screen at a time
    const at = cv.points.findIndex((p) => p.el === t.el);
    if (at >= 0) cv.points.splice(at, 1);
    else cv.points.push({ ...t, ...describePart(t.el) });
    if (cv.sel !== t.id) cvSelect(t.id);
    else { side.points = null; renderSide(); }
    insDraw();
  }
  function pointsText(id) {
    const pts = (cv.points || []).filter((p) => p.id === id);
    if (!pts.length) return "";
    return "\\n\\nThe parts of the screen I'm pointing at:\\n" + pts.map((p, i) => i + 1 + ". " + p.long).join("\\n");
  }
  function insPick(e) {
    const t = insAt(e);
    if (t && !t.doc) return note("Copies run on their own server: open the copy (Edit) and hold ⌥ over a layer to measure it.");
    ins.pin = t && t.el ? t : null;
    insDraw();
    renderSide();
  }
  // Its specs, as Dev Mode lists them: click a value to copy it.
  const hex = (c) => {
    const m = /rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?/.exec(c || "");
    if (!m) return c;
    const h = "#" + [m[1], m[2], m[3]].map((v) => Math.round(+v).toString(16).padStart(2, "0")).join("").toUpperCase();
    return m[4] !== undefined && +m[4] < 1 ? (+m[4] === 0 ? "transparent" : h + " · " + Math.round(m[4] * 100) + "%") : h;
  };
  function sideInspect(box) {
    const t = ins.pin;
    const key = "inspect:" + (t ? Math.random() : "none");
    side.key = key;
    if (!t || !t.el.isConnected) {
      box.innerHTML = '<div class="sd-sec"><div class="sd-head"><b class="sd-name">Inspect</b></div><div class="sd-hint">Hover a screen to see sizes, padding (green) and margin (orange). Click a layer to pin it and see its specs here, then hover another to measure between them.</div></div><div class="sd-sec sd-grow"><div class="sd-hint">⇧D or Esc to leave Inspect. Copies: open one and hold ⌥ over a layer.</div></div>';
      return;
    }
    const el = t.el, cs = t.f.contentWindow.getComputedStyle(el), r = el.getBoundingClientRect();
    const rnd = (v) => String(Math.round(parseFloat(v) * 10) / 10);
    const four = (pfx) => { const v = ["Top", "Right", "Bottom", "Left"].map((d) => rnd(cs[pfx + d] || 0)); return v.every((x) => x === v[0]) ? v[0] : v[0] === v[2] && v[1] === v[3] ? v[0] + " " + v[1] : v.join(" "); };
    const rows = [];
    const sec = (title, list) => { const l = list.filter((x) => x && x[1] !== undefined && x[1] !== "" && x[1] !== null); if (l.length) rows.push([title, l]); };
    const name = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
    sec("Layout", [["Width", rnd(r.width)], ["Height", rnd(r.height)], cs.display.includes("flex") || cs.display.includes("grid") ? ["Display", cs.display + (cs.display.includes("flex") ? " · " + cs.flexDirection : "")] : null, cs.display.includes("flex") || cs.display.includes("grid") ? ["Gap", cs.rowGap === cs.columnGap ? rnd(cs.rowGap) : rnd(cs.rowGap) + " " + rnd(cs.columnGap)] : null, cs.display.includes("flex") ? ["Align", cs.alignItems + " · " + cs.justifyContent] : null, ["Padding", four("padding")], four("margin") !== "0" ? ["Margin", four("margin")] : null]);
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (hasText) sec("Typography", [["Font", cs.fontFamily.split(",")[0].replace(/["']/g, "")], ["Size", rnd(cs.fontSize)], ["Weight", cs.fontWeight], ["Line height", cs.lineHeight === "normal" ? "normal" : rnd(cs.lineHeight)], cs.letterSpacing !== "normal" ? ["Letter", cs.letterSpacing] : null, ["Colour", hex(cs.color)], cs.textAlign !== "start" ? ["Align", cs.textAlign] : null]);
    sec("Fill", [hex(cs.backgroundColor) !== "transparent" ? ["Background", hex(cs.backgroundColor)] : null, cs.backgroundImage !== "none" ? ["Image", cs.backgroundImage.slice(0, 60) + (cs.backgroundImage.length > 60 ? "…" : "")] : null]);
    sec("Border & radius", [parseFloat(cs.borderTopWidth) ? ["Border", rnd(cs.borderTopWidth) + " " + cs.borderTopStyle + " " + hex(cs.borderTopColor)] : null, cs.borderRadius !== "0px" ? ["Radius", cs.borderRadius] : null]);
    sec("Effects", [cs.boxShadow !== "none" ? ["Shadow", cs.boxShadow] : null, cs.opacity !== "1" ? ["Opacity", Math.round(cs.opacity * 100) + "%"] : null, cs.backdropFilter && cs.backdropFilter !== "none" ? ["Backdrop", cs.backdropFilter] : null]);
    // The CSS to copy, Dev Mode style.
    const css = [["width", rnd(r.width) + "px"], ["height", rnd(r.height) + "px"]];
    for (const p of ["display", "flex-direction", "gap", "align-items", "justify-content", "padding", "margin", ...(hasText ? ["font-family", "font-size", "font-weight", "line-height", "letter-spacing", "color"] : []), "background-color", "background-image", "border", "border-radius", "box-shadow", "opacity"]) {
      const v = cs.getPropertyValue(p);
      if (!v || ["normal", "none", "0px", "auto", "rgba(0, 0, 0, 0)", "1", "static", "block", "inline", "row", "stretch", "flex-start"].includes(v) || (p === "border" && v.startsWith("0px"))) continue;
      css.push([p, v]);
    }
    box.innerHTML = '<div class="sd-sec"><div class="sd-head"><span class="cv-tag">Inspect</span><b class="sd-name"></b></div><div class="sd-meta"></div></div>' +
      rows.map(([title, list]) => '<div class="sd-sec"><h5>' + title + '</h5><div class="ins-rows">' + list.map(([k, v]) => '<button class="ins-row" title="Copy"><span>' + esc(k) + "</span><b>" + esc(v) + "</b></button>").join("") + "</div></div>").join("") +
      '<div class="sd-sec sd-grow"><h5>CSS <button class="ins-copy">Copy</button></h5><pre class="ins-css"></pre></div>';
    box.querySelector(".sd-name").textContent = name;
    box.querySelector(".sd-meta").textContent = (el.innerText || "").trim().replace(/\\s+/g, " ").slice(0, 60) || "In " + ((itemById(t.id) || {}).name || "this screen");
    const text = css.map(([k, v]) => k + ": " + v + ";").join("\\n");
    box.querySelector(".ins-css").textContent = text;
    const copy = (v, what) => navigator.clipboard && navigator.clipboard.writeText(v).then(() => note("Copied " + what + "."));
    box.querySelector(".ins-copy").addEventListener("click", () => copy(text, "the CSS"));
    for (const b of box.querySelectorAll(".ins-row")) b.addEventListener("click", () => copy(b.querySelector("b").textContent, b.querySelector("span").textContent.toLowerCase()));
  }
  // The tool bar at the bottom.
  let toolHand = false, cvTool = "select";
  function setTool(t) {
    const was = cvTool;
    cvTool = t;
    if (was === "point" || t === "point") { ins.hover = null; insDraw(); side.points = null; renderSide(); }
    if (was === "inspect" || t === "inspect") { ins.pin = ins.hover = null; viewport.classList.remove("ins-nope"); insDraw(); side.key = null; renderSide(); }
    toolHand = t === "hand";
    setHand(toolHand);
    viewport.dataset.tool = t;
    for (const b of document.querySelectorAll(".cv-tools [data-t]")) b.classList.toggle("on", b.dataset.t === t);
    drawFrameBar();
  }
  // Text, Section and Arrow act on the next press on the canvas, then it's back to Select.
  viewport.addEventListener("pointerdown", (e) => {
    if (!isCanvas() || e.button !== 0) return;
    // An arrow: select it (it's drawn under the frames' events).
    const hit = e.target.closest && e.target.closest(".cv-user .hit");
    if (hit && cvTool === "select") { e.stopPropagation(); return noteSelect(hit.dataset.id); }
    if (cvTool === "inspect") { e.stopPropagation(); e.preventDefault(); return insPick(e); }
    if (cvTool === "point") { if (e.target.closest(".cv-head")) return; e.stopPropagation(); e.preventDefault(); return pointPick(e); }
    if (!/^(text|section|arrow)$/.test(cvTool)) {
      if (cv.note && !e.target.closest(".cv-sec, .cv-text")) noteSelect(null);
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    const p = toWorld(e);
    if (cvTool === "text") {
      const n = { id: noteId(), kind: "text", x: snap8(p.x), y: snap8(p.y - 20), text: "" };
      cvNotes().push(n);
      setTool("select");
      drawNotes();
      noteSelect(n.id);
      return setTimeout(() => editNote(n.id));
    }
    if (cvTool === "section") {
      const n = { id: noteId(), kind: "section", name: "Section", x: snap8(p.x), y: snap8(p.y), w: 0, h: 0 };
      cvNotes().push(n);
      drawNotes();
      try { viewport.setPointerCapture(e.pointerId); } catch {}
      const move = (ev) => { const q = toWorld(ev); n.x = snap8(Math.min(p.x, q.x)); n.y = snap8(Math.min(p.y, q.y)); n.w = snap8(Math.abs(q.x - p.x)); n.h = snap8(Math.abs(q.y - p.y)); drawNotes(); };
      const up = () => {
        viewport.removeEventListener("pointermove", move);
        viewport.removeEventListener("pointerup", up);
        if (n.w < 40 || n.h < 40) Object.assign(n, { w: 960, h: 640 }); // a click: a starting size
        setTool("select");
        save();
        drawNotes();
        noteSelect(n.id);
      };
      viewport.addEventListener("pointermove", move);
      viewport.addEventListener("pointerup", up);
      return;
    }
    // Arrow: from one frame to another.
    const from = frameAt(e);
    if (!from) { note("Drag from one frame to another."); return; }
    const g = cv.layer.querySelector(".cv-user");
    const ghost = document.createElementNS("http://www.w3.org/2000/svg", "path");
    ghost.setAttribute("class", "ua on");
    ghost.setAttribute("stroke-width", 2 / cam.z);
    g.append(ghost);
    const r = itemRect(itemById(from));
    try { viewport.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => { const q = toWorld(ev); ghost.setAttribute("d", "M" + (r.x + r.w) + " " + (r.y + Math.min(r.h / 2, 160)) + " L" + q.x + " " + q.y); };
    const up = (ev) => {
      viewport.removeEventListener("pointermove", move);
      viewport.removeEventListener("pointerup", up);
      ghost.remove();
      setTool("select");
      const to = frameAt(ev);
      if (!to || to === from) return note("Let go over another frame to connect them.");
      const a = { id: noteId(), from, to };
      cvArrows().push(a);
      save();
      drawLinks();
      noteSelect(a.id);
    };
    viewport.addEventListener("pointermove", move);
    viewport.addEventListener("pointerup", up);
  }, true);
  for (const b of document.querySelectorAll(".cv-tools [data-t]")) b.addEventListener("click", () => {
    const t = b.dataset.t;
    if (t === "frame") return addFramePop(b);
    if (t === "concept") return openConceptForm(b);
    if (t === "help") return shortcuts();
    if (t === "image") return pickBoardImage();
    setTool(t);
  });
  $(".sd-zoom .z-in").addEventListener("click", () => zoomAt(cam.z * 1.25, openW() / 2, viewport.clientHeight / 2));
  $(".sd-zoom .z-out").addEventListener("click", () => zoomAt(cam.z / 1.25, openW() / 2, viewport.clientHeight / 2));
  $(".sd-zoom .z-val").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const it = cv.sel ? itemById(cv.sel) : null;
    ctxMenu(r.left - 120, r.bottom + 4, [
      { label: "Zoom in", key: "⌘+", run: () => zoomAt(cam.z * 1.25, openW() / 2, viewport.clientHeight / 2) },
      { label: "Zoom out", key: "⌘−", run: () => zoomAt(cam.z / 1.25, openW() / 2, viewport.clientHeight / 2) },
      "-",
      { label: "Zoom to fit", key: "⇧1", run: () => fitCanvas() },
      { label: "Zoom to selection", key: "⇧2", disabled: !it, run: () => cvFlyTo(it, true) },
      { label: "Zoom to 50%", run: () => zoomAt(0.5, openW() / 2, viewport.clientHeight / 2) },
      { label: "Zoom to 100%", key: "⇧0", run: () => zoomAt(1, openW() / 2, viewport.clientHeight / 2) },
    ]);
  });
  // The left sidebar: leave, search, the library.
  $(".sb-exit").addEventListener("click", () => $(".exit").click());
  $(".sb-name").textContent = PROJECT || "Canvas";
  // ⌘F finds text inside the frames too (as Dessn's find): matching screens stay lit on the canvas.
  // A screen's words, read from its picture (every screen has one, drawn or not); fetched once, then the list filters again.
  const snapText = new Map();
  function frameText(id) {
    const it = itemById(id);
    if (it && it.snap) {
      if (!snapText.has(it.snap)) {
        snapText.set(it.snap, "");
        fetch(it.snap).then((r) => r.text()).then((html) => {
          const d = new DOMParser().parseFromString(html, "text/html");
          for (const n of d.querySelectorAll("script, style, noscript, template")) n.remove();
          const words = [], walk = d.createTreeWalker(d.body || d.documentElement, NodeFilter.SHOW_TEXT);
          while (walk.nextNode()) { const t = walk.currentNode.nodeValue.trim(); if (t) words.push(t); }
          snapText.set(it.snap, words.join(" "));
          if (($(".sb-search input").value || "").trim()) sbFilter();
        }).catch(() => {});
      }
      return snapText.get(it.snap);
    }
    const c = cv.cards && cv.cards.get(id), f = c && c.body.querySelector("iframe");
    try { return (f && f.contentDocument && f.contentDocument.body && f.contentDocument.body.innerText) || ""; } catch { return ""; }
  }
  function sbFilter() {
    const q = ($(".sb-search input").value || "").trim().toLowerCase();
    const hits = new Set();
    for (const b of document.querySelectorAll(".pages .pg-body .pg-route")) {
      const old = b.querySelector(".pg-hit");
      if (old) old.remove();
      const id = b.dataset.screen || b.dataset.copy;
      const byName = !q || b.textContent.toLowerCase().includes(q);
      let snip = "";
      if (q && !byName && b.dataset.screen) {
        const t = frameText(b.dataset.screen).replace(/\\s+/g, " ");
        const at = t.toLowerCase().indexOf(q);
        if (at >= 0) snip = (at > 14 ? "…" : "") + t.slice(Math.max(0, at - 14), at + q.length + 24).trim();
      }
      b.hidden = !!q && !byName && !snip;
      if (snip) b.append(Object.assign(document.createElement("span"), { className: "pg-hit", textContent: snip }));
      if (q && !b.hidden && id) hits.add(id);
    }
    if (cv.cards) for (const [id, c] of cv.cards) c.el.classList.toggle("cv-dim", !!q && !hits.has(id));
  }
  $(".sb-search input").addEventListener("input", sbFilter);
  $(".sb-search input").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") { e.target.value = ""; sbFilter(); e.target.blur(); }
    if (e.key === "Enter") { const first = [...document.querySelectorAll(".pages .pg-body .pg-route")].find((b) => !b.hidden); if (first) first.click(); }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      // Step through the matches, as Dessn's find does.
      e.preventDefault();
      const rows = [...document.querySelectorAll(".pages .pg-body .pg-route")].filter((b) => !b.hidden);
      if (!rows.length) return;
      const at = rows.findIndex((b) => b.classList.contains("on"));
      const next = rows[(at + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      next.click();
    }
  });
  for (const b of document.querySelectorAll(".sb-lib [data-p]")) b.addEventListener("click", () => $("." + b.dataset.p).click());
  addEventListener("keydown", (e) => {
    if (!isCanvas() || cv.editing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && (e.key === "k" || e.key === "K" || e.key === "f" || e.key === "F")) { e.preventDefault(); return $(".sb-search input").focus(); }
    if (mod && e.key === "\\\\") { e.preventDefault(); document.querySelector(".studio").classList.toggle("panels-off"); viewport.classList.toggle("side-open", !document.querySelector(".studio").classList.contains("panels-off")); return; }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    if (mod && e.shiftKey && e.code === "KeyL") { const it = itemById(cv.sel); if (it && !cv.copies.includes(it)) { e.preventDefault(); return cvLock(it); } }
    if (mod && e.shiftKey && e.code === "KeyY") { e.preventDefault(); return allVersions(itemById(cv.sel)); }
    if (mod && e.code === "KeyZ") { e.preventDefault(); return undoStep(!e.shiftKey); }
    if (mod && e.code === "KeyY") { e.preventDefault(); return undoStep(false); }
    if (mod && e.key === "0") { e.preventDefault(); return zoomAt(1, openW() / 2, viewport.clientHeight / 2); }
    if (mod && e.shiftKey && e.code === "KeyC") { const a = canvas.artboards.find((x) => x.id === cv.sel); if (a) { e.preventDefault(); return exportPng(a, "copy"); } }
    if (mod && (e.key === "a" || e.key === "A")) { e.preventDefault(); return cvMultiSet([...cv.cards.keys()].filter((id) => cv.cards.get(id).kind !== "pending")); }
    if (e.altKey && !mod && cvMultiOn()) {
      const k = e.shiftKey ? { KeyH: "dh", KeyV: "dv" }[e.code] : { KeyA: "l", KeyH: "c", KeyD: "r", KeyW: "t", KeyV: "m", KeyS: "b" }[e.code];
      if (k) { e.preventDefault(); return cvAlign(k); }
    }
    if (e.altKey || mod) return;
    if (e.key.startsWith("Arrow") && !document.querySelector(".studio.full") && cvNudge(e.key, e.shiftKey ? 10 : 1)) return e.preventDefault();
    if (e.key === "v" || e.key === "V") setTool("select");
    if ((e.key === "]" || e.key === "[") && cv.sel) { const it = itemById(cv.sel); if (it && !cv.copies.includes(it)) cvOrder(it, e.key === "]" ? 1 : -1); }
    if ((e.key === "t" || e.key === "T") && !e.shiftKey) setTool("text");
    if (e.shiftKey && e.code === "KeyS") { e.preventDefault(); setTool("section"); }
    if (!e.shiftKey && (e.key === "e" || e.key === "E") && (cvTool === "point" || canvas.artboards.some((a) => a.id === cv.sel))) { e.preventDefault(); setTool(cvTool === "point" ? "select" : "point"); }
    if (e.shiftKey && e.code === "KeyD") { e.preventDefault(); setTool(cvTool === "inspect" ? "select" : "inspect"); }
    if (e.shiftKey && e.code === "KeyL") { e.preventDefault(); setTool("arrow"); }
    if (e.key === "Escape" && cvTool === "inspect" && ins.pin) { ins.pin = null; insDraw(); renderSide(); }
    else if (e.key === "Escape" && cvTool !== "select" && cvTool !== "hand") setTool("select");
    else if (e.key === "Escape" && (cv.points || []).length) { cv.points = []; side.points = null; renderSide(); insDraw(); }
    else if (e.key === "Escape" && cvMultiOn()) cvSelect(null);
    if (e.key === "i" || e.key === "I") pickBoardImage();
    if (e.key === "h" || e.key === "H") setTool("hand");
    if (e.key === "a" || e.key === "A") { e.preventDefault(); addFramePop(null); }
    // O: open the selected screen (or the last one) to inspect and change it; Canvas or Esc comes back.
    if ((e.key === "o" || e.key === "O") && !e.shiftKey && !document.querySelector(".studio.full")) { const a = viewTarget(); if (a) { e.preventDefault(); cvOpen(a); } }
    // F: the selected frame full screen (Esc comes back).
    if ((e.key === "f" || e.key === "F") && cv.sel) cvFull(!document.querySelector(".studio.full"));
    if (e.key === "Escape" && document.querySelector(".studio.full")) { e.uitLeftFull = true; cvFull(false); }
  });
  addEventListener("keyup", (e) => { if (e.code === "Space") setHand(toolHand); });
  paintCanvas();

  // ---------- right-click menus, as in a design tool ----------
  function ctxMenu(x, y, items) {
    let m = $(".ctx-menu");
    if (!m) { m = Object.assign(document.createElement("div"), { className: "ctx-menu" }); document.body.append(m); }
    m.innerHTML = "";
    for (const it of items) {
      if (it === "-") { m.append(Object.assign(document.createElement("hr"))); continue; }
      if (!it) continue;
      if (it.heading) { m.append(Object.assign(document.createElement("div"), { className: "ctx-h", textContent: it.heading })); continue; }
      const b = Object.assign(document.createElement("button"), { className: it.danger ? "danger" : "" });
      b.disabled = !!it.disabled;
      b.innerHTML = "<span></span><kbd></kbd>";
      b.firstChild.textContent = it.label;
      b.lastChild.textContent = it.sub ? "›" : it.key || "";
      // A submenu (Dessn's More): opens in place, with a way back.
      if (it.sub) b.addEventListener("click", () => { const l = m.offsetLeft, t = m.offsetTop; ctxMenu(l, t, [{ label: "‹ " + it.label, run: () => ctxMenu(l, t, items) }, "-", ...it.sub]); });
      else b.addEventListener("click", () => { m.hidden = true; it.run(); });
      m.append(b);
    }
    m.hidden = false;
    m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + "px";
    m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + "px";
  }
  // A menu that opens upward from a button in a bottom bar.
  function menuAbove(btn, items) {
    const r = btn.getBoundingClientRect();
    ctxMenu(r.left, r.top, items);
    const m = $(".ctx-menu");
    m.style.top = Math.max(8, r.top - m.offsetHeight - 6) + "px";
  }
  addEventListener("pointerdown", (e) => { const m = $(".ctx-menu"); if (m && !m.hidden && !e.target.closest(".ctx-menu")) m.hidden = true; }, true);
  addEventListener("blur", () => { const m = $(".ctx-menu"); if (m) m.hidden = true; });
  const sideBtn = (a) => $(".cv-side [data-a=" + a + "]");
  function frameMenu(it, x, y) {
    cvSelect(it.id);
    if (cv.copies.includes(it)) {
      const ready = it.status === "ready";
      return ctxMenu(x, y, [
        { label: "Ask Claude", key: "⌘↵", run: () => sideAsk() },
        "-",
        { label: cv.live === it.id ? "Stop playing" : "Play", key: "↵", run: () => (cv.live === it.id ? cpLive(null) : cpOpen(it)) },
        { label: "Edit", key: "E", disabled: !ready, run: () => cpEdit(it) },
        { label: cv.compare === it.id ? "Stop comparing" : "Compare with your app", disabled: !ready, run: () => cpCompare(it) },
        { label: "Show the code", run: () => sideTab("code") },
        { label: "Rename", run: () => { const c = cv.cards.get(it.id); if (c && c.rename) c.rename(); } },
        "-",
        { label: "Apply to app", disabled: !it.changed, run: () => cpApply(it, sideBtn("apply")) },
        { label: "Delete copy…", danger: true, run: () => cpDelete(it, sideBtn("delete")) },
      ]);
    }
    if (canvas.artboards.includes(it)) return ctxMenu(x, y, [
      { label: "Ask Claude", key: "⌘↵", run: () => sideAsk() },
      { label: "Copy prompt for Claude Code", run: () => copyText(agentPrompt(it), "Prompt copied: paste it into Claude Code and say what to change.") },
      "-",
      { label: cv.play === it.id ? "Stop playing" : "Play", key: "↵", run: () => cvPlay(cv.play === it.id ? null : it.id) },
      { label: "Full screen", key: "F", run: () => cvFull(true) },
      { label: "Open", run: () => cvOpen(it) },
      { label: "Duplicate", key: "⌘D", run: () => cpDuplicate(it) },
      "-",
      { label: "Copy as PNG", key: "⇧⌘C", run: () => exportPng(it, "copy") },
      { label: "Copy link", run: () => copyText(frameLink(it), "Link to this frame copied.") },
      { label: "More", sub: [
        { label: "Zoom to it", key: "⇧2", run: () => cvFlyTo(it, true) },
        { label: "Compare versions…", run: () => compareVersions(it) },
        { label: "Export PNG…", run: () => exportPng(it, "download") },
        { label: "Copy page address", run: () => copyText(new URL(it.url || "/", location.origin).href, "Page address copied.") },
        "-",
        { label: it.locked ? "Unlock" : "Lock", key: "⇧⌘L", run: () => cvLock(it) },
        { label: "Bring to front", key: "]", run: () => cvOrder(it, 1) },
        { label: "Send to back", key: "[", run: () => cvOrder(it, -1) },
      ] },
      "-",
      { label: "Delete", key: "⌫", danger: true, disabled: !!it.locked, run: () => removeScreen(it.id) },
    ]);
  }
  viewport.addEventListener("contextmenu", (e) => {
    if (!isCanvas() || cv.editing) return;
    e.preventDefault();
    // By position: the shield over live screens takes the event, not the card.
    for (const [id, card] of cv.cards) {
      const r = card.el.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) { const it = itemById(id); if (it) return frameMenu(it, e.clientX, e.clientY); }
    }
    cvSelect(null);
    ctxMenu(e.clientX, e.clientY, [
      { label: "New thread…", key: "⌘↵", run: () => threadNew() },
      { label: "New concept…", run: () => openConceptForm($(".cv-bar .cv-concept")) },
      { label: "Refresh pictures", run: () => $(".cv-bar .cv-refresh").click() },
      "-",
      { label: "Zoom to fit", key: "⇧1", run: () => fitCanvas() },
      { label: "Zoom to 100%", key: "⌘0", run: () => zoomAt(1, openW() / 2, viewport.clientHeight / 2) },
      { label: "Undo", key: "⌘Z", disabled: !undoStack.length, run: () => undoStep(true) },
      { label: "Redo", key: "⇧⌘Z", disabled: !redoStack.length, run: () => undoStep(false) },
      "-",
      { label: "Add text", key: "T", run: () => setTool("text") },
      { label: "Add section", key: "⇧S", run: () => setTool("section") },
      { label: "Add image…", key: "I", run: () => pickBoardImage() },
      { label: "Select all", key: "⌘A", run: () => cvMultiSet([...cv.cards.keys()].filter((id) => cv.cards.get(id).kind !== "pending")) },
      "-",
      { label: "Recently deleted…", run: () => recentlyDeleted(e.clientX, e.clientY) },
      { label: "Keyboard shortcuts", key: "?", run: () => shortcuts() },
    ]);
  });
  // The frames in reading order, for N / ⇧N.
  function frameOrder() {
    return [...canvas.artboards.filter(onBoard), ...cv.copies].map((it) => [it, itemRect(it)]).sort((a, b) => a[1].y - b[1].y || a[1].x - b[1].x).map((p) => p[0]);
  }
  function shortcuts() {
    let m = $(".kb-sheet");
    if (!m) {
      m = Object.assign(document.createElement("div"), { className: "kb-sheet" });
      const rows = [["Canvas", ""], ["Pan", "Space-drag"], ["Zoom", "⌘ scroll · ⌘= ⌘−"], ["Zoom to fit", "⇧1"], ["Zoom to selection", "⇧2"], ["Zoom to 100%", "⇧0"], ["Next / previous frame", "N · ⇧N"], ["Duplicate a screen", "⌘D · ⌥-drag"], ["Select · Hand", "V · H"], ["Text · Section · Arrow · Image", "T · ⇧S · ⇧L · I"], ["Select several", "drag a box · ⇧-click · ⌘A"], ["Inspect (sizes, spacing, type)", "⇧D"], ["Select parts to ask about", "E"], ["See all versions (a copy)", "⇧⌘Y"], ["Copy a screen as PNG", "⇧⌘C"], ["Move what’s selected", "← ↑ → ↓ · ⇧ for 10"], ["Align several", "⌥A ⌥H ⌥D · ⌥W ⌥V ⌥S"], ["Space evenly", "⌥⇧H · ⌥⇧V"], ["Undo · redo (canvas)", "⌘Z · ⇧⌘Z"], ["Zoom to 100%", "⌘0"], ["Lock · front · back", "⇧⌘L · ] · ["], ["Pan", "Space-drag · H · trackpad"], ["Add frame", "A"], ["Delete (Recently deleted keeps it)", "⌫"], ["Hide panels · full screen", "⌘\\\\ · F"], ["Full screen: previous · next state", "← →"], ["Search", "⌘K"], ["New thread (nothing selected)", "⌘↵"], ["Frames", ""], ["Ask Claude", "⌘↵"], ["Play a screen or copy", "↵"], ["Open a screen (inspect and change it)", "O · Screen at the top"], ["Open at a layer, selected", "double-click it"], ["Edit a copy", "E"], ["Stop playing · leave", "Esc"], ["Versions", "⇧⌘Y"], ["Menu", "Right-click"]];
      m.innerHTML = '<div class="kb-card"><h4>Keyboard shortcuts</h4>' + rows.map(([a, b]) => b ? '<div class="kb-row"><span>' + a + "</span><kbd>" + b + "</kbd></div>" : "<h5>" + a + "</h5>").join("") + "</div>";
      m.addEventListener("pointerdown", (e) => { if (e.target === m) m.hidden = true; });
      document.body.append(m);
    }
    m.hidden = !m.hidden;
  }
  addEventListener("keydown", (e) => {
    if (!isCanvas() || cv.editing || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const it = cv.sel ? itemById(cv.sel) : null;
    const mod = e.metaKey || e.ctrlKey;
    const sheet = $(".kb-sheet");
    if (e.key === "Escape" && sheet && !sheet.hidden) { sheet.hidden = true; return; }
    if (e.key === "?" || (e.key === "/" && e.shiftKey)) { e.preventDefault(); return shortcuts(); }
    if (e.shiftKey && !mod && e.code === "Digit2" && it) { e.preventDefault(); return cvFlyTo(it, true); }
    if (!mod && (e.key === "n" || e.key === "N")) {
      const order = frameOrder();
      if (!order.length) return;
      const i = order.indexOf(it);
      const next = order[(i < 0 ? 0 : i + (e.shiftKey ? order.length - 1 : 1)) % order.length];
      cvSelect(next.id);
      return cvFlyTo(next);
    }
    if (!mod && !e.shiftKey && (e.key === "e" || e.key === "E") && it && cv.copies.includes(it)) { e.preventDefault(); return cpEdit(it); }
    if (mod && !e.shiftKey && (e.key === "d" || e.key === "D") && it && canvas.artboards.includes(it)) { e.preventDefault(); return cpDuplicate(it); }
    if (mod && e.shiftKey && (e.key === "y" || e.key === "Y") && it && cv.copies.includes(it)) { e.preventDefault(); sideTab("design"); const v = $(".cv-side .sd-versions"); if (v) v.scrollIntoView({ block: "nearest" }); return; }
    if (e.key === "Escape" && !e.uitLeftFull && !cv.live && !cv.play && !cv.compare && cv.sel) cvSelect(null);
  });
  // ⌘↵ with something selected on the canvas: ask Claude about it; with nothing selected, a new thread.
  addEventListener("keydown", (e) => {
    if (!isCanvas() || cv.editing || e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    e.preventDefault();
    cv.sel ? sideAsk() : threadNew();
  });
  function fillCopy(card, c) {
    const nameEl = card.el.querySelector(".cv-name");
    if (!nameEl.querySelector("input")) nameEl.textContent = c.name; // not while it's being renamed
    card.el.querySelector(".cv-meta").textContent = c.branch;
    card.el.title = "A copy of your app on the branch " + c.branch + ": double-click to use it here";
    const flag = card.el.querySelector(".cv-flag");
    flag.textContent = c.busy ? "Claude is working…" : c.changed ? c.changed + " file" + (c.changed === 1 ? "" : "s") + " changed" : "No changes yet";
    flag.classList.toggle("busy", !!c.busy);
    card.el.classList.toggle("editing", cv.editing === c.id);
    for (const b of card.el.querySelectorAll(".cv-actions button")) b.classList.toggle("on", (b.dataset.role === "play" && cv.live === c.id) || (b.dataset.role === "compare" && cv.compare === c.id));
    const [w, h] = c.req.size;
    const comparing = cv.compare === c.id && c.status === "ready";
    const src = c.status === "ready" && c.url ? c.url + (c.path || "/") : "";
    const key = (comparing ? "swipe:" : "") + (src || c.status + "|" + (c.error || ""));
    if (card.shown === key) return;
    card.shown = key;
    card.body.innerHTML = "";
    if (comparing) return swipe(card, c, w, h);
    if (src) {
      const f = Object.assign(document.createElement("iframe"), { src, title: c.name });
      Object.assign(f.style, { width: w + "px", height: h + "px" });
      card.body.append(f);
      return;
    }
    const wait = Object.assign(document.createElement("div"), { className: "cv-wait" });
    const box = document.createElement("div");
    box.className = "cp-state";
    box.append(Object.assign(document.createElement("span"), { textContent: c.missing ? "Its folder is gone" : CP_STATUS[c.status] || c.status }));
    if (c.status === "failed" && c.error) box.append(Object.assign(document.createElement("small"), { textContent: c.error }));
    if ((c.status === "stopped" || c.status === "failed") && !c.missing) {
      const b = Object.assign(document.createElement("button"), { textContent: c.status === "failed" ? "Try again" : "Start" });
      b.addEventListener("click", (e) => { e.stopPropagation(); cpStart(c); });
      box.append(b);
    }
    wait.append(box);
    card.body.append(wait);
  }
  // ---------- links and prompts ----------
  const copyText = (t, msg) => (navigator.clipboard ? navigator.clipboard.writeText(t).then(() => note(msg), () => note("Couldn't copy.")) : note("Couldn't copy."));
  // The studio, opened on this frame.
  const frameLink = (it) => location.origin + location.pathname + "#frame=" + encodeURIComponent(it.id);
  // What Claude Code needs to work on a screen, for pasting into a session of your own.
  function agentPrompt(it) {
    return "Work on the screen “" + (it.name || it.url) + "” of this app (open it at " + new URL(it.url || "/", location.origin).href + ")." +
      pointsText(it.id) + "\\n\\nWhat I want changed: ";
  }

  // ---------- Full screen (F), as Dessn's: ‹ › step through the screen's saved states ----------
  function cvFull(on) {
    const st = document.querySelector(".studio");
    st.classList.toggle("full", on);
    viewport.classList.toggle("side-open", !on);
    const it = itemById(cv.sel);
    if (it && cv.copies.includes(it) && on && cv.live !== it.id) cpOpen(it); else if (it) cvFlyTo(it, true);
    drawFrameBar();
  }
  // The frames to step through: the arrow chain it's in, else screens of the same name ("Wallet · …"), else all screens.
  function fullSeq(it) {
    const arr = cvArrows();
    const nextOf = (id) => (arr.find((a) => a.from === id) || {}).to, prevOf = (id) => (arr.find((a) => a.to === id) || {}).from;
    let start = it.id;
    const back = new Set([start]);
    while (prevOf(start) && !back.has(prevOf(start))) { start = prevOf(start); back.add(start); }
    const chain = [], seen = new Set();
    for (let c = start; c && !seen.has(c); c = nextOf(c)) { seen.add(c); const x = itemById(c); if (x && canvas.artboards.includes(x)) chain.push(x); }
    if (chain.length > 1 && chain.includes(it)) return chain;
    const base = (n) => (n || "").split(" · ")[0].trim();
    const fam = canvas.artboards.filter((a) => base(a.name) === base(it.name));
    if (fam.length > 1) return fam.sort((a, b) => a.y - b.y || a.x - b.x);
    return canvas.artboards;
  }
  function fullStep(d) {
    const it = itemById(cv.sel);
    if (!it || !canvas.artboards.includes(it)) return;
    const seq = fullSeq(it), i = seq.indexOf(it);
    const next = seq[(i + d + seq.length) % seq.length];
    if (!next || next === it) return;
    if (cv.play) cvPlay(null);
    cvSelect(next.id);
    cvFlyTo(next, true);
  }
  function drawFullHud() {
    const hud = $(".cv-fullhud");
    if (!hud) return;
    const it = itemById(cv.sel);
    const show = !!document.querySelector(".studio.full") && isCanvas() && !!it && canvas.artboards.includes(it);
    hud.hidden = !show;
    if (!show) return;
    const seq = fullSeq(it);
    hud.innerHTML = '<button data-h="prev" title="Previous (←)">‹</button><span class="fh-pos"></span><b></b><button data-h="next" title="Next (→)">›</button><i></i>' +
      '<button data-h="play">' + (cv.play === it.id ? "Stop playing" : "Play <kbd>↵</kbd>") + '</button><button data-h="exit">Exit <kbd>Esc</kbd></button>';
    hud.querySelector(".fh-pos").textContent = seq.indexOf(it) + 1 + " / " + seq.length;
    hud.querySelector("b").textContent = it.name || it.url;
  }
  $(".cv-fullhud").addEventListener("click", (e) => {
    const b = e.target.closest("button"), it = itemById(cv.sel);
    if (!b || !it) return;
    if (b.dataset.h === "prev") fullStep(-1);
    if (b.dataset.h === "next") fullStep(1);
    if (b.dataset.h === "play") cvPlay(cv.play === it.id ? null : it.id);
    if (b.dataset.h === "exit") { if (cv.play) cvPlay(null); cvFull(false); }
  });
  addEventListener("keydown", (e) => {
    if (!document.querySelector(".studio.full") || !isCanvas() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); fullStep(e.key === "ArrowRight" ? 1 : -1); }
  });

  // ---------- Frame bar (Dessn's bar for the selected frame) ----------
  function drawFrameBar() {
    const bar = $(".cv-framebar");
    if (!bar) return;
    const it = cv.sel && cv.multi.size <= 1 ? itemById(cv.sel) : null;
    const show = isCanvas() && !!it && canvas.artboards.includes(it);
    bar.hidden = !show;
    drawFullHud();
    if (!show) return;
    const playing = cv.play === it.id;
    bar.innerHTML =
      '<button data-f="play" class="' + (playing ? "on" : "") + '" title="' + (playing ? "Stop playing (Esc)" : "Use the screen right here (↵)") + '"><svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>' + (playing ? "Stop" : "Play") + "</button>" +
      '<button data-f="point" class="' + (cvTool === "point" ? "on" : "") + '" title="Point at parts to ask Claude about (E)"><svg viewBox="0 0 24 24"><path d="M5 3l6.5 17 2.4-7.1L21 10.5z"/></svg>Select</button>' +
      '<button data-f="extract" title="Extract current state · Record flow"><svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>Extract<svg class="fb-caret" viewBox="0 0 24 24"><path d="M7 10l5 5 5-5"/></svg></button>' +
      '<i></i><button data-f="ask" class="fb-ask" title="Ask Claude about this screen (⌘↵)"><svg viewBox="0 0 24 24"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>Ask Claude</button>';
  }
  // Wait for a played screen to load, then run f.
  async function whenPlaying(id, f) {
    for (let i = 0; i < 80; i++) {
      const c = cv.cards.get(id), fr = c && c.body.querySelector("iframe");
      try { if (cv.play === id && fr && fr.contentWindow.__uitSnapshot && fr.contentDocument.readyState === "complete") return f(c); } catch {}
      await sleep(150);
    }
  }
  $(".cv-framebar").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    const it = itemById(cv.sel);
    if (!b || !it) return;
    const f = b.dataset.f;
    if (f === "play") cvPlay(cv.play === it.id ? null : it.id);
    if (f === "point") setTool(cvTool === "point" ? "select" : "point");
    if (f === "ask") sideAsk();
    if (f === "extract") menuAbove(b, [
      { label: "Extract current state", run: () => { if (cv.play === it.id) return playExtract(); cvPlay(it.id); note("Playing: use the screen, then Extract current state again to keep what it shows."); } },
      { label: cv.rec ? "Stop recording" : "Record flow", run: () => { if (cv.rec) return playRecord(false); if (cv.play !== it.id) cvPlay(it.id); whenPlaying(it.id, () => playRecord(true)); } },
    ]);
    drawFrameBar();
  });

  // ---------- Play (Dessn's ↵ on a frame) ----------
  // The screen runs in place. Extract current state turns what's showing into a new frame beside it;
  // Record flow does that after every tap or page change, with arrows between the steps.
  function cvPlay(id) {
    if (cv.rec) playRecord(false);
    if (id && cv.live) cpLive(null);
    cv.play = id || null;
    drawCanvas();
    drawFrameBar();
    if (id) { const it = itemById(id); if (it) cvFlyTo(it, true); }
  }
  function drawPlayBar(card, it) {
    let bar = card.el.querySelector(".cv-playbar");
    if (cv.play !== it.id) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = Object.assign(document.createElement("div"), { className: "cv-playbar" });
      bar.addEventListener("pointerdown", (e) => e.stopPropagation());
      bar.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.dataset.p === "extract") playExtract(b);
        if (b.dataset.p === "rec") playRecord(!cv.rec);
        if (b.dataset.p === "reload") { const f = card.body.querySelector("iframe"); if (f) f.src = itemById(card.id).url || "/"; }
        if (b.dataset.p === "stop") cvPlay(null);
      });
      card.el.append(bar);
    }
    const n = cv.rec ? Math.max(0, cv.rec.steps - 1) : 0;
    bar.innerHTML = '<span class="pb-dot"></span><b>Playing</b>' +
      '<button data-p="extract" title="Save what the screen shows now as a new frame beside it">Extract state</button>' +
      '<button data-p="rec" class="' + (cv.rec ? "on" : "") + '" title="' + (cv.rec ? "Stop recording" : "Each tap or page change becomes a frame, joined by arrows") + '">' + (cv.rec ? "Stop recording" + (n ? " · " + n : "") : "Record flow") + "</button>" +
      '<button data-p="reload" class="pb-icon" title="Start the screen again">↻</button>' +
      '<button data-p="stop" title="Stop playing (Esc)">Done</button>';
  }
  const playDoc = (f) => { try { return f.contentDocument; } catch { return null; } };
  const playHere = (f) => { try { const l = f.contentWindow.location; return l.pathname + l.search + l.hash; } catch { return null; } };
  function playWatch(card, f) {
    const d = playDoc(f);
    if (!d) return;
    // A tap that changes the screen: record it once things settle.
    d.addEventListener("click", () => { if (cv.rec && cv.play === card.id) { clearTimeout(cv.rec.t); cv.rec.t = setTimeout(() => playStep(card), 900); } }, true);
    clearInterval(card.playUrl);
    let last = playHere(f);
    card.playUrl = setInterval(() => {
      if (cv.play !== card.id || !f.isConnected) return clearInterval(card.playUrl);
      const now = playHere(f);
      if (now !== last) { last = now; if (cv.rec) { clearTimeout(cv.rec.t); cv.rec.t = setTimeout(() => playStep(card), 700); } }
    }, 250);
  }
  // Extracted states and recorded flows get a clear row of their own, below everything on the canvas.
  function boardRects() {
    return [...canvas.artboards.filter(onBoard), ...cvVariants(), ...cv.copies].map(itemRect).concat(cvNotes().filter((n) => n.kind === "section" || n.kind === "image").map((n) => ({ x: n.x, y: n.y, w: n.w || 0, h: n.h || 0 })));
  }
  const laneBelow = () => snap8(Math.max(0, ...boardRects().map((r) => r.y + r.h)) + 240);
  function spotInRow(x, y, w, h) {
    const rs = boardRects();
    x = snap8(x);
    for (let i = 0; i < 200; i++) {
      const hit = rs.find((q) => q.x < x + w + 40 && x < q.x + q.w + 40 && q.y < y + h && y < q.y + q.h);
      if (!hit) break;
      x = snap8(hit.x + hit.w + 80);
    }
    return { x, y };
  }
  async function playCapture(card) {
    const it = itemById(card.id);
    const f = card.body.querySelector("iframe");
    const w = f && f.contentWindow;
    if (!it || !w || !w.__uitSnapshot) throw new Error("the screen hasn't loaded yet");
    const html = w.__uitSnapshot();
    const res = await fetch("/__ui-tweaks/snapshots", { method: "POST", headers: { "Content-Type": "text/html" }, body: html });
    const out = await res.json();
    if (!res.ok || !out.url) throw new Error(out.error || "no picture");
    const url = playHere(f) || it.url;
    return { url, snap: out.url };
  }
  // A new frame for what the played screen shows: in the given row, right of x.
  function addStateFrame(src, shot, name, x, y) {
    const [w, h] = size(src);
    const a = { id: newId(), name, device: src.device, url: shot.url, snap: shot.snap, snapAt: Date.now(), ...spotInRow(x, y, w, h) };
    canvas.artboards.push(a);
    return a;
  }
  async function playExtract(b) {
    const card = cv.cards.get(cv.play);
    if (!card) return;
    if (b) b.disabled = true;
    try {
      const it = itemById(card.id);
      const shot = await playCapture(card);
      // One row per played screen: further extracts line up beside the first.
      let a;
      if (cv.addState && cv.addState.src === it.id) {
        // Added from a page's states strip: named and placed with its other states.
        const list = statesOf(it), last = list.reduce((m, x) => (x.x > m.x ? x : m), it), [w, h] = size(it);
        const spot = freeSpot(last.x + w + 80, last.y, w, h);
        a = addStateFrame(it, shot, stateBase(it) + " · " + cv.addState.name, spot.x, spot.y);
        Object.assign(a, { x: spot.x, y: spot.y, stateOff: true });
        if (it.group) a.group = it.group;
        cv.addState = null;
        cvPlay(null);
        showState(a);
        cvSelect(a.id);
      } else {
        if (!cv.lane || cv.lane.src !== it.id) cv.lane = { src: it.id, x: it.x, y: laneBelow() };
        a = addStateFrame(it, shot, (it.name || "Screen") + " · state", cv.lane.x, cv.lane.y);
      }
      save();
      drawCanvas();
      note("Extracted as a new frame: “" + a.name + "”.", { label: "Show", run: () => { cvPlay(null); cvSelect(a.id); cvFlyTo(a); } });
    } catch (err) {
      note("Couldn't extract the state: " + err.message);
    } finally { if (b) b.disabled = false; }
  }
  function playRecord(on) {
    if (on) {
      if (!cv.play) return;
      const card = cv.cards.get(cv.play);
      const src = itemById(cv.play);
      // The flow's own row, starting with the screen as it is now.
      cv.rec = { from: cv.play, last: null, steps: 0, sig: null, busy: false, ids: [], x: src.x, y: laneBelow() };
      note("Recording: use the screen; each tap or page change becomes a frame.");
      if (card) playStep(card);
    } else if (cv.rec) {
      const r = cv.rec;
      clearTimeout(r.t);
      cv.rec = null;
      if (r.ids.length > 1) {
        const src = itemById(r.from);
        const sec = { id: noteId(), kind: "section", name: "Flow: " + ((src && src.name) || "screen"), ...flowBox(r.ids.map(itemById).filter(Boolean)) };
        cvNotes().push(sec);
        save();
        drawNotes();
        note("Recorded a flow of " + r.ids.length + " screens, in a section.", { label: "Show", run: () => { cvPlay(null); const last = itemById(r.ids[r.ids.length - 1]); if (last) { cvSelect(last.id); cvFlyTo(last); } } });
      } else {
        // Only the starting state: nothing happened, so leave nothing behind.
        const ids = new Set(r.ids);
        canvas.artboards = canvas.artboards.filter((a) => !ids.has(a.id));
        save();
        drawCanvas();
        note("Stopped recording: nothing changed on the screen.");
      }
    }
    const card = cv.cards.get(cv.play);
    if (card) drawPlayBar(card, itemById(card.id));
  }
  // The box a section needs around some frames (their names sit above them).
  function flowBox(items) {
    const rs = items.map(itemRect);
    const x = Math.min(...rs.map((r) => r.x)) - 80, y = Math.min(...rs.map((r) => r.y)) - 120;
    return { x: snap8(x), y: snap8(y), w: snap8(Math.max(...rs.map((r) => r.x + r.w)) + 80 - x), h: snap8(Math.max(...rs.map((r) => r.y + r.h)) + 80 - y) };
  }
  // What the screen shows: its address and its text.
  function playSig(card) {
    const f = card.body.querySelector("iframe");
    const d = f && playDoc(f);
    return (playHere(f) || "") + "|" + (d && d.body ? d.body.innerText.slice(0, 6000) : "");
  }
  async function playStep(card) {
    const r = cv.rec;
    if (!r || r.busy || cv.play !== card.id) return;
    r.busy = true;
    try {
      const shot = await playCapture(card);
      // The same screen as the last step (a tap that changed nothing): skip it.
      const sig = playSig(card);
      if (r.sig === sig) return;
      r.sig = sig;
      if (cv.rec !== r) return;
      const src = itemById(card.id);
      const prev = itemById(r.last);
      r.steps++;
      // The starting state is the screen itself (apps often rewrite their address as they load).
      if (!prev) shot.url = src.url;
      const a = addStateFrame(src, shot, (src.name || "Screen") + " · " + r.steps, prev ? prev.x : r.x, r.y);
      if (prev) cvArrows().push({ id: noteId(), from: prev.id, to: a.id });
      r.last = a.id;
      r.ids.push(a.id);
      save();
      drawCanvas();
      drawLinks();
    } catch {} finally { r.busy = false; }
  }
  viewport.addEventListener("pointerdown", (e) => { if (cv.play && !e.target.closest(".cv-screen.playing")) cvPlay(null); }, true);

  // Leave a live copy by clicking anywhere else, or Esc.
  viewport.addEventListener("pointerdown", (e) => { if (cv.live && !e.target.closest(".cv-copy.live")) cpLive(null); }, true);
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (cv.live) cpLive(null);
    if (cv.play) cvPlay(null);
    if (cv.compare) { cv.compare = null; drawCanvas(); }
  });
  addEventListener("pointerdown", (e) => { const pop = $(".cp-pop"); if (!pop.hidden && !e.target.closest(".cp-pop, .cv-actions")) pop.hidden = true; });
  if (!COPY) cpLoad();

  // ---------- acting on a variation ----------
  function cvUse(it) {
    const a = rootArtboard(it);
    if (!a || !it) return;
    it.sentAt = Date.now();
    save();
    select(a.id);
    setMode("focus", a.id);
    note(it.html ? "Opening " + (a.name || a.url) + ": Claude builds “" + it.name + "” in the component." : "Opening " + (a.name || a.url) + " with “" + it.name + "” on it as tweaks.");
    // Once its panel is up and the app has settled; the element must be on a fresh load of the screen.
    const go = (n = 0) => {
      const f = frames.get(a.id);
      let t = null;
      try { t = f && f.iframe.contentWindow.__uiTweaks; } catch {}
      if (t && t.useVariant) return setTimeout(() => t.useVariant(it.req.selector, it.changes, it.name, it.html, it.why, { state: it.state, when: it.when }), 1200);
      if (n < 60) setTimeout(() => go(n + 1), 250);
    };
    go();
  }
  // A concept: a new screen for a feature, designed in the look of a reference screen (its picture).
  async function askConcept({ description, reference, from, anchor, parent, instruction }) {
    const fromItem = itemById(from);
    const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "concept", instruction: (instruction || description).slice(0, 20000), reference, from: from || undefined, fromName: fromItem ? fromItem.name || fromItem.url : undefined, page: { url: (fromItem && fromItem.url) || reference.url } }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || res.statusText);
    cvPending().push({ id: out.ask.id, parent: parent || null, at: Date.now(), concept: true, from: from || null, anchor: anchor || from, description, req: { snapshot: reference.snapshot, size: reference.size, url: reference.url, reference, replaceBody: true } });
    save();
    drawCanvas();
    pollCanvas();
  }
  async function cvBuildConcept(it) {
    if (!it) return;
    const from = itemById(it.from);
    const ref = (it.req && it.req.reference) || {};
    const instruction = "Build this new screen in the app, as designed in a concept: “" + it.name + "”" + (it.why ? " (" + it.why + ")" : "") + ". The feature: " + (it.description || it.name) + ". Target markup from a live preview, built from the app's own classes and tokens:\\n" + it.html + "\\n\\nBuild it the way the project is structured: a route, or a screen in the app's screen state with the same kind of dev ?screen= / ?fixture= hook the other screens have; a component in the project's style; real data, handlers and existing components where they exist (mock data in the style of the dev fixtures where they don't)." + (from ? " It's reached from the screen “" + (from.name || from.url) + "” (" + from.url + "): add the way in there (a button, row or tab, whatever fits)." : "") + " Then add it to .ui-tweaks/canvas.json as a new artboard named “" + it.name + "” with the URL that opens it and the device “" + ((from || {}).device || "i16") + "”, keeping everything else in the file.";
    const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "edit", instruction: instruction.slice(0, 24000), element: null, page: { url: (from && from.url) || ref.url || "/" } }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || res.statusText);
    it.sentAt = Date.now();
    save();
    drawCanvas();
    note("Claude is building “" + it.name + "” in your app; it appears on the canvas as a screen when it's done (Undo apply reverts it).");
  }
  function openConceptForm(button) {
    const pop = $(".cv-new");
    if (!pop.hidden) { pop.hidden = true; return; }
    const pictured = canvas.artboards.filter((a) => a.snap);
    if (!pictured.length) return note("The screens' pictures are still being taken; try again in a moment.");
    const opt = (a, sel) => '<option value="' + esc(a.id) + '"' + (sel ? " selected" : "") + ">" + esc(a.name || a.url) + "</option>";
    const sel = cv.sel && pictured.find((a) => a.id === cv.sel) ? cv.sel : (current() && current().snap ? current().id : pictured[0].id);
    pop.innerHTML = '<h4>New concept</h4><p>A screen for a feature your app doesn\u2019t have yet. Claude designs two directions in your app\u2019s look.</p><textarea rows="4" placeholder="e.g. An event leaderboard: top athletes by points, my rank pinned at the bottom, filter by sport"></textarea><label>Looks like<select class="cn-ref">' + pictured.map((a) => opt(a, a.id === sel)).join("") + '</select></label><label>Reached from<select class="cn-from"><option value="">Nowhere yet</option>' + canvas.artboards.map((a) => opt(a, a.id === sel)).join("") + '</select></label><div class="cn-actions"><button class="cn-cancel">Cancel</button><button class="cn-go primary">Design it</button></div>';
    anchorPop(pop, button, 320);
    pop.hidden = false;
    const ta = pop.querySelector("textarea");
    ta.focus();
    ta.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) pop.querySelector(".cn-go").click(); if (e.key === "Escape") pop.hidden = true; });
    pop.querySelector(".cn-cancel").addEventListener("click", () => { pop.hidden = true; });
    pop.querySelector(".cn-go").addEventListener("click", async () => {
      const description = ta.value.trim();
      if (!description) return ta.focus();
      const refA = canvas.artboards.find((a) => a.id === pop.querySelector(".cn-ref").value);
      const from = pop.querySelector(".cn-from").value || null;
      const reference = { snapshot: refA.snap, url: refA.url, name: refA.name || refA.url, size: size(refA) };
      try {
        await askConcept({ description, reference, from, anchor: from || refA.id });
        pop.hidden = true;
        note("Claude is designing “" + description.slice(0, 50) + (description.length > 50 ? "…" : "") + "”; two directions appear on the canvas.");
      } catch (e) { note("Couldn't ask Claude: " + e.message); }
    });
  }
  async function cvMore(it) {
    if (!it || !it.req) return;
    if (it.concept) {
      return askConcept({ description: it.description || it.name, reference: it.req.reference, from: it.from, anchor: it.id, parent: it.id, instruction: (it.description ? it.description + "\\n\\n" : "") + "Variations on the concept “" + it.name + "” (" + (it.why || "") + "): push that idea further in different ways. Start from its markup and return full screens: " + JSON.stringify({ html: it.html }) });
    }
    const r = it.req;
    const instruction = ("Variations on “" + it.name + "” (" + (it.why || "") + "). Push that idea further in different ways" + (it.html ? ". Start from its layout and return full variations (html and changes): " + JSON.stringify({ html: it.html, changes: it.changes }) : ". Start from its changes and return full change sets: " + JSON.stringify(it.changes))).slice(0, 20000);
    const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "variations", instruction, mode: r.mode === "states" ? undefined : r.mode, scope: r.scope, skills: r.skills, element: r.element, page: r.page, context: r.context, count: 2 }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || res.statusText);
    cvPending().push({ id: out.ask.id, parent: it.id, at: Date.now() });
    save();
    drawCanvas();
    pollCanvas();
  }
  async function pollCanvas() {
    clearTimeout(cv.timer);
    if (!cvPending().length) return;
    try {
      const { asks = [] } = await fetch("/__ui-tweaks/status", { cache: "no-store" }).then((r) => r.json());
      let changed = false;
      for (const p of [...cvPending()]) {
        const s = asks.find((x) => x.id === p.id);
        const drop = () => { canvas.pending = cvPending().filter((x) => x !== p); changed = true; };
        if (s && s.status === "done") {
          drop();
          const parent = itemById(p.parent);
          const req = p.concept ? (parent ? parent.req : p.req) : parent && parent.req;
          for (const v of s.variants || []) if (req) pinVariant(v, req, parent ? parent.id : null, p.concept ? { concept: true, from: p.from, anchor: p.anchor, description: p.description } : {});
        } else if ((s && s.status === "failed") || (!s && Date.now() - p.at > 120000)) {
          drop();
          note("No new variations: " + ((s && s.error) || "the request isn't in the queue any more."));
        }
      }
      if (changed) { save(); drawCanvas(); }
    } catch {}
    cv.timer = setTimeout(pollCanvas, 1500);
  }
  function cvRemove(id) {
    const gone = new Set([id]);
    for (let grew = true; grew;) { grew = false; for (const v of cvVariants()) if (!gone.has(v.id) && gone.has(v.parent)) { gone.add(v.id); grew = true; } }
    canvas.variants = cvVariants().filter((v) => !gone.has(v.id));
    canvas.pending = cvPending().filter((p) => !gone.has(p.parent));
    if (gone.has(cv.sel)) cv.sel = null;
    save();
    drawCanvas();
  }
  addEventListener("keydown", (e) => {
    if (!isCanvas() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if ((e.key === "Backspace" || e.key === "Delete") && cv.sel && cvVariants().some((v) => v.id === cv.sel)) { e.preventDefault(); cvRemove(cv.sel); }
    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && cv.sel) { const it = itemById(cv.sel); if (it && cv.copies.includes(it)) cv.live === it.id ? cpLive(null) : cpOpen(it); else if (it && canvas.artboards.includes(it)) cvPlay(cv.play === it.id ? null : it.id); else if (it) cvOpen(it); }
  });
  function toCanvas() {
    if (COPY) { location.href = COPY.back; return; }
    const first = !view.canvasSeen;
    view.canvasSeen = true;
    setMode("canvas");
    if (first) setTimeout(fitCanvas, 0);
  }
  $(".canvas-toggle").addEventListener("click", toCanvas);
  if (!$(".canvas-toggle kbd")) $(".canvas-toggle").insertAdjacentHTML("beforeend", "<kbd>Esc</kbd>");
  // The screen the Screen and Versions switches open: the one selected (or what a selected copy or
  // variation came from), else the last one open, else the first.
  function viewTarget() {
    const it = itemById(cv.sel);
    return (it && cv.copies.includes(it) ? rootArtboard(itemById(it.from)) : rootArtboard(it)) || canvas.artboards.find((a) => a.id === view.focus) || canvas.artboards[0] || null;
  }
  $(".cv-views").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const a = viewTarget();
    if (b.dataset.v === "canvas") return;
    if (!a) return note("Add a frame first (A).");
    if (b.dataset.v === "screen") cvOpen(a);
    else compareVersions(a);
  });
  $(".dup").addEventListener("click", () => cpDuplicate(canvas.artboards.find((a) => a.id === focusedId())));
  // Esc from a screen goes back to the canvas (when nothing else is open to close first).
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isFocus() || COPY || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (document.querySelector(".guides-pop:not([hidden]), .vs-pop:not([hidden]), .overview-pop:not([hidden]), .rv-pop:not([hidden]), .explore:not([hidden]), .ck-all:not([hidden]), .gallery:not([hidden])")) return;
    toCanvas();
  }, true);
  $(".cv-bar .cv-concept").addEventListener("click", (e) => openConceptForm(e.currentTarget));
  addEventListener("pointerdown", (e) => { const pop = $(".cv-new"); if (!pop.hidden && !e.target.closest(".cv-new, .cv-concept")) pop.hidden = true; });
  $(".cv-bar .cv-refresh").addEventListener("click", () => { queuePictures(true); note("Taking a fresh picture of every screen, one at a time…"); });

  // ---------- review pages ----------
  // Every screen (or this one) captured in one pass, side by side with the other version when comparing,
  // with the screens that changed flagged; the server writes one shareable page from it.
  const rv = { all: true, cancel: false, last: null };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function rvDefaultTitle() {
    return versusOn() ? labelParts("here")[0] + " vs " + labelParts("there")[0] : "Screens · " + new Date().toLocaleDateString("en", { month: "short", day: "numeric" });
  }
  async function drawReview() {
    const pop = $(".rv-pop");
    let recent = [];
    try { recent = (await fetch("/__ui-tweaks/reviews", { cache: "no-store" }).then((r) => r.json())).reviews || []; } catch {}
    const n = canvas.artboards.length;
    pop.innerHTML =
      "<h4>Review page</h4><p>Captures " + (versusOn() ? "each screen in both versions, side by side, and flags the ones that changed" : "each screen") + ". Chrome asks once which tab to capture: pick this one.</p>" +
      '<input class="rv-title" placeholder="Title" value="' + esc(rvDefaultTitle()) + '" />' +
      '<textarea class="rv-note" rows="2" placeholder="Note for whoever reads it (optional)"></textarea>' +
      '<div class="rv-seg"><button data-all="1" class="' + (rv.all ? "on" : "") + '">All ' + n + ' screens</button><button data-all="0" class="' + (rv.all ? "" : "on") + '">This screen</button></div>' +
      '<button class="rv-go">Capture and make the page</button>' +
      (rv.last ? '<div class="rv-done"><b>Ready: ' + esc(rv.last.title) + '</b><div class="rv-row"><a href="/__ui-tweaks/reviews/' + esc(rv.last.slug) + '" target="_blank" rel="noopener">Open</a><button class="rv-publish" title="Your Claude Code session publishes it as a private claude.ai page you can share">Publish with Claude</button></div></div>' : "") +
      (recent.length ? '<h4>Earlier</h4><div class="rv-recent">' + recent.slice(0, 8).map((r) => '<a href="/__ui-tweaks/reviews/' + esc(r.slug) + '" target="_blank" rel="noopener">' + esc(r.slug) + "</a>").join("") + "</div>" : "");
    for (const b of pop.querySelectorAll(".rv-seg button")) b.addEventListener("click", () => { rv.all = b.dataset.all === "1"; for (const x of pop.querySelectorAll(".rv-seg button")) x.classList.toggle("on", x === b); });
    pop.querySelector(".rv-go").addEventListener("click", () => makeReview(pop.querySelector(".rv-title").value.trim() || rvDefaultTitle(), pop.querySelector(".rv-note").value.trim()));
    const pub = pop.querySelector(".rv-publish");
    if (pub) pub.addEventListener("click", async () => {
      try {
        const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "publish", file: rv.last.file, title: rv.last.title, instruction: "Publish the review “" + rv.last.title + "”" }) });
        if (!res.ok) throw new Error((await res.json()).error);
        note("Sent to Claude Code: it publishes the page and posts the link there (keep a session with the ui-tweaks mod open).");
        pop.hidden = true;
      } catch (e) { note("Couldn't ask Claude: " + e.message); }
    });
  }
  $(".review-toggle").addEventListener("click", (e) => {
    const pop = $(".rv-pop");
    pop.hidden = !pop.hidden;
    if (!pop.hidden) {
      const r = e.currentTarget.getBoundingClientRect();
      anchorPop(pop, { getBoundingClientRect: () => r }, 320);
      drawReview();
    }
  });
  addEventListener("pointerdown", (e) => { const pop = $(".rv-pop"); if (!pop.hidden && !e.target.closest(".rv-pop, .review-toggle")) pop.hidden = true; });

  // A frame's pixels from the tab capture, as a compressed image, plus a small copy for comparing.
  function grab(video, el) {
    const sx = video.videoWidth / innerWidth, sy = video.videoHeight / innerHeight;
    const box = el.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width * sx)), h = Math.max(1, Math.round(box.height * sy));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    c.getContext("2d").drawImage(video, box.left * sx, box.top * sy, w, h, 0, 0, w, h);
    const t = document.createElement("canvas");
    t.width = 64; t.height = Math.max(1, Math.round((64 * h) / w));
    t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
    return { url: c.toDataURL("image/webp", 0.82), thumb: t.getContext("2d").getImageData(0, 0, t.width, t.height).data };
  }
  // Changed when more than half a percent of the small copies' pixels differ clearly.
  function differs(a, b) {
    if (!a || !b || a.length !== b.length) return true;
    let n = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 60) n++;
    return n / (a.length / 4) > 0.005;
  }
  // Waits for the screen (and the other version) to finish loading, then a moment for fonts and animations.
  async function settle(a, since) {
    const f = frames.get(a.id);
    for (let i = 0; i < 60; i++) {
      try { if (f && f.iframe.contentDocument && f.iframe.contentDocument.readyState === "complete" && f.iframe.contentWindow.location.href !== "about:blank") break; } catch { break; }
      await sleep(150);
    }
    if (versusOn() && versus.status === "ready") {
      for (let i = 0; i < 40 && (vs.readyAt || 0) < since && vs.src && vs.src !== vs.lastSrc; i++) await sleep(150);
      vs.lastSrc = vs.src;
    }
    await sleep(900);
  }
  async function makeReview(title, noteText) {
    $(".rv-pop").hidden = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return note("This browser can't capture the page; use Chrome.");
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "browser" }, audio: false, preferCurrentTab: true, selfBrowserSurface: "include" });
    } catch { return note("Review cancelled."); }
    if (versusOn() && !refsInfo) await loadRefs();
    const list = rv.all ? canvas.artboards.slice() : [current()].filter(Boolean);
    const startId = focusedId();
    const bar = $(".rv-progress");
    rv.cancel = false;
    bar.innerHTML = '<span class="rv-step"></span><button>Stop</button>';
    bar.querySelector("button").addEventListener("click", () => { rv.cancel = true; });
    bar.hidden = false;
    const hide = (on) => frames.forEach((x) => { try { x.iframe.contentWindow.__uiTweaks.hideOverlay(on); } catch {} });
    const screens = [];
    try {
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();
      for (const [i, a] of list.entries()) {
        if (rv.cancel) break;
        bar.querySelector(".rv-step").textContent = "Capturing " + (i + 1) + " of " + list.length + ": " + (a.name || a.url);
        const since = Date.now();
        view.focus = a.id;
        select(a.id);
        render();
        fitFocus();
        await settle(a, since);
        // Keep the capture clean: the progress bar, outlines and the panel's markings out of the picture.
        bar.style.visibility = "hidden";
        hide(true);
        await sleep(250);
        const f = frames.get(a.id);
        const here = f && grab(video, f.frame);
        const there = versusOn() && versus.status === "ready" ? grab(video, vs.frame) : null;
        hide(false);
        bar.style.visibility = "";
        if (!here) continue;
        const [w, h] = size(a);
        screens.push({ name: a.name || a.url, url: a.url, size: w + "×" + h, here: here.url, there: there && there.url, changed: there ? differs(here.thumb, there.thumb) : undefined });
      }
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      hide(false);
      bar.hidden = true;
      bar.style.visibility = "";
      view.focus = startId;
      select(startId);
      render();
      applyCam();
      dockShown();
    }
    if (!screens.length) return note("Nothing was captured.");
    note("Making the page…");
    const here = labelParts("here"), there = versusOn() ? labelParts("there") : null;
    try {
      const res = await fetch("/__ui-tweaks/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, note: noteText, at: Date.now(), versions: { here: { name: versusOn() ? here[0] : "", detail: versusOn() ? here[1] : "" }, ...(there ? { there: { name: there[0], detail: there[1] } } : {}) }, screens }),
      });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error);
      rv.last = { ...out, title };
      const changed = screens.filter((s) => s.changed).length;
      note("Review ready: " + screens.length + " screens" + (there ? ", " + changed + " changed" : "") + ". Open it from Review.");
      const pop = $(".rv-pop");
      const r = $(".review-toggle").getBoundingClientRect();
      anchorPop(pop, { getBoundingClientRect: () => r }, 320);
      pop.hidden = false;
      drawReview();
    } catch (e) { note("Couldn't make the review: " + e.message); }
  }

  // ---------- every width at once ----------
  // The screen you're editing, then the same screen at phone, tablet and laptop widths beside it. They load
  // the same URL and follow it as you navigate; your previews show on them too (every frame in the studio
  // mirrors the edits of the one that holds the panel), so you see at once if a change breaks a breakpoint.
  const WIDTHS = [["Phone", 390, 844], ["Tablet", 768, 1024], ["Laptop", 1280, 800]];
  // Widths and a version comparison take turns: Widths hides the comparison (its server keeps running).
  const widthsOn = () => !!view.widths && isFocus();
  const otherWidths = (w) => WIDTHS.filter(([, x]) => Math.abs(x - w) > 60).map(([name, x, h]) => ({ name, w: x, h }));
  const wdFrames = [];
  function placeWidths(a) {
    const on = widthsOn();
    viewport.classList.toggle("widths", on);
    $(".wd-toggle").classList.toggle("on", !!view.widths);
    const [w] = size(a);
    const list = on ? otherWidths(w) : [];
    while (wdFrames.length < list.length) {
      const el = document.createElement("div");
      el.className = "ab wd-ab";
      el.innerHTML = '<div class="wd-label"></div><div class="ab-frame"><iframe title="Another width"></iframe><div class="ab-layer"></div></div>';
      world.append(el);
      wdFrames.push({ el, label: el.querySelector(".wd-label"), frame: el.querySelector(".ab-frame"), iframe: el.querySelector("iframe"), layer: el.querySelector(".ab-layer"), src: null });
    }
    const f = frames.get(a.id);
    const want = f ? pathOf(f) : a.url;
    let x = a.x + w + VS_GAP;
    wdFrames.forEach((wf, i) => {
      const it = list[i];
      wf.el.classList.toggle("hidden", !it);
      if (!it) { if (wf.src) { wf.src = null; wf.iframe.src = "about:blank"; } return; }
      Object.assign(wf.el.style, { left: x + "px", top: a.y + "px" });
      Object.assign(wf.frame.style, { width: it.w + "px", height: it.h + "px" });
      const label = "<b>" + it.name + "</b> " + it.w + "×" + it.h;
      if (wf.label.__html !== label) { wf.label.__html = label; wf.label.innerHTML = label; }
      if (wf.src !== want) { wf.src = want; wf.iframe.src = want; }
      x += it.w + VS_GAP;
    });
  }
  // Follow the edited screen as it navigates.
  setInterval(() => { if (widthsOn()) { const a = current(); if (a) placeWidths(a); } }, 700);
  $(".wd-toggle").addEventListener("click", () => {
    const comparing = versusOn();
    view.widths = !view.widths;
    if (comparing) note("Widths on: the version comparison is hidden until you turn Widths off");
    saveView();
    fitFocus();
  });

  // ---------- another version, side by side ----------
  // A branch or commit runs from its own checkout on its own dev server (see versions.mjs); its frame sits
  // to the right of the screen you're editing, the same size, and follows its scrolling and navigation.
  let versus = null; // { ref, status, url, sha, subject, when, error }
  let refsInfo = null;
  const versusOn = () => !!(versus && view.versus && !view.widths && view.mode !== "canvas");
  const vs = (() => {
    const el = document.createElement("div");
    el.className = "ab vs-ab hidden";
    el.innerHTML = '<div class="vs-label"></div><div class="ab-frame"><iframe title="Other version"></iframe><div class="ab-layer"></div><div class="vs-wait"></div></div>';
    return { el, label: el.querySelector(".vs-label"), frame: el.querySelector(".ab-frame"), iframe: el.querySelector("iframe"), layer: el.querySelector(".ab-layer"), wait: el.querySelector(".vs-wait"), src: null };
  })();
  world.append(vs.el);
  const STEPS = { preparing: "Getting ready…", "checking out": "Checking out", updating: "Updating the checkout of", installing: "Installing the dependencies of", starting: "Starting the dev server for" };
  function labelParts(side) {
    const cur = (refsInfo && refsInfo.current) || {};
    if (side === "here") return [cur.dirty ? "Local" : cur.name || "This version", [cur.name && cur.sha ? cur.name + " @ " + cur.sha : cur.sha, cur.dirty ? "with your uncommitted changes" : "last commit"].filter(Boolean).join(" · ")];
    return [versus.ref === cur.name ? versus.ref + " (last commit)" : versus.ref, [versus.sha, versus.when, versus.subject].filter(Boolean).join(" · ")];
  }
  // The branch badge, what that side is for, and its commit.
  function labelHtml(side) {
    const cur = (refsInfo && refsInfo.current) || {};
    // The branch you're on, opened again, is its last commit: say so, or the two look like the same thing.
    const sameBranch = versus.ref === cur.name;
    // Your checkout with changes that aren't committed is your local version, not the branch.
    const name = side === "here" ? (cur.dirty ? "Local" : cur.name || "This version") : sameBranch ? versus.ref + " · last commit" : versus.ref;
    const role = side === "here" ? (cur.dirty ? "Editing · with your uncommitted changes" : "Editing") : sameBranch ? "Committed · without your changes" : "Comparing · view only";
    const meta = side === "here" ? [cur.name && cur.sha ? cur.name + " @ " + cur.sha : cur.sha, cur.dirty ? "uncommitted changes" : "last commit"].filter(Boolean).join(" · ") : [versus.sha, versus.when, versus.subject].filter(Boolean).join(" · ");
    return '<span class="vs-branch" title="' + esc(name) + '"><span>' + esc(name) + '</span></span><span class="vs-role">' + esc(role) + '</span><span class="vs-meta" title="' + esc(meta) + '">' + esc(meta) + "</span>";
  }
  function placeVersus(a) {
    const on = versusOn();
    viewport.classList.toggle("versus", on);
    vs.el.classList.toggle("hidden", !on);
    $(".vs-toggle").classList.toggle("on", on);
    setLabel($(".vs-toggle"), on ? versus.ref : "Versions");
    if (drawModes.on !== on) {
      drawModes.on = on;
      drawModes();
      const ff = frames.get(a.id);
      if (ff) applyMode(ff);
    }
    const f = frames.get(a.id);
    if (!on) return;
    const [w, h] = size(a);
    Object.assign(vs.el.style, { left: a.x + w + VS_GAP + "px", top: a.y + "px" });
    Object.assign(vs.frame.style, { width: w + "px", height: h + "px" });
    // Runs a few times a second while comparing: only touch the DOM when something changed.
    const put = (el, html) => { if (el && el.__html !== html) { el.__html = html; el.innerHTML = html; } };
    put(vs.layer, overlays(w));
    if (f) put(f.el.querySelector(".vs-label"), labelHtml("here"));
    put(vs.label, labelHtml("there"));
    const ready = versus.status === "ready" && versus.url;
    vs.wait.hidden = !!ready;
    if (!ready) vs.wait.textContent = versus.status === "failed" ? "Couldn't open " + versus.ref + ":\\n" + (versus.error || "") : (STEPS[versus.status] || "Opening") + " " + versus.ref + "…";
    let want = ready ? versus.url + pathOf(f) : null;
    // The same screen under another address there (matched by name): show that one.
    if (want && !vs.pin) { const t = twinThere(a, pathOf(f)); if (t) want = versus.url + t.url; }
    // A screen picked from the other version's list stays on the right until this side moves.
    if (want && vs.pin) { if (pathOf(f) === vs.pin.left) want = versus.url + vs.pin.url; else vs.pin = null; }
    if (want && vs.src !== want) {
      // A new version or screen loads; after that the frame follows by message instead of reloading.
      if (!vs.src || !vs.src.startsWith(versus.url)) { vs.src = want; vs.iframe.src = want; }
      else { vs.src = want; mirror({ nav: want.slice(versus.url.length) }); }
    }
  }
  // Where the screen you're editing is now (it may have moved in-app since it loaded).
  function pathOf(f) {
    try { const l = f.iframe.contentWindow.location; if (l.origin === location.origin) return l.pathname + l.search + l.hash; } catch {}
    const a = current();
    return a ? a.url : "/";
  }
  function mirror(msg) {
    if (!versusOn() || versus.status !== "ready" || !vs.iframe.contentWindow) return;
    try { vs.iframe.contentWindow.postMessage({ uit: "mirror", ...msg }, versus.url); } catch {}
  }
  // Scrolling in the screen you're editing: the page, or the element that scrolled (by position from <body>).
  function scrollMsg(doc, target) {
    if (!target || target === doc || target === doc.documentElement || target === doc.scrollingElement) {
      const se = doc.scrollingElement || doc.documentElement;
      return { path: null, top: se.scrollTop, left: se.scrollLeft };
    }
    const path = [];
    for (let el = target; el && el !== doc.body; el = el.parentElement) {
      if (!el.parentElement) return null;
      path.unshift(Array.prototype.indexOf.call(el.parentElement.children, el));
    }
    return { path, top: target.scrollTop, left: target.scrollLeft };
  }
  const followed = new WeakSet();
  function follow(f) {
    let win;
    try { win = f.iframe.contentWindow; if (!win || followed.has(win.document)) return; followed.add(win.document); } catch { return; }
    let queued = null;
    win.addEventListener("scroll", (e) => {
      if (!versusOn() || frames.get(focusedId()) !== f) return;
      queued = e.target;
      requestAnimationFrame(() => { if (queued) { const m = scrollMsg(win.document, queued); queued = null; if (m) mirror({ scroll: m }); } });
    }, { capture: true, passive: true });
    // Interact mode: clicks and entries in your screen are repeated on the other version.
    const mirroring = () => versusOn() && view.vsMode === "interact" && view.vsMirror !== false && frames.get(focusedId()) === f;
    const describe = (el) => {
      const m = scrollMsg(win.document, el);
      const text = (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().replace(/\\s+/g, " ").slice(0, 80);
      return m && m.path ? { path: m.path, tag: el.tagName, text } : null;
    };
    win.addEventListener("click", (e) => {
      // ⌘-click picks an element in Interact: not a click to repeat on the other side.
      if (!mirroring() || !e.isTrusted || e.metaKey || e.ctrlKey || !(e.target instanceof win.Element)) return;
      const el = e.target.closest("button, a, [role=button], [role=tab], [role=link], label, summary, input, select, textarea, [onclick], [tabindex]") || e.target;
      const d = describe(el);
      if (d) mirror({ click: d });
    }, true);
    win.addEventListener("input", (e) => {
      const el = e.target;
      if (!mirroring() || !e.isTrusted || !el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.type === "checkbox" || el.type === "radio" || el.type === "file") return;
      const d = describe(el);
      if (d) mirror({ input: { ...d, text: "", value: el.value } });
    }, true);
    applyMode(f);
  }
  // Inspect: clicking picks elements to tweak. Interact: picking is off, so you can use the app.
  function applyMode(f) {
    try { f.iframe.contentWindow.__uiTweaks.setPicking(view.vsMode !== "interact"); } catch {}
  }
  function setVsMode(mode) {
    const changed = (view.vsMode || "interact") !== mode;
    view.vsMode = mode;
    saveView();
    const f = frames.get(focusedId());
    if (f) applyMode(f);
    drawModes();
    if (changed) note(mode === "interact" ? "Interact: use the app (V to inspect)" : "Inspect: click to select (C to interact)");
  }
  function drawModes() {
    const on = versusOn();
    $(".vs-mirror").hidden = !on || view.vsMode !== "interact";
    $(".vs-match").hidden = !on;
    for (const b of document.querySelectorAll(".vs-modes button")) b.classList.toggle("on", b.dataset.mode === (view.vsMode || "interact"));
    $(".vs-mirror").classList.toggle("on", view.vsMirror !== false);
  }
  for (const b of document.querySelectorAll(".vs-modes button")) b.addEventListener("click", () => setVsMode(b.dataset.mode));
  // Apps that switch screens without the URL drift apart; this puts both back at the screen's own start.
  $(".vs-match").addEventListener("click", () => {
    const a = current();
    const f = a && frames.get(a.id);
    if (!a || !f || !versusOn() || versus.status !== "ready") return;
    try {
      const w = f.iframe.contentWindow;
      if (w.location.href === new URL(a.url, location.href).href) w.location.reload();
      else w.location.replace(a.url);
    } catch { f.iframe.src = a.url; }
    vs.src = versus.url + a.url;
    vs.iframe.src = "about:blank";
    setTimeout(() => { vs.iframe.src = vs.src; }, 30);
    note("Both sides reloaded at “" + (a.name || a.url) + "”");
  });
  $(".vs-mirror").addEventListener("click", () => { view.vsMirror = view.vsMirror === false; saveView(); drawModes(); note(view.vsMirror ? "Clicks and typing repeat on the other version" : "Each side on its own: click through them separately"); });
  addEventListener("message", (e) => {
    if (versus && e.origin === versus.url && e.data && e.data.uit === "mirror-miss") note("Not on " + versus.ref + ": “" + e.data.what + "”. Click it there yourself.");
    if (!versus || !versus.url || e.origin !== versus.url || !e.data || e.data.uit !== "mirror-ready") return;
    vs.readyAt = Date.now();
    const f = frames.get(focusedId());
    try { const se = f.iframe.contentWindow.document.scrollingElement; mirror({ scroll: { path: null, top: se.scrollTop, left: se.scrollLeft } }); } catch {}
  });
  // While comparing: catch in-app navigation and newly loaded pages in the screen you're editing.
  setInterval(() => {
    if (!versusOn()) return;
    const f = frames.get(focusedId());
    if (!f) return;
    follow(f);
    if (versus.status === "ready") { const a = current(); if (a) placeVersus(a); }
    if (view.pages && vs.src !== drawVsPages.src) drawVsPages();
  }, 400);

  // ---------- the other version's screens ----------
  // Its own saved screens (canvas.json in its checkout), the ones Claude found in it, and its routes. Picking one
  // shows the same screen on both sides when this version has it, else that screen on the right only.
  let vsScreens = null;
  // This version's screen in the other version: the same address, else the same name.
  function twinThere(a, at) {
    if (!vsScreens || !versusOn() || vsScreens.ref !== versus.ref || !a) return null;
    // Still on the screen as it opened (apps often rewrite their address as they load): not somewhere you went.
    if (!twinThere.on || twinThere.on.id !== a.id) twinThere.on = { id: a.id, at: Date.now(), paths: new Set([a.url]) };
    if (at && Date.now() - twinThere.on.at < 3000) twinThere.on.paths.add(at);
    if (at && !twinThere.on.paths.has(at)) return null;
    if (vsScreens.screens.some((x) => x.url === a.url)) return null;
    return vsScreens.screens.find((x) => x.name === a.name) || null;
  }
  // Whether the other version has this screen (null: can't tell yet, it has no screen list).
  function hasThere(a) {
    try { vsScreens; } catch { return null; } // asked before the comparison code is set up
    if (!vsScreens || !versusOn() || vsScreens.ref !== versus.ref || !vsScreens.screens.length) return null;
    return vsScreens.screens.some((x) => x.url === a.url || x.name === a.name);
  }
  const VS_FIND = "Find the screens of another version of this app, for the UI tweak kit's side-by-side comparison. ";
  async function loadVsPages(force) {
    const box = $(".vs-pages");
    if (!view.pages || !versusOn()) { box.hidden = true; return; }
    box.hidden = false;
    const ref = versus.ref;
    if (force || !vsScreens || vsScreens.ref !== ref) {
      if (!vsScreens || vsScreens.ref !== ref) { vsScreens = { ref, screens: [], routes: [], loading: true }; drawVsPages(); }
      let asks = [];
      try {
        const [d, st] = await Promise.all([fetch("/__ui-tweaks/versions/screens?ref=" + encodeURIComponent(ref), { cache: "no-store" }).then((r) => r.json()), fetch("/__ui-tweaks/status", { cache: "no-store" }).then((r) => r.json())]);
        asks = st.asks || [];
        if (versusOn() && versus.ref === ref) vsScreens = { ...d, ref };
      } catch { vsScreens = { ref, screens: [], routes: [], error: true }; }
      vsScreens.find = asks.filter((a) => (a.instruction || "").startsWith(VS_FIND) && (a.instruction || "").includes("“" + ref + "”")).sort((x, y) => (y.at || 0) - (x.at || 0))[0];
      clearTimeout(loadVsPages.t);
      if (vsScreens.find && (vsScreens.find.status === "waiting" || vsScreens.find.status === "running")) loadVsPages.t = setTimeout(() => loadVsPages(true), 2500);
      loadPages();
    }
    drawVsPages();
  }
  function drawVsPages() {
    const box = $(".vs-pages");
    drawVsPages.src = vs.src;
    if (box.hidden || !vsScreens || !versusOn()) return;
    const d = vsScreens, find = d.find;
    const finding = find && (find.status === "waiting" || find.status === "running");
    const here = new Set(canvas.artboards.flatMap((a) => [a.url, "name:" + a.name]));
    const list = [...d.screens];
    for (const r of d.routes || []) if (!list.some((x) => x.url === r.path)) list.push({ name: r.path === "/" ? "Home" : r.path, url: r.path });
    const on = vs.src && versus.url ? vs.src.slice(versus.url.length) : "";
    box.innerHTML = '<div class="vs-head"><b></b>The screens in this version, on the right. Picking one shows it on both sides when this version has it too.</div>' +
      '<div class="pages-actions"><button class="pg-find"' + (finding ? " disabled" : "") + ' title="Claude reads that version\u2019s code (without changing it) and lists its screens and states here">' + (finding ? (find.status === "running" ? "Claude is finding screens…" : "Waiting for Claude Code…") : "Find screens with Claude") + "</button>" +
      (find && !finding ? '<div class="pg-last' + (find.status === "failed" ? " err" : "") + '" title="' + esc(find.summary || find.error || "") + '">' + esc("Last run: " + (find.status === "failed" ? find.error || "didn't finish" : find.summary || "done")) + "</div>" : "") + "</div>" +
      "<h4>Screens <span>" + (d.loading ? "…" : list.length) + "</span></h4>" +
      (list.length ? '<div class="pg-list">' + list.map((x) => '<button class="pg-route pg-screen' + (x.url === on ? " on" : "") + '" data-url="' + esc(x.url) + '" title="' + esc(x.url) + (here.has(x.url) || here.has("name:" + x.name) ? "" : " · not a screen in this version") + '"><span class="name">' + esc(x.name) + "</span>" + (here.has(x.url) || here.has("name:" + x.name) ? "" : '<span class="miss">only there</span>') + "</button>").join("") + "</div>"
        : '<div class="pages-empty">' + (d.loading ? "Reading its screens…" : "No saved screens or routes in this version. Find screens asks Claude to list them.") + "</div>");
    box.querySelector(".vs-head b").textContent = versus.ref;
    for (const b of box.querySelectorAll("button[data-url]")) b.addEventListener("click", () => {
      const url = b.dataset.url;
      const name = b.querySelector(".name").textContent;
      const a = canvas.artboards.find((x) => x.url === url) || canvas.artboards.find((x) => x.name === name);
      vs.pin = null;
      if (a) { select(a.id); setMode("focus", a.id); loadPages(); }
      else {
        const f = frames.get(focusedId());
        vs.pin = { left: f ? pathOf(f) : "", url };
        if (versus.status === "ready") { vs.src = versus.url + url; vs.iframe.src = vs.src; }
        note("“" + b.textContent.replace(/only there$/, "") + "” isn\u2019t a screen in this version: showing it on the right only");
      }
      drawVsPages();
    });
    box.querySelector(".pg-find").addEventListener("click", async () => {
      const instruction = VS_FIND + "The version is “" + versus.ref + "”, checked out at " + d.dir + ": read its code there, and don't change any file in that folder or this project's source. " +
        "List every distinct screen it has, and the states worth comparing, that it can open by URL: its routes, and its own ?screen= / ?fixture= values if it has such a development hook. " +
        "Write " + d.foundFile + ' in this project as {"artboards":[{"name":"Wallet · verified","url":"/?screen=wallet"}, …]}. Name each like the same screen in this project\u2019s .ui-tweaks/canvas.json when it is the same screen, so they line up.';
      try {
        const res = await fetch("/__ui-tweaks/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "edit", instruction, page: { url: "/", path: "/" } }) });
        if (!res.ok) throw new Error((await res.json()).error);
        note("Claude is finding the screens in " + versus.ref + " (keep a Claude Code session with the ui-tweaks mod open).");
        loadVsPages(true);
      } catch (e) { note("Couldn't ask Claude: " + e.message); }
    });
  }

  async function pollVersus() {
    clearTimeout(pollVersus.t);
    if (!view.versus) return;
    try {
      const data = await fetch("/__ui-tweaks/versions", { cache: "no-store" }).then((r) => r.json());
      const run = (data.running || []).find((r) => r.ref === view.versus);
      if (!run) {
        // The dev server restarted (the versions stop with it): open it again.
        if (!versus || versus.status !== "failed") return openVersion(view.versus);
      } else versus = run;
    } catch {}
    layoutFocus();
    if (versusOn() && view.pages && $(".vs-pages").hidden) loadVsPages();
    if (versus && versus.status !== "ready" && versus.status !== "failed") pollVersus.t = setTimeout(pollVersus, 700);
    else if (versus && versus.status === "ready") pollVersus.t = setTimeout(pollVersus, 5000);
    if (!$(".vs-pop").hidden) drawVersions();
  }
  async function openVersion(ref) {
    view.widths = false; // the comparison takes the space Widths used
    const was = versusOn();
    view.versus = ref;
    saveView();
    vs.src = null;
    vs.iframe.src = "about:blank";
    try {
      const res = await fetch("/__ui-tweaks/versions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref }) });
      const data = await res.json();
      versus = res.ok ? data : { ref, status: "failed", error: data.error };
    } catch (err) { versus = { ref, status: "failed", error: String(err) }; }
    if (!refsInfo) loadRefs();
    if (!was) { focusPan.id = null; }
    layoutFocus();
    loadVsPages(true);
    pollVersus();
  }
  async function closeVersion() {
    const ref = view.versus;
    view.versus = null;
    versus = null;
    saveView();
    vs.src = null;
    vs.iframe.src = "about:blank";
    focusPan.id = null;
    layoutFocus();
    $(".vs-pop").hidden = true;
    loadVsPages();
    if (ref) fetch("/__ui-tweaks/versions?ref=" + encodeURIComponent(ref), { method: "DELETE" }).catch(() => {});
  }
  async function loadRefs() {
    try { refsInfo = await fetch("/__ui-tweaks/versions?refs", { cache: "no-store" }).then((r) => r.json()); } catch { refsInfo = { error: "Couldn't list the branches." }; }
    if (!$(".vs-pop").hidden) drawVersions();
    if (versusOn()) layoutFocus();
  }
  function drawVersions() {
    const pop = $(".vs-pop");
    const q = (pop.querySelector("input") || {}).value || "";
    let html = '<div class="vs-now">';
    if (versusOn()) {
      html += "Showing <b>" + esc(versus.ref) + "</b> next to " + esc(labelParts("here")[0]) + (versus.status === "ready" ? "" : " · " + esc(versus.status)) + '<button class="vs-close">Close the comparison</button>';
    } else {
      html += "Pick a branch to show it beside this screen. It opens from its own checkout, so yours isn't touched.";
    }
    html += "</div>";
    if (versus && versus.status === "failed") html += '<div class="vs-err">' + esc(versus.error || "") + (versus.log ? "\\n\\n" + esc(versus.log) : "") + "</div>";
    if (!refsInfo) html += '<div class="vs-now">Loading branches…</div>';
    else if (refsInfo.error) html += '<div class="vs-err">' + esc(refsInfo.error) + "</div>";
    else {
      const match = (r) => !q || r.name.toLowerCase().includes(q.toLowerCase());
      const item = (r) => '<button class="vs-ref' + (versus && versus.ref === r.name ? " on" : "") + '" data-ref="' + esc(r.name) + '">' + esc(r.name) + (r.name === refsInfo.current.name ? (refsInfo.current.dirty ? " (last commit, without your changes)" : " (this checkout)") : "") + "<span>" + esc([r.sha, r.when, r.subject].join(" · ")) + "</span></button>";
      const local = refsInfo.refs.filter((r) => !r.remote && match(r)), remote = refsInfo.refs.filter((r) => r.remote && match(r));
      html += '<input placeholder="Find a branch, or type a commit / tag" value="' + esc(q) + '" /><div class="vs-list">';
      if (local.length) html += "<h4>Branches</h4>" + local.map(item).join("");
      if (remote.length) html += "<h4>Remote</h4>" + remote.map(item).join("");
      if (!local.length && !remote.length) html += '<div class="vs-now">No branch matches; press Enter to open “' + esc(q) + "” as a commit or tag.</div>";
      html += "</div>";
    }
    const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest(".vs-pop");
    pop.innerHTML = html;
    const input = pop.querySelector("input");
    if (input) {
      if (focused) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
      input.addEventListener("input", drawVersions);
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") pop.hidden = true;
        if (e.key === "Enter" && input.value.trim()) { const first = pop.querySelector(".vs-ref"); openVersion(first ? first.dataset.ref : input.value.trim()); pop.hidden = true; }
      });
    }
    for (const b of pop.querySelectorAll(".vs-ref")) b.addEventListener("click", () => { openVersion(b.dataset.ref); pop.hidden = true; });
    const close = pop.querySelector(".vs-close");
    if (close) close.addEventListener("click", closeVersion);
  }
  $(".vs-toggle").addEventListener("click", () => {
    const pop = $(".vs-pop");
    pop.hidden = !pop.hidden;
    if (!pop.hidden) anchorPop(pop, $(".vs-toggle"), pop.offsetWidth || 340);
    if (!pop.hidden) { drawVersions(); loadRefs(); const i = pop.querySelector("input"); if (i) i.focus(); }
  });
  addEventListener("keydown", (e) => { if (e.key === "Escape") $(".vs-pop").hidden = true; });
  addEventListener("pointerdown", (e) => { const pop = $(".vs-pop"); if (!pop.hidden && !e.target.closest(".vs-pop, .vs-toggle")) pop.hidden = true; });
  if (view.versus) { loadRefs(); pollVersus(); }

  new ResizeObserver(() => {
    // Screens still at their automatic fit refit to the new space.
    for (const [id, z] of focusZoom) if (z.auto) focusZoom.delete(id);
    focusPan.id = null;
    drawMinimap();
    if (isFocus()) { render(); applyCam(); }
  }).observe(viewport);
  (async () => {
    if (COPY) canvas = { artboards: [{ id: "copy", name: COPY.name, device: COPY.device || "i16", url: ${src}, x: 0, y: 0 }], notes: [], arrows: [] };
    else {
      try {
        const data = await fetch("/__ui-tweaks/canvas", { cache: "no-store" }).then((r) => r.json());
        canvas = data.canvas;
        version = data.version;
        undoRebase();
      } catch {}
      // Opened from a page that isn't on the canvas yet: add it.
      if (${src} !== "/" && !canvas.artboards.some((a) => a.url === ${src})) canvas.artboards.push({ id: newId(), name: ${src}, device: (canvas.artboards[0] || {}).device || "i16", url: ${src}, ...place() });
    }
    if (COPY) {
      view.focus = "copy";
      document.title = COPY.name + " · copy";
      const label = $(".copy-label");
      label.hidden = false;
      label.querySelector("b").textContent = COPY.name;
      label.querySelector("span").textContent = COPY.branch;
      $(".dup").hidden = true;
    }
    render();
    if (isCanvas() && (!view.canvasSeen || !(cam.z > 0))) { view.canvasSeen = true; saveView(); setTimeout(fitCanvas, 0); }
    else if (!view.cam) fitTo(canvas.artboards);
    else applyCam();
    loadPages();
  })();
</script>
</body>
</html>`;
}

/**
 * The app's pages, for the studio's sidebar: Next.js app/ and pages/ routes, router `path` definitions
 * in the source, and HTML files. Dynamic segments ([id], :id) are kept as written.
 */
export async function findRoutes(root) {
  const routes = await findAppRoutes(root);
  const pending = (await readPending(root)).batches.map((b) => b.page && b.page.path).filter(Boolean);
  return { routes, pending: [...new Set(pending)] };
}

/**
 * Tells the Claude Code mod where this dev server is: <root>/.ui-tweaks/server.json, and a registry
 * entry in ~/.ui-tweaks/servers/ for sessions started in another folder. The entry goes when we exit
 * cleanly; the mod checks a server answers before using it, so a stale entry is harmless.
 */
// What the Claude Code mod is applying right now ({ by: "haiku" | "claude", count, startedAt }), or null.
// A run that's been going for over ten minutes is taken as left over from a session that went away.
async function readRunning(root) {
  try {
    const r = JSON.parse(await fs.readFile(path.join(tweaksDir(root), "running.json"), "utf8"));
    return r && r.by && Date.now() - (r.startedAt || 0) < 10 * 60 * 1000 ? r : null;
  } catch {
    return null;
  }
}

// When a Claude Code session with the mod last said it's watching this project: { ago } in ms, or null.
async function readListener(root) {
  try {
    const { at, skills } = JSON.parse(await fs.readFile(path.join(tweaksDir(root), "listener.json"), "utf8"));
    // The design skills the person's Claude Code has installed (the mod lists them), for the panel's picker.
    const list = Array.isArray(skills) ? skills.filter((x) => x && /^[a-z0-9][a-z0-9-]{0,60}$/.test(String(x.name))).map((x) => ({ name: x.name, label: String(x.label || x.name).slice(0, 40), lens: String(x.lens || "").slice(0, 160) })) : [];
    return typeof at === "number" ? { ago: Math.max(0, Date.now() - at), skills: list } : null;
  } catch {
    return null;
  }
}

export async function announceServer(root, url) {
  const dir = tweaksDir(root);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, ".gitignore"), GITIGNORE);
  const entry = JSON.stringify({ url, root, pid: process.pid, at: Date.now() }) + "\n";
  await fs.writeFile(path.join(dir, "server.json"), entry);
  const registry = path.join(os.homedir(), ".ui-tweaks", "servers");
  const file = path.join(registry, createHash("sha1").update(root).digest("hex").slice(0, 12) + ".json");
  await fs.mkdir(registry, { recursive: true });
  await fs.writeFile(file, entry);
  process.once("exit", () => {
    try {
      unlinkSync(file);
    } catch {}
  });
}

/**
 * Connect-style middleware. `getVersion` (optional) returns a number that changes when
 * the served files change; the overlay reloads the page when it does (static mode only).
 */
export function createTweaksHandler({ root, getVersion, commit = false, copyOf = null }) {
  // In a canvas copy's own dev server, copyOf is the project it was copied from: asks go to the project's
  // queue (where Claude listens), marked to run in this copy.
  const askRoot = copyOf || root;
  return async function handle(req, res, next) {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith(PREFIX)) return next();
    try {
      if (req.method === "OPTIONS") return send(res, 204, "");
      if (req.method === "GET" && url.pathname === `${PREFIX}/canvas`) {
        return send(res, 200, await readCanvas(root));
      }
      if (req.method === "PUT" && url.pathname === `${PREFIX}/canvas`) {
        const version = await writeCanvas(root, JSON.parse(await readBody(req)));
        return send(res, 200, { ok: true, version });
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/system`) {
        return send(res, 200, systemPage(), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/tokens`) {
        return send(res, 200, { project: path.basename(root), ...(await scanTokens(root)) });
      }
      // Token edits from the design system page: written straight to the stylesheet, undoable like an apply.
      if ((req.method === "PUT" && url.pathname === `${PREFIX}/tokens`) || (req.method === "POST" && /^\/__ui-tweaks\/tokens\/(adopt|create)$/.test(url.pathname))) {
        const body = JSON.parse(await readBody(req));
        try {
          const action = req.method === "PUT" ? "set" : url.pathname.split("/").pop();
          const out = action === "set" ? { files: [await setToken(root, body)], count: 1 } : action === "adopt" ? await adoptToken(root, body) : await createToken(root, body);
          if (!out.files.length) return send(res, 200, { ok: true, count: 0, files: [] });
          await recordHistory(root, { by: "tokens", count: out.count, files: out.files });
          const what = action === "set" ? `${body.name}: ${body.from} → ${body.to}` : action === "adopt" ? `${body.value} → var(${body.token}) ×${out.count}` : `new ${body.name}: ${body.value}, used ×${out.count}`;
          await appendLog(root, [{ at: Date.now(), id: `tok-${Date.now().toString(36)}`, element: "design system", by: "tokens", outcome: "applied", props: [what], files: out.files.map((f) => path.relative(root, f.path)) }]);
          return send(res, 200, { ok: true, count: out.count, files: out.files.map((f) => path.relative(root, f.path)) });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      // The panel's History view: undoable applies (newest last) and recent outcomes from the log.
      if (req.method === "GET" && url.pathname === `${PREFIX}/history`) {
        let log = [];
        try {
          log = (JSON.parse(await fs.readFile(path.join(tweaksDir(root), "log.json"), "utf8")).entries || []).slice(-40);
        } catch {}
        const entries = await readHistory(root);
        const shots = await matchShots(root, entries).catch(() => new Set());
        return send(res, 200, { entries: entries.map((e) => ({ id: e.id, at: e.at, by: e.by, count: e.count, files: e.files.map((f) => path.relative(root, f)), what: e.what || null, shots: shots.has(e.id) })), log });
      }
      if (req.method === "POST" && url.pathname === `${PREFIX}/history-shots`) {
        try {
          return send(res, 200, { ok: true, at: await saveShots(root, JSON.parse(await readBody(req, 12_000_000))) });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (req.method === "GET" && url.pathname.startsWith(`${PREFIX}/history-shots/`)) {
        const name = url.pathname.slice(`${PREFIX}/history-shots/`.length);
        if (!/^h[a-z0-9]+-(before|after)\.svg$/.test(name)) return send(res, 404, { error: "No such picture" });
        const svg = await fs.readFile(path.join(shotsDir(root), name), "utf8").catch(() => null);
        if (svg === null) return send(res, 404, { error: "That picture is gone" });
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/svg+xml");
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src * data:; font-src * data:");
        return res.end(svg);
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/breakpoints`) {
        const summary = await scanBreakpoints(root);
        const width = Number(url.searchParams.get("width"));
        return send(res, 200, { ...summary, scope: width > 0 ? scopeFor(summary, width) : null });
      }
      // Reference images for Ask Claude and Explore (the agents look at them): .ui-tweaks/refs/, last 60 kept.
      // A new image for an <img> or a background: saved into the project where the app serves files from
      // (public/images/ when there's a public/ folder or a package.json, else images/ beside index.html).
      if (url.pathname === `${PREFIX}/assets` && req.method === "POST") {
        const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg", "image/avif": "avif" }[String(req.headers["content-type"] || "").split(";")[0]];
        if (!ext) return send(res, 400, { error: "Add a PNG, JPEG, WebP, AVIF, GIF or SVG image" });
        try {
          const bytes = await readRaw(req, 15_000_000);
          const usesPublic = await fs.stat(path.join(root, "public")).then(() => true, () => fs.stat(path.join(root, "package.json")).then(() => true, () => false));
          const rel = usesPublic ? "public/images" : "images";
          const base = String(url.searchParams.get("name") || "image").replace(/\.[a-z0-9]+$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "image";
          const hash = createHash("sha1").update(bytes).digest("hex").slice(0, 6);
          const file = `${base}-${hash}.${ext}`;
          await fs.mkdir(path.join(root, rel), { recursive: true });
          await fs.writeFile(path.join(root, rel, file), bytes);
          return send(res, 200, { path: `${rel}/${file}`, url: `/images/${file}` });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (url.pathname === `${PREFIX}/refs` && req.method === "POST") {
        const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[String(req.headers["content-type"] || "").split(";")[0]];
        if (!ext) return send(res, 400, { error: "Add a PNG, JPEG, WebP or GIF image" });
        try {
          const bytes = await readRaw(req, 10_000_000);
          const dir = path.join(tweaksDir(root), "refs");
          await fs.mkdir(dir, { recursive: true });
          const name = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${ext}`;
          await fs.writeFile(path.join(dir, name), bytes);
          const old = (await fs.readdir(dir)).sort();
          for (const n of old.slice(0, Math.max(0, old.length - 60))) await fs.rm(path.join(dir, n), { force: true });
          return send(res, 200, { path: `.ui-tweaks/refs/${name}`, url: `${PREFIX}/refs/${name}` });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      // Images placed on the canvas board: .ui-tweaks/board/ (kept with the canvas).
      if (url.pathname === `${PREFIX}/board-images` && req.method === "POST") {
        const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[String(req.headers["content-type"] || "").split(";")[0]];
        if (!ext) return send(res, 400, { error: "Add a PNG, JPEG, WebP or GIF image" });
        try {
          const bytes = await readRaw(req, 15_000_000);
          const dir = path.join(tweaksDir(root), "board");
          await fs.mkdir(dir, { recursive: true });
          const name = `b${createHash("sha1").update(bytes).digest("hex").slice(0, 12)}.${ext}`;
          await fs.writeFile(path.join(dir, name), bytes);
          return send(res, 200, { path: `.ui-tweaks/board/${name}`, url: `${PREFIX}/board-images/${name}` });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (url.pathname.startsWith(`${PREFIX}/board-images/`) && req.method === "GET") {
        const name = url.pathname.slice(`${PREFIX}/board-images/`.length);
        const type = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[(/\.(\w+)$/.exec(name) || [])[1]];
        if (!/^b[a-f0-9]+\.\w+$/.test(name) || !type) return send(res, 404, { error: "No such image" });
        const bytes = await fs.readFile(path.join(tweaksDir(root), "board", name)).catch(() => null);
        if (!bytes) return send(res, 404, { error: "That image is gone" });
        res.statusCode = 200;
        res.setHeader("Content-Type", type);
        res.setHeader("Cache-Control", "max-age=86400");
        return res.end(bytes);
      }
      if (url.pathname.startsWith(`${PREFIX}/refs/`) && req.method === "GET") {
        const name = url.pathname.slice(`${PREFIX}/refs/`.length);
        const type = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[(/\.(\w+)$/.exec(name) || [])[1]];
        if (!/^r[a-z0-9]+\.\w+$/.test(name) || !type) return send(res, 404, { error: "No such image" });
        const bytes = await fs.readFile(path.join(tweaksDir(root), "refs", name)).catch(() => null);
        if (!bytes) return send(res, 404, { error: "That image is gone" });
        res.statusCode = 200;
        res.setHeader("Content-Type", type);
        res.setHeader("Cache-Control", "max-age=3600");
        return res.end(bytes);
      }
      // Snapshots of a screen as it was, for the Explore board's cards (kept: the last 40).
      if (url.pathname === `${PREFIX}/snapshots` && req.method === "POST") {
        const html = await readBody(req, 30_000_000);
        const dir = path.join(tweaksDir(root), "snapshots");
        await fs.mkdir(dir, { recursive: true });
        const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        await fs.writeFile(path.join(dir, `${id}.html`), html);
        // The last 40, plus any the canvas shows (its screens' pictures and pinned variations).
        const pinned = await fs.readFile(path.join(tweaksDir(root), "canvas.json"), "utf8").catch(() => "");
        const old = (await fs.readdir(dir)).filter((n) => n.endsWith(".html") && !pinned.includes(n)).sort();
        for (const n of old.slice(0, Math.max(0, old.length - 40))) await fs.rm(path.join(dir, n), { force: true });
        return send(res, 200, { url: `${PREFIX}/snapshots/${id}.html` });
      }
      if (url.pathname.startsWith(`${PREFIX}/snapshots/`) && req.method === "GET") {
        const name = url.pathname.slice(`${PREFIX}/snapshots/`.length);
        if (!/^s[a-z0-9]+\.html$/.test(name)) return send(res, 404, { error: "No such snapshot" });
        const html = await fs.readFile(path.join(tweaksDir(root), "snapshots", name), "utf8").catch(() => null);
        return html === null ? send(res, 404, { error: "That snapshot is gone" }) : send(res, 200, html, "text/html; charset=utf-8");
      }
      // Review pages: the studio sends every screen's capture, the server writes one shareable HTML file.
      if (url.pathname === `${PREFIX}/review` && req.method === "POST") {
        try {
          return send(res, 200, await saveReview(root, JSON.parse(await readBody(req, 80_000_000))));
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (url.pathname === `${PREFIX}/reviews` && req.method === "GET") return send(res, 200, { reviews: await listReviews(root) });
      if (url.pathname.startsWith(`${PREFIX}/reviews/`) && req.method === "GET") {
        const html = await readReview(root, decodeURIComponent(url.pathname.slice(`${PREFIX}/reviews/`.length)));
        return html === null ? send(res, 404, { error: "No such review" }) : send(res, 200, html, "text/html; charset=utf-8");
      }
      // Other versions of the app (a branch or commit) for the studio's side-by-side view.
      // The other version's screens: its own canvas.json (from its checkout), the screens Claude found in it
      // (kept in this project, nothing written to the other version), and its routes.
      if (req.method === "GET" && url.pathname === `${PREFIX}/versions/screens`) {
        const ref = url.searchParams.get("ref") || "";
        if (!ref || ref.startsWith("-")) return send(res, 400, { error: "Which version?" });
        const dir = worktreeDir(root, ref);
        const readJson = async (f) => { try { return JSON.parse(await fs.readFile(f, "utf8")); } catch { return null; } };
        const own = (await readJson(path.join(dir, ".ui-tweaks", "canvas.json"))) || {};
        const found = (await readJson(path.join(root, ".ui-tweaks", "version-screens", ref.replace(/[^\w.-]+/g, "_") + ".json"))) || {};
        const screens = [];
        for (const a of [...(own.artboards || []), ...(found.artboards || found.screens || [])]) {
          if (a && typeof a.url === "string" && a.url.startsWith("/") && !screens.some((x) => x.url === a.url)) screens.push({ name: String(a.name || a.url).slice(0, 120), url: a.url.slice(0, 500) });
        }
        let routes = [];
        try { routes = await findAppRoutes(dir); } catch {}
        return send(res, 200, { ref, dir, screens, routes: routes.filter((r) => !r.params), foundFile: ".ui-tweaks/version-screens/" + ref.replace(/[^\w.-]+/g, "_") + ".json" });
      }
      if (url.pathname === `${PREFIX}/versions`) {
        if (req.method === "GET") return send(res, 200, url.searchParams.has("refs") ? await listRefs(root) : { running: versionStatus(root) });
        const ref = req.method === "DELETE" ? url.searchParams.get("ref") : JSON.parse(await readBody(req)).ref;
        try {
          if (req.method === "DELETE") return send(res, 200, { ok: true, stopped: await stopVersion(root, ref) });
          if (req.method === "POST") return send(res, 200, await startVersion(root, ref));
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      // Canvas copies: a real copy of the app (its own branch, checkout and dev server) to explore a design in.
      if (!copyOf && (url.pathname === `${PREFIX}/copies` || url.pathname.startsWith(`${PREFIX}/copies/`))) {
        try {
          const [, id, action, arg] = url.pathname.slice(`${PREFIX}/copies`.length).split("/");
          const body = req.method === "GET" || req.method === "DELETE" ? {} : JSON.parse((await readBody(req, 20_000)) || "{}");
          if (!id && req.method === "GET") { await trackVersions(root, await askStatus(root).catch(() => [])).catch(() => {}); return send(res, 200, { copies: await listCopies(root) }); }
          if (!id && req.method === "POST") return send(res, 200, await createCopy(root, body));
          if (id && req.method === "POST" && action === "start") return send(res, 200, await startCopy(root, id));
          if (id && req.method === "POST" && action === "stop") return send(res, 200, { ok: stopCopy(root, id) });
          if (id && req.method === "POST" && action === "apply") return send(res, 200, await applyCopy(root, id, body));
          if (id && req.method === "GET" && action === "diff") return send(res, 200, await copyDiff(root, id));
          if (id && req.method === "GET" && action === "versions" && arg) return send(res, 200, await versionDiff(root, id, arg));
          if (id && req.method === "POST" && action === "restore") return send(res, 200, await restoreVersion(root, id, body.n));
          if (id && req.method === "POST" && action === "undo") return send(res, 200, await undoApply(root, id));
          if (id && req.method === "PATCH") return send(res, 200, await moveCopy(root, id, body));
          if (id && req.method === "DELETE") return send(res, 200, await deleteCopy(root, id));
          return send(res, 404, { error: "unknown copies route" });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/routes`) {
        return send(res, 200, await findRoutes(root));
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/studio`) {
        let copy = null;
        if (copyOf) {
          const c = await copyAt(copyOf, root);
          let back = "/";
          try { back = JSON.parse(await fs.readFile(path.join(tweaksDir(copyOf), "server.json"), "utf8")).url + "/__ui-tweaks/studio"; } catch {}
          copy = { name: c ? c.name : path.basename(root), branch: c ? c.branch : "", device: c ? c.device : null, back };
        }
        return send(res, 200, studioPage(url.searchParams.get("path") || "/", copy, path.basename(root)), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/overlay.js`) {
        // The icon set goes in where the overlay asks for it (one set for the panel and the studio).
        return send(res, 200, (await fs.readFile(OVERLAY_PATH, "utf8")).replace("/*__UIT_ICONS__*/{}", JSON.stringify(ICONS)), "text/javascript");
      }
      if (req.method === "GET" && url.pathname === `${PREFIX}/status`) {
        const pending = await readPending(root);
        const last = (await readHistory(root)).slice(-1)[0];
        return send(res, 200, {
          lastApply: last ? { id: last.id, by: last.by, count: last.count, files: last.files.map((f) => path.basename(f)) } : null,
          pendingIds: pending.batches.map((b) => b.id),
          // Per tweak, so the overlay can drop previews one at a time and show Haiku's skip reasons.
          pendingTweaks: pending.batches.flatMap((b) => (b.tweaks || []).map((t, i) => ({ id: t.id || `${b.id}-${i}`, skipped: t.skipped }))),
          version: getVersion ? getVersion() : null,
          update: updateStatus(),
          asks: copyOf ? (await askStatus(askRoot)).filter((a) => a.dir === root) : await askStatus(root),
          running: await readRunning(askRoot),
          listener: await readListener(askRoot),
        });
      }
      if (url.pathname === `${PREFIX}/design-tokens` && req.method === "POST") {
        try {
          return send(res, 200, { ok: true, ask: await queueTokens(root, JSON.parse((await readBody(req, 10_000)) || "{}")) });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (url.pathname === `${PREFIX}/lan` && req.method === "GET") {
        const port = req.socket.localPort;
        const lan = await lanAddress(port);
        return send(res, 200, { ...lan, port, url: lan.address ? `http://${lan.address}:${port}` : null });
      }
      if (url.pathname === `${PREFIX}/flows`) {
        if (req.method === "GET") return send(res, 200, { flows: await readFlows(root) });
        if (req.method === "POST" || req.method === "DELETE") {
          try {
            return send(res, 200, { flows: await changeFlows(root, req.method, req.method === "POST" ? JSON.parse((await readBody(req, 20_000)) || "{}") : {}) });
          } catch (error) {
            return send(res, error.status || 400, { error: error.message });
          }
        }
      }
      if (req.method === "POST" && url.pathname === `${PREFIX}/undo`) {
        let id = null;
        try { id = JSON.parse((await readBody(req)) || "{}").id || null; } catch {}
        const { status, body } = await undoApplies(root, id);
        return send(res, status, body);
      }
      // Dry run of a Send: what would be written directly (as diffs) and what is left for Haiku. Writes nothing.
      if (req.method === "POST" && url.pathname === `${PREFIX}/preview`) {
        const batch = JSON.parse(await readBody(req));
        if (!batch || !Array.isArray(batch.tweaks) || batch.tweaks.length === 0) return send(res, 400, { error: "batch.tweaks must be a non-empty array" });
        batch.tweaks.forEach((t, i) => (t.id = `preview-${i}`));
        const direct = await applyDirect(root, batch);
        return send(res, 200, {
          files: direct.files.map((f) => ({ path: path.relative(root, f.path), diff: unifiedDiff(path.relative(root, f.path), f.before, f.after) })),
          direct: direct.applied.map((a) => ({ id: a.id, props: a.props, text: a.text })),
          queued: direct.remaining.map((t) => ({ id: t.id, reason: t.directSkip })),
        });
      }
      if (req.method === "POST" && url.pathname === PREFIX) {
        const batch = JSON.parse(await readBody(req));
        if (!batch || !Array.isArray(batch.tweaks) || batch.tweaks.length === 0) {
          return send(res, 400, { error: "batch.tweaks must be a non-empty array" });
        }
        batch.id = `t${Date.now().toString(36)}`;
        batch.createdAt = new Date().toISOString();
        batch.tweaks.forEach((t, i) => (t.id = `${batch.id}-${i}`));
        // Simple tweaks go straight into the source; the rest wait for Haiku.
        const direct = await applyDirect(root, batch);
        // Committing is opt-in, and only for files that were clean before this write.
        const clean = commit && direct.files.length ? await filesAreClean(root, direct.files.map((f) => f.path)) : null;
        for (const f of direct.files) await fs.writeFile(f.path, f.after);
        await fs.mkdir(tweaksDir(root), { recursive: true });
        await fs.writeFile(path.join(tweaksDir(root), ".gitignore"), GITIGNORE);
        const label = (t) => (t.element && (t.element.classes[0] ? "." + t.element.classes[0] : t.element.tag)) || "?";
        const byId = new Map(batch.tweaks.map((t) => [t.id, t]));
        const what = direct.applied.map((a) => `${label(byId.get(a.id))} ${[...a.props, ...(a.text ? ["text"] : [])].join(", ")}`).join("; ");
        await recordHistory(root, { by: "direct", count: direct.applied.length, files: direct.files, what });
        await appendLog(root, [
          ...direct.applied.map((a) => ({ at: batch.createdAt, id: a.id, element: label(byId.get(a.id)), by: "direct", outcome: "applied", props: [...a.props, ...(a.text ? ["text"] : [])], files: a.files })),
          ...direct.remaining.map((t) => ({ at: batch.createdAt, id: t.id, element: label(t), by: "direct", outcome: "sent to Haiku", props: Object.keys(t.changes || {}), reason: t.directSkip })),
        ]);
        if (direct.remaining.length && copyOf) {
          // In a canvas copy, what can't be written directly goes to Claude as a design change in the copy.
          const list = direct.remaining.map(({ directSkip, ...t }) => t);
          await addAsk(askRoot, { kind: "edit", dir: root, instruction: ("Apply these tweaks made by hand in the browser (each has the element with its source location, and what to change)." + (batch.note ? " Note: " + batch.note : "") + " " + JSON.stringify(list)).slice(0, 24000), page: { url: (batch.page && batch.page.path) || "/" } });
        } else if (direct.remaining.length) {
          const pending = await readPending(root);
          pending.batches.push({ ...batch, tweaks: direct.remaining });
          await writePending(root, pending);
        }
        let committed = null;
        if (clean) {
          const message = `UI tweak: ${what.length > 68 ? what.slice(0, 67) + "…" : what}`;
          committed = clean.ok ? await commitFiles(root, direct.files.map((f) => f.path), message) : { ok: false, reason: clean.reason };
        }
        return send(res, 200, { ok: true, id: batch.id, direct: direct.applied.map((a) => a.id), queued: direct.remaining.map((t) => t.id), commit: committed });
      }
      // "Copy as code": an element's JSX as written, and styles as Tailwind classes.
      if (req.method === "GET" && url.pathname === `${PREFIX}/jsx`) {
        const code = await jsxAt(root, url.searchParams.get("loc"));
        return send(res, code === null ? 404 : 200, code === null ? { error: "No JSX found at that line" } : { code });
      }
      if (req.method === "POST" && url.pathname === `${PREFIX}/tailwind`) {
        return send(res, 200, toTailwind(JSON.parse(await readBody(req)).styles));
      }
      if (req.method === "POST" && url.pathname === `${PREFIX}/paper`) {
        try {
          const origin = `http://${req.headers.host || "localhost"}`;
          return send(res, 200, { ok: true, ask: await sendToPaper(root, JSON.parse(await readBody(req, 40_000_000)), origin) });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (req.method === "POST" && url.pathname === `${PREFIX}/ask`) {
        try {
          const body = JSON.parse(await readBody(req));
          return send(res, 200, { ok: true, ask: await addAsk(askRoot, copyOf ? { ...body, dir: root } : body) });
        } catch (error) {
          return send(res, error.status || 500, { error: error.message });
        }
      }
      if (req.method === "DELETE" && url.pathname.startsWith(`${PREFIX}/ask/`)) {
        await cancelAsk(askRoot, url.pathname.slice(`${PREFIX}/ask/`.length));
        return send(res, 200, { ok: true });
      }
      if (req.method === "DELETE" && url.pathname.startsWith(`${PREFIX}/`)) {
        const id = url.pathname.slice(PREFIX.length + 1);
        const pending = await readPending(root);
        pending.batches = pending.batches.filter((b) => b.id !== id);
        await writePending(root, pending);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "unknown ui-tweaks route" });
    } catch (error) {
      return send(res, 500, { error: String(error && error.message ? error.message : error) });
    }
  };
}

export function overlayScriptTag(root, { liveReload = false } = {}) {
  const attrs = [`src="${PREFIX}/overlay.js"`, `data-root="${root.replace(/"/g, "&quot;")}"`, "defer"];
  if (liveReload) attrs.push('data-live-reload="true"');
  return `<script ${attrs.join(" ")}></script>`;
}
