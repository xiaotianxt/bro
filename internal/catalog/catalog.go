// Package catalog is bro's MCP tool surface. tools.json holds each tool's
// model- and adapter-facing definition (description, schema, _meta); this file
// decides how a call is routed.
package catalog

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

//go:embed tools.json
var toolsJSON []byte

// Route says who handles a tool call.
type Route int

const (
	// Forward sends the call to the extension unchanged except for browserId.
	Forward Route = iota
	// ForwardTab is Forward with tabId moved into the envelope; tabId is required.
	ForwardTab
	BrowsersContext
	FindLogins
	InspectLogin
	FillLogin
	BatchFlow
	Extract
	BatchExtract
	ConsoleCapture
	NetworkCapture
	Open
	Attach
	Observe
	Act
	Click
	Fill
	Press
	Close
	Watch
	Captcha
	Microphone
	Handoff
)

var routes = map[string]Route{
	"browsers_context":        BrowsersContext,
	"onepassword_find_logins": FindLogins,
	"login_form_inspect":      InspectLogin,
	"onepassword_fill_login":  FillLogin,
	"browser_batch_flow":      BatchFlow,
	"browser_extract":         Extract,
	"browser_batch_extract":   BatchExtract,
	"browser_console_capture": ConsoleCapture,
	"browser_network_capture": NetworkCapture,
	"browser_open":            Open,
	"browser_attach":          Attach,
	"browser_observe":         Observe,
	"browser_act":             Act,
	"browser_click":           Click,
	"browser_fill":            Fill,
	"browser_press":           Press,
	"browser_close":           Close,
	"browser_watch":           Watch,
	"browser_captcha":         Captcha,
	"browser_microphone":      Microphone,
	"browser_handoff":         Handoff,
	// Tab tools: tabId travels in the envelope.
	"computer": ForwardTab, "debugger_diagnose": ForwardTab,
}

// Tools returns the tool definitions in published order.
func Tools() []*mcp.Tool {
	var tools []*mcp.Tool
	if err := json.Unmarshal(toolsJSON, &tools); err != nil {
		panic(fmt.Sprintf("embedded tools.json is invalid: %v", err))
	}
	return tools
}

// RouteFor returns the route of a published tool; every tool in tools.json
// without an explicit route is forwarded as is.
func RouteFor(name string) Route { return routes[name] }

// CanonicalUploadPath checks one upload path and returns its canonical form,
// so the browser reads exactly the regular file checked here. The browser
// runs on this machine (bro binds to localhost), so these paths are its paths.
// tool names the caller in errors.
func CanonicalUploadPath(tool, raw string) (string, error) {
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("%s path must be absolute: %s", tool, raw)
	}
	canonical, err := filepath.EvalSymlinks(raw)
	if err == nil {
		canonical, err = filepath.Abs(canonical)
	}
	if err != nil {
		return "", fmt.Errorf("%s cannot open %s: %v", tool, raw, err)
	}
	info, err := os.Stat(canonical)
	if err != nil {
		return "", fmt.Errorf("%s cannot open %s: %v", tool, raw, err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("%s path is not a regular file: %s", tool, raw)
	}
	return canonical, nil
}

var known = func() map[string]bool {
	set := map[string]bool{}
	for _, tool := range Tools() {
		set[tool.Name] = true
	}
	return set
}()

// Published names avoid dots because several MCP clients (Antigravity, and any
// client following OpenAI-style function names) accept only ^[a-zA-Z0-9_-]{1,64}$
// and silently drop other tools. legacyNames maps the dotted names releases up
// to 2.4.1 published to their current names, so older callers keep working.
var legacyNames = map[string]string{
	"browser.batch.flow":      "browser_batch_flow",
	"browser.extract":         "browser_extract",
	"browser.batch.extract":   "browser_batch_extract",
	"browser.console.capture": "browser_console_capture",
	"browser.network.capture": "browser_network_capture",
	"browser.open":            "browser_open",
	"browser.attach":          "browser_attach",
	"browser.observe":         "browser_observe",
	"browser.act":             "browser_act",
	"browser.click":           "browser_click",
	"browser.fill":            "browser_fill",
	"browser.press":           "browser_press",
	"browser.close":           "browser_close",
	"browser.watch":           "browser_watch",
}

// Resolve returns the published name a call refers to: a published name, or
// a dotted name from releases up to 2.4.1.
func Resolve(name string) (string, bool) {
	if known[name] {
		return name, true
	}
	current, ok := legacyNames[name]
	return current, ok
}
