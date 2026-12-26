/*
 * Quest Completer - Valenced catalog cache
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getJsonStorage, pluginStoragePathFor } from '@valenced/json-storage'
import {
	compactCatalog,
	fetchJsonWithTimeout,
	isCatalogFresh,
	parseCatalog,
	type CatalogQuestRow,
	type CatalogSnapshot,
} from '../../../shared/catalog'

const QUESTS_URL = 'https://api.discordquest.com/api/quests'
const REGIONS_URL = 'https://api.discordquest.com/api/regions'
const STORAGE_ID = 'dev.zane.questcompleter'

let storage: ReturnType<typeof getJsonStorage<CatalogSnapshot>> | null = null

function catalogStorage() {
	if (!storage) {
		storage = getJsonStorage<CatalogSnapshot>(
			pluginStoragePathFor(STORAGE_ID, 'catalog.json'),
			{
				default: { fetchedAt: 0, rows: [] },
				load: true,
			},
		)
	}
	return storage
}

export interface CatalogLoadResult {
	rows: CatalogQuestRow[]
	updatedAt: number | null
	error: string | null
}

export async function loadCatalog(
	force = false,
	now = Date.now(),
): Promise<CatalogLoadResult> {
	let snapshot: CatalogSnapshot = { fetchedAt: 0, rows: [] }
	try {
		const stored = await catalogStorage().get()
		if (stored && Array.isArray(stored.rows)) snapshot = stored
	} catch {
		/* use empty snapshot */
	}
	if (isCatalogFresh(snapshot, now, force)) {
		return {
			rows: snapshot.rows,
			updatedAt: snapshot.fetchedAt || null,
			error: null,
		}
	}
	try {
		const [questsRaw, regionsRaw] = await Promise.all([
			fetchJsonWithTimeout(QUESTS_URL),
			fetchJsonWithTimeout(REGIONS_URL),
		])
		const rows = compactCatalog(parseCatalog(questsRaw, regionsRaw, now), now)
		const next: CatalogSnapshot = { fetchedAt: now, rows }
		try {
			await catalogStorage().set(next, true)
		} catch {
			/* cache write failure is not fatal */
		}
		return { rows, updatedAt: now, error: null }
	} catch (error) {
		return {
			rows: snapshot.rows,
			updatedAt: snapshot.fetchedAt || null,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}
