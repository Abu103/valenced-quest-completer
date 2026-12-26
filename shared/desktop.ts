/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Windows desktop identity used for Play/Activity quest heartbeats and
 * badge reports. Constants mirror Discord Desktop 1.0.9265 as documented
 * by Venus Patches. Keep them together so a Discord update is one edit.
 */

export const DESKTOP_VERSION = '1.0.9265'
export const DESKTOP_BUILD = 652418
export const DESKTOP_NATIVE = 96160
export const DESKTOP_ELECTRON = '42.11.15'
export const DESKTOP_CHROME = '148.0.7778.280'
export const DESKTOP_OS_VERSION = '10.0.26100'
export const DESKTOP_OS_SDK = '26100'
export const DESKTOP_BRANDS = '"Not/A)Brand";v="99", "Chromium";v="148"'
export const DESKTOP_ORIGIN = 'https://discord.com'
export const DESKTOP_REFERER = 'https://discord.com/channels/@me'

export const DESKTOP_UA_PREFIX =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/'
export const DESKTOP_UA = `${DESKTOP_UA_PREFIX}${DESKTOP_VERSION} Chrome/${DESKTOP_CHROME} Electron/${DESKTOP_ELECTRON} Safari/537.36`

export const DESKTOP_SESSION_MS = 30 * 60 * 1000
const SIGNATURE_CLEAR_BITS = [119, 108, 100, 91, 84, 75, 61, 55, 48, 38, 24, 11]

export interface DesktopContext {
	launchId: string
	signature: string
	sessionId: string
	sessionAt: number
	locale: string
}

function hexDigits(count: number, random: () => number): string {
	let out = ''
	for (let i = 0; i < count; i++) {
		out += Math.floor(random() * 16).toString(16)
	}
	return out
}

function uuidFromHex(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function uuidV4(random: () => number): string {
	const hex = hexDigits(32, random).split('')
	hex[12] = '4'
	hex[16] = '89ab'[Math.floor(random() * 4)]
	return uuidFromHex(hex.join(''))
}

function launchSignature(random: () => number): string {
	const raw = uuidV4(random).replace(/-/g, '').split('').map(c => parseInt(c, 16))
	for (const bit of SIGNATURE_CLEAR_BITS) {
		const index = 31 - Math.floor(bit / 4)
		raw[index] &= ~(1 << bit % 4)
	}
	return uuidFromHex(raw.map(d => d.toString(16)).join(''))
}

export function createDesktopContext(
	now = Date.now(),
	locale = 'en-US',
	random: () => number = Math.random,
): DesktopContext {
	return {
		launchId: uuidV4(random),
		signature: launchSignature(random),
		sessionId: uuidV4(random),
		sessionAt: now,
		locale,
	}
}

export function rotateDesktopSession(
	ctx: DesktopContext,
	now: number,
	random: () => number = Math.random,
): DesktopContext {
	if (now - ctx.sessionAt < DESKTOP_SESSION_MS) return ctx
	return { ...ctx, sessionId: uuidV4(random), sessionAt: now }
}

function utf8Bytes(text: string): number[] {
	const bytes: number[] = []
	for (let i = 0; i < text.length; i++) {
		let code = text.charCodeAt(i)
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
				i++
			}
		}
		if (code < 0x80) bytes.push(code)
		else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
		else if (code < 0x10000)
			bytes.push(
				0xe0 | (code >> 12),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f),
			)
		else
			bytes.push(
				0xf0 | (code >> 18),
				0x80 | ((code >> 12) & 0x3f),
				0x80 | ((code >> 6) & 0x3f),
				0x80 | (code & 0x3f),
			)
	}
	return bytes
}

export function base64EncodeUtf8(text: string): string {
	const chars =
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	const bytes = utf8Bytes(text)
	let out = ''
	for (let i = 0; i < bytes.length; i += 3) {
		const a = bytes[i]
		const b = bytes[i + 1]
		const c = bytes[i + 2]
		const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
		out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63]
		out += i + 1 < bytes.length ? chars[(n >> 6) & 63] : '='
		out += i + 2 < bytes.length ? chars[n & 63] : '='
	}
	return out
}

export function buildDesktopSuperProperties(
	ctx: DesktopContext,
	systemLocale = ctx.locale,
): Record<string, unknown> {
	return {
		os: 'Windows',
		browser: 'Discord Client',
		release_channel: 'stable',
		client_version: DESKTOP_VERSION,
		os_version: DESKTOP_OS_VERSION,
		os_arch: 'x64',
		app_arch: 'x64',
		system_locale: systemLocale,
		has_client_mods: false,
		client_launch_id: ctx.launchId,
		browser_user_agent: DESKTOP_UA,
		browser_version: DESKTOP_ELECTRON,
		os_sdk_version: DESKTOP_OS_SDK,
		client_build_number: DESKTOP_BUILD,
		native_build_number: DESKTOP_NATIVE,
		client_event_source: null,
		launch_signature: ctx.signature,
		client_heartbeat_session_id: ctx.sessionId,
		client_app_state: 'unfocused',
	}
}

export function buildDesktopHeaders(
	ctx: DesktopContext,
	method: 'get' | 'post',
): Record<string, string> {
	const properties = base64EncodeUtf8(
		JSON.stringify(buildDesktopSuperProperties(ctx)),
	)
	const headers: Record<string, string> = {
		'X-Super-Properties': properties,
		'User-Agent': DESKTOP_UA,
		'Accept-Language': ctx.locale,
		'sec-ch-ua-platform': '"Windows"',
		'sec-ch-ua': DESKTOP_BRANDS,
		'sec-ch-ua-mobile': '?0',
		Accept: '*/*',
		'Sec-Fetch-Site': 'same-origin',
		'Sec-Fetch-Mode': 'cors',
		'Sec-Fetch-Dest': 'empty',
	}
	if (method === 'post') {
		headers.Origin = DESKTOP_ORIGIN
		headers.Referer = DESKTOP_REFERER
	}
	return headers
}

export function isDesktopUserAgent(ua: string | null | undefined): boolean {
	return typeof ua === 'string' && ua.startsWith(DESKTOP_UA_PREFIX)
}

export interface MutableRequestLike {
	set?: (name: any, value?: any) => any
	headers?: Record<string, string>
}

const PHONE_ONLY_HEADERS = new Set(['x-installation-id', 'x-fingerprint'])

/**
 * Wrap Discord's HTTP request so desktop headers win after prepareRequest
 * adds the phone identity, and phone-only headers are dropped. Mirrors the
 * hook Venus installs on its quest requests.
 */
export function applyDesktopRequestHook(
	request: MutableRequestLike,
	ctx: DesktopContext,
	method: 'get' | 'post',
): void {
	const headers = buildDesktopHeaders(ctx, method)
	const byLower = new Map(
		Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
	)
	const rewrite = (name: string, original: any) => {
		const key = name.toLowerCase()
		if (key === 'x-super-properties')
			return headers['X-Super-Properties']
		if (key === 'user-agent') return headers['User-Agent']
		if (key === 'accept-language') return ctx.locale
		if (byLower.has(key)) return byLower.get(key)
		return original
	}
	if (request && typeof request.set === 'function') {
		const set = request.set
		request.set = function (name: any, original?: any) {
			if (name && typeof name === 'object') {
				const copy: Record<string, string> = {}
				for (const key of Object.keys(name)) {
					if (PHONE_ONLY_HEADERS.has(key.toLowerCase())) continue
					const value = rewrite(key, (name as any)[key])
					if (value !== undefined && value !== null)
						copy[key] = String(value)
				}
				return set.call(this, copy)
			}
			const key = String(name).toLowerCase()
			if (PHONE_ONLY_HEADERS.has(key)) return this
			return set.call(this, name, rewrite(String(name), original))
		}
		request.set(headers)
		return
	}
	request.headers = { ...(request.headers ?? {}), ...headers }
}
