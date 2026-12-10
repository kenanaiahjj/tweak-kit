import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { FileStat, LastApply, PendingTweaks, SkippedTweak, TweakRun } from '../types'
import { lineStats, unifiedDiff } from './diff'

// Written by the ui-tweak-kit overlay (POST /__ui-tweaks) in the project being served.
const FILE = '.ui-tweaks/pending.json'
const APPLIER = 'ui-tweaks:applier'
const DESIGNER = 'ui-tweaks:designer'
const VARIATOR = 'ui-tweaks:variations'
// "Ask Claude" from the panel: requests in asks.json (the dev server's), outcomes in asks/<id>.json (ours).
const ASKS = '.ui-tweaks/asks.json'
const askResult = (id: string) => `.ui-tweaks/asks/${id}.json`

const pending = atom({ plugin: 'ui-tweaks', key: 'pending' } as const, null)
const run = atom({ plugin: 'ui-tweaks', key: 'run' } as const, null)
const attempted = atom({ plugin: 'ui-tweaks', key: 'attempted' } as const, [])
const lastApply = atom({ plugin: 'ui-tweaks', key: 'lastApply' } as const, null)
const dismissedApply = atom({ plugin: 'ui-tweaks', key: 'dismissedApply' } as const, null)
const diffView = atom({ plugin: 'ui-tweaks', key: 'diffView' } as const, null)
const askRun = atom({ plugin: 'ui-tweaks', key: 'askRun' } as const, null)
const DIFF_PANE = 'ui-tweaks-diff'
const LOG = '.ui-tweaks/log.json'

// Undo history, shared with the kit's dev server (POST /__ui-tweaks/undo):
// history.json lists the applies; each one's file copies sit in a reused slot file.
const HISTORY = '.ui-tweaks/history.json'
const SLOTS = 10
const STUCK_MS = 10 * 60 * 1000

type HistoryEntry = { id: string; at: number; by: 'haiku' | 'direct' | 'claude' | 'tokens'; count: number; slot: string; files: string[]; what?: string }
type SlotFile = { id: string; files: { path: string; before: string; after: string }[] }

// Each file as it was before the running Haiku apply edited it (one run at a time): the files the
// tweaks point at are copied before Haiku starts, and any other file just before its first edit.
const snapshots = new Map<string, string>()

// The project whose tweaks this session handles: the session's folder when a dev server with the kit
// runs there, else the most recently started dev server that answers (a session started elsewhere).
let projectRoot: string | null = null
const inProject = (rel: string) => (projectRoot !== null && !rel.startsWith('/') ? `${projectRoot}/${rel}` : rel)

// Several sessions can have this mod loaded in one project: a lock file lets one apply at a time.
const LOCK = '.ui-tweaks/lock.json'
// Mirrors the run below to disk, so the browser panel can show that Haiku (or Claude) is applying right now.
const RUNNING = '.ui-tweaks/running.json'

async function setRun($: EngineInterface, fn: (r: TweakRun | null) => TweakRun | null) {
  let next: TweakRun | null = null
  await update($, run, r => (next = fn(r)))
  const r = next as TweakRun | null
  await $.fs.write(inProject(RUNNING), JSON.stringify(r ? { by: r.by, count: r.tweakIds.length, startedAt: r.startedAt } : null)).catch(() => {})
}
const me = `s${Math.random().toString(36).slice(2, 10)}`

type Change = { prop?: string; to?: string; authoredIn?: { file?: string }[] }
type Tweak = {
  id?: string
  changes?: Record<string, Change>
  text?: { from?: string; to?: string }
  move?: { where?: string }
  remove?: boolean
  insert?: { kind?: string }
  props?: Record<string, { from?: unknown; to?: unknown }>
  note?: string
  skipped?: string
  element?: { classes?: string[]; tag?: string; react?: { jsxSource?: string } }
}
type Batch = { id: string; page?: { path?: string }; tweaks?: Tweak[] }
type PendingFile = { version?: number; batches?: Batch[] }

// The server stamps ids on new tweaks; older batches fall back to batch id + index.
const tweakId = (batch: Batch, tweak: Tweak, i: number) => tweak.id ?? `${batch.id}-${i}`

export function summarize(text: string): PendingTweaks | null {
  const batches = (JSON.parse(text) as PendingFile).batches ?? []
  const all = batches.flatMap(b => (b.tweaks ?? []).map((t, i) => ({ id: tweakId(b, t, i), t })))
  if (all.length === 0) return null
  const changes = all.reduce(
    (n, { t }) => n + Object.keys(t.changes ?? {}).length + (t.text ? 1 : 0) + (t.move ? 1 : 0) + (t.remove ? 1 : 0) + (t.insert ? 1 : 0) + Object.keys(t.props ?? {}).length + (t.note ? 1 : 0),
    0,
  )

  return {
    tweakIds: all.map(x => x.id),
    elements: all.length,
    changes,
    pages: [...new Set(batches.map(b => b.page?.path ?? '/'))],
    skipped: all.filter(x => x.t.skipped).map(x => ({ id: x.id, reason: x.t.skipped ?? '' })),
  }
}

/** Haiku's report: the last line of its answer, `{"applied":[...],"skipped":[{id,reason}]}`. */
export function parseReport(answer: string): { applied: string[]; skipped: SkippedTweak[] } | null {
  const line = answer.trim().split('\n').reverse().find(l => l.trim().startsWith('{'))
  if (!line) return null
  try {
    const report = JSON.parse(line.trim()) as { applied?: unknown; skipped?: unknown }
    const applied = Array.isArray(report.applied) ? report.applied.map(String) : []
    const skipped = Array.isArray(report.skipped)
      ? report.skipped.map(s => ({ id: String((s as SkippedTweak).id), reason: String((s as SkippedTweak).reason ?? '') }))
      : []
    return { applied, skipped }
  } catch {
    return null
  }
}

/** Drops applied tweaks from the file and notes why the rest were skipped. */
export function settle(text: string, applied: string[], skipped: SkippedTweak[]): string {
  const file = JSON.parse(text) as PendingFile
  const reasons = new Map(skipped.map(s => [s.id, s.reason]))
  const batches = (file.batches ?? [])
    .map(b => ({
      ...b,
      tweaks: (b.tweaks ?? [])
        .map((t, i) => ({ ...t, id: tweakId(b, t, i) }))
        .filter(t => !applied.includes(t.id))
        .map(t => (reasons.has(t.id) ? { ...t, skipped: reasons.get(t.id) } : t)),
    }))
    .filter(b => b.tweaks.length > 0)

  return JSON.stringify({ ...file, batches }, null, 2) + '\n'
}

const occurrences = (text: string, needle: string) => (needle ? text.split(needle).length - 1 : 0)

/** Ways a value may be written in source: as given, either case, and #abc for #aabbcc. */
function spellings(value: string): string[] {
  const v = value.trim()
  const out = new Set([v, v.toLowerCase(), v.toUpperCase()])
  const hex = /^#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3$/i.exec(v)
  if (hex) out.add(`#${hex[1]}${hex[2]}${hex[3]}`.toLowerCase())
  return [...out]
}

/**
 * Checks a tweak Haiku reported as applied against the files it actually changed:
 * every new value (and new copy) must appear more often after the edit than before.
 * Returns null when it holds, or why not.
 */
export function verifyTweak(tweak: Tweak, files: { before: string; after: string }[]): string | null {
  if (files.length === 0) return 'Haiku reported it applied, but no file changed'
  const grew = (value: string) => spellings(value).some(v => files.some(f => occurrences(f.after, v) > occurrences(f.before, v)))
  for (const [key, change] of Object.entries(tweak.changes ?? {})) {
    if (change.to !== undefined && !grew(change.to)) return `${change.prop ?? key} → ${change.to} is not in the edited files`
  }
  if (tweak.text?.to && !grew(tweak.text.to.trim())) return `the new text "${tweak.text.to.trim()}" is not in the edited files`
  return null
}

const APPLIER_PROMPT = `You apply visual UI tweaks to source code. Be brief; do not explain your process.

Read ${FILE}. It holds batches of tweaks; each tweak has an id, element.react.jsxSource (file:line of the JSX), element.classes, and changes: { "<css-prop>": { from, to, authoredIn: [{ file, selector, property, value, conditions }] } } with the most specific rule first, plus optional text: { from, to } (a copy edit), move (put the element somewhere else among its siblings), remove (delete the element) and note (my instruction). Moves and removals are JSX edits and are part of the job.

For each tweak, edit the source so the element renders each \`to\` value, sits where move says, or is gone when remove is set:
- Edit the rule in authoredIn[0] when its selector only targets this element. Keep !important if that rule has it. Edit inside its media query if it has conditions.
- If that selector is shared (a selector list, or a class used on other elements: Grep src for it), add a new class to the JSX at jsxSource and a rule for it right after the shared rule, with the same !important.
- Collapse four equal sides or corners into one shorthand. Leave other code alone.

- move { where: "before"|"after", anchor, parent, order, sameList } means: in the JSX, put this element directly before/after the anchor element (anchor.react.jsxSource), inside the same parent. order lists all the siblings in their final order (self marks this one). Move the whole JSX element, including its children and any condition wrapping it. sameList: both come from one array .map(): reorder the array's items if they are literal in the source, else skip.
- remove: true means delete this element's JSX (with its children), plus a condition that only wraps it and imports or variables left unused. One item of a .map(): remove that item from the array if it is literal in the source, else skip.
- insert { kind, where, anchor, parent } adds new JSX: put it before/after anchor (anchor.react.jsxSource), or as the first/last child of parent when where is "start"/"end". kind "copy": a copy of the element described by insert.of (copy its JSX at of.react.jsxSource, children included). kind "component": an instance of insert.component.name, written like its existing usage at insert.component.usedAt (same import, props). kind "element": a plain insert.tag with insert.text; give it a class and add a CSS rule next to its neighbours' rules. This tweak's changes, if any, are the new element's styles: put them in that rule.
- props { name: { from, to } } changes props of the component instance whose usage is at component.usedAt: edit those props in that JSX (add one that is missing; remove one when to is null). With component.name "img" it's a plain <img> tag: props.src.to is a new image the kit saved in the project (under public/images/ or images/, served at that path); point the image at it the way the project refers to its images (the path as a string, or an import), and props.alt is its alt text.
- Follow the note when it is a clear change to this element (new copy, a value); a note may be the whole tweak.
- A change with a "state" ("hover", "active", "focus-visible"; its key is "<prop>:<state>") belongs in that state's rule, e.g. .btn:hover. Edit the one in authoredIn when it is a state rule, else add it right after the element's own rule.
- scope { kind: "viewport", width, query? } means: only around that screen width. When scope.query is set (e.g. "(max-width: 430px)"), use exactly that @media query, placed after the base rule it overrides. Otherwise put the change in a media query that holds at that width, reusing a breakpoint the file already uses.
- reach "all" means the change is meant for everything that rule styles: edit the rule in authoredIn[0] itself even when it is shared, and add no override class.
  When no CSS rule sets the property (a utility class or inline style in JSX), make the change where the element is defined: in the component's own file at element.react.jsxSource, not at one usage, so every instance changes, as it would when editing a main component in a design tool.
- Write it the way the project already writes styles: its tokens (CSS variables, Tailwind theme values, spacing scale) when a value matches or is within a pixel of one, its existing classes and components; no inline styles and no !important unless the code already does that there.
- directApplied lists properties already written to the source: leave them alone. directSkip only says why the automatic writer left the rest to you; it is never a reason to skip.
- warnings say a value cannot show (e.g. hidden under a gradient): skip that tweak with the warning as the reason, unless its note says what to do.

Skip a tweak, editing nothing for it, when: you cannot find its source; the new value would be hidden by another property (e.g. background-color under a background-image gradient); its note reaches beyond this element or is unclear; or you are unsure. Give a one-line reason.

Never edit ${FILE}. End your answer with exactly one line of JSON and nothing after it:
{"applied":["<id>"],"skipped":[{"id":"<id>","reason":"<why>"}]}`

const DESIGNER_PROMPT = `You are a product designer who writes production code. You get one design request about an element of a running web app, and where it lives in the source: react.jsxSource is the file:line of its JSX; react.components lists the components around it, nearest first, with where each is used. Make the change in the source so the app renders it.

- Read the JSX and the CSS that styles it first (Grep for its classes). Follow the project's patterns: its stylesheets and class naming, its components, and its design tokens (CSS custom properties such as var(--primary)). Reuse an existing component when one fits rather than writing a new one.
- Change only what the request needs and leave everything else as it is. Keep the code compiling: imports, types and props.
- New UI goes where the request says, next to the selected element by default.
- No inline styles unless the project already styles that way.
- If the request is unclear, or needs a decision you can't make from the code, make no edits and ask.

End with exactly one line of JSON and nothing after it: {"summary":"<one sentence: what changed>","needs":"<your question, only if you made no edits>"}`

const VARIATIONS_PROMPT = `You are a visual designer exploring alternatives for one element of a running web app. You get its subtree with the current computed styles (each node has a "target": ":scope" is the element itself, others are selectors relative to it), its current markup ("html"), the project's design tokens, the screen width, and maybe a direction from the user. Propose distinct, polished variations of two kinds:

- Style variations: CSS changes only, on the targets given ("changes"). Standard properties, valid values, at most 14 changes.
- Layout variations: the element rebuilt ("html"): its new outerHTML, with the content rearranged, regrouped, reordered or given a different structure (e.g. a stacked card becomes a row with the image beside the text, a list becomes a grid, actions move into a footer). Keep all of its real content and its existing classes where they still fit; style new wrappers with existing classes or inline style attributes (prefer var(--token) values). No scripts, no event handlers, no iframes, no images or URLs that aren't already in it. One root element. Add "changes" too if you need them (targets relative to the new root).

The request says which kinds to make ("Kinds"). Each variation is a different idea (hierarchy, density, emphasis, arrangement, shape, colour), not the same idea twice, and fits the app: prefer var(--token) values that exist. Keep text readable (contrast) and the result working at the given width.
You may Read the source files named in the request to understand the component. Do not edit anything.

Answer with exactly one line of JSON and nothing after it:
{"variants":[{"name":"<2-4 words>","why":"<one sentence>","changes":[{"target":":scope","prop":"padding","value":"16px 20px"}]},{"name":"<2-4 words>","why":"<one sentence>","html":"<div class=\\"card\\">…</div>","changes":[]}]}`

type Capture = { file: string; title: string; width?: number; height?: number }
type Ask = { id: string; kind: 'edit' | 'variations' | 'publish' | 'paper' | 'paper-pull' | 'tokens' | 'concept' | 'states'; direction?: 'push' | 'pull'; reference?: { snapshot?: string; url?: string; name?: string; size?: number[] }; from?: string; fromName?: string; instruction: string; file?: string; files?: Capture[]; target?: 'paper' | 'figma'; title?: string; whole?: boolean; refs?: string[]; mode?: 'any' | 'styles' | 'layout' | 'states'; scope?: 'screen'; skills?: string[]; element?: { selector?: string; tag?: string; classes?: string[]; text?: string; react?: { jsxSource?: string; components?: unknown[] } } | null; page?: { url?: string } | null; context?: unknown; count?: number; at?: number; dir?: string; branch?: string; copyName?: string }
type StateItem = { group: string; name: string }
type AskOutcome = { status: 'running' | 'done' | 'failed'; startedAt?: number; summary?: string; needs?: string; files?: string[]; variants?: unknown[]; error?: string; url?: string; states?: StateItem[]; missing?: string[]; folder?: string }

/** The last line of an answer that parses as a JSON object. */
export function lastJson(answer: string): Record<string, unknown> | null {
  for (const line of answer.trim().split('\n').reverse()) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    try {
      return JSON.parse(t) as Record<string, unknown>
    } catch {
      // Not this line.
    }
  }
  return null
}

/** Variants as the panel can preview them: named, with changes of a target, a property and a value. */
// A layout variation's markup, made safe to put on a page: no scripts, frames, handlers or script URLs.
export function cleanMarkup(html: unknown): string | undefined {
  if (typeof html !== 'string') return undefined
  const out = html
    .replace(/<(script|style|iframe|object|embed|form|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|object|embed|link|meta|base|form|noscript|template)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action|formaction|xlink:href)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '')
    .trim()
  return /^<[a-z]/i.test(out) && out.length <= 60000 ? out : undefined
}

export function cleanVariants(raw: unknown, max = 4): { name: string; why: string; changes: { target: string; prop: string; value: string }[]; html?: string; skill?: string; state?: string; when?: string }[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(v => {
      const o = (v ?? {}) as { name?: unknown; why?: unknown; changes?: unknown; html?: unknown; skill?: unknown; state?: unknown; when?: unknown }
      const changes = (Array.isArray(o.changes) ? o.changes : [])
        .map(c => c as { target?: unknown; prop?: unknown; value?: unknown })
        .filter(c => typeof c.prop === 'string' && /^-?[a-z][a-z-]*$/.test(c.prop) && typeof c.value === 'string' && !/[;{}]/.test(c.value))
        .map(c => ({ target: typeof c.target === 'string' && c.target.trim() ? c.target.trim() : ':scope', prop: c.prop as string, value: (c.value as string).trim() }))
        .slice(0, 20)
      const html = cleanMarkup(o.html)
      const skill = typeof o.skill === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(o.skill) ? o.skill : undefined
      // A missing state (empty, loading, error…) and when the component shows it.
      const state = typeof o.state === 'string' && /^[a-z][a-z -]{0,30}$/i.test(o.state) ? o.state.toLowerCase() : undefined
      const when = typeof o.when === 'string' && o.when.trim() ? o.when.trim().slice(0, 240) : undefined
      return { name: String(o.name ?? 'Variation').slice(0, 40), why: String(o.why ?? '').slice(0, 240), changes, ...(html ? { html } : {}), ...(skill ? { skill } : {}), ...(state && html ? { state } : {}), ...(state && html && when ? { when } : {}) }
    })
    .filter(v => v.changes.length > 0 || v.html)
    .slice(0, max)
}

export function askPrompt(ask: Ask, project: string | null, skills: DesignSkill[] = [], chosen: string[] = ask.skills ?? []): string {
  // A canvas copy: its own checkout (a git worktree on its own branch) of the project, where the change is explored.
  const root = ask.dir ?? project
  const where = ask.dir
    ? `Work in the canvas copy at ${ask.dir}: a separate checkout of the project${ask.branch ? ` on the git branch ${ask.branch}` : ''}${ask.copyName ? ` (“${ask.copyName}”)` : ''}, made to explore this design. File paths are relative to it. Edit files only inside ${ask.dir}; never touch ${project ?? 'the main checkout'}, and don't commit.`
    : root ? `The project is ${root}; file paths are relative to it.` : ''
  // Images the person attached in the panel, as direction: the agent looks at each one first.
  const refs = (ask.refs ?? []).filter(r => /^\.ui-tweaks\/refs\/[\w.-]+$/.test(r)).map(r => (root ? `${root}/${r}` : r))
  const refNote = refs.length
    ? `Reference images from the person (look at each with Read before designing, and take their look, mood, colour and type cues; don't copy their content): ${refs.join(', ')}`
    : ''
  const skillNote = skills.length && (ask.kind === 'edit' || ask.kind === 'variations' || ask.kind === 'concept') ? designSkillNote(skills, ask.kind === 'concept' ? 'variations' : ask.kind, chosen) : ''
  // Every state of one component, following Jakub Krehel's state-machine skill (the kit ships a copy).
  if (ask.kind === 'states') {
    const skill = root ? `${root}/.ui-tweaks/skills/state-machine` : '.ui-tweaks/skills/state-machine'
    return [
      `Render every state of this component on a throwaway page, following the state-machine skill: read ${skill}/SKILL.md and ${skill}/switcher.md first and follow them exactly (this one component; only the states its code can reach, grouped in the product's words; real-shaped mock data fed at the data boundary without editing the component; the __state switcher as specified; nothing restyled).${ask.instruction ? ` Note from the person: ${ask.instruction}` : ''}`,
      `The component (react.jsxSource is where its JSX is): ${JSON.stringify(ask.element ?? {})}, on the screen ${ask.page?.url ?? '?'}.`,
      `Where the skill says a scratch route: if the app has a router, add the route; if it switches screens without URLs, open the page the way its other dev-only screens are opened (e.g. its ?screen= / ?fixture= hook), dev-only, with the page, fixtures and switcher in one folder.`,
      `Don't remove the page: the person removes it later. Build it, check it renders if you can, and stop.`,
      `End with exactly one line of JSON and nothing after it: {"summary":"<one sentence>","url":"<the path that opens the page, e.g. /states/audit-log or /?screen=states-audit-log>","states":[{"group":"Data","name":"empty"}],"missing":["<states the design needs that the code can't reach>"],"folder":"<the page's folder>"}. Each state name is its exact __state value, in the switcher's order.`,
      where,
    ].filter(Boolean).join('\n')
  }
  if (ask.kind === 'concept') {
    const ref = ask.reference ?? {}
    const snap = /^\/__ui-tweaks\/snapshots\/(s[a-z0-9]+\.html)$/.exec(ref.snapshot ?? '')
    const file = snap ? (root ? `${root}/.ui-tweaks/snapshots/${snap[1]}` : `.ui-tweaks/snapshots/${snap[1]}`) : ''
    const [w, h] = ref.size ?? [390, 844]
    return [
      `Design a new screen for this app: a feature it doesn't have yet. ${ask.instruction}`,
      `It's a ${w}×${h} screen${ask.fromName ? `, reached from “${ask.fromName}”` : ''}. Make it look like it belongs: the reference screen “${ref.name ?? ''}” (${ref.url ?? '/'}) is saved as a static page at ${file}. Read it first for the app's structure (the shell and wrappers inside <body>: root, header, tab bar), its classes, its design tokens (CSS variables in its <style>) and how its components are built; read the app's source too where it helps.`,
      `Propose 2 directions (different ideas for the screen, not the same one twice), unless the description asks for another number (at most 4). Each "html" is the new screen's markup that goes inside <body> in place of the reference screen's: one root element, keeping the app's shell wrappers (the same root and app-shell, and the header and tab bar when screens like it have them), built from the app's existing classes and var(--token) values, with inline styles only for what no class covers. Real, specific content that fits the app (names, numbers, copy), no lorem ipsum. No scripts, event handlers, iframes, or images and URLs that aren't in the reference. Each has "name" (2-4 words) and "why" (the idea in one sentence); "changes" stays [].`,
      refNote,
      skillNote,
      where,
    ].filter(Boolean).join('\n')
  }
  if (ask.kind === 'edit') {
    return [`Design request: ${ask.instruction}`, `Screen: ${ask.page?.url ?? '?'}`, `Selected element: ${JSON.stringify(ask.element ?? {})}`, refNote, skillNote, where].filter(Boolean).join('\n')
  }
  return [
    // Two by default; the person's direction can ask for another number ("give me 4", "just one").
    ask.mode === 'states'
      ? `Design the states this element is missing.${ask.instruction ? ` Direction: ${ask.instruction}` : ''} Read its component's source (the jsxSource in the element) to see what it shows and which states it already handles: for a list or data, empty and loading; for anything that fetches or submits, error; for a form, invalid and submitting; others that fit (offline, partial, success). Design up to 4 it lacks, most needed first, as layout variations: each "html" is the element in that state, built from its existing classes and tokens so it belongs; each has "state" (one or two words, e.g. "empty") and "when" (the condition in the component's code that should show it, e.g. "items.length === 0"). Name each after its state ("Empty", "Loading", "Error"). Write real, specific copy for the app, not lorem ipsum. If it already handles every state that applies, answer with an empty list.`
      : `Propose ${ask.count ?? 2} variation${(ask.count ?? 2) === 1 ? '' : 's'}, unless the direction asks for a different number (then that many, at most 4).${ask.instruction ? ` Direction: ${ask.instruction}` : ''}`,
    ask.mode === 'states' ? '' : `Kinds: ${ask.mode === 'styles' ? 'style variations only' : ask.mode === 'layout' ? 'layout variations only (each one rebuilds the markup)' : 'style or layout, whichever serves the direction; unless it is clearly about colour or type alone, make at least one a layout variation'}.`,
    ask.scope === 'screen' ? 'The element is the whole screen: rethink its layout and hierarchy as a whole (sections, grouping, order, density), not one control.' : '',
    `Screen: ${ask.page?.url ?? '?'}`,
    `Element: ${JSON.stringify(ask.element ?? {})}`,
    `Subtree, tokens and width: ${JSON.stringify(ask.context ?? {})}`,
    refNote,
    skillNote,
    where,
  ].filter(Boolean).join('\n')
}

// ---------- design skills ----------
// The design skills the person has installed (from ~/.claude/skills or ~/.agents/skills, e.g. ones from the
// ui-skills registry) are what the designer and variations agents work from: the person picks them in the panel,
// or the agent picks the one that fits. Their files are copied into .ui-tweaks/skills/ so the agents read them
// inside the project. The agents only read them: no scripts, and variations still return JSON.
export type DesignSkill = { name: string; dir: string; label: string; lens: string }
export const DESIGN_CATALOG: { name: string; label: string; lens: string }[] = [
  { name: 'impeccable', label: 'Impeccable', lens: 'craft standards, with playbooks to go bolder, quieter (distill), more colourful, or rework layout and type' },
  { name: 'emil-design-eng', label: 'Emil Kowalski', lens: 'polish and restraint: the invisible details, component craft, purposeful motion' },
  { name: 'apple-design', label: 'Apple', lens: 'fluid, physical, materials and depth, typography' },
]
export const DESIGN_SKILLS = DESIGN_CATALOG.map(s => s.name)
const SKILL_COPY = '.ui-tweaks/skills'

export function designSkillNote(skills: DesignSkill[], kind: Ask['kind'], chosen: string[] = []): string {
  const where = (s: DesignSkill) => `${SKILL_COPY}/${s.name}/SKILL.md`
  const picked = skills.filter(s => chosen.includes(s.name))
  const json = kind === 'edit' ? '' : " Don't run their scripts or edit files: your answer is still only the JSON."
  if (picked.length) {
    const list = picked.map(s => `${s.label} (${s.name}: ${s.lens}) at ${where(s)}`).join('; ')
    return kind === 'edit'
      ? `Design skills chosen by the person: ${list}. Read each SKILL.md first (and the references it points to that fit this change), and make the change the way they say: every visual decision should trace to them. Keep the app's identity; don't run their scripts.`
      : `Design skills chosen by the person: ${list}. Read each SKILL.md first, and the references it points to that fit the direction. Spread the variations across them, each applying one: set "skill" to its name, and make "why" name the principle from it you applied. Don't invent taste of your own: every choice should trace to the skill.${json}`
  }
  const list = skills.map(s => `${s.name} (${s.label}: ${s.lens}) at ${where(s)}`).join('; ')
  return kind === 'edit'
    ? `Installed design skills: ${list}. Pick the one that fits this change best (two at most), read its SKILL.md and the references it points to that fit, and follow it; keep the app's identity; don't run its scripts.`
    : `Installed design skills: ${list}. Pick the one that fits this element and direction best (two at most, for two clearly different angles), read its SKILL.md and the references it points to that fit, and ground every variation in it: set "skill" to its name, and make "why" name the principle you applied. Don't invent taste of your own: every choice should trace to the skill.${json}`
}

let designSkills: DesignSkill[] | null = null
async function findDesignSkills($: EngineInterface): Promise<DesignSkill[]> {
  if (designSkills !== null) return designSkills
  const home = await $.env.get('HOME').catch(() => undefined)
  const found: DesignSkill[] = []
  for (const s of DESIGN_CATALOG) {
    const dirs = [projectRoot && `${projectRoot}/.claude/skills/${s.name}`, home && `${home}/.claude/skills/${s.name}`, home && `${home}/.agents/skills/${s.name}`].filter(Boolean) as string[]
    for (const dir of dirs) {
      if (await $.fs.exists(`${dir}/SKILL.md`).catch(() => false)) {
        found.push({ ...s, dir })
        break
      }
    }
  }
  designSkills = found
  return found
}

// A skill's Markdown files (SKILL.md and its references), copied into .ui-tweaks/skills/<name>/.
async function copySkill($: EngineInterface, skill: DesignSkill) {
  let files = 0, bytes = 0
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > 3 || files >= 80) return
    const entries = await $.fs.list(dir).catch(() => [])
    for (const e of entries) {
      if (files >= 80 || bytes > 800_000 || e.name.startsWith('.')) continue
      const from = `${dir}/${e.name}`, to = rel ? `${rel}/${e.name}` : e.name
      if (/\.md$/i.test(e.name)) {
        const text = await $.fs.read(from).catch(() => null)
        if (text === null) continue
        files++
        bytes += text.length
        await $.fs.write(inProject(`${SKILL_COPY}/${skill.name}/${to}`), text).catch(() => {})
      } else if (e.kind === 'dir' || e.isLink) await walk(from, to, depth + 1)
    }
  }
  await walk(skill.dir, '', 0)
}
async function prepareSkills($: EngineInterface, ask: Ask): Promise<{ skills: DesignSkill[]; chosen: string[] }> {
  const skills = await findDesignSkills($)
  const chosen = (ask.skills ?? []).filter(n => skills.some(s => s.name === n)).slice(0, 3)
  // The person's picks, or (for the agent to choose from) every installed one's files.
  for (const s of skills) if (!chosen.length || chosen.includes(s.name)) await copySkill($, s)
  return { skills, chosen }
}

async function readAsksFile($: EngineInterface): Promise<Ask[]> {
  try {
    return (JSON.parse(await $.fs.read(inProject(ASKS))) as { asks?: Ask[] }).asks ?? []
  } catch {
    return []
  }
}

async function writeOutcome($: EngineInterface, id: string, outcome: AskOutcome) {
  await $.fs.write(inProject(askResult(id)), JSON.stringify(outcome, null, 2) + '\n')
}

/** Starts the oldest waiting ask, one at a time, never alongside an apply that edits files. */
// One start at a time, claimed before the first await: a Haiku apply and an ask (or two ticks of the
// timer) must not both see an empty slot while the other is still taking the lock.
let starting = false

async function runAsks($: EngineInterface) {
  if (starting) return
  starting = true
  try {
    await startNextAsk($)
  } finally {
    starting = false
  }
}

// What the main model gets for Send to Paper (or Figma). The captured HTML is close to Paper's rules already
// (inline styles, flex, absolute placement); the model finishes the job and writes it in pieces.
export function paperPrompt(files: Capture[], ask: Pick<Ask, 'whole' | 'page' | 'target' | 'title'>): string {
  const figma = ask.target === 'figma'
  const tool = figma ? 'Figma' : 'Paper'
  const from = ask.page?.url ? ` (from ${ask.page.url})` : ''
  const sizeOf = (f: Capture) => (f.width && f.height ? `${f.width}×${f.height}px` : 'its captured size')
  const first = files[0]?.title ?? 'Screen'
  const what = files.length > 1 ? (ask.whole ? `these ${files.length} screens` : `these ${files.length} versions of “${ask.title ?? first}” (its states and colour schemes)`) : ask.whole ? 'this screen' : `the element “${first}”`
  const list = files.map((f, i) => `${i + 1}. “${f.title}”, ${sizeOf(f)}: ${f.file}`).join('\n')
  const steps = figma
    ? `Steps: load the figma:figma-use and figma:figma-generate-design skills first and follow them. Work in the Figma file I have open. For each capture, build a frame named as listed, at its size, laid out left to right in this order with 80px between them, matching the HTML exactly with auto layout (flex), its fills, strokes, radii, effects and text styles; use the file's variables and styles where one matches a captured value exactly. If Figma's MCP server isn't connected or authorized, say so (it's authorized with /mcp) and stop.`
    : `Steps: read Paper's guide first (get_guide "paper-mcp-instructions") if you haven't this session, and get_basic_info for the file. For each capture, create an artboard named as listed, at its size, with the root's background, laid out left to right in this order. Then write its HTML into it with write_html, one visual group per call (a header, a row, a card), top to bottom, keeping the captured styles and text.`
  return [
    `Put ${what}${from} into my open ${tool} file, as editable layers that look exactly like they do in the app.`,
    `The UI tweaks panel captured ${files.length > 1 ? 'them' : 'it'} as HTML: every style is inline from what the browser computed, block flows and grids are already flex, absolute things are placed against their parent (which is relative), layer-name attributes carry component and class names, and the app's images are paper-asset:// paths to local files.\n${list}`,
    steps,
    figma
      ? ''
      : `If the file has tokens (get_basic_info lists them), use var(--name) wherever a captured value equals a token's value exactly, so the layers stay linked to the design system.`,
    `Fix what ${tool} doesn't take as you go: no margin (turn it into the parent's padding or gap), no display:grid, no display:inline outside text spans, no tables. Keep the fonts, colours, sizes and spacing as captured; don't redesign or tidy anything.`,
    figma
      ? `When it's all in, screenshot the frames, fix anything clipped or out of place, and tell me in one line that it's in Figma.`
      : `When it's all in, take a get_screenshot of each artboard, fix anything clipped or out of place (set an artboard to height fit-content if content runs past it), call finish_working_on_nodes, and tell me in one line that it's in Paper.`,
  ].filter(Boolean).join('\n\n')
}

// Pull changes back: what was designed in Paper (or Figma) goes into the source.
export function pullPrompt(ask: Pick<Ask, 'page' | 'target' | 'title' | 'file'>, root: string, original: string | null): string {
  const figma = ask.target === 'figma'
  const tool = figma ? 'Figma' : 'Paper'
  const which = ask.title ? `the ${figma ? 'frame' : 'artboard'} I have selected in ${tool}, or else the one named “${ask.title}”` : `the ${figma ? 'frame' : 'artboard'} I have selected in ${tool}`
  const read = figma
    ? `Load the figma:figma-design-to-code skill and read the design with Figma's tools (get_design_context, get_variable_defs, get_screenshot) for exact values. If Figma's MCP server isn't connected or authorized, say so (it's authorized with /mcp) and stop.`
    : `Read Paper's guide first (get_guide "paper-mcp-instructions") if you haven't this session, then read the design with get_selection, get_jsx, get_computed_styles and get_screenshot for exact values; never read sizes or colours from a screenshot.`
  return [
    `Bring the design changes from ${which} into the app's source${ask.page?.url ? ` (the screen at ${ask.page.url})` : ''}. The project is ${root}.`,
    read,
    original
      ? `What the app looked like when it was sent to ${tool} is captured at ${original} (HTML with every style inline). Compare the design with it: the differences are what was designed. Change only those in the source, nothing that's the same.`
      : `There's no capture of how it looked before, so compare the design with the running screen's source and change only what differs.`,
    `Make the changes the way the project is written: its existing CSS files, tokens (CSS variables) and components, editing rules rather than adding inline styles, and keeping data, props and handlers. A changed text that comes from data stays data. Then tell me in a short list what you changed, and anything you left because it couldn't map to the code.`,
  ].join('\n\n')
}

// Design tokens to Paper or Figma, or their changes back into the CSS.
export function tokensPrompt(ask: Pick<Ask, 'direction' | 'target'>, file: string, root: string): string {
  const figma = ask.target === 'figma'
  const tool = figma ? 'Figma' : 'Paper'
  const read = figma
    ? `Load the figma:figma-use skill first and follow it. If Figma's MCP server isn't connected or authorized, say so (it's authorized with /mcp) and stop.`
    : `Read Paper's guide first (get_guide "paper-mcp-instructions") if you haven't this session, then get_tokens for the open file.`
  const saved = `The project's design tokens are at ${file}: each has its CSS name, a category, and a value per mode (the first mode is the base, e.g. ":root"; others like dark), with the file and line where it's declared. The project is ${root}.`
  if (ask.direction === 'pull') {
    return [
      `Bring the token changes made in my open ${tool} file back into the project's CSS.`,
      saved,
      read,
      figma
        ? `Read the file's variables (get_variable_defs, or the variables API through figma-use) and match them to the project's tokens by name (a variable "color/brand" or "--color-brand" is the token --color-brand).`
        : `Match Paper's tokens to the project's by name.`,
      `For each token whose value differs, change it in the CSS at the file and line listed (in that mode's block); a token that's new in ${tool} goes into the base mode's block next to its category. Leave tokens that are the same, and never delete one. Then tell me in a short list what changed.`,
    ].join('\n\n')
  }
  return [
    `Put the project's design tokens into my open ${tool} file, so designs there use the same names and values as the code.`,
    saved,
    read,
    figma
      ? `Create (or update) a variable collection named "Tokens" with one mode per project mode, and a variable per token: colours as COLOR, lengths as FLOAT in px, others as STRING; name them by category, e.g. "color/brand" for --color-brand, and set each mode's value (resolve var() references to the token they point at, as an alias where you can).`
      : `Create the tokens that don't exist yet with create_tokens and update the ones that do with set_tokens, keeping each CSS name (with its leading --). Where a value is var(--other), use the value it resolves to unless Paper takes references. If Paper's tokens have modes, set each mode's value; if not, use the base mode and tell me which modes were left out.`,
    `Don't remove or rename tokens that are already in the file. When it's done, tell me in one line how many were added and updated.`,
  ].join('\n\n')
}

async function startNextAsk($: EngineInterface) {
  const current = await read($, askRun)
  if (current !== null) {
    if ((await $.clock.now()) - current.startedAt > STUCK_MS) {
      await writeOutcome($, current.id, { status: 'failed', error: 'Took too long; try again.' })
      if (current.kind === 'edit') await releaseLock($)
      await update($, askRun, () => null)
    }
    return
  }
  if ((await read($, run)) !== null) return
  let next: Ask | undefined
  for (const a of await readAsksFile($)) {
    if ((await $.fs.read(inProject(askResult(a.id))).catch(() => null)) === null) {
      next = a
      break
    }
  }
  if (!next) return
  // A review page to publish: the main model does it (it has the Artifact tool), in a turn of its own.
  if (next.kind === 'publish') {
    const file = next.file ? inProject(next.file) : null
    if (!file) return void (await writeOutcome($, next.id, { status: 'failed', error: 'No review file.' }))
    const title = next.title ?? 'Design review'
    await writeOutcome($, next.id, { status: 'done', summary: `Asked Claude to publish "${title}"; the link appears in Claude Code.` })
    $.clock.after(50, () =>
      void $.prompt.submit({
        text:
          `Publish the design review page at ${file} as a private Artifact titled "${title}", and give me its link. It's a self-contained HTML page the UI tweaks studio wrote (screens of the app, side by side with another version): publish it as it is, without rewriting or redesigning it.`,
      }),
    )
    $.ui.toast(`Publishing the review "${title}"…`)
    return
  }
  // An element or screen to place in Paper: the main model does it (it has the Paper tools), in a turn of its own.
  if (next.kind === 'paper') {
    const files = (next.files ?? []).map((f) => ({ ...f, file: inProject(f.file) }))
    if (!files.length) return void (await writeOutcome($, next.id, { status: 'failed', error: 'No captured file.' }))
    const tool = next.target === 'figma' ? 'Figma' : 'Paper'
    await writeOutcome($, next.id, { status: 'done', summary: `Claude Code is placing ${files.length > 1 ? `all ${files.length}` : 'it'} in your open ${tool} file.` })
    $.clock.after(50, () => void $.prompt.submit({ text: paperPrompt(files, next) }))
    $.ui.toast(`Sending ${files.length > 1 ? `${files.length} captures` : `"${next.title ?? files[0]?.title ?? 'Screen'}"`} to ${tool}…`)
    return
  }
  // Tokens to the design tool, or back: the main model too.
  if (next.kind === 'tokens') {
    const tool = next.target === 'figma' ? 'Figma' : 'Paper'
    if (!next.file) return void (await writeOutcome($, next.id, { status: 'failed', error: 'No saved tokens.' }))
    await writeOutcome($, next.id, { status: 'done', summary: next.direction === 'pull' ? `Claude Code is bringing ${tool}'s token changes into your CSS.` : `Claude Code is putting your tokens into ${tool}.` })
    $.clock.after(50, () => void $.prompt.submit({ text: tokensPrompt(next, inProject(next.file ?? ''), projectRoot ?? '.') }))
    $.ui.toast(next.direction === 'pull' ? `Pulling tokens from ${tool}…` : `Sending tokens to ${tool}…`)
    return
  }
  // Changes made in the design tool, back into the source: the main model again (it has the design tools).
  if (next.kind === 'paper-pull') {
    const tool = next.target === 'figma' ? 'Figma' : 'Paper'
    await writeOutcome($, next.id, { status: 'done', summary: `Claude Code is bringing the ${tool} changes into the code.` })
    $.clock.after(50, () => void $.prompt.submit({ text: pullPrompt(next, projectRoot ?? '.', next.file ? inProject(next.file) : null) }))
    $.ui.toast(`Pulling changes from ${tool}…`)
    return
  }
  // A design change, or a states page: both edit files, so they take the lock and run the designer.
  const edits = next.kind === 'edit' || next.kind === 'states'
  if (edits) {
    if (!(await takeLock($))) return
    snapshots.clear()
    const jsx = /^(.*):\d+$/.exec(next.element?.react?.jsxSource ?? '')
    if (jsx?.[1]) {
      const file = next.dir ? `${next.dir}/${jsx[1]}` : inProject(jsx[1])
      const text = await $.fs.read(file).catch(() => null)
      if (text !== null) snapshots.set(file, text)
    }
  }
  const { skills, chosen } = await prepareSkills($, next)
  const startedAt = await $.clock.now()
  await writeOutcome($, next.id, { status: 'running', startedAt })
  // A concept runs like variations: the same agent and JSON answer, nothing edited.
  await update($, askRun, () => ({ id: next.id, kind: (edits ? 'edit' : 'variations') as 'edit' | 'variations', startedAt, instruction: next.instruction || (next.kind === 'states' ? 'Every state' : ''), ...(next.dir ? { dir: next.dir } : {}) }))
  const started = await $.agent.spawn({
    subagentType: edits ? DESIGNER : VARIATOR,
    model: 'sonnet',
    description: next.kind === 'edit' ? 'Design change' : next.kind === 'states' ? 'Every state' : next.kind === 'concept' ? 'Concept screen' : 'Design variations',
    prompt: askPrompt(next, projectRoot, skills, chosen),
    ...(next.dir ?? projectRoot ? { cwd: next.dir ?? projectRoot! } : {}),
  })
  if ('deny' in started) {
    await writeOutcome($, next.id, { status: 'failed', error: `Could not start: ${String(started.deny)}` })
    if (edits) await releaseLock($)
    await update($, askRun, () => null)
    return
  }
  await update($, askRun, r => (r ? { ...r, agentId: started.agentId } : r))
  $.ui.toast(next.kind === 'states' ? 'Claude is rendering every state of the component…' : next.kind === 'edit' ? `Claude is designing: ${next.instruction.slice(0, 60)}` : next.kind === 'concept' ? `Claude is designing a new screen: ${next.instruction.slice(0, 50)}` : 'Claude is sketching variations…')
}

/** A states page's report: where it opens, its states (group and __state value), what's missing, its folder. */
export function statesReport(report: Record<string, unknown> | null): Pick<AskOutcome, 'url' | 'states' | 'missing' | 'folder'> {
  if (!report || !Array.isArray(report.states)) return {}
  const url = typeof report.url === 'string' && /^\/[^\s"<>]*$/.test(report.url) ? report.url.slice(0, 300) : undefined
  const states = (report.states as unknown[])
    .map(x => x as { group?: unknown; name?: unknown })
    .filter(x => typeof x.name === 'string' && /^[\w.:-]{1,60}$/.test(x.name))
    .map(x => ({ group: String(x.group ?? 'States').slice(0, 40), name: String(x.name) }))
    .slice(0, 40)
  if (!url || !states.length) return {}
  const missing = Array.isArray(report.missing) ? (report.missing as unknown[]).filter(m => typeof m === 'string').map(m => String(m).slice(0, 80)).slice(0, 20) : []
  const folder = typeof report.folder === 'string' ? report.folder.slice(0, 200) : undefined
  return { url, states, missing, ...(folder ? { folder } : {}) }
}

/** What the panel shows for a finished ask, from the agent's answer and the files it changed. */
export function askOutcome(kind: Ask['kind'], answer: string, changed: string[]): AskOutcome {
  const report = lastJson(answer)
  if (kind === 'edit') {
    const summary = typeof report?.summary === 'string' ? report.summary : ''
    const needs = typeof report?.needs === 'string' && report.needs ? report.needs : undefined
    const st = statesReport(report)
    if (changed.length) return { status: 'done', summary, files: changed, ...st }
    // A clear report with nothing to change (e.g. "these screens are already set up") is a finished ask, not a failure.
    if (!needs && summary) return { status: 'done', summary, files: [], ...st }
    return { status: 'failed', summary, ...(needs ? { needs } : { error: 'No files changed.' }) }
  }
  const variants = cleanVariants(report?.variants)
  // An empty list on purpose (asked for missing states, and none are): say so rather than "try again".
  if (!variants.length && Array.isArray(report?.variants) && !report.variants.length) return { status: 'failed', error: 'Nothing to add: it already handles every state that applies.' }
  return variants.length ? { status: 'done', variants } : { status: 'failed', error: 'No usable variations came back; try again.' }
}

async function finishAsk($: EngineInterface, answer: string) {
  const current = await read($, askRun)
  if (current === null) return
  let names: string[] = []
  if (current.kind === 'edit') {
    const files = await changedFiles($)
    // A canvas copy's changes stay out of the project's History: Apply (to a branch) or Delete is their undo.
    if (!current.dir) await recordApply($, files.length ? 1 : 0, files, 'claude', current.instruction ? `Claude: ${current.instruction}` : undefined)
    await releaseLock($)
    names = files.map(f => f.path.split('/').at(-1) ?? f.path)
  }
  const outcome = askOutcome(current.kind, answer, names)
  await writeOutcome($, current.id, outcome)
  if (current.kind === 'edit') $.ui.toast(outcome.status === 'done' ? `Claude changed ${names.join(', ')}` : `Claude made no change${outcome.needs ? `: ${outcome.needs}` : ''}`)
  await update($, askRun, () => null)
}

// Repeated in each spawn, so a session whose applier was registered before these rules still follows them.
const STRUCTURE_NOTE = ' A tweak with "move", "remove", "insert" or "props" is in scope even with no CSS changes: move puts the JSX element (with its children) directly before/after move.anchor (anchor.react.jsxSource) in the same parent; remove deletes it; insert adds new JSX as insert describes; props edits the component usage at component.usedAt. For siblings from one .map(), change the literal array or skip.'

export function claudePrompt(summary: PendingTweaks): string {
  const skippedNote = summary.skipped.length
    ? ` Haiku skipped ${summary.skipped.length} of them; each skipped tweak says why in its "skipped" field.`
    : ''
  return [
    `Apply the UI tweaks in ${inProject(FILE)}: ${summary.changes} change(s) on ${summary.elements} element(s), page ${summary.pages.join(', ')}.${skippedNote}`,
    'Each tweak names its JSX line (element.react.jsxSource) and the CSS rules setting each property (changes[prop].authoredIn, most specific first). Edit that source so it renders each `to` value; no inline overrides. A tweak with move puts the JSX of the element before/after move.anchor; remove deletes the JSX of the element. Scope changes to this element when the rule is shared, unless the note says otherwise. If a value would be hidden by another property, ask me what I meant instead of guessing.',
    `When done, delete ${inProject(FILE)}, reload the browser pane to check, and list what changed per file.`,
  ].join('\n')
}

async function readPending($: EngineInterface): Promise<PendingTweaks | null> {
  try {
    return summarize(await $.fs.read(inProject(FILE)))
  } catch {
    return null
  }
}

async function readHistory($: EngineInterface): Promise<HistoryEntry[]> {
  try {
    return (JSON.parse(await $.fs.read(inProject(HISTORY))) as { entries?: HistoryEntry[] }).entries ?? []
  } catch {
    return []
  }
}

// Line counts per apply id: slot files can be large, so each is read once.
const statsById = new Map<string, FileStat[]>()

async function syncLastApply($: EngineInterface) {
  const last = (await readHistory($)).at(-1)
  let next: LastApply | null = null
  if (last) {
    if (!statsById.has(last.id)) {
      const saved = JSON.parse(await $.fs.read(inProject(last.slot)).catch(() => '{"files":[]}')) as SlotFile
      statsById.set(last.id, saved.files.map(f => ({ path: f.path, ...lineStats(f.before, f.after) })))
    }
    next = { id: last.id, by: last.by, count: last.count, files: statsById.get(last.id) ?? [] }
  }
  if (JSON.stringify(next) !== JSON.stringify(await read($, lastApply))) await update($, lastApply, () => next)
}

/** The files the running Haiku apply changed, from the copies taken before its edits. */
async function changedFiles($: EngineInterface): Promise<SlotFile['files']> {
  const files: SlotFile['files'] = []
  for (const [path, before] of snapshots) {
    const after = await $.fs.read(path).catch(() => null)
    if (after !== null && after !== before) files.push({ path, before, after })
  }
  snapshots.clear()
  return files
}

type LogItem = { at: number; id: string; element: string; by: 'haiku'; outcome: string; props?: string[]; reason?: string; files?: string[] }

async function appendLog($: EngineInterface, items: LogItem[]) {
  if (items.length === 0) return
  let entries: unknown[] = []
  try {
    entries = (JSON.parse(await $.fs.read(inProject(LOG))) as { entries?: unknown[] }).entries ?? []
  } catch {
    // No log yet.
  }
  await $.fs.write(inProject(LOG), JSON.stringify({ entries: [...entries, ...items].slice(-300) }, null, 2) + '\n')
}

async function recordApply($: EngineInterface, count: number, files: SlotFile['files'], by: HistoryEntry['by'] = 'haiku', what?: string) {
  if (files.length === 0) return
  const entries = await readHistory($)
  const lastSlot = Number(/(\d+)\.json$/.exec(entries.at(-1)?.slot ?? '')?.[1] ?? -1)
  const slot = `.ui-tweaks/history/slot-${(lastSlot + 1) % SLOTS}.json`
  const at = await $.clock.now()
  const id = `h${at.toString(36)}`
  await $.fs.write(inProject(slot), JSON.stringify({ id, files } satisfies SlotFile))
  const next = [...entries.filter(e => e.slot !== slot), { id, at, by, count, slot, files: files.map(f => f.path), ...(what ? { what: what.slice(0, 200) } : {}) }]
  await $.fs.write(inProject(HISTORY), JSON.stringify({ entries: next.slice(-SLOTS) }, null, 2) + '\n')
  await syncLastApply($)
}

/** Puts back the files Haiku's newest apply changed, unless one has changed since. */
async function undoLastApply($: EngineInterface): Promise<string> {
  const entries = await readHistory($)
  const last = entries.at(-1)
  if (!last) return 'There is no apply to undo.'
  const saved = JSON.parse(await $.fs.read(inProject(last.slot))) as SlotFile
  if (saved.id !== last.id) return 'The undo history is out of date; nothing was changed.'
  const changed: string[] = []
  for (const f of saved.files) if ((await $.fs.read(f.path).catch(() => null)) !== f.after) changed.push(f.path)
  if (changed.length) {
    return `Not undone: ${changed.map(p => p.split('/').at(-1)).join(', ')} changed after the apply. Undo by hand or with Claude.`
  }
  for (const f of saved.files) await $.fs.write(f.path, f.before)
  await $.fs.write(inProject(HISTORY), JSON.stringify({ entries: entries.slice(0, -1) }, null, 2) + '\n')
  await syncLastApply($)

  if ((await read($, diffView))?.id === last.id) await $.ui.close({ id: DIFF_PANE })

  return `Undid the last apply: ${saved.files.map(f => f.path.split('/').at(-1)).join(', ')} restored.`
}

async function openDiff($: EngineInterface) {
  const last = (await readHistory($)).at(-1)
  if (!last) return
  const saved = JSON.parse(await $.fs.read(inProject(last.slot))) as SlotFile
  const cwd = projectRoot ?? (await $.session.cwd())
  const rel = (p: string) => (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p)
  await update($, diffView, () => ({ id: last.id, files: saved.files.map(f => ({ path: rel(f.path), diff: unifiedDiff(rel(f.path), f.before, f.after) })) }))
  await $.ui.open({ id: DIFF_PANE, title: 'UI tweaks: last apply' })
}

// "A session is listening": the panel warns when tweaks wait and nothing has written this lately.
const LISTENER = '.ui-tweaks/listener.json'
let heardAt = 0
async function heartbeat($: EngineInterface) {
  if (projectRoot === null) return
  const now = await $.clock.now()
  if (now - heardAt < 10000) return
  heardAt = now
  // The installed design skills ride along, so the panel can offer them.
  const skills = (await findDesignSkills($)).map(({ name, label, lens }) => ({ name, label, lens }))
  await $.fs.write(inProject(LISTENER), JSON.stringify({ at: now, session: me, skills })).catch(() => {})
}

async function refresh($: EngineInterface) {
  if (!applierRegistered) await registerApplier($)
  await devServer($)
  await heartbeat($)
  await syncLastApply($)
  const next = await readPending($)
  const current = await read($, run)
  if (current !== null && (await $.clock.now()) - current.startedAt > STUCK_MS) {
    await setRun($, () => null)
    await releaseLock($)
  }
  // Send to Claude in the browser applies right away: start Haiku on tweaks it has not tried yet.
  const asking = await read($, askRun)
  if (next !== null && (await read($, run)) === null && (asking === null || asking.kind === 'variations')) {
    const tried = await read($, attempted)
    const fresh = next.tweakIds.filter(id => !tried.includes(id) && !next.skipped.some(s => s.id === id))
    if (fresh.length && !starting) {
      starting = true
      void applyWithHaiku($, fresh).finally(() => (starting = false))
    }
  }
  if (!starting) await runAsks($)
  const before = await read($, pending)
  if (JSON.stringify(next) === JSON.stringify(before)) return
  const isNew = next !== null && next.tweakIds.some(id => !(before?.tweakIds ?? []).includes(id))
  await update($, pending, () => next)
  // A main-model run is done once its tweaks have left the file.
  const latest = await read($, run)
  if (latest?.by === 'claude' && !latest.tweakIds.some(id => next?.tweakIds.includes(id))) {
    await setRun($, () => null)
  }
  if (isNew && latest === null) $.ui.toast(`UI tweaks arrived from the browser: ${next.changes} change(s)`)
}

async function takeLock($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now()
  const held = await $.fs.read(inProject(LOCK)).then(t => JSON.parse(t) as { owner?: string | null; at?: number }).catch(() => ({}) as { owner?: string | null; at?: number })
  if (held.owner && held.owner !== me && now - (held.at ?? 0) < STUCK_MS) return false
  await $.fs.write(inProject(LOCK), JSON.stringify({ owner: me, at: now }))
  await $.clock.sleep(300)
  // Another session may have written at the same moment: the last write wins, the other backs off.
  const after = await $.fs.read(inProject(LOCK)).then(t => JSON.parse(t) as { owner?: string }).catch(() => ({}) as { owner?: string })
  return after.owner === me
}

async function releaseLock($: EngineInterface) {
  const held = await $.fs.read(inProject(LOCK)).then(t => JSON.parse(t) as { owner?: string }).catch(() => ({}) as { owner?: string })
  if (held.owner === me) await $.fs.write(inProject(LOCK), JSON.stringify({ owner: null, at: 0 }))
}

/** Copies of the files the tweaks point at (their CSS rules and JSX lines), taken before Haiku edits. */
async function snapshotTargets($: EngineInterface, ids: string[]) {
  snapshots.clear()
  const cwd = projectRoot ?? (await $.session.cwd())
  const abs = (p: string) => (p.startsWith('/') ? p : `${cwd}/${p}`)
  const batches = (JSON.parse(await $.fs.read(inProject(FILE))) as PendingFile).batches ?? []
  const files = new Set<string>()
  for (const b of batches) {
    ;(b.tweaks ?? []).forEach((t, i) => {
      if (!ids.includes(tweakId(b, t, i))) return
      for (const c of Object.values(t.changes ?? {})) for (const r of c.authoredIn ?? []) if (r.file && !r.file.startsWith('<')) files.add(abs(r.file))
      const jsx = /^(.*):\d+$/.exec(t.element?.react?.jsxSource ?? '')
      if (jsx?.[1]) files.add(abs(jsx[1]))
    })
  }
  for (const f of files) {
    const text = await $.fs.read(f).catch(() => null)
    if (text !== null) snapshots.set(f, text)
  }
}

async function applyWithHaiku($: EngineInterface, ids?: string[], retryNote?: string): Promise<string> {
  const summary = await readPending($)
  if (summary === null) return `No UI tweaks are waiting (${FILE} is empty or missing).`
  if ((await read($, run)) !== null) return 'An apply is already running; wait for it to finish.'
  if ((await read($, askRun))?.kind === 'edit') return 'Claude is making a design change; wait for it to finish.'
  const todo = ids ?? summary.tweakIds.filter(id => !summary.skipped.some(s => s.id === id))
  if (todo.length === 0) return 'Haiku already skipped every waiting tweak; use "Send to Claude".'
  if (!(await takeLock($))) return 'Another Claude Code session is applying tweaks in this project.'
  await snapshotTargets($, todo)
  const startedAt = await $.clock.now()
  await setRun($, () => ({ by: 'haiku' as const, tweakIds: todo, startedAt }))
  await update($, attempted, list => [...new Set([...list, ...todo])].slice(-500))
  const started = await $.agent.spawn({
    subagentType: APPLIER,
    model: 'haiku',
    description: 'Apply UI tweaks',
    prompt: `Apply these tweak ids from ${inProject(FILE)}: ${todo.join(', ')}. Ignore any other tweaks in the file.${retryNote ? ` ${retryNote}` : ''}${STRUCTURE_NOTE}${projectRoot ? ` The project is ${projectRoot}: file paths in the tweaks (src/..., file:line) are relative to it.` : ''}`,
  })
  if ('deny' in started) {
    await setRun($, () => null)
    await releaseLock($)
    return `Could not start Haiku: ${String(started.deny)}`
  }
  await setRun($, r => (r ? { ...r, agentId: started.agentId } : r))

  return `Haiku is applying ${todo.length} UI tweak(s).`
}

async function applyWithClaude($: EngineInterface): Promise<string> {
  const summary = await readPending($)
  if (summary === null) return `No UI tweaks are waiting (${FILE} is empty or missing).`
  if ((await read($, run)) !== null) return 'An apply is already running; wait for it to finish.'
  if ((await read($, askRun))?.kind === 'edit') return 'Claude is making a design change; wait for it to finish.'
  const startedAt = await $.clock.now()
  await setRun($, () => ({ by: 'claude' as const, tweakIds: summary.tweakIds, startedAt }))
  // Submitted once the caller returns: a command.run hook may not submit while it holds the turn.
  $.clock.after(50, () => void $.prompt.submit({ text: claudePrompt(summary) }))

  return `Sending ${summary.changes} UI tweak(s) to Claude.`
}

async function finishHaiku($: EngineInterface, answer: string) {
  const files = await changedFiles($)
  const report = parseReport(answer)
  const runIds = (await read($, run))?.tweakIds ?? []
  await releaseLock($)
  if (report === null) {
    // Nothing to check its edits against: undo them rather than keep changes nobody verified.
    for (const f of files) await $.fs.write(f.path, f.before).catch(() => {})
    await setRun($, () => null)
    $.ui.toast(`Haiku finished without a report${files.length ? '; its edits were undone' : ''}. The tweaks are still waiting.`)
    return
  }

  // Trust the files, not the report: a tweak counts as applied only if its new values are in them.
  let tweaks = new Map<string, Tweak>()
  let text = ''
  try {
    text = await $.fs.read(inProject(FILE))
    const batches = (JSON.parse(text) as PendingFile).batches ?? []
    tweaks = new Map(batches.flatMap(b => (b.tweaks ?? []).map((t, i) => [tweakId(b, t, i), t] as const)))
  } catch {
    // The file is gone: nothing to check against.
  }
  const applied: string[] = []
  const skipped = [...report.skipped]
  for (const id of report.applied) {
    const tweak = tweaks.get(id)
    const why = tweak ? verifyTweak(tweak, files) : null
    if (why) skipped.push({ id, reason: `Not verified: ${why}` })
    else applied.push(id)
  }
  // Nothing checked out: put the files back, so a run never leaves half a change behind (a class with no rule).
  const unchecked = skipped.filter(s => s.reason.startsWith('Not verified'))
  const reverted = applied.length === 0 && files.length > 0
  if (reverted) {
    for (const f of files) await $.fs.write(f.path, f.before).catch(() => {})
  } else {
    const what = applied.map(id => {
      const t = tweaks.get(id) as { element?: { classes?: string[]; tag?: string }; changes?: Record<string, unknown> } | undefined
      const el = t?.element?.classes?.[0] ? '.' + t.element.classes[0] : t?.element?.tag ?? '?'
      return `${el} ${Object.keys(t?.changes ?? {}).join(', ')}`.trim()
    }).join('; ')
    await recordApply($, applied.length, files, 'haiku', what)
  }
  await setRun($, () => null)
  if (text) await $.fs.write(inProject(FILE), settle(text, applied, skipped))
  // One more try for tweaks whose edits didn't check out, told what went wrong.
  const retry = unchecked.map(s => s.id).filter(id => !retried.has(id))
  if (retry.length) {
    for (const id of retry) retried.add(id)
    const why = unchecked.filter(s => retry.includes(s.id)).map(s => `${s.id}: ${s.reason.replace(/^Not verified: /, '')}`).join('; ')
    const note = `A first attempt didn't put the new values into the source (${why}). Write each new value itself into a CSS rule that applies to the element (adding a class to its JSX when it has none, and the rule for that class), check the file holds it, and report only what you actually wrote.`
    $.clock.after(100, () => void applyWithHaiku($, retry, note))
  }

  const at = await $.clock.now()
  const label = (id: string) => {
    const el = tweaks.get(id)?.element
    return el ? (el.classes?.[0] ? '.' + el.classes[0] : (el.tag ?? '?')) : '?'
  }
  const fileNames = files.map(f => f.path.split('/').at(-1) ?? f.path)
  const unreported = runIds.filter(id => !applied.includes(id) && !skipped.some(s => s.id === id))
  await appendLog($, [
    ...applied.map(id => ({ at, id, element: label(id), by: 'haiku' as const, outcome: 'applied', files: fileNames })),
    ...skipped.map(s => ({ at, id: s.id, element: label(s.id), by: 'haiku' as const, outcome: 'skipped', reason: s.reason })),
    ...unreported.map(id => ({ at, id, element: label(id), by: 'haiku' as const, outcome: 'not reported' })),
  ])
  await refresh($)

  const summary =
    `Haiku applied ${applied.length} UI tweak(s)` +
    (skipped.length ? `, skipped ${skipped.length}` : '') +
    (reverted ? ' (its edits were undone, as none checked out)' : '') +
    (retry.length ? `; trying ${retry.length} again` : '')
  $.ui.toast(summary)
  if (skipped.length && !retry.length) void $.ui.notify(`${summary}: ${skipped[0]!.reason}`, { title: 'UI tweaks' })
}

// ---------- finding the project ----------
// The dev server announces itself in <project>/.ui-tweaks/server.json and in ~/.ui-tweaks/servers,
// so a session started in another folder still finds the project whose tweaks it should apply.
const SERVER = '.ui-tweaks/server.json'
// Tweaks already given their one automatic retry this session.
const retried = new Set<string>()
let serverUrl: string | null = null
let serverCheckedAt = 0

type ServerEntry = { url?: string; root?: string; at?: number }

async function answers($: EngineInterface, url: string): Promise<boolean> {
  const res = await $.http.fetch(`${url}/__ui-tweaks/status`).catch(() => null)
  return res?.ok ?? false
}

/** Finds the dev server (and so the project): the session's folder first, then the registry in ~/.ui-tweaks/servers. */
async function devServer($: EngineInterface): Promise<string | null> {
  const now = await $.clock.now()
  // Checked again every few seconds: servers come and go, and the session's own project wins once its
  // server is up (a server found while it was down must not keep this session on another project).
  if (serverCheckedAt !== 0 && now - serverCheckedAt < (serverUrl !== null ? 5000 : 3000)) return serverUrl
  serverCheckedAt = now
  const cwd = await $.session.cwd().catch(() => null)
  const own = await $.fs.read(cwd ? `${cwd}/${SERVER}` : SERVER).then(t => JSON.parse(t) as ServerEntry).catch(() => null)
  if (own?.url && (await answers($, own.url))) {
    serverUrl = own.url
    projectRoot = own.root ?? cwd
    return serverUrl
  }
  if (serverUrl !== null && (await answers($, serverUrl))) return serverUrl
  serverUrl = null
  const home = await $.env.get('HOME').catch(() => undefined)
  if (!home) return null
  const dir = `${home}/.ui-tweaks/servers`
  const entries = await $.fs.list(dir).catch(() => [])
  const servers: ServerEntry[] = []
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue
    const server = await $.fs.read(`${dir}/${entry.name}`).then(t => JSON.parse(t) as ServerEntry).catch(() => null)
    if (server?.url && server.root) servers.push(server)
  }
  servers.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  for (const server of servers) {
    if (await answers($, server.url!)) {
      serverUrl = server.url!
      projectRoot = server.root!
      return serverUrl
    }
  }
  return null
}

// Copies a file before the first edit of it by the running apply or design change, so it can be undone.
// A file the agent creates has an empty "before".
async function snapshotFor($: EngineInterface, agentId: string | undefined, file: string, isNew: boolean) {
  if (agentId === undefined || snapshots.has(file)) return
  const current = await read($, run)
  const asking = await read($, askRun)
  const ours = (current?.by === 'haiku' && (current.agentId ?? agentId) === agentId) || (asking?.kind === 'edit' && (asking.agentId ?? agentId) === agentId)
  if (!ours) return
  const before = await $.fs.read(file).catch(() => null)
  if (before !== null) snapshots.set(file, before)
  else if (isNew) snapshots.set(file, '')
}

// ---------- /studio ----------
// Opens the studio for this session's project: the project's own dev server's studio when the kit is
// installed there, otherwise the standalone studio (started here, in front of any dev server). In the
// desktop app Claude opens it in its browser pane; elsewhere it opens in the system browser.
const STUDIO_PORT = 5600
const STUDIO_URL = `http://localhost:${STUDIO_PORT}`
const KIT_SPEC = 'github:kenanaiahjj/tweak-kit'

type StudioConnection = { target: string | null; root: string | null; up: boolean }

async function studioConnection($: EngineInterface): Promise<StudioConnection | null> {
  const res = await $.http.fetch(`${STUDIO_URL}/__ui-tweaks/connection`).catch(() => null)
  if (!res?.ok) return null
  try {
    return JSON.parse(res.text) as StudioConnection
  } catch {
    return null
  }
}

let studioStarting = false
async function startStudio($: EngineInterface, root: string): Promise<string | null> {
  if (studioStarting) return null
  studioStarting = true
  // The kit the project has installed, if any; else the latest from GitHub.
  const local = `${root}/node_modules/ui-tweak-kit/cli.mjs`
  const hasLocal = await $.fs.read(local).then(() => true, () => false)
  const argv = hasLocal
    ? ['node', local, 'studio', '--root', root, '--port', String(STUDIO_PORT)]
    : ['npx', '-y', KIT_SPEC, 'studio', '--root', root, '--port', String(STUDIO_PORT)]
  let ended: string | null = null
  const out: string[] = []
  // The studio lives as long as this session (or until this mod reloads).
  void (async () => {
    try {
      const child = $.process.spawn({ argv, cwd: root })
      for await (const { text } of child) {
        out.push(text)
        if (out.length > 40) out.shift()
      }
      ended = out.join('').trim().split('\n').slice(-6).join('\n') || 'the studio stopped'
    } catch (error) {
      ended = String(error instanceof Error ? error.message : error)
    } finally {
      studioStarting = false
    }
  })()
  // npx fetches the kit the first time, so give it a while.
  const started = await $.clock.now()
  while ((await $.clock.now()) - started < 120000) {
    if (ended !== null) return `Couldn't start the studio:\n${ended}`
    if ((await studioConnection($)) !== null) return null
    await $.clock.sleep(500)
  }
  return 'The studio took over two minutes to start.'
}

async function showInBrowser($: EngineInterface, url: string): Promise<string> {
  const surfaces: readonly string[] = await $.session.surfaces().catch(() => [])
  if (surfaces.includes('desktop')) {
    // After the command returns: a command can't submit a turn while it holds this one.
    $.clock.after(50, () => void $.prompt.submit({ text: `Open ${url} in your browser pane (preview_start with that url). That's all: it's the UI tweaks studio, don't do anything else with it.` }))
    return 'opening it in the browser pane'
  }
  for (const cmd of [['open', url], ['xdg-open', url], ['cmd', '/c', 'start', '', url]]) {
    const r = await $.process.run(cmd, { timeoutMs: 5000 }).catch(() => null)
    if (r && r.exitCode === 0) return 'opened it in your browser'
  }
  return `open ${url} in your browser`
}

async function openStudio($: EngineInterface, arg: string): Promise<string> {
  const root = await $.session.cwd()
  const target = arg.trim() || null
  // The kit installed in the project: its dev server has the studio already.
  const own = await $.fs.read(`${root}/${SERVER}`).then(t => JSON.parse(t) as ServerEntry).catch(() => null)
  if (!target && own?.url && own.url !== STUDIO_URL && (await answers($, own.url))) {
    const how = await showInBrowser($, `${own.url}/__ui-tweaks/studio`)
    return `The studio is on your dev server (${own.url}): ${how}.`
  }
  if ((await studioConnection($)) === null) {
    const failed = await startStudio($, root)
    if (failed !== null) return failed
  }
  const res = await $.http.fetch(`${STUDIO_URL}/__ui-tweaks/connection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(target ? { target, root } : { root }),
  }).catch(() => null)
  if (!res) return "Couldn't reach the studio."
  const answer = (() => {
    try {
      return JSON.parse(res.text) as { up?: boolean; target?: string | null; error?: string }
    } catch {
      return {}
    }
  })()
  if (!res.ok) return `The studio didn't take that: ${answer.error ?? res.status}`
  const ready = !!answer.up
  const how = await showInBrowser($, `${STUDIO_URL}/__ui-tweaks/${ready ? 'studio' : 'connect'}`)
  if (ready) return `Studio for ${root} on ${target ?? answer.target}: ${how}.`
  if (target) return `Nothing answers at ${target} yet. The studio's start page is up (${how}): start your dev server there or here, then open it.`
  return `Studio for ${root}: ${how}. Give it your dev server's address, or press "Start its dev server". (Next time: /studio http://localhost:5173)`
}

// Registered at start, and again the first time a reloaded copy of this module runs, so prompt changes take effect.
let applierRegistered = false
async function registerApplier($: EngineInterface) {
  applierRegistered = true
  // Design skills aren't preloaded: each request names the ones to read (picked, or the agent's pick).
  await $.agent.register({
    name: 'designer',
    description: 'Makes a design change asked for in the ui-tweaks panel, in the source',
    prompt: DESIGNER_PROMPT,
    model: 'sonnet',
    tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
    maxTurns: 40,
  })
  await $.agent.register({
    name: 'variations',
    description: 'Proposes variations of an element: CSS changes or a rebuilt layout',
    prompt: VARIATIONS_PROMPT,
    model: 'sonnet',
    tools: ['Read', 'Grep', 'Glob'],
    omitClaudeMd: true,
    maxTurns: 20,
  })
  await $.agent.register({
    name: 'applier',
    description: 'Applies visual tweaks from the ui-tweaks overlay to source code',
    prompt: APPLIER_PROMPT,
    model: 'haiku',
    tools: ['Read', 'Grep', 'Glob', 'Edit'],
    omitClaudeMd: true,
    maxTurns: 30,
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await registerApplier($)
    await $.command.register({
      name: 'apply-tweaks',
      description: 'Apply the waiting browser tweaks with Haiku ("claude": main model; "undo": revert the last apply; "asks": run waiting Ask Claude requests)',
      argumentHint: '[claude|undo|asks]',
    })
    await $.command.register({
      name: 'studio',
      description: "Open the UI tweaks studio for this project (give your dev server's address, or pick it in the studio)",
      argumentHint: '[http://localhost:5173]',
    })
    $.clock.every(1500, () => void refresh($))
    await refresh($)

    return next(e)
  })

  // Only this mod starts the applier; keep it out of the main model's agent list.
  on('agent.offer', { agent: APPLIER }, () => ({ isOffered: false }))
  on('agent.offer', { agent: DESIGNER }, () => ({ isOffered: false }))
  on('agent.offer', { agent: VARIATOR }, () => ({ isOffered: false }))

  on('command.run', { command: 'studio' }, async ($, e) => ({ text: await openStudio($, e.args ?? '') }))

  on('command.run', { command: 'apply-tweaks' }, async ($, e) => {
    const arg = (e.args ?? '').trim()
    if (arg === 'undo') return { text: await undoLastApply($) }
    if (arg === 'asks') {
      await runAsks($)
      const asking = await read($, askRun)
      return { text: asking ? `Running the "Ask Claude" request ${asking.id}.` : 'No "Ask Claude" request is waiting (or an apply is running).' }
    }

    return { text: arg === 'claude' ? await applyWithClaude($) : await applyWithHaiku($) }
  })

  // Copy each file before Haiku's first edit of it in a run, so the apply can be undone.
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    await snapshotFor($, e.agentId, e.file_path, false)
    return next(e)
  })
  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    await snapshotFor($, e.agentId, e.file_path, true)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const current = await read($, run)
    if (current?.by === 'haiku' && e.agentId !== undefined && e.agentId === current.agentId) {
      await finishHaiku($, 'answer' in e ? e.answer : '')
    }
    const asking = await read($, askRun)
    if (asking !== null && e.agentId !== undefined && e.agentId === asking.agentId) {
      await finishAsk($, 'answer' in e ? e.answer : '')
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: DIFF_PANE }, async ($, e) => {
    const { Box, Code, Text } = $.ui.resolve(e)
    const view = await read($, diffView)
    if (view === null) return <Text dimColor>No apply to show.</Text>

    return (
      <Box flexDirection="column">
        {view.files.map(f => (f.diff ? <Code format="diff" source={f.diff} path={f.path} /> : <Text dimColor>{f.path}: no changes</Text>))}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const summary = await read($, pending)
    const current = await read($, run)
    const last = await read($, lastApply)
    const { Box, Button, Text } = $.ui.resolve(e)

    if (summary === null && current === null) {
      if (last === null || last.id === (await read($, dismissedApply))) return next(e)
      return (
        <Box>
          <Text color="magenta">◆ </Text>
          {/* Who wrote it: the kit directly (no model), a Haiku agent, Claude, or a token edit. */}
          {last.by === 'direct' ? (
            <Text color="green">[direct · no AI] </Text>
          ) : last.by === 'claude' ? (
            <Text color="cyan">[Claude] </Text>
          ) : last.by === 'tokens' ? (
            <Text color="green">[tokens · no AI] </Text>
          ) : (
            <Text color="yellow">[Haiku agent] </Text>
          )}
          <Text>
            Applied {last.count} UI tweak{last.count === 1 ? '' : 's'}:{' '}
          </Text>
          {last.files.map(f => (
            <Text>
              {f.path.split('/').at(-1)} <Text color="green">+{f.added}</Text> <Text color="red">−{f.removed}</Text>{'  '}
            </Text>
          ))}
          <Button key="diff" label="Diff" hotkey="d" onPress={() => void openDiff($)} />
          <Button key="undo" label="Undo" hotkey="u" onPress={() => void undoLastApply($).then(text => $.ui.toast(text))} />
          <Button key="dismiss" label="Dismiss" plain onPress={() => void update($, dismissedApply, () => last.id)} />
        </Box>
      )
    }

    if (current !== null || summary === null) {
      const count = current?.tweakIds.length ?? 0
      return (
        <Box>
          <Text color="magenta">◆ </Text>
          {current?.by === 'claude' ? <Text color="cyan">[Claude] </Text> : <Text color="yellow">[Haiku agent] </Text>}
          <Text dimColor>
            {current?.by === 'claude' ? 'Claude' : 'Haiku'} is applying {count} UI tweak
            {count === 1 ? '' : 's'}…
          </Text>
        </Box>
      )
    }

    const fresh = summary.elements - summary.skipped.length
    const firstReason = summary.skipped[0]?.reason

    return (
      <Box flexDirection="column">
        <Box>
          <Text color="magenta">◆ </Text>
          <Text>
            UI tweaks: {summary.changes} change{summary.changes === 1 ? '' : 's'} on {summary.elements} element
            {summary.elements === 1 ? '' : 's'}{' '}
          </Text>
          <Text dimColor>({summary.pages.join(', ')}) </Text>
          {fresh > 0 && (
            <Button key="haiku" label="Apply with Haiku" variant="primary" hotkey="a" onPress={() => void applyWithHaiku($)} />
          )}
          <Button key="claude" label="Send to Claude" hotkey="c" onPress={() => void applyWithClaude($)} />
        </Box>
        {firstReason !== undefined && (
          <Text dimColor>
            Haiku skipped {summary.skipped.length}: {firstReason}
          </Text>
        )}
      </Box>
    )
  })
}
