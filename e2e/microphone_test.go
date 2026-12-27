package e2e

import "testing"

func TestMicrophoneGrantsTheTargetsSite(t *testing.T) {
	for name, tc := range map[string]struct{ args, sent, reply, want string }{
		"default": {`{"allow":true}`, `{"allow":true,"durationSeconds":3600}`, `{"origin":"https://a.test","microphone":"allowed"}`, "allowed"},
		"timed":   {`{"allow":true,"durationMinutes":5}`, `{"allow":true,"durationSeconds":300}`, `{"origin":"https://a.test","microphone":"allowed"}`, "https://a.test"},
		"end":     {`{"allow":false}`, `{"allow":false,"durationSeconds":3600}`, `{"origin":"https://a.test","microphone":"ended"}`, "ended"},
	} {
		t.Run(name, func(t *testing.T) {
			s := startServer(t)
			ext := s.connectExt(t, "a")
			c := s.client(t)
			openBlank(t, c, ext)
			p := c.Start("browser_microphone", j("%s", tc.args))
			call := ext.NextTool("microphone_access")
			equalJSON(t, call.Args, tc.sent)
			ext.Reply(call, tc.reply)
			r := p.Wait()
			if r.IsError {
				t.Fatalf("microphone failed: %s", r.Text)
			}
			contains(t, r.Text, tc.want)
			ext.Quiet()
		})
	}
}

func TestMicrophoneRejectsBadArgumentsAndReportsRefusals(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	openBlank(t, c, ext)
	isErrorWith(t, c.Call("browser_microphone", j(`{"allow":true,"durationMinutes":241}`)), "between 1 and 240")
	isErrorWith(t, c.Call("browser_microphone", j(`{}`)), "allow")
	ext.Quiet()
	p := c.Start("browser_microphone", j(`{"allow":true}`))
	ext.ReplyError(ext.NextTool("microphone_access"), "The microphone is blocked for https://a.test")
	isErrorWith(t, p.Wait(), "microphone is blocked")
}

func TestMicrophoneTargetBecomesTheDefault(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	first := openBlank(t, c, ext)
	p := c.Start("browser_open", j(`{"url":"about:blank","observe":false}`))
	ext.Reply(ext.NextTool("tabs_create"), "Created tab: 43")
	p.Wait()
	for _, args := range []string{`{"allow":true,"targetId":"` + first + `"}`, `{"allow":false}`} {
		p := c.Start("browser_microphone", j("%s", args))
		call := ext.NextTool("microphone_access")
		if call.TabID == nil || *call.TabID != 42 {
			t.Fatalf("%s went to tab %v, want 42", args, call.TabID)
		}
		ext.Reply(call, `{"microphone":"allowed"}`)
		p.Wait()
	}
}
