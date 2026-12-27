//go:build credtest

package credentials

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// fakeOp behaves like op with two accounts signed in: without --account it
// reads only FIRST. Each account's reply is a file; no file means op refuses.
const fakeOp = `#!/bin/sh
dir=$(dirname "$0")
account=FIRST
kind=$1
while [ $# -gt 0 ]; do
  [ "$1" = --account ] && account=$2
  shift
done
[ "$kind" = account ] && exec cat "$dir/accounts"
exec cat "$dir/$account"
`

func login(id, href string) string {
	return `[{"id":"` + id + `","vault":{"id":"v"},"urls":[{"href":"` + href + `"}]}]`
}

func TestFindCoversEveryConfiguredAccount(t *testing.T) {
	const two = `[{"user_uuid":"FIRST"},{"user_uuid":"SECOND"}]`
	here, sibling, other := "https://www.example.com", "https://id.example.com", "https://other.test"
	for _, c := range []struct {
		name       string
		files      map[string]string
		env        string // OP_ACCOUNT
		account    string
		want       []string // itemId@account, in order
		unsearched int
		next       string
		fails      bool
	}{
		{name: "only in the account op does not pick",
			files: map[string]string{"accounts": two, "FIRST": login("a", other), "SECOND": login("b", here)}, want: []string{"b@SECOND"}},
		{name: "in both, exact origin first",
			files: map[string]string{"accounts": two, "FIRST": login("a", sibling), "SECOND": login("b", here)}, want: []string{"b@SECOND", "a@FIRST"}},
		{name: "one account locked",
			files: map[string]string{"accounts": two, "SECOND": login("b", here)}, want: []string{"b@SECOND"}, unsearched: 1},
		{name: "one account locked, no match elsewhere",
			files: map[string]string{"accounts": two, "FIRST": login("a", other)}, unsearched: 1, next: "could not be read"},
		{name: "no match anywhere",
			files: map[string]string{"accounts": two, "FIRST": "[]", "SECOND": "[]"}, next: "No saved website"},
		{name: "every account locked", files: map[string]string{"accounts": two}, fails: true},
		{name: "account requested",
			files: map[string]string{"accounts": two, "FIRST": login("a", here), "SECOND": login("b", here)}, account: "SECOND", want: []string{"b@SECOND"}},
		{name: "account fixed by the environment",
			files: map[string]string{"FIRST": login("a", here)}, env: "FIRST", want: []string{"a@"}},
		{name: "no account listed",
			files: map[string]string{"accounts": "[]", "FIRST": login("a", here)}, want: []string{"a@"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "op")
			if err := os.WriteFile(path, []byte(fakeOp), 0o700); err != nil {
				t.Fatal(err)
			}
			for name, body := range c.files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("BRO_TEST_OP", path)
			t.Setenv("OP_ACCOUNT", c.env)
			t.Setenv("OP_SERVICE_ACCOUNT_TOKEN", "")
			t.Setenv("OP_CONNECT_HOST", "")
			args := map[string]any{"url": here + "/login", "confirmMetadataSearch": true}
			if c.account != "" {
				args["account"] = c.account
			}
			value, err := Find(context.Background(), args)
			if c.fails {
				if err == nil {
					t.Fatalf("no error: %v", value)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			result := value.(map[string]any)
			var got []string
			for _, raw := range result["candidates"].([]any) {
				candidate := raw.(map[string]any)
				account, _ := candidate["account"].(string)
				got = append(got, candidate["itemId"].(string)+"@"+account)
			}
			if !reflect.DeepEqual(got, c.want) {
				t.Errorf("candidates %v, want %v", got, c.want)
			}
			if list, _ := result["accountsNotSearched"].([]any); len(list) != c.unsearched {
				t.Errorf("accountsNotSearched %v, want %d", list, c.unsearched)
			}
			if next, _ := result["next"].(string); !strings.Contains(next, c.next) || (c.next == "") != (next == "") {
				t.Errorf("next %q, want %q", next, c.next)
			}
		})
	}
}
