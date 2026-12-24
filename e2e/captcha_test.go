package e2e

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const captchaPNG = "png-bytes\x00\xff"

// captchaTarget starts bro, sets captchaCommand and opens a target.
func captchaTarget(t *testing.T, command ...string) (*Server, *Ext, *Client) {
	t.Helper()
	s := startServer(t)
	// Written after the start: the setting applies without a restart.
	data, err := json.Marshal(map[string]any{"token": testToken, "captchaCommand": command})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.Home, ".bro", "settings.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	ext := s.connectExt(t, "a")
	c := s.client(t)
	openBlank(t, c, ext)
	return s, ext, c
}

func startCaptcha(ext *Ext, c *Client) *Pending {
	p := c.Start("browser_captcha", j(`{"imageRefId":"kqx1","inputRefId":"kqx2"}`))
	call := ext.NextTool("capture_element")
	equalJSON(ext.t, call.Args, `{"refId":"kqx1"}`)
	ext.ReplyResult(call, map[string]any{"content": []any{map[string]any{
		"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString([]byte(captchaPNG))}}})
	return p
}

func TestCaptchaFillsWhatTheUserTyped(t *testing.T) {
	for name, input := range map[string][]string{
		"stdin": {`cat > "$0"; echo ' x7Kq '`},
		"path":  {`cp "$1" "$0"; echo "$1" > "$0.path"; echo x7Kq`, "{image}"},
	} {
		t.Run(name, func(t *testing.T) {
			seen := filepath.Join(t.TempDir(), "seen")
			command := append([]string{"/bin/sh", "-c", input[0], seen}, input[1:]...)
			_, ext, c := captchaTarget(t, command...)
			p := startCaptcha(ext, c)
			fill := ext.NextTool("act_element")
			equalJSON(t, fill.Args, `{"action":"fill","refId":"kqx2","value":"x7Kq"}`)
			ext.Reply(fill, `{"refId":"kqx2"}`)
			r := p.Wait()
			if r.IsError {
				t.Fatalf("captcha failed: %s", r.Text)
			}
			contains(t, r.Text, "filled kqx2")
			structured, err := json.Marshal(r.Structured)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(r.Text+string(structured), "x7Kq") {
				t.Fatalf("the answer is in the result: %s %s", r.Text, structured)
			}
			if got, err := os.ReadFile(seen); err != nil || string(got) != captchaPNG {
				t.Fatalf("the command saw %q, %v", got, err)
			}
			if name == "path" {
				path, err := os.ReadFile(seen + ".path")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(strings.TrimSpace(string(path))); !os.IsNotExist(err) {
					t.Fatalf("the image file was left behind: %v", err)
				}
			}
			ext.Quiet()
		})
	}
}

func TestCaptchaWithoutAnAnswerFillsNothing(t *testing.T) {
	for name, tc := range map[string]struct{ script, want string }{
		"cancelled": {`echo closed >&2; exit 1`, "cancelled or failed (exit status 1): closed"},
		"empty":     {`echo`, "left the CAPTCHA answer empty"},
		"chatty":    {`echo Answer:; echo x7Kq`, "only the answer"},
	} {
		t.Run(name, func(t *testing.T) {
			_, ext, c := captchaTarget(t, "/bin/sh", "-c", tc.script)
			isErrorWith(t, startCaptcha(ext, c).Wait(), tc.want)
			ext.Quiet()
		})
	}
}

func TestCaptchaPromptEndsWithItsRequest(t *testing.T) {
	started := filepath.Join(t.TempDir(), "started")
	s, ext, c := captchaTarget(t, "/bin/sh", "-c", `: > "$0"; exec sleep 60`, started)
	p := startCaptcha(ext, c)
	for deadline := time.Now().Add(callWait); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the prompt never started")
		}
	}
	p.Cancel()
	// Logged once the handler returned, which waits for the command to end.
	s.waitLog(t, "request cancelled")
	ext.Quiet()
}

func TestCaptchaNeedsAConfiguredCommand(t *testing.T) {
	for name, tc := range map[string]struct {
		command []string
		want    string
	}{
		"unset":    {nil, "no CAPTCHA prompt is configured"},
		"relative": {[]string{"prompt"}, "absolute path"},
	} {
		t.Run(name, func(t *testing.T) {
			_, ext, c := captchaTarget(t, tc.command...)
			isErrorWith(t, c.Call("browser_captcha", j(`{"imageRefId":"kqx1","inputRefId":"kqx2"}`)), tc.want)
			ext.Quiet()
		})
	}
}
