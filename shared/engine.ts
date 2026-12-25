/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Automation engine adapted from KornolQuest Mobile's engine (Talya,
 * Etorix and contributors, GPL-3.0-or-later), whose pacing follows Venus
 * Patches' in-app quest completer:
 *  - one quest at a time, soonest expiring first
 *  - enroll one quest at a time; refusals back off for hours, network
 *    failures for minutes
 *  - video progress paced at 1x (server caps at elapsed + leeway) and
 *    read back from server replies
 *  - play/activity heartbeats once a minute, optional and experimental
 *  - stream quests are never touched
 */

import { DebugLog } from './log'
import {
	claimQuest,
	chooseTask,
	enrollQuest,
	fetchQuests,
	isExpired,
	questProgress,
	reportVideoProgress,
	resolveExecutablePath,
	sendHeartbeat,
} from './quests'
import { VIDEO_LEEWAY_SECONDS, videoPacing } from './settings'
import type {
	EngineLog,
	HeartbeatTaskChoice,
	Quest,
	QuestCompleterSettings,
	QuestDisplayRow,
	QuestStoreShape,
	RestClient,
	VideoTaskChoice,
} from './types'

const REFUSED_BACKOFF_MS = 6 * 60 * 60 * 1000
const OFFLINE_BACKOFF_MS = 5 * 60 * 1000
const HEARTBEAT_MS = 60_000
const HEARTBEAT_TAIL_MS = 1_000
const STALLED_BEATS_LIMIT = 5
const FIRST_SCAN_DELAY_MS = 5_000
const FINISHED_BACKOFF_MS = 10 * 60 * 1000
const STALLED_BACKOFF_MS = OFFLINE_BACKOFF_MS * 6

export interface EngineHost {
	getRest(): RestClient | null
	getStore(): QuestStoreShape | null
	getSettings(): QuestCompleterSettings
	log: EngineLog
	notify(message: string, tone?: 'default' | 'success' | 'critical'): void
}

interface RunningQuest {
	questId: string
	generation: number
	choice: VideoTaskChoice | HeartbeatTaskChoice
	beatingAsDesktopTask: boolean
	terminated: boolean
}

export class QuestEngine {
	private generation = 0
	private started = false
	private scanTimer: ReturnType<typeof setTimeout> | null = null
	private firstScanTimer: ReturnType<typeof setTimeout> | null = null
	private running: RunningQuest | null = null
	private enrolling = false
	private scanning = false
	private lastKnownQuestCount = 0
	private skipUntil = new Map<string, number>()
	private notifiedCompleted = new Set<string>()
	private executableByQuest = new Map<string, string | null>()

	constructor(private readonly host: EngineHost) {}

	private get log(): EngineLog {
		return this.host.log
	}

	private isActive(gen: number): boolean {
		return this.started && gen === this.generation
	}

	private sleep(ms: number): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, ms))
	}

	/** Read settings and keep a DebugLog's debug gate in sync. */
	private settings(): QuestCompleterSettings {
		const settings = this.host.getSettings()
		if (this.log instanceof DebugLog) this.log.setDebugEnabled(settings.debugMode)
		return settings
	}

	/** Discord can pause quest access account-wide; same flag Venus checks. */
	private questAccessSuspended(): boolean {
		try {
			const store = this.host.getStore()
			if (!store) return false
			const value = store.isQuestAccessSuspended
			return (typeof value === 'function' ? value.call(store) : value) === true
		} catch {
			return false
		}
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

		let credited = questProgress(quest, choice.taskType)
		while (this.isActive(gen) && credited < choice.target) {
			const cap = Math.min(
				choice.target,
				(Date.now() - enrolledAt) / 1000 + VIDEO_LEEWAY_SECONDS,
			)
			const next = Math.min(cap, credited + pacing.stepSeconds)
			if (next <= credited) {
				await this.sleep(pacing.intervalMs)
				continue
			}
			const ok = await reportVideoProgress(
				this.host.getRest(),
				quest.id,
				next,
				this.log,
			)
			this.log.debug(
				`video ${quest.id}: reported ${Math.floor(next)}s of ${choice.target}s (credited was ${Math.floor(credited)}s), ok=${ok}`,
			)
			if (!this.isActive(gen)) return false
			if (!ok) return false
			credited = next
			if (credited >= choice.target) break
			await this.sleep(pacing.intervalMs)
		}
		return this.isActive(gen) && credited >= choice.target
	}

	private async runHeartbeatQuest(
		quest: Quest,
		choice: HeartbeatTaskChoice,
		gen: number,
		entry: RunningQuest,
	): Promise<boolean> {
		const { taskType, target, applicationId } = choice
		if (!this.executableByQuest.has(quest.id)) {
			this.executableByQuest.set(
				quest.id,
				choice.kind === 'play'
					? await resolveExecutablePath(
							this.host.getRest(),
							applicationId,
							this.log,
						)
					: null,
			)
		}
		const executablePath = this.executableByQuest.get(quest.id) ?? null
		entry.beatingAsDesktopTask = true

		let best = questProgress(quest, taskType)
		let stalled = 0
		while (this.isActive(gen)) {
			const sentAt = Date.now()
			const reply = await sendHeartbeat(
				this.host.getRest(),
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
				this.log.warn(
					`Heartbeat for quest ${quest.id} refused (HTTP ${reply.status}); backing off.`,
				)
				this.skipUntil.set(quest.id, Date.now() + REFUSED_BACKOFF_MS)
				return false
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
	): Promise<void> {
		try {
			await sendHeartbeat(
				this.host.getRest(),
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

	private async scan(gen: number): Promise<void> {
		if (!this.isActive(gen) || this.scanning) return
		this.scanning = true
		try {
			await this.scanInner(gen)
		} finally {
			this.scanning = false
		}
	}

	private async scanInner(gen: number): Promise<void> {
		const settings = this.settings()

		if (this.questAccessSuspended()) {
			this.log.warn(
				'Discord has paused Quests on this account (isQuestAccessSuspended). Engine idle.',
			)
			return
		}

		let quests: Quest[]
		try {
			quests = await fetchQuests(
				this.host.getRest(),
				this.host.getStore(),
				this.log,
			)
		} catch (error) {
			this.log.error('Quest fetch failed', error)
			return
		}
		this.lastKnownQuestCount = quests.length
		this.log.debug(
			`scan: ${quests.length} quests fetched; autoEnroll=${settings.autoEnroll}, autoComplete=${settings.autoComplete}, autoClaim=${settings.autoClaim}, speedMode=${settings.speedMode}, heartbeats=${settings.experimentalHeartbeats}`,
		)
		if (!this.isActive(gen) || !quests.length) return

		const now = Date.now()
		for (const quest of quests) {
			if (isExpired(quest, now))
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): expired at ${quest.expiresAt}`,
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
				chooseTask(quest, settings.experimentalHeartbeats) === null
			)
				this.log.debug(
					`scan: skipping quest ${quest.id} (${quest.name}): no phone-completable task`,
				)
		}
		const usable = quests
			.filter(
				q =>
					!isExpired(q, now) &&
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
					const ok = await claimQuest(
						this.host.getRest(),
						quest.id,
						this.log,
					)
					this.log.debug(
						`scan: claim for quest ${quest.id} (${quest.name}) -> ok=${ok}`,
					)
					if (ok) this.host.notify(`Claimed the reward for "${quest.name}".`, 'success')
					if (!this.isActive(gen)) return
				}
			}
		}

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

		if (this.running) {
			this.log.debug(
				`scan: quest ${this.running.questId} is already running; skipping enroll and run passes`,
			)
			return
		}

		if (settings.autoEnroll && !this.enrolling) {
			const candidate = usable.find(
				q =>
					!q.userStatus?.enrolledAt &&
					!q.userStatus?.completedAt &&
					chooseTask(q, settings.experimentalHeartbeats) !== null,
			)
			if (candidate) {
				this.log.debug(
					`scan: enrolling in quest ${candidate.id} (${candidate.name})`,
				)
				this.enrolling = true
				const ok = await enrollQuest(
					this.host.getRest(),
					candidate.id,
					this.log,
				)
				this.enrolling = false
				this.log.debug(
					`scan: enroll for quest ${candidate.id} -> ok=${ok}`,
				)
				if (!this.isActive(gen)) return
				if (ok) {
					this.log.info(
						`Enrolled in quest ${candidate.id} (${candidate.name}).`,
					)
					quests = await fetchQuests(
						this.host.getRest(),
						this.host.getStore(),
						this.log,
					).catch(() => quests)
					const refreshed = quests.find(q => q.id === candidate.id)
					if (refreshed) Object.assign(candidate, refreshed)
				} else {
					this.log.debug(
						`scan: enroll for quest ${candidate.id} failed; backing off for ${OFFLINE_BACKOFF_MS / 60000} minutes`,
					)
					this.skipUntil.set(
						candidate.id,
						Date.now() + OFFLINE_BACKOFF_MS,
					)
					return
				}
			} else {
				this.log.debug(
					'scan: no unenrolled quest with a completable task to enroll in',
				)
			}
		}

		if (!settings.autoComplete) {
			this.log.debug('scan: autoComplete is off; skipping the run pass')
			return
		}
		const runnable = usable.find(
			q =>
				q.userStatus?.enrolledAt &&
				!q.userStatus.completedAt &&
				chooseTask(q, settings.experimentalHeartbeats) !== null,
		)
		if (!runnable) {
			this.log.debug(
				'scan: no enrolled, unfinished quest with a completable task to run',
			)
			return
		}
		const choice = chooseTask(runnable, settings.experimentalHeartbeats)
		if (!choice) return

		const entry: RunningQuest = {
			questId: runnable.id,
			generation: gen,
			choice,
			beatingAsDesktopTask: false,
			terminated: false,
		}
		this.running = entry
		this.log.info(
			`Completing quest ${runnable.id} (${runnable.name}) via ${choice.kind} task ${choice.taskType}, target ${choice.target}.`,
		)
		try {
			const done =
				choice.kind === 'video'
					? await this.runVideoQuest(
							runnable,
							choice as VideoTaskChoice,
							gen,
						)
					: await this.runHeartbeatQuest(
							runnable,
							choice as HeartbeatTaskChoice,
							gen,
							entry,
						)
			if (done && this.isActive(gen)) {
				this.host.notify(
					`Quest Completer finished "${runnable.name}".`,
					'success',
				)
				this.skipUntil.set(
					runnable.id,
					Date.now() + FINISHED_BACKOFF_MS,
				)
			}
		} catch (error) {
			this.log.error(`Completing quest ${runnable.id} failed`, error)
			this.skipUntil.set(
				runnable.id,
				Date.now() + OFFLINE_BACKOFF_MS,
			)
		} finally {
			if (this.running === entry) this.running = null
		}
	}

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
				void this.sendTerminalBeat(entry.questId, choice as HeartbeatTaskChoice)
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
		void this.scan(this.generation)
	}

	getTrackedQuestCount(): number {
		return this.lastKnownQuestCount
	}

	async listQuestsForDisplay(): Promise<QuestDisplayRow[]> {
		const settings = this.settings()
		const quests = await fetchQuests(
			this.host.getRest(),
			this.host.getStore(),
			this.log,
		).catch(() => [] as Quest[])
		this.lastKnownQuestCount = quests.length
		return quests.map(quest => {
			const status = quest.userStatus
			let detail = 'Not enrolled'
			if (status?.claimedAt) detail = 'Claimed'
			else if (status?.completedAt) detail = 'Completed, unclaimed'
			else if (status?.enrolledAt) {
				const choice = chooseTask(quest, settings.experimentalHeartbeats)
				if (choice) {
					const progress = questProgress(quest, choice.taskType)
					detail = `Enrolled, ${Math.floor(progress)} / ${choice.target} (${choice.kind})`
				} else {
					detail = 'Enrolled, no completable task'
				}
			}
			if (quest.expiresAt)
				detail += `, expires ${quest.expiresAt.slice(0, 10)}`
			return { id: quest.id, name: quest.name, detail }
		})
	}
}
