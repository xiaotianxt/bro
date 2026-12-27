// Lets one site use the microphone without Chrome's prompt, for a bounded
// time. A tab in the background shows no prompt a person could answer.
//
// Chrome keeps an extension's rules apart from the user's own and offers only
// "clear them all", so bro holds one grant at a time, and clearing it leaves
// the user's setting exactly as it was.
export const MICROPHONE_ALARM = 'bro-microphone'
export const MICROPHONE_KEY = 'microphoneGrant'
const RETRY_MS = 60_000

export interface MicrophoneGrant {
  origin: string
  expiresAt: number
}

let queue: Promise<unknown> = Promise.resolve()
function serialized<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run)
  queue = result.catch(() => undefined)
  return result
}

async function outstanding(): Promise<MicrophoneGrant | undefined> {
  return (await chrome.storage.local.get(MICROPHONE_KEY))[MICROPHONE_KEY] as MicrophoneGrant | undefined
}

async function setting(origin: string): Promise<string> {
  return (await chrome.contentSettings.microphone.get({ primaryUrl: `${origin}/` })).setting
}

// The record goes last: a failed clear keeps it, so the alarm tries again.
async function clear(): Promise<void> {
  await chrome.contentSettings.microphone.clear({})
  await chrome.storage.local.remove(MICROPHONE_KEY)
  await chrome.alarms.clear(MICROPHONE_ALARM)
}

/** Allows the origin; undefined when the user's own setting already does. */
export function allowMicrophone(origin: string, durationSeconds: number): Promise<MicrophoneGrant | undefined> {
  return serialized(async () => {
    const current = await outstanding()
    if (current && current.origin !== origin) {
      throw new Error(`bro already allows ${current.origin} to use the microphone, and allows one site at a time. End that first with allow: false, if its task is done.`)
    }
    if (!current) {
      const before = await setting(origin)
      if (before === 'allow') return undefined
      if (before === 'block') {
        throw new Error(`The microphone is blocked for ${origin} in the browser's settings. bro does not override a block; ask the user to change it in the site's settings.`)
      }
    }
    const grant = { origin, expiresAt: Date.now() + durationSeconds * 1000 }
    // Record and alarm exist before the rule, so no rule can outlive them.
    await chrome.storage.local.set({ [MICROPHONE_KEY]: grant })
    try {
      await chrome.alarms.create(MICROPHONE_ALARM, { when: grant.expiresAt })
      await chrome.contentSettings.microphone.set({ primaryPattern: `${origin}/*`, setting: 'allow' })
      const after = await setting(origin)
      if (after !== 'allow') throw new Error(`The browser kept the microphone setting for ${origin} at "${after}"; a policy or another extension may control it.`)
    } catch (error) {
      await clear()
      throw error
    }
    return grant
  })
}

/** Ends the grant; returns the origin it was for, if there was one. */
export function endMicrophone(): Promise<string | undefined> {
  return serialized(async () => {
    const current = await outstanding()
    if (current) await clear()
    return current?.origin
  })
}

/** On every worker wake and alarm: ends an expired grant, else re-arms its alarm. */
export function recoverMicrophone(): Promise<void> {
  return serialized(async () => {
    const current = await outstanding()
    if (!current) return
    const now = Date.now()
    const expired = now >= current.expiresAt
    // Armed before clearing too: a worker can live for hours, so a clear that
    // fails must not wait for the next worker start.
    await chrome.alarms.create(MICROPHONE_ALARM, { when: expired ? now + RETRY_MS : current.expiresAt })
    if (expired) await clear()
  })
}
