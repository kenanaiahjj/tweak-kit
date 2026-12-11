# Tweak Kit guide

- [Requirements](#requirements)
- [1. Install the Claude Code mod](#1-install-the-claude-code-mod)
- [2. Hook up a project](#2-hook-up-a-project)
- [3. Use it](#3-use-it)
- [How tweaks get applied](#how-tweaks-get-applied)
- [Undo](#undo)
- [Files it creates](#files-it-creates)
- [Setting it up for a team](#setting-it-up-for-a-team)
- [Updating](#updating)
- [Uninstalling](#uninstalling)
- [Troubleshooting](#troubleshooting)
- [Working on the kit itself](#working-on-the-kit-itself)

## Requirements

- **Claude Code 2.1.275 or later**, for the mod (it uses Claude Code's plugin hooks).
- **Node 18 or later** in the project. Plain-HTML live reload on Linux needs Node 20+.
- **Haiku access** on your Claude account, for the tweaks that need a model.
- **Chrome or another regular browser** if you want to pop the panel out into its own window. Claude Code's built-in browser blocks pop-ups; the panel works there, just not popped out.

## 1. Install the Claude Code mod

Once per person. In a terminal (`/plugin` isn't available in the desktop app's Code tab):

```bash
claude plugin marketplace add kenanaiahjj/tweak-kit
claude plugin install ui-tweaks@ui-tweak-kit
```

`ui-tweak-kit` is the marketplace's name and `ui-tweaks` the plugin; the install defaults to user scope, so it loads in every project. If you added the marketplace earlier from `lmfventures/tweak-kit`, remove it first with `claude plugin marketplace remove ui-tweak-kit`.

From then on it loads in every Claude Code session, including ones the desktop app starts. Check it with:

```bash
claude plugin list
```

It does nothing in a project until tweaks arrive there, so it's safe to leave on.

## 2. Hook up a project

**Without installing anything: the standalone studio.** If you'd rather not add the kit to a project (or it's someone else's project, or a framework the kit doesn't set up), run the studio on its own:

```bash
npx github:kenanaiahjj/tweak-kit studio [app address] [--root <project folder>] [--port 5600]
```

**From Claude Code: `/studio`.** The ui-tweaks mod's `/studio` command opens the studio for the session's project without a terminal. If the project has the kit installed and its dev server is running, that server's studio opens. Otherwise the mod starts the standalone studio for the session's folder (the project's installed kit, or the latest from GitHub via npx) and opens its start page; `/studio http://localhost:5173` connects it to that dev server and opens the studio straight away. In the desktop app Claude opens it in its browser pane; in a terminal it opens in your browser. The studio started this way runs as long as the Claude Code session.

From a terminal: open `http://localhost:5600`, give it your dev server's address and the project folder, and press **Open studio**; **Start its dev server** runs the project's `dev` script instead and picks up the address it prints. Recent projects are listed for next time (`~/.ui-tweaks/studio.json`), and `/__ui-tweaks/connect` switches to another app.

The studio is a proxy in front of your dev server: pages come through it with the panel added (unless the project already loads it), hot reload's websocket is passed through, and the kit's own routes (`/__ui-tweaks/…`) are answered by the studio, writing to the project folder you gave it. So it works with Vite, Next.js, Remix, Astro, a Rails or Django app, anything that serves HTML. For React apps on Vite it also keeps React 19's element sources, as the Vite plugin does, so exact source lines work. Two things to know: the app runs at the studio's address, so anything tied to its own origin (an OAuth redirect URL, a cookie set for a specific port) may need the app's direct address; and the panel's Content-Security-Policy header is dropped in the proxied pages so the panel can load.

**Installing it in the project.** The quickest way, in the project folder:

```bash
npx github:kenanaiahjj/tweak-kit init
```

It detects Vite, Next.js or plain HTML and the package manager, installs the kit, adds `uiTweaks()` to a Vite config (or a `tweaks` sidecar script elsewhere), and installs the Claude Code mod (`--no-mod` skips that, `--no-install` skips the package). It changes nothing it doesn't recognise: a config it can't safely edit gets printed instructions instead. The rest of this section is the manual setup.

**React versions.** With the Vite plugin, the kit wraps React's development JSX runtime to remember where each element is written (file and line). React 18 did this itself; React 19 no longer does, so without it source-aware features (direct edits to JSX, text edits, moving and inserting, component props) would fall back to Haiku searching. It also corrects line numbers that some setups shift (e.g. `@vitejs/plugin-react` 4 adds a Fast Refresh header before compiling JSX). Nothing is added to your DOM. Turn it off with `uiTweaks({ sources: false })`.

Install the kit as a dev dependency:

```bash
npm i -D github:kenanaiahjj/tweak-kit
```

The package is named `ui-tweak-kit`. It only runs in development; production builds never include it. Then pick your setup.

### Vite (React, Vue, Svelte, plain)

```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev-only overlay; skipped if the kit isn't installed.
const uiTweaks = await import("ui-tweak-kit/vite").then((k) => k.default()).catch(() => null);

export default defineConfig({
  plugins: [react(), uiTweaks],
});
```

The `.catch(() => null)` keeps the config working for anyone who hasn't installed the kit. The plugin:
- injects the overlay into `index.html` during `vite dev` only
- adds the `/__ui-tweaks` endpoints to the dev server
- tells Vite not to watch `.ui-tweaks/`

### Plain HTML / CSS

Serve the site folder through the kit's static server. It injects the overlay and reloads the page when files change:

```bash
npx ui-tweaks-serve path/to/site --port 5500
```

Then open http://localhost:5500.

### Next.js, or any other dev server

Run the kit as a sidecar next to your dev server, from the project root:

```bash
npx ui-tweaks-serve . --api-only --port 5599
```

Then load the overlay from it in development only. For the Next.js App Router:

```tsx
// app/layout.tsx
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        {process.env.NODE_ENV === "development" && (
          <script
            src="http://localhost:5599/__ui-tweaks/overlay.js"
            data-api="http://localhost:5599"
            data-root={process.cwd()}
            defer
          />
        )}
      </body>
    </html>
  );
}
```

The same script tag works for any other dev server:
- `data-api` is where the sidecar listens.
- `data-root` is the project's absolute path, used to turn file paths into project-relative ones.

React 19 (and so Next 15+) no longer exposes JSX line numbers in development. On those projects, copy changes and shared-rule overrides need the JSX line, so they go to Haiku instead of being applied directly. Edits to rules only one element uses are still applied directly.

### Keep `.ui-tweaks/` out of git

Nothing to do: the kit writes a `.gitignore` inside `.ui-tweaks/` that ignores everything but the studio's screens (`canvas.json`) and the flow map (`flows.json`), which are meant to be shared with the team.

## 3. Use it

1. Start your dev server and open the app. Claude Code's built-in browser pane is a good place for it.
2. Open a Claude Code session **in the project folder**. The mod watches the folder the session is in.
3. Click **Tweak** (bottom right of the page), or press **Alt+T**.

### The studio (the default)

**Tweak** opens the studio at `/__ui-tweaks/studio`, on the **canvas**: every screen of your app, with your copies and explorations beside them. **Double-click a screen** (or select it and press Enter) to open it at its real size on a real device, with the panel docked on the right; **‹ Canvas** in the toolbar (or Esc) goes back. An open screen is not a picture: it is your running app, framed at one URL (screen and state) and device. Change the code and it updates.

**Copies: explore a screen in a real copy of your app**
- **Duplicate** (under a screen on the canvas, or in the toolbar when a screen is open), or **Option-drag** (or ⌘-drag) a screen and let go where you want the copy, makes a real copy of the app: its own git branch, `tweak/<name>`, checked out in a worktree outside your project (`~/.cache/ui-tweak-kit/worktrees`) with your uncommitted work carried over, and its own dev server running the kit. It appears on the canvas (beside the screen, or where you dropped it), live, outlined in green with a **Copy** tag and its branch. The screen it came from turns live too (**● Live**): it's your app as it is, so you watch it change when you apply. Your checkout, branch and files are never touched.
- **Select a frame** (a screen or a copy) with a click: a small bar appears under it and the **panel on the right edge** shows it. For a copy: **Play** (use it right there; double-click does the same), **Edit**, **Compare**, **Ask Claude**, its **Versions**, and **✎ files changed · Delete · Apply to app**. For a screen: **Open**, **Duplicate** and **Ask Claude**. Double-click a copy's name to rename it (the branch keeps its name). Copies are listed at the top of **☰**, above your screens.
- **Ask Claude** (⌘↵ with a frame selected): on a copy, Claude changes the copy and you watch it live; on a screen, a copy is made first and Claude changes that, so your app only changes when you apply.
- **Edit** opens the copy's design tools over the canvas: the canvas stays visible around the screen, **Design** mode is on (click a layer; **Play** uses the app) and the design panel sits on the right edge. **Build** writes your edits into the copy's files (what can't be written directly goes to Claude, again in the copy). **Done**, Esc or a click beside the screen goes back.
- **Compare** swipes between your live app and the copy in the copy's frame: drag the handle. Esc or Compare again ends it.
- **Versions**: every change to a copy is kept, whether Claude made it or you did (once the files settle and Claude has finished), newest first, marked **Now**. **Restore** brings any back; what was there is kept as a version too, so a restore can be undone. Versions are snapshots that don't move the copy's branch, and they go when the copy is applied or deleted.
- **Code** (the tab beside **Design** in a copy's panel): what the copy changed, file by file, as diffs against where it started: exactly what Apply puts into your app.
- **Right-click** a frame for its menu (Ask Claude, Play/Open, Edit, Compare, Duplicate, Show the code, Rename, Apply, Delete), or the canvas for New concept, Refresh pictures, zoom and the shortcuts.
- **Shortcuts** (press **?** for the list): ⇧1 fit, ⇧2 zoom to the selection, ⇧0 100%, N / ⇧N next and previous frame, ↵ play a copy or open a screen, E edit a copy, ⌘D duplicate a screen, ⌘↵ ask Claude, ⇧⌘Y versions, Esc to stop playing or deselect.
- **Light and dark**: the studio and the design panel follow your system's (or Claude's) light or dark setting.
- **The canvas, laid out like Dessn**: no top bar. On the left, your project, **Search** (⌘K) and the **Library** (Components, Tokens, Text, Check all) above your copies and screens. On the right, a panel for whatever is selected, with the zoom at its top; with nothing selected it's the canvas itself: its **colour** (follows light/dark, or pick one), **Add frame…** (a page by its address, A), Add all routes, Find screens, New concept, Refresh pictures. At the bottom, the tools: **Select (V)**, **Hand (H)**, Add frame, New concept, shortcuts. **F** shows the selected frame full screen, **⌘\\** hides the panels.
- **Smart guides**: drag a frame and it snaps to other frames' edges and centres when close, with pink lines across every frame it lines up with (as in Dessn and Figma); away from them it keeps to the 8px grid. While you drag, red measurements show the gap to the nearest frame on each side. It also snaps to **equal spacing**: the same gap on both sides, or a gap already used between other frames (that one is measured too). Sections, text and images snap and measure the same way. Hold ⌃ while dragging to skip snapping.
- **On the board**, like Dessn: **Text (T)**, click to place it and type; **Section (⇧S)**, drag out a labelled area (double-click its name to rename; drag it and the frames inside move too; drag its corner to resize); **Arrow (⇧L)**, drag from one frame to another. Select any of them and press ⌫ to delete (with Undo). They're kept in `.ui-tweaks/canvas.json`.
- **Select several**: drag a box on empty canvas (pan with Space-drag, H or the trackpad), ⇧-click to add or remove one, ⌘A for all. Drag any of them by its name to move them together; the panel can line them up **in a row** or **in a column**, **wrap them in a section**, or **Delete** them.
- **Images (I)**: pick one, paste it, or drop files on the canvas for references and moodboards. Saved in `.ui-tweaks/board/`; drag the corner to resize (keeps proportions).
- **A selected screen's panel** has **⑂ Compare versions…** (opens it beside another branch or commit, side by side; also on right-click), **Frame** (device and X/Y) and **Export** (Copy as PNG ⇧⌘C, Export PNG @2×).
- **Inspect (⇧D)**, Dessn's Dev Mode: hover any screen on the canvas to see a layer's size, padding (green) and margin (orange). Click a layer to pin it: the panel lists its layout, typography, fill, border and effects (click a value to copy it) and its CSS. Hover another layer to measure the distance to it. Esc unpins, ⇧D again leaves. Copies run on their own server, so measure those inside the copy (Edit, then hold ⌥).
- **Select (E)**, as in Dessn: with a screen selected, press E (or Select in its panel) and click the parts you mean; they're numbered on the screen and listed above Ask Claude (× drops one). Your prompt goes to Claude with each part described (element, text, where it sits, its size, and its source file when the screen is live). Esc leaves Select; Esc again clears the parts.
- **Play a screen (↵)**, or Play in its panel or right-click menu: the screen runs right on the canvas, as in Dessn. A bar above it has **Extract state** (what it shows now becomes a new frame, in a row below everything), **Record flow** (each tap or page change becomes the next frame, joined by arrows; Stop recording puts them in a "Flow" section) and ↻ to start over. Esc, Done or clicking elsewhere stops. Double-click still opens a screen.
- **Frame bar**: select a screen and a bar appears above the tool bar, as in Dessn: **Play**, **Select**, **Extract ▾** (Extract current state · Record flow) and **Ask Claude**.
- **Find text in frames (⌘F)**: the search also finds words inside every screen; matching rows show the words in context, other frames dim on the canvas, ↑ ↓ step through the matches, Esc clears.
- **More prompts**: besides 3 variants / All the states / Review and fix, there's **Map the flow**, and **More…** opens a grouped list (Explore, States and edge cases, Polish, Organise). They fill the Ask box; you send.
- **Full screen (F)**: the selected screen alone, centred, the rest dimmed. ‹ › or ← → step through its saved states: the flow it's in (frames joined by arrows), else the screens sharing its name ("Wallet · …"), else every screen. Play from the bar; Esc leaves and keeps it selected.
- **Frame menu, Dessn's order**: Ask Claude, **Copy prompt for Claude Code** (the screen's name and address, plus any parts you've selected, ready for a session of your own), Play, Full screen, Open, Duplicate, Copy as PNG, **Copy link** (opens the studio on that frame), **More ›** (zoom, compare versions, export, page address, lock, front/back), Delete.
- **Threads** (sidebar, as in Dessn): every request you've sent Claude, newest first, with a dot for its state (blue pulsing while Claude works, green done, red didn't finish); it refreshes while one is working, rows say queued or working, and a notice tells you when Claude finishes (Show opens the card). A queued request has **Cancel**; one Claude has already started can only be stopped in the Claude Code session running it, and the card says so. Click one for its card: what you asked, what Claude did (its summary, the variations it made, the files it changed), **Go to** the screen or copy it was about, and **Copy request**.
- **New thread** (the **+** beside Threads, ⌘↵ with nothing selected, or right-click the canvas): ask Claude about the whole project instead of one frame, as in Dessn. The selected screen or copy comes along as a chip; type **@** to point at other screens (↑/↓ and ↵ to pick). ↵ sends, ⇧↵ adds a line. With a copy attached, Claude works in that copy; otherwise in your app. The thread opens under Threads.
- **See all versions (⇧⌘Y)**, or See all beside a copy's Versions: every version of the copy, newest first, each with exactly what it changed as code (from the version before), and **Restore this version** (what's there now is kept as a version too).
- **Undo on the canvas**: ⌘Z / ⇧⌘Z undo and redo moves, adds, deletes, sections, text and arrows (not pictures, and not changes Claude makes). ⌘0 zooms to 100%.
- **Lock** a frame (⇧⌘L or right-click) so it can't be moved or deleted; **]** / **[** bring it to the front or send it to the back.
- **Ask Claude** has starting points under the box (3 variants, All the states, Review and fix): they fill in the prompt, you send it.
- **Delete a screen** (⌫, or right-click › Delete): it goes to **Recently deleted** (right-click the canvas) for 30 days, with Undo right away.
- **Edits are connected, as in code**: in the simple panel an edit goes to the component or the shared style, not one element. The panel says so under the layer name (**◇ Edits all 3 on this screen**), the preview changes every instance at once, and Build writes it once, into the shared rule or the component's own JSX, using the project's tokens. **Just this one** makes it an override for that element only.
- **The design panel** is simple by default, like a design tool: the selected layer's name (Heading, Button, Text…, with its component beside it), then **Size, Layout, Padding, Typography, Fill, Border & radius, Shadow, Appearance** (Position only when it isn't in the flow; empty sections fold to a ＋); an **Ask Claude** box pinned at the bottom (⌘↵); and **✎ edits · Discard all · Build**. **All tools** in its header brings back everything else (layers, hover/active/focus states, copy as code, tokens, motion, where a change applies, history and Check).
- **Apply** puts what changed in the copy into your app: your files change (uncommitted, to review and commit as usual) and the live screen updates. It's also committed to the copy's branch, and the copy is put away. **Undo** in the message takes it back out, as long as you haven't changed those files since. If your app changed in the same places since the copy was made, Apply refuses and changes nothing; the copy stays. Files that aren't in git in your project are copied across as they are. **Delete** removes the copy and its branch.
- Copies are Vite projects for now. A few run at a time (each is a dev server): starting a fourth pauses the one used longest ago, and after you restart your dev server the newest ones start again on their own (the others have **Start**). Changes to a copy stay out of your History until you apply it. The list is kept in `.ui-tweaks/copies.json` (this machine's, not in git).

**Screens**
- **‹ ›** (or ←/→) step through your screens; the dropdown jumps to one. A screen loads the first time you open it and stays loaded, so switching back is instant.
- **☰** lists the app's routes, found in its files: Next.js (app and pages routers), SvelteKit, Nuxt, Remix and React Router (flat routes and `routes.ts`), TanStack Router, Astro, plain HTML, and route paths written in code (React Router, Vue Router and the like), nested ones joined to their parents. Click one to add a screen for it; **Add all** adds every route that isn't a screen yet. A route with parameters (`/users/:id`, `/blog/[slug]`) asks for a value first.
- **✨ Find screens with Claude** is for apps that switch screens without URLs: Claude adds a small development-only `?screen=` / `?fixture=` hook (see the dev hook below) and writes the screens into `canvas.json`, so they appear in the list. It runs through Ask Claude, so keep a Claude Code session with the mod open.
- The device menu and **⟲** (rotate) apply to the screen in view. The **width slider** resizes it live to watch the layout respond; its ticks are your project's breakpoints, and picking a device resets it.
- The screen sits on a canvas you can zoom: a screen bigger than the space (a 1920 × 1080 desktop, say) opens fitted to it, smaller ones at 100%. Pinch or ⌘-scroll zooms around the pointer, scroll or drag the background pans, and **−** / **+** / **Fit** / **1:1** in the toolbar (or ⌘− / ⌘= / ⇧1 / ⇧0) do the same from the keyboard. The app always lays out at the screen's real size; zoom only changes how big it's drawn. Each screen remembers its zoom until you change its size.
- **▦** shows every screen at a glance: a sketch of each one you've opened (drawn from its page, so web fonts and images may be missing), with its size and URL; click one to open it. Scroll or drag to see a device bigger than the space.
- Tweaks belong to the screen they were made on, identified by its path, query and #hash, and only preview there. The panel notes unsent changes on other screens; open a screen to see and send its changes.
- Devices (CSS px): iPhone Duo open (890 × 626) and folded (466 × 678), 18/17/16 Pro Max (440 × 956), Air (420 × 912), 18 Pro · 17 Pro · 17 (402 × 874), 16 · 15 (393 × 852), 17e · 14 · 13 (390 × 844), 16 Plus · 15 Plus (430 × 932), 13 mini (375 × 812), SE (375 × 667); iPad mini, Air 11″, Pro 11″, Pro 13″, classic; Pixel, Galaxy Z Fold 5 folded; Laptop, MacBook Air 13″, 1440 × 900, 1920 × 1080.
- Frames show the app edge to edge (no simulated status bar or notch, so nothing clips the app's header); the iPhone Duo draws its fold line. **Guides** draws columns (Auto picks 4 on phones, 8 on tablets, 12 on desktops; or choose 4, 8 or 12) and a baseline grid (a line every 4 or 8px, to check spacing and type sit on that rhythm); hold **\\** in the app to see the screen without your previews; **📷** (on hold: hidden for now, along with the Review page) copies a picture of it to the clipboard, ready to paste into Slack, a doc or a deck (Shift-click also saves a PNG). Chrome asks which tab to capture each time; pick this one.

**Versions: another branch side by side**
- **The canvas** (the studio's home; **‹ Canvas** or Esc from a screen) shows every screen at once as a picture: a static snapshot of each, taken in the background the first time (and again with **Refresh pictures**), so dozens stay fast. Pan with two fingers or by dragging, pinch or ⌘-scroll to zoom, **Fit** (⇧1) to see everything, and drag a card by its name to move it. **Double-click a screen** (or select it and press Enter) to work on it live. On the canvas the toolbar keeps only what works there, and the panel steps aside until you open a screen; in **☰** a click flies to a screen's card and a double-click opens it.
  - **What's in your code and what isn't.** Your app's screens are plain cards. Explorations have a violet outline, an **Exploration** tag and a **Not in your code** badge; far out they're tinted violet. Once you **Build it** or **Use** one, its badge says **Sent to code**. The canvas bar has the legend.
  - **Pin explorations.** On the Explore board, **Pin** puts a variation on the canvas beside the screen it came from, with a line back to it. On the canvas it has **Build it** (a layout or state: Claude builds it in the component) or **Use** (style changes: they go on the real screen as tweaks), **More like this** (two more that push it further, branching off it), and **Remove** (Delete also removes the selected one, with what branched off it).
  - **New concept** (canvas bar) is for a feature your app doesn't have yet: describe it, pick the screen it should look like and the one it's reached from, and Claude designs two directions as full screens in your app's own markup, classes and tokens. They land as **Concept · New screen** cards, marked **Not in your code**, with a dashed arrow from the screen they're reached from. **More like this** branches them; **Build it** has Claude build the real screen (route or screen state, component, the way in from the other screen) and add it to the canvas as a screen in code.
  - **Flow arrows.** Taps recorded for the flow map are drawn as arrows between the screens they connect, labelled with what was tapped.
  - The layout, pinned variations and pictures are kept in `.ui-tweaks/canvas.json` (in git); the pictures themselves are in `.ui-tweaks/snapshots/` (not in git), so a teammate's canvas takes its own pictures.
- **Widths** shows the screen you're editing with the same screen at phone (390), tablet (768) and laptop (1280) widths beside it, at their real sizes. They follow the screen as you navigate, and your edits preview on all of them, so you see at once whether a change holds up at every breakpoint. Widths and a version comparison take turns: turning one on hides the other.
- **Phone** opens the screen on your phone: scan the QR code (same Wi-Fi). If the dev server only listens on this computer it says so, and how to start it with `--host`.
- **Components** loads every screen and shows each of your React components as it appears there, its distinct looks side by side (a Storybook made from your screens). **Open** goes to the screen with it selected; **Paper** sends that look to Paper. Library components (icons, UI kits) are left out.
- **Text** lists every text on every screen in one table, one row per distinct text with the screens it's on. Edit any and **Send changes**: Claude changes them in the source (or in the data or translation file the text comes from) as one batch. **Fix typos with Claude** proofreads all of it: typos, grammar, inconsistent terms and capitalisation.
- **Flow map** (in **▦**): every tap that took the app to another screen, recorded as you click through in Interact, drawn as screens with arrows labelled with what you tapped. A screen is its URL plus its main heading, so apps that switch screens in place get a card per screen. Click a card to open that screen. It's saved in `.ui-tweaks/flows.json` and kept in git, so the team sees the same map; **Clear the map** starts over.
- **⑂ Versions** lists your branches (local, then remote); pick one, or type a commit or tag, to show that version of the app next to the screen you're editing. Each screen has a badge on top saying which version it is: your checkout on the left in blue (**Editing**, noting uncommitted changes), the other branch on the right in amber (**Comparing · view only**), each with its commit, and each frame outlined in its colour.
- The other version runs from its own checkout (a git worktree in `~/.cache/ui-tweak-kit/worktrees`, outside your project), so your files, branch and uncommitted work are never touched, and nothing that scans your project sees a second copy of the code. It reuses your `node_modules` when the lockfile matches (opening takes seconds) and installs that version's dependencies when it doesn't; `.env` files are copied over. Then it starts that version's own dev server on a free port, with your project's Vite config as the branch has it. Vite, Next.js and plain HTML projects work.
- Both sides follow along: the same screen, device and width, and the other side copies your navigation and scrolling (the page, or a scrolling panel in the same place). Next.js projects follow the screen but not the scrolling. With the screens list open (☰), the other version gets its own on the right: the screens saved in that version, the ones Claude found in it, and its routes; **Find screens with Claude** there reads that version's code (without changing it) and lists its screens and states, named like yours. Picking one shows it on both sides when your version has it too, else on the right only ("only there"), until you move on the left; picking one on the left shows the same screen on the right, matched by address or, when it has another address there, by name, and screens the other version doesn't have are marked "only here". With uncommitted changes, the left side is labelled **Local** (your working copy, with the branch and commit it starts from). **Interact / Inspect** (C and V; in the toolbar): Interact (where the studio starts) lets you use both apps, to compare how they behave; Inspect is the usual editing, where clicks pick elements. With **⇆ Mirror clicks** on (the default), your clicks and typing on the left are repeated on the right, so both walk through the same flow: it finds the same element in the same place, or a control with the same text if the layout moved, and tells you when the other version has nothing to match. Turn it off to click through each side on its own. **⟲ Match** reloads both sides at the screen's own starting state (its URL, `?fixture=` and `?screen=`): use it when an app that switches screens without changing the URL has drifted apart on the two sides. Find screens also asks Claude to keep `?screen=` in the URL as you move around in development, so the other side can follow.
- The canvas fits both, and zooming and panning move them together. **📷** captures both in one image, side by side on a light background under their labels, and copies it, so a paste shows exactly what changed. It captures at the fitted size, so make the window bigger for a sharper picture.
- **Close the comparison** in the same menu stops the other dev server (the checkout stays, so opening that branch again is quick). The other server also stops with yours, and the studio reopens the comparison when you come back.


**`canvas.json`: your screens are part of your project.** The list lives in `.ui-tweaks/canvas.json`, the one file in `.ui-tweaks/` that git sees, so you can commit and share it:

```json
{
  "artboards": [
    { "id": "a1", "name": "Welcome", "device": "i16", "url": "/?fixture=new", "x": 0, "y": 0 },
    { "id": "a7", "name": "Wallet · verified", "device": "i16", "url": "/?fixture=verified", "x": 960, "y": 1000 }
  ],
  "notes": [],
  "arrows": []
}
```

The studio saves it as you change screens, and picks up changes made to it elsewhere within a couple of seconds, so you can ask Claude to "add screens for the empty and error states" and watch them appear. (`x`/`y` are left over from the old canvas view and are ignored.)

**Screens and states: the dev hook.** Apps with URLs (Next.js, React Router) need nothing: an artboard's URL is the route. Apps that switch screens or data in memory need a small **dev-only** hook so each screen can open a screen in a known state; ask Claude to add one. The convention:
- `?screen=<name>` opens a screen.
- `?fixture=<name>` loads a named, made-up data state (new user, verified, error…) **instead of** the saved one, and never writes it back, so screens don't overwrite your real dev data or each other.
- Both are ignored outside development.

Example (OneQR): `src/dev-fixtures.ts` defines the fixtures `new`, `unverified`, `pending`, `verified`, `rejected` and `family`; `main.tsx` reads them in `loadState()` and skips saving while one is active.

With the `--api-only` sidecar (Next.js and others, a different origin), **Tweak** opens the panel on the page instead of the studio.

Everything below works the same in the studio or on the page.

### Explore: variations on a board

Select an element, optionally type a direction in **Ask Claude** ("bolder", "more compact"), and press **Explore** (in the studio; outside it the button is **3 variations** and previews them in place). The canvas makes way for the **Explore board**: the element as it is now, then each variation Claude proposes, side by side. Each card shows the screen exactly as it was when you pressed Explore (a snapshot the panel takes and the dev server keeps in `.ui-tweaks/snapshots/`, so screens reached by clicking around work too), with the variation's styles on the element, cropped to it, so you see it in context, real fonts and all.

- **More like this** on a card asks for more that push that one further (from the card's values, edited or not); **More variations** on the original (or the box at the top, with a new direction) asks for more from scratch. New cards appear as they come in; a spinning card means Claude is still sketching.
- **Edit** on a card lists the variation's values (property, and the child it targets): change one (colour values get a swatch) or drop it with ✕, and the card redraws. Use on screen, More like this and On screen then use the edited values; **Keep as a new variation** adds the edited one to the board beside the original.
- **On screen** shows the whole screen with that variation on it, the element outlined, scaled to fit the board (scroll it like the app). **Back to variations** (or Esc) returns.
- **Use on screen** puts that variation on the real screen as ordinary tweaks and closes the board: send them as usual (or they apply right away in instant mode), and undo works as for any tweak.
- **How many:** two variations a batch, unless your direction asks for another number ("give me 4", "just one"; four at most).
- **References:** **＋ Reference** under Ask Claude (or paste an image into the box, or drop one on it) attaches pictures of the look you want; the board's header has its own **＋ Reference** for the next batch. They're saved in `.ui-tweaks/refs/`, and Claude looks at each one before designing (for Do it too).
- **Design skills:** variations and Do it work from the design skills installed in Claude Code (in `~/.claude/skills` or `~/.agents/skills`, including ones from the ui-skills registry): Impeccable, Emil Kowalski's design engineering and Apple design. The **Skills** chips under Ask Claude (and in the Explore board's header) pick any of them; **Auto** lets Claude pick the one that fits the element and direction. Each variation applies one skill, shows it on its card, and says which principle it applied. The skills' files are copied into `.ui-tweaks/skills/` for the agents to read; they never run their scripts.
- **The whole screen:** with nothing selected, **Explore** works on the whole screen: Claude proposes other layouts for it (sections, grouping, order, density).
- **Nothing is thrown away.** Explorations are kept in your browser: Use on screen closes the board, and **✦ Explorations** in the toolbar lists them (element, screen, how many variations, which one you used) to reopen with every card, the used one marked **Used**. Exploring the same element on the same screen again adds to its board. **Forget these** clears the list.
- **States.** The **States** mode designs what the element is missing: Claude reads its component, sees which states it handles, and proposes the ones it lacks (empty, loading, error, invalid…) built from its own classes, with real copy and when each should show. **Build it** adds that state to the component, wired to its data.
- **Styles or layout.** A variation is either style changes (colour, spacing, type, shape, shadows) or a **Layout**: the element rebuilt, its content rearranged, regrouped or restructured (tagged **Layout** on its card). **Any · Styles · Layout** in the board's header says what the next batch may change; Any makes at least one layout unless the direction is about colour or type alone. A layout card's **Edit** shows its markup to change; **Build it** asks Claude to build it in the component for real (keeping its data, props and handlers), and Undo apply reverts that. Layout markup is cleaned of scripts, handlers and script URLs before it's shown.
- **Close** (or Esc) goes back to the screen.

### Selecting
- **C** Interact: clicks, scrolling and typing reach the app, to use it as it is. **V** (right beside it) Inspect: clicks select elements. The studio opens in Interact, so you can get to the screen you want first. In Interact, **⌘-click** (Ctrl-click) picks the element under the pointer without leaving Interact; holding ⌘ outlines what it would pick. The keys work in the studio, the panel and the app (not while you're typing in a field); the toolbar's Interact / Inspect switch and the panel's ⌖ button show which is on.

- **Click** an element on the page, or pick it in the **layers list** at the top of the panel. The list shows the element in context, so you can reach a button next to a heading. Hovering a row outlines it on the page.
- **V** turns picking off, so you can use the page normally (to get to another screen, for example). Press V again to resume.
- **Esc** deselects, then closes.

### Editing

**Colours.** Click any colour swatch for the panel's picker: a saturation and brightness square, hue and opacity sliders, hex and opacity fields, the eyedropper (Chrome and Edge), your recent colours and the project's colour tokens (picking a token writes `var(--name)`). Changes show live as you drag; the whole picking session is one undo step. You can still type a hex, `#hex 50%`, a colour name or `var(--token)` in the field.

**Gradients.** Fill switches between **Solid** and **Gradient** (a new gradient starts from the current colour, lighter to darker). Pick Linear, Radial or Conic; turn the angle with the dial (Shift snaps to 15°) or type it. On the bar, click to add a stop (it takes the colour already there), drag a stop to move it, or drag it down off the bar to remove it; the picked stop's colour, position and Remove are under the bar, with ⇄ to reverse. Gradients the editor can't show (colour hints, lengths) stay editable as CSS.

**Value boxes.** Clicking a box selects its value; Enter keeps it, Esc puts the old value back; ↑/↓ step numbers (Shift for ×10), and labels scrub when dragged.

| Section | Controls |
| --- | --- |
| Default / Hover / Active / Focus | Which state you're editing. The page shows that state while the element is selected. |
| Ask Claude | Describe a change and press **Do it** (⌘Enter): a designer agent (Sonnet, in Claude Code) edits the code in the background, following your components and tokens; the result shows here and **Undo apply** reverts it. **3 variations** proposes three looks for the element as style changes: click one to preview it on the page, **Use** turns it into ordinary tweaks to send. Works with nothing selected too ("add a row under Settings"). |
| Arrange | **↑ / ↓** reorder among siblings, **Parent** selects up, **Duplicate** (⌘D) adds a copy, **Remove** deletes the element (Claude writes the JSX on Send) |
| Component · Name | When the element is the root of a React component instance: its string, number and boolean props, editable; Haiku changes them at the usage on Send |
| Tokens on this element | The design tokens behind its styles, with the value in the theme that applies here. Editing one rewrites the token itself, so everything that uses it changes |
| Auto layout | Row or column, a 3×3 alignment pad, Packed or Spread, gap, wrap. **＋ Add** (or **⇧A**) turns any element with children into one; **Remove** puts it back in normal flow |
| In parent layout | For children of flex or grid containers: align-self (Auto, Start, Center, End, Stretch) |
| Size | Width and height, each **Fixed**, **Hug** (fit the content) or **Fill** (take the space, using flex-grow or stretch inside auto layout), min/max width, and content overflow: Visible, Clip or Scroll. Buttons, links and form controls also show their **tap target** size and whether it reaches 44×44 |
| Position | Auto (static), Relative, Absolute, Fixed or Sticky. Absolute and Fixed keep the element where it is, at its current size. When positioned: top/right/bottom/left offsets, z-index, and **Align in parent** (pin left, center, right, top, middle, bottom). It names the ancestor the element is positioned against. |
| Spacing | A box diagram: margin outside, padding inside, size in the middle. Click a side to type (margin takes `auto`); ↑/↓ steps, Shift ×10, Alt applies to all four sides. **Center** sets auto side margins; **Margin 0** and **Pad 0** clear them. |
| Text | Size, weight, line height, letter spacing, color, alignment |
| Fill & border | Background or gradient layers (each color stop has a picker), corner radius, border, opacity |
| Shadow | `box-shadow` as text |
| Apply to | **This element** or **Everywhere**: Everywhere edits the CSS rule itself, so every element and component instance it styles changes (the preview shows them all, and how many); This element gives shared styles an override for just it. Then **All screen widths** or **Only at N px** (a media query), and a **note** for Claude |

- **Drag a field's label** left or right to scrub its value. Hold Shift for steps of 10. ↑/↓ in a field nudges by 1 (Shift: 10).
- **Drag the selected element** on the page to reorder it among its siblings: a blue line shows where it lands. Absolute and fixed elements move instead, snapping their edges and centre to the parent (hold ⌘/Ctrl to place freely, Shift to lock an axis). **⌘-drag** an element in the flow to offset it (`position: relative`) without moving anything else.
- **Drag the handles** on the selection to resize; Shift on a corner keeps the proportions. On an absolute element, the handle on the side it's pinned to moves that side.
- **Drag a row in the layers list** onto a sibling's row to reorder.
- **Spacing handles:** with an element selected, pink handles sit in its padding and between the children of an auto-layout element. Drag one to change that padding or the gap; **Alt** changes all four paddings, **Shift** steps by 8.
- **Radius handle:** the white dot inside the top-left corner of the selection rounds the corners as you drag it inward (all four; **Alt** just that corner; **Shift** steps by 8).
- **Snapping:** dragging a positioned element snaps its edges and centre to its parent and its siblings, with a red guide to what it lines up with (hold ⌘/Ctrl to place freely).
- **Multi-select:** **Shift-click** adds or removes elements; panel edits then apply to all of them as one undo step, and Delete or ⌘D act on all. **Matching** (element header, or ⌘K) selects every instance of the same component, or every element with the same tag and classes.
- **⚡ Instant mode** (next to Send): each change is applied to the source about a second after you make it (once you stop dragging or typing), without pressing Send. The setting is remembered.
- **🕘 History** (panel bar): this session's edits newest first, each with **Rewind** to go back to that point (⌘⇧Z brings them back), and what was applied to the source: what changed (e.g. `.card padding-top`, or the request Claude worked on), who applied it, the files, with **Undo** on the latest and **Revert** on older ones (that apply and every one after it, newest first); plus recent skip reasons.
- **Light / dark** (studio toolbar: **Auto · ☀ · ☾**): every screen shows light or dark whatever your system is set to. It rewrites `prefers-color-scheme` rules, answers `matchMedia` to match (for apps that check in script), sets `color-scheme` (so `light-dark()` follows), and puts on or takes off the theme classes and attributes your tokens are keyed on (`.dark`, `.light-theme`, `[data-theme="dark"]`, `:not(.light-theme)`), keeping them there when the app re-renders. Auto puts everything back. The choice is kept for the studio only, never the app outside it, and doesn't reach the other branch in ⑂ Versions.
- **✓ All screens** (studio toolbar): the same check on every screen, each loaded on its own at its size (and again at 320px wide for layout), in a report with the screens that fail most first; click one to open it with its findings pinned. It doesn't change the screen you're on.
- **✓ Check this screen** (panel bar, or ⌘K): one pass over what's on screen. It finds layout problems (content past the screen's edges, which makes it scroll sideways or cuts it off; text cut off without an ellipsis; text running over other text); text below AA contrast; controls under 24×24, or under 44×44 on phone widths; images without alt, buttons and links with no name, and fields without a label; and hand-written values a token could hold. Each finding is pinned on the page (red: fails, amber: worth a look) and listed in page order; the kinds at the top hide or show theirs. Click one to select it (‹ Check, or Esc, goes back to the list). **Use tokens** swaps in the token values; **Fix N with Claude** sends the contrast and label findings to Claude to fix in the source, keeping the look. **Check again** after changes.
- **Motion** (panel section): an element's transition (which properties, duration, delay, easing) and animation, with named easing curves (Smooth out, Snappy, In-out, Overshoot, and the CSS ones) and **▶ Replay**, which restarts its animations and plays the hover transition there and back. It flags durations that are long for a control, slow-start easing and `transition: all`. **＋ Add transition** gives an element without one a 200ms ease-out on colour, shadow, transform and opacity.
- **Images** (panel section, for an `<img>` or a background image): **Replace…**, or drop a file on the picture. The file is saved in the project (`public/images/` when there's a `public/` folder or a `package.json`, else `images/`), the page shows it at once, and on Send the source gets the new path (a plain `src="…"` is written directly; an imported image goes to Haiku). Alt text is edited there too.
- **Make component** (element header): Claude turns the element into a reusable component in its own file, following the project's conventions, with props for what differs between uses; it uses it here and replaces copies of the same markup elsewhere. Undo apply reverts it.
- **Keyboard** (part of every check): anything that looks clickable but Tab never reaches, controls whose focus ring is turned off with nothing in its place, and Tab jumping back up the screen. **Show tab order** (in the check, or ⌘K) numbers every stop Tab makes. **Fix with Claude** fixes these too.
- **Right-to-left** (in the check, or ⌘K): flips the screen to `dir="rtl"` on the page only and checks it, listing what doesn't follow: sides set as left/right (padding, margin, borders, positions, text-align) where start/end would flip. **Left-to-right** puts it back.
- **Text 200%** (in the check, or ⌘K): every text twice as big, as WCAG asks a layout to survive, then the layout check. **Text 100%** puts it back.
- **Motion** (part of every check): animations no `prefers-reduced-motion` rule stops or softens, endless ones first.
- **Structure** (part of every check): no headings, no h1 or several, skipped heading levels, no `<main>`. **Structure** in the check shows the outline a screen reader gets: headings indented by level and the regions (banner, navigation, main…); click one to select it.
- **Worst-case data** (in the check, or ⌘K): every text on the screen swapped for its worst case (long names, unbroken emails, huge numbers, Greek, Japanese and Arabic names), on the page only, and the screen checked again, so text that spills out of a card, gets cut off or runs into other text shows up. **Real data** puts it back. Nothing is a tweak and nothing is written.
- **Every state** (element header, or ⌘K, with a component selected): Claude renders every state the component can be in, following [Jakub Krehel's state-machine skill](https://github.com/jakubkrehel/skills) (the kit ships a copy, MIT; an installed one takes its place). It reads the component's code for the states it can reach (data: loading, empty, error, one item, many, stale; account: roles, plans; feature: flags, limits), builds a throwaway page with the real component, product-shaped mock data fed at its data boundary and a `__state` switcher, and lists states the design needs but the code can't reach (design those with Explore → States). Each state is added to your screens as "Component · state", so checks and the canvas include them. **Remove the states page** (on the request in the panel) has Claude delete the page and its fixtures, and the states leave your screens.
- **⌘K** opens the command palette: type to find any action (select parent, duplicate, add auto layout, copy as code, insert, send…), any section or property ("padding-left" jumps to that field), or another screen in the studio. ↑/↓ and Enter run it.
- **⌘⇧Z** (or Ctrl+Y, or ↷ in the bar) redoes what ⌘Z undid: styles, text, moves, removals, inserts and props alike.
- **Colour fields** show the token a colour comes from (e.g. `var(--brand)`), the project's colour tokens as swatches to click (◇ lists them with names), and **⊙** picks a colour from anywhere on screen (Chrome, Edge).
- **CSS / Tailwind / JSX** in the element header copy its styles as a CSS block or Tailwind classes, or its JSX exactly as written in the source.
- **Keys:** ⌘↑/⌘↓ reorder, ⌘D duplicates, Delete removes, Enter selects the first child, Shift+Enter the parent, Tab / Shift+Tab the next or previous sibling, ⇧A adds or removes auto layout.
- **＋ Insert** (panel bar) lists basic elements (frame, text, button, image) and the React components on the page. Pick one, then click where it goes: over a container's empty space it goes inside, over an element it goes beside it; hold **Shift** to place it between the repeated items around the pointer (cards, rows). It previews at once; Haiku writes the JSX on Send.
- **Resizing** from the handles snaps to **Fill** (the space available) and **Hug** (the content's own size) as you pass them, and switches a Fill element to a fixed size properly (its flex-grow off).
- **Performance:** the overlay does nothing while the panel is closed or the tab is in the background; style lookups are cached per stylesheet change. `__uiTweaks.stats()` in the console shows the time its per-frame drawing and periodic checks take.
- **Section titles** fold their section; the panel remembers which.
- Reordering and removing are previews on the page until you Send; Haiku then edits the JSX, and the page reloads once it's applied. Items from one `.map()` are reordered in the data when it's written out in the source; otherwise Haiku skips them and says why.
- **Arrow keys on the page** move the selected element (Shift: 10px): positioned elements by their offsets, others by their top/left margin.
- **Double-click text** to edit the copy. Enter saves, Esc cancels.
- **◇** next to a color field lists your `:root` color variables. Number fields suggest your length variables as you type.
- A **⚠ warning** appears when a value can't show, for example width on an inline element or a background color under a gradient.
- **↶** or **⌘Z / Ctrl+Z** undoes your last edit (a whole drag counts as one step).
- **Measure:** with an element selected, hold **Alt** and point at another to see the distances between them in red.
- **Off-token values** lists hand-written colours, paddings, gaps, radius and font size on the element where the project has a token: **Use --token** when the token holds the same value, **≈ --token** for the nearest one (which changes the value). Either sets the property to `var(--token)`.
- **Contrast** under the text color, and live in the colour picker while you pick a text or background colour, shows the ratio to the background behind it and whether it passes AA and AAA (large text needs less). Over a gradient it reports the lowest ratio across the gradient's colors; it can't measure over images or video.
- **Copy style / Paste style** (or **⌘⌥C** / **⌘⌥V**) copy an element's type, fill, border, radius, shadow and padding onto another; one undo takes a paste back.
- **⧉** (on the page) docks the panel into the studio; Shift-click it to pop the panel into its own window instead (needs a browser that allows pop-ups).

Edits are previews until you send them, and they survive page reloads.

### Sending

Press **Send to Claude**. The toast tells you what happened, e.g. "Applied 3 directly · Haiku is doing the other 1…". Directly applied tweaks appear in your source straight away, and your dev server reloads them. Above the Claude Code prompt, a band shows progress and then the result:

> ◆ Applied 3 UI tweaks: styles.css +4 −1  main.tsx +1 −1   [Diff] [Undo] [Dismiss]

**Diff** opens a pane with the exact changes.

**Code** (in the panel's footer) shows, before you send, the diff a Send would write directly, and which tweaks are left for Haiku and why. It writes nothing.

**Checked against the preview.** When a sent tweak has landed, the panel drops its preview and reads the element's computed style from the page the source now produces. If it doesn't match what the preview showed (a rule that wins, a token that resolves differently, a selector that missed), a **source differs** row appears with the two values. **Re-apply** puts the preview back as a draft with a note, so Haiku finds the rule that wins.

**One commit per Send (optional).** With `uiTweaks({ commit: true })` (or `serve.mjs --commit`), what a Send writes directly is committed as `UI tweak: .card padding-top`. Only files that had no uncommitted changes are committed, so your work in progress is never swept in; otherwise the files are written and left uncommitted, and the toast says why. Haiku's edits and **Undo apply** are not committed.

### Send to Paper (and Figma)

Bring what's in your app into [Paper](https://paper.design) as editable layers:

- **One element:** the **send** icon in its header, or **Send to Paper** in the ⌘K menu. **Shift-click** the icon (or **Send to Paper with its states**) to also send its hover, focus and pressed looks and the other colour scheme, each one that looks different as its own artboard ("Primary button · Hover", "Primary button · Dark").
- **The screen:** with nothing selected, **Send this screen to Paper** in the ⌘K menu.
- **Every screen:** in the studio's **▦** overview, **Send all to Paper**. Each screen loads on its own (like Check all) and they're placed side by side, in order.
- **Figma:** the same actions have a **Send to Figma** version. Claude builds frames in your open Figma file with Figma's MCP tools, which need to be authorized in Claude Code (`/mcp`).

The panel captures each exactly as it renders, with every style inline from what the browser computed and no classes or scripts. It converts it to what Paper takes: block flows become flex columns, grids become flex rows with their cell widths, and absolute things are placed against their parent. Layers are named after components and classes. Images from your project become local files Paper can read, and a video shows its current frame.

Your Claude Code session (with the `ui-tweaks` mod) then places it in **the file you have open**, as a new artboard at the captured size: it turns any leftover margins into padding or gap, checks a screenshot, and tells you when it's in. Paper's desktop app needs to be open with its MCP server connected to Claude Code.

**Tokens.** On the design system page (**Tokens**), **Send tokens** puts your CSS variables into the open Paper file as tokens (or into Figma as a "Tokens" variable collection with your modes), and captures sent afterwards use them wherever a value matches. **Pull tokens** brings token changes made there back into your CSS, at the file and line each is declared.

**Pull changes back.** Once you've designed on it, **Pull changes back from Paper** (on the sent item in the panel's request list) has Claude read that artboard (the one you have selected, or the one with its name), compare it with the capture it was sent as, and change the source to match: only what differs, in your CSS, tokens and components. **Pull changes from Paper** (or Figma) in the ⌘K menu does the same for whatever you have selected there, without a capture to compare against.

### Design system page

**Tokens** in the studio toolbar, or **◧** in the panel, opens `/__ui-tweaks/system`: every design token (CSS custom property) your stylesheets declare, laid out for designers.

- **Sections:** colours, font families, type scale, weights, line heights, spacing, radius, shadows, motion, z-index and anything else, each previewed with the real value (a swatch, a type sample, a bar, a rounded box, a shadow card, a moving dot).
- **Modes:** any selector that declares four or more tokens is a mode (`:root`, `.dark`, `[data-theme=…]`, a theme class); switch between them at the top. Colour cards show the other modes as small squares, and a value a mode doesn't set says where it comes from.
- **Edit in place:** change a value and press Enter, or click a swatch to pick a colour (an oklch token stays oklch). The edit is written to the declaration in your stylesheet, your app updates through hot reload, and **Undo** in the toast (or **Undo apply** in the panel) puts the file back.
- **Uses:** each token shows how often `var(--name)` appears in your source; unused ones are marked.
- **Hand-written values:** colours, spacing, radii and font sizes typed straight into the CSS, most used first. **Use --token** swaps every one for the matching token (◐ marks a token that changes between modes, and asks first); **Make token** adds a new token to the base mode and uses it everywhere.
- Custom properties set on a single component's selector are listed as **Local tokens**.

### Commands in Claude Code

| Command | Does |
| --- | --- |
| `/apply-tweaks` | Applies waiting tweaks with Haiku (normally automatic) |
| `/apply-tweaks claude` | Sends waiting tweaks, e.g. ones Haiku skipped, to the main model |
| `/apply-tweaks undo` | Undoes the last apply |
| `/apply-tweaks asks` | Runs waiting Ask Claude requests |
| `/studio [app address]` | Opens the studio for this project, in Claude's browser pane (desktop) or your browser |

## How tweaks get applied

Each tweak is split per property, and every property goes the cheapest route that's safe:

1. **Directly, with no model** (instant, done by your dev server):
   - **In-place edit:** the value sits on a CSS rule only this element uses (one selector, one match on the page, and its classes appear once in the source). The rule is edited in place, including inside its `@media` block, and shorthands like `padding: 10px 16px` are rewritten correctly.
   - **Override:** the value sits on a shared rule, or no rule sets it yet. The element's JSX gets a class of its own, such as `primary-button--t3f2a`, and a more specific rule for it goes right after the shared one, so the other elements keep their look. Later tweaks on the same element reuse that class and rule.
   - **Copy edit:** the text change is found on the element's JSX line and replaced.
   - **Width scope:** "At 430px and below" (or "From 768px up") is written as an `@media` rule for a breakpoint the project already uses, in the direction it already writes them (desktop-first `max-width` or mobile-first `min-width`, read from its stylesheets; Tailwind's defaults when there are none). The rule inside that block is edited in place, or the block is created right after the base rule. Shared rules, another `@media` rule that wins at that width, and a block that sits above the base rule go to Haiku.
   - **Tailwind:** when no hand-written rule in a source stylesheet sets the value, the tweak becomes a utility class on the element: `pt-2` becomes `pt-5`, a new colour becomes `text-[#111]`, hover becomes `hover:bg-[#000]`, a width scope becomes `max-[430px]:`. Same-property utilities at the same variant are replaced; broader ones (`p-4` beside a new `pt-5`) stay, because Tailwind orders the more specific one last. `font-size` is always an arbitrary value (`text-lg` would also change line-height). Works on `className="…"` literals and the first string of `cn()` / `clsx()` / `twMerge()`; other className expressions and components go to Haiku.
   - **States:** a hover/active/focus change edits the state's own rule (`.card:hover`) when there is one, the same way as above (in place, or an override such as `.card:hover.card--t3f2a`); when there isn't, a new rule on the element's own class (`.card--t3f2a:hover`) goes right after its base rule.
2. **Haiku** (seconds, in the background, started by the mod):
   - notes
   - a state change scoped to one screen width
   - "only at N px" tweaks the project has no breakpoint for
   - values set through a React `style` prop
   - shared rules in plain HTML projects
   - anything the direct path couldn't place
3. **The main model** only if you ask, with **Send to Claude** in the band or `/apply-tweaks claude`. That's for tweaks Haiku skipped.

**You can always see who wrote what.** The band in Claude Code and the panel tag every apply: **direct · no AI** (written by the kit, no model involved), **Haiku agent**, **Claude**, or **tokens · no AI** for a design system edit. While an agent is working, the band says so and the panel shows a spinning **Applying N tweaks · Haiku agent** row until it's done; the same tags are on every entry in History.

**Nothing is left half-applied.** If none of the tweaks in a Haiku run check out (say it added a class but never wrote the rule), its edits are undone. Tweaks whose edits didn't check out get one more try, with Haiku told exactly what was missing; if that fails too they stay queued with the reason. A run that ends without a report is undone the same way.

**If nobody is listening.** The mod checks in every 10 seconds (`.ui-tweaks/listener.json`). When tweaks or Ask Claude requests are waiting and no Claude Code session has checked in for 30 seconds, the panel says so, instead of showing "applying…" forever: open Claude Code in the project with the mod, or run `/studio` there.

Haiku's report isn't taken on trust. After it finishes, each tweak it reported as applied is checked against the files it edited: the new value (or text) has to appear there. Tweaks it skipped, or that fail the check, stay queued with the reason, and you get a notification.

With several Claude Code sessions open in one project, a lock makes sure only one applies tweaks at a time.

An override applies to every element that JSX line renders. For a button rendered in a list, all of them change. If you meant just one, add a note; that sends the tweak to Haiku.

## Undo

- **Undo apply** in the panel, **Undo** in the band, or `/apply-tweaks undo` restores the files the last apply changed. Repeat to go further back (the last 10 applies are kept), or use **Revert** on an older apply in 🕘 History to go back to before it in one step. Applies sent from the panel show a **before** and **after** picture of the screen in History, so you can find the one to revert by sight; click one to see it full size.
- A file that has changed since the apply isn't overwritten. You're told which file, and can undo by hand or ask Claude.
- This covers direct and Haiku applies. Changes made by the main model are in your normal git history instead.

## Files it creates

All inside `<project>/.ui-tweaks/`, which ignores itself in git (except `canvas.json` and `flows.json`):

| File | What |
| --- | --- |
| `pending.json` | Tweaks waiting for Haiku or Claude |
| `log.json` | What happened to each tweak and why (last 300) |
| `history.json`, `history/slot-N.json` | Undo history: file copies for the last 10 applies |
| `history/shots/` | Before and after pictures of the screen for each apply from the panel |
| `lock.json` | Which session is applying right now |
| `paper/` | Elements and screens captured for Send to Paper or Figma (last 40), and their inline images |
| `flows.json` | The flow map: which tap leads from which screen to which (kept in git) |
| `copies.json` | Your canvas copies: each one's branch, folder and place on the canvas |
| `skills/` | Design skills copied for Claude's agents to read (e.g. state-machine) |
| `server.json` | The dev server's address (also registered in `~/.ui-tweaks/servers/`), so the mod finds the project even when its session started in another folder |

## Setting it up for a team

1. Each person installs the mod once ([step 1](#1-install-the-claude-code-mod)).
2. Commit the dev dependency and the config change for each project ([step 2](#2-hook-up-a-project)). Teammates get the overlay on their next `npm install`.

Because the Vite snippet catches a failed import, the project still runs for anyone who hasn't installed the kit, just without the overlay.

## Updating

```bash
# The Claude Code mod (then /reload-plugins in open sessions, or restart them)
claude plugin marketplace update ui-tweak-kit
claude plugin update ui-tweaks@ui-tweak-kit

# The browser kit, in each project
npm i -D github:kenanaiahjj/tweak-kit
```

Restart the dev server after updating the kit.

### Update check

When the dev server starts, the kit compares the commit pinned in your lockfile with `main` on GitHub. If you're behind, it reinstalls itself from GitHub (npm, pnpm, yarn or bun, whichever lockfile the project has; this edits `package.json` and the lockfile) and the panel says **Tweak Kit updated**: restart the dev server to use it. It reads the repo's public commits feed, so it isn't subject to GitHub's API rate limit, and it stays quiet offline, in CI, and in a git checkout of the kit.

To be told instead of updated, turn `autoUpdate` off in `vite.config.ts`; then the terminal prints the update command and the panel shows **Tweak Kit: N updates** with the latest changes and a **Copy command** button:

```ts
uiTweaks({ autoUpdate: false })
```

With `serve.mjs`, pass `--no-auto-update`. Set `updateCheck: false` (or the `UI_TWEAKS_NO_UPDATE_CHECK` environment variable) to turn the check off entirely.

For the Claude Code mod, turn on auto-update for the `ui-tweak-kit` marketplace in `/plugin` → Marketplaces, if your Claude Code version offers it; otherwise use the commands above.

## Uninstalling

```bash
claude plugin uninstall ui-tweaks@ui-tweak-kit
claude plugin marketplace remove ui-tweak-kit
```

In each project:

```bash
npm rm ui-tweak-kit
rm -rf .ui-tweaks
```

Then remove the `uiTweaks` lines from `vite.config.ts`, or the script tag from your layout.

## Troubleshooting

**No Tweak button.**
- It's development only. Check the dev server is running through Vite with the plugin, or through `ui-tweaks-serve`.
- With Vite, check the import works: `node -e "import('ui-tweak-kit/vite').then(() => console.log('ok'))"`.

**"Couldn't reach the tweaks server".** The page can't reach `/__ui-tweaks`. With the sidecar, check it's running and `data-api` points to it. Use **Copy** in the panel to grab the tweaks as JSON meanwhile.

**Nothing happens after Send (no band, no Haiku).**
- The mod only sees tweaks in the folder its Claude Code session was started in.
- Check the mod is installed with `claude plugin list`.
- Directly applied tweaks don't need the mod at all. Check `.ui-tweaks/log.json`.

**"Another Claude Code session is applying tweaks".** Another session in the same project holds the lock. It's released when that apply ends, or after 10 minutes.

**A tweak was skipped.** The band and `.ui-tweaks/log.json` say why. Fix the cause (e.g. edit the gradient layers instead of a hidden background color), or press **Send to Claude** in the band.

**Pop-out says it was blocked.** Allow pop-ups for the page, or use docked mode (plain **Tweak**), which needs no pop-up.

**The panel can't scroll.** Some apps cancel wheel events. The panel handles its own scrolling; docked mode avoids the problem entirely.

**Undo refused.** The file changed after the apply (you, Claude or another tool edited it). Undo by hand with the **Diff** pane as a guide, or use git.

## Working on the kit itself

```bash
git clone https://github.com/kenanaiahjj/tweak-kit.git
cd tweak-kit
npm test                                  # unit tests, plus a Chrome smoke test of the panel (skipped without Chrome; set CHROME_PATH)
claude plugin test claude-mod             # the mod's tests
claude plugin validate .                  # the marketplace and the mod
```

- To use your working copy everywhere, point `CLAUDE_CODE_PLUGIN_DIRS` (in the `env` block of `~/.claude/settings.json`) at `<clone>/claude-mod` instead of installing from the marketplace.
- Point projects at your clone with `npm i -D <path-to-clone>`.
- Bump `version` in `claude-mod/.claude-plugin/plugin.json` when you change the mod, so `claude plugin update` picks it up.
