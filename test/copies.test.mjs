import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyCopy, undoApply, trackVersions, restoreVersion, copyDiff, changedPaths, createCopy, deleteCopy, isMachinery, listCopies, moveCopy, readCopies, slugify } from "../copies.mjs";
import { addAsk } from "../asks.mjs";
import { versionViteConfig } from "../versions.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A project with a commit, uncommitted edits to a tracked file, and an untracked file.
async function repo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "uit-copies-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@t");
  await fs.writeFile(path.join(root, "app.css"), "body { color: red; }\n");
  await fs.writeFile(path.join(root, "index.html"), "<h1>Hi</h1>\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "first");
  await fs.writeFile(path.join(root, "app.css"), "body { color: blue; }\n"); // uncommitted
  await fs.writeFile(path.join(root, "notes.md"), "draft\n"); // untracked
  return root;
}
// Made (the dev server then fails: it isn't a Vite project, which is fine here).
async function made(root, copy) {
  for (let i = 0; i < 100; i++) {
    const c = (await readCopies(root)).find((x) => x.id === copy.id);
    if (c && c.base) return c;
    await sleep(100);
  }
  throw new Error("copy never finished");
}
const cleanup = async (root) => {
  for (const c of await readCopies(root)) await deleteCopy(root, c.id);
  await fs.rm(root, { recursive: true, force: true });
};

test("names make branch-safe slugs; the copy's machinery is never committed", () => {
  assert.equal(slugify("Home · QR card copy!"), "home-qr-card-copy");
  assert.equal(slugify(""), "copy");
  for (const p of ["vite.ui-tweaks-version.config.mjs", "node_modules", "node_modules/x/y.js", ".ui-tweaks/canvas.json", ".env.local"]) assert.ok(isMachinery(p), p);
  assert.ok(!isMachinery("src/App.tsx"));
});

test("a copy's Vite config runs the kit, sending its asks to the project", () => {
  const text = versionViteConfig({ userConfig: "vite.config.ts", port: 7001, mainRoot: "/work/app", kit: "/kit/vite-plugin.mjs" });
  assert.match(text, /import kitPlugin from "\/kit\/vite-plugin\.mjs"/);
  assert.match(text, /copyOf: "\/work\/app"/);
  assert.doesNotMatch(text, /ui-tweaks:version-mirror/);
});

test("untracked files the copy didn't touch aren't changes; renames count their new path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "uit-cp-"));
  await fs.writeFile(path.join(dir, "kept.md"), "x");
  const st = await fs.stat(path.join(dir, "kept.md"));
  const copy = { dir, untracked: { "kept.md": [st.size, Math.round(st.mtimeMs)] } };
  const porcelain = [" M src/a.css", "?? kept.md", "?? new.md", "R  src/new.tsx", "src/old.tsx", "?? node_modules", ""].join("\0");
  assert.deepEqual(await changedPaths(copy, porcelain), ["src/a.css", "new.md", "src/new.tsx"]);
  await fs.rm(dir, { recursive: true, force: true });
});

test("Duplicate: a worktree on tweak/<name> with your uncommitted work; Apply puts what the copy changed into your app, Undo takes it out", async () => {
  const root = await repo();
  try {
    const started = await createCopy(root, { name: "Home copy", url: "/home", device: "i16", from: "a1", x: 400, y: 0 });
    assert.equal(started.branch, "tweak/home-copy");
    assert.equal(started.path, "/home");
    const copy = await made(root, started);
    assert.ok(!copy.dir.startsWith(root));
    // Your uncommitted edit is the branch's first commit; the untracked file is copied, untracked.
    assert.equal(await fs.readFile(path.join(copy.dir, "app.css"), "utf8"), "body { color: blue; }\n");
    assert.equal(await fs.readFile(path.join(copy.dir, "notes.md"), "utf8"), "draft\n");
    assert.equal(git(copy.dir, "log", "-1", "--format=%s").trim(), "Canvas copy: start from your uncommitted changes");
    assert.ok(copy.carried);
    // The project's checkout is as it was.
    assert.equal(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    assert.match(git(root, "status", "--porcelain"), /M app\.css/);

    const [listed] = await listCopies(root);
    assert.equal(listed.changed, 0);
    await moveCopy(root, copy.id, { x: 800, y: 64 });
    assert.equal((await readCopies(root))[0].x, 800);

    // An ask from the copy runs in the copy; an unknown folder is refused.
    const ask = await addAsk(root, { kind: "edit", instruction: "bigger title", dir: copy.dir });
    assert.equal(ask.dir, copy.dir);
    assert.equal(ask.branch, "tweak/home-copy");
    await assert.rejects(addAsk(root, { kind: "edit", instruction: "x", dir: "/tmp/elsewhere" }), /gone/);

    await assert.rejects(applyCopy(root, copy.id), /Nothing has changed/);
    await fs.writeFile(path.join(copy.dir, "index.html"), "<h1>Hello</h1>\n");
    await fs.writeFile(path.join(copy.dir, "notes.md"), "draft, redesigned\n"); // untracked in the project
    await fs.writeFile(path.join(copy.dir, "vite.ui-tweaks-version.config.mjs"), "// machinery");
    assert.equal((await listCopies(root))[0].changed, 2);
    const out = await applyCopy(root, copy.id, { message: "Bigger hello" });
    assert.deepEqual(out.files.sort(), ["index.html", "notes.md"]);
    // Your app has the design (uncommitted), and keeps your own uncommitted work.
    assert.equal(await fs.readFile(path.join(root, "index.html"), "utf8"), "<h1>Hello</h1>\n");
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "draft, redesigned\n");
    assert.equal(await fs.readFile(path.join(root, "app.css"), "utf8"), "body { color: blue; }\n");
    assert.equal(out.branch, "tweak/home-copy");
    // The branch: your work, then the design. The copy is put away; the branch stays.
    assert.equal(git(root, "log", "-2", "--format=%s", "tweak/home-copy").trim(), "Bigger hello\nCanvas copy: start from your uncommitted changes");
    assert.deepEqual(git(root, "show", "--name-only", "--format=", "tweak/home-copy").trim().split("\n").sort(), ["index.html", "notes.md"]);
    assert.ok(!existsSync(copy.dir));
    assert.deepEqual(await readCopies(root), []);
    assert.equal(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    // Undo: your app as it was before Apply; the branch stays.
    await undoApply(root, out.undo);
    assert.equal(await fs.readFile(path.join(root, "index.html"), "utf8"), "<h1>Hi</h1>\n");
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "draft\n");
    assert.equal(await fs.readFile(path.join(root, "app.css"), "utf8"), "body { color: blue; }\n");
    await assert.rejects(undoApply(root, out.undo), /nothing to undo/);
    assert.match(git(root, "branch", "--list", "tweak/home-copy"), /tweak\/home-copy/);
  } finally {
    await cleanup(root);
  }
});

test("Apply is refused, changing nothing, when your app changed in the same place since the copy", async () => {
  const root = await repo();
  try {
    const copy = await made(root, await createCopy(root, { name: "Clash" }));
    await fs.writeFile(path.join(copy.dir, "index.html"), "<h1>From the copy</h1>\n");
    await fs.writeFile(path.join(root, "index.html"), "<h1>From you</h1>\n");
    await assert.rejects(applyCopy(root, copy.id), /changed in the same places/);
    assert.equal(await fs.readFile(path.join(root, "index.html"), "utf8"), "<h1>From you</h1>\n");
    assert.equal((await readCopies(root)).length, 1); // the copy is still there
  } finally {
    await cleanup(root);
  }
});

test("Code: the copy's changes as diffs, edited and new files", async () => {
  const root = await repo();
  try {
    const copy = await made(root, await createCopy(root, { name: "Diff" }));
    assert.deepEqual((await copyDiff(root, copy.id)).files, []);
    await fs.writeFile(path.join(copy.dir, "index.html"), "<h1>Changed</h1>\n");
    await fs.writeFile(path.join(copy.dir, "new.css"), "h1 { color: red }\n");
    const { files } = await copyDiff(root, copy.id);
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ["index.html", "new.css"]);
    assert.equal(byPath["index.html"].added, 1);
    assert.equal(byPath["index.html"].removed, 1);
    assert.match(byPath["index.html"].patch, /\+<h1>Changed<\/h1>/);
    assert.ok(byPath["new.css"].added >= 1);
  } finally {
    await cleanup(root);
  }
});

test("Versions: a copy's changes are kept as it goes, and any can be restored (the restore is a version too)", async () => {
  const root = await repo();
  try {
    const copy = await made(root, await createCopy(root, { name: "Versions" }));
    await trackVersions(root);
    let [c] = await readCopies(root);
    assert.deepEqual(c.versions.map((v) => v.label), ["Copy made"]);
    await fs.writeFile(path.join(copy.dir, "index.html"), "<h1>Two</h1>\n");
    await trackVersions(root); // seen changing
    await trackVersions(root, [{ dir: copy.dir, status: "running" }]); // Claude at work: no version yet
    await sleep(2600);
    await trackVersions(root, [{ dir: copy.dir, status: "done", instruction: "Say two", at: Date.now() }]);
    [c] = await readCopies(root);
    assert.deepEqual(c.versions.map((v) => v.label), ["Copy made", "Claude: Say two"]);
    const branchHead = git(root, "rev-parse", "tweak/versions").trim();
    await restoreVersion(root, copy.id, 1);
    assert.equal(await fs.readFile(path.join(copy.dir, "index.html"), "utf8"), "<h1>Hi</h1>\n");
    [c] = await readCopies(root);
    assert.equal(c.versions.at(-1).label, "Restored: Copy made");
    assert.equal(git(root, "rev-parse", "tweak/versions").trim(), branchHead); // the branch didn't move
    assert.ok(git(root, "for-each-ref", "refs/tweak-versions/versions/").trim());
    await deleteCopy(root, copy.id);
    assert.equal(git(root, "for-each-ref", "refs/tweak-versions/versions/").trim(), "");
  } finally {
    await cleanup(root);
  }
});

test("Delete drops the copy, its folder and its branch", async () => {
  const root = await repo();
  try {
    const copy = await made(root, await createCopy(root, { name: "Throwaway" }));
    assert.match(git(root, "branch", "--list", "tweak/throwaway"), /tweak\/throwaway/);
    // A second copy with the same name gets its own branch.
    const second = await made(root, await createCopy(root, { name: "Throwaway" }));
    assert.equal(second.branch, "tweak/throwaway-2");
    await deleteCopy(root, copy.id);
    assert.ok(!existsSync(copy.dir));
    assert.equal(git(root, "branch", "--list", "tweak/throwaway").trim(), "");
    assert.equal((await readCopies(root)).length, 1);
  } finally {
    await cleanup(root);
  }
});
