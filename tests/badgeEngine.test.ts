/*
 * Badge Completer - engine tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
	BadgeEngine,
	defaultBadgeSettings,
	type BadgeHost,
	type BadgeSettings,
} from '../shared/badgeEngine'
import type { BadgeGame, BadgeLedger } from '../shared/badges'
import { emptyLedger } from '../shared/badges'
import { DebugLog } from '../shared/log'
import type { RestClient, RestResponse } from '../shared/types'

const NOW = Date.parse('2026-12-26T12:00:00Z')
const flush = async () => {
	await Promise.resolve()
	await Promise.resolve()
	await new Promise(resolve => setTimeout(resolve, 0))
}

function game(id: string): BadgeGame {
	return {
		id,
		name: `Game ${id}`,
		exePath: `folder/game${id}.exe`,
		distributor: 'steam',
		sku: null,
		iconHash: null,
	}
}

function makeClock() {
	let now = NOW
	let nextId = 1
	const timers = new Map<number, { at: number; fn: () => void }>()
	return {
		now: () => now,
		setTimer: (fn: () => void, ms: number) => {
			const id = nextId++
			timers.set(id, { at: now + ms, fn })
			return id
		},
		clearTimer: (id: any) => {
			timers.delete(Number(id))
		},
		async advance(ms: number) {
			const target = now + ms
			while (true) {
				let next: { id: number; at: number; fn: () => void } | null = null
				for (const [id, timer] of timers) {
					if (timer.at > target) continue
					if (!next || timer.at < next.at) next = { id, ...timer }
				}
				if (!next) break
				timers.delete(next.id)
				now = next.at
				next.fn()
				await flush()
			}
			now = target
		},
	}
}

function setupBadge(
	opts: {
		catalog?: BadgeGame[]
		settings?: Partial<BadgeSettings>
		desktopAvailable?: boolean
		token?: string | null
		sciencePost?: (
			options: any,
			record: (entry: { method: string; options: any }) => void,
		) => Promise<RestResponse>
	} = {},
) {
	const clock = makeClock()
	const sciencePosts: any[] = []
	const activityPosts: any[] = []
	const presence: Array<{ game: BadgeGame | null; slot: number }> = []
	let ledger: BadgeLedger = emptyLedger()
	const settings: BadgeSettings = {
		...defaultBadgeSettings,
		enabled: true,
		...opts.settings,
	}
	const desktopRest: RestClient = {
		get: async () => ({ ok: true, status: 200, body: [] }),
		post: async (options: any) => {
			if (options.url === '/science') {
				sciencePosts.push(options)
				if (opts.sciencePost) return opts.sciencePost(options, () => {})
				return { ok: true, status: 200, body: {} }
			}
			if (options.url === '/activities') {
				activityPosts.push(options)
				return { ok: true, status: 200, body: { token: 'act-1' } }
			}
			return { ok: true, status: 200, body: {} }
		},
	}
	const host: BadgeHost = {
		log: new DebugLog(),
		notify: () => {},
		getDesktopRest: () => (opts.desktopAvailable === false ? null : desktopRest),
		getPhoneRest: () => desktopRest,
		getSettings: () => settings,
		getAnalyticsToken: async () =>
			opts.token === undefined ? 'an-1' : opts.token,
		getAuthorization: () => 'auth-token',
		getSessionId: () => 'sess-1',
		dispatchPresence: (g, slot) => presence.push({ game: g, slot }),
		loadCatalog: async () => opts.catalog ?? [game('g1'), game('g2')],
		storage: {
			get: async () => ledger,
			set: async next => {
				ledger = next
			},
		},
	}
	const engine = new BadgeEngine(host, {
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		random: () => 0,
	})
	return {
		engine,
		clock,
		sciencePosts,
		activityPosts,
		presence,
		getLedger: () => ledger,
		settings,
	}
}

describe('BadgeEngine', () => {
	it('start opens one game with presence, launch_game, initial heartbeat and activities', async () => {
		const { engine, sciencePosts, activityPosts, presence, getLedger } =
			setupBadge()
		engine.start()
		await flush()
		expect(sciencePosts.length).toBe(1)
		expect(sciencePosts[0].body.token).toBe('an-1')
		const events = sciencePosts[0].body.events
		expect(events.map((e: any) => e.type).sort()).toEqual([
			'launch_game',
			'running_game_heartbeat',
		])
		const initial = events.find(
			(e: any) => e.type === 'running_game_heartbeat',
		)
		expect(initial.properties.initial_heartbeat).toBe(true)
		expect(activityPosts.length).toBe(1)
		expect(activityPosts[0].body.application_id).toBe('g1')
		expect(presence[0].game?.id).toBe('g1')
		expect(presence[0].slot).toBe(0)
		expect(getLedger().played.g1).toBeTruthy()
		engine.stop()
		await flush()
	})

	it('heartbeat timer posts 5 minute running_game_heartbeat and 30 minute activities', async () => {
		const { engine, clock, sciencePosts, activityPosts } = setupBadge({
			settings: { mode: 'time' },
		})
		engine.start()
		await flush()
		const scienceBefore = sciencePosts.length
		await clock.advance(5 * 60_000)
		expect(sciencePosts.length).toBeGreaterThan(scienceBefore)
		const fiveMinute = sciencePosts
			.slice(scienceBefore)
			.flatMap(post => post.body.events as any[])
		expect(
			fiveMinute.some(
				event =>
					event.type === 'running_game_heartbeat' &&
					event.properties.duration_tracked_ms === 300_000 &&
					event.properties.initial_heartbeat === false,
			),
		).toBe(true)
		await clock.advance(25 * 60_000)
		expect(
			activityPosts.some(
				post => post.body.duration === 1800 && post.body.closed === false,
			),
		).toBe(true)
		engine.stop()
		await flush()
	})

	it('stop sends final heartbeat, closed activities and clears presence', async () => {
		const { engine, sciencePosts, activityPosts, presence } = setupBadge()
		engine.start()
		await flush()
		engine.stop()
		await flush()
		const finalBeat = sciencePosts
			.flatMap(post => post.body.events as any[])
			.some(
				event =>
					event.type === 'running_game_heartbeat' &&
					event.properties.final_heartbeat === true,
			)
		expect(finalBeat).toBe(true)
		expect(activityPosts.some(post => post.body.closed === true)).toBe(true)
		expect(presence[presence.length - 1].game).toBeNull()
		expect(engine.getStatus().running).toBe(false)
	})

	it('variety rotation switches game after rotateMinutes when target not reached', async () => {
		const { engine, clock, presence, getLedger, sciencePosts } = setupBadge({
			settings: { mode: 'variety', rotateMinutes: 15, varietyTarget: 100 },
		})
		engine.start()
		await flush()
		expect(Object.keys(getLedger().played)).toEqual(['g1'])
		await clock.advance(15 * 60_000)
		expect(Object.keys(getLedger().played).sort()).toEqual(['g1', 'g2'])
		expect(presence.some(p => p.game?.id === 'g2')).toBe(true)
		expect(
			sciencePosts
				.flatMap(post => post.body.events as any[])
				.some(
					event =>
						event.type === 'running_game_heartbeat' &&
						event.properties.final_heartbeat === true,
				),
		).toBe(true)
		engine.stop()
		await flush()
	})

	it('missing desktop rest or analytics token sets error and posts nothing', async () => {
		const noRest = setupBadge({ desktopAvailable: false })
		noRest.engine.start()
		await flush()
		expect(noRest.engine.getStatus().lastError).toBeTruthy()
		expect(noRest.sciencePosts.length).toBe(0)
		expect(noRest.presence.length).toBe(0)

		const noToken = setupBadge({ token: null })
		noToken.engine.start()
		await flush()
		expect(noToken.engine.getStatus().lastError).toBeTruthy()
		expect(noToken.sciencePosts.length).toBe(0)
		expect(noToken.presence.length).toBe(0)
	})

	it('stale generation after stop does not dispatch presence or mark played', async () => {
		let resolveScience: ((value: RestResponse) => void) | null = null
		const { engine, presence, getLedger } = setupBadge({
			sciencePost: () =>
				new Promise<RestResponse>(resolve => {
					resolveScience = resolve
				}),
		})
		engine.start()
		await flush()
		expect(typeof resolveScience).toBe('function')
		engine.stop()
		resolveScience!({ ok: true, status: 200, body: {} })
		await flush()
		expect(presence.length).toBe(0)
		expect(getLedger().played).toEqual({})
		expect(engine.getStatus().running).toBe(false)
	})
})
