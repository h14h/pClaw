import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Agent } from "../agent.ts";
import type { Config } from "../config.ts";
import { deliver } from "../delivery.ts";
import { stamp } from "../time.ts";

/** Talk to pclaw in the terminal. Uses its own storage, so it works while the Discord bot runs. */
export async function chatInTerminal(agent: Agent, config: Config, context: Context, guideMessages = false): Promise<void> {
	const conversation = await agent.conversationFor("terminal", context);
	const delivery = await deliver(
		agent.harness,
		conversation.id,
		{
			async send(text, _entry) {
				process.stdout.write(`\npclaw: ${text}\n\n> `);
			},
			working() {},
			// No message to take down here: each line prints, then the final word.
			async status(text) {
				if (text !== undefined) process.stdout.write(`\npclaw … ${text}\n\n> `);
			},
		},
		context,
		{ status: agent.statusLines },
	);
	const lines = createInterface({ input: process.stdin, output: process.stdout });
	console.log("Talking to pclaw. Ctrl-D to leave.\n");
	lines.setPrompt("> ");
	lines.prompt();
	for await (const line of lines) {
		if (line.trim() === "") {
			lines.prompt();
			continue;
		}
		const guidance = guideMessages
			? await agent.jobs.guideMessage({ id: randomUUID(), text: line, channel: "terminal", conversationId: conversation.id })
			: undefined;
		const content = `[${stamp(Date.now(), config.timeZone)}]\n${line}${guidance === undefined ? "" : `\n${guidance}`}`;
		await conversation.submit({ type: "input", content, whenBusy: "steer" }, context);
	}
	await delivery.stop();
}
