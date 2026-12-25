/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Platform-neutral Discord quest model and protocol helpers. This folder
 * imports nothing from Valenced, Vencord or React Native, so the same code
 * can be bundled into the Valenced plugin and into desktop clients.
 *
 * Protocol knowledge is adapted from KornolQuest Mobile (Talya, Etorix and
 * contributors, GPL-3.0-or-later), which in turn ports desktop Questify and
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

export interface Quest {
	id: string
	name: string
	expiresAt: string | null
	/** Raw task map keyed by task type, as Discord delivers it. */
	tasks: Record<string, QuestTask | undefined>
	userStatus: QuestUserStatus | null
	/** The untouched object, for debugging and forward compatibility. */
	raw: any
}

export type SpeedMode = 'realtime' | 'balanced' | 'fast'

export interface QuestCompleterSettings {
	autoEnroll: boolean
	autoComplete: boolean
	/**
	 * Off by default: neither desktop Questify nor Venus claims rewards in
	 * code, both leave claiming to a manual tap in the Quests screen.
	 */
	autoClaim: boolean
	speedMode: SpeedMode
	/**
	 * Experimental heartbeat progress for PLAY_ON_DESKTOP / PLAY_ACTIVITY.
	 * Phone-identity heartbeats are expected to be refused (HTTP 401) on
	 * many accounts, so this ships off.
	 */
	experimentalHeartbeats: boolean
	/** Engine scan interval, seconds. */
	pollIntervalSeconds: number
	debugMode: boolean
}

export const defaultSettings: QuestCompleterSettings = {
	autoEnroll: true,
	autoComplete: true,
	autoClaim: false,
	speedMode: 'balanced',
	experimentalHeartbeats: false,
	pollIntervalSeconds: 60,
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
	}): Promise<RestResponse>
	post(options: {
		url: string
		body?: unknown
		retries?: number
	}): Promise<RestResponse>
}

export interface QuestStoreShape {
	quests?: Map<string, any> | Record<string, any>
	excludedQuests?: Map<string, any> | Record<string, any>
	getQuests?: () => any
	getQuest?: (questId: string) => any
	isQuestAccessSuspended?: boolean | (() => boolean)
}

export interface EngineLog {
	info(...args: unknown[]): void
	warn(...args: unknown[]): void
	error(...args: unknown[]): void
	debug(...args: unknown[]): void
}

export interface QuestDisplayRow {
	id: string
	name: string
	detail: string
}
