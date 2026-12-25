/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Discord quest protocol helpers. Requests go through the client's own
 * authenticated HTTP module (injected as RestClient), using relative URLs.
 * Endpoint shapes and pacing follow KornolQuest Mobile / Questify / Venus.
 */

import {
	HEARTBEAT_TASKS,
	QUEST_HOME_MOBILE,
	VIDEO_TASKS,
	type EngineLog,
	type Quest,
	type QuestStoreShape,
	type QuestTask,
	type QuestUserStatus,
	type RestClient,
	type RestResponse,
	type TaskChoice,
} from './types'

function pick(obj: any, camel: string, snake: string): any {
	if (!obj) return undefined
	return obj[camel] !== undefined ? obj[camel] : obj[snake]
}

function isOk(response: RestResponse | null | undefined): boolean {
	if (!response) return false
	if (typeof response.ok === 'boolean') return response.ok
	if (typeof response.status === 'number')
		return response.status >= 200 && response.status < 300
	return response.body != null
}

function asMapValues(input: any): any[] {
	if (!input) return []
	if (Array.isArray(input)) return input
	if (typeof input.values === 'function') {
		try {
			return Array.from(input.values())
		} catch {
			return []
		}
	}
	if (typeof input === 'object') return Object.values(input)
	return []
}

export function normalizeQuest(raw: any): Quest | null {
	if (!raw || typeof raw.id !== 'string') return null

	const config = raw.config ?? {}
	const taskConfig =
		pick(config, 'taskConfigV2', 'task_config_v2') ??
		pick(config, 'taskConfig', 'task_config') ??
		{}
	const rawTasks: Record<string, any> = taskConfig.tasks ?? {}

	const tasks: Record<string, QuestTask | undefined> = {}
	for (const [key, value] of Object.entries(rawTasks)) {
		if (!value || typeof value !== 'object') continue
		const task = value as any
		tasks[key] = {
			type: task.type ?? key,
			target: typeof task.target === 'number' ? task.target : 0,
			applications: task.applications,
			externalIds: pick(task, 'externalIds', 'external_ids'),
		}
	}

	// Legacy video quest shape: target carried on the config itself.
	if (!tasks.WATCH_VIDEO && !tasks.WATCH_VIDEO_ON_MOBILE) {
		const minutes = pick(
			config,
			'streamDurationRequirementMinutes',
			'stream_duration_requirement_minutes',
		)
		if (typeof minutes === 'number' && minutes > 0) {
			tasks.WATCH_VIDEO = { type: 'WATCH_VIDEO', target: minutes * 60 }
		}
	}

	const statusRaw = pick(raw, 'userStatus', 'user_status')
	let userStatus: QuestUserStatus | null = null
	if (statusRaw) {
		userStatus = {
			enrolledAt: pick(statusRaw, 'enrolledAt', 'enrolled_at') ?? null,
			completedAt: pick(statusRaw, 'completedAt', 'completed_at') ?? null,
			claimedAt: pick(statusRaw, 'claimedAt', 'claimed_at') ?? null,
			progress: statusRaw.progress ?? {},
		}
	}

	const messages = config.messages ?? {}
	return {
		id: raw.id,
		name:
			pick(messages, 'questName', 'quest_name') ??
			config.name ??
			raw.id,
		expiresAt: pick(config, 'expiresAt', 'expires_at') ?? null,
		tasks,
		userStatus,
		raw,
	}
}

export function questProgress(quest: Quest, taskType: string): number {
	const entry: any = quest.userStatus?.progress?.[taskType]
	if (!entry) return 0
	if (typeof entry.value === 'number') return entry.value
	if (typeof entry.progress === 'number') return entry.progress
	return 0
}

export function isExpired(quest: Quest, now = Date.now()): boolean {
	if (!quest.expiresAt) return false
	const when = Date.parse(quest.expiresAt)
	return Number.isFinite(when) && when <= now
}

/**
 * Pick the best task this client can complete for a quest.
 * Video tasks work on a phone identity. Play/Activity heartbeats are only
 * chosen when the user turned on the experimental heartbeat option.
 */
export function chooseTask(
	quest: Quest,
	experimentalHeartbeats: boolean,
): TaskChoice {
	for (const type of VIDEO_TASKS) {
		const task = quest.tasks[type]
		if (task && task.target > 0)
			return { kind: 'video', taskType: type, target: task.target }
	}
	if (experimentalHeartbeats) {
		for (const [type, meta] of Object.entries(HEARTBEAT_TASKS)) {
			const task = quest.tasks[type]
			const applicationId = task?.applications?.[0]?.id
			if (task && task.target > 0 && applicationId) {
				return {
					kind: meta.kind,
					taskType: type,
					target: task.target,
					applicationId,
				}
			}
		}
	}
	return null
}

export function questsFromStore(store: QuestStoreShape | null): Quest[] | null {
	if (!store) return null
	try {
		let rawList: any[] = []
		if (typeof store.getQuests === 'function') {
			rawList = asMapValues(store.getQuests())
		}
		if (!rawList.length && store.quests) {
			rawList = asMapValues(store.quests)
		}
		if (!rawList.length) return null
		const quests = rawList
			.map(normalizeQuest)
			.filter((q): q is Quest => q !== null)
		return quests.length ? quests : null
	} catch {
		return null
	}
}

async function restGetQuests(
	rest: RestClient | null,
	url: string,
	log?: EngineLog,
): Promise<Quest[] | null> {
	if (!rest) return null
	try {
		const response = await rest.get({ url, retries: 2 })
		const body = response?.body
		const list = body?.quests ?? (Array.isArray(body) ? body : null)
		if (!Array.isArray(list)) return null
		const quests = list
			.map(normalizeQuest)
			.filter((q): q is Quest => q !== null)
		log?.debug(`fetchQuests: ${quests.length} quests from GET ${url}`)
		return quests
	} catch (error) {
		log?.warn(`GET ${url} failed`, error)
		return null
	}
}

/** Store first (what the Quests screen shows, so freshest), then REST. */
export async function fetchQuests(
	rest: RestClient | null,
	store: QuestStoreShape | null,
	log?: EngineLog,
): Promise<Quest[]> {
	const fromStore = questsFromStore(store)
	if (fromStore) {
		log?.debug(`fetchQuests: ${fromStore.length} quests from the QuestStore`)
		return fromStore
	}

	for (const url of ['/quests/@me', '/quests/user']) {
		const quests = await restGetQuests(rest, url, log)
		if (quests) return quests
	}
	log?.error('Could not fetch quests from the store or the API.')
	return []
}

export interface PostResult {
	ok: boolean
	status: number
	body: any
}

async function restPost(
	rest: RestClient | null,
	url: string,
	body?: unknown,
	log?: EngineLog,
): Promise<PostResult> {
	if (!rest) return { ok: false, status: 0, body: null }
	try {
		const response = await rest.post({ url, body, retries: 1 })
		const result = {
			ok: isOk(response),
			status: response?.status ?? 0,
			body: response?.body ?? null,
		}
		log?.debug(`POST ${url} -> HTTP ${result.status}, ok=${result.ok}`)
		return result
	} catch (error) {
		log?.warn(`POST ${url} threw`, error)
		return { ok: false, status: 0, body: null }
	}
}

export async function enrollQuest(
	rest: RestClient | null,
	questId: string,
	log?: EngineLog,
): Promise<boolean> {
	const result = await restPost(
		rest,
		`/quests/${questId}/enroll`,
		{
			location: QUEST_HOME_MOBILE,
			metadata_sealed: null,
			traffic_metadata_sealed: null,
		},
		log,
	)
	log?.debug(`enroll ${questId}: HTTP ${result.status}, ok=${result.ok}`)
	if (!result.ok)
		log?.warn(`Enroll failed for quest ${questId}`, result.status, result.body)
	return result.ok
}

export async function reportVideoProgress(
	rest: RestClient | null,
	questId: string,
	timestampSeconds: number,
	log?: EngineLog,
): Promise<boolean> {
	const seconds = Math.floor(timestampSeconds)
	const result = await restPost(
		rest,
		`/quests/${questId}/video-progress`,
		{ timestamp: seconds },
		log,
	)
	log?.debug(
		`video progress ${questId}: reported ${seconds}s, HTTP ${result.status}, ok=${result.ok}`,
	)
	if (!result.ok)
		log?.warn(
			`Video progress failed for quest ${questId}`,
			result.status,
			result.body,
		)
	return result.ok
}

const executablePathCache = new Map<string, string | null>()

/**
 * Resolve a Windows executable path for a game quest, the way Venus does:
 * pick a real game exe from GET /applications/public, never a launcher,
 * test, setup or helper binary, and keep its last two path components.
 */
export async function resolveExecutablePath(
	rest: RestClient | null,
	applicationId: string,
	log?: EngineLog,
): Promise<string | null> {
	if (executablePathCache.has(applicationId))
		return executablePathCache.get(applicationId) ?? null
	if (!rest) return null
	let path: string | null = null
	try {
		const response = await rest.get({
			url: `/applications/public?application_ids=${applicationId}`,
			retries: 1,
		})
		const list = response?.body
		const app = Array.isArray(list)
			? list.find((a: any) => a && String(a.id) === applicationId)
			: null
		const executables: any[] = Array.isArray(app?.executables)
			? app.executables
			: []
		const badName =
			/(^|[/_.-])(test|launcher|crash|helper|setup|update|install|unins)/i
		const names = executables
			.filter(
				(e: any) =>
					e &&
					e.os === 'win32' &&
					!e.is_launcher &&
					typeof e.name === 'string' &&
					/\.exe$/i.test(e.name),
			)
			.map((e: any) =>
				String(e.name)
					.replace(/^>/, '')
					.replace(/\\/g, '/')
					.toLowerCase(),
			)
			.filter((name: string) => !badName.test(name))
		names.sort()
		if (names.length) {
			const parts = names[0].split('/').filter(Boolean)
			path =
				parts.length >= 2
					? parts.slice(-2).join('/')
					: app?.name
						? `${String(app.name).toLowerCase()}/${parts[0]}`
						: null
		}
		log?.debug(
			`executable lookup for application ${applicationId}: ${
				path ?? 'no suitable Windows executable found'
			}`,
		)
		if (executablePathCache.size >= 64) {
			const oldest = executablePathCache.keys().next().value
			if (oldest !== undefined) executablePathCache.delete(oldest)
		}
		executablePathCache.set(applicationId, path)
	} catch (error) {
		log?.warn(
			`Executable lookup failed for application ${applicationId}`,
			error,
		)
	}
	return path
}

export interface HeartbeatReply {
	ok: boolean
	status: number
	/** Server credited progress for the task type, if the reply carried it. */
	progressValue: number | null
	completed: boolean
	/** Raw reply body (snake_case user status shape). */
	body: any
}

export async function sendHeartbeat(
	rest: RestClient | null,
	questId: string,
	applicationId: string,
	executablePath: string | null,
	terminal: boolean,
	taskType: string,
	log?: EngineLog,
): Promise<HeartbeatReply> {
	const body: Record<string, any> = { terminal }
	if (!terminal) {
		body.application_id = applicationId
		if (executablePath) body.executable_path = executablePath
	}
	const result = await restPost(
		rest,
		`/quests/${questId}/heartbeat`,
		body,
		log,
	)
	const replyBody = result.body ?? {}
	const progressEntry = replyBody?.progress?.[taskType]
	return {
		ok: result.ok,
		status: result.status,
		progressValue:
			typeof progressEntry?.value === 'number'
				? progressEntry.value
				: null,
		completed: !!replyBody?.completed_at,
		body: replyBody,
	}
}

export async function claimQuest(
	rest: RestClient | null,
	questId: string,
	log?: EngineLog,
): Promise<boolean> {
	const primary = await restPost(
		rest,
		`/quests/${questId}/claim-reward`,
		{},
		log,
	)
	log?.debug(
		`claim ${questId} via claim-reward: HTTP ${primary.status}, ok=${primary.ok}`,
	)
	if (primary.ok) return true
	if (primary.status === 404) {
		const legacy = await restPost(rest, `/quests/${questId}/claim`, {}, log)
		log?.debug(
			`claim ${questId} via legacy claim: HTTP ${legacy.status}, ok=${legacy.ok}`,
		)
		if (legacy.ok) return true
		log?.warn(
			`Claim failed for quest ${questId}`,
			legacy.status,
			legacy.body,
		)
		return false
	}
	log?.warn(`Claim failed for quest ${questId}`, primary.status, primary.body)
	return false
}
