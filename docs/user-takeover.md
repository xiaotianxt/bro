# Taking a tab over from an agent

An agent and a person can work in the same tab, one at a time. While you have
the tab, bro holds no debugger session on it, runs nothing in it and reads
nothing from it.

## For the user

1. In the tab, click bro's toolbar button or press Alt+Shift+B (Option+Shift+B
   on a Mac). The button shows `YOU`. Change the shortcut at
   `chrome://extensions/shortcuts`.
2. Sign in: 1Password's menus and passkey prompts are back in the page, without
   a reload.
3. Click the button or press the shortcut again. The agent reads the page again
   and goes on.

The button does this in tabs an agent has worked in; in any other tab it opens
Settings, which is also under Options in the button's right-click menu. The
shortcut works in every tab.

There is no timeout, because bro cannot tell that you left from that you are
typing. If you forget to hand the tab back, tell the agent in chat that you are
done. Closing the tab ends the takeover too. An agent that finishes meanwhile
cannot close the tab.

A tab opened from yours, such as a "Sign in with Google" window, is a tab of
its own: take it over as well if an agent works in it.

## For agents

`browser_handoff {reason, passkeyRefId?, waitMs?, targetId?}` gives the user
the tab, selects it in its window without taking focus, and waits up to 100 s.
The reason is the button's tooltip, so also say it in chat.

- `control: "agent"`: the tab is back. Observe before acting.
- `control: "user"`: they still have it. Call again without `reason` to wait.
- `userDone: true` takes the tab back, once the user said in chat that they are
  finished.
- `waitMs: 0` returns at once, to message the user first.

For a passkey, pass the ref of the page's own passkey button as `passkeyRefId`.
bro clicks it and gives the user the tab with the prompt open; approving it is
all that is left to do. The tab comes back by itself when the page navigates.
If the page signs in without navigating, the user hands it back.

bro cannot press buttons inside 1Password's prompt: Chrome lets no extension
run script in, or attach a debugger to, another extension's page. Choosing the
passkey and Touch ID stay with the user.

Every other call on the tab fails with `The user is operating this tab`. A call
in flight fails at the moment of the takeover and may have been partly applied.
A watch reports `user_control` and goes on after the tab is back.

## Why the prompts were gone

bro never disables 1Password by itself. Chrome refuses the debugger in a tab
that shows another extension's iframe, so bro removes those iframes before it
acts ([details](extension-pause.md)). 1Password keeps using the removed
element, so its prompts stay invisible in that page. A takeover puts the
elements back. If bro could not run in the page, the handoff result says so and
reloading the page brings the prompts back.

## Limits

- Page script an agent already started, such as a timer, keeps running.
- Reloading or updating the bro extension ends every takeover.
- bro reads the page after you hand it back. What you typed may still be in the
  form, as it would be for any page an agent reads.

## Verification

`make live-refs CHECKS="HANDOFF"` drives both directions with a password
manager fixture. It presses the button through the extension's own event; the
shortcut is only checked to be assigned.

On 2027-01-01 the in-page code of 1Password 8.12.51 was run in Helium 0.23.4
(Chromium 159) in a separate profile, cut off from any account: its sign-on and
modal frames were removed by an agent's read and rendered again after a
takeover, while the page's passkey request was still pending. A real passkey
was not approved.
