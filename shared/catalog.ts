/*
 * Quest Completer - shared core
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Global Discord quest catalog parsing and region matching. The raw data
 * comes from api.discordquest.com (/api/quests and /api/regions).
 */

import {
	chooseTask,
	normalizeQuest,
	rewardLabel,
	rewardMatchesFilter,
} from './quests'
import type { EngineLog, Quest, QuestReward, RewardFilter } from './types'

export const CATALOG_TTL_MS = 12 * 60 * 60 * 1000

export interface RegionInfo {
	known: boolean
	isGlobal: boolean
	include: string[]
	exclude: string[]
	ageGate: boolean
	replacementId: string | null
}

export type CatalogTaskKind = 'video' | 'play' | 'activity' | 'other'

export interface CatalogQuestRow {
	id: string
	name: string
	reward: QuestReward
	rewardText: string
	tasks: string[]
	taskKind: CatalogTaskKind
	taskTarget: number | null
	startsAt: string | null
	expiresAt: string | null
	active: boolean
	upcoming: boolean
	expired: boolean
	region: RegionInfo
	ageGate: boolean
	replacementId: string | null
}

export interface CatalogSnapshot {
	fetchedAt: number
	rows: CatalogQuestRow[]
}

export type CatalogRegionFilter = 'all' | 'global' | 'restricted'

export interface CatalogFilters {
	query?: string
	region?: CatalogRegionFilter
	country?: string | null
	task?: 'all' | CatalogTaskKind
	reward?: RewardFilter
}

function unknownRegion(): RegionInfo {
	return {
		known: false,
		isGlobal: false,
		include: [],
		exclude: [],
		ageGate: false,
		replacementId: null,
	}
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	return [...new Set(
		value
			.filter((entry): entry is string => typeof entry === 'string')
			.map(entry => entry.trim().toUpperCase())
			.filter(Boolean),
	)]
}

function parseTimes(raw: any): { startsAt: string | null; expiresAt: string | null } {
	const config = raw?.config ?? {}
	const starts = config.startsAt ?? config.starts_at ?? null
	const expires = config.expiresAt ?? config.expires_at ?? null
	return {
		startsAt: typeof starts === 'string' ? starts : null,
		expiresAt: typeof expires === 'string' ? expires : null,
	}
}

function parseRegionMap(rawRegions: unknown): Map<string, RegionInfo> {
	const map = new Map<string, RegionInfo>()
	const list = Array.isArray(rawRegions)
		? rawRegions
		: Array.isArray((rawRegions as any)?.quests)
			? (rawRegions as any).quests
			: []
	for (const entry of list) {
		if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string')
			continue
		const regions = entry.regions ?? {}
		map.set(entry.id, {
			known: true,
			isGlobal: entry.is_global === true || entry.isGlobal === true,
			include: stringArray(regions.include ?? regions.includes),
			exclude: stringArray(regions.exclude ?? regions.excludes),
			ageGate: entry.show_age_gate === true || entry.showAgeGate === true,
			replacementId:
				typeof entry.replacement_id === 'string'
					? entry.replacement_id
					: typeof entry.replacementId === 'string'
						? entry.replacementId
						: null,
		})
	}
	return map
}

function parseTime(value: string | null): number {
	if (!value) return NaN
	return Date.parse(value)
}

export function parseCatalog(
	rawQuests: unknown,
	rawRegions: unknown,
	now: number,
): CatalogQuestRow[] {
	const list = Array.isArray(rawQuests)
		? rawQuests
		: Array.isArray((rawQuests as any)?.quests)
			? (rawQuests as any).quests
			: []
	const regionMap = parseRegionMap(rawRegions)
	const rows: CatalogQuestRow[] = []

	for (const raw of list) {
		const quest = normalizeQuest(raw)
		if (!quest) continue
		const { startsAt, expiresAt } = parseTimes(raw)
		const startMs = parseTime(startsAt)
		const expireMs = parseTime(expiresAt)
		const hasStarted = !Number.isFinite(startMs) || startMs <= now
		const hasExpired = Number.isFinite(expireMs) && expireMs <= now
		const upcoming = Number.isFinite(startMs) && startMs > now
		const active = hasStarted && !hasExpired
		const choice = chooseTask(quest as Quest, true)
		const region = regionMap.get(quest.id) ?? unknownRegion()
		rows.push({
			id: quest.id,
			name: quest.name,
			reward: quest.reward,
			rewardText: rewardLabel(quest.reward),
			tasks: Object.keys(quest.tasks),
			taskKind: choice?.kind ?? 'other',
			taskTarget: choice?.target ?? null,
			startsAt,
			expiresAt,
			active,
			upcoming,
			expired: hasExpired,
			region,
			ageGate: region.ageGate,
			replacementId: region.replacementId,
		})
	}
	return rows
}

/** Keep only rows that are active now or start in the future. */
export function compactCatalog(
	rows: CatalogQuestRow[],
	now: number,
): CatalogQuestRow[] {
	return rows.filter(row => {
		const expireMs = parseTime(row.expiresAt)
		return !Number.isFinite(expireMs) || expireMs > now
	})
}

export function isCatalogFresh(
	snapshot: CatalogSnapshot,
	now: number,
	force: boolean,
): boolean {
	return (
		!force &&
		snapshot.rows.length > 0 &&
		now - snapshot.fetchedAt < CATALOG_TTL_MS
	)
}

export function matchesCountry(
	region: RegionInfo,
	country: string | null,
): boolean {
	if (!country) return true
	const code = country.trim().toUpperCase()
	if (!region.known) return region.include.length === 0 && region.exclude.length === 0
	if (region.isGlobal) return true
	if (region.exclude.includes(code)) return false
	if (region.include.length > 0) return region.include.includes(code)
	return true
}

export function regionSummary(region: RegionInfo): string {
	if (!region.known) return 'Unknown region'
	if (region.isGlobal) return 'Global'
	if (region.include.length > 0) return region.include.join(', ')
	if (region.exclude.length > 0) return `Not ${region.exclude.join(', ')}`
	return 'Restricted'
}

export function filterCatalogRows(
	rows: CatalogQuestRow[],
	filters: CatalogFilters,
): CatalogQuestRow[] {
	const query = filters.query?.trim().toLowerCase() ?? ''
	const regionFilter = filters.region ?? 'all'
	const task = filters.task ?? 'all'
	const reward = filters.reward ?? 'any'
	const country = filters.country ?? null
	return rows.filter(row => {
		if (row.expired) return false
		if (
			query &&
			!`${row.name} ${row.rewardText}`.toLowerCase().includes(query)
		)
			return false
		if (regionFilter === 'global' && !row.region.isGlobal) return false
		if (
			regionFilter === 'restricted' &&
			(!row.region.known || row.region.isGlobal)
		)
			return false
		if (country && !matchesCountry(row.region, country)) return false
		if (task !== 'all' && row.taskKind !== task) return false
		if (reward !== 'any' && !rewardMatchesFilter(row.reward, reward))
			return false
		return true
	})
}

/** Simple fetch helper with timeout for the public catalog API. */
export async function fetchJsonWithTimeout(
	url: string,
	timeoutMs = 20_000,
): Promise<unknown> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const response = await fetch(url, {
			headers: { Accept: 'application/json' },
			signal: controller.signal,
		})
		if (!response.ok) throw new Error(`HTTP ${response.status}`)
		return await response.json()
	} finally {
		clearTimeout(timer)
	}
}

export function logCatalogError(log: EngineLog | undefined, error: unknown): void {
	log?.warn('Catalog request failed', error)
}
