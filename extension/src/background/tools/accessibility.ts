import type { ToolResult } from '@bro/shared'
import {
  INTERACTIVE,
  REF_PATTERN,
  SnapshotStore,
  renderSnapshot,
  type AXNode,
  type FrameSnapshot,
  type RefTarget,
  type SnapshotOptions,
} from '../accessibility.js'
import { CDP_COMMAND_TIMEOUT_MS, CdpSessionClosed, cdpSession } from '../cdp.js'
import { collectLargeFrameAX } from '../ax-collect.js'
import { getBrowserFrames, sendToFrame, type BrowserFrame } from '../frames.js'
import { withInput, type Input } from '../input.js'
import { scrollAndObserve, scrollerFor } from '../scroll.js'
import { watchChanges } from '../changes.js'
import { inLivePage } from '../render-state.js'
import { dispatchTool } from '../tool-registry.js'
import { pressKey } from './computer.js'

const snapshots = new SnapshotStore()
chrome.tabs.onRemoved.addListener((tabId) => snapshots.clear(tabId))
const textResult = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
interface RemoteResult<T> {
  result: { value?: T; objectId?: string }
  exceptionDetails?: { text: string; exception?: { description?: string } }
}

function unwrap<T>(response: RemoteResult<T>): T {
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ?? response.exceptionDetails.text
    // Page stack frames point into serialized bro code; they never help the caller.
    throw new Error(detail.split('\n    at ')[0]!.replace(/^Error: /, ''))
  }
  return response.result.value as T
}

export function argsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected tool arguments object')
  return value as Record<string, unknown>
}
export function stringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${name} must be a nonempty string`)
  return value
}
function integerArg(
  args: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[name] ?? fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  return value
}

async function withNodeObject<T>(
  tabId: number,
  frame: BrowserFrame,
  backendNodeId: number,
  use: (objectId: string) => Promise<T>,
): Promise<T> {
  const world = await sendToFrame<{ executionContextId: number }>(
    tabId,
    frame,
    'Page.createIsolatedWorld',
    { frameId: frame.id, worldName: 'bro-refs', grantUniveralAccess: false },
  )
  const remote = await sendToFrame<{ object: { objectId?: string } }>(
    tabId,
    frame,
    'DOM.resolveNode',
    { backendNodeId, executionContextId: world.executionContextId },
  )
  const objectId = remote.object.objectId
  if (!objectId) throw new Error('Stale ref: node no longer resolves. Read a fresh snapshot.')
  try {
    return await use(objectId)
  } finally {
    await releaseRemote(tabId, frame, objectId)
  }
}

function releaseRemote(tabId: number, frame: BrowserFrame, objectId: string): Promise<void> {
  return sendToFrame(tabId, frame, 'Runtime.releaseObject', { objectId }).then(
    () => {},
    (error: unknown) => {
      // A closed session freed its objects with it (a password manager's new
      // frame closes it at any command), and a successful action may navigate
      // and destroy its own isolated world.
      if (error instanceof CdpSessionClosed) return
      if (
        !/Cannot find context|Cannot find object|Invalid remote object|Session.*not found/.test(
          String(error),
        )
      )
        throw error
    },
  )
}

function callNode<T>(
  tabId: number,
  frame: BrowserFrame,
  backendNodeId: number,
  fn: (this: Element, ...args: any[]) => T,
  args: unknown[],
): Promise<T> {
  return withNodeObject(tabId, frame, backendNodeId, async (objectId) =>
    unwrap(
      await sendToFrame<RemoteResult<T>>(tabId, frame, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(...args) { if (!this.isConnected) throw new Error('Stale ref: node is disconnected; read a fresh snapshot'); return (${fn.toString()}).apply(this, args); }`,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      }),
    ),
  )
}

/** The live frame and node of a ref; throws when its document has been replaced. */
export async function refNode(tabId: number, ref: string): Promise<{ frame: BrowserFrame; backendNodeId: number }> {
  const target = snapshots.resolve(tabId, ref)
  const frames = await getBrowserFrames(tabId)
  const frame = frames.find((f) => f.id === target.frameId)
  if (!frame || !frame.loaderId || frame.loaderId !== target.loaderId)
    throw new Error(`Stale ref ${ref}: its frame navigated or disappeared. Read a fresh snapshot.`)
  return { frame, backendNodeId: target.backendNodeId }
}

export async function withRef<T>(
  tabId: number,
  ref: string,
  fn: (this: Element, ...args: any[]) => T,
  args: unknown[] = [],
): Promise<T> {
  const { frame, backendNodeId } = await refNode(tabId, ref)
  try {
    return await callNode(tabId, frame, backendNodeId, fn, args)
  } catch (error) {
    if (
      /No node with given id|Could not find node|Cannot find context|Could not find object/.test(
        String(error),
      )
    )
      throw new Error(`Stale ref ${ref}: its node or document disappeared. Read a fresh snapshot.`)
    throw error
  }
}

export async function readAXPage(
  tabId: number,
  raw: unknown,
  matches?: Pick<SnapshotOptions, 'match' | 'maxMatches'>,
): Promise<ToolResult> {
  const args = argsObject(raw)
  const filter = args['filter'] ?? 'all'
  if (filter !== 'interactive' && filter !== 'all')
    throw new Error('filter must be interactive or all')
  const options: SnapshotOptions = {
    filter,
    depth: integerArg(args, 'depth', 20, 1, 100),
    maxChars: integerArg(args, 'maxChars', 8000, 1, 60000),
    compact: args['compact'] !== false,
    cursor: integerArg(args, 'cursor', 0, 0, 1_000_000),
    ...matches,
  }
  // Every scope failure starts "Scoped ref <ref>": act falls back to a page
  // observation on exactly these, because the scope itself was replaced.
  const scopeRef = args['refId'] === undefined ? undefined : stringArg(args, 'refId')
  let scope: RefTarget | undefined
  if (scopeRef) {
    try {
      scope = snapshots.resolve(tabId, scopeRef)
      await withRef(tabId, scopeRef, function () {
        return this.isConnected
      })
    } catch (error) {
      throw new Error(`Scoped ref ${scopeRef} is gone: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let collected: FrameSnapshot[]
  let note = ''
  try {
    collected = await readFrames(tabId, scope, scopeRef, options)
  } catch (error) {
    if (!(error instanceof DocumentChanged)) throw error
    // Observation is read-only and publishes no refs before this point, so one
    // reread of the new document is safe; a second change is reported.
    note = 'document changed during observe; reread\n'
    collected = await readFrames(tabId, scope, scopeRef, options).catch((again: unknown) => {
      throw again instanceof DocumentChanged
        ? new Error('Document changed during observation and again during its reread; wait, then observe again.')
        : again
    })
  }
  const result = renderSnapshot(snapshots, tabId, collected, {
    ...options,
    maxChars: Math.max(1, options.maxChars - note.length),
  })
  return textResult(note + result.text)
}

class DocumentChanged extends Error {}

async function readFrames(
  tabId: number,
  scope: RefTarget | undefined,
  scopeRef: string | undefined,
  options: SnapshotOptions,
): Promise<FrameSnapshot[]> {
  const frames = await getBrowserFrames(tabId)
  snapshots.reconcile(tabId, frames)
  if (scope && !frames.some((frame) => frame.id === scope.frameId && frame.loaderId === scope.loaderId))
    throw new Error(`Scoped ref ${scopeRef} is gone: its frame navigated or disappeared. Read a fresh snapshot.`)
  const collected: FrameSnapshot[] = []
  for (const frame of frames) {
    if (scope && scope.frameId !== frame.id) continue
    try {
      if (!frame.loaderId || !frame.url)
        throw new Error(
          'Frame has no committed document yet; observe again after navigation completes',
        )
      await sendToFrame(tabId, frame, 'Accessibility.enable', {})
      const incremental = await collectLargeFrameAX(tabId, frame, scope, scopeRef, options)
      let nodes: AXNode[]
      if (incremental) {
        nodes = incremental
      } else {
        const result = await sendToFrame<{ nodes: AXNode[] }>(
          tabId,
          frame,
          'Accessibility.getFullAXTree',
          { frameId: frame.id, ...(scope ? {} : { depth: options.depth }) },
        )
        nodes = result.nodes
        if (scope) {
          const root = nodes.find((n) => n.backendDOMNodeId === scope.backendNodeId)
          if (!root)
            throw new Error(`Scoped ref ${scopeRef} no longer has an accessibility node; read a fresh snapshot`)
          const descendants = new Set<string>()
          const byId = new Map(nodes.map((n) => [n.nodeId, n]))
          const visit = (n: AXNode): void => {
            if (descendants.has(n.nodeId)) return
            descendants.add(n.nodeId)
            for (const id of n.childIds ?? []) {
              const child = byId.get(id)
              if (child) visit(child)
            }
          }
          visit(root)
          nodes = nodes.filter((n) => descendants.has(n.nodeId))
        }
      }
      collected.push({ ...frame, nodes })
    } catch (error) {
      if (!frame.parentId || scope) throw error
      collected.push({ ...frame, nodes: [], error: String(error).slice(0, 240) })
    }
  }
  const currentFrames = await getBrowserFrames(tabId)
  snapshots.reconcile(tabId, currentFrames)
  for (const frame of collected) {
    if (!currentFrames.some((current) => current.id === frame.id && current.loaderId === frame.loaderId))
      throw new DocumentChanged('Document navigated or frame disappeared during observation; read a fresh snapshot.')
  }
  return collected
}

// Grammar and position words never appear in the accessible names they describe.
const FIND_STOPWORDS = new Set(['a', 'an', 'the', 'at', 'on', 'in', 'of', 'to', 'for', 'with', 'and', 'or', 'near', 'top', 'bottom', 'left', 'right', 'element'])
const TEXT_ENTRY = ['textbox', 'searchbox', 'combobox']
// Description words that name a role rather than a label.
const ROLE_WORDS = new Map<string, string[]>([
  ...[...INTERACTIVE].map((role) => [role.toLowerCase(), [role]] as [string, string[]]),
  ['heading', ['heading']],
  ['image', ['image', 'img']],
  ['input', TEXT_ENTRY],
  ['field', TEXT_ENTRY],
  ['dropdown', ['combobox', 'listbox']],
  ['select', ['combobox', 'listbox']],
])
const FIND_LIMIT = 20

// Ranks nodes by how many label words they contain, so a natural description
// ("More link at bottom") still finds `link "More"`. Role words only break
// ties: a description need not name the role the page exposes. `strict` (wait)
// accepts only nodes with every label word and a named role, so waiting does
// not end on a partial match.
function findScorer(description: string, strict: boolean): (role: string, name: string) => number {
  const words = description.toLowerCase().split(/\s+/).map((w) => w.replace(/[.,;:!?]+$/, '')).filter(Boolean)
  const roles = new Set(words.flatMap((w) => ROLE_WORDS.get(w) ?? []))
  const labels = words.filter((w) => !FIND_STOPWORDS.has(w) && !ROLE_WORDS.has(w))
  if (labels.length === 0 && roles.size === 0)
    throw new Error(`find: description ${JSON.stringify(description)} has no label or role words`)
  return (role, name) => {
    const lower = name.toLowerCase()
    const hits = labels.filter((w) => lower.includes(w)).length
    if (labels.length > 0 && hits === 0) return 0
    if (strict && (hits < labels.length || (roles.size > 0 && !roles.has(role)))) return 0
    return hits * 2 + (roles.has(role) ? 1 : 0)
  }
}

export async function findAX(tabId: number, raw: unknown, strict = false): Promise<ToolResult> {
  const args = argsObject(raw)
  const score = findScorer(stringArg(args, 'description'), strict)
  const snapshot = await readAXPage(tabId, {
    filter: 'all',
    maxChars: 60000,
    ...(args['refId'] === undefined ? {} : { refId: stringArg(args, 'refId') }),
  }, { match: (role, name) => score(role, name) > 0, maxMatches: 200 })
  const text = snapshot.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
  const ranked = text
    .split('\n')
    .flatMap((line) => {
      const parsed = /^\s*\[([^\]]+)\] (\S+) ("(?:[^"\\]|\\.)*")/.exec(line)
      if (!parsed || !REF_PATTERN.test(parsed[1]!)) return []
      const name = JSON.parse(parsed[3]!) as string
      return [{ line: line.trim(), score: score(parsed[2]!, name), length: name.length }]
    })
    // Stable sort: equal candidates stay in document order.
    .sort((a, b) => b.score - a.score || a.length - b.length)
  const shown = ranked.slice(0, FIND_LIMIT).map((m) => m.line)
  const more = ranked.length > FIND_LIMIT ? `\n(${ranked.length - FIND_LIMIT} weaker matches omitted; describe the label more exactly or scope with refId.)` : ''
  return textResult(
    shown.length
      ? `Matching refs, best first (same-node refs survive rereads):\n${shown.join('\n')}${more}`
      : 'No matching accessible elements. Read the page to inspect its labels and frame availability.',
  )
}

interface Point {
  x: number
  y: number
  // Set by preparePoint when another element receives the hit test.
  covered?: boolean
}
// Serialized page code: exact target, no heuristic descendant selection and no
// page-global ref map. Hit testing descends through open shadow roots. A hit
// delivers input to the target when it is the target, a flat-tree descendant
// (slotted content included), a composed ancestor, or one of its labels. A hit
// on <html>/<body> or nothing means the point shows no content (offscreen,
// clipped or zero-size), which is not occlusion. With `recheck`, only the
// prepared point is retested: no scrolling, no new point.
async function preparePoint(this: Element, recheck?: Point): Promise<Point> {
  if (!(this instanceof Element)) throw new Error('Ref is not an element')
  const doc = this.ownerDocument
  const up = (n: Element): Element | null =>
    n.assignedSlot ??
    n.parentElement ??
    (n.getRootNode() instanceof ShadowRoot ? (n.getRootNode() as ShadowRoot).host : null)
  const hitAt = (x: number, y: number): 'ok' | 'covered' | 'empty' => {
    let hit = doc.elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const deeper = hit.shadowRoot.elementFromPoint(x, y)
      if (!deeper || deeper === hit) break
      hit = deeper
    }
    if (!hit || hit === doc.documentElement || hit === doc.body) return 'empty'
    for (let n: Element | null = hit; n; n = up(n))
      if (n === this || (n.localName === 'label' && (n as HTMLLabelElement).control === this))
        return 'ok'
    for (let n: Element | null = up(this); n; n = up(n)) if (n === hit) return 'ok'
    return 'covered'
  }
  if (recheck) {
    if (this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true')
      throw new Error('Target became disabled before input')
    if (hitAt(recheck.x, recheck.y) !== 'ok')
      throw new Error(
        'Target moved or became covered during input preparation; no click dispatched',
      )
    return recheck
  }
  for (let node: Element | null = this; node; node = up(node)) {
    if (
      node.hasAttribute('inert') ||
      node.getAttribute('aria-disabled') === 'true' ||
      node.matches(':disabled')
    )
      throw new Error('Target is disabled or inert')
  }
  let point: Point = { x: 0, y: 0 }
  let verdict: 'ok' | 'covered' | 'empty' | 'hidden' = 'hidden'
  // One re-measure after rendering: the first hit test can race scrolling, lazy
  // layout or a fading control bar. Never more, and never a guessed coordinate.
  for (let attempt = 0; attempt < 2 && verdict !== 'ok'; attempt++) {
    this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    // OOPIF hit-test surfaces update asynchronously after scrolling. Synchronize
    // with rendering, not an arbitrary sleep or a replay of the user's click.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    const r = this.getBoundingClientRect()
    const left = Math.max(0, r.left),
      right = Math.min(innerWidth, r.right)
    const top = Math.max(0, r.top),
      bottom = Math.min(innerHeight, r.bottom)
    if (right <= left || bottom <= top || getComputedStyle(this).visibility !== 'visible') {
      verdict = 'hidden'
      continue
    }
    point = { x: (left + right) / 2, y: (top + bottom) / 2 }
    verdict = hitAt(point.x, point.y)
  }
  if (verdict === 'hidden') throw new Error('Target is not visible')
  if (verdict === 'empty')
    throw new Error(
      'Target is not visible at its click point (offscreen or clipped); no click dispatched. Observe again',
    )
  return verdict === 'ok' ? point : { ...point, covered: true }
}

// Serialized page code: the hit element, or the outermost fixed/sticky/dialog
// ancestor of it (the overlay a caller would dismiss), at a prepared point.
function coverAt(this: Element, p: Point, which: 'hit' | 'overlay'): Element | null {
  const parent = (n: Element): Element | null =>
    n.parentElement ??
    (n.getRootNode() instanceof ShadowRoot ? (n.getRootNode() as ShadowRoot).host : null)
  let hit = this.ownerDocument.elementFromPoint(p.x, p.y)
  while (hit?.shadowRoot) {
    const deeper = hit.shadowRoot.elementFromPoint(p.x, p.y)
    if (!deeper || deeper === hit) break
    hit = deeper
  }
  if (!hit || which === 'hit') return hit
  let overlay: Element | null = null
  for (let n: Element | null = hit; n; n = parent(n)) {
    const position = getComputedStyle(n).position
    if (position === 'fixed' || position === 'sticky' || n.matches('dialog,[role=dialog],[aria-modal=true]'))
      overlay = n
  }
  return overlay === hit ? null : overlay
}

const LABEL_ATTRIBUTES = ['role', 'aria-label', 'placeholder', 'title', 'name', 'id']

// Runs serialized `pick` on the target and registers the element it returns
// as an ordinary ref, described as `<ref> <tag attrs>`.
async function elementRef(
  tabId: number,
  frame: BrowserFrame,
  target: RefTarget,
  pick: (this: Element, ...args: any[]) => Element | null,
  args: unknown[],
): Promise<{ ref: string; text: string } | undefined> {
  const described = await withNodeObject(tabId, frame, target.backendNodeId, async (objectId) => {
    const element = await sendToFrame<RemoteResult<unknown>>(
      tabId,
      frame,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: `function(...args) { return (${pick.toString()}).apply(this, args); }`,
        arguments: args.map((value) => ({ value })),
        returnByValue: false,
      },
    )
    unwrap(element)
    const pickedId = element.result.objectId
    if (!pickedId) return undefined
    try {
      return await sendToFrame<{
        node: { backendNodeId: number; localName: string; attributes?: string[] }
      }>(tabId, frame, 'DOM.describeNode', { objectId: pickedId })
    } finally {
      await sendToFrame(tabId, frame, 'Runtime.releaseObject', { objectId: pickedId })
    }
  })
  if (!described) return undefined
  const { backendNodeId, localName, attributes = [] } = described.node
  const picked = { frameId: target.frameId, loaderId: target.loaderId, backendNodeId }
  const ref = snapshots.handle(tabId, picked)
  snapshots.publish(tabId, new Map([[ref, picked]]))
  const attrs = new Map<string, string>()
  for (let i = 0; i + 1 < attributes.length; i += 2) attrs.set(attributes[i]!, attributes[i + 1]!)
  const label = LABEL_ATTRIBUTES.filter((name) => attrs.get(name))
    .slice(0, 2)
    .map((name) => ` ${name}=${JSON.stringify(attrs.get(name)!.slice(0, 60))}`)
    .join('')
  return { ref, text: `${ref} <${localName}${label}>` }
}

// Explicit diagnosis only: no click is dispatched and nothing is retried.
async function coveredError(
  tabId: number,
  ref: string,
  frame: BrowserFrame,
  point: Point,
): Promise<Error> {
  const target = snapshots.resolve(tabId, ref)
  let hit: string | undefined
  let overlay: string | undefined
  try {
    hit = (await elementRef(tabId, frame, target, coverAt, [point, 'hit']))?.text
    overlay = (await elementRef(tabId, frame, target, coverAt, [point, 'overlay']))?.text
  } catch (error) {
    hit ??= `another element (not describable: ${String(error).slice(0, 120)})`
  }
  // The control re-rendered between the two hit tests; it was never occluded.
  if (hit?.startsWith(`${ref} `))
    return new Error(`Target ${ref} moved during hit testing; no click dispatched. Retry the click`)
  const dismiss = overlay ? overlay.split(' ')[0] : hit?.split(' ')[0]
  return new Error(
    `Target ${ref} is covered by ${hit ?? 'another element'}${overlay ? ` inside overlay ${overlay}` : ''}; no click dispatched. ` +
      `Dismiss the overlay${dismiss && REF_PATTERN.test(dismiss) ? ` (observe refId ${dismiss} for its close control)` : ''}, ` +
      `or set a radio/checkbox directly with a check step on ${ref}.`,
  )
}

async function parentPoint(this: Element, point: Point): Promise<Point> {
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  )
  for (
    let node: Element | null = this;
    node;
    node =
      node.parentElement ??
      (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null)
  ) {
    const style = getComputedStyle(node)
    if (node.hasAttribute('inert') || style.visibility !== 'visible')
      throw new Error('Iframe is hidden or inert')
    if (style.transform !== 'none') {
      const matrix = new DOMMatrix(style.transform)
      if (!matrix.is2D || matrix.b !== 0 || matrix.c !== 0 || matrix.a <= 0 || matrix.d <= 0)
        throw new Error('Rotated/perspective iframe input is unsupported; no click dispatched')
    }
  }
  const el = this as HTMLElement
  const rect = el.getBoundingClientRect()
  if (!el.offsetWidth || !el.offsetHeight) throw new Error('Iframe is not visible')
  const sx = rect.width / el.offsetWidth,
    sy = rect.height / el.offsetHeight
  const style = getComputedStyle(el)
  // Child viewport coordinates start at the iframe's content box, not its
  // padding box. Missing padding can hit a different control beside a tiny target.
  const x = rect.left + (el.clientLeft + parseFloat(style.paddingLeft) + point.x) * sx,
    y = rect.top + (el.clientTop + parseFloat(style.paddingTop) + point.y) * sy
  let hit = document.elementFromPoint(x, y)
  while (hit?.shadowRoot) {
    const next = hit.shadowRoot.elementFromPoint(x, y)
    if (!next || next === hit) break
    hit = next
  }
  if (hit !== this) throw new Error('Iframe is covered or clipped; no click dispatched')
  return { x, y }
}

export async function prepareRefInput(tabId: number, ref: string, input: Input): Promise<Point> {
  snapshots.resolve(tabId, ref)
  const localPoint = await withRef(tabId, ref, preparePoint)
  let point = localPoint
  const target = snapshots.resolve(tabId, ref)
  const frames = await getBrowserFrames(tabId)
  let frame = frames.find((f) => f.id === target.frameId)
  if (!frame || frame.loaderId !== target.loaderId)
    throw new Error('Stale ref: frame changed while preparing input')
  if (localPoint.covered) throw await coveredError(tabId, ref, frame, localPoint)
  const visited = new Set<string>()
  while (frame.parentId) {
    if (visited.has(frame.id)) throw new Error('Invalid cyclic frame ancestry')
    visited.add(frame.id)
    const parent = frames.find((f) => f.id === frame!.parentId)
    if (!parent) throw new Error('Iframe parent disappeared; no click dispatched')
    const owner = await sendToFrame<{ backendNodeId: number }>(tabId, parent, 'DOM.getFrameOwner', {
      frameId: frame.id,
    })
    point = await callNode(tabId, parent, owner.backendNodeId, parentPoint, [point])
    frame = parent
  }
  // The browser routes the input by the composited layout, so the scrolling
  // above must have been drawn before dispatch.
  await input.composited()
  // Ancestor scrolling/rendering must not turn a ref into a coordinate fallback
  // on a replacement node. Recheck the original node at the prepared local point.
  await withRef(tabId, ref, preparePoint, [localPoint])
  return point
}

async function clickRef(tabId: number, ref: string): Promise<ToolResult> {
  snapshots.resolve(tabId, ref)
  return withInput(tabId, (input) => dispatchRefClick(tabId, ref, input))
}

// Serialized page code, run in bro's isolated world: notes whether a trusted
// press reaches the target's document. The browser, not the page, decides
// which frame gets input (see Input.composited); a press it hands to the
// parent never reaches the target, and the click must not report success.
function watchPress(this: Element): { received: boolean; stop: () => void } {
  const win = this.ownerDocument.defaultView!
  const types = ['pointerdown', 'mousedown']
  const state = { received: false, stop: () => {} }
  const seen = (event: Event): void => {
    if (event.isTrusted) state.received = true
  }
  for (const type of types) win.addEventListener(type, seen, true)
  state.stop = () => {
    for (const type of types) win.removeEventListener(type, seen, true)
  }
  return state
}

async function dispatchRefClick(tabId: number, ref: string, input: Input): Promise<ToolResult> {
  const point = await prepareRefInput(tabId, ref, input)
  const { frame, backendNodeId } = await refNode(tabId, ref)
  const mouse = (event: object) =>
    cdpSession.send(tabId, 'Input.dispatchMouseEvent', { ...event, ...point }, CDP_COMMAND_TIMEOUT_MS)
  const received = await withNodeObject(tabId, frame, backendNodeId, async (objectId) => {
    const watch = await sendToFrame<RemoteResult<unknown>>(tabId, frame, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function() { return (${watchPress.toString()}).apply(this); }`,
      returnByValue: false,
    })
    unwrap(watch)
    const watchId = watch.result.objectId!
    try {
      await mouse({ type: 'mouseMoved', buttons: 0 })
      try {
        await mouse({ type: 'mousePressed', buttons: 1, button: 'left', clickCount: 1 })
        return unwrap(
          await sendToFrame<RemoteResult<boolean>>(tabId, frame, 'Runtime.callFunctionOn', {
            objectId: watchId,
            functionDeclaration: 'function() { this.stop(); return this.received; }',
            returnByValue: true,
          }),
        )
      } finally {
        // Whatever received the press gets its release, so no button stays down.
        await mouse({ type: 'mouseReleased', buttons: 0, button: 'left', clickCount: 1 })
      }
    } finally {
      await releaseRemote(tabId, frame, watchId)
    }
  })
  if (!received)
    throw new Error(
      `Click on ${ref} did not reach its document: the browser delivered the press outside the ref's frame ` +
        '(a cross-site frame the tab had not drawn yet). The control was not clicked; click it again.',
    )
  return textResult(`Clicked ${ref}.`)
}

// `checkable` is the explicit check step: native checkbox/radio only, and a
// visually hidden input counts as visible when one of its labels is. It uses the
// element's activation behavior (click/input/change, as frameworks expect), not
// a pointer event, so covering overlays do not block it.
function setValue(this: Element, value: string, checkable = false): void {
  for (
    let node: Element | null = this;
    node;
    node =
      node.parentElement ??
      (node.getRootNode() instanceof ShadowRoot ? (node.getRootNode() as ShadowRoot).host : null)
  ) {
    if (
      node.matches(':disabled') ||
      node.getAttribute('aria-disabled') === 'true' ||
      node.hasAttribute('inert')
    )
      throw new Error('Target is disabled or inert')
  }
  const win = this.ownerDocument.defaultView!
  const shown = (element: Element): boolean => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === 'visible'
  }
  const native =
    this instanceof win.HTMLInputElement && (this.type === 'checkbox' || this.type === 'radio')
  if (checkable && !native)
    throw new Error('check requires a native checkbox or radio; click custom controls instead')
  if (!shown(this) && !(checkable && [...(this as HTMLInputElement).labels!].some(shown)))
    throw new Error('Target is not visible')
  if (this.hasAttribute('readonly') || this.getAttribute('aria-readonly') === 'true')
    throw new Error('Target is read-only')
  if (checkable) {
    const input = this as HTMLInputElement
    const checked = value === 'true'
    if (input.type === 'radio' && !checked && input.checked)
      throw new Error('A radio cannot be unchecked directly; check another option in its group')
    if (input.checked !== checked) input.click()
    if (input.checked !== checked)
      throw new Error('Control did not retain the requested state; observe the page')
    return
  }
  // A filled control keeps focus, as after typing, so a following key press
  // (Enter to submit a search box) goes to it.
  ;(this as HTMLElement).focus({ preventScroll: true })
  let property = 'value'
  let desired: string | boolean = value
  let prototype: object
  if (this instanceof win.HTMLInputElement) {
    if (this.type === 'file') throw new Error('Use an upload step for file inputs')
    if (this.type === 'checkbox' || this.type === 'radio') {
      if (!['true', 'false', '1', '0', 'on', 'off'].includes(value))
        throw new Error('Checkbox/radio value must be true or false')
      property = 'checked'
      desired = ['true', '1', 'on'].includes(value)
    }
    prototype = win.HTMLInputElement.prototype
  } else if (this instanceof win.HTMLTextAreaElement) prototype = win.HTMLTextAreaElement.prototype
  else if (this instanceof win.HTMLSelectElement) {
    const enabled = [...this.options].filter(
      (o) =>
        !o.disabled &&
        !(o.parentElement instanceof win.HTMLOptGroupElement && o.parentElement.disabled),
    )
    const exact = enabled.find((o) => o.value === value)
    const labels = enabled.filter((o) => o.label.trim() === value)
    if (!exact && labels.length !== 1)
      throw new Error(
        'No unique enabled option matches the requested value or label; inspect the options',
      )
    desired = (exact ?? labels[0]!).value
    prototype = win.HTMLSelectElement.prototype
  } else if ((this as HTMLElement).isContentEditable) {
    this.textContent = value
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    return
  } else {
    const role = this.getAttribute('role')
    if (role === 'combobox' || role === 'listbox' || this.hasAttribute('aria-haspopup'))
      throw new Error(`Ref is a custom ${role ?? 'popup button'}, not a native form control: click it to open its options, then click the option`)
    throw new Error('Ref is not an editable form control')
  }
  const setter = Object.getOwnPropertyDescriptor(prototype, property)?.set
  if (!setter) throw new Error('Native form setter unavailable')
  setter.call(this, desired)
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
  const actual = (this as unknown as Record<string, unknown>)[property]
  // The browser silently drops a date/time value in any other format.
  const formats: Record<string, string> = {
    date: 'YYYY-MM-DD',
    time: 'HH:MM',
    'datetime-local': 'YYYY-MM-DDTHH:MM',
    month: 'YYYY-MM',
    week: 'YYYY-Www',
  }
  const format = this instanceof win.HTMLInputElement ? formats[this.type] : undefined
  if (actual !== desired && format)
    throw new Error(`A ${(this as HTMLInputElement).type} input takes ${format}, e.g. fill the whole input once`)
  if (actual !== desired)
    throw new Error(
      'Control did not retain the requested value; observe and retry with a fresh ref',
    )
}

// Serialized into the page: a form control's checked state or value, or
// undefined for a radio, which a later step in its group unchecks.
function fieldValue(this: Element): string | boolean | undefined {
  const input = this as HTMLInputElement
  if (input.type === 'radio') return undefined
  if (input.type === 'checkbox') return input.checked
  return String(input.value ?? '')
}

// Serialized into the page: null when the control still holds what a brief
// step set, else what it holds now, quoted; a password stays redacted.
function fieldChange(this: Element, set: string | boolean): string | null {
  const input = this as HTMLInputElement
  const now = input.type === 'checkbox' ? input.checked : String(input.value ?? '')
  if (now === set) return null
  return input.type === 'password' ? 'a different value' : JSON.stringify(now)
}

export async function refTool(name: string, tabId: number, raw: unknown): Promise<ToolResult> {
  const args = argsObject(raw)
  const ref = stringArg(args, 'refId')
  if (name === 'click_element') return clickRef(tabId, ref)
  if (name === 'form_input' && typeof args['checked'] === 'boolean') {
    await withRef(tabId, ref, setValue, [String(args['checked']), true])
    return textResult(`${args['checked'] ? 'Checked' : 'Unchecked'} ${ref}.`)
  }
  if (name === 'form_input' || name === 'fill_element') {
    if (
      !['string', 'boolean', 'number'].includes(typeof args['value']) &&
      typeof args['text'] !== 'string'
    )
      throw new Error('value/text is required')
    const value = String(args['value'] ?? args['text'])
    await withRef(tabId, ref, setValue, [value])
    return textResult(`Set ${ref}.`)
  }
  if (name === 'get_element_info') {
    const result = await withRef(tabId, ref, function () {
      const r = this.getBoundingClientRect()
      const value =
        this instanceof HTMLInputElement && this.type === 'password'
          ? '[redacted]'
          : 'value' in this
            ? String((this as HTMLInputElement).value)
            : null
      return {
        tag: this.tagName.toLowerCase(),
        text: this.textContent?.slice(0, 1000),
        value: value?.slice(0, 2000) ?? null,
        valueTruncated: (value?.length ?? 0) > 2000,
        checked:
          this instanceof HTMLInputElement && ['checkbox', 'radio'].includes(this.type)
            ? this.checked
            : null,
        options:
          this instanceof HTMLSelectElement
            ? [...this.options].slice(0, 100).map((o) => ({
                value: o.value.slice(0, 200),
                label: o.label.slice(0, 200),
                disabled: o.disabled,
              }))
            : undefined,
        optionsTruncated: this instanceof HTMLSelectElement && this.options.length > 100,
        connected: this.isConnected,
        // Rendered with a box; checkVisibility also covers hidden ancestors.
        visible:
          r.width > 0 &&
          r.height > 0 &&
          getComputedStyle(this).visibility === 'visible' &&
          (typeof this.checkVisibility !== 'function' || this.checkVisibility()),
        disabled: this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true',
        scroll: {
          top: this.scrollTop,
          left: this.scrollLeft,
          height: this.scrollHeight,
          width: this.scrollWidth,
          clientHeight: this.clientHeight,
          clientWidth: this.clientWidth,
        },
        coordinateSpace: 'owning frame CSS pixels, not top-level input coordinates',
        boundingBox: { x: r.x, y: r.y, width: r.width, height: r.height },
      }
    })
    return textResult(JSON.stringify(result))
  }
  if (name === 'scroll_element') {
    const direction = String(args['direction'] ?? 'down')
    if (!['up', 'down', 'left', 'right'].includes(direction))
      throw new Error('Unknown scroll direction')
    const amount = integerArg(args, 'amount', 400, 1, 10000)
    const target = snapshots.resolve(tabId, ref)
    return withInput(tabId, async (input) => {
      await prepareRefInput(tabId, ref, input)
      const frame = (await getBrowserFrames(tabId)).find((f) => f.id === target.frameId)
      if (!frame || frame.loaderId !== target.loaderId)
        throw new Error(`Stale ref ${ref}: its frame navigated or disappeared. Read a fresh snapshot.`)
      const scroller = await elementRef(tabId, frame, target, scrollerFor, [direction])
      if (!scroller)
        throw new Error(
          `Nothing scrolls ${direction} from ${ref}: neither it, its ancestors nor the document overflow on that axis`,
        )
      const observation = await withRef(tabId, scroller.ref, scrollAndObserve, [direction, amount])
      const scrolled = observation.document ? 'document' : scroller.ref === ref ? ref : scroller.text
      return textResult(JSON.stringify({ refId: ref, scrolled, ...observation }))
    })
  }
  throw new Error(`Unsupported ref operation ${name}`)
}

export async function waitAX(tabId: number, raw: unknown): Promise<ToolResult> {
  const args = argsObject(raw)
  const timeout = integerArg(args, 'timeout', 10000, 1, 20000)
  const deadline = Date.now() + timeout
  do {
    if (args['refId'] !== undefined) {
      const visible = await withRef(tabId, stringArg(args, 'refId'), function () {
        const r = this.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(this).visibility === 'visible'
      })
      if (visible) return textResult(`Element ${args['refId']} is visible.`)
    } else {
      const result = await findAX(tabId, args, true)
      if (result.content.some((c) => c.type === 'text' && c.text.startsWith('Matching refs')))
        return result
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, remaining)))
  } while (Date.now() < deadline)
  return { ...textResult('Element did not become visible before the deadline.'), isError: true }
}

async function mainFrame(tabId: number, frameId?: string): Promise<BrowserFrame> {
  const main = (await getBrowserFrames(tabId)).find((frame) =>
    frameId === undefined ? !frame.parentId : frame.id === frameId,
  )
  if (!main) throw new Error(frameId === undefined ? 'Main frame unavailable' : `Frame ${frameId} not found; observe to read current frame IDs`)
  await sendToFrame(tabId, main, 'Accessibility.enable', {})
  return main
}

// Accessibility.queryAXTree filters in the renderer and returns only the
// matches, where getFullAXTree serializes every node: on a 100k-node page a
// query took about 1 s and the full read about 6 s through chrome.debugger,
// with the full read's decode stalling the service worker for every tab.
// Names match exactly, case and spacing included. Without a name or role it
// returns the whole subtree of backendNodeId, ignored nodes included.
//
// Chrome answers a query after the next frame it draws, and a tab that is not
// painting draws none until asked: the query never returns. So the queries go
// out first and one frame is captured after them, as an input's composited
// frame is. Forcing a frame is an action's privilege (render-pump.ts), so
// only act paths query; a watch probe reads the full tree.
async function queryTrees(
  tabId: number,
  frame: BrowserFrame,
  queries: { accessibleName?: string; role?: string; backendNodeId?: number }[],
): Promise<AXNode[][]> {
  if (!queries.length) return []
  const root = queries.some((query) => query.backendNodeId === undefined) ? await documentNode(tabId, frame) : undefined
  const answers = Promise.all(queries.map((query) =>
    sendToFrame<{ nodes: AXNode[] }>(tabId, frame, 'Accessibility.queryAXTree', { ...query, backendNodeId: query.backendNodeId ?? root })))
  const drawn = cdpSession.send(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 1, optimizeForSpeed: true })
  const [found] = await Promise.all([answers, drawn])
  return found.map((answer) => answer.nodes)
}

// The document node of the frame's CDP session: the frame's own document only
// for a main frame or an out-of-process frame. A same-process child frame
// shares its parent's session, so callers query main frames alone.
async function documentNode(tabId: number, frame: BrowserFrame): Promise<number> {
  const { root } = await sendToFrame<{ root: { backendNodeId: number } }>(tabId, frame, 'DOM.getDocument', { depth: 0 })
  return root.backendNodeId
}

async function mainTree(tabId: number, frameId?: string): Promise<{ main: BrowserFrame; nodes: AXNode[] }> {
  const main = await mainFrame(tabId, frameId)
  const { nodes } = await sendToFrame<{ nodes: AXNode[] }>(
    tabId,
    main,
    'Accessibility.getFullAXTree',
    { frameId: main.id },
  )
  return { main, nodes }
}

const normalize = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

// Resolved at execution, not from an earlier observation, so a target that
// re-rendered between observe and act still resolves. Main frame unless a
// frame is named (a watch's target frame). Roles
// and names come from the same AX tree observe prints. A unique visible match
// for the name as written (case and spacing included) wins, then a name equal
// up to case and spacing, then a unique substring match. Ambiguity fails instead of
// guessing, and so does a near-miss role: when the role has no match, the
// error names the roles found. Without a role, any interactive role matches.
// within: DOM ids of the elements a match must sit inside (a dropdown's popup).
export async function resolveNamed(
  tabId: number,
  role: string | undefined,
  name: string,
  frameId?: string,
  within?: string[],
  acting = true,
): Promise<string> {
  return (await resolveNamedNode(tabId, role, name, frameId, within, acting)).ref
}

// The full tree resolveNamedNode read, when it read one: the caller's
// pre-action layer set can come from it instead of a second read.
interface Resolved {
  ref: string
  nodes?: AXNode[]
}

async function resolveNamedNode(
  tabId: number,
  role: string | undefined,
  name: string,
  frameId?: string,
  within?: string[],
  acting = true,
): Promise<Resolved> {
  const wanted = normalize(name)
  const wantedRole = role === undefined ? undefined : normalize(role)
  const withWantedRole = (found: string) => (wantedRole === undefined ? INTERACTIVE.has(found) : found === wantedRole)
  const shownIn = async (frame: BrowserFrame, candidates: AXNode[]): Promise<AXNode[]> => {
    const visible: AXNode[] = []
    for (const node of candidates) {
      const shown = await callNode(tabId, frame, node.backendDOMNodeId!, function (this: Element, within: string[] | null) {
        if (within && !within.some((id) => document.getElementById(id)?.contains(this))) return false
        const r = this.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(this).visibility === 'visible'
      }, [within ?? null])
      if (shown) visible.push(node)
    }
    return visible
  }
  const refIn = (frame: BrowserFrame, node: AXNode) => {
    const target = { frameId: frame.id, loaderId: frame.loaderId, backendNodeId: node.backendDOMNodeId! }
    const ref = snapshots.handle(tabId, target)
    snapshots.publish(tabId, new Map([[ref, target]]))
    return ref
  }
  // Exactly one visible control with the name as written, case and spacing
  // included, is the answer: it wins over controls whose names match only up
  // to case or spacing. Everything else (no match, several, a substring) goes
  // to the full read, which owns those answers and their errors. Only an
  // action queries (queryTrees).
  if (frameId === undefined && acting) {
    const main = await mainFrame(tabId)
    const [found] = await queryTrees(tabId, main, [{ accessibleName: name.trim(), ...(role !== undefined && { role: role.trim() }) }])
    const exact = found!
      .filter((node) => !node.ignored && node.backendDOMNodeId !== undefined && withWantedRole(normalize(node.role?.value)))
    const visible = exact.length ? await shownIn(main, exact) : []
    if (visible.length === 1) return { ref: refIn(main, visible[0]!) }
  }
  const { main, nodes } = await mainTree(tabId, frameId)
  const visibleMatches = async (withRole: (role: string) => boolean): Promise<AXNode[]> => {
    const named = nodes.filter(
      (node) => !node.ignored && node.backendDOMNodeId !== undefined && withRole(normalize(node.role?.value)),
    )
    const exact = named.filter((node) => normalize(node.name?.value) === wanted)
    const candidates = exact.length ? exact : named.filter((node) => normalize(node.name?.value).includes(wanted))
    return shownIn(main, candidates)
  }
  const describe = (node: AXNode) => `${String(node.role?.value)} ${JSON.stringify(String(node.name?.value ?? ''))}`
  const what = role ?? 'interactive element'
  const visible = await visibleMatches(withWantedRole)
  if (!visible.length) {
    const others = wantedRole === undefined ? [] : await visibleMatches((found) => found !== wantedRole && INTERACTIVE.has(found))
    throw new Error(
      others.length
        ? `No visible ${what} named "${name}"; visible with other roles: ${others.slice(0, 5).map(describe).join(', ')}`
        : `No visible ${what} named "${name}"; observe to read current names`,
    )
  }
  const refFor = (node: AXNode) => refIn(main, node)
  if (visible.length > 1) {
    // Each candidate's ref and where it sits, so the caller picks one in its
    // next call: names alone cannot tell identical controls apart.
    const parents = new Map<string, AXNode>()
    for (const node of nodes) for (const child of node.childIds ?? []) parents.set(child, node)
    const where = (node: AXNode) => {
      for (let up = parents.get(node.nodeId); up; up = parents.get(up.nodeId)) {
        const r = normalize(up.role?.value)
        const label = String(up.name?.value ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
        if (r === 'row' || r === 'listitem' || r === 'article') return ` in ${r} ${JSON.stringify(label)}`
        if (CONTEXT_ROLES.has(r)) return label ? ` in ${r} ${JSON.stringify(label)}` : ` in ${r}`
      }
      return ''
    }
    throw new Error(
      `${visible.length} visible ${role === undefined ? 'interactive' : role} elements named "${name}": ${visible
        .slice(0, 5)
        .map((node) => `[${refFor(node)}] ${describe(node)}${where(node)}`)
        .join(', ')}; act on one by its ref`,
    )
  }
  return { ref: refFor(visible[0]!), nodes }
}

const CONTEXT_ROLES = new Set(['banner', 'navigation', 'main', 'contentinfo', 'complementary', 'region', 'form', 'search', 'dialog', 'alertdialog'])

/** The accessible role and name of a ref's node, as observe prints them. */
export async function describeNode(tabId: number, ref: string): Promise<{ role: string; name: string }> {
  const { frame, backendNodeId } = await refNode(tabId, ref)
  await sendToFrame(tabId, frame, 'Accessibility.enable', {})
  const { nodes } = await sendToFrame<{ nodes: AXNode[] }>(tabId, frame, 'Accessibility.getPartialAXTree', {
    backendNodeId,
    fetchRelatives: false,
  })
  const node = nodes.find((n) => n.backendDOMNodeId === backendNodeId) ?? nodes[0]
  if (!node) throw new Error(`Stale ref ${ref}: no accessibility node. Read a fresh snapshot.`)
  return { role: String(node.role?.value ?? ''), name: String(node.name?.value ?? '') }
}

const LAYER_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox'])
const MAX_LAYER_CONTROLS = 12

const isLayer = (node: AXNode) =>
  !node.ignored && node.backendDOMNodeId !== undefined && LAYER_ROLES.has(String(node.role?.value))
const layerIds = (nodes: AXNode[]) => new Set(nodes.filter(isLayer).map((node) => node.backendDOMNodeId!))

// Serialized into the page. The layer roles of the elements on screen: a role
// token, a <dialog>, or a select shown as a list, through open shadow roots,
// with display:contents counted as shown, as the AX tree counts it. A
// superset of the AX tree's unignored layers, so a role absent here has none.
function shownLayerRoles(roles: string[]): string[] {
  const found = new Set<string>()
  const visit = (root: Document | ShadowRoot): void => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot)
      const tokens = (el.getAttribute('role') ?? '').toLowerCase().split(/\s+/)
      if (el.tagName === 'DIALOG') tokens.push('dialog')
      if (el.tagName === 'SELECT' && (el.hasAttribute('multiple') || el.hasAttribute('size'))) tokens.push('listbox')
      const role = tokens.find((token) => roles.includes(token) && !found.has(token))
      if (!role) continue
      const shown = typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0
      if (shown || getComputedStyle(el).display === 'contents') found.add(role)
    }
  }
  visit(document)
  return [...found]
}

// The main frame's layers, grouped by role. Each role query computes names
// and roles across the whole page (about 0.7 s at 100k nodes), so only the
// roles the page shows are queried; most actions start with none.
async function layerNodes(tabId: number, main: BrowserFrame): Promise<AXNode[]> {
  const [frame] = await inLivePage({ target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: shownLayerRoles, args: [[...LAYER_ROLES]] })
  const roles = (frame?.result ?? []) as string[]
  if (!roles.length) return []
  const found = await queryTrees(tabId, main, roles.map((role) => ({ role })))
  return found.flat().filter(isLayer)
}

// Refs for the controls of layers that were not in the tree before the click,
// so the next step can act on a just-opened menu or dialog without observing.
// Outermost new layers only; a long layer lists its first controls and its
// own ref to observe for the rest.
async function openedControls(
  tabId: number,
  before: Set<number>,
): Promise<{ controls?: string[]; moreControls?: string }> {
  const main = await mainFrame(tabId)
  const fresh = (await layerNodes(tabId, main)).filter((node) => !before.has(node.backendDOMNodeId!))
  // Each fresh layer's subtree, read alone: a layer inside another's subtree
  // is part of that outer layer, and its controls are listed with it.
  const subtrees = await queryTrees(tabId, main, fresh.map((layer) => ({ backendNodeId: layer.backendDOMNodeId! })))
  const nested = new Set(subtrees.flatMap((nodes, i) =>
    nodes.filter((node) => node.backendDOMNodeId !== fresh[i]!.backendDOMNodeId).map((node) => node.backendDOMNodeId)))
  const layers: AXNode[] = []
  const controls: AXNode[] = []
  fresh.forEach((layer, i) => {
    if (nested.has(layer.backendDOMNodeId)) return
    layers.push(layer)
    for (const node of subtrees[i]!) {
      const role = String(node.role?.value)
      if (node.backendDOMNodeId !== layer.backendDOMNodeId && !node.ignored && node.backendDOMNodeId !== undefined &&
        INTERACTIVE.has(role) && !LAYER_ROLES.has(role))
        controls.push(node)
    }
  })
  if (!controls.length) return {}
  const refs = new Map<string, RefTarget>()
  const register = (node: AXNode) => {
    const target = { frameId: main.id, loaderId: main.loaderId, backendNodeId: node.backendDOMNodeId! }
    const ref = snapshots.handle(tabId, target)
    refs.set(ref, target)
    return ref
  }
  const listed = controls.slice(0, MAX_LAYER_CONTROLS).map((node) => {
    const name = String(node.name?.value ?? '').trim().replace(/\s+/g, ' ')
    return `${register(node)} ${String(node.role?.value)} ${JSON.stringify(name.length > 80 ? name.slice(0, 80) + '…' : name)}`
  })
  const rest = controls.length - listed.length
  const moreControls = rest > 0 ? `observe ${layers.map(register).join(', ')} for ${rest} more` : undefined
  snapshots.publish(tabId, refs)
  return moreControls ? { controls: listed, moreControls } : { controls: listed }
}

// A custom select: a combobox, listbox, or button that pops up a listbox or
// menu, and is not a native form control. A listbox or expanded control is
// open; clicking it again would toggle it shut. The others open on click.
// popup: ids of the element its options live in (aria-controls/aria-owns, or
// the listbox itself); empty when the page does not say, and options are then
// matched page-wide.
type CustomSelect = { open: boolean; popup: string[] }
async function customSelect(tabId: number, ref: string): Promise<CustomSelect | false> {
  return withRef(tabId, ref, function (this: Element): CustomSelect | false {
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName) || (this as HTMLElement).isContentEditable) return false
    const role = this.getAttribute('role')
    // A date picker or dialog button pops up something else; false is no popup.
    const haspopup = this.getAttribute('aria-haspopup')
    if (role !== 'combobox' && role !== 'listbox' && !['true', 'menu', 'listbox'].includes(haspopup ?? '')) return false
    const popup = role === 'listbox' && this.id
      ? [this.id]
      : [this.getAttribute('aria-controls'), this.getAttribute('aria-owns')].flatMap((v) => v?.split(/\s+/) ?? []).filter(Boolean)
    return { open: role === 'listbox' || this.getAttribute('aria-expanded') === 'true', popup }
  })
}

// fill/select on a custom select does what a person does: open it, then click
// the option with that name once it is on screen. Popups often render off
// screen or animate in, so the option is polled until it is clickable. When
// no such option comes, a popup this opened is closed again with Escape.
async function selectCustom(tabId: number, ref: string, value: string, select: CustomSelect): Promise<void> {
  if (!select.open) await clickRef(tabId, ref)
  const within = select.popup.length ? select.popup : undefined
  const roles = ['option', 'menuitemradio', 'menuitem']
  const deadline = Date.now() + 3000
  for (;;) {
    let option: string | undefined
    for (const role of roles) {
      try {
        option = await resolveNamed(tabId, role, value, undefined, within)
        break
      } catch (error) {
        if (/elements named/.test(String(error))) throw error
      }
    }
    if (option) {
      const onScreen = await withRef(tabId, option, function (this: Element) {
        const r = this.getBoundingClientRect()
        return r.width > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight
      })
      if (onScreen) {
        await clickRef(tabId, option)
        return
      }
    }
    if (Date.now() > deadline) {
      const { main, nodes } = await mainTree(tabId)
      const names: string[] = []
      for (const node of nodes) {
        if (node.ignored || node.backendDOMNodeId === undefined || !roles.includes(normalize(node.role?.value))) continue
        const inside = await callNode(tabId, main, node.backendDOMNodeId, function (this: Element, ids: string[] | null) {
          return !ids || ids.some((id) => document.getElementById(id)?.contains(this))
        }, [within ?? null])
        if (inside) names.push(JSON.stringify(String(node.name?.value ?? '')))
        if (names.length === 20) break
      }
      if (!select.open) await pressKey(tabId, 'Escape')
      throw new Error(
        names.length
          ? `No option named "${value}" in ${ref}; its options: ${names.join(', ')}`
          : `Opened ${ref} but no options came on screen; observe to read it`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// One act step: resolve the target, act with the same ref tools, and report
// what visibly changed once the page settles. press goes to the focused
// element, or focuses its optional target first.
export async function actElement(tabId: number, raw: unknown): Promise<ToolResult> {
  const args = argsObject(raw)
  const action = stringArg(args, 'action')
  const targeted = args['refId'] !== undefined || args['name'] !== undefined
  const resolved = !targeted || args['refId'] !== undefined
    ? undefined
    : await resolveNamedNode(tabId, args['role'] === undefined ? undefined : stringArg(args, 'role'), stringArg(args, 'name'))
  const ref = !targeted ? undefined : resolved?.ref ?? stringArg(args, 'refId')
  let act: () => Promise<unknown>
  let files: string[] | undefined
  const custom = (action === 'fill' || action === 'select') && ref ? await customSelect(tabId, ref) : false
  if (action === 'press') {
    const key = stringArg(args, 'key')
    act = async () => {
      if (ref)
        await withRef(tabId, ref, function (this: Element) {
          ;(this as HTMLElement).focus()
        })
      await pressKey(tabId, key)
    }
  } else if (action === 'upload') {
    if (!ref) throw new Error('act_element upload requires refId or name')
    // The server checked paths at its boundary; file_upload owns chooser handling.
    const paths = args['paths'] as string[]
    files = paths.map((path) => path.split(/[\\/]/).pop()!)
    const uploadArgs = { refId: ref, paths, drop: args['drop'] === true }
    act = () => dispatchTool('file_upload', tabId, uploadArgs)
  } else if (custom && ref) {
    const value = String(args['value'])
    act = () => selectCustom(tabId, ref, value, custom)
  } else {
    if (!ref) throw new Error(`act_element ${action} requires refId or name`)
    const [tool, toolArgs] =
      action === 'click'
        ? ['click_element', { refId: ref }]
        : action === 'check'
          ? ['form_input', { refId: ref, checked: args['checked'] }]
          : action === 'fill' || action === 'select'
            ? ['form_input', { refId: ref, value: args['value'] }]
            : [undefined, undefined]
    if (!tool) throw new Error(`Unsupported act_element action ${action}`)
    act = () => refTool(tool, tabId, toolArgs)
  }
  const before = action === 'click' || action === 'press'
    ? layerIds(resolved?.nodes ?? (await layerNodes(tabId, await mainFrame(tabId))))
    : undefined
  // A brief step (another field step follows) skips the quiet wait only for a
  // native control in the main frame: the watch sees mutations there alone,
  // and a custom select opens a popup. Its value as the page left it right
  // after the fill comes back, so the run's last field step can check it.
  const brief = args['brief'] === true && !custom && ref !== undefined &&
    (action === 'fill' || action === 'select' || action === 'check') &&
    !(await refNode(tabId, ref)).frame.parentId
  let set: string | boolean | undefined
  const run = act
  if (brief) act = async () => {
    await run()
    set = await withRef(tabId, ref!, fieldValue)
  }
  const { changes } = await watchChanges(tabId, act, brief)
  let report = changes
  // Values earlier brief steps of this run set that the page has since
  // changed (a debounced lookup, a server push) or whose control it replaced.
  // Skipped when this step left the document: the fields went with it.
  const verify = Array.isArray(args['verify']) && !changes.navigated && !changes.tabClosed
    ? (args['verify'] as { refId: string; set: string | boolean }[])
    : []
  const overwritten: string[] = []
  for (const field of verify) {
    let now: string | null
    try {
      now = await withRef(tabId, field.refId, fieldChange, [field.set])
    } catch (error) {
      if (!/Stale ref/.test(String(error))) throw error
      overwritten.push(`${field.refId} was replaced`)
      continue
    }
    if (now !== null) overwritten.push(`${field.refId} now ${now}`)
  }
  if (overwritten.length) report = { ...report, overwritten }
  if (before && changes.opened?.length && !changes.navigated) {
    const controls = await openedControls(tabId, before)
    if (controls.controls) {
      // Controls carry only their own names; the layer's other text (a new
      // key, an error, a confirmation) stays in added unless the controls
      // already spell it out.
      const names = controls.controls.map((c) => /"(.*)"$/.exec(c)?.[1] ?? '').filter(Boolean)
      const added = (changes.added ?? []).filter((text) => names.reduce((rest, name) => rest.split(name).join(' '), text).trim())
      report = { ...changes, ...controls }
      if (added.length) report.added = added
      else delete report.added
    }
  }
  return textResult(JSON.stringify(ref ? { refId: ref, ...(files && { files }), ...(set !== undefined && { set }), changes: report } : { changes: report }))
}
