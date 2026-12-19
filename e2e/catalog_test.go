package e2e

import (
	"context"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite e2e/testdata snapshots")

// removedTools left the surface in 2.0 (CHANGELOG.md); none may return.
var removedTools = map[string]bool{
	"browser.flow.start": true, "browser.flow.observe": true, "browser.flow.act": true, "browser.flow.finish": true,
	"browser.batch.run": true, "agent_done": true, "tabs_claim": true, "tabs_create_mcp": true, "tabs_context_mcp": true,
	"scroll_element": true, "gif_creator": true, "shortcuts_list": true, "shortcuts_execute": true,
	"get_response_body": true, "extract_page": true,
	// Merged into browser_extract / browser_click / browser_fill.
	"browser.current.extract": true, "click_element": true, "fill_element": true, "form_input": true,
	// Left the surface in 2.4: the targetId facade covers them, and agents that
	// had both made more errors (scripts/agent-lab).
	"tabs_create": true, "tabs_activate": true, "tabs_close": true,
	"navigate": true, "resize_window": true, "read_page": true, "find": true, "frames_list": true,
	"javascript_tool": true, "get_page_text": true, "get_element_info": true, "wait_for_element": true,
	"read_console_messages": true, "read_network_requests": true, "file_upload": true,
}

// portableToolName is the strictest name rule among bro's MCP clients
// (Antigravity drops any tool that fails it; OpenAI function names use it too).
var portableToolName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

// Tool names, descriptions, schemas and _meta are model- and adapter-facing:
// the Pi adapter reads capability and default-catalog metadata from _meta.
func TestToolCatalogSnapshot(t *testing.T) {
	s := startServer(t)
	c := s.client(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	list, err := c.session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	kept := map[string]any{}
	for _, tool := range list.Tools {
		if removedTools[tool.Name] {
			t.Errorf("removed tool %s is listed", tool.Name)
		}
		if !portableToolName.MatchString(tool.Name) {
			t.Errorf("tool name %q fails %s, so strict clients drop it", tool.Name, portableToolName)
		}
		kept[tool.Name] = tool
	}
	got, err := json.MarshalIndent(kept, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("testdata", "tools.json")
	if *update {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run with -update to create it)", err)
	}
	if string(got) != string(want) {
		var gotTools, wantTools map[string]json.RawMessage
		_ = json.Unmarshal(got, &gotTools)
		_ = json.Unmarshal(want, &wantTools)
		var diff []string
		for name := range gotTools {
			if string(gotTools[name]) != string(wantTools[name]) {
				diff = append(diff, name)
			}
		}
		for name := range wantTools {
			if _, ok := gotTools[name]; !ok {
				diff = append(diff, name+" (missing)")
			}
		}
		sort.Strings(diff)
		t.Fatalf("tool catalog differs from %s for %v; review and rerun with -update", path, diff)
	}
}
