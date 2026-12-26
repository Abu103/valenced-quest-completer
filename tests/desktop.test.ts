/*
 * Quest Completer - desktop identity tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
	DESKTOP_UA,
	DESKTOP_UA_PREFIX,
	applyDesktopRequestHook,
	buildDesktopHeaders,
	createDesktopContext,
	isDesktopUserAgent,
	rotateDesktopSession,
	type DesktopContext,
} from '../shared/desktop'

function decodeSuperProperties(value: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
}

describe('desktop identity headers', () => {
	it('returns Windows UA and decodable super properties', () => {
		const ctx = createDesktopContext(Date.parse('2026-12-26T12:00:00Z'))
		const headers = buildDesktopHeaders(ctx, 'get')
		expect(headers['User-Agent']).toContain('discord/1.0.9265')
		expect(headers['User-Agent']).toContain('Electron/42.11.15')
		expect(headers['User-Agent']).toContain('Chrome/148.0.7778.280')
		expect(headers['User-Agent'].startsWith(DESKTOP_UA_PREFIX)).toBe(true)
		expect(headers['User-Agent']).toBe(DESKTOP_UA)
		const props = decodeSuperProperties(headers['X-Super-Properties'])
		expect(props.os).toBe('Windows')
		expect(props.browser).toBe('Discord Client')
		expect(props.has_client_mods).toBe(false)
		expect(props.client_version).toBe('1.0.9265')
		expect(props.browser_version).toBe('42.11.15')
		expect(props.client_build_number).toBe(652418)
		expect(props.native_build_number).toBe(96160)
		expect(props.launch_signature).toBe(ctx.signature)
		expect(props.client_launch_id).toBe(ctx.launchId)
		expect(props.client_heartbeat_session_id).toBe(ctx.sessionId)
		expect(props.system_locale).toBe('en-US')
	})

	it('POST headers add Origin, Referer and fetch hints while GET does not', () => {
		const ctx = createDesktopContext()
		const get = buildDesktopHeaders(ctx, 'get')
		const post = buildDesktopHeaders(ctx, 'post')
		expect(get.Origin).toBeUndefined()
		expect(get.Referer).toBeUndefined()
		expect(post.Origin).toBe('https://discord.com')
		expect(post.Referer).toBe('https://discord.com/channels/@me')
		expect(post['Sec-Fetch-Mode']).toBe('cors')
		expect(post['Sec-Fetch-Site']).toBe('same-origin')
		expect(post['Sec-Fetch-Dest']).toBe('empty')
		expect(get['Sec-Fetch-Mode']).toBe('cors')
	})

	it('clears client-mod signature bits and rotates the session after 30 minutes', () => {
		const now = Date.parse('2026-12-26T12:00:00Z')
		const ctx = createDesktopContext(now)
		expect(ctx.launchId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		)
		expect(ctx.signature).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		)
		const originalDigits = ctx.launchId.split('').filter(c => c !== '-')
		expect(originalDigits.length).toBe(32)
		const same = rotateDesktopSession(ctx, now + 29 * 60_000)
		expect(same.sessionId).toBe(ctx.sessionId)
		const rotated = rotateDesktopSession(ctx, now + 30 * 60_000)
		expect(rotated.sessionId).not.toBe(ctx.sessionId)
		expect(rotated.sessionAt).toBe(now + 30 * 60_000)
		expect(rotated.launchId).toBe(ctx.launchId)
	})

	it('applyDesktopRequestHook overrides phone headers and drops phone-only headers', () => {
		const ctx = createDesktopContext()
		const stored: Record<string, string> = {}
		const request = {
			set(this: any, name: any, value?: any) {
				if (name && typeof name === 'object') {
					for (const [key, val] of Object.entries(name)) {
						this.set(key, val)
					}
					return this
				}
				const key = String(name).toLowerCase()
				if (value === undefined || value === null) delete stored[key]
				else stored[key] = String(value)
				return this
			},
		}
		applyDesktopRequestHook(request, ctx, 'post')
		expect(stored['user-agent']).toBe(DESKTOP_UA)
		expect(stored['origin']).toBe('https://discord.com')
		request.set({
			'User-Agent': 'Discord-Android/351011;RNA',
			'X-Super-Properties': 'bad-phone-props',
			'X-Installation-Id': 'phone-install',
			'X-Fingerprint': 'phone-fp',
			'Accept-Language': 'en-US,en;q=0.9',
		})
		expect(stored['user-agent']).toBe(DESKTOP_UA)
		expect(stored['x-super-properties']).not.toBe('bad-phone-props')
		expect(stored['x-installation-id']).toBeUndefined()
		expect(stored['x-fingerprint']).toBeUndefined()
		expect(decodeSuperProperties(stored['x-super-properties']).os).toBe('Windows')
	})

	it('isDesktopUserAgent only accepts the desktop prefix', () => {
		expect(isDesktopUserAgent(DESKTOP_UA)).toBe(true)
		expect(isDesktopUserAgent('Discord-Android/351011;RNA')).toBe(false)
		expect(isDesktopUserAgent(null)).toBe(false)
	})
})
