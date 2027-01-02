import { beforeEach, describe, expect, it, vi } from 'vitest'

type Fn = (...args: never[]) => unknown
const listeners: Record<string, Fn> = {}
const on = (name: string) => ({ addListener: (fn: Fn) => { listeners[name] = fn } })
let session: Record<string, unknown>
let tabs: { id: number; windowId: number }[]
const openOptionsPage = vi.fn(async () => {})
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  session = {}
  tabs = [{ id: 7, windowId: 1 }]
  boot()
})

// A new worker: fresh modules, the same session storage.
function boot() {
  vi.resetModules()
  openOptionsPage.mockClear()
  vi.stubGlobal('chrome', {
    runtime: { id: 'bro', lastError: undefined, openOptionsPage, onMessage: on('message') },
    storage: { session: {
      get: async (key: string) => ({ [key]: session[key] }),
      set: async (value: object) => { Object.assign(session, structuredClone(value)) },
    } },
    action: { onClicked: on('click'), setBadgeText: vi.fn(async () => {}), setTitle: vi.fn(async () => {}) },
    commands: { onCommand: on('command') },
    webNavigation: { onDOMContentLoaded: on('dom'), onCommitted: on('committed'), onHistoryStateUpdated: on('history') },
    tabs: {
      get: vi.fn(async () => ({ url: 'https://example.test' })), query: async () => tabs, update: vi.fn(async () => {}),
      onUpdated: on('updated'), onRemoved: on('removed'),
    },
    windows: { update: vi.fn(async () => {}) },
    scripting: { executeScript: vi.fn(async () => []) },
    debugger: {
      attach: vi.fn((_target, _version, done) => done()), detach: vi.fn((_target, done) => done()),
      sendCommand: vi.fn(async () => ({})), onEvent: on('event'), onDetach: on('detach'),
    },
  })
}

const load = async () => {
  await import('../tools/handoff.js')
  const takeover = await import('../takeover.js')
  const { cdpSession } = await import('../cdp.js')
  const { dispatchTool } = await import('../tool-registry.js')
  const call = async (args: object) => {
    const item = (await dispatchTool('handoff', 7, args)).content[0]
    return JSON.parse(item?.type === 'text' ? item.text : '')
  }
  return { ...takeover, cdpSession, call }
}
const click = async () => { listeners['click']!({ id: 7 } as never); await settle() }

describe('user takeover', () => {
  it('the button opens Settings until an agent has used the tab, then toggles', async () => {
    const { markUsed, userControls } = await load()
    await click()
    expect(openOptionsPage).toHaveBeenCalledTimes(1)
    await markUsed(7)
    await click()
    expect(userControls(7)).toBe(true)
    await click()
    expect(userControls(7)).toBe(false)
    expect(openOptionsPage).toHaveBeenCalledTimes(1)
  })

  it('ends the debugger session and keeps every later attach out', async () => {
    const { cdpSession, call } = await load()
    await cdpSession.send(7, 'Runtime.evaluate')
    expect(await call({ op: 'start', reason: 'Approve' })).toEqual({ control: 'user' })
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    for (const attempt of [
      () => cdpSession.send(7, 'Runtime.evaluate'),
      () => cdpSession.captureInBackground(7, {}),
      () => cdpSession.removeForeignFramesBeforeInput(7),
    ]) await expect(attempt()).rejects.toThrow('The user is operating this tab')
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
    await call({ op: 'end' })
    await cdpSession.send(7, 'Runtime.evaluate')
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2)
  })

  it('fails the call in flight at once and drops its late result', async () => {
    const { whileAgentControls } = await load()
    const inFlight = whileAgentControls(7, () => new Promise(() => {}))
    const failed = expect(inFlight).rejects.toThrow('during this call, which may have been partly applied')
    listeners['command']!('take-over' as never, { id: 7 } as never)
    await failed
    await expect(whileAgentControls(7, async () => 'page text')).rejects.toThrow('bro did nothing')
  })

  it('survives a worker restart and ends when the tab closes', async () => {
    await (await load()).call({ op: 'start', reason: 'Approve' })
    boot()
    const { restoreTakeovers, userControls, call } = await load()
    expect(userControls(7)).toBe(false)
    await restoreTakeovers()
    expect(userControls(7)).toBe(true)
    tabs = []
    listeners['removed']!(7 as never)
    await settle()
    expect(userControls(7)).toBe(false)
    expect(await call({ op: 'status' })).toEqual({ control: 'closed' })
    expect(session['takeovers']).toEqual({ held: [], used: [] })
  })

  it('stands even when the page cannot be restored, and says so', async () => {
    const { call, userControls } = await load()
    vi.mocked(chrome.scripting.executeScript).mockRejectedValue(new Error('Cannot access contents of the page'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await call({ op: 'start', reason: 'Approve' })).toEqual({ control: 'user', reloadForPrompts: true })
    expect(userControls(7)).toBe(true)
  })

  it('only a passkey approval ends when the page navigates', async () => {
    const { call, userControls } = await load()
    const { registerTool } = await import('../tool-registry.js')
    const clicked = vi.fn(async () => ({ content: [] }))
    registerTool('click_element', clicked)
    const navigate = async (frameId: number) => { listeners['committed']!({ tabId: 7, frameId } as never); await settle() }
    await call({ op: 'start', reason: 'Enter the code' })
    await navigate(0)
    expect(userControls(7)).toBe(true)
    await call({ op: 'end' })
    await call({ op: 'start', reason: 'Approve', passkeyRefId: 'abc1' })
    expect(clicked).toHaveBeenCalledWith(7, { refId: 'abc1' })
    await navigate(3)
    expect(userControls(7)).toBe(true)
    await navigate(0)
    expect(userControls(7)).toBe(false)
  })

  it('marks the tab again after a navigation cleared the button', async () => {
    const { call } = await load()
    await call({ op: 'start', reason: 'Approve the passkey' })
    vi.mocked(chrome.action.setBadgeText).mockClear()
    listeners['updated']!(7 as never, { status: 'complete' } as never)
    await settle()
    expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: 'YOU' })
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('Approve the passkey') }))
  })
})
