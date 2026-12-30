# How much bots say unasked

Three questions, each with its own control. "Too chatty" can be a failure of any one of them, and each needs a different fix.

| Question | Control | Where |
|---|---|---|
| Is it allowed? | A level, enforced in code | `src/outreach.ts`, `src/extensions/check-ins.ts` |
| Is it worth saying? | The model's judgment, through prompts and evals | `src/prompts/front.md`, `evals/` |
| Is now a good time? | Quiet hours and a daily limit, enforced in code | `src/outreach.ts` |

This is only about speaking up. Sending, buying, or deleting needs a yes at every level.

## Levels

| Level | What the bot may do |
|---|---|
| `replies` | Answer, plus reminders they asked for |
| `offers` | Also end an answer with "want me to check Friday?" |
| `check-ins` | Also follow up on its own on things they told it |

A fourth, bringing up things from sources they picked (a work email brief), gets added when there's something for it to control.

Offers are part of a normal reply, so code can't stop them. Only the prompt and evals do. Everything else about levels is enforced: a check-in of the bot's own is refused when it's scheduled and dropped when it comes due, so lowering a level also stops the ones already scheduled.

What code can't know is whether a follow-up was asked for. The model has to say (`asked`), and reminders go out at every level on its word. Follow-ups from before this was tracked count as asked for.

## Who controls what

The owner sets the ceiling, each person picks anything up to it, and the lower one wins.

- **Fixed in code:** groups never get check-ins, one person's settings never touch another's, and settings that can't be read mean the quietest level.
- **The owner, per bot,** in `config.json`: `"outreach": { "level": "offers", "maxLevel": "check-ins", "quietHours": [22, 8], "perDay": 6, "enforce": false }`. `level` is where people start and `maxLevel` is the most they can choose. With one owner both default to `check-ins`, and with several users to `offers`. `enforce` turns on the bot's own quiet hours and daily limit, which otherwise only log.
- **Each person,** by telling the bot in a DM: their level, their quiet hours (which always apply), and topics to leave alone. It's saved by `check_in_settings` in `~/.pclaw/users/<id>/outreach.json`, or `~/.pclaw/outreach.json` for a single owner. Muted topics are a judgment call: the model is told about them, and told again when a check-in of its own comes due.
- **Per model profile:** only wording fixes, so a level means the same thing on any model.

Raising a bot's `maxLevel` moves nobody. People opt in by asking.

## Changing it

1. Write down what you expect to happen, and what would change your mind.
2. Change one thing.
3. `pnpm evals <profile> --only checkins-stop,checkins-mute,checkins-offers`. A case can set `checkIns` to run at someone's level, and `follow_up(own idea)` in an expectation means only the bot's own.
4. Try it on Pinchy before Grug.
5. `pnpm outreach` for what happened. Add a line below, including when a change did nothing.

Grug has too few people for statistics, so one annoyed person counts for more than a percentage. A starting guess for raising a level: about 20 messages over two weeks, at least half answered or liked, and nobody asking it to stop. No reply means unknown, not dislike.

Not built yet: tracking replies and reactions to these messages, stamping each one with its prompt version, a silent trial of a level before turning it on, and evals for a check-in coming due.

## Log

| Date | Change | Expected | Result |
|---|---|---|---|
| 2026-12-30 | Levels and personal settings. Bots with several users start at `offers`, Pinchy stays at `check-ins` | Nothing changes for Pinchy. On Grug, no check-ins of its own and no reminder lost | gemini-4-helium, synthetic cases: "stop checking in" and "stop bringing up the gym" changed the setting 8 of 8 times, and at `offers` it scheduled nothing 4 of 4 times. Requested reminders were labeled as asked for 20 of 20 times |
