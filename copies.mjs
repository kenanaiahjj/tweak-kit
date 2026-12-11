// Canvas copies: "Duplicate" on a screen makes a real copy of the app to explore a design in. Each copy is a
// git worktree on its own branch (tweak/<name>), outside the project like the versions, with your uncommitted
// work carried over, and its own dev server running the kit, so it can be tweaked by hand or by prompt without
// touching your checkout. Apply puts what changed in it into your app (so the live screen updates), keeps it
// on its branch and puts the copy away; Delete drops it and its branch. The list lives in .ui-tweaks/copies.json (this machine's, not shared).
import { execFile } from "node:child_process";
import { constants, existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fail, git, provide, serve, sharedRuns, worktreeDir } from "./versions.mjs";

const KIT = fileURLToPath(new URL("./vite-plugin.mjs", import.meta.url));
const MAX_RUNNING = 3;
const CONFIG_NAME = "vite.ui-tweaks-version.config.mjs";
const file = (root) => path.join(root, ".ui-tweaks", "copies.json");
const runs = sharedRuns.copies; // root -> Map(id -> run), kept across Vite reloading the kit
const runsOf = (root) => runs.get(root) || runs.set(root, new Map()).get(root);
const oops = (message, status = 400) => Object.assign(new Error(message), { status });

export async function readCopies(root) {
  try {
    return (JSON.parse(await fs.readFile(file(root), "utf8")).copies || []).filter((c) => c && c.id && c.dir);
  } catch {
    return [];
  }
}
async function writeCopies(root, copies) {
  await fs.mkdir(path.dirname(file(root)), { recursive: true });
  await fs.writeFile(file(root), JSON.stringify({ copies }, null, 2) + "\n");
}
// One change at a time to the list (two Duplicates, or a move during an Apply).
let chain = Promise.resolve();
const change = (root, fn) => (chain = chain.then(async () => { const copies = await readCopies(root); const out = await fn(copies); await writeCopies(root, copies); return out; }));

export const slugify = (name) => String(name || "copy").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "copy";

// Files that are the copy's machinery, not its design: never committed by Apply.
export const isMachinery = (p) => p === CONFIG_NAME || p === "node_modules" || p.startsWith("node_modules/") || p.startsWith(".ui-tweaks/") || /^\.env(\..+)?$/.test(p);

/** A run's public face, with the copy's record (url is its dev server's address, once it's up). */
function publicCopy(copy, run) {
  return { ...copy, status: run ? run.status : "stopped", url: run ? run.url : null, error: run ? run.error : null, log: run && run.status === "failed" ? run.log.slice(-12).join("\n") : undefined };
}

/** Every copy with its server's state and how many files it has changed so far. */
export async function listCopies(root) {
  const copies = await readCopies(root);
  const all = runsOf(root);
  return Promise.all(copies.map(async (c) => {
    const changed = existsSync(c.dir) ? (await changedPaths(c, await status(c.dir))).length : 0;
    return { ...publicCopy(c, all.get(c.id)), changed, missing: !existsSync(c.dir), versions: (c.versions || []).map(({ n, at, label }) => ({ n, at, label })) };
  }));
}

/** Makes a copy of the project as it is now (uncommitted work included) and starts its dev server. */
export async function createCopy(root, { name, url, device, from, x, y } = {}) {
  const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok) throw oops("Copies need the project to be a git repository.");
  const head = await git(root, ["rev-parse", "HEAD"]);
  if (!head.ok) throw oops("Copies need at least one commit in the project.");
  name = String(name || "Copy").trim().slice(0, 80) || "Copy";
  let slug = slugify(name);
  for (let i = 0; i < 50; i++) {
    const candidate = i ? `${slug}-${i + 1}` : slug;
    const taken = (await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/tweak/${candidate}`])).ok || (await readCopies(root)).some((c) => c.slug === candidate);
    if (!taken) { slug = candidate; break; }
  }
  const copy = {
    id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    name,
    slug,
    branch: `tweak/${slug}`,
    dir: worktreeDir(root, `copy-${slug}`),
    path: typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url.slice(0, 500) : "/", // the screen it copies
    device: String(device || "").slice(0, 40) || null,
    from: from ? String(from).slice(0, 40) : null,
    x: Number.isFinite(Number(x)) ? Math.round(Number(x)) : 0,
    y: Number.isFinite(Number(y)) ? Math.round(Number(y)) : 0,
    startedFrom: head.out,
    at: Date.now(),
  };
  await change(root, (copies) => { copies.push(copy); });
  const run = newRun(root, copy, "copying");
  make(root, copy, run).catch((e) => fail(run, e.message));
  return publicCopy(copy, run);
}

function newRun(root, copy, status) {
  const run = { ref: copy.name, status, url: null, error: null, log: [], proc: null, dir: copy.dir, at: Date.now() };
  runsOf(root).set(copy.id, run);
  return run;
}

async function make(root, copy, run) {
  await git(root, ["worktree", "prune"]);
  await fs.mkdir(path.dirname(copy.dir), { recursive: true });
  await fs.rm(copy.dir, { recursive: true, force: true });
  const add = await git(root, ["worktree", "add", "-b", copy.branch, copy.dir, copy.startedFrom]);
  if (!add.ok) return fail(run, `Couldn't make the copy: ${add.err}`);
  // Your uncommitted work comes along: changes to tracked files as the branch's first commit, so Apply's
  // commit holds only what was explored in the copy; untracked files copied as they are (cloned where the
  // disk can), remembered so Apply only commits the ones the copy changed.
  const diff = await gitRaw(root, ["diff", "HEAD", "--binary"]);
  if (diff.length) {
    const patch = path.join(os.tmpdir(), `ui-tweaks-${copy.id}.patch`);
    await fs.writeFile(patch, diff);
    const applied = await git(copy.dir, ["apply", "--binary", "--whitespace=nowarn", patch]);
    await fs.rm(patch, { force: true });
    if (!applied.ok) return fail(run, `Couldn't carry your uncommitted changes into the copy: ${applied.err}`);
    await git(copy.dir, ["add", "-A"]);
    const done = await commit(copy.dir, "Canvas copy: start from your uncommitted changes");
    if (!done.ok) return fail(run, `Couldn't commit your uncommitted changes in the copy: ${done.err}`);
    copy.carried = true;
  }
  const untracked = (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).out.split("\0").filter((p) => p && !isMachinery(p));
  const seen = {};
  for (const rel of untracked) {
    const to = path.join(copy.dir, rel);
    try {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(path.join(root, rel), to, constants.COPYFILE_FICLONE);
      const st = await fs.stat(to);
      seen[rel] = [st.size, Math.round(st.mtimeMs)];
    } catch {}
  }
  copy.untracked = seen;
  copy.base = (await git(copy.dir, ["rev-parse", "HEAD"])).out;
  await change(root, (copies) => { const c = copies.find((x) => x.id === copy.id); if (c) Object.assign(c, { carried: !!copy.carried, untracked: seen, base: copy.base }); });
  if (run.status === "stopped") return;
  await boot(root, copy, run);
}

async function boot(root, copy, run) {
  run.status = "preparing";
  if (!(await provide(root, run))) return;
  if (run.status === "stopped") return;
  await serve(root, run, { kit: KIT });
}

// Stdout as bytes, untrimmed (a patch's trailing newline matters).
function gitRaw(cwd, args) {
  return new Promise((resolve) => execFile("git", args, { cwd, maxBuffer: 256 << 20, encoding: "buffer" }, (error, stdout) => resolve(error ? Buffer.alloc(0) : stdout)));
}

// Untrimmed: the first entry's status can start with a space.
const status = async (dir) => (await gitRaw(dir, ["status", "--porcelain", "-z", "--untracked-files=all"])).toString("utf8");

// A commit by whoever the repository says you are, or the kit when it says nobody; hooks skipped (it's a scratch branch).
async function commit(dir, message) {
  const r = await git(dir, ["commit", "--no-verify", "-m", message]);
  if (r.ok || !/identity|user\.(name|email)/i.test(r.err)) return r;
  return git(dir, ["-c", "user.name=UI Tweak Kit", "-c", "user.email=ui-tweak-kit@localhost", "commit", "--no-verify", "-m", message]);
}

/** Paths the copy changed since it was made (from `git status --porcelain -z`): tracked changes, and untracked files that are new or edited. */
export async function changedPaths(copy, porcelain) {
  const out = [];
  const parts = String(porcelain || "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const p = entry.slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // the original path follows a rename
    if (isMachinery(p)) continue;
    if (code === "??") {
      const was = copy.untracked && copy.untracked[p];
      if (was) {
        const st = await fs.stat(path.join(copy.dir, p)).catch(() => null);
        if (st && st.size === was[0] && Math.round(st.mtimeMs) === was[1]) continue;
      }
    }
    out.push(p);
  }
  return out;
}

/** Starts a copy's dev server again (after a restart, or when it was stopped to make room). */
export async function startCopy(root, id) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) throw oops("That copy is gone", 404);
  if (!existsSync(copy.dir)) throw oops("This copy's folder is gone; delete it from the canvas.");
  const all = runsOf(root);
  const existing = all.get(id);
  if (existing && existing.status !== "failed" && existing.status !== "stopped") { existing.at = Date.now(); return publicCopy(copy, existing); }
  // A few at a time: each is a dev server. The one used longest ago makes room.
  const running = [...all.entries()].filter(([, r]) => r.proc).sort((a, b) => a[1].at - b[1].at);
  while (running.length >= MAX_RUNNING) stopCopy(root, running.shift()[0]);
  const run = newRun(root, copy, "preparing");
  boot(root, copy, run).catch((e) => fail(run, e.message));
  return publicCopy(copy, run);
}

export function stopCopy(root, id) {
  const run = runsOf(root).get(id);
  if (!run) return false;
  run.status = "stopped";
  if (run.proc) run.proc.kill();
  runsOf(root).delete(id);
  return true;
}

/** Where a copy sits on the canvas, and its name. */
export async function moveCopy(root, id, { x, y, name } = {}) {
  return change(root, (copies) => {
    const c = copies.find((x) => x.id === id);
    if (!c) throw oops("That copy is gone", 404);
    if (Number.isFinite(Number(x))) c.x = Math.round(Number(x));
    if (Number.isFinite(Number(y))) c.y = Math.round(Number(y));
    if (typeof name === "string" && name.trim()) c.name = name.trim().slice(0, 80);
    return c;
  });
}

async function putAway(root, copy) {
  stopCopy(root, copy.id);
  await dropVersions(root, copy);
  if (existsSync(copy.dir)) {
    const removed = await git(root, ["worktree", "remove", "--force", copy.dir]);
    if (!removed.ok) await fs.rm(copy.dir, { recursive: true, force: true });
  }
  await git(root, ["worktree", "prune"]);
  await change(root, (copies) => { const i = copies.findIndex((c) => c.id === copy.id); if (i >= 0) copies.splice(i, 1); });
}

/**
 * Apply: puts what the copy changed into your app (your working files, uncommitted, so the live screen updates
 * and you review and commit it as usual), records it on the copy's branch (tweak/<name>), and puts the copy
 * away. Refused, with nothing changed, when your files moved on in the same places since the copy was made.
 * Undo (undoApply) takes it back out while those files are still as Apply left them.
 */
export async function applyCopy(root, id, { message } = {}) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) throw oops("That copy is gone", 404);
  if (!existsSync(copy.dir)) throw oops("This copy's folder is gone; delete it from the canvas.");
  if (!copy.base) throw oops("This copy isn't ready yet.");
  const paths = await changedPaths(copy, await status(copy.dir));
  if (!paths.length) throw oops("Nothing has changed in this copy yet.");
  const added = await git(copy.dir, ["add", "-A", "--", ...paths]);
  if (!added.ok) throw oops(`Couldn't stage the copy's changes: ${added.err}`, 500);
  // Files untracked in your project are copied across as they are; the rest goes over as a patch.
  const loose = paths.filter((p) => copy.untracked && copy.untracked[p]);
  const tracked = paths.filter((p) => !loose.includes(p));
  const diff = tracked.length ? await gitRaw(copy.dir, ["diff", "--cached", "--binary", copy.base, "--", ...tracked]) : Buffer.alloc(0);
  const store = path.join(root, ".ui-tweaks", "applied");
  await fs.mkdir(store, { recursive: true });
  const patch = path.join(store, `${copy.id}.patch`);
  await fs.writeFile(patch, diff);
  if (diff.length) {
    const check = await git(root, ["apply", "--check", "--binary", "--whitespace=nowarn", patch]);
    if (!check.ok) throw oops(`Your app changed in the same places since this copy was made, so it can't go in cleanly (${check.err.split("\n")[0]}). It's still here: delete it and duplicate again, or merge its branch ${copy.branch} by hand.`, 409);
  }
  const done = await commit(copy.dir, String(message || "").trim().slice(0, 200) || `Design: ${copy.name} (from the canvas)`);
  if (!done.ok) throw oops(`Couldn't commit the copy's changes: ${done.err}`, 500);
  const sha = (await git(copy.dir, ["rev-parse", "--short", "HEAD"])).out;
  if (diff.length) {
    const applied = await git(root, ["apply", "--binary", "--whitespace=nowarn", patch]);
    if (!applied.ok) throw oops(`Couldn't put it into your app: ${applied.err}. It's on the branch ${copy.branch}.`, 500);
  }
  // The loose files: what they were in your project is kept for Undo.
  const before = {};
  for (const rel of loose) {
    const from = path.join(copy.dir, rel);
    const to = path.join(root, rel);
    before[rel] = existsSync(to) ? (await fs.readFile(to)).toString("base64") : null;
    if (existsSync(from)) { await fs.mkdir(path.dirname(to), { recursive: true }); await fs.copyFile(from, to); }
    else await fs.rm(to, { force: true });
  }
  const after = {};
  for (const rel of loose) after[rel] = existsSync(path.join(root, rel)) ? (await fs.readFile(path.join(root, rel))).toString("base64") : null;
  await fs.writeFile(path.join(store, `${copy.id}.json`), JSON.stringify({ id: copy.id, name: copy.name, branch: copy.branch, patch: !!diff.length, before, after, at: Date.now() }));
  await putAway(root, copy);
  return { ok: true, branch: copy.branch, sha, files: paths, carried: !!copy.carried, undo: copy.id };
}

/** Undo an Apply: takes the copy's changes back out of your app (the branch stays). */
export async function undoApply(root, id) {
  const store = path.join(root, ".ui-tweaks", "applied");
  const safe = String(id).replace(/[^a-z0-9]/gi, "");
  let rec;
  try { rec = JSON.parse(await fs.readFile(path.join(store, `${safe}.json`), "utf8")); } catch { throw oops("There's nothing to undo for that copy.", 404); }
  const patch = path.join(store, `${safe}.patch`);
  if (rec.patch) {
    const check = await git(root, ["apply", "-R", "--check", "--binary", "--whitespace=nowarn", patch]);
    if (!check.ok) throw oops(`Those files have changed since, so it can't be taken out cleanly. It's on the branch ${rec.branch}.`, 409);
  }
  for (const [rel, now] of Object.entries(rec.after || {})) {
    const cur = existsSync(path.join(root, rel)) ? (await fs.readFile(path.join(root, rel))).toString("base64") : null;
    if (cur !== now) throw oops(`${rel} has changed since, so it can't be taken out cleanly.`, 409);
  }
  if (rec.patch) {
    const r = await git(root, ["apply", "-R", "--binary", "--whitespace=nowarn", patch]);
    if (!r.ok) throw oops(`Couldn't take it out: ${r.err}`, 500);
  }
  for (const [rel, was] of Object.entries(rec.before || {})) {
    const to = path.join(root, rel);
    if (was === null) await fs.rm(to, { force: true });
    else await fs.writeFile(to, Buffer.from(was, "base64"));
  }
  await fs.rm(patch, { force: true });
  await fs.rm(path.join(store, `${safe}.json`), { force: true });
  return { ok: true, branch: rec.branch };
}

// ---------- versions ----------
// Every change to a copy is kept as a version (like a design tool's history): a snapshot commit of its files
// that doesn't move the branch (refs/tweak-versions/<slug>/<n>), so Apply still sees everything since the
// copy was made. A version is taken once the files have settled and Claude isn't working in the copy.
const SKIP = ["vite.ui-tweaks-version.config.mjs", ".ui-tweaks", ".env*", "node_modules"].map((p) => ":(exclude)" + p);
const settling = new Map(); // copy id -> { sig, since }
const MAX_VERSIONS = 40;

function gitEnv(cwd, args, env) {
  return new Promise((resolve) => execFile("git", args, { cwd, env: { ...process.env, ...env }, maxBuffer: 16 << 20 }, (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout).trim(), err: String(stderr || "").trim() })));
}

// What the copy's files look like now, cheaply: its status plus the size and time of each changed file.
async function signature(copy) {
  const porcelain = await status(copy.dir);
  let sig = porcelain;
  for (const p of await changedPaths(copy, porcelain)) {
    const st = await fs.stat(path.join(copy.dir, p)).catch(() => null);
    sig += "|" + p + ":" + (st ? st.size + ":" + Math.round(st.mtimeMs) : "-");
  }
  return sig;
}

// A commit of the copy's files as they are, without touching its branch or index.
async function snapshot(copy, label, n) {
  const index = path.join(os.tmpdir(), `ui-tweaks-index-${copy.id}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await gitEnv(copy.dir, ["read-tree", "HEAD"], env);
    await gitEnv(copy.dir, ["add", "-A", "--", ".", ...SKIP], env);
    const tree = await gitEnv(copy.dir, ["write-tree"], env);
    if (!tree.ok) return null;
    const made = await gitEnv(copy.dir, ["commit-tree", tree.out, "-p", "HEAD", "-m", label], { GIT_AUTHOR_NAME: "UI Tweak Kit", GIT_AUTHOR_EMAIL: "ui-tweak-kit@localhost", GIT_COMMITTER_NAME: "UI Tweak Kit", GIT_COMMITTER_EMAIL: "ui-tweak-kit@localhost" });
    if (!made.ok) return null;
    await git(copy.dir, ["update-ref", `refs/tweak-versions/${copy.slug}/${n}`, made.out]);
    return made.out;
  } finally {
    await fs.rm(index, { force: true });
  }
}

async function addVersion(root, copy, label, sig) {
  const n = ((copy.versions || []).at(-1) || { n: 0 }).n + 1;
  const sha = await snapshot(copy, label, n);
  if (!sha) return null;
  const v = { n, sha, at: Date.now(), label: String(label).slice(0, 140), sig };
  await change(root, (copies) => {
    const c = copies.find((x) => x.id === copy.id);
    if (!c) return;
    c.versions = [...(c.versions || []), v].slice(-MAX_VERSIONS);
  });
  copy.versions = [...(copy.versions || []), v];
  return v;
}

/** Takes a version of each copy whose files changed and have settled (called as the studio polls). */
let tracking = null;
export function trackVersions(root, asks = []) {
  // One pass at a time (several studios may be polling).
  if (!tracking) tracking = track(root, asks).finally(() => { tracking = null; });
  return tracking;
}
async function track(root, asks) {
  for (const copy of await readCopies(root)) {
    if (!copy.base || !existsSync(copy.dir)) continue;
    const mine = asks.filter((a) => a.dir === copy.dir);
    if (mine.some((a) => a.status === "waiting" || a.status === "running")) continue; // Claude is mid-change
    const sig = await signature(copy);
    const last = (copy.versions || []).at(-1);
    if (last && last.sig === sig) { settling.delete(copy.id); continue; }
    if (last) {
      const s = settling.get(copy.id);
      if (!s || s.sig !== sig) { settling.set(copy.id, { sig, since: Date.now() }); continue; }
      if (Date.now() - s.since < 2500) continue;
    }
    settling.delete(copy.id);
    const done = mine.filter((a) => a.status === "done" && a.at > (last ? last.at : 0)).pop();
    await addVersion(root, copy, !last ? "Copy made" : done ? `Claude: ${done.instruction}` : "Edited by hand", sig);
  }
}

/** Restore: the copy's files back to one of its versions (itself kept as a new version, so it can be undone). */
export async function restoreVersion(root, id, n) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) throw oops("That copy is gone", 404);
  const target = (copy.versions || []).find((v) => v.n === Number(n));
  if (!target) throw oops("That version is gone", 404);
  // Whatever is there now is kept first, so nothing is lost.
  let sig = await signature(copy);
  if (((copy.versions || []).at(-1) || {}).sig !== sig) await addVersion(root, copy, "Edited by hand", sig);
  const now = (copy.versions || []).at(-1);
  const patch = path.join(os.tmpdir(), `ui-tweaks-restore-${copy.id}.patch`);
  await fs.writeFile(patch, await gitRaw(copy.dir, ["diff", "--binary", now.sha, target.sha]));
  const applied = await git(copy.dir, ["apply", "--binary", "--whitespace=nowarn", patch]);
  await fs.rm(patch, { force: true });
  if (!applied.ok) throw oops(`Couldn't restore it: ${applied.err}`, 500);
  sig = await signature(copy);
  await addVersion(root, copy, `Restored: ${target.label}`, sig);
  return { ok: true };
}

async function dropVersions(root, copy) {
  const refs = (await git(root, ["for-each-ref", "--format=%(refname)", `refs/tweak-versions/${copy.slug}/`])).out.split("\n").filter(Boolean);
  for (const ref of refs) await git(root, ["update-ref", "-d", ref]);
}

/** What the copy changed, file by file, as unified diffs against where it started (for the Code tab). */
/** What one version changed: the diff from the version before it (or from where the copy started). */
export async function versionDiff(root, id, n) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) throw oops("That copy is gone", 404);
  const list = copy.versions || [];
  const i = list.findIndex((v) => v.n === Number(n));
  if (i < 0) throw oops("That version is gone", 404);
  const v = list[i], from = i > 0 ? list[i - 1].sha : null;
  // The first version is where the copy started (your app as it was, uncommitted changes included).
  if (!from || !existsSync(copy.dir)) return { n: v.n, label: v.label, at: v.at, files: [], start: i === 0 };
  const names = (await git(copy.dir, ["diff", "--name-only", from, v.sha, "--", ".", ...SKIP])).out.split("\n").filter(Boolean);
  const files = [];
  let budget = 400_000;
  for (const p of names.slice(0, 60)) {
    let patch = (await gitRaw(copy.dir, ["diff", from, v.sha, "--", p])).toString("utf8");
    const lines = patch.split("\n");
    const added = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const removed = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    const cut = patch.length > Math.min(60_000, budget);
    if (cut) patch = patch.slice(0, Math.max(0, Math.min(60_000, budget)));
    budget -= patch.length;
    files.push({ path: p, added, removed, patch, cut });
  }
  return { n: v.n, label: v.label, at: v.at, files, more: Math.max(0, names.length - 60) };
}

export async function copyDiff(root, id) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) throw oops("That copy is gone", 404);
  if (!existsSync(copy.dir) || !copy.base) return { files: [] };
  const paths = await changedPaths(copy, await status(copy.dir));
  const files = [];
  let budget = 400_000;
  for (const p of paths.slice(0, 60)) {
    let patch = "";
    if ((await gitRaw(copy.dir, ["ls-files", "--", p])).length) patch = (await gitRaw(copy.dir, ["diff", copy.base, "--", p])).toString("utf8");
    if (!patch) {
      // Not tracked (a new file, or one your project doesn't track): all of it, as added lines.
      const text = await fs.readFile(path.join(copy.dir, p), "utf8").catch(() => "");
      patch = "@@ new file @@\n" + text.split("\n").map((l) => "+" + l).join("\n");
    }
    const lines = patch.split("\n");
    const added = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const removed = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    const cut = patch.length > Math.min(60_000, budget);
    if (cut) patch = patch.slice(0, Math.max(0, Math.min(60_000, budget)));
    budget -= patch.length;
    files.push({ path: p, added, removed, patch, cut });
  }
  return { files, more: Math.max(0, paths.length - 60) };
}

/** Delete: the copy, its folder and its branch, with whatever was explored in it. */
export async function deleteCopy(root, id) {
  const copy = (await readCopies(root)).find((c) => c.id === id);
  if (!copy) return { ok: true };
  await putAway(root, copy);
  await git(root, ["branch", "-D", copy.branch]);
  return { ok: true };
}

/** For a copy's own dev server: which copy it is, from the project's list. */
export async function copyAt(mainRoot, dir) {
  return (await readCopies(mainRoot)).find((c) => path.resolve(c.dir) === path.resolve(dir)) || null;
}
