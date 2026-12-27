import { allowMicrophone, endMicrophone } from '../microphone.js'
import { registerTool } from '../tool-registry.js'

// Private to the server's browser_microphone, which validates the arguments.
registerTool('microphone_access', async (tabId, input) => {
  const { allow, durationSeconds } = input as { allow: boolean; durationSeconds: number }
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })
  if (!allow) {
    const ended = await endMicrophone()
    return result(ended ? { origin: ended, microphone: 'ended' } : { microphone: 'bro had no grant to end' })
  }
  const { protocol, origin } = new URL((await chrome.tabs.get(tabId)).url ?? '')
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`Only a website can be allowed to use the microphone, not a ${protocol} page`)
  const grant = await allowMicrophone(origin, durationSeconds)
  return result(grant
    ? { origin, microphone: 'allowed', expiresAt: new Date(grant.expiresAt).toISOString() }
    : { origin, microphone: 'already allowed by the user' })
})
