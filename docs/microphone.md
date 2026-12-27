# Microphone

`browser_microphone {allow, durationMinutes?, targetId?}` lets the target's site
use the user's real microphone without the browser's permission prompt. A tab
in the background shows no prompt a person could answer.

- `allow: true` covers the site's origin in every tab of the profile for
  `durationMinutes` (1 to 240, default 60). Calling it again for the same site
  sets a new end time.
- `allow: false` ends the grant, whichever site it was for. Otherwise it ends
  by itself, or at the extension's next start if the browser was closed.
- Ending it early needs an open target, so do it before closing the tab.
- One site at a time: Chrome lets an extension clear only all of its rules at
  once. A second site is refused until the first grant ends.
- A site the user blocked stays blocked, and a site the user already allows is
  left alone.

bro adds its own rule through `chrome.contentSettings` and never edits the
user's setting, which applies again when the rule is cleared. While the rule
exists, the site's microphone setting in the browser is controlled by bro.

The operating system decides separately whether the browser may use the
microphone (on macOS: System Settings, Privacy & Security, Microphone). bro
cannot change that, and it does not grant the camera.
