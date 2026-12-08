#!/usr/bin/env bash
# Run an agent-lab experiment on another Mac so agents and browsers do not load
# this one, then copy its results back.
#
#   scripts/agent-lab/remote.sh <local-out-dir> --extension bin/lab/x/ext --bro bin/lab/x/bro ...
#
# Takes lab.mjs arguments without --out. bin/lab and the lab scripts are
# mirrored; build variants into bin/lab first. A Codex token is minted here,
# where the pool secret lives, and sent over ssh stdin, never as an argument.
# The remote host needs its own `claude auth login` for claude agents.
set -euo pipefail

host="${BRO_REMOTE:-mini}"
dir="${BRO_REMOTE_DIR:-dev/bro-lab}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
[ $# -gt 1 ] || { sed -n '2,10p' "$0"; exit 2; }
out="$1"; shift
name="$(basename "$out")"

ssh "$host" mkdir -p "$dir/scripts" "$dir/bin"
rsync -a --delete "$repo/scripts/agent-lab/" "$host:$dir/scripts/agent-lab/"
rsync -a --delete "$repo/bin/lab/" "$host:$dir/bin/lab/"

auth='{}'
case " $* " in *codex*) auth="$(node "$repo/scripts/agent-lab/lab.mjs" --mint-codex-auth)" ;; esac

printf -v args '%q ' "$@"
remote="cd ~/$dir && rm -rf out/$name && IFS= read -r BRO_LAB_CODEX_AUTH && export BRO_LAB_CODEX_AUTH && node scripts/agent-lab/lab.mjs $args--out out/$name"
status=0
printf '%s\n' "$auth" | ssh "$host" bash -lc "$(printf '%q' "$remote")" || status=$?
mkdir -p "$out"
rsync -a --exclude chrome-profile/ --exclude codex-home/ "$host:$dir/out/$name/" "$out/"
exit "$status"
