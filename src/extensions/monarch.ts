import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import { arr, bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { type ConversationId, defineTool, type DocumentReader, type ToolRegistration } from "@earendil-works/pi-durable";
import { writePrivate } from "../config.ts";
import type { McpConnection } from "../mcp-client.ts";
import { type CardSurface, cardTitle, type ChangeAction, type ChangeButton, type ChangeCard } from "./change-cards.ts";

/**
 * Keeping Monarch organized: categories, tags, notes, review status, and rules for future transactions.
 *
 * Monarch's write permission covers everything (deleting, closing accounts, budgets), so the limit is here: the model
 * never gets Monarch's own editing tools. It gets one that describes changes. This looks the transactions up, writes
 * the list from what Monarch says, and applies exactly that list once the owner taps Approve. Afterwards it reads the
 * transactions back, because Monarch can report an error as an ordinary answer.
 */

const MAX_TRANSACTIONS = 60;
const LOOKUP = 20;
/** Discord allows 2,000 characters, and escaping a merchant's name can lengthen it. A list is never cut short. */
const MAX_CARD = 1_700;
const EXPIRES_MS = 14 * 24 * 60 * 60_000;
const KEPT = 50;
const NEW_TAG = "new:";

type State = { category_id: string; tag_ids: string[]; notes: string; review?: string };
/** Final values for the fields that change. Tags that don't exist yet are `new:<name>`. */
type Update = { category_id?: string; tag_ids?: string[]; notes?: string; review_status?: "reviewed" | "needs_review" };
type Rule = {
	args: Record<string, unknown> & { add_tag_ids?: string[] };
	line: string;
	id?: string;
};
type Status = "waiting" | "applying" | "done" | "partly" | "failed" | "dismissed" | "expired" | "undoing" | "undone";

export type ChangeList = {
	id: number;
	createdAt: number;
	address: string;
	conversationId: ConversationId;
	status: Status;
	lines: string[];
	/** Each transaction as it was when the list was written, and what it becomes. */
	before: Record<string, State>;
	updates: { ids: string[]; to: Update; batch?: string }[];
	rules: Rule[];
	messageId?: string;
	/** How it went, in words. */
	result?: string;
};

type Store = { next: number; lists: ChangeList[]; tidyUpScheduled?: boolean };

type Transaction = {
	id: string;
	date: string;
	pending?: boolean;
	merchant?: string;
	amount: number;
	formatted_amount?: string;
	category?: string;
	category_id: string;
	notes?: string | null;
	tag_ids?: string[];
	tags?: unknown[];
	review_status?: string | null;
};

/** Told to the front model by the weekly follow-up; it's an ordinary one, so they can move or cancel it by asking. */
export const TIDY_UP =
	"Weekly Monarch tidy-up. Look through the last 10 days of transactions, plus any still uncategorized or needing review. " +
	"Find ones that are uncategorized, look misfiled, or belong under a tag, going by how they've filed the same merchant before, their rules, and what you know about their life and plans. " +
	"Send the ones you're confident in as one list with the suggest_changes tool, and suggest a rule where a merchant keeps coming up. " +
	"Ask about at most three unclear ones. If nothing needs doing, reply NO_REPLY.";

const sameTags = (a: string[], b: string[]) => a.length === b.length && a.every((tag) => b.includes(tag));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const stateOf = (transaction: Transaction): State => ({
	category_id: transaction.category_id,
	tag_ids: transaction.tag_ids ?? [],
	notes: transaction.notes ?? "",
	...(transaction.review_status == null ? {} : { review: transaction.review_status }),
});

/** Whether a transaction has the values a list gives it. Review status only counts where Monarch shows it. */
function matches(now: State, to: Update, was: State): boolean {
	return (
		now.category_id === (to.category_id ?? was.category_id) &&
		sameTags(now.tag_ids, to.tag_ids ?? was.tag_ids) &&
		now.notes === (to.notes ?? was.notes) &&
		(to.review_status === undefined || now.review === undefined || now.review === to.review_status)
	);
}

function findKey(value: unknown, key: string): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	for (const [name, inner] of Object.entries(value)) {
		if (name === key && (typeof inner === "string" || typeof inner === "number")) return String(inner);
		const deeper = findKey(inner, key);
		if (deeper !== undefined) return deeper;
	}
	return undefined;
}

export type MonarchEdits = {
	tools(prefix: string): ToolRegistration[];
	/** The owner pressed a button on list `id`. Ignored unless it's their own list and in a state for it. */
	press(address: string, id: number, action: ChangeAction): Promise<void>;
	/** Settle lists a restart cut off partway. */
	recover(): Promise<void>;
	/** Schedule the weekly tidy-up, the first time edit access is there. */
	connected(): Promise<void>;
	/** Resolves once every press so far has been handled. */
	idle(): Promise<void>;
};

export function monarchEdits(options: {
	connection: McpConnection;
	file: string;
	surface(address: string): CardSurface | undefined;
	/** The owner's DM this conversation is, or undefined for any other conversation. */
	ownerDm(read: DocumentReader, id: ConversationId, context: Context): Promise<string | undefined>;
	/** Leave the outcome in the conversation without running the model. */
	record(list: ChangeList, text: string): Promise<void>;
	scheduleTidyUp(note: string): Promise<boolean>;
	now?: () => number;
	/** Between checks on an edit Monarch is still working through. */
	settleMs?: number;
}): MonarchEdits {
	const { connection } = options;
	const app = connection.server.name;
	const now = options.now ?? Date.now;
	/** Read until `done`, a few times: Monarch may finish a bulk edit shortly after answering. */
	async function settled<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
		let value = await read();
		for (let tries = 0; tries < 4 && !done(value); tries++) {
			await sleep(options.settleMs ?? 1_500);
			value = await read();
		}
		return value;
	}

	const load = (): Store => (existsSync(options.file) ? (JSON.parse(readFileSync(options.file, "utf8")) as Store) : { next: 1, lists: [] });
	const save = (store: Store) => writePrivate(options.file, `${JSON.stringify({ ...store, lists: store.lists.slice(-KEPT) }, null, "\t")}\n`);
	const keep = (list: ChangeList) => {
		const store = load();
		const at = store.lists.findIndex((each) => each.id === list.id);
		if (at === -1) store.lists.push(list);
		else store.lists[at] = list;
		save(store);
	};

	/** Call a Monarch tool. Anything but JSON is an error, even when it isn't marked as one. */
	async function ask(tool: string, args: Record<string, unknown> = {}): Promise<unknown> {
		const { text, isError } = await connection.call(tool, { intent: "organizing_finances", ...args });
		if (!isError) {
			try {
				return JSON.parse(text) as unknown;
			} catch {
				// Fall through: it's a message, not a result.
			}
		}
		throw new Error(`${app} said: ${oneLine(text).slice(0, 300)}`);
	}

	/** For edits, whose replies may be prose. Reading back afterwards decides whether they worked. */
	async function edit(tool: string, args: Record<string, unknown>): Promise<unknown> {
		const { text, isError } = await connection.call(tool, { intent: "organizing_finances", ...args });
		if (isError || /^\s*error\b/i.test(text)) throw new Error(`${app} said: ${oneLine(text).slice(0, 300)}`);
		try {
			return JSON.parse(text) as unknown;
		} catch {
			return undefined;
		}
	}

	async function look(ids: string[]): Promise<Map<string, Transaction>> {
		const found = new Map<string, Transaction>();
		for (let at = 0; at < ids.length; at += LOOKUP) {
			const page = (await ask("GetTransactions", { filters: JSON.stringify({ transaction_ids: ids.slice(at, at + LOOKUP) }), include_details: true, limit: LOOKUP })) as { transactions?: Transaction[] };
			for (const transaction of page.transactions ?? []) found.set(transaction.id, transaction);
		}
		return found;
	}

	type Named = { id: string; name: string };
	const categories = async () =>
		((await ask("GetCategories")) as { category_groups: { categories: (Named & { is_disabled?: boolean })[] }[] }).category_groups.flatMap((group) => group.categories);
	const tags = async () => ((await ask("GetTags")) as { tags: Named[] }).tags;
	const ruleIds = async () => ((await ask("ListRules")) as { rules: { id: string }[] }).rules.map((rule) => rule.id);

	const card = (list: ChangeList): ChangeCard => {
		const buttons: ChangeButton[] =
			list.status === "waiting" ? [{ action: "approve", label: "Approve", primary: true }, { action: "dismiss", label: "Dismiss" }]
			: list.status === "done" || list.status === "partly" ? [{ action: "undo", label: "Undo" }]
			: [];
		return { list: list.id, text: [cardTitle(app, list.id), ...list.lines, ...(list.result === undefined ? [] : ["", list.result])].join("\n"), buttons };
	};
	const show = async (list: ChangeList) => {
		if (list.messageId === undefined) return;
		await options.surface(list.address)?.edit(list.address, list.messageId, card(list)).catch((error: unknown) => console.error(`[pclaw] couldn't update ${app} list #${list.id}`, error));
	};
	const settle = async (list: ChangeList, status: Status, result: string) => {
		list.status = status;
		list.result = result;
		keep(list);
		await show(list);
		await options.record(list, result).catch((error: unknown) => console.error(`[pclaw] couldn't record ${app} list #${list.id}`, error));
	};

	const allIds = (list: ChangeList) => list.updates.flatMap((update) => update.ids);
	const confirmed = async (list: ChangeList) => {
		const found = await look(allIds(list));
		return list.updates.flatMap(({ ids, to }) => ids.filter((id) => found.has(id) && matches(stateOf(found.get(id)!), to, list.before[id]!)));
	};

	async function apply(list: ChangeList): Promise<void> {
		if (now() - list.createdAt > EXPIRES_MS) return settle(list, "expired", "This list is more than two weeks old, so nothing was changed.");
		list.status = "applying";
		list.result = "Working on it…";
		keep(list);
		await show(list);
		const problems: string[] = [];
		let skipped = 0;
		try {
			// They may have filed some of these themselves since; those are theirs.
			const found = await look(allIds(list));
			for (const update of list.updates) {
				const fresh = update.ids.filter((id) => {
					const transaction = found.get(id);
					return transaction !== undefined && matches(stateOf(transaction), {}, list.before[id]!);
				});
				skipped += update.ids.length - fresh.length;
				update.ids = fresh;
			}
			list.updates = list.updates.filter((update) => update.ids.length > 0);
			await makeTags(list);
			keep(list);
			for (const update of list.updates) {
				const reply = await edit("BulkUpdateTransactions", { transaction_ids: update.ids, updates: JSON.stringify(update.to) });
				const batch = findKey(reply, "change_batch_id");
				if (batch !== undefined) update.batch = batch;
				keep(list);
			}
			for (const rule of list.rules) {
				const before = new Set(await ruleIds());
				await edit("CreateRule", rule.args);
				const made = (await ruleIds()).filter((id) => !before.has(id));
				if (made.length !== 1) throw new Error("the new rule didn't show up in Monarch");
				rule.id = made[0]!;
				keep(list);
			}
		} catch (error) {
			console.error(`[pclaw] ${app} list #${list.id}`, error);
			problems.push(messageOf(error));
		}
		await report(list, skipped, problems);
	}

	/** Say what really happened, from Monarch's own data. */
	async function report(list: ChangeList, skipped: number, problems: string[]): Promise<void> {
		const wanted = allIds(list).length;
		const rules = list.rules.filter((rule) => rule.id !== undefined).length;
		let changed = 0;
		try {
			changed = wanted === 0 ? 0 : (await settled(() => confirmed(list), (ids) => ids.length === wanted)).length;
		} catch (error) {
			// Not knowing isn't the same as nothing having happened, so Undo stays.
			await settle(list, "partly", ["Couldn't check whether this went through. Look in the app, or tap Undo.", ...problems, messageOf(error)].join(" "));
			return;
		}
		const parts = [
			...(wanted + skipped > 0 ? [`${count(changed, "transaction")} updated`] : []),
			...(list.rules.length > 0 ? [`${count(rules, "rule")} added`] : []),
		];
		const complete = problems.length === 0 && changed === wanted && rules === list.rules.length;
		const notes = [
			...(skipped > 0 ? [`Left ${count(skipped, "transaction")} alone because ${skipped === 1 ? "it" : "they"} changed after this list was made.`] : []),
			...(changed < wanted ? [`${count(wanted - changed, "transaction")} didn't change.`] : []),
			...problems,
		];
		const any = changed > 0 || rules > 0;
		const text = [`${complete ? "Done" : any ? "Partly done" : "That didn't work"}: ${parts.join(", ")}.`, ...notes].join(" ");
		await settle(list, complete && any ? "done" : any ? "partly" : "failed", text);
	}

	/** Make the tags a list needs, and put their ids where their names were. */
	async function makeTags(list: ChangeList): Promise<void> {
		const targets = [...list.updates.map((update) => update.to.tag_ids), ...list.rules.map((rule) => rule.args.add_tag_ids)].filter((ids): ids is string[] => ids !== undefined);
		const names = new Set(targets.flat().filter((id) => id.startsWith(NEW_TAG)));
		if (names.size === 0) return;
		const find = async (name: string) => (await tags()).find((tag) => tag.name.toLowerCase() === name.toLowerCase())?.id;
		for (const marker of names) {
			const name = marker.slice(NEW_TAG.length);
			let id = await find(name);
			if (id === undefined) {
				await edit("CreateTag", { name });
				id = await find(name);
			}
			if (id === undefined) throw new Error(`couldn't make the tag "${name}"`);
			for (const ids of targets) {
				const at = ids.indexOf(marker);
				if (at !== -1) ids[at] = id;
			}
		}
	}

	async function undo(list: ChangeList): Promise<void> {
		const previous = list.status;
		list.status = "undoing";
		list.result = "Undoing…";
		keep(list);
		await show(list);
		const problems: string[] = [];
		let ours: string[];
		let changedSince: number;
		try {
			ours = await confirmed(list);
			const found = await look(allIds(list));
			changedSince = allIds(list).filter((id) => !ours.includes(id) && !(found.has(id) && matches(stateOf(found.get(id)!), {}, list.before[id]!))).length;
		} catch (error) {
			await settle(list, previous, `Couldn't undo it. ${messageOf(error)}`);
			return;
		}
		for (const update of list.updates) {
			const ids = update.ids.filter((id) => ours.includes(id));
			if (ids.length === 0) continue;
			try {
				// Reverting a batch takes back all of it, so only when none of it was changed since.
				if (update.batch !== undefined && ids.length === update.ids.length) {
					const { batch } = update;
					await settled(() => edit("RevertTransactionChangeBatch", { batch_id: batch }), (reply) => !(Number(findKey(reply, "pending_transaction_count") ?? 0) > 0));
				} else {
					// Without a batch to revert, put back what each one had, a group at a time.
					const groups = new Map<string, string[]>();
					for (const id of ids) {
						const was = list.before[id]!;
						const back = JSON.stringify({
							...(update.to.category_id === undefined ? {} : { category_id: was.category_id }),
							...(update.to.tag_ids === undefined ? {} : { tag_ids: was.tag_ids }),
							...(update.to.notes === undefined ? {} : { notes: was.notes }),
							...(update.to.review_status === undefined ? {} : { review_status: was.review ?? (update.to.review_status === "reviewed" ? "needs_review" : "reviewed") }),
						});
						groups.set(back, [...(groups.get(back) ?? []), id]);
					}
					for (const [back, group] of groups) await edit("BulkUpdateTransactions", { transaction_ids: group, updates: back });
				}
			} catch (error) {
				problems.push(messageOf(error));
			}
		}
		for (const rule of list.rules) {
			if (rule.id === undefined) continue;
			try {
				if ((await ruleIds()).includes(rule.id)) await edit("DeleteRule", { rule_id: rule.id });
				if ((await ruleIds()).includes(rule.id)) problems.push("The rule is still there.");
				else delete rule.id;
			} catch (error) {
				problems.push(messageOf(error));
			}
		}
		let back = 0;
		try {
			const restored = async () => {
				const found = await look(ours);
				return ours.filter((id) => found.has(id) && matches(stateOf(found.get(id)!), {}, list.before[id]!)).length;
			};
			back = ours.length === 0 ? 0 : await settled(restored, (n) => n === ours.length);
		} catch (error) {
			problems.push(messageOf(error));
		}
		if (back < ours.length) problems.push(`${count(ours.length - back, "transaction")} didn't go back.`);
		if (changedSince > 0) problems.push(`Left ${count(changedSince, "transaction")} alone, changed since.`);
		const failed = back < ours.length || list.rules.some((rule) => rule.id !== undefined);
		await settle(list, failed ? (previous === "done" ? "partly" : previous) : "undone", [`${failed ? "Couldn't undo all of it" : "Undone"}.`, ...problems].join(" "));
	}

	// One at a time: a second tap waits, then finds the list already handled, and no tap is handled before its list is saved.
	let queue: Promise<void> = Promise.resolve();
	const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
		const run = queue.then(work);
		queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
	const press = (address: string, id: number, action: ChangeAction) =>
		inTurn(async () => {
				const list = load().lists.find((each) => each.id === id);
				if (list === undefined || list.address !== address) return;
				if (action === "undo") {
					if (list.status === "done" || list.status === "partly") await undo(list);
				} else if (list.status !== "waiting") await show(list);
				else if (action === "approve") await apply(list);
				else await settle(list, "dismissed", "Dismissed. Nothing was changed.");
		}).catch((error: unknown) => console.error(`[pclaw] ${app} list #${id}`, error));

	const text = (value: string, isError = false) => ({ output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) });

	type Suggestion = { transaction_ids: string[]; category?: string; add_tags?: string[]; remove_tags?: string[]; note?: string; review_status?: "reviewed" | "needs_review" };
	type RuleSuggestion = { merchant_contains?: string[]; amount_min?: number; amount_max?: number; is_expense?: boolean; category?: string; add_tags?: string[]; mark_reviewed?: boolean };

	/** Turn a suggestion into a list, or throw with what the model should fix. */
	async function draft(suggestions: Suggestion[], ruleSuggestions: RuleSuggestion[]): Promise<Pick<ChangeList, "lines" | "before" | "updates" | "rules"> & { unchanged: number }> {
		const ids = suggestions.flatMap((each) => each.transaction_ids);
		if (ids.length === 0 && ruleSuggestions.length === 0) throw new Error("There's nothing in this list.");
		if (new Set(ids).size !== ids.length) throw new Error("A transaction appears twice. Put everything for it in one entry.");
		if (ids.length > MAX_TRANSACTIONS) throw new Error(`That's ${ids.length} transactions. Send at most ${MAX_TRANSACTIONS} per list.`);
		const [allCategories, allTags, found] = [await categories(), await tags(), await look(ids)];
		const missing = ids.filter((id) => !found.has(id));
		if (missing.length > 0) throw new Error(`No transaction with id ${missing.join(", ")}. Use ids from GetTransactions.`);
		const pending = ids.filter((id) => found.get(id)!.pending === true);
		if (pending.length > 0) throw new Error(`Still pending, so changes wouldn't stick: ${pending.join(", ")}. Leave them out until they post.`);

		const usable = allCategories.filter((each) => each.is_disabled !== true);
		const category = (wanted: string): Named => {
			const hit = usable.find((each) => each.id === wanted) ?? usable.find((each) => each.name.toLowerCase() === wanted.trim().toLowerCase());
			if (hit === undefined) throw new Error(`There's no category "${wanted}". They have: ${usable.map((each) => each.name).join(", ")}.`);
			return hit;
		};
		const fresh = new Set<string>();
		const tag = (wanted: string): string => {
			const name = oneLine(wanted);
			if (name === "") throw new Error("A tag needs a name.");
			const hit = allTags.find((each) => each.name.toLowerCase() === name.toLowerCase());
			if (hit !== undefined) return hit.id;
			const known = [...fresh].find((each) => each.toLowerCase() === name.toLowerCase());
			if (known === undefined) fresh.add(name);
			return `${NEW_TAG}${known ?? name}`;
		};
		const tagName = (id: string) => (id.startsWith(NEW_TAG) ? id.slice(NEW_TAG.length) : (allTags.find((each) => each.id === id)?.name ?? "another tag"));

		const before: Record<string, State> = {};
		const updates = new Map<string, { ids: string[]; to: Update }>();
		const shown = new Map<string, { merchant: string; what: string; items: Transaction[] }>();
		let unchanged = 0;
		for (const suggestion of suggestions) {
			const target = suggestion.category === undefined ? undefined : category(suggestion.category);
			const add = (suggestion.add_tags ?? []).map(tag);
			const remove = (suggestion.remove_tags ?? []).map((name) => allTags.find((each) => each.name.toLowerCase() === name.trim().toLowerCase())?.id);
			const note = suggestion.note?.trim();
			for (const id of suggestion.transaction_ids) {
				const transaction = found.get(id)!;
				// Tags are replaced as a set, so never write them without being sure what's there.
				if (transaction.tag_ids === undefined && (transaction.tags?.length ?? 0) > 0) throw new Error(`Couldn't read the tags on ${id}, so it was left out. Leave it out of the list.`);
				const was = stateOf(transaction);
				const tagIds = [...new Set([...was.tag_ids.filter((each) => !remove.includes(each)), ...add])];
				const notes = note === undefined || note === "" || was.notes.includes(note) ? was.notes : was.notes === "" ? note : `${was.notes}\n${note}`;
				const to: Update = {
					...(target === undefined || target.id === was.category_id ? {} : { category_id: target.id }),
					...(sameTags(tagIds, was.tag_ids) ? {} : { tag_ids: tagIds }),
					...(notes === was.notes ? {} : { notes }),
					...(suggestion.review_status === undefined || suggestion.review_status === was.review ? {} : { review_status: suggestion.review_status }),
				};
				if (Object.keys(to).length === 0) {
					unchanged++;
					continue;
				}
				before[id] = was;
				const key = JSON.stringify(to);
				updates.set(key, { ids: [...(updates.get(key)?.ids ?? []), id], to });
				const added = tagIds.filter((each) => !was.tag_ids.includes(each)).map(tagName);
				const removed = was.tag_ids.filter((each) => !tagIds.includes(each)).map(tagName);
				const what = [
					...(to.category_id === undefined ? [] : [`${oneLine(transaction.category ?? "no category")} → ${target!.name}`]),
					...(added.length === 0 ? [] : [`add tag ${added.join(", ")}`]),
					...(removed.length === 0 ? [] : [`remove tag ${removed.join(", ")}`]),
					...(to.notes === undefined ? [] : [`note "${oneLine(note!)}"`]),
					...(to.review_status === undefined ? [] : [to.review_status === "reviewed" ? "mark reviewed" : "flag for review"]),
				].join("; ");
				const merchant = oneLine(transaction.merchant ?? "Unknown");
				const group = `${merchant}\u0000${what}`;
				shown.set(group, { merchant, what, items: [...(shown.get(group)?.items ?? []), transaction] });
			}
		}

		const rules = ruleSuggestions.map((rule): Rule => {
			const merchants = (rule.merchant_contains ?? []).map(oneLine).filter(Boolean);
			const bounded = rule.amount_min !== undefined || rule.amount_max !== undefined;
			if (merchants.length === 0) throw new Error("A rule needs merchant_contains, or it would catch everything.");
			if (bounded && rule.is_expense === undefined) throw new Error("A rule with an amount needs is_expense.");
			const target = rule.category === undefined ? undefined : category(rule.category);
			const add = (rule.add_tags ?? []).map(tag);
			if (target === undefined && add.length === 0 && rule.mark_reviewed !== true) throw new Error("A rule needs something to do: a category, tags, or mark_reviewed.");
			const amount = !bounded ? "" : ` (${rule.is_expense === true ? "spending" : "income"} ${rule.amount_min === undefined ? "up to" : rule.amount_max === undefined ? "from" : "between"} ${[rule.amount_min, rule.amount_max].filter((each) => each !== undefined).map((each) => `$${each}`).join(" and ")})`;
			const what = [...(target === undefined ? [] : [target.name]), ...(add.length === 0 ? [] : [`tag ${add.map(tagName).join(", ")}`]), ...(rule.mark_reviewed === true ? ["mark reviewed"] : [])].join("; ");
			return {
				args: {
					merchant_names: merchants,
					...(rule.amount_min === undefined ? {} : { amount_min: rule.amount_min }),
					...(rule.amount_max === undefined ? {} : { amount_max: rule.amount_max }),
					...(bounded ? { is_expense: rule.is_expense } : {}),
					...(target === undefined ? {} : { set_category_id: target.id }),
					...(add.length === 0 ? {} : { add_tag_ids: add }),
					...(rule.mark_reviewed === true ? { set_reviewed: true } : {}),
				},
				line: `• From now on, ${merchants.map((each) => `"${each}"`).join(" or ")}${amount} → ${what}`,
			};
		});
		if (updates.size === 0 && rules.length === 0) throw new Error("All of these are already that way, so there's nothing to change.");

		const day = (date: string) => new Date(`${date.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
		const lines = [...shown.values()].map(({ merchant, what, items }) => {
			const dates = items.map((item) => item.date).sort();
			const when = day(dates[0]!) === day(dates.at(-1)!) ? day(dates[0]!) : `${day(dates[0]!)} – ${day(dates.at(-1)!)}`;
			const money = items.length === 1 ? (items[0]!.formatted_amount ?? String(items[0]!.amount)) : `${items.length} transactions, ${items.reduce((sum, item) => sum + item.amount, 0).toLocaleString("en-US", { style: "currency", currency: "USD" })}`;
			return `• ${merchant} (${when}, ${money}): ${what}`;
		});
		if (fresh.size > 0) lines.push(`New tag${fresh.size === 1 ? "" : "s"}: ${[...fresh].join(", ")}`);
		lines.push(...rules.map((rule) => rule.line));
		if (lines.join("\n").length > MAX_CARD) throw new Error("That's too long for one message, and they need to see all of it. Send it as two or more smaller lists.");
		return { lines, before, updates: [...updates.values()], rules, unchanged };
	}

	const describe = (list: ChangeList) => `#${list.id} (${list.status})\n${list.lines.join("\n")}${list.result === undefined ? "" : `\n${list.result}`}`;

	return {
		press,
		idle: () => queue,
		async recover() {
			await inTurn(async () => {
				for (const list of load().lists) {
					// They had already tapped Undo, so finish it. An interrupted Approve is only reported.
					const settling = list.status === "undoing" ? undo({ ...list, status: "partly" }) : list.status === "applying" ? report(list, 0, ["A restart interrupted this, so check it over."]) : undefined;
					await settling?.catch((error: unknown) => console.error(`[pclaw] ${app} list #${list.id}`, error));
				}
			});
		},
		async connected() {
			const store = load();
			if (store.tidyUpScheduled === true || !(await options.scheduleTidyUp(TIDY_UP))) return;
			save({ ...load(), tidyUpScheduled: true });
		},
		tools: (prefix) => [
			defineTool({
				name: `${prefix}suggest_changes`,
				description:
					`${app}: suggest organizing transactions: set a category, add or remove tags, add a note, mark reviewed or flag for review, and add rules for future transactions. ` +
					"Sends them a list with Approve and Dismiss buttons. Nothing changes until they tap Approve. Look the transactions up first, and how the same merchant was filed before.",
				deferred: true,
				parameters: obj({
					transactions: opt(
						arr(
							obj({
								transaction_ids: arr(str(), { description: "Ids from GetTransactions that all get the same change." }),
								category: opt(str({ description: "Category name or id, from GetCategories." })),
								add_tags: opt(arr(str(), { description: "Tag names. One that doesn't exist yet is created; reuse theirs (GetTags) when one fits." })),
								remove_tags: opt(arr(str())),
								note: opt(str({ description: "Added to the transaction's notes. Others in their household can read it." })),
								review_status: opt(union([lit("reviewed"), lit("needs_review")])),
							}),
						),
					),
					rules: opt(
						arr(
							obj({
								merchant_contains: arr(str(), { description: "Text to match in the merchant's name." }),
								amount_min: opt(num({ description: "Positive dollars." })),
								amount_max: opt(num({ description: "Positive dollars." })),
								is_expense: opt(bool({ description: "Required with an amount: true for spending, false for income." })),
								category: opt(str()),
								add_tags: opt(arr(str())),
								mark_reviewed: opt(bool()),
							}),
							{ description: "Rules Monarch applies to future transactions. Check ListRules first so you don't repeat one." },
						),
					),
				}),
				execute: async (args, api, context) => {
					const address = await options.ownerDm(api, api.conversationId, context);
					if (address === undefined) return text(`${app} is only available in their own DMs.`, true);
					const surface = options.surface(address);
					if (surface === undefined) return text("Lists with buttons don't work in this app.", true);
					const { unchanged, ...drafted } = await draft((args.transactions ?? []) as Suggestion[], (args.rules ?? []) as RuleSuggestion[]);
					const list = await inTurn(async () => {
						const store = load();
						const made: ChangeList = { id: store.next, createdAt: now(), address, conversationId: api.conversationId, status: "waiting", ...drafted };
						// Used even if sending fails, so a number never means two lists.
						save({ ...store, next: store.next + 1 });
						made.messageId = await surface.send(address, card(made));
						keep(made);
						return made;
					});
					return text(
						`They can see this list now, with Approve and Dismiss buttons:\n${describe(list)}\n\n` +
							`${unchanged > 0 ? `${count(unchanged, "transaction")} already matched and ${unchanged === 1 ? "was" : "were"} left out. ` : ""}` +
							"Nothing has changed yet, and only their tap can apply it. Don't repeat the list; add a short line only if it helps, such as a question about one you left out.",
					);
				},
			}),
			defineTool({
				name: `${prefix}list_changes`,
				description: `${app}: the lists of changes you've suggested, newest first: what was in each and whether it was approved, dismissed, or undone.`,
				deferred: true,
				replay: "safe",
				parameters: obj({ list: opt(num({ description: "Just this one, by number." })) }),
				execute: async ({ list: id }, api, context) => {
					if ((await options.ownerDm(api, api.conversationId, context)) === undefined) return text(`${app} is only available in their own DMs.`, true);
					const lists = load().lists.filter((list) => id === undefined || list.id === id);
					return text(lists.length === 0 ? "None." : lists.slice(-10).reverse().map(describe).join("\n\n"));
				},
			}),
			defineTool({
				name: `${prefix}undo_changes`,
				description: `${app}: when they want an applied list undone, send it to them again with an Undo button. Only their tap undoes it.`,
				deferred: true,
				parameters: obj({ list: num({ description: "The list's number." }) }),
				execute: async ({ list: id }, api, context) => {
					const address = await options.ownerDm(api, api.conversationId, context);
					if (address === undefined) return text(`${app} is only available in their own DMs.`, true);
					const surface = options.surface(address);
					if (surface === undefined) return text("Lists with buttons don't work in this app.", true);
					const problem = await inTurn(async () => {
						const list = load().lists.find((each) => each.id === id);
						if (list === undefined) return `There's no list #${id}.`;
						if (list.status !== "done" && list.status !== "partly") return `List #${id} is ${list.status}, so there's nothing to undo.`;
						keep({ ...list, address, conversationId: api.conversationId, messageId: await surface.send(address, card(list)) });
						return undefined;
					});
					if (problem !== undefined) return text(problem, true);
					return text("Sent it again with an Undo button. Tell them to tap it; it isn't undone yet.");
				},
			}),
		] as ToolRegistration[],
	};
}
