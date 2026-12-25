/*
 * Quest Completer - Valenced settings screen
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Page from '@valenced/components/Page'
import { Design } from '@valenced/discord/design'
import { useState } from 'react'
import { ScrollView } from 'react-native'
import {
	defaultSettings,
	normalizeSettings,
	type QuestCompleterSettings,
	type QuestDisplayRow,
} from '../../../shared'
import { getEngine, getRuntimeLog } from './runtime'

const {
	Stack,
	TableRadioGroup,
	TableRadioRow,
	TableRow,
	TableRowGroup,
	TableSwitchRow,
	Text,
} = Design

interface SettingsProps {
	api: {
		jsonStorage: {
			use(): Partial<QuestCompleterSettings> | undefined
			set(patch: Partial<QuestCompleterSettings>): Promise<void>
		}
	}
}

export default function SettingsComponent({ api }: SettingsProps) {
	const stored = api.jsonStorage.use()
	const settings = normalizeSettings({ ...defaultSettings, ...(stored ?? {}) })

	const [quests, setQuests] = useState<QuestDisplayRow[]>([])
	const [questsLoaded, setQuestsLoaded] = useState(false)
	const [loadingQuests, setLoadingQuests] = useState(false)
	const [diagTick, setDiagTick] = useState(0)
	const [scanNote, setScanNote] = useState('')

	const set = (patch: Partial<QuestCompleterSettings>) => {
		void api.jsonStorage.set(patch)
	}

	const refreshQuests = async () => {
		const engine = getEngine()
		if (!engine || loadingQuests) return
		setLoadingQuests(true)
		try {
			const rows = await engine.listQuestsForDisplay()
			setQuests(rows)
			setQuestsLoaded(true)
		} catch {
			setQuests([])
		} finally {
			setLoadingQuests(false)
		}
	}

	const runScanNow = () => {
		const engine = getEngine()
		if (!engine) {
			setScanNote('Engine is not running. Re-enable the plugin.')
			return
		}
		engine.runScanNow()
		setScanNote('Scan queued. It runs one quest at a time in the background.')
	}

	const engine = getEngine()
	const log = getRuntimeLog()
	const logLines = log ? log.getBuffer().slice(-30).reverse() : []
	void diagTick

	return (
		<Page>
			<ScrollView>
				<Stack spacing={24}>
					<Text color="text-feedback-critical" variant="body-md/semibold">
						Quest automation can violate Discord's Terms of Service. Discord may
						pause Quests on accounts that complete them automatically. Use at
						your own risk.
					</Text>

					<TableRowGroup title="Automation">
						<TableSwitchRow
							label="Auto enroll"
							subLabel="Join eligible quests automatically, one at a time."
							value={settings.autoEnroll}
							onValueChange={(autoEnroll: boolean) => set({ autoEnroll })}
						/>
						<TableSwitchRow
							label="Auto complete"
							subLabel="Complete enrolled video quests at Discord's own pace."
							value={settings.autoComplete}
							onValueChange={(autoComplete: boolean) => set({ autoComplete })}
						/>
						<TableSwitchRow
							label="Auto claim rewards"
							subLabel="Off by default. Neither desktop Questify nor Venus claims rewards for you."
							value={settings.autoClaim}
							onValueChange={(autoClaim: boolean) => set({ autoClaim })}
						/>
					</TableRowGroup>

					<TableRadioGroup
						title="Video report pacing"
						defaultValue={settings.speedMode}
						onChange={(speedMode: QuestCompleterSettings['speedMode']) =>
							set({ speedMode })
						}
					>
						<TableRadioRow
							label="Real time"
							subLabel="Reports about every 7 seconds, closest to Discord's own player."
							value="realtime"
						/>
						<TableRadioRow
							label="Balanced"
							subLabel="Default. Larger reports, still capped by the server to elapsed time."
							value="balanced"
						/>
						<TableRadioRow
							label="Fast"
							subLabel="Fewer, larger reports. The server cap still applies, so it is not faster."
							value="fast"
						/>
					</TableRadioGroup>

					<TableRowGroup title="Experimental">
						<TableSwitchRow
							label="Play and activity heartbeats"
							subLabel="Off by default. Discord usually refuses play time sent with a phone identity (HTTP 401)."
							value={settings.experimentalHeartbeats}
							onValueChange={(experimentalHeartbeats: boolean) =>
								set({ experimentalHeartbeats })
							}
						/>
					</TableRowGroup>

					<TableRowGroup title="Status">
						<TableRow
							label="Quests tracked"
							subLabel="From the most recent scan or quest list refresh."
							trailing={
								<TableRow.TrailingText
									text={String(engine?.getTrackedQuestCount() ?? 0)}
								/>
							}
						/>
						<TableRow
							label="Run a scan now"
							subLabel={scanNote || 'Enroll and complete what is eligible right now.'}
							arrow
							onPress={runScanNow}
						/>
						<TableRow
							label="Refresh quest list"
							subLabel={
								loadingQuests
									? 'Loading...'
									: `${quests.length} quest(s) listed below`
							}
							arrow
							onPress={() => {
								void refreshQuests()
							}}
						/>
					</TableRowGroup>

					{questsLoaded && quests.length > 0 && (
						<TableRowGroup title="Quests">
							{quests.map(quest => (
								<TableRow
									key={quest.id}
									label={quest.name}
									subLabel={quest.detail}
								/>
							))}
						</TableRowGroup>
					)}
					{questsLoaded && quests.length === 0 && (
						<Text>
							No quests found. Check your connection and that you are logged in.
						</Text>
					)}

					<TableRowGroup title="Developer">
						<TableSwitchRow
							label="Debug mode"
							subLabel="Verbose logs in Debug Logs and recent lines in diagnostics below."
							value={settings.debugMode}
							onValueChange={(debugMode: boolean) => set({ debugMode })}
						/>
						<TableRow
							label="Refresh diagnostics"
							subLabel={`${logLines.length} recent log line(s) shown below`}
							arrow
							onPress={() => setDiagTick(value => value + 1)}
						/>
					</TableRowGroup>

					{settings.debugMode && (
						<TableRowGroup title="Diagnostics">
							<Text>
								{logLines.length > 0
									? logLines.join('\n')
									: 'No log lines yet. Run a scan, then refresh diagnostics.'}
							</Text>
						</TableRowGroup>
					)}
				</Stack>
			</ScrollView>
		</Page>
	)
}
