// Passing a tab between the agent and the user. The user takes a tab with the
// toolbar button or the keyboard shortcut; an agent offers one with
// browser_handoff. Either way the user gets the page as if bro were not there,
// password manager prompts included.
import { cdpSession } from '../cdp.js'
import { restoreForeignExtensionFrames } from '../foreign-frames.js'
import { agentUsed, endsWithNavigation, forget, hold, release, restoreTakeovers, showControl, userControls, whileAgentControls } from '../takeover.js'
import { dispatchTool, registerTool } from '../tool-registry.js'
import { stopLatches } from '../watch.js'
import { revokeLoginForm } from './login.js'

// A page whose main thread is busy answers late. The tab is the user's by
// then, and the scripts still run when the page gets to them.
const PAGE_MS = 3_000

/** Resolves once the tab is the user's; false when its prompts may need a reload. */
async function takeOver(tabId: number, reason: string, untilNavigation = false): Promise<boolean> {
  if (userControls(tabId)) return true
  revokeLoginForm(tabId)
  // From here on no call starts on the tab, and those in flight have failed.
  await hold(tabId, { reason, untilNavigation })
  await cdpSession.release(tabId)
  const page = (async () => {
    await stopLatches(tabId)
    await restoreForeignExtensionFrames(tabId)
    return true
  })().catch((error: unknown) => {
    console.warn(`[Handoff] tab ${tabId}: could not restore the page:`, error)
    return false
  })
  return Promise.race([page, new Promise<false>((resolve) => setTimeout(() => resolve(false), PAGE_MS))])
}

async function toggle(tabId: number): Promise<void> {
  if (userControls(tabId)) await release(tabId)
  else await takeOver(tabId, '')
}

const report = (error: unknown) => console.error('[Handoff]', error)

chrome.action.onClicked.addListener((tab) => {
  void restoreTakeovers().then(async () => {
    if (tab.id !== undefined && (userControls(tab.id) || agentUsed(tab.id))) await toggle(tab.id)
    else await chrome.runtime.openOptionsPage()
  }).catch(report)
})

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'take-over' || tab?.id === undefined) return
  const { id } = tab
  void restoreTakeovers().then(() => toggle(id)).catch(report)
})

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status) void restoreTakeovers().then(() => showControl(tabId)).catch(report)
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void restoreTakeovers().then(() => forget(tabId)).catch(report)
})

// The page took the passkey and moved on: the user's part is done.
function navigated({ tabId, frameId }: { tabId: number; frameId: number }): void {
  if (frameId !== 0) return
  void restoreTakeovers().then(async () => {
    if (endsWithNavigation(tabId)) await release(tabId)
  }).catch(report)
}
chrome.webNavigation.onCommitted.addListener(navigated)
chrome.webNavigation.onHistoryStateUpdated.addListener(navigated)

// Private to the server's browser_handoff, which validates the arguments.
registerTool('handoff', async (tabId, raw) => {
  const { op, reason, passkeyRefId } = raw as { op: 'start' | 'status' | 'end'; reason?: string; passkeyRefId?: string }
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })
  const tab = (await chrome.tabs.query({})).find((t) => t.id === tabId)
  if (!tab) return result({ control: 'closed' })
  let restored = true
  if (op === 'start') {
    // Shown in its window, which asks for attention but does not take focus:
    // the user may be typing elsewhere.
    await chrome.tabs.update(tabId, { active: true })
    await chrome.windows.update(tab.windowId, { drawAttention: true })
    // The click opens the password manager's prompt, which the next debugger
    // command would remove. Taking the tab over right after it puts back a
    // prompt the click's own cleanup removed.
    if (passkeyRefId !== undefined)
      await whileAgentControls(tabId, () => dispatchTool('click_element', tabId, { refId: passkeyRefId }))
    restored = await takeOver(tabId, reason!, passkeyRefId !== undefined)
  }
  if (op === 'end') await release(tabId)
  return result({ control: userControls(tabId) ? 'user' : 'agent', ...(!restored && { reloadForPrompts: true }) })
})
