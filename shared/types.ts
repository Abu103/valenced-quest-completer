/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Platform-neutral Discord quest model and protocol helpers. This folder
 * imports nothing from Valenced, Vencord or React Native, so the same code
 * can be bundled into the Valenced plugin and into desktop clients.
 *
 * Protocol knowledge is adapted from KornolQuest Mobile (Talya, Etorix and
 * contributors, GPL-3.0-or-later), desktop Questify, Orion's public docs and
 * Venus Patches' quest completer.
 */

export interface QuestTask {
	type: string
	/** Seconds of progress required (video seconds, play seconds, ...). */
	target: number
	applications?: Array<{ id: string; name?: string }>
	externalIds?: string[]
}

export interface QuestUserStatus {
	enrolledAt: string | null
	completedAt: string | null
	claimedAt: string | null
	/** Progress per task type: { WATCH_VIDEO: { value: number } }. */
	progress: Record<string, { value?: number } | undefined>
}

export type RewardCategory =
	| 'nitro'
	| 'currency'
	| 'avatar_decoration'
	| 'game_item'

export interface QuestReward {
	name: string
	orbQuantity: number
	categories: RewardCategory[]
}

export interface Quest {
	id: string
	name: string
	expiresAt: string | null
	/** Raw task map keyed by task type, as Discord delivers it. */
	tasks: Record<string, QuestTask | undefined>
	userStatus: QuestUserStatus | null
	reward: QuestReward
	/** Server-sealed attribution blob delivered with the quest list. */
	trafficMetadataSealed: string | null
	/** Config feature flags, e.g. 36 = MOBILE_ACTIVITY_QUEST. */
	features: number[]
	/** The untouched object, for debugging and forward compatibility. */
	raw: any
}

export interface RestQuestList {
	quests: Quest[]
	excludedQuestIds: string[]
	accessSuspendedUntil: string | null
	enrollmentBlockedUntil: string | null
	source: 'store' | 'rest'
}

export type SpeedMode = 'realtime' | 'balanced' | 'fast'

export type RewardFilter = 'any' | RewardCategory

export interface QuestCompleterSettings {
	/** Global pause: the engine idles while on. */
	paused: boolean
	autoEnroll: boolean
	autoComplete: boolean
	/**
	 * Off by default: neither desktop Questify nor Venus claims rewards in
	 * code, both leave claiming to a manual tap in the Quests screen.
	 */
	autoClaim: boolean
	rewardFilter: RewardFilter
	/** Quest ids the user told the plugin to leave alone. */
	ignoredQuestIds: string[]
	speedMode: SpeedMode
	/**
	 * Experimental heartbeat progress for PLAY_ON_DESKTOP / PLAY_ACTIVITY.
	 * Phone-identity heartbeats are expected to be refused (HTTP 401) on
	 * many accounts, so this ships off.
	 */
	experimentalHeartbeats: boolean
	/** Engine scan interval, seconds. */
	pollIntervalSeconds: number
	/** Toast when a quest completes. */
	notifyCompleted: boolean
	debugMode: boolean
}

export const defaultSettings: QuestCompleterSettings = {
	paused: false,
	autoEnroll: true,
	autoComplete: true,
	autoClaim: false,
	rewardFilter: 'any',
	ignoredQuestIds: [],
	speedMode: 'balanced',
	experimentalHeartbeats: false,
	pollIntervalSeconds: 60,
	notifyCompleted: true,
	debugMode: false,
}

export const QUEST_HOME_MOBILE = 12

export const VIDEO_TASKS = ['WATCH_VIDEO_ON_MOBILE', 'WATCH_VIDEO'] as const

export const HEARTBEAT_TASKS: Record<
	string,
	{ kind: 'play' | 'activity' }
> = {
	PLAY_ON_DESKTOP: { kind: 'play' },
	PLAY_ON_DESKTOP_V2: { kind: 'play' },
	PLAY_ACTIVITY: { kind: 'activity' },
}

export type VideoTaskChoice = {
	kind: 'video'
	taskType: string
	target: number
}

export type HeartbeatTaskChoice = {
	kind: 'play' | 'activity'
	taskType: string
	target: number
	applicationId: string
}

export type TaskChoice = VideoTaskChoice | HeartbeatTaskChoice | null

export interface RestResponse {
	ok?: boolean
	status?: number
	body?: any
}

export interface RestClient {
	get(options: {
		url: string
		query?: Record<string, unknown>
		retries?: number
		headers?: Record<string, string>
	}): Promise<RestResponse>
	post(options: {
		url: string
		body?: unknown
		retries?: number
		headers?: Record<string, string>
	}): Promise<RestResponse>
}

export interface QuestStoreShape {
	quests?: Map<string, any> | Record<string, any>
	excludedQuests?: Map<string, any> | Record<string, any>
	getQuests?: () => any
	getQuest?: (questId: string) => any
	isQuestAccessSuspended?: boolean | (() => boolean)
	questAccessSuspendedUntil?: string | null
	questEnrollmentBlockedUntil?: string | null
	enrollmentBlockedUntil?: string | null
}

export interface EngineLog {
	info(...args: unknown[]): void
	warn(...args: unknown[]): void
	error(...args: unknown[]): void
	debug(...args: unknown[]): void
}

export type ServerStatusKind = 'enroll' | 'video' | 'heartbeat' | 'claim'

export interface EngineHost {
	getRest(): RestClient | null
	getStore(): QuestStoreShape | null
	getSettings(): QuestCompleterSettings
	log: EngineLog
	notify(message: string, tone?: 'default' | 'success' | 'critical'): void
	/** Optional desktop-metadata enrollment body (Valenced adapter). */
	getEnrollPayload?(
		questId: string,
		quest?: Quest,
	): Record<string, unknown> | undefined
	/** Optional host claim metadata; the quest sealed blob is applied by the engine. */
	getClaimPayload?(
		questId: string,
		quest?: Quest,
	): Record<string, unknown> | undefined
	/**
	 * Optional client sync: mirror a server reply into Discord's stores and
	 * return the normalized user status to overlay until the store catches
	 * up.
	 */
	applyServerStatus?(
		kind: ServerStatusKind,
		questId: string,
		body: any,
	): QuestUserStatus | null
	/** Optional: ask the client to refetch its quest list. */
	refreshQuests?(force?: boolean): void
	/** Optional desktop-identity REST client for play/activity heartbeats. */
	getDesktopRest?(): RestClient | null
	/** Optional: whether the app is in the foreground. undefined = unknown. */
	isAppActive?(): boolean | undefined
}

export type QuestState =
	| 'not-enrolled'
	| 'enrolled'
	| 'completed'
	| 'claimed'
	| 'ignored'
	| 'expired'
	| 'unsupported'

export interface QuestDisplayRow {
	id: string
	name: string
	detail: string
	reward: string
	state: QuestState
	taskKind: 'video' | 'play' | 'activity' | null
	ignored: boolean
	canEnroll: boolean
	canRun: boolean
	canClaim: boolean
}

export interface EngineStatus {
	paused: boolean
	suspended: boolean
	suspendedUntil: string | null
	enrollmentBlockedUntil: string | null
	trackedCount: number
	completedCount: number
	lastScanAt: string | null
	lastError: string | null
	runningQuestId: string | null
	runningQuestName: string | null
	enrolledCount: number
	claimableCount: number
}
