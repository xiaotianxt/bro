// Tab management tools — tabs_context, tabs_create, tabs_context_mcp, tabs_create_mcp

import { assertAgentControls } from '../takeover.js'
import type { ToolResult } from '@bro/shared'
import { registerTool } from '../tool-registry.js'
import { ReadinessTimeout, navigateDocument } from '../navigation.js'
import { keepRendering } from '../render-pump.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TabsCreateArgs {
  sessionName?: string
  active?: boolean
  sessionId?: string
  windowId?: number
  url?: string
  allowNotReady?: boolean
  deferReadiness?: boolean
}

interface TabsMcpArgs {
  sessionId?: string
  tabId?: number
}

interface TabsCreateMcpArgs extends TabsMcpArgs {
  active?: boolean
  url?: string
}

interface SessionNameArgs {
  sessionId: string
  name: string
}

interface TabsClaimArgs {
  sessionId?: string
  tabId: number
  active?: boolean
}

interface TabsFinalizeArgs {
  sessionId?: string
  closeTabIds?: number[]
  keep?: Array<{
    tabId: number
    status?: string
    reason?: string
  }>
}

// ---------------------------------------------------------------------------
// Storage key helpers
// ---------------------------------------------------------------------------

const SESSION_GROUP_KEY_PREFIX = 'session_group_'
const SESSION_NAME_KEY_PREFIX = 'session_name_'
const SESSION_OWNED_TABS_KEY_PREFIX = 'session_owned_tabs_'
const SESSION_CLAIMED_TABS_KEY_PREFIX = 'session_claimed_tabs_'

function sessionGroupKey(sessionId: string): string {
  return `${SESSION_GROUP_KEY_PREFIX}${sessionId}`
}

function sessionNameKey(sessionId: string): string {
  return `${SESSION_NAME_KEY_PREFIX}${sessionId}`
}

function sessionOwnedTabsKey(sessionId: string): string {
  return `${SESSION_OWNED_TABS_KEY_PREFIX}${sessionId}`
}

function sessionClaimedTabsKey(sessionId: string): string {
  return `${SESSION_CLAIMED_TABS_KEY_PREFIX}${sessionId}`
}

/**
 * Read the tab group ID for a given MCP session from chrome.storage.session.
 */
async function getSessionGroupId(sessionId: string): Promise<number | undefined> {
  const key = sessionGroupKey(sessionId)
  const result = await chrome.storage.session.get(key)
  const value: unknown = result[key]
  if (typeof value === 'number') return value
  return undefined
}

/**
 * Store the tab group ID for a given MCP session in chrome.storage.session.
 */
async function setSessionGroupId(sessionId: string, groupId: number): Promise<void> {
  const key = sessionGroupKey(sessionId)
  await chrome.storage.session.set({ [key]: groupId })
}

async function getSessionName(sessionId: string): Promise<string | undefined> {
  const key = sessionNameKey(sessionId)
  const result = await chrome.storage.session.get(key)
  const value: unknown = result[key]
  if (typeof value === 'string' && value.length > 0) return value
  return undefined
}

async function setSessionName(sessionId: string, name: string): Promise<void> {
  const key = sessionNameKey(sessionId)
  await chrome.storage.session.set({ [key]: name })
}

async function getSessionTabIds(sessionId: string, kind: 'owned' | 'claimed'): Promise<number[]> {
  const key = kind === 'owned'
    ? sessionOwnedTabsKey(sessionId)
    : sessionClaimedTabsKey(sessionId)
  const result = await chrome.storage.session.get(key)
  const value: unknown = result[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item))
}

async function addSessionTabId(
  sessionId: string,
  kind: 'owned' | 'claimed',
  tabId: number,
): Promise<void> {
  const key = kind === 'owned'
    ? sessionOwnedTabsKey(sessionId)
    : sessionClaimedTabsKey(sessionId)
  const existing = await getSessionTabIds(sessionId, kind)
  const next = [...new Set([...existing, tabId])]
  await chrome.storage.session.set({ [key]: next })
}

async function clearSessionState(sessionId: string): Promise<void> {
  await chrome.storage.session.remove([
    sessionGroupKey(sessionId),
    sessionNameKey(sessionId),
    sessionOwnedTabsKey(sessionId),
    sessionClaimedTabsKey(sessionId),
  ])
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

interface TabsContextArgs {
  all?: boolean
  tabId?: number
}

function validateTabsContextArgs(args: unknown): TabsContextArgs {
  if (typeof args !== 'object' || args === null) {
    return {}
  }
  const a = args as Record<string, unknown>
  const result: TabsContextArgs = {}
  if (a['all'] !== undefined) {
    if (typeof a['all'] !== 'boolean') {
      throw new Error('tabs_context: "all" must be a boolean')
    }
    result.all = a['all']
  }
  if (a['tabId'] !== undefined) {
    if (typeof a['tabId'] !== 'number' || !Number.isInteger(a['tabId'])) {
      throw new Error('tabs_context: "tabId" must be an integer')
    }
    result.tabId = a['tabId']
  }
  return result
}

function validateTabsCreateArgs(args: unknown): TabsCreateArgs {
  if (typeof args !== 'object' || args === null) {
    return {}
  }
  const a = args as Record<string, unknown>
  const result: TabsCreateArgs = {}
  if (a['sessionName'] !== undefined) {
    if (typeof a['sessionName'] !== 'string' || !a['sessionName'].trim())
      throw new Error('tabs_create: sessionName must be a nonempty string')
    result.sessionName = a['sessionName']
  }
  if (a['active'] !== undefined) {
    if (typeof a['active'] !== 'boolean') {
      throw new Error('tabs_create: "active" must be a boolean')
    }
    result.active = a['active']
  }
  if (a['sessionId'] !== undefined) {
    if (typeof a['sessionId'] !== 'string') {
      throw new Error('tabs_create: "sessionId" must be a string')
    }
    result.sessionId = a['sessionId']
  }
  if (a['windowId'] !== undefined) {
    if (typeof a['windowId'] !== 'number' || !Number.isInteger(a['windowId'])) {
      throw new Error('tabs_create: "windowId" must be an integer')
    }
    result.windowId = a['windowId']
  }
  if (a['url'] !== undefined) {
    if (typeof a['url'] !== 'string') {
      throw new Error('tabs_create: "url" must be a string')
    }
    result.url = a['url']
  }
  if (a['allowNotReady'] !== undefined) {
    if (typeof a['allowNotReady'] !== 'boolean') {
      throw new Error('tabs_create: "allowNotReady" must be a boolean')
    }
    result.allowNotReady = a['allowNotReady']
  }
  if (a['deferReadiness'] !== undefined) {
    if (typeof a['deferReadiness'] !== 'boolean') {
      throw new Error('tabs_create: "deferReadiness" must be a boolean')
    }
    if (a['deferReadiness'] && result.allowNotReady) {
      throw new Error('tabs_create: "deferReadiness" and "allowNotReady" are exclusive')
    }
    result.deferReadiness = a['deferReadiness']
  }
  return result
}

function validateSessionNameArgs(args: unknown): SessionNameArgs {
  if (typeof args !== 'object' || args === null) {
    throw new Error('session_name requires an object')
  }
  const a = args as Record<string, unknown>
  if (typeof a['sessionId'] !== 'string' || a['sessionId'].length === 0) {
    throw new Error('session_name: "sessionId" must be a non-empty string')
  }
  if (typeof a['name'] !== 'string' || a['name'].length === 0) {
    throw new Error('session_name: "name" must be a non-empty string')
  }
  return {
    sessionId: a['sessionId'],
    name: a['name'],
  }
}

function validateTabsClaimArgs(args: unknown): TabsClaimArgs {
  if (typeof args !== 'object' || args === null) {
    throw new Error('tabs_claim requires an object')
  }
  const a = args as Record<string, unknown>
  if (typeof a['tabId'] !== 'number' || !Number.isInteger(a['tabId'])) {
    throw new Error('tabs_claim: "tabId" must be an integer')
  }
  const result: TabsClaimArgs = { tabId: a['tabId'] }
  if (a['sessionId'] !== undefined) {
    if (typeof a['sessionId'] !== 'string') {
      throw new Error('tabs_claim: "sessionId" must be a string')
    }
    result.sessionId = a['sessionId']
  }
  if (a['active'] !== undefined) {
    if (typeof a['active'] !== 'boolean') {
      throw new Error('tabs_claim: "active" must be a boolean')
    }
    result.active = a['active']
  }
  return result
}

function validateTabsFinalizeArgs(args: unknown): TabsFinalizeArgs {
  if (typeof args !== 'object' || args === null) {
    return {}
  }
  const a = args as Record<string, unknown>
  const result: TabsFinalizeArgs = {}
  if (a['sessionId'] !== undefined) {
    if (typeof a['sessionId'] !== 'string') {
      throw new Error('tabs_finalize: "sessionId" must be a string')
    }
    result.sessionId = a['sessionId']
  }
  if (a['closeTabIds'] !== undefined) {
    if (!Array.isArray(a['closeTabIds'])) {
      throw new Error('tabs_finalize: "closeTabIds" must be an array')
    }
    result.closeTabIds = a['closeTabIds'].map((value) => {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error('tabs_finalize: "closeTabIds" must contain integers')
      }
      return value
    })
  }
  if (a['keep'] !== undefined) {
    if (!Array.isArray(a['keep'])) {
      throw new Error('tabs_finalize: "keep" must be an array')
    }
    result.keep = a['keep'].map((value) => {
      if (typeof value !== 'object' || value === null) {
        throw new Error('tabs_finalize: "keep" entries must be objects')
      }
      const item = value as Record<string, unknown>
      if (typeof item['tabId'] !== 'number' || !Number.isInteger(item['tabId'])) {
        throw new Error('tabs_finalize: keep[].tabId must be an integer')
      }
      const keepItem: { tabId: number; status?: string; reason?: string } = {
        tabId: item['tabId'],
      }
      if (typeof item['status'] === 'string') keepItem.status = item['status']
      if (typeof item['reason'] === 'string') keepItem.reason = item['reason']
      return keepItem
    })
  }
  return result
}

function validateTabsMcpArgs(args: unknown): TabsMcpArgs {
  if (typeof args !== 'object' || args === null) {
    return {}
  }
  const a = args as Record<string, unknown>
  const result: TabsMcpArgs = {}
  if (a['sessionId'] !== undefined) {
    if (typeof a['sessionId'] !== 'string') {
      throw new Error('"sessionId" must be a string')
    }
    result.sessionId = a['sessionId']
  }
  if (a['tabId'] !== undefined) {
    if (typeof a['tabId'] !== 'number' || !Number.isInteger(a['tabId'])) {
      throw new Error('"tabId" must be an integer')
    }
    result.tabId = a['tabId']
  }
  return result
}

function validateTabsCreateMcpArgs(args: unknown): TabsCreateMcpArgs {
  if (typeof args !== 'object' || args === null) {
    return {}
  }
  const a = args as Record<string, unknown>
  const result: TabsCreateMcpArgs = {}
  if (a['sessionId'] !== undefined) {
    if (typeof a['sessionId'] !== 'string') {
      throw new Error('"sessionId" must be a string')
    }
    result.sessionId = a['sessionId']
  }
  if (a['tabId'] !== undefined) {
    if (typeof a['tabId'] !== 'number' || !Number.isInteger(a['tabId'])) {
      throw new Error('"tabId" must be an integer')
    }
    result.tabId = a['tabId']
  }
  if (a['active'] !== undefined) {
    if (typeof a['active'] !== 'boolean') {
      throw new Error('tabs_create_mcp: "active" must be a boolean')
    }
    result.active = a['active']
  }
  if (a['url'] !== undefined) {
    if (typeof a['url'] !== 'string') {
      throw new Error('tabs_create_mcp: "url" must be a string')
    }
    result.url = a['url']
  }
  return result
}

// ---------------------------------------------------------------------------
// Helper: build tab listing text for a set of tabs
// ---------------------------------------------------------------------------

function buildTabListText(
  tabs: chrome.tabs.Tab[],
  activeTabId: number | undefined,
  groupName: string | undefined,
): string {
  const lines: string[] = []

  if (groupName !== undefined) {
    lines.push(`Tab group: ${groupName}`)
  }

  if (activeTabId !== undefined) {
    const activeTab = tabs.find((t) => t.id === activeTabId)
    if (activeTab) {
      lines.push(`Active tab: ${activeTab.url ?? '(no URL)'} (ID: ${activeTab.id ?? 'unknown'})`)
    }
  }

  if (tabs.length > 0) {
    lines.push(`Tabs (${tabs.length}):`)
    for (const tab of tabs) {
      const marker = tab.id === activeTabId ? '*' : ' '
      lines.push(`  ${marker} [${tab.id ?? 'unknown'}] ${tab.url ?? '(no URL)'}`)
    }
  } else {
    lines.push('No tabs in group.')
  }

  return lines.join('\n')
}

async function getActiveTabIdForWindow(windowId: number | undefined): Promise<number | undefined> {
  const queryInfo: chrome.tabs.QueryInfo = { active: true }
  if (windowId !== undefined) {
    queryInfo.windowId = windowId
  } else {
    queryInfo.currentWindow = true
  }
  const activeTabs = await chrome.tabs.query(queryInfo)
  return activeTabs[0]?.id
}

async function getAnchorTab(tabId: number | undefined): Promise<chrome.tabs.Tab> {
  if (tabId !== undefined) {
    return chrome.tabs.get(tabId)
  }

  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true })
  const activeTab = activeTabs[0]
  if (!activeTab) {
    throw new Error('No active tab found.')
  }
  return activeTab
}

async function ensureSessionGroup(sessionId: string, tabId: number, windowId: number): Promise<number> {
  let groupId = await getSessionGroupId(sessionId)

  if (groupId !== undefined) {
    try {
      await chrome.tabGroups.get(groupId)
    } catch {
      groupId = undefined
    }
  }

  if (groupId === undefined) {
    // Without a window, the group goes to the focused window, which may be an
    // app or popup window that cannot hold groups.
    groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } })
    await setSessionGroupId(sessionId, groupId)
  } else {
    await chrome.tabs.group({ tabIds: tabId, groupId })
  }

  const title = await getSessionName(sessionId)
    ?? (sessionId.length > 20 ? sessionId.slice(0, 20) + '…' : sessionId)
  await chrome.tabGroups.update(groupId, { title })
  return groupId
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

/**
 * tabs_context: Returns info about current tab group and open tabs.
 */
async function getInstanceId(): Promise<string> {
  return new Promise((resolve) => {
    chrome.storage.local.get({ instance_id: '' }, (items) => {
      void chrome.runtime.lastError
      resolve(typeof items['instance_id'] === 'string' ? items['instance_id'] : '')
    })
  })
}

async function executeTabsContext(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsContextArgs(rawArgs)

  const instanceId = await getInstanceId()
  const browserIdLine = instanceId ? `browserId: ${instanceId}` : ''

  let anchorTab: chrome.tabs.Tab
  try {
    anchorTab = await getAnchorTab(args.tabId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: [browserIdLine, message].filter(Boolean).join('\n') }],
    }
  }

  if (args.all) {
    // Every window the extension can see, incognito ones included when Chrome
    // allows the extension there. Window membership and active flags all come
    // from this one snapshot: the anchor tab only names a tab, and its window is
    // wherever the snapshot holds it, so a tab moved, activated or closed since
    // the anchor lookup cannot make the header disagree with the list. A closed
    // anchor tab leaves no anchor window. The anchor window comes first and
    // keeps the "Active tab" line callers already read.
    const windows = await chrome.windows.getAll({ populate: true })
    const anchorWindow = windows.find((w) => w.tabs?.some((t) => t.id === anchorTab.id))
    windows.sort((a, b) => Number(b === anchorWindow) - Number(a === anchorWindow))
    const lines = [browserIdLine]
    const anchorActive = anchorWindow?.tabs?.find((t) => t.active)
    if (anchorActive) lines.push(`Active tab: ${anchorActive.url ?? '(no URL)'} (ID: ${anchorActive.id ?? 'unknown'})`)
    for (const win of windows) {
      const tags = [
        win === anchorWindow ? 'anchor' : '',
        win.incognito ? 'incognito' : '',
        win.focused ? 'focused' : '',
        win.type !== 'normal' ? win.type : '',
      ].filter(Boolean)
      const tabs = win.tabs ?? []
      lines.push(`Window ${win.id}${tags.length ? ` (${tags.join(', ')})` : ''}:`, `Tabs (${tabs.length}):`)
      for (const tab of tabs) lines.push(`  ${tab.active ? '*' : ' '} [${tab.id ?? 'unknown'}] ${tab.url ?? '(no URL)'}`)
    }
    const text = lines.filter(Boolean).join('\n')
    return {
      content: [{ type: 'text', text }],
    }
  }

  const activeTabId = await getActiveTabIdForWindow(anchorTab.windowId)
  const groupId = anchorTab.groupId // -1 means no group

  let groupName: string | undefined
  let groupTabs: chrome.tabs.Tab[]

  if (groupId !== undefined && groupId !== -1) {
    // Tab is in a group — get group info and all tabs in this group
    try {
      const group = await chrome.tabGroups.get(groupId)
      groupName = group.title ?? `Group ${groupId}`
    } catch {
      groupName = `Group ${groupId}`
    }
    groupTabs = await chrome.tabs.query({ groupId })
  } else {
    // No group — just show the anchor tab
    groupTabs = [anchorTab]
  }

  const text = [browserIdLine, buildTabListText(groupTabs, activeTabId, groupName)].filter(Boolean).join('\n')

  return {
    content: [{ type: 'text', text }],
  }
}

/**
 * tabs_create: Creates a new tab.
 */
async function executeTabsCreate(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsCreateArgs(rawArgs)
  const createProperties: chrome.tabs.CreateProperties = {
    url: args.url ?? 'about:blank',
    active: args.active ?? false,
  }
  if (args.windowId !== undefined) {
    createProperties.windowId = args.windowId
  }
  const { tab: newTab, notReady } = await createReadyTab(
    createProperties,
    args.sessionId,
    args.sessionName,
    args.deferReadiness ? 'defer' : args.allowNotReady ? 'allowNotReady' : 'wait',
  )
  const created = `Created tab: ${newTab.id ?? 'unknown'}${newTab.windowId !== undefined ? ` (window ${newTab.windowId})` : ''}`
  return {
    content: [{ type: 'text', text: notReady ? `${created}\nNot ready: ${notReady}` : created }],
  }
}

/**
 * tabs_context_mcp: Like tabs_context but scoped to a session's tab group.
 */
async function executeTabsContextMcp(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsMcpArgs(rawArgs)

  const instanceId = await getInstanceId()
  const browserIdLine = instanceId ? `browserId: ${instanceId}` : ''

  // Without a session there is no group to scope to; the anchor tab's context
  // is still what the caller needs to choose a tab.
  if (!args.sessionId)
    return executeTabsContext(_tabId, args.tabId === undefined ? {} : { tabId: args.tabId })

  const groupId = await getSessionGroupId(args.sessionId)

  if (groupId === undefined) {
    return {
      content: [{ type: 'text', text: `No tab group associated with session "${args.sessionId}".` }],
    }
  }

  // Get group info
  let groupName: string | undefined
  try {
    const group = await chrome.tabGroups.get(groupId)
    groupName = group.title ?? `Group ${groupId}`
  } catch {
    groupName = `Group ${groupId}`
  }

  // Get all tabs in this group
  const groupTabs = await chrome.tabs.query({ groupId })

  const activeTabId = await getActiveTabIdForWindow(groupTabs[0]?.windowId)

  const text = [browserIdLine, buildTabListText(groupTabs, activeTabId, groupName)].filter(Boolean).join('\n')

  return {
    content: [{ type: 'text', text }],
  }
}

/**
 * tabs_create_mcp: Creates a tab in the session's tab group.
 * Creates group if it doesn't exist yet.
 */
async function executeTabsCreateMcp(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsCreateMcpArgs(rawArgs)
  const { tab } = await createReadyTab({
    url: args.url ?? 'about:blank',
    active: args.active ?? false,
    ...(args.tabId !== undefined ? { openerTabId: args.tabId } : {}),
  }, args.sessionId)
  return { content: [{ type: 'text', text: `Created tab: ${tab.id}` }] }
}

// Closing the last tab closes the last window, and Chrome then unloads the
// profile (DestroyProfileOnBrowserClose): this worker and its alarms stop, and
// nothing restarts them until a window opens, so bro stays disconnected. Every
// bro tab removal therefore leaves a New Tab page behind in that case.
async function removeTab(tabId: number): Promise<void> {
  // An agent that finishes or gives up leaves the user's tab open.
  assertAgentControls(tabId)
  const tabs = await chrome.tabs.query({})
  if (tabs.length === 1 && tabs[0]!.id === tabId)
    await chrome.tabs.create({ windowId: tabs[0]!.windowId, active: false })
  await chrome.tabs.remove(tabId)
}

// `allowNotReady` keeps a tab whose dispatched navigation only timed out, so an
// owner can still observe or close it; every other failure removes the tab.
// `defer` returns once navigation is dispatched: the caller owns readiness.
async function createReadyTab(
  properties: chrome.tabs.CreateProperties,
  sessionId?: string,
  sessionName?: string,
  readiness: 'wait' | 'allowNotReady' | 'defer' = 'wait',
): Promise<{ tab: chrome.tabs.Tab; notReady?: string }> {
  // Acquire a known tab first, then install document listeners before navigation.
  const tab = await chrome.tabs.create({ ...properties, url: 'about:blank' })
  if (tab.id === undefined) throw new Error('Created tab has no ID')
  // Before navigation, so lazy content renders while the page loads. An active
  // tab is included: it is hidden whenever its window is occluded, and the
  // pump asks the render state on every tick.
  keepRendering(tab.id)
  try {
    if (sessionId !== undefined) {
      if (sessionName !== undefined) await setSessionName(sessionId, sessionName)
      await ensureSessionGroup(sessionId, tab.id, tab.windowId)
      await addSessionTabId(sessionId, 'owned', tab.id)
    }
    if (properties.url && properties.url !== 'about:blank') {
      if (readiness === 'defer') await chrome.tabs.update(tab.id, { url: properties.url })
      else await navigateDocument(tab.id, properties.url)
    }
    return { tab }
  } catch (error) {
    if (readiness === 'allowNotReady' && error instanceof ReadinessTimeout)
      return { tab, notReady: error.message }
    try {
      await removeTab(tab.id)
    } catch (cleanupError) {
      throw new Error(`Tab ${tab.id} failed to initialize and cleanup failed: ${String(cleanupError)}`, { cause: error })
    }
    throw error
  }
}

async function executeSessionName(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateSessionNameArgs(rawArgs)
  await setSessionName(args.sessionId, args.name)

  const groupId = await getSessionGroupId(args.sessionId)
  if (groupId !== undefined) {
    try {
      await chrome.tabGroups.update(groupId, { title: args.name })
    } catch {
      // The stored group may have been closed; the next session tab will recreate it.
    }
  }

  return {
    content: [{ type: 'text', text: `Named session "${args.sessionId}" as "${args.name}".` }],
  }
}

async function executeTabsClaim(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsClaimArgs(rawArgs)
  const tab = await chrome.tabs.get(args.tabId)

  if (args.active === true) {
    await chrome.tabs.update(args.tabId, { active: true })
    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true })
    }
  }

  if (args.sessionId !== undefined) {
    await ensureSessionGroup(args.sessionId, args.tabId, tab.windowId)
    await addSessionTabId(args.sessionId, 'claimed', args.tabId)
  }

  return {
    content: [{
      type: 'text',
      text: `Claimed tab ${args.tabId}: ${tab.title ?? tab.url ?? '(no title)'}`,
    }],
  }
}

async function executeTabsFinalize(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = validateTabsFinalizeArgs(rawArgs)
  const keepIds = new Set((args.keep ?? []).map((item) => item.tabId))
  const closeIds = new Set(args.closeTabIds ?? [])
  const closed: number[] = []
  const kept: number[] = [...keepIds]
  const errors: string[] = []
  const failed: number[] = []

  if (args.sessionId !== undefined) {
    for (const tabId of await getSessionTabIds(args.sessionId, 'owned')) {
      if (!keepIds.has(tabId)) closeIds.add(tabId)
    }
  }

  for (const tabId of closeIds) {
    if (keepIds.has(tabId)) continue
    try {
      await removeTab(tabId)
      closed.push(tabId)
    } catch (err) {
      // Removal of an already-closed tab is complete, not a cleanup failure.
      // Query errors propagate and leave ownership intact rather than assuming
      // that an unreadable tab disappeared.
      const tabs = await chrome.tabs.query({})
      if (!tabs.some((tab) => tab.id === tabId)) {
        closed.push(tabId)
        continue
      }
      failed.push(tabId)
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`tab ${tabId}: ${message}`)
    }
  }

  if (args.sessionId !== undefined) {
    if (failed.length > 0) {
      await chrome.storage.session.set({ [sessionOwnedTabsKey(args.sessionId)]: failed })
    } else {
      await clearSessionState(args.sessionId)
    }
  }

  const lines = [
    errors.length > 0 ? 'Browser session cleanup incomplete.' : 'Finalized browser session.',
    `Closed tabs: ${closed.length > 0 ? closed.join(', ') : '(none)'}`,
    `Kept tabs: ${kept.length > 0 ? kept.join(', ') : '(none)'}`,
  ]
  if (errors.length > 0) {
    lines.push(`Errors: ${errors.join('; ')}`)
  }

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    ...(errors.length > 0 ? { isError: true } : {}),
  }
}

/**
 * tabs_activate: Activates (switches to) a specific tab by ID and focuses its window.
 */
async function executeTabsActivate(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = typeof rawArgs === 'object' && rawArgs !== null
    ? (rawArgs as Record<string, unknown>)
    : {}

  const targetTabId = args['tabId']
  if (typeof targetTabId !== 'number') {
    throw new Error('tabs_activate: "tabId" must be a number')
  }

  const tab = await chrome.tabs.update(targetTabId, { active: true })
  if (!tab) {
    throw new Error(`tabs_activate: tab ${targetTabId} not found`)
  }
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true })
  }

  return {
    content: [{ type: 'text', text: `Activated tab ${targetTabId}: ${tab.url ?? '(no URL)'}` }],
  }
}

/**
 * tabs_close: Closes a specific tab by ID.
 */
async function executeTabsClose(_tabId: number, rawArgs: unknown): Promise<ToolResult> {
  const args = typeof rawArgs === 'object' && rawArgs !== null
    ? (rawArgs as Record<string, unknown>)
    : {}

  const targetTabId = args['tabId']
  if (typeof targetTabId !== 'number') {
    throw new Error('tabs_close: "tabId" must be a number')
  }

  const tab = await chrome.tabs.get(targetTabId)
  await removeTab(targetTabId)

  return {
    content: [{ type: 'text', text: `Closed tab ${targetTabId}: ${tab.url ?? '(no URL)'}` }],
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

registerTool('tabs_context', executeTabsContext)
registerTool('tabs_create', executeTabsCreate)
registerTool('tabs_context_mcp', executeTabsContextMcp)
registerTool('tabs_create_mcp', executeTabsCreateMcp)
registerTool('session_name', executeSessionName)
registerTool('tabs_claim', executeTabsClaim)
registerTool('tabs_finalize', executeTabsFinalize)
registerTool('tabs_activate', executeTabsActivate)
registerTool('tabs_close', executeTabsClose)
