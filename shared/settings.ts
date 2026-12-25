/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
	defaultSettings,
	type QuestCompleterSettings,
	type SpeedMode,
} from './types'

const SPEED_MODES: SpeedMode[] = ['realtime', 'balanced', 'fast']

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
	return {
		autoEnroll: bool(input.autoEnroll, defaultSettings.autoEnroll),
		autoComplete: bool(input.autoComplete, defaultSettings.autoComplete),
		autoClaim: bool(input.autoClaim, defaultSettings.autoClaim),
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
		debugMode: bool(input.debugMode, defaultSettings.debugMode),
	}
}

/**
 * Video report pacing. The server caps credited progress at elapsed wall
 * time since enrollment plus ~10s regardless of report rate, so these
 * modes only change report step size and polling interval.
 */
export function videoPacing(mode: SpeedMode): {
	stepSeconds: number
	intervalMs: number
} {
	switch (mode) {
		case 'realtime':
			return { stepSeconds: 7, intervalMs: 5_000 }
		case 'fast':
			return { stepSeconds: 30, intervalMs: 15_000 }
		case 'balanced':
		default:
			return { stepSeconds: 15, intervalMs: 10_000 }
	}
}

export function nextSpeedMode(mode: SpeedMode): SpeedMode {
	const index = SPEED_MODES.indexOf(mode)
	return SPEED_MODES[(index + 1) % SPEED_MODES.length]
}
