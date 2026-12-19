# Trying Gemini in the terminal

Run `pnpm trial:gemini` on the Linux trial host. This opens a separate conversation with Helium. Try sending this message.

> Delegate a quick check to a worker named folders. A fictional shop packs six blue folders and four green folders. Ask for the total using only these numbers, without tools. Tell me what the worker reports.

Wait for the result, then ask the same worker how many remain after removing the green folders. Expect ten, then six. A line containing `decide message guided gemini` confirms Decision 2 answered. A line with `fallback` means Helium supplied the hint instead. A worker that finishes successfully saves its Antigravity conversation ID for follow-ups. Press Ctrl-D at the prompt to exit.

## Scope

- The trial uses the model choices in [trial.json](../profiles/gemini-4-helium/trial.json). The shared bot configuration stays unchanged. Discord, Telegram, publishing and T3 jobs stay off.
- Helium uses the existing Ember 1.1 voice as its starting point. The trial requests hints on each message and has no holdout group. It is for integration checks, not comparative evaluation.
- Each Neon job runs the official Antigravity CLI with its own conversation. Workers share the trial workspace. They use Antigravity’s search and a read-only `pclaw/read_page` MCP tool. Only that tool gets automatic approval. The CLI retains its terminal sandbox. This setup is for one account holder.
- The private trial directory is `~/.local/state/pclaw-gemini-trial`. It contains the API key in `gemini.key` (mode 0600), chat history, decision logs, notes, workspace and a separate Antigravity home. The launcher mounts the trial home for Antigravity and its workspace separately from the API key and the coding account. Keep test inputs synthetic until the billing account and data settings have been verified.
- Check the isolated login with `scripts/trial-agy.sh login --status` and its quota with `scripts/trial-agy.sh usage`. To reconnect, use `scripts/trial-agy.sh login --no-browser`. The wrapper requires Linux, Bubblewrap and the official `agy` executable on PATH.
- Chat and decisions use the Gemini API. Check credits and charges on the linked Cloud Billing account. The trial does not enforce a dollar cap.

## Checking source access

Ask Helium to delegate a lookup of Node.js 24 in the official Node.js release schedule on GitHub. Ask for the codename, LTS start date, end date and exact source URL. Compare the answer with the [official schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json).

Antigravity [restricts networking in terminal commands](https://antigravity.google/docs/sandbox/). An error resolving a hostname from shell commands can occur even when search works. The trial mounts its own read-only MCP configuration inside the launcher. The page reader accepts public HTTPS domains on port 443, checks and pins an IPv4 address for every hop, and returns text, JSON or XML up to 2 MiB in 8,000-character windows. It has no logged-in browser, cookies or JavaScript rendering. It cannot read private sites or hosts that only have IPv6.

## Running the bots

Both hosts read [the shared selection](../profiles/active.json). Store the Gemini project key in `$PCLAW_HOME/gemini.key` with mode 0600 on each bot host. It supplies Helium, Decision 2 and SSH workers. Keep it out of VM files, worker environments and the shared Pi login. Existing worker sessions retain their original provider for follow-ups.

Pinchy runs local Neon workers using the dedicated Antigravity login described above. The launcher mounts the worker directory, read-only inbox and configured skills. The terminal keeps its network restrictions. The trial and Pinchy share the dedicated Pro login and its quota.

Grug runs Neon through the dedicated Antigravity CLI login on `grug-host` (`scripts/trial-agy.sh login --no-browser`) when signed in, bridging `bash`, `read_page`, `search`, and `view_image` over a per-run Unix socket MCP server to each person's isolated SSH VM while denying local shell/file tools inside the container. If the dedicated Antigravity login is not present on `grug-host`, SSH workers fall back to the paid Gemini API. Keep all credentials off user VMs.

## Live worker controls

Send a correction while a worker is busy to change its current task. To keep the first deliverable intact, explicitly ask for a follow-up after it finishes. Both paths keep the same worker session. A stop cancels the run and its pending updates.

Pinchy interrupts the Antigravity CLI and resumes the same conversation with the correction. Grug cancels the in-flight model request and sends the correction with the saved history. Both let an active tool finish before redirecting. A correction cannot undo an action already taken.

The dashboard and progress messages use the same live transcript. It includes briefs, corrections, public replies, tool calls and results. Model reasoning, signatures and image bytes stay out of the transcript. The per-user session directory also holds private state for resuming the job after a service restart.
