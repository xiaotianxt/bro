// Which tabs the user is operating. While the user has a tab, bro holds no
// debugger session on it, runs nothing in it and reads nothing from it, and a
// tool call on it fails at once with USER_CONTROL. bro cannot tell a user who
// left from one who is typing, so a takeover has no timeout: it ends when it is
// handed back or the tab closes. Only a passkey approval the agent asked for
// also ends with the page it was for (untilNavigation).
//
// This module holds only the state, so cdp.ts can ask it; handoff.ts makes the
// transitions.

const KEY = 'takeovers'

/** The server recognizes this prefix (bridge.UserControl in Go). */
export const USER_CONTROL = 'The user is operating this tab'

interface Takeover {
  /** What the agent asked for, or '' when the user took the tab unasked. */
  reason: string
  untilNavigation: boolean
}

interface Stored {
  held: [number, Takeover][]
  used: number[]
}

const held = new Map<number, Takeover>()
// Tabs an agent has worked in: there the toolbar button offers a takeover.
const used = new Set<number>()
const interrupts = new Map<number, Set<(error: Error) => void>>()
let restored: Promise<void> | undefined

/** Loads the state a stopped worker left; every entry point awaits it first. */
export function restoreTakeovers(): Promise<void> {
  return (restored ??= (async () => {
    const stored = (await chrome.storage.session.get(KEY))[KEY] as Stored | undefined
    for (const [tabId, takeover] of stored?.held ?? []) held.set(tabId, takeover)
    for (const tabId of stored?.used ?? []) used.add(tabId)
  })())
}

async function changed(tabId: number): Promise<void> {
  await chrome.storage.session.set({ [KEY]: { held: [...held], used: [...used] } satisfies Stored })
  await showControl(tabId)
}

export function userControls(tabId: number): boolean {
  return held.has(tabId)
}

export function endsWithNavigation(tabId: number): boolean {
  return held.get(tabId)?.untilNavigation === true
}

export function agentUsed(tabId: number): boolean {
  return used.has(tabId)
}

export function assertAgentControls(tabId: number): void {
  if (!held.has(tabId)) return
  throw new Error(
    `${USER_CONTROL}, so bro did nothing. Do not retry or work around it. Call browser_handoff without a reason to wait until they hand it back, then observe the page again.`,
  )
}

export async function markUsed(tabId: number): Promise<void> {
  if (used.has(tabId)) return
  used.add(tabId)
  await changed(tabId)
}

export async function hold(tabId: number, takeover: Takeover): Promise<void> {
  held.set(tabId, takeover)
  const error = new Error(
    `${USER_CONTROL}: they took it over during this call, which may have been partly applied. Call browser_handoff without a reason to wait until they hand it back, then observe the page before deciding what is left to do.`,
  )
  for (const interrupt of interrupts.get(tabId) ?? []) interrupt(error)
  await changed(tabId)
}

export async function release(tabId: number): Promise<void> {
  held.delete(tabId)
  await changed(tabId)
}

export async function forget(tabId: number): Promise<void> {
  if (!held.delete(tabId) && !used.has(tabId)) return
  used.delete(tabId)
  await chrome.storage.session.set({ [KEY]: { held: [...held], used: [...used] } satisfies Stored })
}

/**
 * Runs a tool call on a tab the agent controls. A takeover rejects it at once:
 * the caller learns why instead of waiting for work that lost its debugger,
 * and a result read from the page after that moment is dropped.
 */
export async function whileAgentControls<T>(tabId: number, run: () => Promise<T>): Promise<T> {
  assertAgentControls(tabId)
  const waiting = interrupts.get(tabId) ?? new Set()
  interrupts.set(tabId, waiting)
  let interrupt!: (error: Error) => void
  const taken = new Promise<never>((_, reject) => { interrupt = reject })
  waiting.add(interrupt)
  try {
    return await Promise.race([run(), taken])
  } finally {
    waiting.delete(interrupt)
    if (waiting.size === 0) interrupts.delete(tabId)
  }
}

/** The toolbar button says who has the tab. Chrome clears it on navigation. */
export async function showControl(tabId: number): Promise<void> {
  if (!held.has(tabId) && !used.has(tabId)) return
  const reason = held.get(tabId)?.reason
  try {
    // Without text, the tab shows the button's general badge again.
    await chrome.action.setBadgeText({ tabId, ...(reason !== undefined && { text: 'YOU' }) })
    await chrome.action.setTitle({
      tabId,
      title: reason === undefined
        ? 'bro: an agent uses this tab. Click to take it over.'
        : `bro: you are operating this tab. Click to hand it back to the agent.${reason && `\n\nThe agent asks: ${reason}`}`,
    })
  } catch (error) {
    // The tab closed meanwhile; any other failure is a bug worth seeing.
    if (!/No tab with id/i.test(String(error))) throw error
  }
}
