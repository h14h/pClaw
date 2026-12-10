#!/usr/bin/env bash
# Deploy pclaw to grug-host, where Grug's production bot runs (pclaw-grug.service), from git.
#
# Usage:
#   ./scripts/deploy-grug-host.sh [rev]        (default: origin/main)
#
# The host's ~/pclaw is a git checkout of a commit on origin/main, pushed over SSH into ~/pclaw.git on the host, so
# what runs there is always a commit you can name. Local changes on the host (say, a prompt edited from Grug's
# dashboard) stop the deploy instead of being overwritten: commit them to the repo first.
#
# Environment overrides:
#   GRUG_HOST   SSH host (default: grug-host.exe.xyz)

set -euo pipefail

HOST="${GRUG_HOST:-grug-host.exe.xyz}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

git fetch -q origin
REV="$(git rev-parse "${1:-origin/main}^{commit}")"
if ! git merge-base --is-ancestor "$REV" origin/main; then
  echo "$REV isn't on origin/main. Push it first." >&2
  exit 1
fi

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15)
echo "==> Pushing $(git log -1 --format='%h %s' "$REV") to $HOST"
ssh "${SSH_OPTS[@]}" "$HOST" 'test -d "$HOME/pclaw.git" || git init -q --bare "$HOME/pclaw.git"'
git push -q --force "ssh://$HOST/~/pclaw.git" "$REV:refs/heads/main"

echo "==> Checking out, installing, building the dashboard"
ssh "${SSH_OPTS[@]}" "$HOST" "REV=$REV bash -s" <<'REMOTE'
set -euo pipefail
cd "$HOME/pclaw"
if [ ! -d .git ]; then
  # First deploy from git: adopt the copied folder at the commit it was copied from, so any local edit shows up below.
  git init -q -b main
  git remote add origin "$HOME/pclaw.git"
  git fetch -q origin
  git reset -q "$(cat .deployed-rev)"
fi
git fetch -q origin
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "grug-host has local changes. Commit them to the repo, then deploy again:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi
git reset -q --hard "$REV"
leftovers="$(git clean -nd)"
if [ -n "$leftovers" ]; then
  echo "    Untracked files git leaves in place (not part of $REV):"
  echo "$leftovers" | sed 's/^Would remove /      /'
fi
pnpm install --frozen-lockfile --reporter=silent
pnpm --filter pclaw-web build >/dev/null
echo "$REV" > .deployed-rev
REMOTE

echo "==> Restarting pclaw-grug"
ssh "${SSH_OPTS[@]}" "$HOST" 'set -e
since="$(date "+%F %T")"
sudo systemctl restart pclaw-grug
# Wait (up to a minute) for this start to log that its dashboard is up.
timeout 60 journalctl -u pclaw-grug --since "$since" -f --no-pager -q | grep -m1 -q "dashboard on" || true
systemctl is-active pclaw-grug
journalctl -u pclaw-grug --since "$since" --no-pager -q | tail -n 6'
echo "==> grug-host runs $(git log -1 --format='%h %s' "$REV")"
