/*
 * Badge Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Badge farming engine: opens detectable games through desktop-identity
 * /science events and /activities play time, keeps presence, rotates games
 * for Variety, and persists a ledger.
 */

import {
	BADGE_ACTIVITY_MS,
	BADGE_HEARTBEAT_MS,
	BADGE_VARIETY_TOP,
	buildActivitiesBody,
	buildHeartbeatEvent,
	buildLaunchEvent,
	emptyLedger,
	markPlayed,
	nextBadgeSequence,
	parseLedger,
	pickNextGame,
	type BadgeGame,
	type BadgeLedger,
} from './badges'
import { createDesktopContext, type DesktopContext } from './desktop'
import { thrownResponse } from './quests'
import type { EngineLog, RestClient, RestResponse } from './types'

export type BadgeMode = 'variety' | 'time' | 'both'

export interface BadgeSettings {
	enabled: boolean
	mode: BadgeMode
	varietyTarget: number
	gameTimeTargetSeconds: number
	gamesAtOnce: number
	rotateMinutes: number
	debugMode: boolean
}

export const defaultBadgeSettings: BadgeSettings = {
	enabled: false,
	mode: 'both',
	varietyTarget: BADGE_VARIETY_TOP,
	gameTimeTargetSeconds: 5000 * 3600,
	gamesAtOnce: 1,
	rotateMinutes: 15,
	debugMode: false,
}

export function normalizeBadgeSettings(raw: unknown): BadgeSettings {
	const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<BadgeSettings>
	const bool = (value: unknown, fallback: boolean) =>
		typeof value === 'boolean' ? value : fallback
	const num = (value: unknown, fallback: number, min: number, max: number) => {
		const parsed = Number(value)
		return Number.isFinite(parsed)
			? Math.max(min, Math.min(max, Math.round(parsed)))
			: fallback
	}
	const modes: BadgeMode[] = ['variety', 'time', 'both']
	return {
		enabled: bool(input.enabled, defaultBadgeSettings.enabled),
		mode: modes.includes(input.mode as BadgeMode)
			? (input.mode as BadgeMode)
			: defaultBadgeSettings.mode,
		varietyTarget: num(input.varietyTarget, BADGE_VARIETY_TOP, 1, BADGE_VARIETY_TOP),
		gameTimeTargetSeconds: num(
			input.gameTimeTargetSeconds,
			defaultBadgeSettings.gameTimeTargetSeconds,
			60,
			5000 * 3600,
		),
		gamesAtOnce: num(input.gamesAtOnce, 1, 1, 5),
		rotateMinutes: num(input.rotateMinutes, 15, 1, 240),
		debugMode: bool(input.debugMode, false),
	}
}

export interface BadgeHost {
	log: EngineLog
	notify(message: string, tone?: 'default' | 'success' | 'critical'): void
	getDesktopRest(): RestClient | null
	getPhoneRest(): RestClient | null
	getSettings(): BadgeSettings
	getAnalyticsToken(): Promise<string | null>
	getAuthorization(): string | null
	getSessionId(): string | null
	dispatchPresence(game: BadgeGame | null, slot: number): void
	loadCatalog(): Promise<BadgeGame[]>
	storage: {
		get(): Promise<BadgeLedger>
		set(ledger: BadgeLedger): Promise<void>
	}
}

export interface BadgeEngineOptions {
	now?: () => number
	setTimer?: (fn: () => void, ms: number) => any
	clearTimer?: (id: any) => void
	random?: () => number
}

export interface BadgeStatus {
	running: boolean
	gameName: string | null
	varietyCount: number
	secondsEstimate: number
	lastError: string | null
}

interface BadgeEntry {
	game: BadgeGame
	generation: number
	startedAt: number
	heartbeatAt: number
	activityAt: number | null
	token: string | null
	sessionId: string
}

interface ScienceResult {
	ok: boolean
	status: number
	body: any
}

export class BadgeEngine {
	private running = false
	private generation = 0
	private ledger: BadgeLedger = emptyLedger()
	private entries = new Map<number, BadgeEntry>()
	private desktopRest: RestClient | null = null
	private analyticsToken: string | null = null
	private lastError: string | null = null
	private desktopContext: DesktopContext = createDesktopContext()
	private heartbeatTimer: any = null
	private activityTimer: any = null
	private rotationTimer: any = null
	private readonly now: () => number
	private readonly setTimer: (fn: () => void, ms: number) => any
	private readonly clearTimer: (id: any) => void
	private readonly random: () => number

	constructor(
		private readonly host: BadgeHost,
		options: BadgeEngineOptions = {},
	) {
		this.now = options.now ?? (() => Date.now())
		this.setTimer =
			options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
		this.clearTimer =
			options.clearTimer ??
			((id: any) => {
				clearTimeout(id)
			})
		this.random = options.random ?? Math.random
	}

	private get log(): EngineLog {
		return this.host.log
	}

	private isActive(gen: number): boolean {
		return this.running && gen === this.generation
	}

	private sequence(): number {
		return nextBadgeSequence()
	}

	private sessionId(): string {
		let hex = ''
		for (let i = 0; i < 32; i++) {
			hex += Math.floor(this.random() * 16).toString(16)
		}
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
	}

	private makeEntry(game: BadgeGame, gen: number): BadgeEntry {
		const now = this.now()
		return {
			game,
			generation: gen,
			startedAt: now,
			heartbeatAt: now,
			activityAt: null,
			token: null,
			sessionId: this.sessionId(),
		}
	}

	private isOk(response: RestResponse | null | undefined): boolean {
		if (!response) return false
		if (typeof response.ok === 'boolean') return response.ok
		if (typeof response.status === 'number')
			return response.status >= 200 && response.status < 300
		return response.body != null
	}

	private async persist(): Promise<void> {
		try {
			await this.host.storage.set(this.ledger)
		} catch (error) {
			this.log.warn('Badge ledger save failed', error)
		}
	}

	private async postScience(
		rest: RestClient,
		events: unknown[],
	): Promise<ScienceResult> {
		if (!this.analyticsToken)
			return { ok: false, status: 0, body: null }
		try {
			const options: {
				url: string
				body: unknown
				headers?: Record<string, string>
			} = {
				url: '/science',
				body: { token: this.analyticsToken, events },
			}
			const auth = this.host.getAuthorization?.()
			if (auth) options.headers = { authorization: auth }
			const response = await rest.post(options)
			return {
				ok: this.isOk(response),
				status: response?.status ?? 0,
				body: response?.body ?? null,
			}
		} catch (error) {
			// Discord's HTTP module throws error responses; keep the real
			// status instead of collapsing every failure to 0.
			const thrown = thrownResponse(error)
			return {
				ok: false,
				status: thrown?.status ?? 0,
				body: thrown
					? thrown.body
					: error instanceof Error
						? error.message
						: String(error),
			}
		}
	}

	private async postActivities(
		rest: RestClient,
		entry: BadgeEntry,
		closed: boolean,
	): Promise<void> {
		const now = this.now()
		const elapsedMs = entry.activityAt == null ? 0 : now - entry.activityAt
		const durationSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
		entry.activityAt = now
		try {
			const auth = this.host.getAuthorization?.()
			const options: {
				url: string
				body: unknown
				headers?: Record<string, string>
			} = {
				url: '/activities',
				body: buildActivitiesBody({
					game: entry.game,
					token: entry.token,
					durationSeconds,
					closed,
					sessionId: this.host.getSessionId?.() ?? null,
				}),
			}
			if (auth) options.headers = { authorization: auth }
			const response = await rest.post(options)
			const token = (response?.body as any)?.token
			if (typeof token === 'string' && token) entry.token = token
			if (durationSeconds > 0 && !closed) {
				this.ledger = {
					...this.ledger,
					secondsSession: this.ledger.secondsSession + durationSeconds,
				}
				void this.persist()
			}
		} catch (error) {
			this.log.debug('activities post failed', error)
		}
	}

	private async activate(entry: BadgeEntry, slot: number): Promise<boolean> {
		if (!this.isActive(entry.generation) || !this.desktopRest) return false
		this.desktopContext = {
			...this.desktopContext,
			sessionAt: this.now(),
		}
		const initial = buildHeartbeatEvent(
			entry.game,
			entry,
			true,
			false,
			this.now(),
			this.sequence(),
			this.desktopContext,
		)
		const launch = buildLaunchEvent(
			entry.game,
			this.desktopContext,
			this.now(),
			this.sequence(),
		)
		const result = await this.postScience(this.desktopRest, [initial, launch])
		if (!this.isActive(entry.generation)) return false
		if (!result.ok) {
			this.lastError = `Science post failed: HTTP ${result.status}`
			this.log.warn(this.lastError)
			return false
		}
		this.host.dispatchPresence(entry.game, slot)
		this.entries.set(slot, entry)
		this.ledger = markPlayed(this.ledger, entry.game.id, this.now())
		await this.persist()
		await this.postActivities(this.desktopRest, entry, false)
		return this.isActive(entry.generation)
	}

	private async finishEntry(entry: BadgeEntry, slot: number): Promise<void> {
		this.host.dispatchPresence(null, slot)
		const rest = this.desktopRest
		if (!rest) return
		entry.heartbeatAt = entry.heartbeatAt ?? this.now()
		const finalBeat = buildHeartbeatEvent(
			entry.game,
			entry,
			false,
			true,
			this.now(),
			this.sequence(),
			this.desktopContext,
		)
		await this.postScience(rest, [finalBeat])
		await this.postActivities(rest, entry, true)
	}

	private async initialize(gen: number): Promise<void> {
		const settings = this.host.getSettings()
		if (!this.isActive(gen)) return
		if (!settings.enabled) {
			this.running = false
			return
		}
		this.desktopRest = this.host.getDesktopRest()
		if (!this.desktopRest) {
			this.lastError = 'Desktop identity unavailable'
			this.running = false
			return
		}
		const token = await this.host.getAnalyticsToken().catch(() => null)
		if (!this.isActive(gen)) return
		if (!token) {
			this.lastError = 'No analytics token'
			this.running = false
			return
		}
		this.analyticsToken = token
		const ledgerRaw = await this.host
			.storage.get()
			.catch(() => emptyLedger())
		this.ledger = parseLedger(ledgerRaw)
		const catalog = await this.host.loadCatalog().catch(() => [])
		if (!this.isActive(gen)) return
		const firstGame = pickNextGame(catalog, this.ledger, undefined, this.random)
		if (!firstGame) {
			this.lastError = 'No detectable games available'
			this.running = false
			return
		}
		this.desktopContext = createDesktopContext(this.now(), 'en-US', this.random)
		const entry = this.makeEntry(firstGame, gen)
		const ok = await this.activate(entry, 0)
		if (!this.isActive(gen)) return
		if (!ok) {
			this.running = false
			return
		}
		const extraCount =
			settings.mode === 'variety'
				? 1
				: Math.max(1, Math.min(5, Math.round(settings.gamesAtOnce)))
		const avoid = new Set([firstGame.id])
		for (let slot = 1; slot < extraCount; slot++) {
			if (!this.isActive(gen)) return
			const game = pickNextGame(catalog, this.ledger, avoid, this.random)
			if (!game) break
			avoid.add(game.id)
			const extra = this.makeEntry(game, gen)
			const opened = await this.activate(extra, slot)
			if (!opened) break
		}
		if (!this.isActive(gen)) return
		this.scheduleHeartbeats(gen)
		this.scheduleActivities(gen)
		this.scheduleRotation(gen)
		this.lastError = null
	}

	private scheduleHeartbeats(gen: number): void {
		if (!this.isActive(gen) || this.entries.size === 0) return
		this.heartbeatTimer = this.setTimer(() => {
			this.heartbeatTimer = null
			void this.heartbeatTick(gen)
		}, BADGE_HEARTBEAT_MS)
	}

	private async heartbeatTick(gen: number): Promise<void> {
		if (!this.isActive(gen) || !this.desktopRest) return
		const now = this.now()
		const events = [...this.entries.values()].map(entry => {
			const event = buildHeartbeatEvent(
				entry.game,
				entry,
				false,
				false,
				now,
				this.sequence(),
				this.desktopContext,
			)
			entry.heartbeatAt = now
			return event
		})
		if (events.length) {
			const result = await this.postScience(this.desktopRest, events)
			if (!this.isActive(gen)) return
			if (!result.ok) {
				this.lastError = `Science heartbeat failed: HTTP ${result.status}`
				this.log.warn(this.lastError)
			}
		}
		this.scheduleHeartbeats(gen)
	}

	private scheduleActivities(gen: number): void {
		if (!this.isActive(gen) || this.entries.size === 0) return
		this.activityTimer = this.setTimer(() => {
			this.activityTimer = null
			void this.activitiesTick(gen)
		}, BADGE_ACTIVITY_MS)
	}

	private async activitiesTick(gen: number): Promise<void> {
		if (!this.isActive(gen) || !this.desktopRest) return
		for (const entry of [...this.entries.values()]) {
			if (!this.isActive(gen)) return
			await this.postActivities(this.desktopRest, entry, false)
		}
		this.scheduleActivities(gen)
	}

	private scheduleRotation(gen: number): void {
		if (!this.isActive(gen)) return
		const settings = this.host.getSettings()
		if (settings.mode === 'variety' || settings.mode === 'both') {
			const key = Number(settings.rotateMinutes) || 15
			this.rotationTimer = this.setTimer(() => {
				this.rotationTimer = null
				void this.rotateGame(gen)
			}, key * 60_000)
		}
	}

	private async rotateGame(gen: number): Promise<void> {
		if (!this.isActive(gen)) return
		const settings = this.host.getSettings()
		const varietyDone =
			Object.keys(this.ledger.played).length >=
			Math.min(BADGE_VARIETY_TOP, Math.max(1, settings.varietyTarget))
		if (varietyDone) return
		const current = this.entries.get(0)
		if (!current) return
		this.entries.delete(0)
		await this.finishEntry(current, 0)
		if (!this.isActive(gen)) return
		const catalog = await this.host.loadCatalog().catch(() => [])
		if (!this.isActive(gen)) return
		const avoid = new Set([...this.entries.values()].map(e => e.game.id))
		avoid.add(current.game.id)
		const next = pickNextGame(catalog, this.ledger, avoid, this.random)
		if (!next) {
			this.scheduleRotation(gen)
			return
		}
		const entry = this.makeEntry(next, gen)
		const ok = await this.activate(entry, 0)
		if (ok && this.isActive(gen)) this.scheduleRotation(gen)
	}

	start(): void {
		if (this.running) return
		this.running = true
		this.lastError = null
		const gen = ++this.generation
		void this.initialize(gen)
	}

	stop(): void {
		if (!this.running && this.entries.size === 0) return
		this.running = false
		this.generation++
		if (this.heartbeatTimer != null) {
			this.clearTimer(this.heartbeatTimer)
			this.heartbeatTimer = null
		}
		if (this.activityTimer != null) {
			this.clearTimer(this.activityTimer)
			this.activityTimer = null
		}
		if (this.rotationTimer != null) {
			this.clearTimer(this.rotationTimer)
			this.rotationTimer = null
		}
		const entries = [...this.entries.entries()]
		this.entries.clear()
		for (const [slot, entry] of entries) {
			void this.finishEntry(entry, slot)
		}
		void this.persist()
		this.log.info('Badge engine stopped')
	}

	getStatus(): BadgeStatus {
		const current = this.entries.get(0)
		return {
			running: this.running,
			gameName: current?.game.name ?? null,
			varietyCount: Object.keys(this.ledger.played).length,
			secondsEstimate: this.ledger.secondsSession,
			lastError: this.lastError,
		}
	}
}
