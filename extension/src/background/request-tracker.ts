// Tool calls in flight, so a tab's debugger session is detached only once the
// last call on that tab has finished.
export class ActiveRequestTracker {
  private readonly tabs = new Map<string, number | undefined>()

  start(requestId: string): void {
    this.tabs.set(requestId, undefined)
  }

  setResolvedTabId(requestId: string, tabId: number): void {
    this.tabs.set(requestId, tabId)
  }

  finish(requestId: string): void {
    this.tabs.delete(requestId)
  }

  hasActiveRequestForTab(tabId: number): boolean {
    for (const id of this.tabs.values()) if (id === tabId) return true
    return false
  }
}
