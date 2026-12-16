#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
exec env -i HOME="$HOME" PATH="$PATH" \
  PCLAW_HOME="$HOME/.local/state/pclaw-gemini-trial" \
  PCLAW_MODEL_CHOICE="$PWD/profiles/gemini-4-hydrogen/trial.json" \
  node src/gemini-trial.ts
