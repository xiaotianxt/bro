// Reports what an action visibly changed in the main frame, so the caller
// does not sleep a fixed delay and read the page back to find out.
//
// The watch settles when the DOM has been quiet for QUIET_MS after the action
// returned and after the last fetch/XHR the action started has answered, or
// CAP_MS after the action. A request is the action's when Chrome reports it
// after the watch began; a beacon, a WebSocket or a request already in flight
// is not waited for. A change that starts after a quiet gap with no request
// out (a page timer) is still missed; callers use a condition wait for those.
// The extension polls the page's mutation clock: bro tabs are usually in the
// background, where Chrome throttles page timers to about one per second.

import { cdpSession } from './cdp.js'
import { takeDialogs } from './dialogs.js'
import { inLivePage, sinceResumed } from './render-state.js'

export const QUIET_MS = 400
export const CAP_MS = 3000
// A brief watch (a field step with another field step after it) settles this
// long after the action when the action changed nothing the watch can see: no
// node added or text changed, no request, no navigation. The time lets
// Chrome's report of a request the page sent synchronously arrive. Anything
// seen falls back to the full quiet wait. The run's last field step waits in
// full and then checks the values the brief steps set (the act tool), so a
// later effect that rewrites a field is reported. Given up: a later effect
// that changes only attributes or other controls before the next field step
// runs (a debounced handler, a server push over a WebSocket).
export const BRIEF_MS = 50

export interface ChangeReport {
  settledMs: number
  quiet: boolean
  navigated?: string
  navigating?: string
  opened?: string[]
  closed?: string[]
  // The action closed its own tab, as a popup's Save or an OAuth consent does.
  tabClosed?: boolean
  // Tabs or popup windows the action opened from this tab.
  popups?: { tabId: number; url: string }[]
  alerts?: string[]
  // Native dialogs the action opened, with how bro answered them.
  dialogs?: string[]
  // Requests the action started that had not answered at the cap.
  waitingOn?: string[]
  added?: string[]
  // Filled in by the act tool: earlier field steps of a brief run whose value
  // the page changed or whose control it replaced.
  overwritten?: string[]
  // Filled in by the act tool from the AX tree: refs inside opened layers.
  controls?: string[]
  moreControls?: string
}

interface Watch {
  url: string
  started: number
  last: number
  observer: MutationObserver
  touched: Set<Node>
  layers: string[]
  alerts: string[]
  // Destination of a navigation that started and has not finished in this document.
  navigating?: string
}

// Serialized into the page: everything below must stay self-contained.
function startWatch(): void {
  const describe = (el: Element | null): string => {
    if (!el || el === document.body || el === document.documentElement) return ''
    const label =
      el.getAttribute('aria-label') ??
      (el.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
    const text = (label || (el as HTMLElement).innerText || '').trim().replace(/\s+/g, ' ')
    const role = el.getAttribute('role') ?? el.tagName.toLowerCase()
    return `${role} "${text.slice(0, 80)}"`
  }
  const shown = (el: Element) =>
    typeof el.checkVisibility === 'function'
      ? el.checkVisibility()
      : el.getBoundingClientRect().width > 0
  const layers = () =>
    [
      ...document.querySelectorAll(
        '[role=dialog],[role=alertdialog],dialog[open],[role=menu],[role=listbox]',
      ),
    ]
      .filter(shown)
      .map(describe)
  const alerts = () =>
    [...document.querySelectorAll('[role=alert],[aria-live=assertive],[aria-invalid=true]')]
      .filter(shown)
      .map((el) =>
        el.getAttribute('aria-invalid') === 'true'
          ? `invalid ${describe(el)}`
          : ((el as HTMLElement).innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 160),
      )
      .filter(Boolean)
  const scope = globalThis as typeof globalThis & { __broWatch?: Watch }
  scope.__broWatch?.observer.disconnect()
  const now = performance.now()
  const watch: Watch = {
    url: location.href,
    started: now,
    last: now,
    touched: new Set(),
    layers: layers(),
    alerts: alerts(),
    observer: new MutationObserver((records) => {
      watch.last = performance.now()
      for (const record of records) {
        if (record.type === 'characterData') watch.touched.add(record.target)
        for (const node of record.addedNodes) watch.touched.add(node)
      }
    }),
  }
  // Attributes are excluded: animations and class toggles would keep a page
  // from ever settling. Opened/closed layers are compared by query instead.
  watch.observer.observe(document, { subtree: true, childList: true, characterData: true })
  // The Navigation API sees form posts and link clicks before the response
  // arrives; same-document navigations finish with navigatesuccess/error.
  const navigation = (globalThis as { navigation?: EventTarget }).navigation
  navigation?.addEventListener('navigate', (event) => {
    if (scope.__broWatch === watch)
      watch.navigating = (event as Event & { destination: { url: string } }).destination.url
  })
  for (const done of ['navigatesuccess', 'navigateerror'])
    navigation?.addEventListener(done, () => {
      if (scope.__broWatch === watch) delete watch.navigating
    })
  scope.__broWatch = watch
}

// Milliseconds since the last mutation and since the watch started.
function watchAges(): { quiet: number; total: number; navigating: boolean } | null {
  const watch = (globalThis as typeof globalThis & { __broWatch?: Watch }).__broWatch
  if (!watch) return null
  const now = performance.now()
  return { quiet: now - watch.last, total: now - watch.started, navigating: !!watch.navigating }
}

function collectWatch(quietMs: number): ChangeReport | null {
  const scope = globalThis as typeof globalThis & { __broWatch?: Watch }
  const watch = scope.__broWatch
  if (!watch) return null
  watch.observer.disconnect()
  delete scope.__broWatch
  const now = performance.now()
  const describe = (el: Element | null): string => {
    if (!el || el === document.body || el === document.documentElement) return ''
    const label =
      el.getAttribute('aria-label') ??
      (el.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
    const text = (label || (el as HTMLElement).innerText || '').trim().replace(/\s+/g, ' ')
    const role = el.getAttribute('role') ?? el.tagName.toLowerCase()
    return `${role} "${text.slice(0, 80)}"`
  }
  const shown = (el: Element) =>
    typeof el.checkVisibility === 'function'
      ? el.checkVisibility()
      : el.getBoundingClientRect().width > 0
  const layers = [
    ...document.querySelectorAll(
      '[role=dialog],[role=alertdialog],dialog[open],[role=menu],[role=listbox]',
    ),
  ]
    .filter(shown)
    .map(describe)
  const alerts = [
    ...document.querySelectorAll('[role=alert],[aria-live=assertive],[aria-invalid=true]'),
  ]
    .filter(shown)
    .map((el) =>
      el.getAttribute('aria-invalid') === 'true'
        ? `invalid ${describe(el)}`
        : ((el as HTMLElement).innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 160),
    )
    .filter(Boolean)
  // Visible text of the outermost touched elements, so a re-rendered subtree
  // reports once rather than once per descendant.
  const roots: Element[] = []
  for (const node of watch.touched) {
    const el = node instanceof Element ? node : node.parentElement
    if (!el || !el.isConnected || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue
    if (roots.some((root) => root.contains(el))) continue
    for (let i = roots.length - 1; i >= 0; i--) if (el.contains(roots[i]!)) roots.splice(i, 1)
    roots.push(el)
  }
  const added = [
    ...new Set(
      roots
        .filter(shown)
        .map((el) => ((el as HTMLElement).innerText ?? '').trim().replace(/\s+/g, ' '))
        .filter(Boolean)
        .map((text) => text.slice(0, 120)),
    ),
  ].slice(0, 5)
  const report: ChangeReport = {
    settledMs: Math.round(now - watch.started),
    quiet: now - watch.last >= quietMs,
  }
  if (location.href !== watch.url) report.navigated = location.href
  else if (watch.navigating) report.navigating = watch.navigating
  const opened = layers.filter((layer) => !watch.layers.includes(layer))
  const closed = watch.layers.filter((layer) => !layers.includes(layer))
  const newAlerts = alerts.filter((alert) => !watch.alerts.includes(alert))
  if (opened.length) report.opened = opened
  if (closed.length) report.closed = closed
  if (newAlerts.length) report.alerts = newAlerts
  if (added.length) report.added = added
  return report
}

const WAITED_TYPES = new Set(['Fetch', 'XHR'])
const MAX_WAITING_LISTED = 3

interface RequestWillBeSent {
  requestId: string
  type?: string
  request: { method: string; url: string }
}

// The fetch/XHR requests Chrome reports from now on, until stop(). Network is
// left enabled: network capture may share it, and it ends with the session.
async function trackRequests(tabId: number) {
  const pending = new Map<string, string>()
  let lastAnswered = -Infinity
  let seen = 0
  const answered = ({ requestId }: { requestId: string }) => {
    if (pending.delete(requestId)) lastAnswered = Date.now()
  }
  const stops = [
    cdpSession.onEvent(tabId, 'Network.requestWillBeSent', (params) => {
      const p = params as RequestWillBeSent
      if (p.type !== undefined && WAITED_TYPES.has(p.type)) {
        pending.set(p.requestId, `${p.request.method} ${p.request.url}`)
        seen++
      }
    }),
    // A response counts as the answer: a page that never reads a body (a
    // fire-and-forget fetch) gets no loadingFinished until the body is read,
    // and a streamed body may never finish.
    cdpSession.onEvent(tabId, 'Network.responseReceived', (params) => answered(params as { requestId: string })),
    cdpSession.onEvent(tabId, 'Network.loadingFinished', (params) => answered(params as { requestId: string })),
    cdpSession.onEvent(tabId, 'Network.loadingFailed', (params) => answered(params as { requestId: string })),
  ]
  await cdpSession.send(tabId, 'Network.enable', {})
  return {
    pending: () => pending.size,
    seen: () => seen,
    sinceAnswered: () => Date.now() - lastAnswered,
    waitingOn: () => [...pending.values()].slice(0, MAX_WAITING_LISTED).map((r) => (r.length > 160 ? r.slice(0, 160) + '…' : r)),
    stop: () => stops.forEach((stop) => stop()),
  }
}

export async function watchChanges(
  tabId: number,
  action: () => Promise<unknown>,
  brief = false,
): Promise<{ changes: ChangeReport }> {
  const started = Date.now()
  takeDialogs(tabId)
  await inLivePage({
    target: { tabId, frameIds: [0] },
    world: 'ISOLATED',
    func: startWatch,
  })
  const requests = await trackRequests(tabId)
  const opened: number[] = []
  const onCreated = (tab: chrome.tabs.Tab) => {
    if (tab.openerTabId === tabId && tab.id !== undefined) opened.push(tab.id)
  }
  chrome.tabs.onCreated.addListener(onCreated)
  try {
    try {
      await action()
    } catch (error) {
      // A page can close its own tab inside the handler (window.close on a
      // popup's Save), before the action's last CDP call returns.
      if (await chrome.tabs.get(tabId).then(() => true, () => false)) throw error
      return { changes: withDialogs(tabId, { settledMs: Date.now() - started, quiet: true, tabClosed: true }) }
    }
    const settled = await settle(tabId, started, requests, brief)
    if (opened.length) {
      const popups = await Promise.all(opened.map((id) => chrome.tabs.get(id).then(
        (tab) => ({ tabId: id, url: tab.pendingUrl || tab.url || '' }), () => undefined)))
      const live = popups.filter((p) => p !== undefined)
      if (live.length) settled.changes = { ...settled.changes, popups: live }
    }
    return settled
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated)
    requests.stop()
  }
}

async function settle(
  tabId: number,
  started: number,
  requests: Awaited<ReturnType<typeof trackRequests>>,
  brief: boolean,
): Promise<{ changes: ChangeReport }> {
  const inPage = <A extends unknown[], R>(func: (...args: A) => R, args: A) =>
    inLivePage({ target: { tabId, frameIds: [0] }, world: 'ISOLATED', func, args })
      .then(([frame]) => frame?.result as Awaited<R> | undefined)
  try {
    // Page time at which the action returned. Quiet and the cap count from
    // there: time the action spent before its effect (preparing a point, a
    // hidden tab waiting for a composited frame) is not the page settling, and
    // counting it settled the report before a click's fetch could answer.
    let acted: number | undefined
    for (;;) {
      const ages = await inPage(watchAges, [])
      if (!ages) break
      acted ??= ages.total
      // An answer renders in a task after it arrives: quiet restarts there,
      // and again when bro resumes a page Chrome froze, which renders then.
      const quiet = Math.min(ages.quiet, ages.total - acted, requests.sinceAnswered(), sinceResumed(tabId))
      const idle = quiet >= QUIET_MS && !ages.navigating && requests.pending() === 0
      if (idle || ages.total - acted >= CAP_MS) break
      // ages.quiet === ages.total: no mutation since the watch began.
      const untouched = ages.quiet === ages.total && !ages.navigating && requests.seen() === 0
      if (brief && !untouched) brief = false
      if (brief && ages.total - acted >= BRIEF_MS) break
      const wait = brief ? BRIEF_MS - (ages.total - acted) : QUIET_MS - quiet
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(10, wait))))
    }
    // A brief settle saw no mutation at all, so it reports quiet.
    const changes = await inPage(collectWatch, [brief ? 0 : QUIET_MS])
    if (changes) {
      const waitingOn = requests.waitingOn()
      if (waitingOn.length) {
        changes.waitingOn = waitingOn
        changes.quiet = false
      }
      return { changes: withDialogs(tabId, changes) }
    }
  } catch (error) {
    // A cross-document navigation destroys the watch's world mid-collection.
    if (!/Frame with ID 0 was removed|document.*(unloaded|changed)|No frame with id|No tab with id/i.test(String(error)))
      throw error
  }
  // The watched document is gone: the action navigated or closed its tab.
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab) return { changes: withDialogs(tabId, { settledMs: Date.now() - started, quiet: true, tabClosed: true }) }
  return {
    changes: withDialogs(tabId, { settledMs: Date.now() - started, quiet: false, navigated: tab.pendingUrl ?? tab.url ?? '' }),
  }
}

function withDialogs(tabId: number, changes: ChangeReport): ChangeReport {
  const dialogs = takeDialogs(tabId)
  return dialogs.length ? { ...changes, dialogs } : changes
}
