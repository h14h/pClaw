// A scripted day with pclaw, used by the dev fixture (see fixture.ts). Offsets are seconds from the start of the
// scenario; `cutoff` decides how much of it has happened yet, so the same data can play back live.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type {
	ConversationView,
	FileContent,
	FileSummary,
	FollowUp,
	ModelInfo,
	Overview,
	SearchUpdate,
	Settings,
	TimelineItem,
	WorkerDetail,
	WorkerItem,
	WorkerSummary,
} from '../../src/dashboard/types.ts'

export const CONVERSATION_ID = 'discord-dm-180942'
const WORKER = 'nas-case'
const DAY = 24 * 3600
const MODEL = 'grok-4.5'
/** Omit that distributes over a union. */
type Without<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never
const usage = (input: number, output: number, cacheRead = 0) => ({ input, output, cacheRead })

const brief = `Find a quiet case for a home NAS that will sit in Henry's living room.

Requirements:
- 4 to 6 3.5" drive bays, mini-ITX or micro-ATX.
- As quiet as possible: big slow fans, nothing 40mm. Noise matters more than looks, but it sits next to a TV stand so it can't be ugly.
- Under about $250. He's in the US.

Give 2 or 3 options with the current price, where to buy, and the main tradeoff of each. Take noise and drive-cooling claims from reviews, not spec sheets. Keep the report short; he'll pick from it.`

const report = `Three that fit, quietest first:

1. **Jonsbo N3**, $150 at Amazon. 8 bays, mini-ITX, two 100mm fans on the drive cage. Reviews put it around 30 dB at idle on the stock fans; swap in Noctua NF-A10s if the hum bothers you. Tradeoff: SFX power supply only, and the cage runs warm with all 8 bays filled (fine with 4 to 6). https://www.amazon.com/dp/B0C4JQX1N3

2. **Fractal Node 304**, $110 at Newegg. 6 bays, mini-ITX, three fans on a built-in controller. Older design, proven, very quiet on low. Tradeoff: cramped build, and the drive brackets hang from the top, so swapping a drive means opening the whole thing. https://www.newegg.com/p/N82E16811352027

3. **Sliger CX3701**, $240 direct. 10 bays in a short-depth 3U, micro-ATX. Best drive cooling of the three and the cleanest look, but the stock 120mm fans are louder than the other two; budget $40 more for quiet ones. https://sliger.com/products/rackmount/3u/cx3701/

I'd lean N3 for a living room. Prices checked today.`

const relay = `Jonsbo N3, $150 on Amazon. Eight bays so you've got room to grow, mini-ITX, and the quietest of the three in reviews. Needs an SFX power supply, which is the one catch.

Runner-up is the Fractal Node 304 at $110 if you'd rather spend less and don't mind a fiddly build. Want the links?`

type Step = { t: number; item: Without<TimelineItem, 'at'> }

const steps: Step[] = [
	{ t: 0, item: { kind: 'message', id: 'm1', text: "rough week. the dog's been sick since tuesday and work is a mess", images: 0 } },
	{
		t: 7,
		item: { kind: 'reply', id: 'r1', text: "That's a lot at once. What's going on with the dog?", delivered: true, model: MODEL, usage: usage(2140, 18, 1900) },
	},
	{ t: 41, item: { kind: 'message', id: 'm2', text: 'vomiting, not eating much. vet tomorrow at 9', images: 1 } },
	{ t: 46, item: { kind: 'tool', id: 't1', name: 'remember', args: { note: 'Dog (she) sick since Tue; vet Wed 9am.' }, result: 'Saved.' } },
	{
		t: 47,
		item: { kind: 'tool', id: 't2', name: 'follow_up', args: { at: 'tomorrow 10:30', note: 'ask how the vet went' }, result: 'Scheduled for tomorrow at 10:30.' },
	},
	{
		t: 51,
		item: {
			kind: 'reply',
			id: 'r2',
			text: "Vet tomorrow at 9 is the right call. I'll check in after.\n\nAnything you want off your plate today?",
			delivered: true,
			model: MODEL,
			usage: usage(2410, 44, 2100),
		},
	},
	{
		t: 600,
		item: { kind: 'message', id: 'm3', text: 'yeah actually. I want a quiet case for a home NAS, 4-6 drives, it lives in the living room. can you look?', images: 0 },
	},
	{ t: 605, item: { kind: 'reply', id: 'r3', text: "I'll check.", delivered: false, held: 'superseded', model: MODEL, usage: usage(2520, 4, 2100) } },
	{ t: 606, item: { kind: 'tool', id: 't3', name: 'delegate', args: { name: WORKER, brief }, result: 'Started nas-case.', worker: WORKER } },
	{ t: 609, item: { kind: 'reply', id: 'r4', text: 'On it. Give me a few minutes.', delivered: true, model: MODEL, usage: usage(2790, 9, 2500) } },
	{ t: 790, item: { kind: 'event', id: 'e1', event: 'worker-report', worker: WORKER, ok: true, text: report } },
	{ t: 798, item: { kind: 'reply', id: 'r5', text: relay, delivered: true, model: MODEL, usage: usage(3410, 96, 2800) } },
	{ t: 840, item: { kind: 'event', id: 'e4', event: 'reaction', emoji: '👍', text: "Jonsbo N3, $150 on Amazon. Eight bays so you've got room to grow, mini-ITX, and the quietest of the three in…" } },
	{ t: 842, item: { kind: 'reply', id: 'r5b', text: 'NO_REPLY', delivered: false, held: 'silent', model: MODEL, usage: usage(3500, 3, 3400) } },
	{ t: 851, item: { kind: 'message', id: 'm4', text: 'nice, the N3 it is. thanks', images: 0, reaction: '🎉' } },
	{ t: 852, item: { kind: 'tool', id: 't4', name: 'remember', args: { note: 'Building a home NAS; picked the Jonsbo N3.' }, result: 'Saved.' } },
	{ t: 853, item: { kind: 'tool', id: 't5', name: 'react', args: { emoji: '🎉' }, result: 'Reacted 🎉.' } },
	{ t: 856, item: { kind: 'reply', id: 'r6', text: 'NO_REPLY', delivered: false, held: 'silent', model: MODEL, usage: usage(3600, 3, 3500) } },
	{ t: 856 + 15 * 60, item: { kind: 'event', id: 'e3', event: 'notes', text: '+ Building a home NAS; picked the Jonsbo N3 ($150, Amazon).\n+ Wants a recommendation, not a list, when asked to compare.\n- Shopping for a NAS case.' } },
	{ t: 15.6 * 3600, item: { kind: 'message', id: 'm5', text: "vet says it's just a stomach bug, she's already eating again", images: 0 } },
	{ t: 15.6 * 3600 + 6, item: { kind: 'reply', id: 'r7', text: 'Good news. Stomach bugs clear fast once they start eating. Glad it was nothing worse.', delivered: true, model: MODEL, usage: usage(3700, 22, 3600) } },
	{ t: 16.5 * 3600, item: { kind: 'event', id: 'e2', event: 'follow-up', text: 'ask how the vet went' } },
	{ t: 16.5 * 3600 + 4, item: { kind: 'reply', id: 'r8', text: 'NO_REPLY', delivered: false, held: 'silent', model: MODEL, usage: usage(3760, 3, 3700) } },
]

const workerSteps: { t: number; item: Without<WorkerItem, 'at'> }[] = [
	{ t: 606, item: { kind: 'from-pclaw', text: brief } },
	{
		t: 609,
		item: {
			kind: 'thinking',
			text: 'Living room NAS, 4-6 bays, quiet, under $250. The usual candidates are the Jonsbo N-series, Fractal Node 304/804, and Sliger. Prices move, so check current listings rather than trusting memory. Noise claims should come from reviews with measurements.',
		},
	},
	{ t: 611, item: { kind: 'tool', name: 'bash', args: { command: 'cat AGENTS.md && ls' }, result: '# Workers\n\nYou work for pclaw on behalf of Henry. Keep reports short...\n\nnotes/  scratch/' } },
	{
		t: 616,
		item: {
			kind: 'tool',
			name: 'web_search',
			args: { query: 'quiet NAS case 4-6 bay mini-ITX 2026 review noise' },
			result:
				'1. Jonsbo N3 review: the small NAS case to beat - servethehome.com\n2. Fractal Node 304 long-term review - techpowerup.com\n3. Sliger CX3701 hands-on - level1techs.com\n4. Best NAS cases 2026 - tomshardware.com\n5. r/DataHoarder: quietest 6 bay case?',
		},
	},
	{
		t: 641,
		item: {
			kind: 'tool',
			name: 'fetch',
			args: { url: 'https://www.servethehome.com/jonsbo-n3-review/' },
			result:
				'Jonsbo N3 Review\n\n...two 100mm fans on the rear of the drive cage. At idle we measured 30-31 dBA at one meter with stock fans... with 8 drives the cage reached 44C under sustained load; six drives sat at 39C... requires an SFX PSU...\n\n[12,400 more characters]',
		},
	},
	{
		t: 668,
		item: {
			kind: 'tool',
			name: 'fetch',
			args: { url: 'https://www.techpowerup.com/review/fractal-node-304/' },
			result: 'Fractal Node 304\n\n...three fans with a 3-step controller on the back. On low the case is near silent... drive brackets hang from the roof, so you remove the whole bracket to swap one drive... six 3.5" bays...\n\n[9,800 more characters]',
		},
	},
	{ t: 701, item: { kind: 'tool', name: 'fetch', args: { url: 'https://forum.level1techs.com/t/sliger-cx3701/' }, result: 'Sliger CX3701 hands-on\n\n...ten bays, short depth 3U... stock 120mm fans are audible from across the room, swapping to Noctua redux fixed it... best drive temps of anything I have tested...\n\n[6,200 more characters]' } },
	{ t: 728, item: { kind: 'thinking', text: 'Need live prices. Amazon blocks curl; use fetch for the product pages.' } },
	{
		t: 731,
		item: { kind: 'tool', name: 'bash', args: { command: "curl -sL 'https://www.amazon.com/dp/B0C4JQX1N3' | grep -o 'a-price-whole\">[0-9]*' | head -1" }, result: 'curl: (22) The requested URL returned error: 503', isError: true },
	},
	{ t: 739, item: { kind: 'tool', name: 'fetch', args: { url: 'https://www.amazon.com/dp/B0C4JQX1N3' }, result: 'JONSBO N3 Mini-ITX NAS Case, 8 Bay... $149.99 ... In Stock ...' } },
	{ t: 752, item: { kind: 'tool', name: 'fetch', args: { url: 'https://www.newegg.com/p/N82E16811352027' }, result: 'Fractal Design Node 304 Black ... $109.99 ... In stock ...' } },
	{ t: 764, item: { kind: 'tool', name: 'fetch', args: { url: 'https://sliger.com/products/rackmount/3u/cx3701/' }, result: 'CX3701 ... $239.00 ... Ships in 2-3 weeks ...' } },
	{ t: 788, item: { kind: 'text', text: report } },
]
const WORKER_DONE = 790

const notes = `# Notes

## Henry
- US, Pacific time.
- Has a dog (she). Sick since Tue; vet Wed 9am. Turned out to be a stomach bug, recovering.
- Building a home NAS; picked the Jonsbo N3.

## Preferences
- Short replies. No bullet lists in chat.
`

// The real markdown files, read at dev-server start. Saves in the fixture only change memory, never the files.
// A file that isn't on this machine (a skill outside pclaw) gets a stub so the list still looks right.
const home = process.env.HOME ?? ''
const resolve = (path: string) => (path.startsWith('~/') ? `${home}/${path.slice(2)}` : fileURLToPath(new URL(`../../${path}`, import.meta.url)))
type Seed = Omit<FileSummary, 'size' | 'modifiedAt'>
const seeds: Seed[] = [
	{ id: 'prompts/front.md', group: 'prompts', name: 'Front prompt', path: 'src/prompts/front.md', description: 'The whole system prompt for the model that talks to you: how it sounds, and how pclaw works.' },
	{ id: 'prompts/worker.md', group: 'prompts', name: 'Worker prompt', path: 'src/prompts/worker.md', description: "Added to the end of pi's default coding-agent prompt for every worker; it doesn't replace it." },
	{ id: 'prompts/memory.md', group: 'prompts', name: 'Notes pass', path: 'src/prompts/memory.md', description: 'Instructions for the background pass that keeps the notes file current after each stretch of conversation.' },
	{ id: 'prompts/compaction.md', group: 'prompts', name: 'Summarizing', path: 'src/prompts/compaction.md', description: 'How the earlier part of a long conversation gets summarized when it is compacted.' },
	{ id: 'formatting/discord.md', group: 'formatting', name: 'Discord', path: 'src/prompts/formatting/discord.md', description: 'How to write for Discord: its markdown, message length, mentions.' },
	{ id: 'formatting/terminal.md', group: 'formatting', name: 'Terminal', path: 'src/prompts/formatting/terminal.md', description: 'How to write for a plain-text terminal that renders no markdown.' },
	{ id: 'skills/page/SKILL.md', group: 'skills', skill: 'page', name: 'SKILL.md', path: 'sites/pages/skills/page/SKILL.md', description: 'Build, polish, compile, and visually inspect a page for the shelf.' },
	{ id: 'skills/page/EDITORIAL.md', group: 'skills', skill: 'page', name: 'EDITORIAL.md', path: 'sites/pages/skills/page/EDITORIAL.md', description: 'Part of the page skill.' },
	{ id: 'skills/page/VOICE.md', group: 'skills', skill: 'page', name: 'VOICE.md', path: 'sites/pages/brands/pinchy/VOICE.md', description: "How this bot's pages sound. Drafting follows it; review checks against it." },
	{ id: 'skills/routing-private-services/SKILL.md', group: 'skills', skill: 'routing-private-services', name: 'SKILL.md', path: '~/.claude/skills/routing-private-services/SKILL.md', description: 'Route a local service through a private h14h.link subdomain with DNSimple, Caddy, and Tailscale.' },
]
export const files = new Map<string, FileContent>(
	seeds.map((seed) => {
		const real = resolve(seed.path)
		const found = existsSync(real)
		const text = found ? readFileSync(real, 'utf8') : `# ${seed.skill ?? seed.name}\n\n(Not on this machine; the fixture made this up.)\n`
		const modifiedAt = found ? statSync(real).mtimeMs : Date.now() - 86_400_000 * 3
		return [seed.id, { ...seed, text, size: text.length, modifiedAt }]
	}),
)
const summary = ({ text: _, ...rest }: FileContent): FileSummary => rest

const grokLevels = ['off', 'low', 'medium', 'high']
export const settings: Settings = {
	front: { provider: 'xai', model: MODEL, thinkingLevel: 'medium' },
	worker: { provider: 'xai', model: 'grok-4.7', thinkingLevel: 'high' },
	models: [
		{ provider: 'xai', id: 'grok-4.5', name: 'Grok 4.5', thinkingLevels: grokLevels },
		{ provider: 'xai', id: 'grok-4.5-fast', name: 'Grok 4.5 Fast', thinkingLevels: ['off', 'low'] },
		{ provider: 'xai', id: 'grok-4.7', name: 'Grok 4.7', thinkingLevels: grokLevels },
	],
	search: {
		search: 'tavily',
		pages: 'parallel',
		services: [
			{ id: 'tavily', name: 'Tavily', ready: true },
			{ id: 'parallel', name: 'Parallel', ready: true },
			{ id: 'exa', name: 'Exa', ready: false },
		],
	},
	files: [...files.values()].map(summary),
}

/** Saves a file's text the way the server would, or returns the reason it can't. */
export function saveFile(id: string, text: string): FileContent | string {
	const file = files.get(id)
	if (!file) return `No file ${id}.`
	if (!text.trim()) return 'The file would be empty.'
	const next = { ...file, text, size: text.length, modifiedAt: Date.now() }
	files.set(id, next)
	settings.files = settings.files.map((f) => (f.id === id ? summary(next) : f))
	return next
}

/** Picks a search service the way the server would, or returns the reason it can't. */
export function setSearch(update: SearchUpdate): string | undefined {
	for (const field of ['search', 'pages'] as const) {
		const id = update[field]
		if (id === undefined) continue
		const service = settings.search.services.find((s) => s.id === id)
		if (!service) return `No service ${id}.`
		if (!service.ready) return `${service.name} has no API key.`
		settings.search[field] = id
	}
}

/** Applies a model change the way the server would, or returns the reason it can't. */
export function setModel(which: 'front' | 'worker', info: ModelInfo): string | undefined {
	const option = settings.models.find((m) => m.provider === info.provider && m.id === info.model)
	if (!option) return `No model ${info.provider}/${info.model}.`
	if (!option.thinkingLevels.includes(info.thinkingLevel)) return `${option.name} doesn't support "${info.thinkingLevel}" reasoning.`
	settings[which] = info
}

// A server channel and a thread forked from it. Static (always fully visible); ids are numeric entry ids like the
// real ones, and the thread shares the channel's first four entries.
export const CHANNEL_ID = 'discord-ch-general'
export const THREAD_ID = 'discord-th-nas-build'
const channelSteps: Step[] = [
	{ t: 17 * 3600, item: { kind: 'message', id: '401', text: 'anyone here printed a fan shroud before? thinking about one for the NAS', images: 0 } },
	{ t: 17 * 3600 + 5, item: { kind: 'reply', id: '402', text: "Not printed one, but the N3 has a few on Printables already. Want me to pull the ones that fit?", delivered: true, model: MODEL, usage: usage(1800, 30, 1500) } },
	{ t: 17 * 3600 + 90, item: { kind: 'message', id: '405', text: "let's take the NAS build into a thread so this channel stays usable", images: 0 } },
	{ t: 17 * 3600 + 93, item: { kind: 'reply', id: '406', text: 'Good call. Open it and I\'ll follow you in.', delivered: true, model: MODEL, usage: usage(1900, 12, 1800) } },
	{ t: 18.2 * 3600, item: { kind: 'message', id: '430', text: 'unrelated: is the printer firmware update safe to apply?', images: 0 } },
	{ t: 18.2 * 3600 + 6, item: { kind: 'reply', id: '431', text: "Safe, but do it from a USB stick rather than over Wi-Fi; the last one bricked a few units that dropped mid-flash.", delivered: true, model: MODEL, usage: usage(2100, 36, 1900) } },
]
const threadSteps: Step[] = [
	...channelSteps.slice(0, 4),
	{ t: 17 * 3600 + 200, item: { kind: 'message', id: '410', text: 'parts so far: N3, i3-12100, 32GB, 4x 8TB WD Red Plus. missing a PSU and a boot drive', images: 1 } },
	{ t: 17 * 3600 + 204, item: { kind: 'reply', id: '411', text: "That's a solid, quiet set. For the PSU you need SFX in the N3; a Corsair SF450 is the usual pick. Boot drive: any 500GB NVMe, it barely matters for a NAS.", delivered: true, model: MODEL, usage: usage(2300, 60, 2000) } },
	{ t: 17 * 3600 + 260, item: { kind: 'message', id: '414', text: 'add the SF450 to the list and check if it is actually in stock anywhere', images: 0 } },
	{ t: 17 * 3600 + 261, item: { kind: 'tool', id: 'call-414-1', name: 'remember', args: { note: 'NAS build thread: parts list; PSU Corsair SF450.' }, result: 'Saved.' } },
]

function simple(id: string, address: string, label: string, list: Step[], clock: Clock, extra: Partial<ConversationView> = {}): ConversationView {
	return {
		id,
		address,
		label,
		live: { state: 'idle' },
		timeline: list.map((s) => ({ ...s.item, at: clock.base + s.t * 1000 }) as TimelineItem),
		workers: [],
		followUps: [],
		usage: { input: 12000, output: 400, cacheRead: 9000, cost: 0.03 },
		...extra,
	}
}

export const LAST = steps[steps.length - 1]!.t + 1
/** Points in the scenario worth freezing at: mid-worker-run, and with the front model mid-reply. */
export const MID = 705
export const GEN = 795
export const stepTimes = [...new Set([...steps.map((s) => s.t), ...workerSteps.map((s) => s.t), WORKER_DONE])].sort((a, b) => a - b)

export type Clock = { base: number; cutoff: number; at: (t: number) => number }

function worker(clock: Clock): WorkerSummary | undefined {
	if (clock.cutoff < 606) return
	const working = clock.cutoff < WORKER_DONE
	const last = workerSteps.filter((s) => s.t <= clock.cutoff).at(-1)!
	return { name: WORKER, status: working ? 'working' : 'idle', brief, startedAt: clock.at(606), updatedAt: clock.at(working ? last.t : WORKER_DONE) }
}

export function overview(clock: Clock): Overview {
	const w = worker(clock)
	return {
		front: settings.front,
		worker: settings.worker,
		conversations: [
			{ id: CONVERSATION_ID, address: 'discord:dm:180942', label: 'Discord DM', busy: generating(clock) !== undefined, workersRunning: w?.status === 'working' ? 1 : 0 },
			{ id: CHANNEL_ID, address: 'discord:channel:5501', label: '#general', busy: false, workersRunning: 0 },
			{ id: THREAD_ID, address: 'discord:thread:5502', label: 'nas build', parentId: CHANNEL_ID, busy: true, workersRunning: 0 },
		],
		notes: clock.cutoff < 852 ? notes.replace('\n- Building a home NAS; picked the Jonsbo N3.', '') : notes,
		pageReads: {
			total: 41,
			failing: [
				{ host: 'www.amazon.com', failures: 2, lastAt: clock.at(739), lastError: '503 Service Unavailable: request blocked by bot protection' },
				{ host: 'reddit.com', failures: 1, lastAt: clock.base - 2 * 3600 * 1000, lastError: 'timed out after 30s' },
			],
		},
	}
}

/** pclaw's status badge on the NAS ask: waiting, then topical while the worker browses, then done. */
const badge = (clock: Clock) => (clock.cutoff < 606 ? undefined : clock.cutoff < 701 ? '⏳' : clock.cutoff < WORKER_DONE ? '🖥️' : '✅')

/** The next reply, if the front model would be writing it right now. */
function generating(clock: Clock) {
	const next = steps.find((s) => s.t > clock.cutoff)
	if (next?.item.kind === 'reply' && next.t - clock.cutoff < 10) return next.item
}

export function conversation(clock: Clock, id: string): ConversationView | undefined {
	if (id === CHANNEL_ID) return simple(id, 'discord:channel:5501', '#general', channelSteps, clock)
	if (id === THREAD_ID) {
		const live = { state: 'generating' as const, since: Date.now() - 4000, text: 'In stock at Newegg and B&H today; Amazon lists it but ships in' }
		return simple(id, 'discord:thread:5502', 'nas build', threadSteps, clock, { parentId: CHANNEL_ID, forkedAt: '406', live })
	}
	if (id !== CONVERSATION_ID) return
	const w = worker(clock)
	const gen = generating(clock)
	const followUps: FollowUp[] = []
	if (clock.cutoff >= 47 && clock.cutoff < 16.5 * 3600) followUps.push({ id: 'f1', at: clock.at(16.5 * 3600), note: 'ask how the vet went' })
	followUps.push({ id: 'f2', at: clock.base + 3 * DAY + 9 * 3600, note: 'see if the N3 arrived and the build went OK' })
	followUps.push({ id: 'f3', at: clock.base + 7 * DAY + 20 * 3600, note: 'weekly check-in', repeat: 'weekly' })
	return {
		id: CONVERSATION_ID,
		address: 'discord:dm:180942',
		label: 'Discord DM',
		live: gen ? { state: 'generating', since: clock.at(clock.cutoff - 2), text: gen.text.slice(0, Math.floor(gen.text.length * 0.6)) } : { state: 'idle' },
		timeline: steps.filter((s) => s.t <= clock.cutoff).map((s) => ({ ...s.item, at: clock.at(s.t), ...(s.item.id === 'm3' && { reaction: badge(clock) }) }) as TimelineItem),
		workers: w ? [w] : [],
		followUps,
		usage: { input: 184320, output: 6210, cacheRead: 120400, cost: 0.41 },
	}
}

export function workerDetail(clock: Clock, name: string): WorkerDetail | undefined {
	const w = worker(clock)
	if (!w || name !== WORKER) return
	return {
		...w,
		model: settings.worker,
		transcript: workerSteps.filter((s) => s.t <= clock.cutoff).map((s) => ({ ...s.item, at: clock.at(s.t) }) as WorkerItem),
	}
}
