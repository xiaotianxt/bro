package facade

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/xiaotianxt/bro/internal/bridge"
)

// probeReply wraps a watch_probe answer the way the extension sends it.
func probeReply(t *testing.T, v map[string]any) bridge.Result {
	t.Helper()
	text, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"content": []any{map[string]any{"type": "text", "text": string(text)}}})
	if err != nil {
		t.Fatal(err)
	}
	return bridge.Result{Result: raw}
}

func pushResult(t *testing.T, v map[string]any) probeResult {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var p probeResult
	if err := json.Unmarshal(data, &p); err != nil {
		t.Fatal(err)
	}
	return p
}

// A push and a probe reply race: the bridge hands a reply to the waiting
// probe goroutine but applies a push on its read loop, so a push the
// extension sent after the reply can still be applied first. Every shape
// runs with its push applied while the probe is in flight and after the
// probe applied, for the first probe and for a heartbeat probe; the push is
// always the newer page state, so each cell must end with the same events
// and state.
func TestWatchPushOrderAgainstProbes(t *testing.T) {
	resolved := map[string]any{"role": "status", "name": "Job 1"}
	shapes := []struct {
		name   string
		args   string
		reply  map[string]any
		push   map[string]any
		events []string
		url    string
		lost   bool
	}{
		{
			name:   "navigation",
			args:   `{"text":"Done"}`,
			reply:  map[string]any{"tab": "live", "url": "https://a.test/form", "records": []any{map[string]any{"at": 0, "met": false}}},
			push:   map[string]any{"tab": "live", "url": "https://a.test/result", "installed": true, "records": []any{map[string]any{"at": 0, "met": false}}},
			events: []string{"navigated https://a.test/result"},
			url:    "https://a.test/result",
		},
		{
			name:   "node target lost",
			args:   `{"refId":"r7","text":"Done"}`,
			reply:  map[string]any{"tab": "live", "url": "https://a.test", "records": []any{map[string]any{"at": 0, "met": false}}, "resolved": resolved},
			push:   map[string]any{"tab": "live", "url": "https://a.test", "records": []any{}, "targetLost": true},
			events: []string{"target:lost"},
			url:    "https://a.test",
			lost:   true,
		},
		{
			name:   "condition met",
			args:   `{"text":"Done"}`,
			reply:  map[string]any{"tab": "live", "url": "https://a.test", "records": []any{map[string]any{"at": 0, "met": false}}},
			push:   map[string]any{"tab": "live", "url": "https://a.test", "records": []any{map[string]any{"at": 1, "met": true, "snippet": "Status Done"}}},
			events: []string{"met", "end"},
			url:    "https://a.test",
		},
	}
	var misses []string
	for _, shape := range shapes {
		for _, heartbeat := range []bool{false, true} {
			for _, during := range []bool{true, false} {
				cell := fmt.Sprintf("%s/heartbeat=%v/during=%v", shape.name, heartbeat, during)
				var a watchArgs
				if err := json.Unmarshal([]byte(shape.args), &a); err != nil {
					t.Fatal(err)
				}
				target, cond, err := parseWatchSpec(a)
				if err != nil {
					t.Fatal(err)
				}
				var w *watch
				probes := 0
				pushProbe := 1
				if heartbeat {
					pushProbe = 2
				}
				w = (*Facade)(nil).newWatch("t1", 42, "b1", target, cond, time.Minute, time.Minute, func(context.Context, map[string]any) (bridge.Result, error) {
					probes++
					if during && probes == pushProbe {
						w.push(pushResult(t, shape.push))
					}
					return probeReply(t, shape.reply), nil
				})
				if failure := w.probe(context.Background()); failure != "" {
					t.Fatalf("%s: first probe failed: %s", cell, failure)
				}
				if heartbeat {
					w.probe(context.Background())
				}
				if !during {
					w.push(pushResult(t, shape.push))
				}
				w.mu.Lock()
				var got []string
				for _, e := range w.events {
					key := e.Type
					if e.State != "" {
						key += ":" + e.State
					}
					if e.Type == "navigated" {
						key += " " + e.URL
					}
					got = append(got, key)
				}
				url, lost := w.url, w.lost
				w.mu.Unlock()
				if strings.Join(got, ",") != strings.Join(shape.events, ",") || url != shape.url || lost != shape.lost {
					misses = append(misses, fmt.Sprintf("%s: events %v url %s lost %v, want %v url %s lost %v",
						cell, got, url, lost, shape.events, shape.url, shape.lost))
				}
			}
		}
	}
	if len(misses) > 0 {
		t.Fatalf("%d cells missed:\n%s", len(misses), strings.Join(misses, "\n"))
	}
}
