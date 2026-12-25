/*
 * Quest Completer - Valenced plugin entry
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Auto enrolls in and completes Discord Quests inside Valenced on Android.
 * Protocol knowledge adapted from KornolQuest Mobile / Questify / Venus.
 */

import {
	defaultSettings,
	type QuestCompleterSettings,
} from '../../../shared'
import { startRuntime, stopRuntime } from './runtime'
import SettingsComponent from './settings'

export default plugin<{ jsonStorage: QuestCompleterSettings }>({
	jsonStorage: {
		load: true,
		default: defaultSettings,
	},
	start({ cleanup, jsonStorage, logger, plugin }) {
		try {
			const engine = startRuntime({ jsonStorage, logger })
			cleanup(() => {
				stopRuntime()
			})
			engine.start()
			logger?.log?.(
				`Quest Completer ${plugin.manifest.version} started.`,
			)
		} catch (error) {
			plugin.reportError(error)
			try {
				logger?.error?.(`Quest Completer failed to start: ${String(error)}`)
			} catch {
				/* ignore */
			}
			stopRuntime()
		}
	},
	SettingsComponent,
})
