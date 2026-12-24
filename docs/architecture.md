# Architecture

bro has one hard boundary: the MCP server is Go; browser execution is a thin
WebExtension adapter.

```text
Codex MCP / bro Pi adapter
  -> bro Go server
  -> authenticated WebSocket bridge
  -> bro extension service worker
  -> Chromium tab / CDP / content scripts
```

## Go Core

The Go core (`cmd/bro`, `internal/`) owns product policy:

- bind only to localhost by default
- authenticate browser bridge connections with the token in `~/.bro/settings.json`
- expose MCP Streamable HTTP at `/mcp`
- maintain connected browser registry and default browser selection
- route raw browser tools to the extension
- compose higher-level tools such as `browser_batch_extract`,
  `browser_batch_flow`, `browser_console_capture`, `browser_network_capture`,
  and frame-aware `browser_open/attach/observe/act/close`
- publish capability metadata so clients can load coherent dynamic tool packs
- bound concurrency, cleanup, and response sizes

Packages: `internal/server` (HTTP, `/mcp`, `/ws`, `/health`, `/status`),
`internal/bridge` (extension WebSocket bridge), `internal/facade` (`browser_*`
tools), `internal/catalog` (tool list, embedded `tools.json`),
`internal/credentials` (1Password via `op`), `internal/captcha` (the user's
CAPTCHA prompt), `internal/setup`,
`internal/settings`, and `internal/ids`. MCP uses
`github.com/modelcontextprotocol/go-sdk`; the bridge uses `coder/websocket`.

The core deliberately avoids site-specific workflows.

`e2e/` is a black-box contract suite: it starts the built binary with an
isolated `HOME`, connects a fake extension to `/ws`, and drives `/mcp`. It
asserts only what clients and the extension can observe and is the main
regression gate. `make live-refs` runs the real-browser contracts.

The bridge shape and initial extension adapter are derived from the
Apache-2.0 OpenBrowserMCP project. bro keeps that attribution in the README and
NOTICE while using `bro` for project and package names.

## Browser Extension Adapter

The browser extension owns mechanisms that cannot be implemented directly in Go:

- `chrome.tabs`
- `chrome.debugger`
- Manifest V3 service worker lifecycle
- content scripts
- page-side JavaScript execution
- document-specific navigation commitment/DOMContentLoaded readiness before
  dependent actions, without global network-idle waits
- bounded volatile tab/frame/loader/backend-node refs, stable across rereads;
  full frame inventories invalidate documents, not scoped AX omissions

It should stay small and primitive. Any policy that affects MCP users should
move into Go unless the browser API forces it to live in the extension.

## Pi Adapter

The Pi package in `pi-extension/` is a client adapter over the same MCP endpoint
used by Codex. It uses the official MCP TypeScript SDK, discovers schemas from
the server, and registers namespaced Pi tools without copying browser
policy. One MCP connection is retained per Pi session.

The adapter owns only Pi-specific concerns:

- dynamic tool exposure and `bro_search_tools`
- mapping MCP text, images, structured content, errors, and cancellation to Pi
- associating tab lifecycle calls with the current Pi session, injecting owner
  identity/labels separately from the server's pinned target IDs
- selecting the server-marked default catalog, with old-server fallback
- preserving browser state across Pi reload and finalizing it at session end

It reads the token at runtime from `~/.bro/settings.json`; the token is not
stored in Pi settings or tool arguments.

## Local State

```text
~/.bro/settings.json
```

The settings file contains the local bridge token and, optionally, the
`captchaCommand` the user configured (`docs/captcha.md`). It is created with private
permissions on Unix systems. Read-only commands never create or chmod it, and
bro leaves malformed or empty-token settings unchanged so the failure remains
visible and recoverable.

## Failure Behavior

- No browser connected: MCP tools return `isError=true` with an actionable
  message.
- Unknown `browserId`: the request fails instead of falling back silently.
- Extension authentication must finish within five seconds; an open socket is
  not registered as connected before the server acknowledges authentication.
- Request cancellation: the facade checks the request context before new
  dispatches/steps; dispatched effects are not rolled back. Required cleanup
  ignores cancellation.
- Tool timeout: pending bridge registration is removed on every exit, including
  cancellation. Tab allocation runs to its bounded bridge reply even if the
  caller left, so a late-allocated owned tab is closed after an item timeout.
- Dependent dispatch and cleanup carry the authenticated connection identity,
  not just browserId. Reconnection rejects old authority rather than targeting
  a reused tab ID. Failed cleanup retains ownership and reports failure.
- Partial page readiness: extraction returns `partial` with diagnostics rather
  than pretending the page is fully ready.

## Non-Goals

- Cloud relay or hosted browser service.
- Site-specific research agents.
- Claiming that Chromium extension code can be made 100% Go.
- Persisting browsing traces by default.
