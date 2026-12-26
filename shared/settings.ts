/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
	defaultSettings,
	type QuestCompleterSettings,
	type RewardFilter,
	type SpeedMode,
} from './types'

const SPEED_MODES: SpeedMode[] = ['realtime', 'balanced', 'fast']
const REWARD_FILTERS: RewardFilter[] = [
	'any',
	'nitro',
	'currency',
	'avatar_decoration',
	'game_item',
]

/** Seconds of leeway the server allows video progress ahead of wall time since enrollment. */
export const VIDEO_LEEWAY_SECONDS = 10

export const MIN_POLL_SECONDS = 15
export const MAX_POLL_SECONDS = 3600

/**
 * Merge a stored settings blob over the defaults and coerce bad values,
 * so an older or hand-edited storage file can never break the engine.
 */
export function normalizeSettings(raw: unknown): QuestCompleterSettings {
	const input = (
		raw && typeof raw === 'object' ? raw : {}
	) as Partial<QuestCompleterSettings>
	const bool = (value: unknown, fallback: boolean) =>
		typeof value === 'boolean' ? value : fallback
	const interval =
		typeof input.pollIntervalSeconds === 'number' &&
		Number.isFinite(input.pollIntervalSeconds)
			? Math.round(input.pollIntervalSeconds)
			: defaultSettings.pollIntervalSeconds
	const ignored = Array.isArray(input.ignoredQuestIds)
		? [...new Set(input.ignoredQuestIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
		: []
	return {
		paused: bool(input.paused, defaultSettings.paused),
		autoEnroll: bool(input.autoEnroll, defaultSettings.autoEnroll),
		autoComplete: bool(input.autoComplete, defaultSettings.autoComplete),
		autoClaim: bool(input.autoClaim, defaultSettings.autoClaim),
		rewardFilter: REWARD_FILTERS.includes(input.rewardFilter as RewardFilter)
			? (input.rewardFilter as RewardFilter)
			: defaultSettings.rewardFilter,
		ignoredQuestIds: ignored,
		speedMode: SPEED_MODES.includes(input.speedMode as SpeedMode)
			? (input.speedMode as SpeedMode)
			: defaultSettings.speedMode,
		experimentalHeartbeats: bool(
			input.experimentalHeartbeats,
			defaultSettings.experimentalHeartbeats,
		),
		pollIntervalSeconds: Math.min(
			MAX_POLL_SECONDS,
			Math.max(MIN_POLL_SECONDS, interval),
		),
		notifyCompleted: bool(
			input.notifyCompleted,
			defaultSettings.notifyCompleted,
		),
		debugMode: bool(input.debugMode, defaultSettings.debugMode),
	}
}

/**
 * Video report pacing. Like Discord's own video player, a report goes out
 * once the played position passes the last one by a few seconds, carrying
 * the current position itself. The server caps credited progress at wall
 * time since enrollment plus ~10s, so modes only change how often we ask.
 */
export function videoPacing(mode: SpeedMode): {
	minStepSeconds: number
	maxStepSeconds: number
	pollMs: number
} {
	switch (mode) {
		case 'realtime':
			return { minStepSeconds: 6, maxStepSeconds: 8, pollMs: 1_250 }
		case 'fast':
			return { minStepSeconds: 25, maxStepSeconds: 35, pollMs: 4_000 }
		case 'balanced':
		default:
			return { minStepSeconds: 12, maxStepSeconds: 18, pollMs: 3_000 }
	}
}

export function nextSpeedMode(mode: SpeedMode): SpeedMode {
	const index = SPEED_MODES.indexOf(mode)
	return SPEED_MODES[(index + 1) % SPEED_MODES.length]
}
