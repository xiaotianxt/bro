package e2e

import (
	"strings"
	"testing"
)

// The call shapes agents reached for in scripts/agent-lab runs. Each one used
// to fail or mislead; these pin how the server answers them.

func TestNameWithoutRoleForwardsTheNameAlone(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	target := openBlank(t, c, ext)

	p := c.Start("browser.click", j(`{"targetId":%q,"name":"Fix record"}`, target))
	click := ext.NextTool("act_element")
	equalJSON(t, click.Args, `{"name":"Fix record","action":"click"}`)
	ext.Reply(click, `{"refId":"kqx3","changes":{"settledMs":300,"quiet":true}}`)
	if r := p.Wait(); r.IsError || !strings.Contains(r.Text, `clicked kqx3 ("Fix record")`) {
		t.Fatalf("name-only click: %+v", r)
	}
}

func TestPopupBecomesATargetAndClosingItsTabDropsIt(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	opener := openBlank(t, c, ext)

	p := c.Start("browser.click", j(`{"targetId":%q,"refId":"kqx5"}`, opener))
	ext.Reply(ext.NextTool("act_element"), `{"refId":"kqx5","changes":{"settledMs":300,"quiet":true,"popups":[{"tabId":77,"url":"https://popup.test/edit"}]}}`)
	r := p.Wait()
	popup := r.Str("results", 0, "changes", "popups", 0, "targetId")
	if popup == "" || !strings.Contains(r.Text, "opened popup "+popup) {
		t.Fatalf("popup not reported as a target: %s %v", r.Text, r.Structured)
	}

	// The popup's first act settles it like an opened tab; then its Save closes
	// the tab, and the step after it cannot run.
	p = c.Start("browser.act", j(`{"targetId":%q,"steps":[{"type":"click","name":"Save"},{"type":"click","name":"Done"}]}`, popup))
	ready := ext.NextTool("extract_page")
	equalJSON(t, tabID(ready), `77`)
	ext.ReplyResult(ready, snapshot(readablePage))
	save := ext.NextTool("act_element")
	equalJSON(t, tabID(save), `77`)
	ext.Reply(save, `{"refId":"kqx9","changes":{"settledMs":0,"quiet":true,"tabClosed":true}}`)
	r = p.Wait()
	equalJSON(t, r.Get("closed"), `true`)
	equalJSON(t, r.Get("stoppedAt"), `1`)
	equalJSON(t, r.Get("results", 1, "error"), `"the page closed its tab before this step"`)
	if !strings.Contains(r.Text, "the page closed its tab") || !strings.Contains(r.Text, "closed "+popup) {
		t.Fatalf("rendered act:\n%s", r.Text)
	}
	ext.Quiet()

	// Nothing is left to close, and the session default is still the opener.
	isErrorWith(t, c.Call("browser.close", j(`{"targetId":%q}`, popup)), "unknown flow session: "+popup)
	p = c.Start("browser.observe", j(`{}`))
	read := ext.NextTool("read_page")
	equalJSON(t, tabID(read), `42`)
	ext.Reply(read, "Frames: 1")
	p.Wait()
}

func TestCloseDefaultsToTheLastTargetAndClearsIt(t *testing.T) {
	s := startServer(t)
	ext := s.connectExt(t, "a")
	c := s.client(t)
	openBlank(t, c, ext)

	// No steps with close:true is a close.
	isErrorWith(t, c.Call("browser.act", j(`{"steps":[]}`)), "act requires 1–32 ordered steps, or none with close:true")
	p := c.Start("browser.act", j(`{"steps":[],"close":true}`))
	ext.Reply(ext.NextTool("tabs_close"), "closed")
	equalJSON(t, p.Wait().Get("closed"), `true`)

	second := openBlank(t, c, ext)
	p = c.Start("browser.close", j(`{}`))
	call := ext.NextTool("tabs_close")
	equalJSON(t, call.Args["tabId"], `42`)
	ext.Reply(call, "closed")
	r := p.Wait()
	equalJSON(t, r.Get("targetId"), `"`+second+`"`)
	equalJSON(t, r.Get("closed"), `true`)
	isErrorWith(t, c.Call("browser.close", j(`{}`)), "no open target")
	ext.Quiet()
}

func TestNumericTargetIdPointsToAttach(t *testing.T) {
	s := startServer(t)
	s.connectExt(t, "a")
	c := s.client(t)
	isErrorWith(t, c.Call("browser.observe", j(`{"targetId":"123"}`)), "call browser.attach {tabId: 123}")
}
