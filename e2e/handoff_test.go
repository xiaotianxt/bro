package e2e

import (
	"testing"
	"time"
)

const userControl = "The user is operating this tab, so bro did nothing."

// wait answers the next handoff call and checks what it asked for.
func answerHandoff(t *testing.T, ext *Ext, sent, reply string) {
	t.Helper()
	call := ext.NextTool("handoff")
	if call.TabID == nil || *call.TabID != 42 {
		t.Fatalf("handoff went to tab %v, want 42", call.TabID)
	}
	equalJSON(t, call.Args, sent)
	ext.Reply(call, reply)
}

func TestHandoffOutcomes(t *testing.T) {
	type exchange struct{ sent, reply string }
	start := exchange{`{"op":"start","reason":"Approve the passkey"}`, `{"control":"user"}`}
	for name, tc := range map[string]struct {
		args      string
		exchanges []exchange
		want      []string
	}{
		"handed back": {`{"reason":" Approve the passkey "}`,
			[]exchange{start, {`{"op":"status"}`, `{"control":"user"}`}, {`{"op":"status"}`, `{"control":"agent"}`}},
			[]string{`"control":"agent"`, "Observe it before acting"}},
		"still with the user": {`{"reason":"Approve the passkey","waitMs":0}`, []exchange{start},
			[]string{`"control":"user"`, "without a reason to keep waiting", "userDone"}},
		"prompts not restored": {`{"reason":"Approve the passkey","waitMs":0}`,
			[]exchange{{start.sent, `{"control":"user","reloadForPrompts":true}`}},
			[]string{`"control":"user"`, "should reload the page"}},
		"only waits, and the user already handed it back": {`{}`, []exchange{{`{"op":"status"}`, `{"control":"agent"}`}},
			[]string{`"control":"agent"`}},
		"passkey": {`{"reason":"Approve the passkey","passkeyRefId":"abc1","waitMs":0}`,
			[]exchange{{`{"op":"start","reason":"Approve the passkey","passkeyRefId":"abc1"}`, start.reply}}, []string{`"control":"user"`}},
		"ended in chat": {`{"userDone":true}`, []exchange{{`{"op":"end"}`, `{"control":"agent"}`}},
			[]string{`"control":"agent"`}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := startServer(t)
			ext := s.connectExt(t, "a")
			c := s.client(t)
			openBlank(t, c, ext)
			p := c.Start("browser_handoff", j("%s", tc.args))
			for _, e := range tc.exchanges {
				answerHandoff(t, ext, e.sent, e.reply)
			}
			r := p.Wait()
			if r.IsError {
				t.Fatalf("handoff failed: %s", r.Text)
			}
			for _, want := range tc.want {
				contains(t, r.Text, want)
			}
			ext.Quiet()
		})
	}
}

func TestHandoffRejectsBadArguments(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	openBlank(t, c, ext)
	isErrorWith(t, c.Call("browser_handoff", j(`{"reason":" "}`)), "reason must be")
	isErrorWith(t, c.Call("browser_handoff", j(`{"reason":"x","userDone":true}`)), "one of them")
	isErrorWith(t, c.Call("browser_handoff", j(`{"waitMs":100001}`)), "between 0 and 100000")
	isErrorWith(t, c.Call("browser_handoff", j(`{"passkeyRefId":"abc1"}`)), "needs a reason")
	ext.Quiet()
}

func TestHandoffForgetsATabTheUserClosed(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	target := openBlank(t, c, ext)
	p := c.Start("browser_handoff", j(`{"reason":"Approve"}`))
	answerHandoff(t, ext, `{"op":"start","reason":"Approve"}`, `{"control":"closed"}`)
	contains(t, p.Wait().Text, `"closed":true`)
	isErrorWith(t, c.Call("browser_observe", j(`{"targetId":%q}`, target)), "unknown flow session")
}

// A wait must not poll a tab the user took over until its timeout, and a
// password fill must say why it was refused: its errors are fixed texts.
func TestCallsReportAUserTakeoverAtOnce(t *testing.T) {
	for name, tc := range map[string]struct{ tool, args, sent string }{
		"text wait": {"browser_act", `{"steps":[{"type":"wait","text":"Welcome","timeoutMs":15000}]}`, "watch_probe"},
		"ref wait":  {"browser_act", `{"steps":[{"type":"wait","refId":"abc1","state":"visible","timeoutMs":15000}]}`, "get_element_info"},
		"login":     {"login_form_inspect", `{"browserId":"a","tabId":42}`, "__bro_login_inspect"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := startServer(t)
			ext := s.connectExt(t, "a")
			c := s.client(t)
			openBlank(t, c, ext)
			began := time.Now()
			p := c.Start(tc.tool, j("%s", tc.args))
			ext.ReplyError(ext.NextTool(tc.sent), userControl)
			if tc.sent == "watch_probe" { // the wait removes its page latch
				ext.ReplyError(ext.NextTool("watch_probe"), userControl)
			}
			r := p.Wait()
			if !r.IsError {
				t.Fatalf("want an error, got %s", r.Text)
			}
			contains(t, r.Text, "The user is operating this tab")
			if took := time.Since(began); took > 5*time.Second {
				t.Fatalf("reported after %v", took)
			}
		})
	}
}

// A watch outlives a takeover longer than its error bound would allow.
func TestWatchPausesWhileTheUserHasTheTab(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	openBlank(t, c, ext)
	p := c.Start("browser_watch", j(`{"text":"Welcome","intervalMs":250}`))
	ext.Reply(ext.NextTool("watch_probe"), `{"tab":"live","url":"https://a.test","records":[{"at":0,"met":false}]}`)
	id := p.Wait().Str("watchId")
	ext.ReplyError(ext.NextTool("watch_probe"), userControl)
	r := c.Call("browser_watch", j(`{"watchId":%q,"cursor":0,"waitMs":5000}`, id))
	contains(t, r.Text, "user_control")
	for range 3 {
		ext.ReplyError(ext.NextTool("watch_probe"), userControl)
	}
	ext.Reply(ext.NextTool("watch_probe"), `{"tab":"live","url":"https://a.test","records":[{"at":1,"met":true,"snippet":"Welcome"}]}`)
	r = c.Call("browser_watch", j(`{"watchId":%q,"cursor":%v,"waitMs":5000}`, id, r.Get("cursor")))
	contains(t, r.Text, "Welcome")
}
