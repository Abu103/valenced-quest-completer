/*
 * Badge Completer - Valenced plugin entry
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
	defaultBadgeSettings,
	type BadgeSettings,
} from '../../../shared/badgeEngine'
import {
	readBadgeSettings,
	startBadgeRuntime,
	stopBadgeRuntime,
} from './runtime'
import SettingsComponent from './settings'

export default plugin<{ jsonStorage: BadgeSettings }>({
	jsonStorage: {
		load: true,
		default: defaultBadgeSettings,
	},
	start({ cleanup, jsonStorage, logger, plugin }) {
		try {
			const engine = startBadgeRuntime({ jsonStorage, logger })
			cleanup(() => stopBadgeRuntime())
			if (readBadgeSettings().enabled) engine.start()
			logger?.log?.(`Badge Completer ${String(plugin.manifest.version)} started.`)
		} catch (error) {
			plugin.reportError(error)
			try {
				logger?.error?.(`Badge Completer failed to start: ${String(error)}`)
			} catch {
				/* ignore */
			}
			stopBadgeRuntime()
		}
	},
	SettingsComponent,
})
