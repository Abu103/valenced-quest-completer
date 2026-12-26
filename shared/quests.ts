/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Discord quest protocol helpers. Requests go through the client's own
 * authenticated HTTP module (injected as RestClient), using relative URLs.
 * Endpoint shapes, pacing and error handling follow KornolQuest Mobile /
 * Questify / Venus / Orion's published behaviour.
 */

import {
	HEARTBEAT_TASKS,
	QUEST_HOME_MOBILE,
	VIDEO_TASKS,
	type EngineLog,
	type Quest,
	type QuestReward,
	type QuestStoreShape,
	type QuestTask,
	type QuestUserStatus,
	type RestClient,
	type RestQuestList,
	type RestResponse,
	type RewardCategory,
	type RewardFilter,
	type TaskChoice,
} from './types'

const EXPIRY_MARGIN_MS = 60_000
const MAX_RETRY_AFTER_MS = 86_400_000
const NITRO_SKU_IDS = new Set(['521842865731829760', '521846918637420545'])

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

function entriesOf(input: any): Array<[string, any]> {
	if (!input) return []
	if (input instanceof Map) return [...input.entries()].map(([k, v]) => [String(k), v])
	if (Array.isArray(input)) return input.map((v, i) => [String(i), v])
	if (typeof input === 'object') return Object.entries(input)
	return []
}

function asMapValues(input: any): any[] {
	if (!input) return []
	if (Array.isArray(input)) return input
	if (input instanceof Map) return [...input.values()]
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

function normalizeProgress(input: any): Record<string, { value?: number } | undefined> {
	const out: Record<string, { value?: number } | undefined> = {}
	for (const [key, value] of entriesOf(input)) {
		if (value && typeof value === 'object') {
			out[key] = {
				value:
					typeof (value as any).value === 'number'
						? (value as any).value
						: typeof (value as any).progress === 'number'
							? (value as any).progress
							: undefined,
			}
		}
	}
	return out
}

function normalizeReward(raw: any): QuestReward {
	const config = raw?.config ?? {}
	const rewardsConfig =
		pick(config, 'rewardsConfig', 'rewards_config') ?? {}
	const list: any[] = Array.isArray(rewardsConfig.rewards)
		? rewardsConfig.rewards
		: []
	const categories = new Set<RewardCategory>()
	const names: string[] = []
	let orbQuantity = 0

	for (const reward of list) {
		if (!reward || typeof reward !== 'object') continue
		const messages = reward.messages ?? {}
		const name = String(messages.name ?? messages.nameWithArticle ?? '').trim()
		if (name) names.push(name)
		const label = `${messages.name ?? ''} ${messages.nameWithArticle ?? ''}`.toLowerCase()
		const orbs = typeof reward.orbQuantity === 'number' ? reward.orbQuantity : 0
		orbQuantity += orbs
		if (NITRO_SKU_IDS.has(reward.skuId) || label.includes('nitro'))
			categories.add('nitro')
		if (orbs > 0 || label.includes('orb')) categories.add('currency')
		if (label.includes('decoration')) categories.add('avatar_decoration')
	}
	if (categories.size === 0) categories.add('game_item')
	return {
		name: names.length ? names.join(' + ') : 'Reward',
		orbQuantity,
		categories: [...categories],
	}
}

export function normalizeQuest(raw: any): Quest | null {
	if (!raw || typeof raw.id !== 'string') return null

	const config = raw.config ?? {}
	const taskConfig =
		pick(config, 'taskConfigV2', 'task_config_v2') ??
		pick(config, 'taskConfig', 'task_config') ??
		{}
	const legacyApp = config.application
	const tasks: Record<string, QuestTask | undefined> = {}
	for (const [key, value] of entriesOf(taskConfig.tasks)) {
		if (!value || typeof value !== 'object') continue
		const task = value as any
		const applications = Array.isArray(task.applications)
			? task.applications
			: legacyApp?.id
				? [legacyApp]
				: undefined
		tasks[key] = {
			type: task.type ?? key,
			target: typeof task.target === 'number' ? task.target : 0,
			applications,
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
			progress: normalizeProgress(statusRaw.progress),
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
		reward: normalizeReward(raw),
		trafficMetadataSealed:
			pick(raw, 'trafficMetadataSealed', 'traffic_metadata_sealed') ?? null,
		features: Array.isArray(config.features)
			? config.features.filter(
					(feature: unknown): feature is number =>
						typeof feature === 'number',
				)
			: [],
		raw,
	}
}

/** Build a QuestUserStatus from a REST reply body (camelCase or snake_case). */
export function userStatusFromBody(body: any): QuestUserStatus | null {
	const raw = body?.user_status ?? body?.userStatus ?? body
	if (!raw || typeof raw !== 'object') return null
	const enrolledAt = pick(raw, 'enrolledAt', 'enrolled_at') ?? null
	const completedAt = pick(raw, 'completedAt', 'completed_at') ?? null
	const claimedAt = pick(raw, 'claimedAt', 'claimed_at') ?? null
	if (!enrolledAt && !completedAt && !claimedAt) return null
	return {
		enrolledAt,
		completedAt,
		claimedAt,
		progress: normalizeProgress(raw.progress),
	}
}

export function questProgress(quest: Quest, taskType: string): number {
	const entry: any = quest.userStatus?.progress?.[taskType]
	if (!entry) return 0
	if (typeof entry.value === 'number') return entry.value
	if (typeof entry.progress === 'number') return entry.progress
	return 0
}

/** A quest without an expiry never expires; a NaN expiry is ignored too. */
export function isExpired(quest: Quest, now = Date.now()): boolean {
	if (!quest.expiresAt) return false
	const when = Date.parse(quest.expiresAt)
	return Number.isFinite(when) && when <= now + EXPIRY_MARGIN_MS
}

/** Feature flag 36: an Activity quest the phone app reports itself. */
export const MOBILE_ACTIVITY_QUEST = 36

export function isMobileActivityQuest(quest: Quest): boolean {
	return Array.isArray(quest.features) && quest.features.includes(MOBILE_ACTIVITY_QUEST)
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

export function rewardMatchesFilter(
	reward: QuestReward,
	filter: RewardFilter,
): boolean {
	if (filter === 'any') return true
	return reward.categories.includes(filter)
}

export function rewardLabel(reward: QuestReward): string {
	const parts = reward.categories.map(category => {
		switch (category) {
			case 'currency':
				return reward.orbQuantity > 0
					? `${reward.orbQuantity} Orb${reward.orbQuantity === 1 ? '' : 's'}`
					: 'Orbs'
			case 'avatar_decoration':
				return 'Avatar decoration'
			case 'nitro':
				return 'Nitro'
			case 'game_item':
				return 'In-game item'
		}
	})
	const unique = [...new Set(parts)]
	if (reward.name && reward.name !== 'Reward') {
		return `${reward.name} (${unique.join(', ')})`
	}
	return unique.join(', ')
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

function parseExcludedIds(body: any): string[] {
	const raw = body?.excluded_quests ?? body?.excludedQuests ?? []
	if (!Array.isArray(raw)) return []
	return raw
		.map((entry: any) =>
			typeof entry === 'string'
				? entry
				: entry && typeof entry.id === 'string'
					? entry.id
					: null,
		)
		.filter((id: string | null): id is string => !!id)
}

function restGetQuests(
	rest: RestClient | null,
	url: string,
	log?: EngineLog,
): Promise<Omit<RestQuestList, 'source'> | null> {
	if (!rest) return Promise.resolve(null)
	return rest
		.get({ url, retries: 2 })
		.then(response => {
			const body = response?.body
			const list = body?.quests ?? (Array.isArray(body) ? body : null)
			if (!Array.isArray(list)) return null
			const quests = list
				.map(normalizeQuest)
				.filter((q): q is Quest => q !== null)
			log?.debug(`fetchQuests: ${quests.length} quests from GET ${url}`)
			return {
				quests,
				excludedQuestIds: parseExcludedIds(body),
				accessSuspendedUntil:
					body?.quest_access_suspended_until ??
					body?.questAccessSuspendedUntil ??
					null,
				enrollmentBlockedUntil:
					body?.quest_enrollment_blocked_until ??
					body?.enrollmentBlockedUntil ??
					null,
			}
		})
		.catch(error => {
			log?.debug(`GET ${url} failed`, error)
			return null
		})
}

/** Store first (what the Quests screen shows), then REST fallback with metadata. */
export async function fetchQuestsWithMeta(
	rest: RestClient | null,
	store: QuestStoreShape | null,
	log?: EngineLog,
): Promise<RestQuestList> {
	const fromStore = questsFromStore(store)
	if (fromStore) {
		log?.debug(`fetchQuests: ${fromStore.length} quests from the QuestStore`)
		return {
			quests: fromStore,
			excludedQuestIds: [],
			accessSuspendedUntil: null,
			enrollmentBlockedUntil: null,
			source: 'store',
		}
	}

	for (const url of ['/quests/@me', '/quests/user']) {
		const result = await restGetQuests(rest, url, log)
		if (result) return { ...result, source: 'rest' }
	}
	log?.error('Could not fetch quests from the store or the API.')
	return {
		quests: [],
		excludedQuestIds: [],
		accessSuspendedUntil: null,
		enrollmentBlockedUntil: null,
		source: 'rest',
	}
}

export async function fetchQuests(
	rest: RestClient | null,
	store: QuestStoreShape | null,
	log?: EngineLog,
): Promise<Quest[]> {
	return (await fetchQuestsWithMeta(rest, store, log)).quests
}

export interface QuestResponse {
	ok: boolean
	status: number
	body: any
	code?: string | number
	message?: string
	retryAfterMs?: number
	error?: string
}

const sleep = (ms: number) =>
	new Promise<void>(resolve => setTimeout(resolve, ms))

function parseRetryAfterMs(body: any, status: number): number {
	const raw =
		body?.retry_after ??
		body?.retryAfter ??
		body?.retry_after_ms
	const seconds = Number(raw)
	if (Number.isFinite(seconds) && seconds > 0) {
		return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
	}
	if (status === 429) return 60_000
	return 0
}

export interface ThrownResponse {
	status: number
	body: any
	retryAfter?: unknown
	headers?: any
}

/**
 * Discord's HTTP module throws the full response object on error statuses
 * instead of returning it (observed on device: {status:429, retryAfter,
 * headers:{'retry-after':...}, body:{retry_after}}). Normalize that shape
 * so callers can honor the real status and Retry-After instead of treating
 * every failure as a network error with status 0.
 */
export function thrownResponse(error: unknown): ThrownResponse | null {
	if (!error || typeof error !== 'object') return null
	const candidate = error as any
	const status = candidate.status
	if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0)
		return null
	let body = candidate.body ?? null
	if (body == null && typeof candidate.text === 'string') {
		try {
			body = JSON.parse(candidate.text)
		} catch {
			body = null
		}
	}
	return {
		status,
		body,
		retryAfter: candidate.retryAfter,
		headers: candidate.headers,
	}
}

function retryAfterMsFrom(response: any, body: any, status: number): number {
	const fromBody = parseRetryAfterMs(body, status)
	if (fromBody > 0) return fromBody
	const retrySeconds = Number(response?.retryAfter)
	if (Number.isFinite(retrySeconds) && retrySeconds > 0) {
		return Math.min(retrySeconds * 1000, MAX_RETRY_AFTER_MS)
	}
	const headerSeconds = Number(
		response?.headers?.['retry-after'] ?? response?.headers?.['Retry-After'],
	)
	if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
		return Math.min(headerSeconds * 1000, MAX_RETRY_AFTER_MS)
	}
	return 0
}

function errorDetails(body: any): { code?: string | number; message?: string } {
	const error = body?.error ?? body
	const code =
		typeof error?.code === 'string' || typeof error?.code === 'number'
			? error.code
			: typeof body?.code === 'string' || typeof body?.code === 'number'
				? body.code
				: undefined
	const message =
		typeof error?.message === 'string'
			? error.message
			: typeof body?.message === 'string'
				? body.message
				: undefined
	return { code, message }
}

/**
 * POST through the client's HTTP module with conservative retries:
 * network errors and 5xx retry with exponential backoff; 429 retries only
 * when Retry-After is short, otherwise returns retryAfterMs so the engine
 * can back the quest off without stalling the scan; 4xx return immediately.
 */
async function postQuest(
	rest: RestClient | null,
	url: string,
	body: unknown,
	log: EngineLog | undefined,
	maxAttempts = 2,
): Promise<QuestResponse> {
	if (!rest) {
		return { ok: false, status: 0, body: null, error: 'HTTP module unavailable' }
	}
	let last: QuestResponse = {
		ok: false,
		status: 0,
		body: null,
		error: 'Request failed',
	}
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		let response: any
		try {
			response = await rest.post({ url, body, retries: 1 })
		} catch (error) {
			const thrown = thrownResponse(error)
			if (!thrown) {
				log?.debug(`POST ${url} threw`, error)
				last = {
					ok: false,
					status: 0,
					body: null,
					error: error instanceof Error ? error.message : String(error),
				}
				if (attempt < maxAttempts) {
					await sleep(500 * 2 ** (attempt - 1))
					continue
				}
				break
			}
			// Discord's HTTP module throws error responses; treat the thrown
			// response like a returned failure so status and Retry-After
			// reach the engine instead of collapsing to a status-0 error.
			response = {
				ok: false,
				status: thrown.status,
				body: thrown.body,
				retryAfter: thrown.retryAfter,
				headers: thrown.headers,
			}
		}
		const status = response?.status ?? 0
		const responseBody = response?.body ?? null
		if (isOk(response)) {
			log?.debug(`POST ${url} -> HTTP ${status}, ok=true`)
			return { ok: true, status, body: responseBody }
		}
		const retryAfterMs = retryAfterMsFrom(response, responseBody, status)
		const details = errorDetails(responseBody)
		const result: QuestResponse = {
			ok: false,
			status,
			body: responseBody,
			...details,
			retryAfterMs: retryAfterMs > 0 ? retryAfterMs : undefined,
		}
		log?.debug(
			`POST ${url} -> HTTP ${status}, ok=false${details.code !== undefined ? `, code=${details.code}` : ''}`,
		)
		if (
			status === 429 &&
			retryAfterMs > 0 &&
			retryAfterMs <= 3_000 &&
			attempt < maxAttempts
		) {
			await sleep(retryAfterMs)
			last = result
			continue
		}
		if (status >= 500 && attempt < maxAttempts) {
			await sleep(500 * 2 ** (attempt - 1))
			last = result
			continue
		}
		return result
	}
	return last
}

export function defaultEnrollPayload(): Record<string, unknown> {
	return {
		location: QUEST_HOME_MOBILE,
		metadata_sealed: null,
		traffic_metadata_sealed: null,
	}
}

/**
 * Enrollment body: host payload (Discord's own ad metadata when found) with
 * the quest's own server-sealed blob taking priority when present.
 */
export function buildEnrollPayload(
	quest: Quest,
	hostPayload?: Record<string, unknown>,
): Record<string, unknown> {
	const body: Record<string, unknown> = {
		...defaultEnrollPayload(),
		...(hostPayload ?? {}),
	}
	if (quest?.trafficMetadataSealed) {
		body.traffic_metadata_sealed = quest.trafficMetadataSealed
	}
	return body
}

/** Claim body in the shape the real client sends, with the quest's sealed blob. */
export function buildClaimPayload(
	quest: Quest,
	hostPayload?: Record<string, unknown>,
): Record<string, unknown> {
	const body: Record<string, unknown> = {
		platform: 0,
		location: QUEST_HOME_MOBILE,
		is_targeted: false,
		metadata_sealed: null,
		traffic_metadata_sealed: quest?.trafficMetadataSealed ?? null,
		...(hostPayload ?? {}),
	}
	if (quest?.trafficMetadataSealed) {
		body.traffic_metadata_sealed = quest.trafficMetadataSealed
	}
	return body
}

export async function enrollQuest(
	rest: RestClient | null,
	questId: string,
	log?: EngineLog,
	payload?: Record<string, unknown>,
): Promise<QuestResponse> {
	const body = payload ?? defaultEnrollPayload()
	const result = await postQuest(rest, `/quests/${questId}/enroll`, body, log)
	if (!result.ok)
		log?.warn(`Enroll failed for quest ${questId}`, result.status, result.code, result.message)
	return result
}

export async function reportVideoProgress(
	rest: RestClient | null,
	questId: string,
	timestampSeconds: number,
	log?: EngineLog,
): Promise<QuestResponse> {
	// Fractional seconds like Discord's own player, rounded to milliseconds.
	const timestamp = Math.round(timestampSeconds * 1000) / 1000
	const result = await postQuest(
		rest,
		`/quests/${questId}/video-progress`,
		{ timestamp },
		log,
	)
	log?.debug(
		`video progress ${questId}: reported ${timestamp}s, HTTP ${result.status}, ok=${result.ok}`,
	)
	if (!result.ok)
		log?.warn(`Video progress failed for quest ${questId}`, result.status, result.code, result.message)
	return result
}

const executablePathCache = new Map<string, string | null>()

/**
 * Resolve a Windows executable path for a game quest, the way Venus does:
 * pick a real game exe from GET /applications/public, never a launcher,
 * test, setup or helper binary, ranked so paths without a folder come last.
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
		const rank = (name: string) =>
			(/(^|[/_.-])(test|launcher|crash|helper|setup|update|install|unins)/i.test(name)
				? 2
				: 0) + (name.includes('/') ? 0 : 1)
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
			.filter((name: string) => !/(^|\/)\.\.(\/|$)/.test(name))
		names.sort((a: string, b: string) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
		if (names.length) {
			const parts = names[0].split('/').filter(Boolean)
			if (parts.length >= 2) {
				path = parts.slice(-2).join('/')
			} else {
				const folder = String(app?.name ?? '')
					.toLowerCase()
					.replace(/[<>:"/\\|?*]/g, '')
					.trim()
				path = folder ? `${folder}/${parts[0]}` : null
			}
		}
		log?.debug(
			`executable lookup for application ${applicationId}: ${
				path ?? 'no suitable Windows executable found'
			}`,
		)
		// Only cache a successful answer.
		if (response?.body != null) {
			if (executablePathCache.size >= 64) {
				const oldest = executablePathCache.keys().next().value
				if (oldest !== undefined) executablePathCache.delete(oldest)
			}
			executablePathCache.set(applicationId, path)
		}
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
	response: QuestResponse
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
	const result = await postQuest(rest, `/quests/${questId}/heartbeat`, body, log)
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
		response: result,
	}
}

export async function claimQuest(
	rest: RestClient | null,
	questId: string,
	log?: EngineLog,
	payload?: Record<string, unknown>,
): Promise<QuestResponse> {
	let primary = await postQuest(
		rest,
		`/quests/${questId}/claim-reward`,
		payload ?? {},
		log,
		1,
	)
	log?.debug(
		`claim ${questId} via claim-reward: HTTP ${primary.status}, ok=${primary.ok}`,
	)
	if (primary.ok) return primary
	if (
		primary.status === 400 &&
		payload &&
		Object.keys(payload).length > 0
	) {
		const retry = await postQuest(
			rest,
			`/quests/${questId}/claim-reward`,
			{},
			log,
			1,
		)
		log?.debug(
			`claim ${questId} retried with empty body: HTTP ${retry.status}, ok=${retry.ok}`,
		)
		if (retry.ok) return retry
		primary = retry
	}
	if (primary.status === 404) {
		const legacy = await postQuest(
			rest,
			`/quests/${questId}/claim`,
			{},
			log,
			1,
		)
		log?.debug(
			`claim ${questId} via legacy claim: HTTP ${legacy.status}, ok=${legacy.ok}`,
		)
		if (legacy.ok) return legacy
		log?.warn(`Claim failed for quest ${questId}`, legacy.status, legacy.code, legacy.message)
		return legacy
	}
	log?.warn(`Claim failed for quest ${questId}`, primary.status, primary.code, primary.message)
	return primary
}
