package catalog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUploadPathsAreCheckedAndCanonical(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.txt")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	// The browser reads exactly the regular file that was checked.
	if got, err := CanonicalUploadPath("upload", link); err != nil || got != file {
		t.Fatalf("canonical %q, %v", got, err)
	}
	for path, want := range map[string]string{
		"a.txt":                       "path must be absolute",
		dir:                           "not a regular file",
		filepath.Join(dir, "missing"): "cannot open",
	} {
		if _, err := CanonicalUploadPath("upload", path); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want %q", path, err, want)
		}
	}
}

func TestResolveAcceptsPublishedAndLegacyDottedNames(t *testing.T) {
	for _, tool := range Tools() {
		if got, ok := Resolve(tool.Name); !ok || got != tool.Name {
			t.Errorf("Resolve(%q) = %q, %v", tool.Name, got, ok)
		}
	}
	if len(legacyNames) != 14 {
		t.Errorf("legacyNames has %d entries, want the 14 dotted names of 2.4.1", len(legacyNames))
	}
	for legacy, current := range legacyNames {
		if !known[current] {
			t.Errorf("legacy name %q maps to unpublished %q", legacy, current)
		}
		if got, ok := Resolve(legacy); !ok || got != current {
			t.Errorf("Resolve(%q) = %q, %v; want %q", legacy, got, ok, current)
		}
	}
	// Only names 2.4.1 published resolve; other dotted spellings do not.
	for _, name := range []string{"tabs.context", "browser.batch_flow", "onepassword.find.logins", "browser.flow.start", "no_such_tool"} {
		if got, ok := Resolve(name); ok {
			t.Errorf("Resolve(%q) = %q, want unknown", name, got)
		}
	}
}
