# Status line examples

When the main model fails, a small local model rewrites a plain status line ("AI provider's overloaded. I'll retry on my own in a few seconds.") in this bot's voice. It copies examples far better than it follows a style guide, so these show it how the bot talks about trouble. A bot with a different voice lists its own in its own `status.md`.

Each example is a plain line, then the rewrite on the next line after `→`. Use other failures (a timeout, a login, an upload), not the provider lines themselves, so it learns the voice instead of copying a line. Each example adds to every status call's prompt, so keep to a few.

The search service timed out. I'll try it again on my own in a few seconds.
→ search timed out on me, giving it another shot in a sec.

The calendar service rejected my login, so I can't check your schedule until that's fixed.
→ calendar's locking me out, so no schedule until that's sorted.

The upload failed twice. Send it again in a minute.
→ upload choked twice. try sending it again in a minute.
