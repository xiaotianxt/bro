// Chrome Extension background service worker (Manifest V3).

import { isToolCallMessage } from '@bro/shared'
import { cdpSession } from './cdp.js'
import { bridgeClient } from './bridge-client.js'
import { dispatchTool } from './tool-registry.js'
import { installDialogAnswers, takeDialogs } from './dialogs.js'
import { ALARM_KEEPALIVE, ALARM_WS_RECONNECT } from './bridge-client.js'
import { ActiveRequestTracker } from './request-tracker.js'
import { restoreUserScripts } from '../userscripts.js'
import { restoreRenderPump } from './render-pump.js'
import { keepLive } from './render-state.js'
import { markUsed, restoreTakeovers, whileAgentControls } from './takeover.js'
// Register all tools (side-effect imports — each module calls registerTool)
import './tools/computer.js'
import './tools/navigation.js'
import './tools/dom.js'
import './tools/monitoring.js'
import './tools/tabs.js'
import './tools/upload.js'
import './tools/misc.js'
import './tools/userscripts.js'
import './tools/extensions.js'
import './tools/microphone.js'
import './tools/handoff.js'
import './watch.js'
import { authorizeLoginFill, revokeLoginForm } from './tools/login.js'

chrome.tabs.onRemoved.addListener(revokeLoginForm)
import { PAUSE_ALARM, recoverPause } from './extension-pause.js'
import { MICROPHONE_ALARM, recoverMicrophone } from './microphone.js'

installDialogAnswers()
void recoverPause().catch((error: unknown) => {
  console.error('[ExtensionPause] Recovery needs attention:', error)
})

function checkMicrophone(): void {
  void recoverMicrophone().catch((error: unknown) => {
    console.error('[Microphone] Could not end an expired grant:', error)
  })
}
checkMicrophone()

void restoreUserScripts().catch((error: unknown) => {
  console.warn('[UserScripts] Failed to restore registered scripts:', error)
})

void restoreTakeovers().then(restoreRenderPump).catch((error: unknown) => {
  console.warn('[RenderPump] Failed to restore background tabs:', error)
})

const activeRequests = new ActiveRequestTracker()

function detachIfIdle(tabId: number): void {
  void cdpSession.detachIfIdle(tabId).catch(() => {
    // Detach is best-effort; tool results should not fail because cleanup did.
  })
}

void bridgeClient.connect().catch((error: unknown) => {
  console.error('[ServiceWorker] Initial connection failed:', error)
})

// Tools that act on or read a page. Chrome may have frozen a background tab
// since bro last touched it; these resume it first (render-state.ts). Watch
// probes, tab and profile tools only observe or never touch the page.
const PAGE_TOOLS = new Set([
  'read_page', 'find', 'get_page_text', 'extract_page', 'form_input', 'frames_list', 'javascript_tool',
  'click_element', 'scroll_element', 'fill_element', 'get_element_info', 'wait_for_element', 'act_element',
  'file_upload', 'computer', '__bro_login_inspect', '__bro_login_fill',
])

// Tools that touch no page, so they also run on a tab the user took over. Any
// other tool is refused there. Closing a tab is refused in tools/tabs.ts.
const TAKEOVER_TOOLS = new Set([
  'handoff', 'debugger_diagnose', 'dialog_answer', 'microphone_access',
  'tabs_context', 'tabs_create', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_claim', 'tabs_finalize',
  'tabs_activate', 'tabs_close', 'session_name',
  'userscripts_register', 'userscripts_unregister', 'userscripts_list',
  'extensions_status', 'extensions_pause', 'extensions_resume',
])

// Handle incoming messages from the MCP server.
bridgeClient.onMessage(async (msg) => {
  if (!isToolCallMessage(msg)) return

  const { requestId, tool, args, tabId } = msg

  activeRequests.start(requestId)
  let resolvedTabId: number | undefined

  try {
    // Determine the active tab if no tabId was specified.
    // This can fail if no Chrome window is focused — keep it inside try so
    // the error is returned as tool_error instead of causing a 30s timeout.
    // Profile tools must work even with no active web tab.
    const profileTool = ['extensions_status', 'extensions_pause', 'extensions_resume'].includes(tool)
    if (!profileTool) {
      resolvedTabId = await resolveTabId(tabId)
      activeRequests.setResolvedTabId(requestId, resolvedTabId)
    }

    if (resolvedTabId !== undefined) takeDialogs(resolvedTabId)
    await restoreTakeovers()
    const target = resolvedTabId ?? 0
    const run = async () => {
      if (PAGE_TOOLS.has(tool)) await keepLive(target)
      return dispatchTool(tool, target, args)
    }
    let handled
    if (TAKEOVER_TOOLS.has(tool)) handled = await run()
    else {
      if (tabId !== undefined) await markUsed(tabId)
      handled = await whileAgentControls(target, run)
    }
    // Tools that report changes (act_element) have taken their dialogs already.
    const dialogs = resolvedTabId === undefined ? [] : takeDialogs(resolvedTabId)
    const result = dialogs.length
      ? { ...handled, content: [...handled.content, { type: 'text' as const, text: `Native dialogs answered: ${dialogs.join('; ')}` }] }
      : handled

    bridgeClient.send({ type: 'tool_result', requestId, result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    bridgeClient.send({
      type: 'tool_error',
      requestId,
      error: { message },
    })
  } finally {
    activeRequests.finish(requestId)
    if (resolvedTabId !== undefined && !activeRequests.hasActiveRequestForTab(resolvedTabId)) {
      detachIfIdle(resolvedTabId)
    }
  }
})

// Handle messages from the injected login fill script and the options page.
chrome.runtime.onMessage.addListener(
  (message: unknown, sender, sendResponse) => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message)
    ) {
      return false
    }

    const msgType = (message as { type: string }).type

    if (msgType === 'BRO_LOGIN_AUTHORIZE') {
      const { formToken, nonce } = message as { formToken?: unknown; nonce?: unknown }
      const authorized = sender.id === chrome.runtime.id && sender.tab?.id !== undefined &&
        sender.frameId === 0 && typeof sender.documentId === 'string' &&
        authorizeLoginFill(sender.tab.id, sender.documentId, formToken, nonce)
      sendResponse({ authorized })
      return false
    }

    if (msgType === 'EXTENSION_CONTROL') {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('options.html')) return false
      const { tool, args } = message as { tool?: unknown; args?: unknown }
      if (typeof tool !== 'string' || !['extensions_status', 'extensions_pause', 'extensions_resume'].includes(tool)) return false
      void dispatchTool(tool, 0, args).then(
        result => sendResponse({ result }),
        (error: unknown) => sendResponse({ error: error instanceof Error ? error.message : String(error) }),
      )
      return true
    }

    // -----------------------------------------------------------------------
    // GET_STATUS — options page queries current connection state
    // -----------------------------------------------------------------------
    if (msgType === 'GET_STATUS') {
      sendResponse({
        type: 'STATUS',
        connected: bridgeClient.isConnected,
        extensionId: chrome.runtime.id,
      })
      return true
    }

    // -----------------------------------------------------------------------
    // RECONNECT — options page requests reconnection after URL change
    // -----------------------------------------------------------------------
    if (msgType === 'RECONNECT') {
      bridgeClient.disconnect()
      void bridgeClient.connect().catch((error: unknown) => {
        console.error('[ServiceWorker] Reconnect failed:', error)
      })
      sendResponse({ ok: true })
      return true
    }

    return false
  },
)

// Detach all CDP sessions when the service worker is being unloaded.
// 'beforeunload' is fired on service worker shutdown.
addEventListener('beforeunload', () => {
  bridgeClient.disconnect()
  void cdpSession.detachAll()
})

// ---------------------------------------------------------------------------
// Alarm handler — used for keepalive and reconnect (MV3 service workers are
// suspended when idle, which kills setTimeout timers; alarms persist).
// ---------------------------------------------------------------------------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PAUSE_ALARM) {
    void recoverPause().catch((error: unknown) => {
      console.error('[ExtensionPause] Restore needs attention:', error)
    })
  }
  if (alarm.name === MICROPHONE_ALARM) checkMicrophone()
  if (alarm.name === ALARM_KEEPALIVE || alarm.name === ALARM_WS_RECONNECT) {
    void bridgeClient.onAlarm(alarm.name)
  }
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns tabId if provided, otherwise queries Chrome for the active tab.
 */
async function resolveTabId(tabId: number | undefined): Promise<number> {
  if (tabId !== undefined) return tabId

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  const activeTab = tabs[0]
  if (!activeTab?.id) {
    throw new Error('No active tab found')
  }
  return activeTab.id
}
