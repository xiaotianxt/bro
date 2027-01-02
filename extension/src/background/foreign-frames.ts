// Chromium refuses chrome.debugger on a tab while any of its frames shows
// another extension's page, and closes a live session the moment such a frame
// is created. Password managers insert exactly that: 1Password's inline menu,
// save prompt and modal are iframes of its own pages inside closed shadow roots.
//
// bro removes those iframes and leaves their host elements in place. 1Password
// keeps its iframe reference and reuses it, so later redraws in the same
// document set src on a detached iframe and create no frame: the session stays
// attached while the agent clicks and types into login fields. The extension
// stays enabled and keeps working elsewhere; reloading or navigating the page
// restores its in-page UI there. So does a user takeover (takeover.ts), which
// puts the removed iframes back without a reload.

export function isForeignExtensionRejection(browserMessage: string): boolean {
  return browserMessage.includes('Cannot access a chrome-extension:// URL of different extension')
}

/** Removes other extensions' iframes from every frame of the tab; returns how many. */
export async function removeForeignExtensionFrames(tabId: number): Promise<number> {
  // Chrome can freeze a tab, even the active tab of an unfocused window.
  // executeScript then waits until Chrome unfreezes it, which can take a
  // minute, while every CDP command on the tab waits on the attach that called
  // this. CDP itself works in a frozen page, and a frozen page runs no script,
  // so it cannot create a frame either.
  if ((await chrome.tabs.get(tabId)).frozen) {
    throw new Error(`tab ${tabId} is frozen; Chrome runs no extension script in it until it unfreezes`)
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'ISOLATED',
    injectImmediately: true,
    func: removeFrames,
    args: [chrome.runtime.id],
  })
  // A frame that produced no result (e.g. it navigated away) removed nothing.
  return results.reduce((sum, frame) => sum + (frame.result ?? 0), 0)
}

/** Puts back, in every frame of the tab, the iframes bro removed from the current documents. */
export async function restoreForeignExtensionFrames(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'ISOLATED',
    injectImmediately: true,
    func: restoreFrames,
  })
}

// Lives in bro's isolated world for as long as the document. Keyed by parent,
// so an extension that makes a new iframe for every draw gets its last one back.
type Removed = typeof globalThis & { __broRemovedFrames?: Map<ParentNode, Element> }

// Serialized into each frame by executeScript: must stay self-contained.
function restoreFrames(): void {
  const scope = globalThis as Removed
  // The element kept the src its extension last set, even while detached. A
  // parent outside the document is a hidden prompt: it shows when drawn again.
  for (const [parent, frame] of scope.__broRemovedFrames ?? []) if (!frame.parentNode) parent.append(frame)
  delete scope.__broRemovedFrames
}

// Serialized into each frame by executeScript: must stay self-contained.
function removeFrames(ownId: string): number {
  const own = `chrome-extension://${ownId}/`
  const kept = ((globalThis as Removed).__broRemovedFrames ??= new Map())
  let removed = 0
  const visit = (root: Document | ShadowRoot) => {
    for (const element of root.querySelectorAll('*')) {
      if (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) {
        if (element.src.startsWith('chrome-extension://') && !element.src.startsWith(own)) {
          kept.set(element.parentNode as ParentNode, element)
          element.remove()
          removed++
        }
        continue
      }
      // Extension UI lives in closed shadow roots the page itself cannot see.
      const shadow = element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : null
      if (shadow) visit(shadow)
    }
  }
  visit(document)
  return removed
}
