/*
 * Quest Completer - shared core tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
	DebugLog,
	QuestEngine,
	chooseTask,
	claimQuest,
	defaultSettings,
	normalizeQuest,
	normalizeSettings,
	questProgress,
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
		reply?: (method: 'get' | 'post', url: string, body?: unknown) => RestResponse
	} = {},
) {
	const calls: RecordedCall[] = []
	const notes: string[] = []
	const store: QuestStoreShape = {
		quests: new Map(quests.map(q => [q.id, q])),
		isQuestAccessSuspended: opts.suspended ?? false,
	}
	const rest: RestClient = {
		get: async options => {
			calls.push({ method: 'get', url: options.url })
			return (
				opts.reply?.('get', options.url) ?? { ok: true, status: 200, body: [] }
			)
		},
		post: async options => {
			calls.push({ method: 'post', url: options.url, body: options.body })
			return (
				opts.reply?.('post', options.url, options.body) ?? {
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
	const host: EngineHost = {
		getRest: () => rest,
		getStore: () => store,
		getSettings: () => settings,
		log: new DebugLog(),
		notify: message => notes.push(message),
	}
	const engine = new QuestEngine(host)
	return { calls, notes, engine, host, settings }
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
					tasks: { WATCH_VIDEO_ON_MOBILE: { type: 'WATCH_VIDEO_ON_MOBILE', target: 60 } },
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
			config: { stream_duration_requirement_minutes: 2, task_config_v2: { tasks: {} } },
		})!
		expect(quest.tasks.WATCH_VIDEO?.target).toBe(120)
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
		})
		expect(settings.autoClaim).toBe(true)
		expect(settings.autoEnroll).toBe(true)
		expect(settings.speedMode).toBe('balanced')
		expect(settings.pollIntervalSeconds).toBe(15)
		expect(settings.experimentalHeartbeats).toBe(false)
	})

	it('exposes pacing presets', () => {
		expect(videoPacing('realtime')).toEqual({ stepSeconds: 7, intervalMs: 5000 })
		expect(videoPacing('balanced')).toEqual({ stepSeconds: 15, intervalMs: 10000 })
		expect(videoPacing('fast')).toEqual({ stepSeconds: 30, intervalMs: 15000 })
	})
})

describe('QuestEngine', () => {
	it('reports video progress once for an enrolled quest and finishes it', async () => {
		const { calls, notes, engine } = setup([rawQuest()])
		engine.start()
		try {
			engine.runScanNow()
			await sleep(80)
		} finally {
			engine.stop()
		}
		const progress = calls.filter(c => c.url.endsWith('/video-progress'))
		expect(progress.length).toBe(1)
		expect(progress[0].method).toBe('post')
		expect(progress[0].body).toEqual({ timestamp: 5 })
		expect(notes.some(n => n.includes('finished'))).toBe(true)
	})

	it('enrolls an unenrolled quest with the mobile enrollment body', async () => {
		const raw = rawQuest({
			userStatus: { enrolledAt: null, completedAt: null, claimedAt: null, progress: {} },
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
		expect(enroll?.body).toEqual({
			location: 12,
			metadata_sealed: null,
			traffic_metadata_sealed: null,
		})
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

	it('falls back to the legacy claim endpoint on 404', async () => {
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
		expect(await claimQuest(rest, 'q1')).toBe(true)
		expect(calls).toEqual(['/quests/q1/claim-reward', '/quests/q1/claim'])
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
	})

	it('lists quests with readable status details', async () => {
		const { engine } = setup([rawQuest()])
		const rows = await engine.listQuestsForDisplay()
		expect(rows.length).toBe(1)
		expect(rows[0].name).toBe('Watch a video')
		expect(rows[0].detail).toContain('Enrolled')
		expect(rows[0].detail).toContain('(video)')
	})
})
