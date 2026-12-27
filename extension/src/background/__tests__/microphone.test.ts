import { beforeEach, describe, expect, it, vi } from 'vitest'
import { allowMicrophone, endMicrophone, MICROPHONE_ALARM, MICROPHONE_KEY, recoverMicrophone } from '../microphone.js'

const site = 'https://voice.test'
let stored: Record<string, unknown>
let users: string // the user's own setting, which bro's rule covers but never changes
let rule: string | undefined
let set: ReturnType<typeof vi.fn>
let clear: ReturnType<typeof vi.fn>
let alarms: Map<string, number>

beforeEach(() => {
  stored = {}
  users = 'ask'
  rule = undefined
  alarms = new Map()
  set = vi.fn(async ({ setting }: { setting: string }) => { rule = setting })
  clear = vi.fn(async () => { rule = undefined })
  vi.stubGlobal('chrome', {
    contentSettings: { microphone: { get: vi.fn(async () => ({ setting: rule ?? users })), set, clear } },
    storage: { local: {
      get: vi.fn(async () => ({ ...stored })),
      set: vi.fn(async (value) => { Object.assign(stored, value) }),
      remove: vi.fn(async (key: string) => { delete stored[key] }),
    } },
    alarms: {
      create: vi.fn(async (name: string, { when }: { when: number }) => { alarms.set(name, when) }),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
    },
  })
})

const nothingLeft = () => {
  expect(rule).toBeUndefined()
  expect(stored[MICROPHONE_KEY]).toBeUndefined()
  expect(alarms.size).toBe(0)
}

describe('microphone grant', () => {
  it('records the grant and its alarm before the rule, and ends all three', async () => {
    set.mockImplementation(async ({ primaryPattern, setting }) => {
      expect(stored[MICROPHONE_KEY]).toMatchObject({ origin: site })
      expect(alarms.has(MICROPHONE_ALARM)).toBe(true)
      expect(primaryPattern).toBe(`${site}/*`)
      rule = setting
    })
    expect(await allowMicrophone(site, 60)).toMatchObject({ origin: site })
    expect(rule).toBe('allow')
    expect(await endMicrophone()).toBe(site)
    nothingLeft()
  })

  it('does not override a block', async () => {
    users = 'block'
    await expect(allowMicrophone(site, 60)).rejects.toThrow('does not override a block')
    expect(set).not.toHaveBeenCalled()
    nothingLeft()
  })

  it('leaves a site the user already allows to the user', async () => {
    users = 'allow'
    expect(await allowMicrophone(site, 60)).toBeUndefined()
    expect(await endMicrophone()).toBeUndefined()
    expect(set).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })

  it('refuses a second site and extends the same one', async () => {
    const first = await allowMicrophone(site, 60)
    await expect(allowMicrophone('https://other.test', 60)).rejects.toThrow(`already allows ${site}`)
    const second = await allowMicrophone(site, 600)
    expect(second!.expiresAt).toBeGreaterThan(first!.expiresAt)
    expect(alarms.get(MICROPHONE_ALARM)).toBe(second!.expiresAt)
  })

  it('leaves nothing behind when the browser does not take the rule', async () => {
    set.mockImplementation(async () => undefined)
    await expect(allowMicrophone(site, 60)).rejects.toThrow('kept the microphone setting')
    nothingLeft()
  })

  it('ends an expired grant on wake, and re-arms one still running', async () => {
    const grant = await allowMicrophone(site, 60)
    alarms.clear()
    await recoverMicrophone()
    expect(rule).toBe('allow')
    expect(alarms.get(MICROPHONE_ALARM)).toBe(grant!.expiresAt)
    stored[MICROPHONE_KEY] = { ...grant, expiresAt: Date.now() - 1 }
    await recoverMicrophone()
    nothingLeft()
  })

  it('retries by alarm when an expired rule could not be cleared', async () => {
    const grant = await allowMicrophone(site, 60)
    stored[MICROPHONE_KEY] = { ...grant, expiresAt: Date.now() - 1 }
    alarms.clear() // the alarm that woke the worker is spent
    clear.mockRejectedValueOnce(new Error('busy'))
    await expect(recoverMicrophone()).rejects.toThrow('busy')
    expect(stored[MICROPHONE_KEY]).toBeDefined()
    expect(alarms.get(MICROPHONE_ALARM)).toBeGreaterThan(Date.now())
    await recoverMicrophone()
    nothingLeft()
  })
})
