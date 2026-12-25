/*
 * Quest Completer - Valenced runtime adapter
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Wires the shared quest engine to Discord's own mobile HTTP module and
 * Flux QuestStore through the Valenced plugin API, and sends notices as
 * Discord toasts.
 */

import { ToastActionCreators } from '@valenced/discord/actions'
import { getStore, withStoreName } from '@valenced/discord/flux'
import { getModules, lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import {
	DebugLog,
	QuestEngine,
	defaultSettings,
	normalizeSettings,
	type QuestCompleterSettings,
	type QuestStoreShape,
	type RestClient,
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
let httpModule: HttpModule | null = null
let questStore: QuestStoreShape | null = null
let detachModules: (() => void) | null = null

export function getEngine(): QuestEngine | null {
	return engine
}

export function getRuntimeLog(): DebugLog | null {
	return runtimeLog
}

function findRestNow(): HttpModule | null {
	if (httpModule) return httpModule
	try {
		const [exports] = lookupModule(
			withProps<{ HTTP: HttpModule }>('HTTP'),
		)
		const candidate = (exports as { HTTP?: HttpModule } | undefined)?.HTTP
		if (
			candidate &&
			typeof candidate.get === 'function' &&
			typeof candidate.post === 'function'
		) {
			httpModule = candidate
			runtimeLog?.debug('HTTP module found lazily')
		}
	} catch (error) {
		runtimeLog?.debug('lazy HTTP lookup threw', error)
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

function showToast(
	message: string,
	tone: 'default' | 'success' | 'critical',
	log: DebugLog,
): void {
	try {
		ToastActionCreators.open('QUEST_COMPLETER_TOAST', {
			text: message,
			variant: tone,
		})
	} catch (error) {
		log.debug('Toast failed; logging instead', error)
		log.info(message)
	}
}

export function startRuntime(api: RuntimeApi): QuestEngine {
	const log = new DebugLog(makeLoggerSink(api.logger))
	runtimeLog = log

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
		notify: (message, tone = 'default') => showToast(message, tone, log),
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
	try {
		detachModules?.()
	} catch {
		/* ignore */
	}
	detachModules = null
	httpModule = null
	questStore = null
	runtimeLog = null
}
