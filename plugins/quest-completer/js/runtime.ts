/*
 * Quest Completer - Valenced runtime adapter
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Wires the shared quest engine to Discord's own mobile HTTP module and
 * Flux QuestStore through the Valenced plugin API, mirrors server replies
 * into Discord's stores, pulls enrollment metadata from Discord's own
 * QuestDataUtils when available, watches quest-related Flux events, and
 * sends notices as Discord toasts.
 */

import { ToastActionCreators } from '@valenced/discord/actions'
import { Dispatcher } from '@valenced/discord/common/flux'
import {
	getStore,
	onAnyFluxEventDispatched,
	withStoreName,
} from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { AppState } from 'react-native'
import {
	DebugLog,
	QuestEngine,
	defaultSettings,
	defaultEnrollPayload,
	normalizeSettings,
	userStatusFromBody,
	type QuestCompleterSettings,
	type QuestStoreShape,
	type QuestUserStatus,
	type RestClient,
	type ServerStatusKind,
} from '../../../shared'

interface HttpModule {
	get(options: {
		url: string
		query?: Record<string, unknown>
		retries?: number
	}): Promise<{ ok?: boolean; status?: number; body?: any }>
	post(options: {
		url: string
		body?: unknown
		retries?: number
	}): Promise<{ ok?: boolean; status?: number; body?: any }>
}

interface LoggerLike {
	log?(...args: unknown[]): void
	warn?(...args: unknown[]): void
	error?(...args: unknown[]): void
	info?(...args: unknown[]): void
}

interface JsonStorageLike {
	cache?: Partial<QuestCompleterSettings>
	get(): Promise<QuestCompleterSettings>
	set(patch: Partial<QuestCompleterSettings>): Promise<void>
}

export interface RuntimeApi {
	jsonStorage: JsonStorageLike
	logger?: LoggerLike
}

let engine: QuestEngine | null = null
let runtimeLog: DebugLog | null = null
let runtimeStorage: JsonStorageLike | null = null
let httpModule: HttpModule | null = null
let questStore: QuestStoreShape | null = null
let detachModules: (() => void) | null = null
let detachFlux: (() => void) | null = null
let fluxTimer: ReturnType<typeof setTimeout> | null = null
let lastStoreRefreshAt = 0

export function getEngine(): QuestEngine | null {
	return engine
}

export function getRuntimeLog(): DebugLog | null {
	return runtimeLog
}

/** Current settings merged over defaults. */
export function readSettings(): QuestCompleterSettings {
	let cached: Partial<QuestCompleterSettings> | undefined
	try {
		cached = runtimeStorage?.cache
	} catch {
		cached = undefined
	}
	return normalizeSettings({ ...defaultSettings, ...(cached ?? {}) })
}

export function patchSettings(
	patch: Partial<QuestCompleterSettings>,
): Promise<void> {
	if (!runtimeStorage) return Promise.resolve()
	return runtimeStorage.set(patch).catch(() => {})
}

export function toggleIgnoredQuest(questId: string, ignored: boolean): void {
	const current = readSettings().ignoredQuestIds
	const next = ignored
		? [...new Set([...current, questId])]
		: current.filter(id => id !== questId)
	void patchSettings({ ignoredQuestIds: next })
	engine?.notifyQuestListChanged()
}

function findModuleWithProp<T = any>(prop: string): T | null {
	try {
		const [exports] = lookupModule(withProps(prop))
		return (exports as T) ?? null
	} catch {
		return null
	}
}

function findRestNow(): HttpModule | null {
	if (httpModule) return httpModule
	const exports = findModuleWithProp<{ HTTP?: HttpModule }>('HTTP')
	const candidate = exports?.HTTP
	if (
		candidate &&
		typeof candidate.get === 'function' &&
		typeof candidate.post === 'function'
	) {
		httpModule = candidate
		runtimeLog?.debug('HTTP module found lazily')
	}
	return httpModule
}

function findStoreNow(): QuestStoreShape | null {
	if (questStore) return questStore
	try {
		const [store] = lookupModule(withStoreName('QuestStore'))
		if (store) {
			questStore = store as QuestStoreShape
			runtimeLog?.debug('QuestStore found lazily')
		}
	} catch (error) {
		runtimeLog?.debug('lazy QuestStore lookup threw', error)
	}
	return questStore
}

function getRest(): RestClient | null {
	const http = findRestNow()
	if (!http) return null
	return {
		get: options => http.get(options),
		post: options => http.post(options),
	}
}

function isAppActive(): boolean | undefined {
	try {
		const state = (AppState as { currentState?: string } | undefined)
			?.currentState
		if (typeof state !== 'string') return undefined
		return state === 'active'
	} catch {
		return undefined
	}
}

function convertServerStatus(body: any): QuestUserStatus | null {
	let status: QuestUserStatus | null = null
	try {
		const mod = findModuleWithProp<any>('questUserStatusFromServer')
		const fn =
			mod?.questUserStatusFromServer ?? mod?.default?.questUserStatusFromServer
		if (typeof fn === 'function' && body) {
			const converted = fn(body)
			if (converted && typeof converted === 'object') {
				status = converted as QuestUserStatus
			}
		}
	} catch (error) {
		runtimeLog?.debug('questUserStatusFromServer failed', error)
	}
	const fallback = userStatusFromBody(body)
	if (!status) return fallback
	if (!status.progress) status = { ...status, progress: fallback?.progress ?? {} }
	return status
}

function refreshStoreQuests(force = false): void {
	const now = Date.now()
	if (!force && now - lastStoreRefreshAt < 120_000) return
	lastStoreRefreshAt = now
	try {
		const store = findStoreNow() as any
		if (store?.isFetchingCurrentQuests === true) return
		const mod = findModuleWithProp<any>('fetchCurrentQuests')
		const fn = mod?.fetchCurrentQuests ?? mod?.default?.fetchCurrentQuests
		if (typeof fn === 'function') {
			const result = fn()
			if (result && typeof result.catch === 'function') {
				result.catch(() => {})
			}
			runtimeLog?.debug('requested Discord to refresh current quests')
		}
	} catch (error) {
		runtimeLog?.debug('fetchCurrentQuests unavailable', error)
	}
}

function applyServerStatus(
	kind: ServerStatusKind,
	questId: string,
	body: any,
): QuestUserStatus | null {
	const status = convertServerStatus(body)
	try {
		if (kind === 'enroll') {
			if (status) {
				Dispatcher.dispatch({
					type: 'QUESTS_ENROLL_SUCCESS',
					enrolledQuestUserStatus: status,
				})
			} else {
				refreshStoreQuests(true)
			}
		} else if (kind === 'video') {
			const userStatus =
				body?.quest_id !== undefined || body?.user_status
					? (body.user_status ?? body)
					: null
			if (userStatus) {
				Dispatcher.dispatch({
					type: 'QUESTS_USER_STATUS_UPDATE',
					user_status: userStatus,
				})
			}
		} else if (kind === 'heartbeat') {
			if (status) {
				Dispatcher.dispatch({
					type: 'QUESTS_SEND_HEARTBEAT_SUCCESS',
					questId,
					userStatus: status,
				})
			}
		}
	} catch (error) {
		runtimeLog?.debug(`dispatcher sync failed for ${kind}`, error)
	}
	return status
}

function getEnrollPayload(questId: string): Record<string, unknown> {
	const body = defaultEnrollPayload()
	try {
		const mod = findModuleWithProp<any>('getAdDecisionData')
		if (mod) {
			if (typeof mod.getAdDecisionData === 'function') {
				const decision = mod.getAdDecisionData(questId, 12)
				if (decision && typeof decision === 'object') {
					Object.assign(body, decision)
				}
			}
			if (typeof mod.getAdMetadataSealed === 'function') {
				const meta = mod.getAdMetadataSealed(12)
				body.metadata_sealed = meta != null ? meta : null
			}
			if (typeof mod.getAdTrafficMetadataSealed === 'function') {
				const traffic = mod.getAdTrafficMetadataSealed(12, questId)
				body.traffic_metadata_sealed = traffic != null ? traffic : null
			}
			runtimeLog?.debug('enrollment body enriched from QuestDataUtils')
		}
	} catch (error) {
		runtimeLog?.debug('enrollment metadata lookup failed', error)
	}
	return body
}

function attachFluxWatcher(): () => void {
	try {
		const off = onAnyFluxEventDispatched((payload: any) => {
			try {
				const type = payload?.type
				if (typeof type === 'string' && type.includes('QUEST')) {
					if (fluxTimer) clearTimeout(fluxTimer)
					fluxTimer = setTimeout(() => {
						fluxTimer = null
						engine?.notifyQuestListChanged()
					}, 2_000)
				}
			} catch {
				/* never interfere with dispatch */
			}
			return payload
		})
		return typeof off === 'function' ? off : () => {}
	} catch (error) {
		runtimeLog?.debug('flux watcher unavailable', error)
		return () => {}
	}
}

function attachModules(log: DebugLog): () => void {
	const cleanups: Array<() => void> = []

	try {
		const off = getModules(
			withProps<{ HTTP: HttpModule }>('HTTP'),
			exports => {
				const candidate = (exports as { HTTP?: HttpModule } | undefined)?.HTTP
				if (
					candidate &&
					typeof candidate.get === 'function' &&
					typeof candidate.post === 'function'
				) {
					httpModule = candidate
					log.debug('Discord HTTP module ready')
				}
			},
		)
		if (typeof off === 'function') cleanups.push(off)
	} catch (error) {
		log.warn('HTTP module watcher could not be registered', error)
	}

	try {
		const off = getStore<QuestStoreShape>('QuestStore', store => {
			if (store) {
				questStore = store as QuestStoreShape
				log.debug('QuestStore ready')
			}
		})
		if (typeof off === 'function') cleanups.push(off)
	} catch (error) {
		log.debug('QuestStore watcher could not be registered', error)
	}

	detachFlux = attachFluxWatcher()
	cleanups.push(() => {
		try {
			detachFlux?.()
		} catch {
			/* ignore */
		}
		detachFlux = null
	})

	return () => {
		for (const off of cleanups.reverse()) {
			try {
				off()
			} catch {
				/* ignore teardown errors */
			}
		}
		httpModule = null
		questStore = null
	}
}

function makeLoggerSink(logger?: LoggerLike) {
	if (!logger) return undefined
	return {
		log: (message: string) => {
			try {
				logger.log?.(`[Quest Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
		warn: (message: string) => {
			try {
				logger.warn?.(`[Quest Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
		error: (message: string) => {
			try {
				logger.error?.(`[Quest Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
	}
}

export function showToast(
	message: string,
	tone: 'default' | 'success' | 'critical' = 'default',
): void {
	try {
		ToastActionCreators.open('QUEST_COMPLETER_TOAST', {
			text: message,
			variant: tone,
		})
	} catch (error) {
		runtimeLog?.debug('Toast failed; logging instead', error)
		runtimeLog?.info(message)
	}
}

export function startRuntime(api: RuntimeApi): QuestEngine {
	const log = new DebugLog(makeLoggerSink(api.logger))
	runtimeLog = log
	runtimeStorage = api.jsonStorage
	lastStoreRefreshAt = 0

	const storage = api.jsonStorage
	const getSettings = (): QuestCompleterSettings => {
		let fromDisk: Partial<QuestCompleterSettings> | undefined
		try {
			fromDisk = storage.cache
		} catch {
			fromDisk = undefined
		}
		const settings = normalizeSettings({
			...defaultSettings,
			...(fromDisk ?? {}),
		})
		log.setDebugEnabled(settings.debugMode)
		return settings
	}

	getSettings()
	detachModules = attachModules(log)

	const instance = new QuestEngine({
		getRest,
		getStore: findStoreNow,
		getSettings,
		log,
		notify: (message, tone = 'default') => showToast(message, tone),
		getEnrollPayload,
		applyServerStatus,
		refreshQuests: () => refreshStoreQuests(false),
		isAppActive,
	})
	engine = instance
	return instance
}

export function stopRuntime(): void {
	try {
		engine?.stop()
	} catch {
		/* ignore stop errors */
	}
	engine = null
	if (fluxTimer) {
		clearTimeout(fluxTimer)
		fluxTimer = null
	}
	try {
		detachFlux?.()
	} catch {
		/* ignore */
	}
	detachFlux = null
	try {
		detachModules?.()
	} catch {
		/* ignore */
	}
	detachModules = null
	httpModule = null
	questStore = null
	runtimeLog = null
	runtimeStorage = null
}
