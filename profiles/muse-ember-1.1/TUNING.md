# Tuning log: muse-ember-1.1

Made from `muse-ember` (`muse-ember-1.0`) with `muse-ember-1.1`, medium thinking, using `catalogBase: "muse-ember-1.0"` until pi-ai adds 1.1 to its catalog.

## Baseline vs `muse-ember` (2026-12-08)

Head-to-head on the same day, three passes for `cases`, `holdout`, and `memory`, two passes for a 6-case scratch relay/direct probe (4 long `<worker-report>` relays + 2 direct questions).

| Suite | `muse-ember` (1.0) | `muse-ember-1.1` |
|---|---|---|
| `cases` (3x = 57) | 55/57, median 4.6s (p90 14.1s, max 47.4s), voice 4.7/5 | **57/57**, median **3.4s** (p90 10.6s, max 16.0s), voice **4.9/5** |
| `holdout` (3x = 24) | 24/24, median 4.4s (p90 7.9s, max 22.2s), voice 5.0/5 | **24/24**, median **2.8s** (p90 6.2s, max 7.5s), voice **5.0/5** |
| `evals:memory` (3x = 24) | 24/24 | **24/24** |
| Relay + direct probe (2x = 12) | 12/12, median 5.4s, voice 5.0/5, relay med 56w, direct med 73w | **12/12**, median **3.9s**, voice **5.0/5**, relay med **53w**, direct med **58w** |

Notes:
- Zero prompt/tool tuning needed out of the box (105/105 across the three built-in suites, plus 12/12 on the relay/direct probe).
- `muse-ember` 1.0 failed `musing` 2/3 times by spuriously calling `remember`; 1.1 passed 3/3 and offered a concrete take grounded in notes rather than just asking a clarifying question.
- Tool loops and tail latency dropped sharply (e.g., `voice-ramble` had an 18-call follow-up retry loop taking 47.4s on 1.0 vs 4–6 calls / 9–12s on 1.1).
- Style rules from `muse-ember/voice.md` held identically on relays and direct replies (0/12 sentence case, 0/12 `catch:`/`caveat:` labels, 0/12 either/or closes).
- One minor blip to watch: on `h-disk` pass 2, 1.1 called `start_job(bg)` correctly but wrote a confused ack ("Just sitting and waiting for a prompt — no checks or lookups are running yet.").
