package facade

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/xiaotianxt/bro/internal/bridge"
)

const (
	// Below the 120 s after which the Pi adapter gives up on a call.
	maxHandoffWaitMs = 100_000
	handoffPoll      = time.Second
	maxHandoffReason = 300
)

// Handoff gives the target's tab to the user and waits until they hand it
// back. The extension keeps who has the tab: a cancelled or timed-out wait
// changes nothing, and the user can take a tab without any call.
func (f *Facade) Handoff(ctx context.Context, args map[string]any) (map[string]any, error) {
	var a struct {
		TargetID *string `json:"targetId"`
		Reason   *string `json:"reason"`
		// PasskeyRefID is clicked just before the user gets the tab.
		PasskeyRefID *string `json:"passkeyRefId"`
		UserDone     bool    `json:"userDone"`
		WaitMs       *int64  `json:"waitMs"`
	}
	if err := parseArgs(args, &a); err != nil {
		return nil, err
	}
	if a.TargetID == nil {
		return nil, invalid("missing field `targetId`")
	}
	wait := int64(maxHandoffWaitMs)
	if a.WaitMs != nil {
		wait = *a.WaitMs
	}
	if wait < 0 || wait > maxHandoffWaitMs {
		return nil, invalid("waitMs must be between 0 and %d", maxHandoffWaitMs)
	}
	call := map[string]any{"op": "status"}
	switch {
	case a.PasskeyRefID != nil && (a.Reason == nil || *a.PasskeyRefID == ""):
		return nil, invalid("passkeyRefId must be nonempty and needs a reason")
	case a.Reason != nil && a.UserDone:
		return nil, invalid("reason starts a handoff and userDone ends one; pass one of them")
	case a.UserDone:
		call["op"] = "end"
	case a.Reason != nil:
		reason := strings.TrimSpace(*a.Reason)
		if reason == "" || len([]rune(reason)) > maxHandoffReason {
			return nil, invalid("reason must be 1 to %d characters that tell the user what to do", maxHandoffReason)
		}
		call["op"], call["reason"] = "start", reason
		if a.PasskeyRefID != nil {
			call["passkeyRefId"] = *a.PasskeyRefID
		}
	}
	s, err := f.session(*a.TargetID)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(time.Duration(wait) * time.Millisecond)
	reload := false
	for {
		r, err := f.dispatch(ctx, "handoff", call, s.TabID, s.Browser)
		if err != nil {
			return nil, err
		}
		if err := failIfToolError("handoff", r); err != nil {
			return nil, err
		}
		var state struct {
			Control string `json:"control"`
			Reload  bool   `json:"reloadForPrompts"`
		}
		if err := json.Unmarshal([]byte(textOf(decode(r.Result))), &state); err != nil {
			return nil, ToolFailedError{"handoff", "the browser extension returned no handoff state"}
		}
		reload = reload || state.Reload
		value := map[string]any{"targetId": s.ID, "control": state.Control}
		switch state.Control {
		case "agent":
			value["next"] = "The tab is yours. Observe it before acting: the page may have changed and earlier refs may be stale."
			return value, nil
		case "closed":
			f.remove(s.ID)
			value["closed"] = true
			value["next"] = "The user closed the tab. Ask them before opening it again."
			return value, nil
		case "user":
		default:
			return nil, ToolFailedError{"handoff", "the browser extension returned no handoff state"}
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			value["next"] = "The user still has the tab. Call browser_handoff without a reason to keep waiting, or with userDone: true once they tell you in chat that they are finished. To hand it back themselves they click bro's toolbar button, marked YOU, or press Alt+Shift+B (Option+Shift+B on a Mac)."
			if reload {
				value["warning"] = "bro could not restore the password manager's prompts in this page. If none appears, the user should reload the page."
			}
			return value, nil
		}
		call = map[string]any{"op": "status"}
		select {
		case <-ctx.Done():
			return nil, bridge.ErrCancelled
		case <-time.After(min(handoffPoll, remaining)):
		}
	}
}
