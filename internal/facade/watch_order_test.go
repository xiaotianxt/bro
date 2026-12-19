package facade

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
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

// scriptedWatch is a watch whose probes answer from replies in order. A
// reply is a probe answer map, a raw bridge result, or an error the
// dispatcher returns. during,
// when set, runs inside the given probe (1-based) before it answers: the
// bridge applies a push on its read loop while the probe goroutine has yet to
// wake, so a push can land there whatever order the extension sent it in.
func scriptedWatch(t *testing.T, args string, replies []any, during map[int]func(*watch)) *watch {
	t.Helper()
	var a watchArgs
	if err := json.Unmarshal([]byte(args), &a); err != nil {
		t.Fatal(err)
	}
	target, cond, err := parseWatchSpec(a)
	if err != nil {
		t.Fatal(err)
	}
	var w *watch
	probes := 0
	w = (*Facade)(nil).newWatch("t1", 42, "b1", target, cond, time.Minute, time.Minute, func(context.Context, map[string]any) (bridge.Result, error) {
		probes++
		if f := during[probes]; f != nil {
			f(w)
		}
		switch r := replies[min(probes, len(replies))-1].(type) {
		case error:
			return bridge.Result{}, r
		case map[string]any:
			return probeReply(t, r), nil
		case bridge.Result:
			return r, nil
		default:
			panic(fmt.Sprintf("reply %T", r))
		}
	})
	return w
}

// eventKeys names a watch's events: type, state, and a navigation's URL.
func eventKeys(w *watch) []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var keys []string
	for _, e := range w.events {
		key := e.Type
		if e.State != "" {
			key += ":" + e.State
		}
		if e.Type == "navigated" {
			key += " " + e.URL
		}
		keys = append(keys, key)
	}
	return keys
}

func at(state map[string]any, ms int64) map[string]any {
	out := maps.Clone(state)
	if ms != 0 {
		out["at"] = ms
	}
	return out
}

// A push and a probe reply carry the page state (URL, a node target's
// presence) as of their own page time, and either can be applied first. The
// newer state must win in every order, for the first probe and for a
// heartbeat probe, and the events must run from the baseline to it. An
// extension that sends no time is applied in arrival order, the natural
// order being reply then push.
func TestWatchStateOrderAgainstProbes(t *testing.T) {
	// Every page read carries a value: the latch records its first check.
	notMet := map[string]any{"at": 0, "met": false}
	resolved := map[string]any{"role": "status", "name": "Job 1"}
	shapes := []struct {
		name       string
		args       string
		old, new   map[string]any
		transition []string
		url        string
		lost       bool
	}{
		{
			name:       "navigation",
			args:       `{"text":"Done"}`,
			old:        map[string]any{"tab": "live", "url": "https://a.test/form", "records": []any{notMet}},
			new:        map[string]any{"tab": "live", "url": "https://a.test/result", "installed": true, "records": []any{notMet}},
			transition: []string{"navigated https://a.test/result"},
			url:        "https://a.test/result",
		},
		{
			name:       "node target lost",
			args:       `{"refId":"r7","text":"Done"}`,
			old:        map[string]any{"tab": "live", "url": "https://a.test", "records": []any{notMet}, "resolved": resolved},
			new:        map[string]any{"tab": "live", "url": "https://a.test", "records": []any{notMet}, "targetLost": true},
			transition: []string{"target:lost"},
			url:        "https://a.test",
			lost:       true,
		},
	}
	type order struct {
		name                  string
		pushFirst, replyNewer bool
		legacy                bool // no page times
	}
	orders := []order{
		{name: "push newer, applied first", pushFirst: true},
		{name: "push newer, applied after the reply"},
		{name: "reply newer, push applied first", pushFirst: true, replyNewer: true},
		{name: "reply newer, push applied after it", replyNewer: true},
		{name: "no page times, reply then push", legacy: true},
	}
	var misses []string
	for _, shape := range shapes {
		for _, heartbeat := range []bool{false, true} {
			for _, o := range orders {
				cell := fmt.Sprintf("%s/heartbeat=%v/%s", shape.name, heartbeat, o.name)
				var pushAt, replyAt, baseAt int64 = 3, 2, 1
				if o.replyNewer {
					pushAt, replyAt = 2, 3
				}
				if o.legacy {
					pushAt, replyAt, baseAt = 0, 0, 0
				}
				push, reply := at(shape.new, pushAt), at(shape.old, replyAt)
				if o.replyNewer {
					push, reply = at(shape.old, pushAt), at(shape.new, replyAt)
				}
				replies := []any{reply}
				probeN := 1
				if heartbeat {
					replies = []any{at(shape.old, baseAt), reply}
					probeN = 2
				}
				during := map[int]func(*watch){}
				if o.pushFirst {
					during[probeN] = func(w *watch) { w.push(pushResult(t, push)) }
				}
				w := scriptedWatch(t, shape.args, replies, during)
				failure := w.probe(context.Background())
				if heartbeat {
					w.probe(context.Background())
				}
				if !o.pushFirst {
					w.push(pushResult(t, push))
				}
				events := shape.transition
				// The first probe's own newer state is the baseline: the
				// older push changes nothing, and a missing node fails the
				// start.
				if !heartbeat && o.replyNewer {
					events = nil
					if shape.lost {
						if !strings.HasPrefix(failure, "watch target not found") {
							misses = append(misses, fmt.Sprintf("%s: start failure %q, want watch target not found", cell, failure))
						}
						continue
					}
				}
				if failure != "" {
					misses = append(misses, fmt.Sprintf("%s: first probe failed: %s", cell, failure))
					continue
				}
				got := eventKeys(w)
				w.mu.Lock()
				url, lost := w.url, w.lost
				w.mu.Unlock()
				if strings.Join(got, ",") != strings.Join(events, ",") || url != shape.url || lost != shape.lost {
					misses = append(misses, fmt.Sprintf("%s: events %v url %s lost %v, want %v url %s lost %v",
						cell, got, url, lost, events, shape.url, shape.lost))
				}
			}
		}
	}
	if len(misses) > 0 {
		t.Fatalf("%d cells missed:\n%s", len(misses), strings.Join(misses, "\n"))
	}
}

// Only a live reply sets the baseline: a frozen tab says nothing about its
// URL or target. The first live reply after it is the baseline, so it
// reports no navigation and no lost node.
func TestWatchBaselineIsTheFirstLiveReply(t *testing.T) {
	notMet := map[string]any{"at": 0, "met": false}
	cases := []struct {
		name string
		args string
		live map[string]any
		lost bool
	}{
		{name: "page", args: `{"text":"Done"}`, live: map[string]any{"tab": "live", "url": "https://a.test", "at": 2, "records": []any{notMet}}},
		{name: "node target missing on the first live reply", args: `{"refId":"r7","text":"Done"}`,
			live: map[string]any{"tab": "live", "url": "https://a.test", "at": 2, "records": []any{notMet}, "targetLost": true}, lost: true},
	}
	var misses []string
	for _, c := range cases {
		w := scriptedWatch(t, c.args, []any{map[string]any{"tab": "frozen"}, c.live}, nil)
		if failure := w.probe(context.Background()); failure != "" {
			t.Fatalf("%s: frozen first probe failed: %s", c.name, failure)
		}
		w.probe(context.Background())
		want := []string{"tab:frozen", "tab:live"}
		w.mu.Lock()
		lost := w.lost
		w.mu.Unlock()
		if got := eventKeys(w); strings.Join(got, ",") != strings.Join(want, ",") || lost != c.lost {
			misses = append(misses, fmt.Sprintf("%s: events %v lost %v, want %v lost %v", c.name, got, lost, want, c.lost))
		}
	}
	if len(misses) > 0 {
		t.Fatalf("%d cases missed:\n%s", len(misses), strings.Join(misses, "\n"))
	}
}

// A met value the page pushes ends the watch at once, before any probe has
// set the baseline: page values need none. Probes that fail (a tool error,
// a disconnected browser) or succeed, with the push during or after the
// first probe.
func TestWatchEarlyPushedValueEndsTheWatch(t *testing.T) {
	met := map[string]any{"tab": "live", "url": "https://a.test", "at": 5, "records": []any{map[string]any{"at": 5, "met": true, "snippet": "Status Done"}}}
	toolError, err := json.Marshal(map[string]any{"content": []any{map[string]any{"type": "text", "text": "Error: the page threw"}}, "isError": true})
	if err != nil {
		t.Fatal(err)
	}
	firsts := []struct {
		name  string
		reply any
	}{
		{"tool error", bridge.Result{Result: toolError, IsError: true}},
		{"disconnected", bridge.ErrDisconnected},
		{"live", map[string]any{"tab": "live", "url": "https://a.test", "at": 1, "records": []any{map[string]any{"at": 1, "met": false}}}},
	}
	var misses []string
	for _, f := range firsts {
		for _, during := range []bool{true, false} {
			cell := fmt.Sprintf("%s/during=%v", f.name, during)
			hooks := map[int]func(*watch){}
			if during {
				hooks[1] = func(w *watch) { w.push(pushResult(t, met)) }
			}
			w := scriptedWatch(t, `{"text":"Done"}`, []any{f.reply}, hooks)
			w.probe(context.Background())
			if !during {
				w.push(pushResult(t, met))
			}
			got := eventKeys(w)
			w.mu.Lock()
			reason := w.reason
			w.mu.Unlock()
			if reason != endMet || len(got) < 2 || got[len(got)-2] != "met" || got[len(got)-1] != "end" {
				misses = append(misses, fmt.Sprintf("%s: events %v reason %q, want ending met,end", cell, got, reason))
			}
		}
	}
	if len(misses) > 0 {
		t.Fatalf("%d cells missed:\n%s", len(misses), strings.Join(misses, "\n"))
	}
}
