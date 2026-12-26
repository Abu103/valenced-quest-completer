/*
 * Badge Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Discord activity badge payload builders and ledger helpers, adapted from
 * Venus Patches' Badge Completer and BadgeFarmer's behavior notes.
 */

import type { DesktopContext } from './desktop'

export const BADGE_HEARTBEAT_MS = 5 * 60 * 1000
export const BADGE_ACTIVITY_MS = 30 * 60 * 1000
export const BADGE_MAX_DURATION_MS = 35 * 60 * 1000
export const BADGE_VARIETY_TOP = 100
export const BADGE_PID = 9480
export const BADGES_MAX_PLAYED = 2000

export interface BadgeGame {
	id: string
	name: string
	exePath: string
	distributor: string
	sku: string | null
	iconHash: string | null
}

export const BADGE_FALLBACK_GAMES: BadgeGame[] = [
	{
		id: '1402418491272986635',
		name: 'Minecraft',
		exePath: 'content/minecraft.exe',
		distributor: 'microsoft',
		sku: null,
		iconHash: '166fbad351ecdd02d11a3b464748f66b',
	},
	{
		id: '1158877933042143272',
		name: 'Counter-Strike 2',
		exePath: 'win64/cs2.exe',
		distributor: 'steam',
		sku: null,
		iconHash: '558f5a26ecb3b17c3dea3d15c1df537a',
	},
	{
		id: '356875988589740042',
		name: 'Dota 2',
		exePath: 'dota2.exe',
		distributor: 'steam',
		sku: null,
		iconHash: '6b4b3fa4c83555d3008de69d33a60588',
	},
]

export interface BadgeLedger {
	version: 1
	played: Record<string, { firstAt: number; lastAt: number }>
	secondsSession: number
}

export function emptyLedger(): BadgeLedger {
	return { version: 1, played: {}, secondsSession: 0 }
}

function capPlayed(
	played: Record<string, { firstAt: number; lastAt: number }>,
): Record<string, { firstAt: number; lastAt: number }> {
	const entries = Object.entries(played)
	if (entries.length <= BADGES_MAX_PLAYED) return played
	entries.sort((a, b) => a[1].lastAt - b[1].lastAt)
	const kept: Record<string, { firstAt: number; lastAt: number }> = {}
	for (const [id, times] of entries.slice(entries.length - BADGES_MAX_PLAYED)) {
		kept[id] = times
	}
	return kept
}

export function parseLedger(raw: unknown): BadgeLedger {
	const input = (raw && typeof raw === 'object' ? raw : {}) as any
	const played: Record<string, { firstAt: number; lastAt: number }> = {}
	if (input.played && typeof input.played === 'object') {
		for (const [id, value] of Object.entries(input.played)) {
			if (!id || !value || typeof value !== 'object') continue
			const firstAt = Number((value as any).firstAt)
			const lastAt = Number((value as any).lastAt)
			if (!Number.isFinite(firstAt) || !Number.isFinite(lastAt)) continue
			played[id] = { firstAt, lastAt }
		}
	}
	const secondsSession = Number(input.secondsSession)
	return {
		version: 1,
		played: capPlayed(played),
		secondsSession:
			Number.isFinite(secondsSession) && secondsSession > 0
				? secondsSession
				: 0,
	}
}

export function markPlayed(
	ledger: BadgeLedger,
	gameId: string,
	now: number,
): BadgeLedger {
	const previous = ledger.played[gameId]
	const played = {
		...ledger.played,
		[gameId]: {
			firstAt: previous?.firstAt ?? now,
			lastAt: now,
		},
	}
	return { ...ledger, played: capPlayed(played) }
}

export function parseDetectableGames(raw: unknown): BadgeGame[] {
	const list = Array.isArray(raw)
		? raw
		: Array.isArray((raw as any)?.games)
			? (raw as any).games
			: Array.isArray((raw as any)?.detectable_games)
				? (raw as any).detectable_games
				: []
	const games: BadgeGame[] = []
	const seen = new Set<string>()
	for (const entry of list) {
		if (!entry || typeof entry !== 'object') continue
		const item = entry as any
		const id = item.id != null ? String(item.id) : ''
		const name = typeof item.name === 'string' ? item.name.trim() : ''
		if (!id || !name || seen.has(id)) continue
		let exePath = ''
		const executables = Array.isArray(item.executables) ? item.executables : []
		if (executables.length) {
			const win = executables.find(
				(e: any) =>
					(typeof e === 'string' || e?.os === 'win32' || !e?.os) &&
					typeof (typeof e === 'string' ? e : e.name) === 'string' &&
					/\.exe$/i.test(typeof e === 'string' ? e : e.name),
			)
			if (win)
				exePath = String(typeof win === 'string' ? win : win.name)
					.replace(/^>/, '')
					.replace(/\\/g, '/')
					.toLowerCase()
		}
		if (!exePath && typeof item.executable_path === 'string')
			exePath = item.executable_path.replace(/\\/g, '/').toLowerCase()
		if (!exePath) continue
		const skus = Array.isArray(item.skus) ? item.skus : []
		const sku = skus.find(
			(s: any) =>
				s &&
				['steam', 'epic', 'battlenet', 'riot', 'gog', 'origin', 'uplay', 'discord', 'microsoft'].includes(
					String(s.distributor ?? ''),
				),
		) ?? skus[0]
		const distributor = String(
			sku?.distributor ?? item.distributor ?? 'steam',
		)
		const skuId =
			sku?.sku_id ?? sku?.skuId ?? item.sku_id ?? item.skuId ?? null
		const iconHash =
			item.icon_hash ?? item.iconHash ?? item.icon ?? item.game_icon ?? null
		seen.add(id)
		games.push({
			id,
			name,
			exePath,
			distributor,
			sku: skuId != null ? String(skuId) : null,
			iconHash: typeof iconHash === 'string' ? iconHash : null,
		})
	}
	return games
}

export function pickNextGame(
	catalog: BadgeGame[],
	ledger: BadgeLedger,
	avoidIds?: Set<string>,
	random: () => number = Math.random,
): BadgeGame | null {
	const pool = catalog && catalog.length ? catalog : BADGE_FALLBACK_GAMES
	const allowed = pool.filter(g => !avoidIds?.has(g.id))
	const unplayed = allowed.filter(g => !ledger.played[g.id])
	const choices = unplayed.length ? unplayed : allowed
	if (!choices.length) return null
	const index = Math.floor(random() * choices.length)
	return choices[Math.min(choices.length - 1, Math.max(0, index))]
}

export interface BadgeScienceEvent {
	type: 'launch_game' | 'running_game_heartbeat'
	properties: Record<string, unknown>
}

let sequenceSeed = 0
export function nextBadgeSequence(): number {
	sequenceSeed += 1
	return sequenceSeed
}

function commonEventProperties(
	ctx: DesktopContext,
	now: number,
	seq: number,
): Record<string, unknown> {
	return {
		client_track_timestamp: now,
		client_heartbeat_session_id: ctx.sessionId,
		event_sequence_number: seq,
		launch_signature: ctx.signature,
		client_app_state: 'unfocused',
		client_send_timestamp: now,
	}
}

export function buildLaunchEvent(
	game: BadgeGame,
	ctx: DesktopContext,
	now: number,
	seq: number,
): BadgeScienceEvent {
	return {
		type: 'launch_game',
		properties: {
			...commonEventProperties(ctx, now, seq),
			game: game.name,
			game_id: game.id,
			verified: true,
			elevated: false,
			is_launcher: false,
			game_platform: 'desktop',
			detection_method: 'verified_game',
			distributor: game.distributor,
			is_overlay_enabled: false,
			is_overlay_game_enabled: false,
			is_overlay_game_source: 'OOP_DEFAULT_DATABASE',
			fullscreen_type: 'UNKNOWN',
			hardware_display_count: 1,
			overlay_method: 'Disabled',
			activity_status_enabled: true,
			activity_status_shared_guilds: [],
			current_user_status: 'online',
			game_detection_enabled: true,
			executable_path: game.exePath,
			voice_channel_id: null,
			voice_channel_type: null,
			voice_channel_bitrate: null,
			voice_channel_guild_id: null,
			distributor_game_id: game.sku,
			hidden_by_distributor: false,
			game_metadata: null,
		},
	}
}

export function buildHeartbeatEvent(
	game: BadgeGame,
	entry: { sessionId: string; startedAt: number; heartbeatAt: number },
	initial: boolean,
	final: boolean,
	now: number,
	seq: number,
	ctx: DesktopContext,
): BadgeScienceEvent {
	const tracked = initial
		? 0
		: Math.max(
				0,
				Math.min(
					2 * BADGE_HEARTBEAT_MS,
					Math.round(now - entry.heartbeatAt),
				),
			)
	return {
		type: 'running_game_heartbeat',
		properties: {
			...commonEventProperties(ctx, now, seq),
			game_id: game.id,
			game_name: game.name,
			game_distributor: game.distributor,
			game_distributor_game_id: game.sku,
			game_metadata: null,
			game_executable: game.exePath,
			game_detection_enabled: true,
			initial_heartbeat: initial,
			final_heartbeat: final,
			game_session_id: entry.sessionId,
			duration_tracked_ms: tracked,
			rtc_connection_id: null,
			media_session_id: null,
			discord_window_state: 'hidden',
		},
	}
}

export function buildActivitiesBody(input: {
	game: BadgeGame
	token: string | null
	durationSeconds: number
	closed: boolean
	sessionId: string | null
	mediaSessionId?: string | null
}): Record<string, unknown> {
	const maxSeconds = Math.floor(BADGE_MAX_DURATION_MS / 1000)
	const duration = Math.max(
		0,
		Math.min(maxSeconds, Math.floor(input.durationSeconds)),
	)
	return {
		application_id: input.game.id,
		distributor: input.game.distributor || 'steam',
		share_activity: true,
		token: input.token,
		duration,
		closed: input.closed,
		exePath: input.game.exePath,
		voice_channel_id: null,
		session_id: input.sessionId,
		media_session_id: input.mediaSessionId ?? null,
	}
}
