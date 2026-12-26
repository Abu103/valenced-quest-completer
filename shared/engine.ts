/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Automation engine adapted from KornolQuest Mobile's engine (Talya,
 * Etorix and contributors, GPL-3.0-or-later), with pacing and account
 * restriction handling informed by Venus Patches' quest completer and
 * Orion's public architecture notes:
 *  - one quest runs at a time, soonest expiring first
 *  - enroll one quest at a time; refusals back off for hours, network
 *    failures for minutes, 429 honours Retry-After
 *  - account-wide Quest suspensions and enrollment blocks are honored
 *  - video progress mirrors Discord's player: reports go out every 6-8 s
 *    of played time (or larger steps), only while the app is active, at
 *    1x from resumption, and completed_at confirms success
 *  - server replies are mirrored into Discord's QuestStore and overlaid
 *    locally so stale store data cannot re-enroll or re-run a quest
 *  - stream quests and achievements are never touched
 */

import { DebugLog } from './log'
import {
	buildClaimPayload,
	buildEnrollPayload,
	claimQuest,
	chooseTask,
	enrollQuest,
	fetchQuestsWithMeta,
	isExpired,
	isMobileActivityQuest,
	questProgress,
	reportVideoProgress,
	resolveExecutablePath,
	rewardLabel,
	rewardMatchesFilter,
	sendHeartbeat,
	userStatusFromBody,
	type QuestResponse,
} from './quests'
import { VIDEO_LEEWAY_SECONDS, videoPacing } from './settings'
import type {
	EngineHost,
	EngineLog,
	EngineStatus,
	HeartbeatTaskChoice,
	Quest,
	QuestCompleterSettings,
	QuestDisplayRow,
	QuestState,
	QuestStoreShape,
	QuestUserStatus,
	RestClient,
	ServerStatusKind,
	TaskChoice,
	VideoTaskChoice,
} from './types'

const REFUSED_BACKOFF_MS = 6 * 60 * 60 * 1000
const OFFLINE_BACKOFF_MS = 5 * 60 * 1000
const LONG_RETRY_BACKOFF_MS = 30 * 60 * 1000
const CLAIM_FAIL_BACKOFF_MS = 10 * 60 * 1000
const HEARTBEAT_MS = 60_000
const HEARTBEAT_TAIL_MS = 1_000
const STALLED_BEATS_LIMIT = 5
const FIRST_SCAN_DELAY_MS = 5_000
const FINISHED_BACKOFF_MS = 10 * 60 * 1000
const STALLED_BACKOFF_MS = OFFLINE_BACKOFF_MS * 6
const EVENT_SCAN_MIN_GAP_MS = 8_000

export interface EngineCoreHost extends EngineHost {}

interface RunningQuest {
	questId: string
	questName: string
	generation: number
	choice: VideoTaskChoice | HeartbeatTaskChoice
	beatingAsDesktopTask: boolean
	terminated: boolean
	rest: RestClient | null
}

interface Restrictions {
	suspended: boolean
	suspendedUntil: string | null
	enrollmentBlockedUntil: string | null
	blockedUntilMs: number
}

function mergeStatus(
	base: QuestUserStatus | null | undefined,
	overlay: QuestUserStatus | null | undefined,
): QuestUserStatus | null {
	if (!base && !overlay) return null
	const progress: Record<string, { value?: number } | undefined> = {
		...(base?.progress ?? {}),
	}
	for (const [key, value] of Object.entries(overlay?.progress ?? {})) {
		const current = progress[key]?.value ?? 0
		const next = value?.value ?? 0
		if (next > current) progress[key] = { ...(progress[key] ?? {}), value: next }
	}
	return {
		enrolledAt: overlay?.enrolledAt ?? base?.enrolledAt ?? null,
		completedAt: overlay?.completedAt ?? base?.completedAt ?? null,
		claimedAt: overlay?.claimedAt ?? base?.claimedAt ?? null,
		progress,
	}
}

function storeReflects(
	base: QuestUserStatus | null | undefined,
	overlay: QuestUserStatus,
): boolean {
	if (!base) return false
	if (overlay.claimedAt && base.claimedAt) return true
	if (overlay.completedAt && base.completedAt) return true
	if (!overlay.enrolledAt || !base.enrolledAt) return false
	for (const [key, value] of Object.entries(overlay.progress)) {
		if ((value?.value ?? 0) > (base.progress?.[key]?.value ?? 0)) return false
	}
	return true
}

export class QuestEngine {
	private generation = 0
	private started = false
	private scanTimer: ReturnType<typeof setTimeout> | null = null
	private firstScanTimer: ReturnType<typeof setTimeout> | null = null
	private followUpTimer: ReturnType<typeof setTimeout> | null = null
	private running: RunningQuest | null = null
	private enrolling = false
	private scanning = false
	private preferQuestId: string | null = null
	private lastKnownQuestCount = 0
	private completedCount = 0
	private lastScanAt: string | null = null
	private lastError: string | null = null
	private lastQuests: Quest[] = []
	private restAccessSuspendedUntil: string | null = null
	private restEnrollmentBlockedUntil: string | null = null
	private suspended = false
	private suspendedUntil: string | null = null
	private enrollmentBlockedUntil: string | null = null
	private localEnrollBlockedUntil = 0
	private suspendedNotified = false
	private lastEventScanAt = 0
	private skipUntil = new Map<string, number>()
	private claimBlockedUntil = new Map<string, number>()
	private overlays = new Map<string, QuestUserStatus>()
	private notifiedCompleted = new Set<string>()
	private executableByQuest = new Map<string, string | null>()

	constructor(private readonly host: EngineCoreHost) {}

	private get log(): EngineLog {
		return this.host.log
	}

	private isActive(gen: number): boolean {
		return this.started && gen === this.generation
	}

	private isPaused(): boolean {
		return this.host.getSettings().paused === true
	}

	private taskFor(
		quest: Quest,
		settings: QuestCompleterSettings,
	): TaskChoice {
		const desktopAvailable = !!this.host.getDesktopRest?.()
		const heartbeatAllowed =
			settings.experimentalHeartbeats &&
			(desktopAvailable || isMobileActivityQuest(quest))
		return chooseTask(quest, heartbeatAllowed)
	}

	private sleep(ms: number): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, ms))
	}

	/** A short follow-up scan so newly enrolled or finished quests move promptly. */
	private scheduleFollowUp(delayMs = 4_000): void {
		if (!this.started) return
		if (this.followUpTimer) clearTimeout(this.followUpTimer)
		this.followUpTimer = setTimeout(() => {
			this.followUpTimer = null
			if (this.started) void this.scan(this.generation)
		}, Math.max(250, delayMs + Math.floor(Math.random() * 2_000)))
	}

	/** Read settings and keep a DebugLog's debug gate in sync. */
	private settings(): QuestCompleterSettings {
		const settings = this.host.getSettings()
		if (this.log instanceof DebugLog) this.log.setDebugEnabled(settings.debugMode)
		return settings
	}

	private flag(key: string): any {
		try {
			const store = this.host.getStore() as any
			if (!store) return undefined
			const value = store[key]
			return typeof value === 'function' ? value.call(store) : value
		} catch {
			return undefined
		}
	}

	private parseTime(value: any): number {
		if (value == null || value === '') return NaN
		if (value instanceof Date) return value.getTime()
		if (typeof value === 'number') return value
		return Date.parse(String(value))
	}

	private readRestrictions(now: number): Restrictions {
		const storeSuspendedRaw =
			this.flag('questAccessSuspendedUntil') ??
			this.flag('questAccessSuspendedUntilDate')
		const storeSuspendedMs = this.parseTime(storeSuspendedRaw)
		const restSuspendedMs = this.parseTime(this.restAccessSuspendedUntil)
		const suspendedUntilMs = Math.max(
			Number.isFinite(storeSuspendedMs) ? storeSuspendedMs : 0,
			Number.isFinite(restSuspendedMs) ? restSuspendedMs : 0,
		)
		const suspended =
			this.flag('isQuestAccessSuspended') === true ||
			(suspendedUntilMs > now)
		const blockedRaw = Math.max(
			Number.isFinite(this.parseTime(this.flag('questEnrollmentBlockedUntil')))
				? this.parseTime(this.flag('questEnrollmentBlockedUntil'))
				: 0,
			Number.isFinite(this.parseTime(this.flag('enrollmentBlockedUntil')))
				? this.parseTime(this.flag('enrollmentBlockedUntil'))
				: 0,
			Number.isFinite(this.parseTime(this.restEnrollmentBlockedUntil))
				? this.parseTime(this.restEnrollmentBlockedUntil)
				: 0,
			this.localEnrollBlockedUntil,
		)
		return {
			suspended,
			suspendedUntil:
				suspendedUntilMs > 0
					? new Date(suspendedUntilMs).toISOString()
					: null,
			enrollmentBlockedUntil:
				blockedRaw > now ? new Date(blockedRaw).toISOString() : null,
			blockedUntilMs: blockedRaw,
		}
	}

	private async loadQuests(): Promise<Quest[]> {
		const result = await fetchQuestsWithMeta(
			this.host.getRest(),
			this.host.getStore(),
			this.log,
		)
		if (result.source === 'rest') {
			this.restAccessSuspendedUntil = result.accessSuspendedUntil
			this.restEnrollmentBlockedUntil = result.enrollmentBlockedUntil
		} else {
			this.restAccessSuspendedUntil = null
			this.restEnrollmentBlockedUntil = null
		}
		return result.quests.map(quest => {
			const overlay = this.overlays.get(quest.id)
			if (!overlay) return quest
			if (storeReflects(quest.userStatus, overlay)) {
				this.overlays.delete(quest.id)
				return quest
			}
			return { ...quest, userStatus: mergeStatus(quest.userStatus, overlay) }
		})
	}

	/** Mirror a server reply into the client and record a local overlay. */
	private recordServerStatus(
		kind: ServerStatusKind,
		questId: string,
		body: any,
		synthetic?: Partial<QuestUserStatus>,
	): QuestUserStatus | null {
		let fromHost: QuestUserStatus | null = null
		try {
			fromHost = this.host.applyServerStatus?.(kind, questId, body) ?? null
		} catch (error) {
			this.log.debug('applyServerStatus threw', error)
		}
		const fromBody = userStatusFromBody(body)
		let next = mergeStatus(fromBody, fromHost)
		if (synthetic) next = mergeStatus(next, synthetic as QuestUserStatus)
		if (next) {
			const previous = this.overlays.get(questId) ?? null
			this.overlays.set(questId, mergeStatus(previous, next)!)
		}
		return next
	}

	// ------------------------------------------------------------------
	// Task runners
	// ------------------------------------------------------------------

	private handleRunFailure(quest: Quest, response: QuestResponse): void {
		const now = Date.now()
		let wait = response.retryAfterMs ?? 0
		if (wait > 0) {
			this.skipUntil.set(quest.id, now + Math.max(wait, OFFLINE_BACKOFF_MS))
		} else if (response.status >= 400 && response.status < 500) {
			wait = REFUSED_BACKOFF_MS
			this.skipUntil.set(quest.id, now + wait)
		} else if (response.status >= 500) {
			wait = LONG_RETRY_BACKOFF_MS
			this.skipUntil.set(quest.id, now + wait)
		} else {
			wait = OFFLINE_BACKOFF_MS
			this.skipUntil.set(quest.id, now + wait)
		}
		this.lastError = `"${quest.name}": ${response.status > 0 ? `HTTP ${response.status}` : 'network error'}${response.code !== undefined ? ` (${response.code})` : ''}${response.message ? ` ${response.message}` : ''}`
		this.log.warn(
			`Quest ${quest.id} failed (${response.status || 'network'}${response.code !== undefined ? `, code ${response.code}` : ''}); backing off ${Math.round(wait / 60000)} min.`,
		)
	}

	private async runVideoQuest(
		quest: Quest,
		choice: VideoTaskChoice,
		gen: number,
	): Promise<boolean> {
		const settings = this.settings()
		const pacing = videoPacing(settings.speedMode)
		const enrolledAt = quest.userStatus?.enrolledAt
			? Date.parse(quest.userStatus.enrolledAt)
			: NaN
		if (!Number.isFinite(enrolledAt)) {
			this.log.warn(
				`Quest ${quest.id} has no enrollment time; cannot pace video progress.`,
			)
			return false
		}
		const target = choice.target
		let done = Math.max(0, questProgress(quest, choice.taskType))
		const from = done
		let played = 0
		let tick = Date.now()

		const report = async (timestamp: number): Promise<boolean> => {
			const response = await reportVideoProgress(
				this.host.getRest(),
				quest.id,
				timestamp,
				this.log,
			)
			if (!response.ok) {
				if (this.isActive(gen)) this.handleRunFailure(quest, response)
				return false
			}
			const body = response.body
			this.recordServerStatus('video', quest.id, body)
			this.log.debug(
				`video ${quest.id}: reported ${Math.round(timestamp * 1000) / 1000}s of ${target}s, completed=${!!body?.completed_at}`,
			)
			return !!body?.completed_at
		}

		while (this.isActive(gen) && !this.isPaused() && done < target) {
			if (this.host.isAppActive?.() === false) {
				this.log.debug(
					`video ${quest.id}: app is in the background; pausing until active`,
				)
				return false
			}
			const next = Math.min(
				target,
				done +
					pacing.minStepSeconds +
					Math.random() * (pacing.maxStepSeconds - pacing.minStepSeconds),
			)
			const now = Date.now()
			played += now - tick
			tick = now
			// 1x from where this run resumed, never ahead of elapsed time since enrollment.
			const playing = Math.min(
				(now - enrolledAt) / 1000 + VIDEO_LEEWAY_SECONDS,
				from + played / 1000,
			)
			if (playing < next) {
				await this.sleep(
					Math.min(
						pacing.pollMs,
						Math.max(250, Math.ceil((next - playing) * 1000)),
					),
				)
				continue
			}
			const timestamp = Math.min(target, playing)
			const completed = await report(timestamp)
			if (!this.isActive(gen)) return false
			if (completed) return true
			done = Math.max(done, timestamp)
		}
		if (!this.isActive(gen) || this.isPaused()) return false
		// Reaching the time target is not completion: Discord confirms completed_at
		// on a report, so send the final target once and read the answer.
		const completed = await report(target)
		return this.isActive(gen) && completed
	}

	private async runHeartbeatQuest(
		quest: Quest,
		choice: HeartbeatTaskChoice,
		gen: number,
		entry: RunningQuest,
	): Promise<boolean> {
		const { taskType, target, applicationId } = choice
		const rest = isMobileActivityQuest(quest)
			? this.host.getRest()
			: this.host.getDesktopRest?.() ?? null
		if (!rest) {
			this.skipUntil.set(quest.id, Date.now() + REFUSED_BACKOFF_MS)
			this.lastError = 'Desktop identity unavailable'
			this.log.warn(
				`Desktop identity unavailable; skipping heartbeat quest ${quest.id}.`,
			)
			return false
		}
		entry.rest = rest
		if (!this.executableByQuest.has(quest.id)) {
			this.executableByQuest.set(
				quest.id,
				choice.kind === 'play'
					? await resolveExecutablePath(rest, applicationId, this.log)
					: null,
			)
		}
		const executablePath = this.executableByQuest.get(quest.id) ?? null
		entry.beatingAsDesktopTask = true

		let best = questProgress(quest, taskType)
		let stalled = 0
		while (this.isActive(gen)) {
			if (this.isPaused()) {
				if (!entry.terminated) {
					entry.terminated = true
					await this.sendTerminalBeat(quest.id, choice, rest)
				}
				return false
			}
			const sentAt = Date.now()
			const reply = await sendHeartbeat(
				rest,
				quest.id,
				applicationId,
				executablePath,
				false,
				taskType,
				this.log,
			)
			this.log.debug(
				`heartbeat ${quest.id} (${taskType}): ok=${reply.ok}, HTTP ${reply.status}, progress=${reply.progressValue ?? 'none'}, completed=${reply.completed}`,
			)
			if (!this.isActive(gen)) return false
			if (!reply.ok) {
				const response = reply.response
				let wait = response.retryAfterMs ?? 0
				if (reply.status >= 400 && reply.status < 500) wait = Math.max(wait, REFUSED_BACKOFF_MS)
				else wait = Math.max(wait, OFFLINE_BACKOFF_MS)
				this.skipUntil.set(quest.id, Date.now() + wait)
				this.lastError = `"${quest.name}": heartbeat HTTP ${reply.status}${response.code !== undefined ? ` (${response.code})` : ''}`
				this.log.warn(
					`Heartbeat for quest ${quest.id} refused (HTTP ${reply.status}); backing off ${Math.round(wait / 60000)} min.`,
				)
				return false
			}
			if (reply.body) {
				this.recordServerStatus('heartbeat', quest.id, reply.body, {
					enrolledAt: quest.userStatus?.enrolledAt ?? null,
					completedAt: reply.completed
						? new Date().toISOString()
						: null,
					claimedAt: null,
					progress: {},
				})
			}
			if (reply.completed) return true
			if (reply.progressValue != null) {
				if (reply.progressValue > best) {
					best = reply.progressValue
					stalled = 0
				} else if (++stalled >= STALLED_BEATS_LIMIT) {
					this.log.warn(
						`Discord stopped counting time for quest ${quest.id}; giving up for now.`,
					)
					this.skipUntil.set(
						quest.id,
						Date.now() + STALLED_BACKOFF_MS,
					)
					return false
				}
			}
			const leftMs = Math.max(0, (target - best) * 1000)
			const wait =
				leftMs <= HEARTBEAT_MS ? leftMs + HEARTBEAT_TAIL_MS : HEARTBEAT_MS
			await this.sleep(Math.max(0, wait - (Date.now() - sentAt)))
		}
		return false
	}

	private async sendTerminalBeat(
		questId: string,
		choice: HeartbeatTaskChoice,
		rest?: RestClient | null,
	): Promise<void> {
		try {
			await sendHeartbeat(
				rest ?? this.host.getRest(),
				questId,
				choice.applicationId,
				this.executableByQuest.get(questId) ?? null,
				true,
				choice.taskType,
				this.log,
			)
		} catch (error) {
			this.log.warn('Terminal heartbeat failed', error)
		}
	}

	// ------------------------------------------------------------------
	// Actions
	// ------------------------------------------------------------------

	private async doEnroll(quest: Quest): Promise<boolean> {
		if (this.enrolling) return false
		this.enrolling = true
		try {
			let payload: Record<string, unknown> | undefined
			try {
				payload = this.host.getEnrollPayload?.(quest.id, quest)
			} catch (error) {
				this.log.debug('getEnrollPayload threw', error)
			}
			const result = await enrollQuest(
				this.host.getRest(),
				quest.id,
				this.log,
				buildEnrollPayload(quest, payload),
			)
			if (result.ok) {
				const status = this.recordServerStatus('enroll', quest.id, result.body)
				if (!status) {
					this.recordServerStatus('enroll', quest.id, null, {
						enrolledAt: new Date().toISOString(),
						completedAt: null,
						claimedAt: null,
						progress: {},
					})
				}
				this.log.info(`Enrolled in quest ${quest.id} (${quest.name}).`)
				return true
			}
			const now = Date.now()
			const wait =
				result.retryAfterMs ??
				(result.status > 0 ? REFUSED_BACKOFF_MS : OFFLINE_BACKOFF_MS)
			this.skipUntil.set(quest.id, now + wait)
			if (result.retryAfterMs && result.retryAfterMs > 5_000) {
				this.localEnrollBlockedUntil = now + result.retryAfterMs
				this.enrollmentBlockedUntil = new Date(
					this.localEnrollBlockedUntil,
				).toISOString()
			}
			this.lastError = `Enroll failed for "${quest.name}": ${result.status > 0 ? `HTTP ${result.status}` : 'network error'}${result.code !== undefined ? ` (${result.code})` : ''}`
			this.log.warn(
				`Enroll failed for quest ${quest.id} (${result.status || 'network'}${result.code !== undefined ? `, code ${result.code}` : ''}); backing off ${Math.round(wait / 60000)} min.`,
			)
			return false
		} finally {
			this.enrolling = false
		}
	}

	private async doClaim(quest: Quest, manual = false): Promise<boolean> {
		const now = Date.now()
		if (!manual && (this.claimBlockedUntil.get(quest.id) ?? 0) > now) {
			return false
		}
		let hostClaim: Record<string, unknown> | undefined
		try {
			hostClaim = this.host.getClaimPayload?.(quest.id, quest)
		} catch (error) {
			this.log.debug('getClaimPayload threw', error)
		}
		const result = await claimQuest(
			this.host.getRest(),
			quest.id,
			this.log,
			buildClaimPayload(quest, hostClaim),
		)
		if (result.ok) {
			this.claimBlockedUntil.delete(quest.id)
			const status = this.recordServerStatus('claim', quest.id, result.body)
			if (!status) {
				this.recordServerStatus('claim', quest.id, null, {
					enrolledAt: quest.userStatus?.enrolledAt ?? null,
					completedAt: quest.userStatus?.completedAt ?? null,
					claimedAt: new Date().toISOString(),
					progress: {},
				})
			}
			this.log.info(`Claimed the reward for quest ${quest.id} (${quest.name}).`)
			this.host.notify(`Claimed the reward for "${quest.name}".`, 'success')
			return true
		}
		const wait = Math.max(
			result.retryAfterMs ?? 0,
			CLAIM_FAIL_BACKOFF_MS,
		)
		this.claimBlockedUntil.set(quest.id, now + wait)
		this.lastError = `Claim failed for "${quest.name}": ${result.status > 0 ? `HTTP ${result.status}` : 'network error'}${result.code !== undefined ? ` (${result.code})` : ''}`
		this.log.warn(
			`Claim failed for quest ${quest.id} (${result.status || 'network'}${result.code !== undefined ? `, code ${result.code}` : ''}); backing off ${Math.round(wait / 60000)} min. Claim it manually in the Quests screen if needed.`,
		)
		if (manual) {
			this.host.notify(
				`Could not claim "${quest.name}". Try again from the Quests screen.`,
				'critical',
			)
		}
		return false
	}

	// ------------------------------------------------------------------
	// Scan
	// ------------------------------------------------------------------

	private async scan(gen: number): Promise<void> {
		if (!this.isActive(gen) || this.scanning) return
		this.scanning = true
		try {
			await this.scanInner(gen)
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error)
			this.log.error('Scan failed', error)
		} finally {
			this.scanning = false
		}
	}

	private async scanInner(gen: number): Promise<void> {
		const settings = this.settings()
		const now = Date.now()
		if (settings.paused) {
			this.log.debug('scan: automation is paused')
			return
		}

		let restrictions = this.readRestrictions(now)
		this.suspended = restrictions.suspended
		this.suspendedUntil = restrictions.suspendedUntil
		this.enrollmentBlockedUntil = restrictions.enrollmentBlockedUntil
		if (restrictions.suspended) {
			if (!this.suspendedNotified) {
				this.suspendedNotified = true
				this.lastError = `Discord has paused Quests on this account${restrictions.suspendedUntil ? ` until ${restrictions.suspendedUntil.slice(0, 10)}` : ''}.`
				this.log.warn(this.lastError)
				this.host.notify(this.lastError, 'critical')
			}
			return
		}
		this.suspendedNotified = false

		try {
			this.host.refreshQuests?.(false)
		} catch (error) {
			this.log.debug('refreshQuests threw', error)
		}

		let quests: Quest[]
		try {
			quests = await this.loadQuests()
		} catch (error) {
			this.lastError = 'Quest fetch failed'
			this.log.error('Quest fetch failed', error)
			return
		}
		this.lastScanAt = new Date().toISOString()
		this.lastKnownQuestCount = quests.length
		this.lastQuests = quests
		restrictions = this.readRestrictions(Date.now())
		this.suspended = restrictions.suspended
		this.suspendedUntil = restrictions.suspendedUntil
		this.enrollmentBlockedUntil = restrictions.enrollmentBlockedUntil
		if (restrictions.suspended) {
			if (!this.suspendedNotified) {
				this.suspendedNotified = true
				this.lastError = `Discord has paused Quests on this account${restrictions.suspendedUntil ? ` until ${restrictions.suspendedUntil.slice(0, 10)}` : ''}.`
				this.log.warn(this.lastError)
				this.host.notify(this.lastError, 'critical')
			}
			return
		}
		this.log.debug(
			`scan: ${quests.length} quests fetched; paused=${settings.paused}, autoEnroll=${settings.autoEnroll}, autoComplete=${settings.autoComplete}, autoClaim=${settings.autoClaim}, rewardFilter=${settings.rewardFilter}, speedMode=${settings.speedMode}, heartbeats=${settings.experimentalHeartbeats}`,
		)
		if (!this.isActive(gen) || !quests.length) return

		const ignored = new Set(settings.ignoredQuestIds)
		for (const quest of quests) {
			if (isExpired(quest, now))
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): expired at ${quest.expiresAt}`,
				)
			else if (ignored.has(quest.id))
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): ignored by you`,
				)
			else if (!rewardMatchesFilter(quest.reward, settings.rewardFilter))
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): reward filter ${settings.rewardFilter} does not match ${quest.reward.categories.join(',')}`,
				)
			else if ((this.skipUntil.get(quest.id) ?? 0) > now)
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): in backoff for another ${Math.ceil(((this.skipUntil.get(quest.id) ?? 0) - now) / 1000)}s`,
				)
			else if (quest.userStatus?.claimedAt)
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): already completed and claimed`,
				)
			else if (
				!quest.userStatus?.enrolledAt &&
				!quest.userStatus?.completedAt &&
				this.taskFor(quest, settings) === null
			)
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): no completable task (${Object.keys(quest.tasks).join(',') || 'none'})`,
				)
		}

		const usable = quests
			.filter(
				q =>
					!isExpired(q, now) &&
					!ignored.has(q.id) &&
					rewardMatchesFilter(q.reward, settings.rewardFilter) &&
					(this.skipUntil.get(q.id) ?? 0) <= now,
			)
			.sort(
				(a, b) =>
					(a.expiresAt ? Date.parse(a.expiresAt) : Infinity) -
					(b.expiresAt ? Date.parse(b.expiresAt) : Infinity),
			)

		if (settings.autoClaim) {
			for (const quest of usable) {
				if (quest.userStatus?.completedAt && !quest.userStatus.claimedAt) {
					await this.doClaim(quest)
					if (!this.isActive(gen)) return
				}
			}
		}

		if (settings.notifyCompleted) {
			for (const quest of usable) {
				if (
					quest.userStatus?.completedAt &&
					!quest.userStatus.claimedAt &&
					!this.notifiedCompleted.has(quest.id)
				) {
					this.notifiedCompleted.add(quest.id)
					this.host.notify(
						`"${quest.name}" is complete. Claim its reward in the Quests screen.`,
						'success',
					)
				}
			}
		}

		if (
			settings.autoEnroll &&
			!this.enrolling &&
			restrictions.blockedUntilMs <= Date.now()
		) {
			const candidate = usable.find(
				q =>
					!q.userStatus?.enrolledAt &&
					!q.userStatus?.completedAt &&
					this.taskFor(q, settings) !== null,
			)
			if (candidate) {
				this.log.debug(
					`scan: enrolling in quest ${candidate.id} (${candidate.name})`,
				)
				const enrolled = await this.doEnroll(candidate)
				if (!this.isActive(gen)) return
				if (enrolled) this.scheduleFollowUp(3_000)
			} else {
				this.log.debug(
					'scan: no unenrolled quest with a completable task to enroll in',
				)
			}
		} else if (restrictions.blockedUntilMs > Date.now()) {
			this.log.debug(
				`scan: enrollment blocked until ${restrictions.enrollmentBlockedUntil}`,
			)
		}

		if (this.running) {
			this.log.debug(
				`scan: quest ${this.running.questId} is already running; skipping the run pass`,
			)
			return
		}

		if (!settings.autoComplete) {
			this.log.debug('scan: autoComplete is off; skipping the run pass')
			return
		}

		const preferred = this.preferQuestId
		this.preferQuestId = null
		const runnable =
			(preferred
				? usable.find(
						q =>
							q.id === preferred &&
							q.userStatus?.enrolledAt &&
							!q.userStatus.completedAt &&
							this.taskFor(q, settings) !== null,
					)
				: undefined) ??
			usable.find(
				q =>
					q.userStatus?.enrolledAt &&
					!q.userStatus.completedAt &&
					this.taskFor(q, settings) !== null,
			)
		if (!runnable) {
			this.log.debug(
				'scan: no enrolled, unfinished quest with a completable task to run',
			)
			return
		}
		const choice = this.taskFor(runnable, settings)
		if (!choice) return

		const entry: RunningQuest = {
			questId: runnable.id,
			questName: runnable.name,
			generation: gen,
			choice,
			beatingAsDesktopTask: false,
			terminated: false,
			rest: null,
		}
		this.running = entry
		this.log.info(
			`Completing quest ${runnable.id} (${runnable.name}) via ${choice.kind} task ${choice.taskType}, target ${choice.target}.`,
		)
		try {
			const done =
				choice.kind === 'video'
					? await this.runVideoQuest(runnable, choice as VideoTaskChoice, gen)
					: await this.runHeartbeatQuest(
							runnable,
							choice as HeartbeatTaskChoice,
							gen,
							entry,
						)
			if (done && this.isActive(gen)) {
				this.completedCount++
				this.lastError = null
				if (this.isPaused()) {
					this.skipUntil.set(runnable.id, Date.now() + FINISHED_BACKOFF_MS)
				} else {
					if (settings.notifyCompleted) {
						this.notifiedCompleted.add(runnable.id)
						this.host.notify(
							`Quest Completer finished "${runnable.name}".`,
							'success',
						)
					}
					this.skipUntil.set(runnable.id, Date.now() + FINISHED_BACKOFF_MS)
				}
			} else if (done) {
				this.skipUntil.set(runnable.id, Date.now() + FINISHED_BACKOFF_MS)
			}
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error)
			this.log.error(`Completing quest ${runnable.id} failed`, error)
			this.skipUntil.set(runnable.id, Date.now() + OFFLINE_BACKOFF_MS)
		} finally {
			if (this.running === entry) this.running = null
			if (this.isActive(gen)) this.scheduleFollowUp(2_000)
		}
	}

	// ------------------------------------------------------------------
	// Public lifecycle and API
	// ------------------------------------------------------------------

	start(): void {
		if (this.started) return
		const settings = this.settings()
		this.started = true
		const gen = ++this.generation
		const intervalSeconds = settings.pollIntervalSeconds
		this.firstScanTimer = setTimeout(() => {
			this.firstScanTimer = null
			void this.scan(gen)
		}, FIRST_SCAN_DELAY_MS)
		this.scanTimer = setInterval(() => {
			void this.scan(gen)
		}, intervalSeconds * 1000)
		this.log.info(
			`Quest Completer engine started (scan every ${intervalSeconds}s).`,
		)
	}

	stop(): void {
		if (!this.started) return
		this.started = false
		this.generation++
		if (this.firstScanTimer) {
			clearTimeout(this.firstScanTimer)
			this.firstScanTimer = null
		}
		if (this.followUpTimer) {
			clearTimeout(this.followUpTimer)
			this.followUpTimer = null
		}
		if (this.scanTimer) {
			clearInterval(this.scanTimer)
			this.scanTimer = null
		}
		const entry = this.running
		this.running = null
		if (entry && entry.beatingAsDesktopTask && !entry.terminated) {
			entry.terminated = true
			const choice = entry.choice
			if (choice.kind !== 'video') {
				void this.sendTerminalBeat(
					entry.questId,
					choice as HeartbeatTaskChoice,
					entry.rest,
				)
			}
		}
		this.log.info('Quest Completer engine stopped.')
	}

	isStarted(): boolean {
		return this.started
	}

	isRunningQuest(): string | null {
		return this.running?.questId ?? null
	}

	runScanNow(): void {
		this.lastEventScanAt = Date.now()
		try {
			this.host.refreshQuests?.(true)
		} catch (error) {
			this.log.debug('refreshQuests threw', error)
		}
		void this.scan(this.generation)
	}

	/** Called by the client when its QuestStore changes; throttled. */
	notifyQuestListChanged(): void {
		if (!this.started || this.scanning) return
		const now = Date.now()
		if (now - this.lastEventScanAt < EVENT_SCAN_MIN_GAP_MS) return
		this.lastEventScanAt = now
		this.log.debug('quest store changed; scanning')
		void this.scan(this.generation)
	}

	getTrackedQuestCount(): number {
		return this.lastKnownQuestCount
	}

	getStatus(): EngineStatus {
		const settings = this.host.getSettings()
		const now = Date.now()
		const ignored = new Set(settings.ignoredQuestIds)
		const active = this.lastQuests.filter(
			quest => !isExpired(quest, now) && !ignored.has(quest.id),
		)
		const enrolledCount = active.filter(
			q => q.userStatus?.enrolledAt && !q.userStatus?.completedAt,
		).length
		const claimableCount = this.lastQuests.filter(
			q => q.userStatus?.completedAt && !q.userStatus?.claimedAt,
		).length
		return {
			paused: settings.paused,
			suspended: this.suspended,
			suspendedUntil: this.suspendedUntil,
			enrollmentBlockedUntil: this.enrollmentBlockedUntil,
			trackedCount: this.lastKnownQuestCount,
			completedCount: this.completedCount,
			lastScanAt: this.lastScanAt,
			lastError: this.lastError,
			runningQuestId: this.running?.questId ?? null,
			runningQuestName: this.running?.questName ?? null,
			enrolledCount,
			claimableCount,
		}
	}

	async enrollQuestNow(questId: string): Promise<boolean> {
		if (!this.started) return false
		this.skipUntil.delete(questId)
		const quest = (await this.loadQuests().catch(() => [])).find(
			q => q.id === questId,
		)
		if (!quest) {
			this.host.notify('Quest not found. Refresh the quest list.', 'critical')
			return false
		}
		if (quest.userStatus?.enrolledAt || quest.userStatus?.completedAt) {
			this.host.notify(`"${quest.name}" is already enrolled.`)
			return false
		}
		const ok = await this.doEnroll(quest)
		if (ok) {
			this.host.notify(`Enrolled in "${quest.name}".`, 'success')
			this.scheduleFollowUp(1_000)
		} else
			this.host.notify(
				`Could not enroll in "${quest.name}". See Debug Logs for details.`,
				'critical',
			)
		void this.scan(this.generation)
		return ok
	}

	async claimQuestNow(questId: string): Promise<boolean> {
		if (!this.started) return false
		const quest = (await this.loadQuests().catch(() => [])).find(
			q => q.id === questId,
		)
		if (!quest) {
			this.host.notify('Quest not found. Refresh the quest list.', 'critical')
			return false
		}
		return this.doClaim(quest, true)
	}

	runQuestNow(questId: string): void {
		if (!this.started) return
		this.skipUntil.delete(questId)
		this.preferQuestId = questId
		this.lastEventScanAt = 0
		this.log.info(`Run now requested for quest ${questId}.`)
		void this.scan(this.generation)
	}

	async listQuestsForDisplay(): Promise<QuestDisplayRow[]> {
		const settings = this.settings()
		const quests = await this.loadQuests().catch(() => [] as Quest[])
		this.lastKnownQuestCount = quests.length
		this.lastQuests = quests
		const now = Date.now()
		const ignored = new Set(settings.ignoredQuestIds)
		return quests.map(quest => {
			const status = quest.userStatus
			const choice = this.taskFor(quest, settings)
			const expired = isExpired(quest, now)
			const isIgnored = ignored.has(quest.id)
			let state: QuestState
			if (status?.claimedAt) state = 'claimed'
			else if (status?.completedAt) state = 'completed'
			else if (isIgnored) state = 'ignored'
			else if (expired) state = 'expired'
			else if (!choice) state = 'unsupported'
			else if (status?.enrolledAt) state = 'enrolled'
			else state = 'not-enrolled'

			let detail: string
			switch (state) {
				case 'claimed':
					detail = 'Claimed'
					break
				case 'completed':
					detail = 'Completed, unclaimed'
					break
				case 'ignored':
					detail = 'Ignored'
					break
				case 'expired':
					detail = 'Expired'
					break
				case 'enrolled': {
					if (choice) {
						const progress = questProgress(quest, choice.taskType)
						detail = `Enrolled, ${Math.floor(progress)} / ${Math.ceil(choice.target)} (${choice.kind})`
					} else {
						detail = 'Enrolled, no completable task'
					}
					break
				}
				case 'not-enrolled':
					detail = choice
						? `Not enrolled (${choice.kind})`
						: 'Not enrolled'
					break
				case 'unsupported':
				default:
					detail = `No supported task${
						Object.keys(quest.tasks).length
							? ` (${Object.keys(quest.tasks).join(', ')})`
							: ''
					}`
			}
			if (quest.expiresAt) detail += `, expires ${quest.expiresAt.slice(0, 10)}`
			return {
				id: quest.id,
				name: quest.name,
				detail,
				reward: rewardLabel(quest.reward),
				state,
				taskKind: choice?.kind ?? null,
				ignored: isIgnored,
				canEnroll:
					!isIgnored &&
					!expired &&
					!status?.enrolledAt &&
					!status?.completedAt &&
					choice !== null,
				canRun:
					!isIgnored &&
					!expired &&
					!!status?.enrolledAt &&
					!status?.completedAt &&
					choice !== null,
				canClaim: !!status?.completedAt && !status?.claimedAt,
			}
		})
	}
}
