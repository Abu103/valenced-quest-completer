/*
 * Quest Completer - catalog parser tests
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import {
	compactCatalog,
	filterCatalogRows,
	isCatalogFresh,
	matchesCountry,
	parseCatalog,
	regionSummary,
	type CatalogQuestRow,
} from '../shared/catalog'

const NOW = Date.parse('2026-12-26T12:00:00Z')
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

function rawCatalogQuest(id: string, overrides: Record<string, any> = {}) {
	return {
		id,
		config: {
			starts_at: iso(-86_400_000),
			expires_at: iso(86_400_000),
			messages: { quest_name: `Quest ${id}` },
			task_config_v2: {
				tasks: {
					WATCH_VIDEO_ON_MOBILE: {
						type: 'WATCH_VIDEO_ON_MOBILE',
						target: 60,
					},
				},
			},
			rewards_config: {
				rewards: [
					{ orbQuantity: 20, messages: { name: 'Orbs' } },
				],
			},
			...overrides,
		},
	}
}

function regionsPayload(entries: any[]) {
	return { quests: entries }
}

describe('parseCatalog', () => {
	it('marks active, upcoming, expired and attaches region info', () => {
		const quests = [
			rawCatalogQuest('q1'),
			rawCatalogQuest('qUpcoming', {
				starts_at: iso(3_600_000),
			}),
			rawCatalogQuest('qExpired', {
				expires_at: iso(-3_600_000),
			}),
			rawCatalogQuest('qNoRegion'),
		]
		const regions = regionsPayload([
			{
				id: 'q1',
				is_global: false,
				show_age_gate: false,
				regions: { include: ['us'], exclude: [] },
			},
			{
				id: 'qUpcoming',
				is_global: true,
				show_age_gate: true,
				regions: { include: [], exclude: [] },
			},
			{
				id: 'qExpired',
				is_global: false,
				replacement_id: 'q1',
				show_age_gate: false,
				regions: { include: ['UK'], exclude: [] },
			},
		])
		const rows = parseCatalog(quests, regions, NOW)
		const byId = new Map(rows.map(r => [r.id, r]))
		expect(byId.get('q1')?.active).toBe(true)
		expect(byId.get('q1')?.expired).toBe(false)
		expect(byId.get('q1')?.region.known).toBe(true)
		expect(byId.get('q1')?.region.include).toEqual(['US'])
		expect(byId.get('q1')?.rewardText).toContain('20 Orbs')
		expect(byId.get('qUpcoming')?.upcoming).toBe(true)
		expect(byId.get('qUpcoming')?.region.isGlobal).toBe(true)
		expect(byId.get('qUpcoming')?.ageGate).toBe(true)
		expect(byId.get('qExpired')?.expired).toBe(true)
		expect(byId.get('qExpired')?.replacementId).toBe('q1')
		expect(byId.get('qNoRegion')?.region.known).toBe(false)
	})

	it('keeps a quest with no expiry alive', () => {
		const rows = parseCatalog(
			[rawCatalogQuest('q1', { expires_at: null })],
			regionsPayload([{ id: 'q1', is_global: true, regions: {} }]),
			NOW,
		)
		expect(rows[0].active).toBe(true)
		expect(rows[0].expired).toBe(false)
	})
})

describe('region helpers', () => {
	const region = (over: Partial<CatalogQuestRow['region']> = {}) => ({
		known: true,
		isGlobal: false,
		include: [] as string[],
		exclude: [] as string[],
		ageGate: false,
		replacementId: null,
		...over,
	})

	it('matchesCountry follows include, exclude, global and unknown', () => {
		const usOnly = region({ include: ['US'] })
		expect(matchesCountry(usOnly, 'US')).toBe(true)
		expect(matchesCountry(usOnly, 'IN')).toBe(false)
		expect(matchesCountry(usOnly, null)).toBe(true)
		const excluded = region({ include: ['US', 'CA'], exclude: ['CA'] })
		expect(matchesCountry(excluded, 'CA')).toBe(false)
		expect(matchesCountry(excluded, 'US')).toBe(true)
		expect(matchesCountry(region({ isGlobal: true }), 'IN')).toBe(true)
		expect(
			matchesCountry(region({ known: false, include: [], exclude: [] }), 'IN'),
		).toBe(true)
	})

	it('regionSummary labels global lists and unknown', () => {
		expect(regionSummary(region({ isGlobal: true }))).toBe('Global')
		expect(regionSummary(region({ include: ['US', 'CA'] }))).toBe('US, CA')
		expect(regionSummary(region({ known: false }))).toBe('Unknown region')
		expect(regionSummary(region({ include: ['UK'] }))).toBe('UK')
	})
})

describe('compactCatalog and filters', () => {
	const rows = parseCatalog(
		[
			rawCatalogQuest('q1'),
			rawCatalogQuest('qUpcoming', { starts_at: iso(3_600_000) }),
			rawCatalogQuest('qExpired', { expires_at: iso(-3_600_000) }),
		],
		regionsPayload([
			{ id: 'q1', is_global: false, regions: { include: ['US'] } },
			{ id: 'qUpcoming', is_global: true, regions: {} },
		]),
		NOW,
	)

	it('drops expired rows and keeps active plus upcoming', () => {
		expect(compactCatalog(rows, NOW).map(r => r.id)).toEqual([
			'q1',
			'qUpcoming',
		])
	})

	it('filters by query, task, region and reward', () => {
		expect(
			filterCatalogRows(rows, {
				query: 'quest q1',
				task: 'video',
				reward: 'currency',
				region: 'restricted',
			}).map(r => r.id),
		).toEqual(['q1'])
		expect(
			filterCatalogRows(rows, {
				country: 'US',
				task: 'video',
			}).map(r => r.id),
		).toEqual(['q1', 'qUpcoming'])
		expect(
			filterCatalogRows(rows, { region: 'global' }).map(r => r.id),
		).toEqual(['qUpcoming'])
	})

	it('isCatalogFresh respects the 12 hour TTL and force', () => {
		const snapshot = { fetchedAt: NOW, rows }
		expect(isCatalogFresh(snapshot, NOW + 11 * 3600_000, false)).toBe(true)
		expect(isCatalogFresh(snapshot, NOW + 13 * 3600_000, false)).toBe(false)
		expect(isCatalogFresh(snapshot, NOW + 1_000, true)).toBe(false)
		expect(isCatalogFresh({ fetchedAt: NOW, rows: [] }, NOW, false)).toBe(false)
	})
})
