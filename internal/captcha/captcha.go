// Package captcha shows an image CAPTCHA to the person at this machine through
// a command they configured, and returns what they typed. bro never solves one.
package captcha

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

// PathPlaceholder in the command is replaced by the image file's path. A
// command without it reads the image from stdin.
const PathPlaceholder = "{image}"

// PromptTimeout leaves room for the capture and fill around the prompt within
// the 120 s bro's Pi adapter allows a tool call.
const PromptTimeout = 100 * time.Second

// CheckCommand reports whether the captchaCommand setting can be run. The path
// must be absolute because a background service's PATH is not the user's.
func CheckCommand(command []string) error {
	if len(command) == 0 {
		return errors.New(`no CAPTCHA prompt is configured. Ask the user to set "captchaCommand" in ~/.bro/settings.json, for example ["/path/to/tool"] to receive the image on stdin or ["/path/to/tool", "{image}"] to receive its path. Do not solve the CAPTCHA yourself`)
	}
	if !filepath.IsAbs(command[0]) {
		return fmt.Errorf("captchaCommand in ~/.bro/settings.json must start with an absolute path, got %q", command[0])
	}
	return nil
}

// Ask runs a checked command with the PNG image and returns the answer the
// user typed: its stdout, trimmed. The command ends with ctx.
func Ask(ctx context.Context, command []string, png []byte) (answer string, err error) {
	ctx, cancel := context.WithTimeout(ctx, PromptTimeout)
	defer cancel()
	args := append([]string{}, command[1:]...)
	var stdin *bytes.Reader
	if strings.Contains(strings.Join(args, "\x00"), PathPlaceholder) {
		path, writeErr := writeImage(png)
		if writeErr != nil {
			return "", fmt.Errorf("write the CAPTCHA image: %w", writeErr)
		}
		defer func() { err = errors.Join(err, os.Remove(path)) }()
		for i := range args {
			args[i] = strings.ReplaceAll(args[i], PathPlaceholder, path)
		}
	} else {
		stdin = bytes.NewReader(png)
	}
	cmd := exec.CommandContext(ctx, command[0], args...)
	if stdin != nil {
		cmd.Stdin = stdin
	}
	// A child of the command that keeps its pipes open must not hold the call.
	cmd.WaitDelay = time.Second
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	var exit *exec.ExitError
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return "", fmt.Errorf("the user did not answer the CAPTCHA within %s; ask them before showing it again", PromptTimeout)
	case ctx.Err() != nil:
		return "", ctx.Err()
	case errors.As(runErr, &exit):
		return "", fmt.Errorf("the CAPTCHA prompt was cancelled or failed (%s)%s; ask the user before showing it again", exit, detail(stderr.String()))
	case runErr != nil:
		return "", fmt.Errorf("run captchaCommand: %w", runErr)
	}
	answer = strings.TrimSpace(stdout.String())
	if answer == "" {
		return "", errors.New("the user left the CAPTCHA answer empty; ask them before showing it again")
	}
	if strings.ContainsFunc(answer, unicode.IsControl) {
		return "", errors.New("captchaCommand must print only the answer, on one line")
	}
	return answer, nil
}

func detail(stderr string) string {
	r := []rune(strings.TrimSpace(stderr))
	if len(r) == 0 {
		return ""
	}
	return ": " + string(r[:min(len(r), 300)])
}

// writeImage creates a file only this user can read.
func writeImage(png []byte) (string, error) {
	f, err := os.CreateTemp("", "bro-captcha-*.png")
	if err != nil {
		return "", err
	}
	_, err = f.Write(png)
	if err = errors.Join(err, f.Close()); err != nil {
		return "", errors.Join(err, os.Remove(f.Name()))
	}
	return f.Name(), nil
}
