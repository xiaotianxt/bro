import { describe, expect, it } from 'vitest'
import { ActiveRequestTracker } from '../request-tracker.js'

describe('ActiveRequestTracker', () => {
  it('keeps a tab busy until its last concurrent request finishes', () => {
    const tracker = new ActiveRequestTracker()

    tracker.start('slow')
    tracker.start('fast')
    tracker.setResolvedTabId('slow', 7)
    tracker.setResolvedTabId('fast', 7)

    tracker.finish('fast')
    expect(tracker.hasActiveRequestForTab(7)).toBe(true)

    tracker.finish('slow')
    expect(tracker.hasActiveRequestForTab(7)).toBe(false)
  })
})
