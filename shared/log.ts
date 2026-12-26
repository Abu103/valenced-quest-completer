/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { EngineLog } from './types'

const LOG_BUFFER_LIMIT = 200

export interface LogSink {
	log?(message: string): void
	warn?(message: string): void
	error?(message: string): void
}

function formatArg(arg: unknown): string {
	if (typeof arg === 'string') return arg
	if (arg instanceof Error) return `${arg.name}: ${arg.message}`
	try {
		const text = JSON.stringify(arg)
		return text === undefined ? String(arg) : text
	} catch {
		try {
			return String(arg)
		} catch {
			return '[unprintable]'
		}
	}
}

/**
 * Logger with an in-memory ring buffer (last 200 entries) used by the
 * diagnostics section in the settings UI. `debug()` is a no-op unless
 * debug mode is enabled.
 */
export class DebugLog implements EngineLog {
	private buffer: string[] = []
	private debugEnabled = false

	constructor(private readonly sink?: LogSink) {}

	setDebugEnabled(enabled: boolean): void {
		this.debugEnabled = !!enabled
	}

	isDebugEnabled(): boolean {
		return this.debugEnabled
	}

	private push(level: string, args: unknown[]): void {
		try {
			const now = new Date()
			const pad = (n: number) => String(n).padStart(2, '0')
			const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(
				now.getSeconds(),
			)}`
			this.buffer.push(
				`${stamp} ${level} ${args.map(formatArg).join(' ')}`,
			)
			while (this.buffer.length > LOG_BUFFER_LIMIT) this.buffer.shift()
		} catch {
			/* the buffer must never break logging */
		}
	}

	info(...args: unknown[]): void {
		this.push('INFO', args)
		try {
			this.sink?.log?.(args.map(formatArg).join(' '))
		} catch {
			/* logging must never throw */
		}
	}

	warn(...args: unknown[]): void {
		this.push('WARN', args)
		try {
			this.sink?.warn?.(args.map(formatArg).join(' '))
		} catch {
			/* logging must never throw */
		}
	}

	error(...args: unknown[]): void {
		this.push('ERROR', args)
		try {
			this.sink?.error?.(args.map(formatArg).join(' '))
		} catch {
			/* logging must never throw */
		}
	}

	debug(...args: unknown[]): void {
		if (!this.debugEnabled) return
		this.push('DEBUG', args)
		try {
			this.sink?.log?.(`[debug] ${args.map(formatArg).join(' ')}`)
		} catch {
			/* logging must never throw */
		}
	}

	/** Snapshot of the ring buffer, oldest first. */
	getBuffer(): string[] {
		return [...this.buffer]
	}

	clear(): void {
		this.buffer = []
	}
}
