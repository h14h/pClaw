#!/bin/bash
# Run the official CLI with a separate home, workspace and process tree. No
# desktop keyring, API key, host project files or coding account are inherited.
set -euo pipefail
umask 077
PATH="$HOME/.local/bin:$PATH"
trial="$HOME/.local/state/pclaw-gemini-trial"
repo=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$trial/agy/.gemini/config" "$trial/work"
work=${PCLAW_AGY_WORK:-"$trial/work"}
mounts=()
if [[ -n ${PCLAW_AGY_VM_SOCK:-} ]]; then
  work_mounts=(--tmpfs /work --chdir /work)
  mcp_mounts=(
    --bind "$PCLAW_AGY_VM_SOCK" /run/pclaw-vm.sock
    --ro-bind "$repo/scripts/trial-vm-mcp.json" "$HOME/.gemini/config/mcp_config.json"
    --ro-bind "$repo/src/agy-vm-mcp.ts" /opt/pclaw/src/agy-vm-mcp.ts
    --setenv PCLAW_VM_SOCK /run/pclaw-vm.sock
  )
else
  work_mounts=(--bind "$work" "$work" --chdir "$work")
  mcp_mounts=(
    --ro-bind "$repo/scripts/trial-mcp.json" "$HOME/.gemini/config/mcp_config.json"
    --ro-bind "$repo/src/agy-reader.ts" /opt/pclaw/src/agy-reader.ts
    --ro-bind "$repo/src/search.ts" /opt/pclaw/src/search.ts
    --ro-bind "$repo/sites/pages/lib/fetch-image.mjs" /opt/pclaw/sites/pages/lib/fetch-image.mjs
  )
  if [[ -n ${PCLAW_AGY_INBOX:-} && -d "$PCLAW_AGY_INBOX" ]]; then
    mounts+=(--ro-bind "$PCLAW_AGY_INBOX" "$PCLAW_AGY_INBOX")
  fi
  if [[ -n ${PCLAW_AGY_GOOGLE_SOCK:-} && -S "$PCLAW_AGY_GOOGLE_SOCK" ]]; then
    mounts+=(--bind "$PCLAW_AGY_GOOGLE_SOCK" /run/pclaw-google.sock --setenv PCLAW_GOOGLE_SOCK /run/pclaw-google.sock)
  fi
  if [[ -n ${PAGES_BRAND:-} ]]; then
    mounts+=(--ro-bind "$repo/sites/pages" /opt/pages --setenv PAGES_BRAND "$PAGES_BRAND"
      --setenv PAGES_WORK_DIR "$work" --setenv PAGES_CODE "$PAGES_CODE"
      --setenv PAGES_SITE_URL "${PAGES_SITE_URL:-}")
  fi
  if [[ -n ${PCLAW_AGY_SKILLS:-} ]]; then
    mapfile -t skills < <(printf '%s' "$PCLAW_AGY_SKILLS")
    for skill in "${skills[@]}"; do
      [[ -d "$skill" ]] && mounts+=(--ro-bind "$skill" "$skill")
    done
  fi
fi
exec bwrap --die-with-parent --unshare-all --share-net --new-session \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc /etc --ro-bind /etc/resolv.conf "$(realpath /etc/resolv.conf)" \
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$(command -v agy)" /opt/agy \
  --bind "$trial/agy" "$HOME" "${work_mounts[@]}" \
  --ro-bind "$(node -p process.execPath)" /opt/pclaw/node \
  "${mcp_mounts[@]}" \
  --symlink /opt/pclaw/node /opt/node --clearenv "${mounts[@]}" --setenv PATH /opt:/opt/pages/path:/usr/bin:/bin --setenv HOME "$HOME" --setenv USER "$(id -un)" \
  --setenv LANG C.UTF-8 --setenv TERM dumb --setenv AGY_CLI_DISABLE_AUTO_UPDATE true \
  -- /opt/agy "$@"
