/*
 * Badge Completer - shared badge payload tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { createDesktopContext } from '../shared/desktop'
import {
	BADGE_FALLBACK_GAMES,
	BADGE_HEARTBEAT_MS,
	buildActivitiesBody,
	buildHeartbeatEvent,
	buildLaunchEvent,
	markPlayed,
	parseDetectableGames,
	parseLedger,
	pickNextGame,
	type BadgeGame,
} from '../shared/badges'

const NOW = Date.parse('2026-12-26T12:00:00Z')
const ctx = createDesktopContext(NOW)

function game(id: string, name = `Game ${id}`): BadgeGame {
	return {
		id,
		name,
		exePath: `folder/game${id}.exe`,
		distributor: 'steam',
		sku: 'sku-1',
		iconHash: 'hash',
	}
}

describe('parseDetectableGames', () => {
	it('picks Windows executable paths and skips bad entries', () => {
		const raw = [
			{
				id: '140',
				name: 'Minecraft',
				executables: [{ name: 'content/minecraft.exe', os: 'win32' }],
				skus: [{ distributor: 'microsoft', sku_id: 'sku1' }],
				icon_hash: 'abc',
			},
			{ id: '141', executables: [{ name: 'x.exe' }] },
			{
				id: '142',
				name: 'NoExe',
				executables: [{ name: 'linux.bin', os: 'linux' }],
			},
			{
				id: '140',
				name: 'Duplicate',
				executable_path: 'dup.exe',
			},
		]
		const games = parseDetectableGames(raw)
		expect(games.map(g => g.id)).toEqual(['140'])
		expect(games[0]).toEqual({
			id: '140',
			name: 'Minecraft',
			exePath: 'content/minecraft.exe',
			distributor: 'microsoft',
			sku: 'sku1',
			iconHash: 'abc',
		})
	})

	it('returns an empty list for garbage input', () => {
		expect(parseDetectableGames(null)).toEqual([])
		expect(parseDetectableGames({})).toEqual([])
	})
})

describe('ledger', () => {
	it('tolerates garbage and caps played entries at 2000', () => {
		expect(parseLedger(null)).toEqual({
			version: 1,
			played: {},
			secondsSession: 0,
		})
		const played: Record<string, { firstAt: number; lastAt: number }> = {}
		for (let i = 0; i < 2100; i++) {
			played[`g${i}`] = { firstAt: i, lastAt: i }
		}
		const ledger = parseLedger({ version: 1, played, secondsSession: 42 })
		expect(Object.keys(ledger.played).length).toBe(2000)
		expect(ledger.played.g0).toBeUndefined()
		expect(ledger.played.g2099).toEqual({ firstAt: 2099, lastAt: 2099 })
		expect(ledger.secondsSession).toBe(42)
	})

	it('markPlayed is immutable', () => {
		const empty = parseLedger(null)
		const once = markPlayed(empty, 'g1', 1000)
		expect(empty.played).toEqual({})
		expect(once.played.g1).toEqual({ firstAt: 1000, lastAt: 1000 })
		const twice = markPlayed(once, 'g1', 2000)
		expect(once.played.g1).toEqual({ firstAt: 1000, lastAt: 1000 })
		expect(twice.played.g1).toEqual({ firstAt: 1000, lastAt: 2000 })
	})
})

describe('pickNextGame', () => {
	it('prefers unplayed games and falls back to the fallback list', () => {
		const catalog = [game('1'), game('2')]
		const ledger = markPlayed(parseLedger(null), '1', NOW)
		const picked = pickNextGame(catalog, ledger, undefined, () => 0)
		expect(picked?.id).toBe('2')
		const fallback = pickNextGame([], parseLedger(null), undefined, () => 0)
		expect(fallback).toEqual(BADGE_FALLBACK_GAMES[0])
		expect(fallback?.id).toBeTruthy()
	})

	it('avoids games in the avoid set', () => {
		const catalog = [game('1'), game('2'), game('3')]
		const picked = pickNextGame(
			catalog,
			parseLedger(null),
			new Set(['1']),
			() => 0,
		)
		expect(picked?.id).toBe('2')
	})
})

describe('badge event builders', () => {
	it('buildLaunchEvent matches desktop launch_game fields', () => {
		const g = game('140', 'Minecraft')
		const event = buildLaunchEvent(g, ctx, NOW, 5)
		expect(event.type).toBe('launch_game')
		expect(event.properties.game_id).toBe('140')
		expect(event.properties.game).toBe('Minecraft')
		expect(event.properties.executable_path).toBe(g.exePath)
		expect(event.properties.game_platform).toBe('desktop')
		expect(event.properties.detection_method).toBe('verified_game')
		expect(event.properties.client_app_state).toBe('unfocused')
		expect(event.properties.launch_signature).toBe(ctx.signature)
		expect(event.properties.event_sequence_number).toBe(5)
		expect(event.properties.client_track_timestamp).toBe(NOW)
	})

	it('buildHeartbeatEvent clamps tracked duration and marks initial/final', () => {
		const g = game('140')
		const entry = {
			sessionId: 'session-1',
			startedAt: NOW - 20 * 60_000,
			heartbeatAt: NOW - 20 * 60_000,
		}
		const event = buildHeartbeatEvent(g, entry, true, false, NOW, 2, ctx)
		expect(event.type).toBe('running_game_heartbeat')
		expect(event.properties.duration_tracked_ms).toBe(0)
		expect(event.properties.initial_heartbeat).toBe(true)
		expect(event.properties.final_heartbeat).toBe(false)
		expect(event.properties.game_session_id).toBe('session-1')
		const mid = buildHeartbeatEvent(g, entry, false, false, NOW, 3, ctx)
		expect(mid.properties.initial_heartbeat).toBe(false)
		expect(mid.properties.duration_tracked_ms).toBe(2 * BADGE_HEARTBEAT_MS)
		const recent = buildHeartbeatEvent(
			g,
			{ ...entry, heartbeatAt: NOW - 5_000 },
			false,
			true,
			NOW,
			4,
			ctx,
		)
		expect(recent.properties.final_heartbeat).toBe(true)
		expect(recent.properties.duration_tracked_ms).toBe(5_000)
	})

	it('buildActivitiesBody clamps duration and includes required fields', () => {
		const g = game('140')
		const base = buildActivitiesBody({
			game: g,
			token: 'act-1',
			durationSeconds: -5,
			closed: false,
			sessionId: 'sess',
		})
		expect(base.duration).toBe(0)
		expect(base.application_id).toBe('140')
		expect(base.distributor).toBe('steam')
		expect(base.share_activity).toBe(true)
		expect(base.exePath).toBe(g.exePath)
		expect(base.session_id).toBe('sess')
		expect(base.token).toBe('act-1')
		const long = buildActivitiesBody({
			game: g,
			token: null,
			durationSeconds: 9_999_999,
			closed: true,
			sessionId: null,
			mediaSessionId: 'media-1',
		})
		expect(long.duration).toBe(2100)
		expect(long.closed).toBe(true)
		expect(long.media_session_id).toBe('media-1')
		expect(long.voice_channel_id).toBeNull()
	})
})
