// CDP (Chrome DevTools Protocol) abstraction layer for the extension service worker.
// Manages debugger attachment state and event subscriptions per tab.

import { formatDebuggerAttachError, getDebuggerTargetBlockReason } from './debug-target.js'
import { isForeignExtensionRejection, removeForeignExtensionFrames } from './foreign-frames.js'
import { assertAgentControls } from './takeover.js'

type EventCallback = (params: unknown) => void
/** reason says who ended the session: Chrome's detach reason or bro's own cause. */
type DetachCallback = (tabId: number, reason: string) => void
/** sessionId names the child (cross-site frame) session that sent the event; undefined for the tab itself. */
type EveryTabCallback = (tabId: number, params: unknown, sessionId: string | undefined) => void

// Default caller timeout for bounded page evaluations (dom.ts, input.ts).
// CDP commands themselves have no session-killing timeout: a slow reply (a
// large AX tree, a slow navigation commit, a busy renderer) does not mean the
// debugger session is dead. Chrome reports real session closures via onDetach.
export const CDP_COMMAND_TIMEOUT_MS = 5_000

// A removed frame whose page handles pagehide or unload stays alive while the
// handler runs, and Chrome gives it up to 500 ms (1000 leaves slack). It is no
// longer in the page's DOM, but still rejects debugger calls.
const FRAME_CLOSE_TIMEOUT_MS = 1_000
const FRAME_CLOSE_POLL_MS = 25

/** A caller-bounded CDP command got no reply within its timeoutMs. */
export class CdpCommandTimeout extends Error {}

/** Chrome closed the debugger session while a command was in flight. */
export class CdpSessionClosed extends Error {}

/**
 * CDPSession manages chrome.debugger attachments and routes CDP events
 * to registered callbacks. One instance is shared across the service worker.
 */
export class CDPSession {
  // Tracks which tabIds currently have an active debugger attachment.
  private readonly attached = new Map<number, boolean>()
  // An attach in flight, and whether it may remove other extensions' frames
  // (an action's may; the render pump's, background work, may not).
  private readonly attaching = new Map<number, { operation: Promise<void>; removesForeignFrames: boolean }>()
  private readonly detaching = new Map<number, Promise<void>>()

  // Event subscribers: tabId → eventName → Set of callbacks
  private readonly eventListeners = new Map<
    number,
    Map<string, Set<EventCallback>>
  >()

  private readonly detachCallbacks = new Set<DetachCallback>()

  // The capture in flight for each tab, and those queued behind it.
  private readonly captures = new Map<number, Promise<void>>()

  // Tabs where another extension's frame rejected or closed a session. Tab IDs
  // are not reused within a browser session; the set lives with the worker.
  private readonly foreignFrameTabs = new Set<number>()

  // Events handled for every attached tab. Unlike eventListeners they do not
  // keep a tab attached, and attachment clears none of them.
  private readonly everyTabListeners = new Map<string, Set<EveryTabCallback>>()

  constructor() {
    // Route raw debugger events to registered callbacks.
    chrome.debugger.onEvent.addListener(
      (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
        const tabId = source.tabId
        if (tabId === undefined) return
        for (const cb of this.everyTabListeners.get(method) ?? []) cb(tabId, params ?? null, source.sessionId)
        // Other child-target events belong to the frame transport, not root monitors.
        if (source.sessionId) return
        const tabListeners = this.eventListeners.get(tabId)
        if (!tabListeners) return
        const callbacks = tabListeners.get(method)
        if (!callbacks) return
        for (const cb of callbacks) {
          cb(params ?? null)
        }
      },
    )

    // Clean up state when the debugger is detached externally (e.g., DevTools opened).
    chrome.debugger.onDetach.addListener(
      (source: chrome.debugger.DebuggerSession, reason: string) => {
        const tabId = source.tabId
        if (tabId === undefined || source.sessionId) return
        // Chrome reports a newly created foreign extension frame this way
        // (also a closing tab, for which the removal attempt is harmless).
        if (reason === 'target_closed') this.foreignFrameTabs.add(tabId)
        this.markDetached(tabId, `Chrome detached the debugger: ${reason}`)
      },
    )
  }

  /**
   * Attaches the debugger after any previous attachment has finished detaching.
   */
  async ensure(tabId: number, removeForeignFrames = true): Promise<void> {
    for (;;) {
      await this.detaching.get(tabId)
      // Every command attaches through here, the render pump's included.
      assertAgentControls(tabId)
      if (this.attached.get(tabId)) return
      const pending = this.attaching.get(tabId)
      if (!pending) break
      if (pending.removesForeignFrames || !removeForeignFrames) return pending.operation
      // A background attach gives up on a foreign frame; an action attaches
      // after it, removing the frame.
      await pending.operation.catch(() => {})
    }
    const operation = this.attach(tabId, removeForeignFrames)
    this.attaching.set(tabId, { operation, removesForeignFrames: removeForeignFrames })
    try {
      await operation
    } finally {
      this.attaching.delete(tabId)
    }
  }

  private async attach(tabId: number, removeForeignFrames: boolean): Promise<void> {
    const blockReason = await getDebuggerTargetBlockReason(tabId)
    if (blockReason) {
      throw new Error(
        `CDP attach blocked for tab ${tabId}: ${blockReason}. Target a normal web page tab explicitly; Chrome does not allow debugger access to this URL type.`,
      )
    }

    // Attach checks committed frame URLs only: an extension frame still
    // loading passes, then closes the session when it commits. Once a tab has
    // shown such frames, remove them before attaching too. A failure here (a
    // frozen tab, say) is not final: the rejection path below removes again
    // and reports.
    let failure: string | undefined
    if (removeForeignFrames && this.foreignFrameTabs.has(tabId)) {
      await removeForeignExtensionFrames(tabId).catch(() => 0)
      failure = await this.attachAnew(tabId)
    } else {
      failure = await this.attachDebugger(tabId)
    }
    if (failure !== undefined && isForeignExtensionRejection(failure)) {
      this.foreignFrameTabs.add(tabId)
      const rejection = formatDebuggerAttachError(tabId, failure)
      // Background work leaves the page as the user sees it.
      if (!removeForeignFrames) throw new Error(rejection)
      // A password manager's in-page iframe; removing it is page-local and
      // needs no reload or extension pause. See foreign-frames.ts.
      try {
        failure = await this.retryWithoutForeignFrames(tabId, () => this.attachAnew(tabId))
      } catch (error) {
        throw new Error(`${rejection}\nRemoving foreign extension frames failed: ${String(error)}`)
      }
    }
    if (failure !== undefined) throw new Error(formatDebuggerAttachError(tabId, failure))
    // Native dialogs block the page, and file choosers open an OS window no
    // tool can reach; dialogs.ts answers both from these Page events.
    await this.sendAttached(tabId, 'Page.enable')
    await this.sendAttached(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true })
  }

  /**
   * Repeats a debugger call that another extension's frame rejected, removing
   * such frames, until the last one has closed. Chrome sends extensions no
   * event for that, so the call itself is the test. Returns its last rejection.
   */
  private async retryWithoutForeignFrames(tabId: number, call: () => Promise<string | undefined>): Promise<string | undefined> {
    const deadline = performance.now() + FRAME_CLOSE_TIMEOUT_MS
    for (;;) {
      await removeForeignExtensionFrames(tabId)
      const failure = await call()
      if (failure === undefined || !isForeignExtensionRejection(failure) || performance.now() >= deadline) return failure
      await new Promise((resolve) => setTimeout(resolve, FRAME_CLOSE_POLL_MS))
    }
  }

  /**
   * Attaches after ending a session a foreign frame made Chrome keep while
   * rejecting bro's commands (sendAttached), which would make the attach fail
   * as taken. The frame can reject that detach too; then nothing is attached.
   */
  private async attachAnew(tabId: number): Promise<string | undefined> {
    const failure = await this.detachDebugger(tabId)
    return failure !== undefined && isForeignExtensionRejection(failure) ? failure : this.attachDebugger(tabId)
  }

  /** Attaches once; returns the browser's rejection message, if any. */
  private attachDebugger(tabId: number): Promise<string | undefined> {
    return new Promise((resolve) => {
      chrome.debugger.attach({ tabId }, '1.3', () => {
        const err = chrome.runtime.lastError
        if (err) {
          resolve(err.message ?? '')
        } else {
          this.attached.set(tabId, true)
          resolve(undefined)
        }
      })
    })
  }

  /**
   * Detaches the debugger from the given tab.
   * Gracefully ignores "Not attached" errors.
   */
  async detach(tabId: number, reason = 'bro detached the debugger'): Promise<void> {
    const pending = this.detaching.get(tabId)
    if (pending) return pending
    const operation = this.detachAttachment(tabId, reason)
    this.detaching.set(tabId, operation)
    try {
      await operation
    } finally {
      this.detaching.delete(tabId)
    }
  }

  /** Ends bro's session, if any, and the commands in flight on it: the user took the tab over. */
  async release(tabId: number): Promise<void> {
    await this.attaching.get(tabId)?.operation.catch(() => {})
    if (this.attached.get(tabId) || this.detaching.has(tabId)) await this.detach(tabId, 'the user took over the tab')
  }

  private async detachAttachment(tabId: number, reason: string): Promise<void> {
    await this.attaching.get(tabId)?.operation
    // Child-session IDs become unusable as soon as detachment starts, not when
    // its callback happens to arrive. The next ensure waits for this operation.
    this.markDetached(tabId, reason)
    let failure = await this.detachDebugger(tabId)
    // While another extension's frame is in the page, Chrome rejects every
    // debugger call from bro, detach included, yet keeps the session. Left
    // so, the next attach finds it taken; remove the frames and detach again.
    if (failure !== undefined && isForeignExtensionRejection(failure)) {
      this.foreignFrameTabs.add(tabId)
      failure = await this.retryWithoutForeignFrames(tabId, () => this.detachDebugger(tabId))
    }
    if (failure !== undefined && !/not attached/i.test(failure))
      throw new Error(`CDP detach failed for tab ${tabId}: ${failure}`)
  }

  /** Detaches once; returns the browser's rejection message, if any. */
  private detachDebugger(tabId: number): Promise<string | undefined> {
    return new Promise((resolve) => {
      chrome.debugger.detach({ tabId }, () => resolve(chrome.runtime.lastError?.message))
    })
  }

  /**
   * Detaches from tabs that only needed CDP for a short-lived command.
   * Long-lived monitors keep event listeners registered and stay attached.
   */
  async detachIfIdle(tabId: number): Promise<boolean> {
    if (!this.attached.get(tabId)) return false
    if (this.hasEventListeners(tabId)) return false

    await this.detach(tabId, 'bro detached the idle debugger')
    return true
  }

  /**
   * Sends a CDP command to the given tab. Automatically attaches if needed.
   * When timeoutMs is given, rejects with CdpCommandTimeout after that many ms
   * without detaching the debugger session.
   */
  async send<T>(tabId: number, method: string, params?: object, timeoutMs?: number): Promise<T> {
    await this.ensure(tabId)
    if (method === 'Page.captureScreenshot') return this.captureInTurn<T>(tabId, params, timeoutMs)
    return this.sendAttached<T>(tabId, method, params, undefined, timeoutMs)
  }

  /**
   * A capture for background work (the render pump). It never removes another
   * extension's frame: where one is in the page it fails instead, and the
   * frame stays for the user until an action needs the tab.
   */
  async captureInBackground(tabId: number, params: object): Promise<void> {
    await this.ensure(tabId, false)
    await this.captureInTurn(tabId, params, undefined, true)
  }

  /**
   * One Page.captureScreenshot per tab at a time. Chrome takes a clipped
   * capture by emulating a smaller viewport while it runs; a capture that
   * starts meanwhile saves that emulated viewport as the one to restore, and
   * when it ends last the page stays shrunk (half its size at scale 0.5, and
   * half again the next time). The render pump, an input's composited frame
   * and the screenshot tools all capture, so the turn is taken here.
   */
  private captureInTurn<T>(tabId: number, params?: object, timeoutMs?: number, background = false): Promise<T> {
    const previous = this.captures.get(tabId) ?? Promise.resolve()
    const capture = previous.then(() => this.sendAttached<T>(tabId, 'Page.captureScreenshot', params, undefined, timeoutMs, background))
    const done = capture.then(() => {}, () => {})
    this.captures.set(tabId, done)
    void done.then(() => {
      if (this.captures.get(tabId) === done) this.captures.delete(tabId)
    })
    return capture
  }

  async sendToSession<T>(tabId: number, sessionId: string | undefined, method: string, params?: object, timeoutMs?: number): Promise<T> {
    if (sessionId === undefined) return this.send<T>(tabId, method, params, timeoutMs)
    await this.ensure(tabId)
    return this.sendAttached<T>(tabId, method, params, sessionId, timeoutMs)
  }

  /**
   * Removes other extensions' frames before input. Such a frame closes the
   * session when it commits, at whatever command runs then, and attach sees
   * only committed frames: a password manager's menu drawn at load or on the
   * last focus is often still loading when an input begins, and would end the
   * session mid-input. Its element is in the DOM already, so it goes here.
   */
  async removeForeignFramesBeforeInput(tabId: number): Promise<void> {
    assertAgentControls(tabId)
    if ((await removeForeignExtensionFrames(tabId)) > 0) this.foreignFrameTabs.add(tabId)
  }

  /** Clear temporary input emulation without reattaching a closed/detached tab. */
  async resetInputFocus(tabId: number): Promise<void> {
    if (!this.attached.get(tabId)) return // Detachment clears emulation itself.
    try {
      await this.sendAttached(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }, undefined, CDP_COMMAND_TIMEOUT_MS)
    } catch (error) {
      // A closed session took its emulation with it, as a detach would: the
      // input that preceded this cleanup stands. Typical when the click woke a
      // password manager, whose new frame made Chrome close the session.
      if (error instanceof CdpSessionClosed) return
      // Do not leave a live page permanently reporting simulated focus.
      try {
        await this.detach(tabId)
      } catch (detachError) {
        throw new Error(`Focus cleanup failed: ${String(error)}; detach failed: ${String(detachError)}`)
      }
      throw new Error(`Focus cleanup failed; debugger detached: ${String(error)}`)
    }
  }

  private async sendAttached<T>(
    tabId: number,
    method: string,
    params?: object,
    sessionId?: string,
    timeoutMs?: number,
    background = false,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
        if (settled) return
        settled = true
        reject(
          new CdpCommandTimeout(
            `CDP command "${method}" timed out for tab ${tabId} after ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)

      void chrome.debugger
        .sendCommand(
          { tabId, ...(sessionId === undefined ? {} : { sessionId }) },
          method,
          (params ?? {}) as Record<string, unknown>,
        )
        .then(
          (result) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            resolve(result as T)
          },
          (error: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            const message = error instanceof Error ? error.message : String(error)
            const foreign = isForeignExtensionRejection(message)
            if (foreign || /Debugger is not attached|Detached while handling command/.test(message)) {
              // Invalidate frame sessions and monitors together for root and
              // child commands. Never replay input across a new attachment.
              const reason = `CDP command "${method}" found the session closed: ${message}`
              if (foreign && background) {
                // Removing the frame is an action's to do: the next attach
                // removes it and clears a session Chrome may have kept.
                this.foreignFrameTabs.add(tabId)
                this.markDetached(tabId, reason)
              } else if (foreign) {
                // Chrome may reject the command yet keep the session; only a
                // real detach keeps the next attach from finding it taken.
                this.foreignFrameTabs.add(tabId)
                this.forceDetach(tabId, reason)
              } else {
                this.markDetached(tabId, reason)
              }
              reject(new CdpSessionClosed(`CDP command "${method}" failed for tab ${tabId}: ${message.replace(/\.$/, '')}. Chrome closed the debugger session during this command: DevTools opened, or another extension such as a password manager created its own frame in the page. The next call reattaches and removes such frames; input may have been partly applied, so observe the page before retrying.`))
              return
            }
            reject(new Error(`CDP command "${method}" failed for tab ${tabId}: ${message}`))
          },
        )
    })
  }

  private forceDetach(tabId: number, reason: string): void {
    // Use the same lifecycle barrier as normal idle cleanup.
    void this.detach(tabId, reason).catch(() => {
      // The original command timeout is reported to its caller.
    })
  }

  private markDetached(tabId: number, reason: string): void {
    const wasAttached = this.attached.delete(tabId)
    this.eventListeners.delete(tabId)
    if (!wasAttached) return
    for (const callback of this.detachCallbacks) {
      callback(tabId, reason)
    }
  }

  /**
   * Subscribes to a CDP event on the given tab.
   * Returns an unsubscribe function.
   */
  onEvent(
    tabId: number,
    eventName: string,
    callback: EventCallback,
  ): () => void {
    let tabListeners = this.eventListeners.get(tabId)
    if (!tabListeners) {
      tabListeners = new Map()
      this.eventListeners.set(tabId, tabListeners)
    }

    let callbacks = tabListeners.get(eventName)
    if (!callbacks) {
      callbacks = new Set()
      tabListeners.set(eventName, callbacks)
    }

    callbacks.add(callback)

    return () => {
      const listeners = this.eventListeners.get(tabId)
      if (!listeners) return
      const cbs = listeners.get(eventName)
      if (!cbs) return
      cbs.delete(callback)
      if (cbs.size === 0) {
        listeners.delete(eventName)
      }
    }
  }

  /** Subscribes to a CDP event on every tab the session attaches to. */
  onEveryTab(eventName: string, callback: EveryTabCallback): void {
    let callbacks = this.everyTabListeners.get(eventName)
    if (!callbacks) {
      callbacks = new Set()
      this.everyTabListeners.set(eventName, callbacks)
    }
    callbacks.add(callback)
  }

  onDetach(callback: DetachCallback): () => void {
    this.detachCallbacks.add(callback)
    return () => {
      this.detachCallbacks.delete(callback)
    }
  }

  /**
   * Detaches all active debugger sessions.
   * Should be called on service worker unload.
   */
  async detachAll(): Promise<void> {
    const tabIds = Array.from(this.attached.keys())
    await Promise.allSettled(tabIds.map((tabId) => this.detach(tabId)))
  }

  private hasEventListeners(tabId: number): boolean {
    const tabListeners = this.eventListeners.get(tabId)
    if (!tabListeners) return false

    for (const callbacks of tabListeners.values()) {
      if (callbacks.size > 0) return true
    }
    return false
  }
}

// Export a singleton instance for use across the service worker.
export const cdpSession = new CDPSession()
