# bro

Go MCP server for controlling a real local browser through a minimal
WebExtension bridge.

bro is built for agents that need a shorter browser interaction loop:

- open many URLs in background tabs and extract useful text/links in parallel
- keep a single tab leased for sequential click/fill/read flows
- use a logged-in Chromium-family browser without sending browsing data through
  a cloud relay
- keep the MCP server, API policy, concurrency, and tests in Go

The browser runtime itself is still a WebExtension because Chromium exposes
`chrome.tabs`, `chrome.debugger`, content scripts, and service workers only to
the extension environment. bro keeps that layer intentionally thin.

## Acknowledgement

bro is inspired by and initially prototyped against
[OpenBrowserMCP](https://github.com/thezzisu/openbrowsermcp). OpenBrowserMCP
proved the local WebSocket bridge + browser extension shape; bro takes that
idea into a Go MCP server with a smaller agent-facing API, tighter
regression tests, and a minimal extension adapter. OpenBrowserMCP is
Apache-2.0, and this repository keeps the Apache-2.0 license and attribution in
[NOTICE](NOTICE).

## Architecture

```text
Codex MCP / bro Pi adapter
  -> bro Go server (:3500 /mcp, /ws, /health, /status)
  -> bro WebExtension adapter
  -> Chromium-family browser tab
```

The Go server owns:

- MCP Streamable HTTP
- WebSocket bridge registry
- tool schema and routing
- default-first browser facade tools
- batch scheduling and cleanup policy
- regression tests and release artifacts

The extension owns:

- connecting to `ws://127.0.0.1:3500/ws`
- authenticating with the local token
- executing browser primitives via WebExtension APIs and CDP

## Quick Start

Install with Homebrew, or with the install script on any Mac or Linux machine:

```bash
brew install xiaotianxt/tap/bro && bro setup
```

```bash
curl -fsSL https://raw.githubusercontent.com/xiaotianxt/bro/main/install.sh | sh
```

`bro setup` does the rest and can be run again at any time:

1. Starts bro in the background (Homebrew services, a launchd agent on macOS,
   or a systemd user unit on Linux); run after an upgrade, it restarts the
   service on the new version.
2. Copies the extension to `~/.bro/extension` and registers bro with every
   installed Chromium-family browser, so the extension pairs itself: there is
   no token to paste.
3. Points the MCP clients it finds at bro: Codex, Claude Code, Claude Desktop
   and Cursor (`--clients` picks some, `--clients none` skips this).
4. Opens the extensions page and waits until the extension connects.

The one manual step is loading the extension, once: turn on Developer mode in
the extensions page and drag the `extension` folder that setup shows onto it.
Upgrades rewrite that folder in place and the extension reloads into the new
version by itself.

For native bro tools in Pi, install the bro-owned adapter and reload Pi:

```bash
pi install git:github.com/xiaotianxt/bro@v2.8.1
```

Install the optional Codex/agent skill for bro-specific browser workflows:

```bash
npx -y github:xiaotianxt/skills bro-browser
```

After the npm package is published, the equivalent command is:

```bash
npx -y @xiaotianxt/skills bro-browser
```

The service exposes MCP at `http://127.0.0.1:3500/mcp`.

For source development:

```bash
git clone https://github.com/xiaotianxt/bro.git
cd bro
go run ./cmd/bro serve
```

The first run creates `~/.bro/settings.json`:

```json
{
  "token": "..."
}
```

Existing settings are read without modification. If the file is malformed or
contains an empty token, bro reports the error and leaves the file unchanged.

Build the extension:

```bash
pnpm install
pnpm --filter @bro/shared build
pnpm --filter @bro/extension typecheck
pnpm --filter @bro/extension test
pnpm --filter @bro/extension build
```

For source checkouts, pass the local extension directory explicitly; it is
loaded in place instead of copied. Use a built binary, since the browser's
native host keeps pointing at it:

```bash
make build && bin/bro setup browser --extension-dir extension/dist
```

## MCP Configuration

`bro setup` configures the clients it finds. To add bro to another client,
use one of two forms; both reach the one long-lived bro service.

A client that launches a command runs `bro mcp`, which relays stdio to the
service and reads the token itself, so the config holds no secret. It also
survives a service restart without the client noticing:

```json
{ "mcpServers": { "bro": { "command": "/opt/homebrew/bin/bro", "args": ["mcp"] } } }
```

A client that speaks Streamable HTTP connects to `http://127.0.0.1:3500/mcp`
with the token from `~/.bro/settings.json` as an `Authorization: Bearer ...`
header. `bro setup codex` writes this form for Codex:

```toml
[mcp_servers.bro]
url = "http://127.0.0.1:3500/mcp"
[mcp_servers.bro.http_headers]
Authorization = "Bearer <token from ~/.bro/settings.json>"
```

Setup never prints the token. Do not commit browser output, cookies, signed
URLs, or tokens.

### Pi

The Pi package in `pi-extension/` uses Pi's extension API and the official MCP
TypeScript SDK. It reads the bearer token directly from `~/.bro/settings.json`,
keeps one MCP connection per Pi session, and registers bro's live tool schemas
under a `bro_` namespace. Search, extract/batch_extract/batch_flow, and
open/attach/observe/click/fill/press/act/close start active, selected by server
metadata. `bro_search_tools` enables server-owned capability packs for tabs,
frames, accessibility, console, visual input, uploads, and user scripts.
Internal tools are not registered. Older servers retain the old default catalog.

The adapter maps Pi session identity into bro's tab lifecycle, preserves browser
state across `/reload`, and finalizes owned tabs and unfinished targets when the
session ends. Owner labels are automatic and separate from pinned target IDs. It remains a protocol adapter: browser policy, tool schemas,
timeouts, and cleanup behavior stay in the server.

For development from this checkout:

```bash
pi install /absolute/path/to/bro
```

## Scoped 1Password Login

With a configured local `op` CLI, use `login_form_inspect`,
`onepassword_find_logins`, and `onepassword_fill_login` (Pi search: `1Password login`).
Login metadata is matched locally by registrable domain, like 1Password's default; a selected password is passed
privately to empty, document-bound main-frame inputs, not model-visible tool
arguments or results. Inspect/fill does not require CDP or pausing the password
manager. Filling and submitting are separate. See [workflow, security boundaries,
and reproducible tests](docs/onepassword-login.md), including real CLI setup and
passkey/iframe limitations.

## Image CAPTCHAs

bro does not solve CAPTCHAs. `browser_captcha` shows the CAPTCHA image to you
through a program of your choice and fills in what you type (Pi search:
`captcha`). Name the program in `~/.bro/settings.json`, next to `token`:

```json
{ "token": "...", "captchaCommand": ["/path/to/captcha-prompt"] }
```

It gets the PNG on stdin, or as a file where an argument contains `{image}`:
`["/path/to/captcha-prompt", "{image}"]`. See [the program's contract and
limits](docs/captcha.md).

## Browser Extension

`bro setup` (or just its browser step, `bro setup browser`) copies the
packaged extension to `~/.bro/extension`, registers bro as the extension's
native messaging host, opens `chrome://extensions/` and selects the folder in
the file manager. Chromium-family browsers require a user gesture to load an
unpacked extension, once:

1. Turn on Developer mode.
2. Drag the selected `extension` folder onto the page (or choose Load unpacked
   and paste the folder path setup put on the clipboard).

The extension's ID is pinned by its manifest key, so the native host can admit
only it. On first connect the extension asks the host for the local token; when
the server later refuses a token (its settings were recreated) it asks again.
If pairing is unavailable, for instance in a browser setup did not find, paste
the token from `~/.bro/settings.json` into bro Options, or run
`bro setup browser --copy-token`.

When bro starts it refreshes `~/.bro/extension` from the packaged copy, and the
extension reloads itself when it finds a newer version on disk. An extension
loaded from an older bro (from Homebrew's `Cellar` folder, with a pasted token)
keeps working; `bro setup` reports it so it can be removed once the new one
connects. Its user scripts belong to its old extension ID and do not move:
copy each from the old Options page into the new one before removing it.

The extension accepts only loopback `ws://` server URLs. Its token is stored
locally in the extension profile and is not synced between browsers. A token
saved by an older version is moved out of sync storage on first use. Connected
status is shown only after the server authenticates the extension.

Connection settings stay collapsed after setup so the Options page can focus on
persistent inline user scripts. It can list, create, edit, and delete scripts
registered through either the UI or bro's `userscripts_*` tools. Enable **Allow
User Scripts** for the extension in `chrome://extensions` before using this
feature. File-backed scripts can be listed and deleted but cannot be edited in
the UI. Each script can include a short description so its purpose is visible
without opening the source. bro keeps its own local registry and restores
registered scripts if a browser extension update clears Chrome's runtime copy.

Verify the connection:

```bash
curl -fsS http://127.0.0.1:3500/status
bro call browsers_context
```

`extensionCount` should be at least `1`.

## Main Tools

- `browser_extract`: open one URL, extract visible text, close by default;
  without `url`, read the active tab (or `tabId`) in place
- `browser_batch_extract`: extract many URLs in parallel
- `browser_batch_flow`: run the same ordered interaction on many URLs in
  parallel, close by default
- `browser_console_capture`: open a page, trigger console output, collect logs
  or exceptions, and clean up in one call
- `browser_network_capture`: open a page, trigger requests, and collect matching
  request metadata and bounded response bodies in one call
- `browser_open`: create an owned background tab and return a browser/tab-pinned
  `targetId` with the first observation (`observe: false` returns at dispatch)
- `browser_attach`: make a tab bro did not open (from `tabs_context`) a target;
  bro never closes an attached tab
- `browser_observe`: scoped, bounded a11y observations with short stable refs
  (`kqx12`) and cursor continuation; text mode for reading main-frame content
- `browser_act`: compose ordered `navigate`, `evaluate`, `wait`, ref
  `click/fill/select/check/scroll`, and `observe` steps; validate before
  effects, stop on runtime failure, and report one line per step
- `browser_captcha`: show an image CAPTCHA to the user and fill what they type
- `browser_handoff`: give the user the tab for a passkey, one-time code or
  CAPTCHA, and wait until they hand it back
  ([taking a tab over](docs/user-takeover.md))
- `browser_microphone`: let the target's site use the microphone without a
  prompt for a bounded time ([limits](docs/microphone.md))
- `browser_close`: close the owned target; `close: true` on a target's last
  observe/act/click/fill/press does it in the same call
- `browser_watch`: watch a target for a change (text appears or is gone, a
  pattern matches, an element's state, any change, a match count) without
  polling by hand; read events with a cursor and a long-poll `waitMs`. For a
  background agent task, run the CLI instead; it prints one JSON line per
  event and exits when the watch ends (0 when met):

  ```bash
  bro watch '{"targetId":"flow-1a2b3c","css":".job-status","text":"Done"}'
  ```

  `frameId` watches inside an iframe (a support chat, say). Where the harness
  wakes only when a command exits, add `--once` (exit 3 after one change) and
  resume with `bro watch --id W --cursor N --once`.

See the [facade guide](docs/browser-facade.md) and [interaction
internals](docs/interaction-internals.md). A dispatched action is not proof of
the application outcome; observe to verify it.

Use `browser_batch_flow` when each page needs the same interaction before
reading data, for example opening a reviews modal on every product page and
then returning a structured `evaluate` result. It keeps the repeated workflow inside
one MCP call with bounded per-URL timeouts and cleanup, instead of requiring the
agent to open, act on, and close many separate targets.

Everything a target does goes through these tools: navigation and script
evaluation are `browser_act` steps, and `browser_observe` lists frame IDs for
frame-aware steps. Besides them, `computer` takes screenshots and real pointer
and key input. Ref click/scroll and `computer` input temporarily emulate page
focus without selecting a tab or focusing its window; emulation is cleared
before returning. See [Input focus](docs/input-focus.md) for lifecycle and
visibility semantics.

Extraction defaults are intentionally compact for agent workflows:

- text is capped at 20,000 characters for one page (`browser_extract`) and
  8,000 per page in `browser_batch_extract`
- links are omitted unless `includeLinks:true`
- accessibility-tree fallback is omitted unless `includeA11y:true`
- screenshots default to lower JPEG quality; pass `quality` only when visual
  detail matters

## Development

```bash
pnpm install --frozen-lockfile
make check
```

`make check` runs gofmt, `go vet`, staticcheck, the Go unit tests, the `e2e/` contract
suite, and the extension and Pi adapter checks. `e2e/` is a black-box suite
that drives the built binary through `/mcp` with a fake extension on `/ws`; it
is the main regression gate. `go test ./...` runs it too and builds the binary
itself unless `BRO_BIN` names one.

Run the real-browser contracts in an isolated Chromium profile:

```bash
make live-refs CHROME_BIN=/path/to/chromium
```

Run isolated multi-model Pi browser benchmarks from
`benchmarks/pi-agent/`. Keep raw sessions outside the repository because they
can contain sensitive browser content. The current tool-design findings are in
`docs/pi-tool-design.md`.

## Releases

Tagged releases build GitHub-hosted binaries for:

- Linux x86_64 and arm64
- macOS x86_64 and arm64
- Windows x86_64 and arm64

The Homebrew formula in `xiaotianxt/tap` installs the prebuilt Go release
binary for the current macOS or Linux architecture (a HEAD build runs
`go build ./cmd/bro`), installs the matching browser extension asset, and
exposes `brew services start bro`. Releases also include an npm-compatible
tarball for the Pi adapter; the tagged Git repository is directly
installable as a Pi package.

Each archive carries the extension beside the binary, which the install
script uses; `SHA256SUMS` lists every asset. `bro-extension-store-<tag>.zip` is
the same extension without its manifest key, for uploading to the Chrome Web
Store.

macOS binaries are signed with one self-signed certificate, so macOS sees every
release as the same program and keeps the permissions a user granted (an ad-hoc
signature changes with every build). The certificate does not satisfy
Gatekeeper, which only checks quarantined downloads; Homebrew and the install
script do not quarantine. Create the certificate once with
`scripts/macos-signing-cert.sh` and store it as the `MACOS_SIGNING_P12_BASE64`
and `MACOS_SIGNING_P12_PASSWORD` Actions secrets; a release without them fails.

Maintainers release from a clean `main` checkout with
`scripts/release.sh --version <version>`. The script runs the checks, creates and
pushes the tag, waits for the GitHub release artifacts, updates the Homebrew tap,
and verifies the installed package.

## Security Notes

bro controls a logged-in browser. Keep it local.

- The server binds to `127.0.0.1` by default.
- The WebSocket bridge requires the token from `~/.bro/settings.json`.
- Do not expose port `3500` to untrusted networks.
- Do not commit browser output, cookies, signed URLs, or tokens.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
