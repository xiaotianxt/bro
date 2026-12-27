package facade

import (
	"context"
	"encoding/json"
)

const (
	defaultMicrophoneMinutes = 60
	maxMicrophoneMinutes     = 240
)

// Microphone lets the target's site use the microphone for a bounded time, or
// ends that. The extension keeps the grant and its expiry.
func (f *Facade) Microphone(ctx context.Context, args map[string]any) (map[string]any, error) {
	var a struct {
		TargetID        *string `json:"targetId"`
		Allow           *bool   `json:"allow"`
		DurationMinutes *int64  `json:"durationMinutes"`
	}
	if err := parseArgs(args, &a); err != nil {
		return nil, err
	}
	if a.TargetID == nil || a.Allow == nil {
		return nil, invalid("targetId and allow are required")
	}
	minutes := int64(defaultMicrophoneMinutes)
	if a.DurationMinutes != nil {
		minutes = *a.DurationMinutes
	}
	if minutes < 1 || minutes > maxMicrophoneMinutes {
		return nil, invalid("durationMinutes must be between 1 and %d", maxMicrophoneMinutes)
	}
	// Settled, so the tab's address is the site's and not a pending navigation.
	s, err := f.settled(ctx, *a.TargetID)
	if err != nil {
		return nil, err
	}
	const tool = "microphone_access"
	r, err := f.dispatch(ctx, tool, map[string]any{"allow": *a.Allow, "durationSeconds": minutes * 60}, s.TabID, s.Browser)
	if err != nil {
		return nil, err
	}
	if err := failIfToolError(tool, r); err != nil {
		return nil, err
	}
	text, _ := extractText(decode(r.Result))
	var value map[string]any
	if err := json.Unmarshal([]byte(text), &value); err != nil || value == nil {
		return nil, ToolFailedError{tool, "the browser extension returned no microphone state"}
	}
	value["targetId"] = s.ID
	return value, nil
}
