# Image CAPTCHAs

`browser_captcha {imageRefId, inputRefId, targetId?}` has the user answer a
CAPTCHA that asks for the characters in an image:

1. The extension scrolls the image into view and captures only that element as
   a PNG, inside an iframe too. A covered or hidden image is an error.
2. bro runs the user's `captchaCommand` with the image and waits up to 100 s.
3. bro fills the answer into the input, as `browser_fill` would. It does not
   submit, and the result does not contain the answer.

If the page rejects the answer it usually shows a new image: observe again and
call the tool with the new refs. If the page replaced the input while the user
was typing, the fill fails as a stale ref.

Checkbox, slider and image-selection challenges are not supported; the user
completes those in the browser.

## The program

Set `captchaCommand` in `~/.bro/settings.json` to the program and its
arguments. The change applies to the next call, without a restart.

| Setting | How the image arrives |
| --- | --- |
| `["/path/to/prompt"]` | PNG bytes on stdin |
| `["/path/to/prompt", "--file={image}"]` | a file, whose path replaces `{image}` |

- The path must be absolute: a background service does not have your shell's
  `PATH`. No shell is involved.
- Print the answer on stdout as one line and exit 0. Surrounding whitespace is
  removed.
- Exit nonzero when the user cancels. The agent sees the exit status and the
  first 300 characters of stderr, and is told to ask the user before retrying.
- bro kills the program when the 100 s pass or the agent's request is
  cancelled. A wrapper script should `exec` the real program, so that it is the
  one killed.
- The image file is readable only by you and is deleted when the program exits.

Only the settings file can name the program; a tool call cannot.

Some MCP clients stop waiting for a tool sooner than 100 s. Raise that client's
tool timeout if the prompt disappears while you are typing.
