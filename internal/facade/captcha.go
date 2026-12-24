package facade

import (
	"context"
	"encoding/base64"
	"encoding/json"

	"github.com/xiaotianxt/bro/internal/bridge"
	"github.com/xiaotianxt/bro/internal/captcha"
	"github.com/xiaotianxt/bro/internal/settings"
)

// Captcha shows an image CAPTCHA to the user and fills the answer they type.
// The answer stays out of the result, and nothing is submitted.
func (f *Facade) Captcha(ctx context.Context, args map[string]any) (map[string]any, error) {
	var a struct {
		TargetID   *string `json:"targetId"`
		ImageRefID string  `json:"imageRefId"`
		InputRefID string  `json:"inputRefId"`
	}
	if err := parseArgs(args, &a); err != nil {
		return nil, err
	}
	if a.TargetID == nil || a.ImageRefID == "" || a.InputRefID == "" {
		return nil, invalid("targetId, imageRefId and inputRefId are required")
	}
	// Read per call, so configuring the command needs no server restart.
	config, err := settings.Load()
	if err != nil {
		return nil, err
	}
	if err := captcha.CheckCommand(config.CaptchaCommand); err != nil {
		return nil, err
	}
	s, err := f.settled(ctx, *a.TargetID)
	if err != nil {
		return nil, err
	}
	image, err := f.captureElement(ctx, s, a.ImageRefID)
	if err != nil {
		return nil, err
	}
	answer, err := captcha.Ask(ctx, config.CaptchaCommand, image)
	if ctx.Err() != nil {
		return nil, bridge.ErrCancelled
	}
	if err != nil {
		return nil, err
	}
	return f.actSteps(ctx, s, []step{{kind: stepRef, refID: a.InputRefID, action: refAction{kind: actFill, value: answer}}})
}

// captureElement returns a PNG of what the element shows on the page.
func (f *Facade) captureElement(ctx context.Context, s session, refID string) ([]byte, error) {
	r, err := f.dispatch(ctx, "capture_element", map[string]any{"refId": refID}, s.TabID, s.Browser)
	if err != nil {
		return nil, err
	}
	if err := failIfToolError("capture_element", r); err != nil {
		return nil, err
	}
	var result struct {
		Content []struct {
			Type string `json:"type"`
			Data string `json:"data"`
		} `json:"content"`
	}
	if err := json.Unmarshal(r.Result, &result); err != nil || len(result.Content) != 1 || result.Content[0].Type != "image" {
		return nil, ToolFailedError{"capture_element", "the browser extension returned no image"}
	}
	image, err := base64.StdEncoding.DecodeString(result.Content[0].Data)
	if err != nil || len(image) == 0 {
		return nil, ToolFailedError{"capture_element", "the browser extension returned an invalid image"}
	}
	return image, nil
}
