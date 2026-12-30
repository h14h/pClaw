import type { Context } from "@earendil-works/chord/context";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { type ConversationId, defineExtension, defineTool, type DocumentReader, section } from "@earendil-works/pi-durable";
import { type Level, LEVELS, type Outreach, type OutreachSettings, type PersonalOutreach } from "../outreach.ts";

/** Whose choices apply in a conversation. No `settings` in a group: it isn't one person's to change. */
export type Audience = { settings?: OutreachSettings; group: boolean };
export type AudienceResolver = (read: DocumentReader, conversationId: ConversationId, context: Context) => Promise<Audience>;

const MEANING: Record<Level, string> = {
	replies: "you only answer them, and don't offer check-ins",
	offers: "you can offer to check back, and schedule it if they say yes",
	"check-ins": "you can also check in on your own",
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** "22-8", "off", or a complaint. */
function parseHours(value: string): [number, number] | false {
	if (value.trim().toLowerCase() === "off") return false;
	const match = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(value.trim());
	const hours: [number, number] = [Number(match?.[1]), Number(match?.[2])];
	if (match === null || hours.some((hour) => hour > 23) || hours[0] === hours[1]) throw new Error(`Couldn't read "${value}" as quiet hours. Use 24-hour whole hours like "22-8", or "off".`);
	return hours;
}

/** What the model is told about someone, or nothing when the bot is free to check in and they've muted nothing. */
export function checkInRules(level: Level, muted: readonly string[] = []): string | undefined {
	const lines = [
		...(level === "replies" ? ["They don't get unasked messages. Use `follow_up` only for what they ask for, and don't offer to check back."] : []),
		...(level === "offers"
			? ["No check-ins of your own here. When checking back later would clearly help, you can end your answer by offering it in a few words, and use `follow_up` only once they say yes. Reminders they ask for are always fine."]
			: []),
		...(muted.length > 0 ? [`Don't bring these up unless they do: ${muted.join("; ")}.`] : []),
	];
	return lines.length === 0 ? undefined : lines.join("\n");
}

/** Lets each person set how much they hear from the bot unasked. The limits themselves are in src/outreach.ts. */
export function checkInsExtension(outreach: Outreach, audienceOf: AudienceResolver) {
	const describe = (personal: PersonalOutreach) => {
		const level = outreach.levelFor(personal);
		const hours = personal.quietHours;
		return [
			`Level: ${level} (${MEANING[level]}). The most they can choose is ${outreach.max}. Reminders they ask for go out at every level.`,
			`Quiet hours for your own ideas: ${hours === undefined ? "none chosen" : hours === false ? "off" : `${hours[0]}:00 to ${hours[1]}:00, their time`}.`,
			`Not to bring up: ${personal.muted?.length ? personal.muted.join("; ") : "nothing"}.`,
		].join("\n");
	};
	return defineExtension({
		name: "pclaw.check-ins",
		tools: [
			defineTool({
				name: "check_in_settings",
				description:
					"See or change how much you message this person without being asked. Use it when they say you check in " +
					"too much or too little, want quiet hours, or don't want something brought up: a note doesn't stop " +
					"anything, this does. Change only what they asked for, and never raise the level unless they ask. " +
					"With no arguments it shows what's set.",
				parameters: obj({
					level: opt(union(LEVELS.map((level) => lit(level, { description: MEANING[level] })))),
					quiet_hours: opt(str({ description: 'When your own ideas wait, in their local 24-hour time, like "22-8", or "off".' })),
					mute: opt(str({ description: "A topic to stop bringing up, in a few words." })),
					unmute: opt(str({ description: "A muted topic they're fine with again, as it's listed." })),
				}, { open: true }),
				execute: async (args, api, context) => {
					const { settings } = await audienceOf(api, api.conversationId, context);
					if (settings === undefined) return text("This is each person's own setting, so they can change it in a DM with you. You don't check in on your own in group chats.");
					const current = settings.read();
					const next: PersonalOutreach = { ...current, ...(args.quiet_hours === undefined ? {} : { quietHours: parseHours(args.quiet_hours) }) };
					if (args.level !== undefined) {
						if (LEVELS.indexOf(args.level) > LEVELS.indexOf(outreach.max)) return text(`Nothing changed: the most this bot is set up for is ${outreach.max} (${MEANING[outreach.max]}).`);
						next.level = args.level;
					}
					const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
					const { mute, unmute } = args;
					if (unmute !== undefined) {
						if (!(current.muted ?? []).some((topic) => same(topic, unmute))) return text(`Nothing changed: "${unmute}" isn't muted.\n${describe(current)}`);
						next.muted = (current.muted ?? []).filter((topic) => !same(topic, unmute));
					}
					if (mute !== undefined && mute.trim() !== "") next.muted = [...(next.muted ?? []).filter((topic) => !same(topic, mute)), mute.replace(/\s+/g, " ").trim()];
					if (args.level === undefined && args.quiet_hours === undefined && mute === undefined && unmute === undefined) return text(describe(current));
					settings.write(next);
					return text(
						[
							"Saved.",
							describe(next),
							...(args.level !== undefined && args.level !== "check-ins" ? ["Check-ins you had scheduled on your own won't go out."] : []),
							...(mute === undefined ? [] : ["If you scheduled a check-in of your own about that, cancel it (`list_follow_ups`)."]),
						].join("\n"),
					);
				},
			}),
		],
		// Not frozen like the notes: this changes rarely, and it has to be right when it does.
		sections: [
			section("check-ins", async (input, context) => {
				const { settings, group } = await audienceOf(input.read, input.conversationId, context);
				const personal = settings?.read() ?? {};
				return checkInRules(outreach.levelFor(personal, group), personal.muted);
			}),
		],
	});
}
