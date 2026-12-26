/*
 * Badge Completer - Valenced runtime adapter
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ToastActionCreators } from '@valenced/discord/actions'
import { Dispatcher } from '@valenced/discord/common/flux'
import { getJsonStorage, pluginStoragePathFor } from '@valenced/json-storage'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { callNativeMethodSync } from '@valenced/modules/native'
import {
	BADGE_FALLBACK_GAMES,
	BADGE_PID,
	BadgeEngine,
	DebugLog,
	applyDesktopRequestHook,
	buildDesktopHeaders,
	createDesktopContext,
	defaultBadgeSettings,
	emptyLedger,
	normalizeBadgeSettings,
	parseDetectableGames,
	parseLedger,
	rotateDesktopSession,
	type BadgeGame,
	type BadgeLedger,
	type BadgeSettings,
	type RestClient,
} from '../../../shared'

const PLUGIN_ID = 'dev.zane.badgecompleter'

interface HttpModule {
	get(options: any): Promise<{ ok?: boolean; status?: number; body?: any }>
	post(options: any): Promise<{ ok?: boolean; status?: number; body?: any }>
}

interface LoggerLike {
	log?(...args: unknown[]): void
	warn?(...args: unknown[]): void
	error?(...args: unknown[]): void
}

interface JsonStorageLike {
	cache?: Partial<BadgeSettings>
	get(): Promise<BadgeSettings>
	set(patch: Partial<BadgeSettings>): Promise<void>
}

export interface BadgeRuntimeApi {
	jsonStorage: JsonStorageLike
	logger?: LoggerLike
}

let engine: BadgeEngine | null = null
let runtimeLog: DebugLog | null = null
let runtimeStorage: JsonStorageLike | null = null
let httpModule: HttpModule | null = null
let desktopContext = createDesktopContext()
let nativeStatus: { available: boolean; reason: string | null } = {
	available: false,
	reason: 'not checked',
}
let nativeChecked = false
let analyticsTokenCache: string | null = null
let ledgerStorage: ReturnType<typeof getJsonStorage<BadgeLedger>> | null = null

export function getBadgeEngine(): BadgeEngine | null {
	return engine
}

export function getBadgeRuntimeLog(): DebugLog | null {
	return runtimeLog
}

function findModuleWithProp<T = any>(prop: string): T | null {
	try {
		const [exports] = lookupModule(withProps(prop))
		return (exports as T) ?? null
	} catch {
		return null
	}
}

function unwrapDefault<T = any>(mod: any): T | null {
	if (!mod) return null
	return (mod.default ?? mod) as T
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

function getPhoneRest(): RestClient | null {
	const http = findRestNow()
	if (!http) return null
	return {
		get: options => http.get(options),
		post: options => http.post(options),
	}
}

function refreshNativeStatus(force = false): {
	available: boolean
	reason: string | null
} {
	if (nativeChecked && !force) return nativeStatus
	try {
		const reply = String(
			callNativeMethodSync(
				'dev.zane.badgecompleter.desktopIdentity' as any,
				[] as any,
			),
		)
		nativeStatus =
			reply === 'hooked'
				? { available: true, reason: null }
				: {
						available: false,
						reason: reply || 'native bridge returned no status',
					}
	} catch (error) {
		nativeStatus = {
			available: false,
			reason: 'native component not loaded',
		}
		runtimeLog?.debug('native badge desktop identity check failed', error)
	}
	nativeChecked = nativeStatus.available
	return nativeStatus
}

export function getBadgeNativeStatus(): {
	available: boolean
	reason: string | null
} {
	return refreshNativeStatus(false)
}

async function desktopHttp(
	method: 'get' | 'post',
	options: {
		url: string
		body?: unknown
		query?: Record<string, unknown>
		retries?: number
		headers?: Record<string, string>
	},
): Promise<{ ok?: boolean; status?: number; body?: any }> {
	const http = findRestNow()
	if (!http) throw new Error('HTTP module unavailable')
	desktopContext = rotateDesktopSession(desktopContext, Date.now())
	const headers = {
		...buildDesktopHeaders(desktopContext, method),
		...(options.headers ?? {}),
	}
	const request: Record<string, unknown> = {
		url: options.url,
		headers,
		onRequestCreated: (created: any) => {
			try {
				applyDesktopRequestHook(created, desktopContext, method)
				if (options.headers && typeof created?.set === 'function') {
					created.set(options.headers)
				}
			} catch (error) {
				runtimeLog?.debug('badge desktop request hook failed', error)
			}
		},
	}
	if (options.body !== undefined) request.body = options.body
	if (options.query !== undefined) request.query = options.query
	if (options.retries !== undefined) request.retries = options.retries
	return method === 'get' ? http.get(request) : http.post(request)
}

function getDesktopRest(): RestClient | null {
	if (!refreshNativeStatus(false).available) return null
	return {
		get: options => desktopHttp('get', options),
		post: options => desktopHttp('post', options),
	}
}

function findAuthModule(): any {
	const exports = findModuleWithProp<any>('getAnalyticsToken')
	const candidate = unwrapDefault<any>(exports)
	if (
		candidate &&
		(typeof candidate.getAnalyticsToken === 'function' ||
			typeof candidate.getSessionId === 'function' ||
			typeof candidate.getId === 'function')
	) {
		return candidate
	}
	return null
}

function getAuthorization(): string | null {
	try {
		const exports = findModuleWithProp<any>('getToken')
		const candidate = unwrapDefault<any>(exports)
		const token = candidate?.getToken?.()
		if (typeof token === 'string' && token.length > 0) return token
	} catch (error) {
		runtimeLog?.debug('token lookup failed', error)
	}
	return null
}

function getSessionId(): string | null {
	try {
		const auth = findAuthModule()
		const session = auth?.getSessionId?.()
		return typeof session === 'string' ? session : null
	} catch {
		return null
	}
}

async function getAnalyticsToken(): Promise<string | null> {
	if (analyticsTokenCache) return analyticsTokenCache
	const auth = findAuthModule()
	if (auth && typeof auth.getAnalyticsToken === 'function') {
		try {
			const token = auth.getAnalyticsToken()
			if (typeof token === 'string' && token.length > 0) {
				analyticsTokenCache = token
				return token
			}
		} catch (error) {
			runtimeLog?.debug('auth analytics token read failed', error)
		}
	}
	const rest = getPhoneRest()
	if (!rest) return null
	try {
		const authorization = getAuthorization()
		// GET with Authorization header pins the account's token when one is known.
		const http = findRestNow()
		if (!http) return null
		const request: Record<string, unknown> = {
			url: '/users/@me?with_analytics_token=true',
		}
		if (authorization) request.headers = { authorization }
		const res = await http.get(request)
		const body = res?.body
		const token = body?.analytics_token
		if (typeof token === 'string' && token.length > 0) {
			analyticsTokenCache = token
			return token
		}
	} catch (error) {
		runtimeLog?.debug('analytics token fetch failed', error)
	}
	return null
}

async function loadCatalog(): Promise<BadgeGame[]> {
	try {
		const http = findRestNow()
		if (!http) return BADGE_FALLBACK_GAMES
		const response = await http.get({ url: '/games/detectable', retries: 1 })
		const games = parseDetectableGames(response?.body)
		if (games.length >= 10) return games
	} catch (error) {
		runtimeLog?.debug('detectable games lookup failed', error)
	}
	return BADGE_FALLBACK_GAMES
}

function dispatchPresence(game: BadgeGame | null, slot: number): void {
	try {
		Dispatcher.dispatch({
			type: 'LOCAL_ACTIVITY_UPDATE',
			socketId: `zane-badges${slot ? `-${slot}` : ''}`,
			pid: BADGE_PID + slot,
			activity: game
				? {
						name: game.name,
						application_id: game.id,
						type: 0,
						timestamps: { start: Date.now() },
						flags: 0,
					}
				: null,
		})
		if (game) {
			try {
				const mod = findModuleWithProp<any>('fetchApplication')
				const fn = mod?.fetchApplication ?? mod?.default?.fetchApplication
				if (typeof fn === 'function') {
					const result = fn(game.id)
					if (result && typeof result.catch === 'function')
						result.catch(() => {})
				}
			} catch {
				/* optional */
			}
		}
	} catch (error) {
		runtimeLog?.debug('presence dispatch failed', error)
	}
}

function ledgerStore() {
	if (!ledgerStorage) {
		ledgerStorage = getJsonStorage<BadgeLedger>(
			pluginStoragePathFor(PLUGIN_ID, 'ledger.json'),
			{ default: emptyLedger(), load: true },
		)
	}
	return ledgerStorage
}

export function readBadgeSettings(): BadgeSettings {
	let cached: Partial<BadgeSettings> | undefined
	try {
		cached = runtimeStorage?.cache
	} catch {
		cached = undefined
	}
	return normalizeBadgeSettings({
		...defaultBadgeSettings,
		...(cached ?? {}),
	})
}

export function patchBadgeSettings(
	patch: Partial<BadgeSettings>,
): Promise<void> {
	if (!runtimeStorage) return Promise.resolve()
	return runtimeStorage.set(patch).catch(() => {})
}

export function syncBadgeEngineWithSettings(): void {
	const settings = readBadgeSettings()
	runtimeLog?.setDebugEnabled(settings.debugMode)
	if (settings.enabled) engine?.start()
	else engine?.stop()
}

export function showBadgeToast(
	message: string,
	tone: 'default' | 'success' | 'critical' = 'default',
): void {
	try {
		ToastActionCreators.open('BADGE_COMPLETER_TOAST', {
			text: message,
			variant: tone,
		})
	} catch {
		runtimeLog?.info(message)
	}
}

export async function claimHypeSquad(
	houseId: 1 | 2 | 3,
): Promise<{ ok: boolean; status: number }> {
	const rest = getPhoneRest()
	if (!rest) {
		showBadgeToast('HTTP module unavailable.', 'critical')
		return { ok: false, status: 0 }
	}
	try {
		const response = await rest.post({
			url: '/hypesquad/online',
			body: { house_id: houseId },
		})
		const ok =
			typeof response?.ok === 'boolean'
				? response.ok
				: typeof response?.status === 'number'
					? response.status >= 200 && response.status < 300
					: false
		const status = response?.status ?? 0
		showBadgeToast(
			ok
				? 'HypeSquad house joined.'
				: `HypeSquad request failed (HTTP ${status}).`,
			ok ? 'success' : 'critical',
		)
		return { ok, status }
	} catch {
		showBadgeToast('HypeSquad request failed.', 'critical')
		return { ok: false, status: 0 }
	}
}

function makeLoggerSink(logger?: LoggerLike) {
	if (!logger) return undefined
	return {
		log: (message: string) => {
			try {
				logger.log?.(`[Badge Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
		warn: (message: string) => {
			try {
				logger.warn?.(`[Badge Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
		error: (message: string) => {
			try {
				logger.error?.(`[Badge Completer] ${message}`)
			} catch {
				/* ignore */
			}
		},
	}
}

export function startBadgeRuntime(api: BadgeRuntimeApi): BadgeEngine {
	const log = new DebugLog(makeLoggerSink(api.logger))
	runtimeLog = log
	runtimeStorage = api.jsonStorage
	analyticsTokenCache = null
	ledgerStorage = null
	desktopContext = createDesktopContext()
	refreshNativeStatus(true)
	const settings = readBadgeSettings()
	log.setDebugEnabled(settings.debugMode)

	const instance = new BadgeEngine({
		log,
		notify: (message, tone = 'default') => showBadgeToast(message, tone),
		getDesktopRest,
		getPhoneRest,
		getSettings: readBadgeSettings,
		getAnalyticsToken,
		getAuthorization,
		getSessionId,
		dispatchPresence,
		loadCatalog,
		storage: {
			get: async () => parseLedger(await ledgerStore().get().catch(() => emptyLedger())),
			set: async ledger => {
				try {
					await ledgerStore().set(ledger, true)
				} catch {
					/* non-fatal */
				}
			},
		},
	})
	engine = instance
	return instance
}

export function stopBadgeRuntime(): void {
	try {
		engine?.stop()
	} catch {
		/* ignore */
	}
	engine = null
	httpModule = null
	analyticsTokenCache = null
	nativeChecked = false
	nativeStatus = { available: false, reason: 'not checked' }
	runtimeLog = null
	runtimeStorage = null
	ledgerStorage = null
}
