/*
 * Quest Completer - shared core tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
	DebugLog,
	QuestEngine,
	chooseTask,
	buildClaimPayload,
	buildEnrollPayload,
	claimQuest,
	defaultEnrollPayload,
	defaultSettings,
	enrollQuest,
	fetchQuestsWithMeta,
	normalizeQuest,
	normalizeSettings,
	questProgress,
	rewardLabel,
	rewardMatchesFilter,
	reportVideoProgress,
	userStatusFromBody,
	videoPacing,
	type EngineHost,
	type QuestCompleterSettings,
	type QuestStoreShape,
	type RestClient,
	type RestResponse,
} from '../shared'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function rawQuest(overrides: Record<string, any> = {}): any {
	return {
		id: 'q1',
		config: {
			messages: { questName: 'Watch a video' },
			expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			taskConfigV2: {
				tasks: {
					WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 5 },
				},
			},
			rewardsConfig: {
				rewards: [
					{
						skuId: '1',
						orbQuantity: 0,
						messages: { name: 'Avatar Decoration' },
					},
				],
			},
		},
		userStatus: {
			enrolledAt: new Date(Date.now() - 20_000).toISOString(),
			completedAt: null,
			claimedAt: null,
			progress: {},
		},
		...overrides,
	}
}

interface RecordedCall {
	method: 'get' | 'post'
	url: string
	body?: unknown
}

function setup(
	quests: any[],
	opts: {
		settings?: Partial<QuestCompleterSettings>
		suspended?: boolean
		questsOverride?: Record<string, any>
		reply?: (
			method: 'get' | 'post',
			url: string,
			body?: unknown,
		) => RestResponse | Promise<RestResponse>
		desktopAvailable?: boolean
		desktopReply?: (
			method: 'get' | 'post',
			url: string,
			body?: unknown,
		) => RestResponse | Promise<RestResponse>
	} = {},
) {
	const calls: RecordedCall[] = []
	const desktopCalls: RecordedCall[] = []
	const refreshes: Array<boolean | undefined> = []
	const notes: string[] = []
	const store: QuestStoreShape = {
		quests: new Map(quests.map(q => [q.id, q])),
		isQuestAccessSuspended: opts.suspended ?? false,
		...(opts.questsOverride ?? {}),
	}
	const rest: RestClient = {
		get: async options => {
			calls.push({ method: 'get', url: options.url })
			return (
				(await opts.reply?.('get', options.url)) ?? {
					ok: true,
					status: 200,
					body: [],
				}
			)
		},
		post: async options => {
			calls.push({ method: 'post', url: options.url, body: options.body })
			return (
				(await opts.reply?.('post', options.url, options.body)) ?? {
					ok: true,
					status: 200,
					body: {},
				}
			)
		},
	}
	const settings: QuestCompleterSettings = {
		...defaultSettings,
		autoEnroll: false,
		autoComplete: true,
		pollIntervalSeconds: 3600,
		...opts.settings,
	}
	const desktopRest: RestClient = {
		get: async options => {
			desktopCalls.push({ method: 'get', url: options.url })
			return (
				(await opts.desktopReply?.('get', options.url)) ?? {
					ok: true,
					status: 200,
					body: [],
				}
			)
		},
		post: async options => {
			desktopCalls.push({
				method: 'post',
				url: options.url,
				body: options.body,
			})
			return (
				(await opts.desktopReply?.('post', options.url, options.body)) ?? {
					ok: true,
					status: 200,
					body: {},
				}
			)
		},
	}
	const host: EngineHost = {
		getRest: () => rest,
		getStore: () => store,
		getSettings: () => settings,
		getDesktopRest: () =>
			opts.desktopAvailable ? desktopRest : null,
		refreshQuests: force => refreshes.push(force),
		log: new DebugLog(),
		notify: message => notes.push(message),
	}
	const engine = new QuestEngine(host)
	return {
		calls,
		desktopCalls,
		refreshes,
		notes,
		engine,
		host,
		settings,
		store,
	}
}

describe('normalizeQuest', () => {
	it('reads the camelCase Flux store shape', () => {
		const quest = normalizeQuest(rawQuest())!
		expect(quest.id).toBe('q1')
		expect(quest.name).toBe('Watch a video')
		expect(quest.tasks.WATCH_VIDEO?.target).toBe(5)
		expect(quest.userStatus?.enrolledAt).toBeTruthy()
	})

	it('reads the snake_case REST shape', () => {
		const quest = normalizeQuest({
			id: 'q2',
			config: {
				messages: { quest_name: 'REST quest' },
				task_config_v2: {
					tasks: {
						WATCH_VIDEO_ON_MOBILE: {
							type: 'WATCH_VIDEO_ON_MOBILE',
							target: 60,
						},
					},
				},
				expires_at: '2027-01-01T00:00:00Z',
			},
			user_status: {
				enrolled_at: '2026-12-25T00:00:00Z',
				completed_at: null,
				claimed_at: null,
				progress: { WATCH_VIDEO_ON_MOBILE: { value: 12 } },
			},
		})!
		expect(quest.name).toBe('REST quest')
		expect(quest.expiresAt).toBe('2027-01-01T00:00:00Z')
		expect(quest.userStatus?.enrolledAt).toBe('2026-12-25T00:00:00Z')
		expect(questProgress(quest, 'WATCH_VIDEO_ON_MOBILE')).toBe(12)
	})

	it('builds a legacy video task from stream duration minutes', () => {
		const quest = normalizeQuest({
			id: 'q3',
			config: {
				stream_duration_requirement_minutes: 2,
				task_config_v2: { tasks: {} },
			},
		})!
		expect(quest.tasks.WATCH_VIDEO?.target).toBe(120)
	})

	it('handles Map-based task and progress shapes', () => {
		const quest = normalizeQuest({
			id: 'q4',
			config: {
				taskConfigV2: {
					tasks: new Map([
						['WATCH_VIDEO', { type: 'WATCH_VIDEO', target: 30 }],
					]),
				},
			},
			userStatus: {
				enrolledAt: '2026-12-25T00:00:00Z',
				progress: new Map([['WATCH_VIDEO', { value: 10 }]]),
			},
		})!
		expect(quest.tasks.WATCH_VIDEO?.target).toBe(30)
		expect(questProgress(quest, 'WATCH_VIDEO')).toBe(10)
	})

	it('falls back to the legacy config.application for task apps', () => {
		const quest = normalizeQuest({
			id: 'q5',
			config: {
				application: { id: '123456' },
				taskConfigV2: {
					tasks: { PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 60 } },
				},
			},
		})!
		expect(quest.tasks.PLAY_ON_DESKTOP?.applications?.[0]?.id).toBe('123456')
	})

	it('classifies rewards', () => {
		const quest = normalizeQuest(rawQuest())!
		expect(quest.reward.categories).toEqual(['avatar_decoration'])
		expect(rewardMatchesFilter(quest.reward, 'avatar_decoration')).toBe(true)
		expect(rewardMatchesFilter(quest.reward, 'currency')).toBe(false)
		const orbs = normalizeQuest({
			id: 'q6',
			config: {
				rewardsConfig: {
					rewards: [
						{ orbQuantity: 25, messages: { name: 'Orbs' } },
					],
				},
			},
		})!
		expect(orbs.reward.categories).toContain('currency')
		expect(orbs.reward.orbQuantity).toBe(25)
		expect(rewardLabel(orbs.reward)).toContain('25 Orbs')
	})

	it('preserves trafficMetadataSealed and features', () => {
		const quest = normalizeQuest({
			id: 'q1',
			config: { features: [15, 36], taskConfigV2: { tasks: {} } },
			trafficMetadataSealed: 'sealed-abc',
		})!
		expect(quest.trafficMetadataSealed).toBe('sealed-abc')
		expect(quest.features).toEqual([15, 36])
	})

	it('reads REST fallback gates and excluded ids when the store is empty', async () => {
		const rest: RestClient = {
			get: async () => ({
				ok: true,
				status: 200,
				body: {
					quests: [{ id: 'q2', config: { taskConfigV2: { tasks: {} } } }],
					excluded_quests: ['ex1', { id: 'ex2' }],
					quest_access_suspended_until: '2027-01-01T00:00:00Z',
					quest_enrollment_blocked_until: '2026-12-27T00:00:00Z',
				},
			}),
			post: async () => ({ ok: true, status: 200, body: {} }),
		}
		const meta = await fetchQuestsWithMeta(
			rest,
			{ quests: new Map() },
			new DebugLog(),
		)
		expect(meta.source).toBe('rest')
		expect(meta.quests.map(q => q.id)).toEqual(['q2'])
		expect(meta.excludedQuestIds).toEqual(['ex1', 'ex2'])
		expect(meta.accessSuspendedUntil).toBe('2027-01-01T00:00:00Z')
		expect(meta.enrollmentBlockedUntil).toBe('2026-12-27T00:00:00Z')
	})

	it('rejects entries without an id', () => {
		expect(normalizeQuest({})).toBeNull()
		expect(normalizeQuest(null)).toBeNull()
	})
})

describe('chooseTask', () => {
	it('prefers mobile video tasks and ignores everything else', () => {
		const quest = normalizeQuest(rawQuest())!
		expect(chooseTask(quest, false)).toEqual({
			kind: 'video',
			taskType: 'WATCH_VIDEO',
			target: 5,
		})
	})

	it('keeps heartbeat tasks gated behind the experimental flag', () => {
		const quest = normalizeQuest({
			id: 'q4',
			config: {
				taskConfigV2: {
					tasks: {
						PLAY_ON_DESKTOP: {
							type: 'PLAY_ON_DESKTOP',
							target: 900,
							applications: [{ id: '123' }],
						},
					},
				},
			},
		})!
		expect(chooseTask(quest, false)).toBeNull()
		expect(chooseTask(quest, true)).toEqual({
			kind: 'play',
			taskType: 'PLAY_ON_DESKTOP',
			target: 900,
			applicationId: '123',
		})
	})
})

describe('normalizeSettings and pacing', () => {
	it('merges defaults, coerces bad values and clamps the interval', () => {
		const settings = normalizeSettings({
			autoClaim: true,
			speedMode: 'warp',
			pollIntervalSeconds: 1,
			experimentalHeartbeats: 'yes',
			rewardFilter: 'orbs',
			ignoredQuestIds: ['a', 'a', 3, ''],
		})
		expect(settings.autoClaim).toBe(true)
		expect(settings.autoEnroll).toBe(true)
		expect(settings.speedMode).toBe('balanced')
		expect(settings.pollIntervalSeconds).toBe(15)
		expect(settings.experimentalHeartbeats).toBe(false)
		expect(settings.rewardFilter).toBe('any')
		expect(settings.ignoredQuestIds).toEqual(['a'])
		expect(settings.paused).toBe(false)
	})

	it('exposes pacing presets', () => {
		expect(videoPacing('realtime')).toEqual({
			minStepSeconds: 6,
			maxStepSeconds: 8,
			pollMs: 1250,
		})
		expect(videoPacing('balanced')).toEqual({
			minStepSeconds: 12,
			maxStepSeconds: 18,
			pollMs: 3000,
		})
		expect(videoPacing('fast')).toEqual({
			minStepSeconds: 25,
			maxStepSeconds: 35,
			pollMs: 4000,
		})
	})
})

describe('quest protocol helpers', () => {
	it('parses a user status from a snake_case reply', () => {
		const status = userStatusFromBody({
			quest_id: 'q1',
			enrolled_at: '2026-12-25T00:00:00Z',
			completed_at: null,
			claimed_at: null,
			progress: { WATCH_VIDEO: { value: 3 } },
		})!
		expect(status.enrolledAt).toBe('2026-12-25T00:00:00Z')
		expect(status.progress.WATCH_VIDEO?.value).toBe(3)
	})

	it('returns retryAfterMs from a 429 without hammering', async () => {
		let calls = 0
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async () => {
				calls++
				return { ok: false, status: 429, body: { retry_after: 7200 } }
			},
		}
		const result = await enrollQuest(rest, 'q1')
		expect(result.ok).toBe(false)
		expect(result.status).toBe(429)
		expect(result.retryAfterMs).toBe(7_200_000)
		expect(calls).toBe(1)
	})

	it('normalizes a thrown 429 response without hammering', async () => {
		let calls = 0
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async () => {
				calls++
				// Shape Discord's HTTP module throws on error statuses.
				throw {
					ok: false,
					status: 429,
					retryAfter: 2962,
					headers: { 'retry-after': '2962' },
					body: {
						message: 'You are being rate limited.',
						retry_after: 2961.624,
						global: false,
					},
					text: '{"message":"You are being rate limited."}',
				}
			},
		}
		const result = await enrollQuest(rest, 'q1')
		expect(result.ok).toBe(false)
		expect(result.status).toBe(429)
		expect(result.retryAfterMs).toBe(2_961_624)
		expect(result.message).toBe('You are being rate limited.')
		expect(calls).toBe(1)
	})

	it('retries a thrown 500 once, then gives up', async () => {
		let calls = 0
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async () => {
				calls++
				throw { status: 500, body: { message: 'boom' } }
			},
		}
		const result = await reportVideoProgress(rest, 'q1', 5)
		expect(result.ok).toBe(false)
		expect(result.status).toBe(500)
		expect(calls).toBe(2)
	})

	it('treats a thrown plain error as a network failure', async () => {
		let calls = 0
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async () => {
				calls++
				throw new Error('socket closed')
			},
		}
		const result = await enrollQuest(rest, 'q1')
		expect(result.ok).toBe(false)
		expect(result.status).toBe(0)
		expect(result.error).toBe('socket closed')
		expect(calls).toBe(2)
	})

	it('retries a 500 once, then gives up', async () => {
		let calls = 0
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async () => {
				calls++
				return { ok: false, status: 500, body: { message: 'boom' } }
			},
		}
		const result = await reportVideoProgress(rest, 'q1', 5)
		expect(result.ok).toBe(false)
		expect(calls).toBe(2)
	})

	it('enrolls with the default mobile body', async () => {
		let body: unknown
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async options => {
				body = options.body
				return { ok: true, status: 200, body: {} }
			},
		}
		const result = await enrollQuest(rest, 'q1')
		expect(result.ok).toBe(true)
		expect(body).toEqual(defaultEnrollPayload())
	})

	it('prefers the quest sealed blob over host enrollment payload', () => {
		const quest = normalizeQuest({
			id: 'q1',
			trafficMetadataSealed: 'quest-seal',
			config: { taskConfigV2: { tasks: {} } },
		})!
		const body = buildEnrollPayload(quest, {
			location: 12,
			metadata_sealed: 'host-meta',
			traffic_metadata_sealed: 'host-traffic',
		})
		expect(body.location).toBe(12)
		expect(body.traffic_metadata_sealed).toBe('quest-seal')
		expect(body.metadata_sealed).toBe('host-meta')
		expect(
			buildClaimPayload({ trafficMetadataSealed: 'quest-seal' } as any),
		).toEqual({
			platform: 0,
			location: 12,
			is_targeted: false,
			metadata_sealed: null,
			traffic_metadata_sealed: 'quest-seal',
		})
	})

	it('retries claim with an empty body when the extended body gets HTTP 400', async () => {
		const calls: Array<{ url: string; body: unknown }> = []
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async options => {
				calls.push({ url: options.url, body: options.body })
				if (calls.length === 1)
					return { ok: false, status: 400, body: {} }
				return { ok: true, status: 200, body: {} }
			},
		}
		const payload = buildClaimPayload({
			trafficMetadataSealed: 's',
		} as any)
		const result = await claimQuest(rest, 'q1', undefined, payload)
		expect(result.ok).toBe(true)
		expect(calls.map(c => c.body)).toEqual([payload, {}])
	})

	it('claims, falling back to the legacy endpoint on 404', async () => {
		const calls: string[] = []
		const rest: RestClient = {
			get: async () => ({ ok: true, status: 200, body: [] }),
			post: async options => {
				calls.push(options.url)
				if (options.url.endsWith('/claim-reward'))
					return { ok: false, status: 404, body: {} }
				return { ok: true, status: 200, body: {} }
			},
		}
		const result = await claimQuest(rest, 'q1')
		expect(result.ok).toBe(true)
		expect(result.status).toBe(200)
		expect(calls).toEqual(['/quests/q1/claim-reward', '/quests/q1/claim'])
	})
})

describe('QuestEngine', () => {
	it('reports video progress and completes an enrolled quest', async () => {
		const raw = rawQuest({
			config: {
				messages: { questName: 'Short video' },
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				taskConfigV2: {
					tasks: { WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 0.2 } },
				},
			},
		})
		const { calls, notes, engine } = setup([raw], {
			settings: { speedMode: 'realtime' },
			reply: (method, url) => {
				if (method === 'post' && url.endsWith('/video-progress')) {
					return {
						ok: true,
						status: 200,
						body: {
							quest_id: 'q1',
							completed_at: new Date().toISOString(),
							progress: { WATCH_VIDEO: { value: 0.2 } },
						},
					}
				}
				return { ok: true, status: 200, body: {} }
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(900)
		} finally {
			engine.stop()
		}
		const progress = calls.filter(c => c.url.endsWith('/video-progress'))
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[0].method).toBe('post')
		expect((progress[0].body as any).timestamp).toBeCloseTo(0.2, 3)
		expect(notes.some(n => n.includes('finished'))).toBe(true)
		expect(engine.getStatus().completedCount).toBe(1)
	})

	it('enrolls an unenrolled quest with the mobile enrollment body', async () => {
		const raw = rawQuest({
			userStatus: {
				enrolledAt: null,
				completedAt: null,
				claimedAt: null,
				progress: {},
			},
		})
		const { calls, engine } = setup([raw], {
			settings: { autoEnroll: true, autoComplete: false },
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		const enroll = calls.find(c => c.url.endsWith('/enroll'))
		expect(enroll?.method).toBe('post')
		expect(enroll?.body).toEqual(defaultEnrollPayload())
	})

	it('does not re-enroll on the next scan while the store is still stale', async () => {
		const raw = rawQuest({
			userStatus: {
				enrolledAt: null,
				completedAt: null,
				claimedAt: null,
				progress: {},
			},
		})
		const { calls, engine } = setup([raw], {
			settings: { autoEnroll: true, autoComplete: false },
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		expect(calls.filter(c => c.url.endsWith('/enroll')).length).toBe(1)
	})

	it('does not auto enroll while the account is enrollment blocked', async () => {
		const raw = rawQuest({
			userStatus: {
				enrolledAt: null,
				completedAt: null,
				claimedAt: null,
				progress: {},
			},
		})
		const { calls, engine } = setup([raw], {
			settings: { autoEnroll: true, autoComplete: false },
			questsOverride: {
				questEnrollmentBlockedUntil: new Date(
					Date.now() + 3_600_000,
				).toISOString(),
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		expect(calls.some(c => c.url.endsWith('/enroll'))).toBe(false)
		expect(engine.getStatus().enrollmentBlockedUntil).toBeTruthy()
	})

	it('claims completed quests only when autoClaim is on', async () => {
		const raw = rawQuest({
			userStatus: {
				enrolledAt: '2026-12-25T00:00:00Z',
				completedAt: '2026-12-25T01:00:00Z',
				claimedAt: null,
				progress: {},
			},
		})
		const { calls, engine } = setup([raw], {
			settings: { autoClaim: true, autoComplete: false },
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		expect(calls.some(c => c.url.endsWith('/claim-reward'))).toBe(true)
	})

	it('skips ignored quests and quests filtered out by reward', async () => {
		const ignored = rawQuest({
			id: 'ignored',
			userStatus: {
				enrolledAt: new Date(Date.now() - 20_000).toISOString(),
				completedAt: null,
				claimedAt: null,
				progress: {},
			},
		})
		const filtered = rawQuest({ id: 'orbQuest' })
		const { calls, engine } = setup([ignored, filtered], {
			settings: {
				ignoredQuestIds: ['ignored'],
				rewardFilter: 'currency',
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		expect(calls.some(c => c.url.endsWith('/video-progress'))).toBe(false)
	})

	it('idles when Discord suspended quest access', async () => {
		const { calls, engine } = setup([rawQuest()], { suspended: true })
		engine.start()
		try {
			engine.runScanNow()
			await sleep(50)
		} finally {
			engine.stop()
		}
		expect(calls.length).toBe(0)
		expect(engine.getStatus().suspended).toBe(true)
	})

	it('detects a timed quest suspension from the store', async () => {
		const { calls, engine } = setup([rawQuest()], {
			questsOverride: {
				questAccessSuspendedUntil: new Date(
					Date.now() + 86_400_000,
				).toISOString(),
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(50)
		} finally {
			engine.stop()
		}
		expect(calls.length).toBe(0)
		expect(engine.getStatus().suspended).toBe(true)
		expect(engine.getStatus().suspendedUntil).toBeTruthy()
	})

	it('honors REST fallback suspension and enrollment gates when the store is empty', async () => {
		const future = new Date(Date.now() + 86_400_000).toISOString()
		const { calls, engine } = setup([], {
			settings: { autoEnroll: true },
			reply: (method, url) => {
				if (method === 'get' && url === '/quests/@me') {
					return {
						ok: true,
						status: 200,
						body: {
							quests: [],
							excluded_quests: ['ex'],
							quest_access_suspended_until: future,
							quest_enrollment_blocked_until: future,
						},
					}
				}
				return { ok: true, status: 200, body: {} }
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(100)
		} finally {
			engine.stop()
		}
		expect(engine.getStatus().suspended).toBe(true)
		expect(engine.getStatus().suspendedUntil).toBeTruthy()
		expect(engine.getStatus().enrollmentBlockedUntil).toBeTruthy()
		expect(calls.some(c => c.method === 'post')).toBe(false)
	})

	it('does nothing while paused', async () => {
		const { calls, engine } = setup([rawQuest()], {
			settings: { paused: true },
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(50)
		} finally {
			engine.stop()
		}
		expect(calls.length).toBe(0)
	})

	it('lists quests with state, reward and action flags', async () => {
		const { engine } = setup([rawQuest()])
		const rows = await engine.listQuestsForDisplay()
		expect(rows.length).toBe(1)
		expect(rows[0].name).toBe('Watch a video')
		expect(rows[0].detail).toContain('Enrolled')
		expect(rows[0].detail).toContain('(video)')
		expect(rows[0].state).toBe('enrolled')
		expect(rows[0].reward).toContain('Avatar decoration')
		expect(rows[0].canRun).toBe(true)
		expect(rows[0].canEnroll).toBe(false)
	})

	it('sends play heartbeats through the desktop rest client', async () => {
		const raw = rawQuest({
			id: 'play1',
			config: {
				messages: { questName: 'Play a game' },
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				taskConfigV2: {
					tasks: {
						PLAY_ON_DESKTOP: {
							type: 'PLAY_ON_DESKTOP',
							target: 60,
							applications: [{ id: '123456' }],
						},
					},
				},
			},
		})
		const { calls, desktopCalls, engine } = setup([raw], {
			settings: { experimentalHeartbeats: true, autoComplete: true },
			desktopAvailable: true,
			desktopReply: (method, url) => {
				if (method === 'post' && url.endsWith('/heartbeat')) {
					return {
						ok: true,
						status: 200,
						body: {
							progress: { PLAY_ON_DESKTOP: { value: 60 } },
							completed_at: new Date().toISOString(),
						},
					}
				}
				return { ok: true, status: 200, body: [] }
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(120)
		} finally {
			engine.stop()
		}
		expect(calls.some(c => c.url.endsWith('/heartbeat'))).toBe(false)
		const beat = desktopCalls.find(c => c.url.endsWith('/heartbeat'))
		expect(beat?.method).toBe('post')
		expect(beat?.body).toEqual({
			terminal: false,
			application_id: '123456',
		})
	})

	it('uses the phone rest for mobile activity quests', async () => {
		const raw = rawQuest({
			id: 'act1',
			config: {
				features: [36],
				messages: { questName: 'Mobile activity' },
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				taskConfigV2: {
					tasks: {
						PLAY_ACTIVITY: {
							type: 'PLAY_ACTIVITY',
							target: 60,
							applications: [{ id: '456' }],
						},
					},
				},
			},
		})
		const { calls, desktopCalls, engine } = setup([raw], {
			settings: { experimentalHeartbeats: true, autoComplete: true },
			desktopAvailable: true,
			reply: (method, url) => {
				if (method === 'post' && url.endsWith('/heartbeat')) {
					return {
						ok: true,
						status: 200,
						body: {
							progress: { PLAY_ACTIVITY: { value: 60 } },
							completed_at: new Date().toISOString(),
						},
					}
				}
				return { ok: true, status: 200, body: [] }
			},
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(120)
		} finally {
			engine.stop()
		}
		expect(
			calls.some(c => c.method === 'post' && c.url.endsWith('/heartbeat')),
		).toBe(true)
		expect(desktopCalls.some(c => c.url.endsWith('/heartbeat'))).toBe(false)
	})

	it('skips heartbeat-only quests when desktop identity is unavailable', async () => {
		const raw = rawQuest({
			id: 'play2',
			config: {
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				taskConfigV2: {
					tasks: {
						PLAY_ON_DESKTOP: {
							type: 'PLAY_ON_DESKTOP',
							target: 60,
							applications: [{ id: '123456' }],
						},
					},
				},
			},
		})
		const { calls, engine } = setup([raw], {
			settings: { experimentalHeartbeats: true, autoComplete: true },
			desktopAvailable: false,
		})
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		expect(calls.some(c => c.url.endsWith('/heartbeat'))).toBe(false)
		const rows = await engine.listQuestsForDisplay()
		expect(rows[0].state).toBe('unsupported')
	})

	it('runScanNow forces a quest list refresh', () => {
		const { engine, refreshes } = setup([])
		engine.start()
		try {
			engine.runScanNow()
		} finally {
			engine.stop()
		}
		expect(refreshes).toContain(true)
	})
})
