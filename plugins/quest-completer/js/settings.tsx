/*
 * Quest Completer - Valenced settings screen
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Page from '@valenced/components/Page'
import { ActionSheetActionCreators } from '@valenced/discord/actions'
import { Design } from '@valenced/discord/design'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { useEffect, useState } from 'react'
import { ScrollView } from 'react-native'
import {
	defaultSettings,
	normalizeSettings,
	type QuestCompleterSettings,
	type QuestDisplayRow,
} from '../../../shared'
import {
	getEngine,
	getRuntimeLog,
	patchSettings,
	readSettings,
	showToast,
	toggleIgnoredQuest,
} from './runtime'

const {
	ActionSheet,
	BottomSheetTitleHeader,
	Stack,
	TableRadioGroup,
	TableRadioRow,
	TableRow,
	TableRowGroup,
	TableSwitchRow,
	Text,
} = Design

const QUEST_SHEET_KEY = 'QUEST_COMPLETER_QUEST_ACTIONS'

interface SettingsProps {
	api: {
		plugin?: { manifest?: { version?: unknown } }
		jsonStorage: {
			use(): Partial<QuestCompleterSettings> | undefined
			set(patch: Partial<QuestCompleterSettings>): Promise<void>
		}
	}
}

function formatTime(iso: string | null): string {
	if (!iso) return 'Not yet'
	const date = new Date(iso)
	if (Number.isNaN(date.getTime())) return 'Unknown'
	const pad = (n: number) => String(n).padStart(2, '0')
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function QuestActionsSheet({ quest }: { quest: QuestDisplayRow }) {
	const close = () => ActionSheetActionCreators.hideActionSheet(QUEST_SHEET_KEY)
	const engine = getEngine()
	const run = (action: () => void) => {
		close()
		action()
	}
	return (
		<ActionSheet>
			<BottomSheetTitleHeader title={quest.name} />
			<TableRowGroup description={`${quest.detail} • ${quest.reward}`}>
				{quest.canClaim && (
					<TableRow
						label="Claim reward now"
						onPress={() =>
							run(() => {
								void engine?.claimQuestNow(quest.id)
							})
						}
					/>
				)}
				{quest.canEnroll && (
					<TableRow
						label="Enroll now"
						onPress={() =>
							run(() => {
								void engine?.enrollQuestNow(quest.id)
							})
						}
					/>
				)}
				{quest.canRun && (
					<TableRow
						label="Complete now"
						onPress={() =>
							run(() => {
								engine?.runQuestNow(quest.id)
							})
						}
					/>
				)}
				{quest.ignored ? (
					<TableRow
						label="Stop ignoring"
						onPress={() =>
							run(() => {
								toggleIgnoredQuest(quest.id, false)
								showToast(`No longer ignoring "${quest.name}".`)
							})
						}
					/>
				) : (
					<TableRow
						label="Ignore this quest"
						variant="danger"
						onPress={() =>
							run(() => {
								toggleIgnoredQuest(quest.id, true)
								showToast(`Ignoring "${quest.name}".`)
							})
						}
					/>
				)}
			</TableRowGroup>
		</ActionSheet>
	)
}

function openQuestActions(quest: QuestDisplayRow): void {
	ActionSheetActionCreators.openLazy(
		Promise.resolve({ default: QuestActionsSheet }),
		QUEST_SHEET_KEY,
		{ quest },
	)
}

export default function SettingsComponent({ api }: SettingsProps) {
	const stored = api.jsonStorage.use()
	const settings = normalizeSettings({ ...defaultSettings, ...(stored ?? {}) })

	const [quests, setQuests] = useState<QuestDisplayRow[]>([])
	const [questsLoaded, setQuestsLoaded] = useState(false)
	const [loadingQuests, setLoadingQuests] = useState(false)
	const [scanNote, setScanNote] = useState('')
	const [, setTick] = useState(0)
	const [, setDiagTick] = useState(0)

	useEffect(() => {
		const id = setInterval(() => setTick(value => value + 1), 5_000)
		return () => clearInterval(id)
	}, [])

	const set = (patch: Partial<QuestCompleterSettings>) => {
		void patchSettings(patch)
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

	const copyDiagnostics = () => {
		const engine = getEngine()
		const log = getRuntimeLog()
		const status = engine?.getStatus()
		const current = readSettings()
		const lines = [
			`Quest Completer ${String(api.plugin?.manifest?.version ?? '1.0.0')}`,
			`Status: ${JSON.stringify(status ?? {})}`,
			`Settings: autoEnroll=${current.autoEnroll} autoComplete=${current.autoComplete} autoClaim=${current.autoClaim} paused=${current.paused} filter=${current.rewardFilter} pacing=${current.speedMode} heartbeats=${current.experimentalHeartbeats} ignored=${current.ignoredQuestIds.length}`,
			'--- recent log ---',
			...(log ? log.getBuffer().slice(-80) : ['(no log available)']),
		]
		try {
			const result = Clipboard.setString(lines.join('\n'))
			if (result && typeof (result as Promise<unknown>).catch === 'function') {
				;(result as Promise<unknown>).catch(() => {})
			}
			showToast('Diagnostics copied.', 'success')
		} catch {
			showToast('Could not copy diagnostics.', 'critical')
		}
	}

	const engine = getEngine()
	const status = engine?.getStatus()
	const log = getRuntimeLog()
	const logLines = log ? log.getBuffer().slice(-30).reverse() : []

	return (
		<Page>
			<ScrollView>
				<Stack spacing={24}>
					<Text color="text-feedback-critical" variant="body-md/semibold">
						Quest automation can violate Discord's Terms of Service. Discord has
						issued Quest Access suspensions and Account Standing violations for
						automated quest completion. The engine stops when it sees a
						suspension on your account. Use at your own risk.
					</Text>

					{status?.suspended && (
						<Text color="text-feedback-critical" variant="body-md/semibold">
							Discord has paused Quests on this account
							{status.suspendedUntil
								? ` until ${status.suspendedUntil.slice(0, 10)}`
								: ''}
							. Automation is stopped.
						</Text>
					)}
					{status?.enrollmentBlockedUntil && (
						<Text color="text-feedback-warning" variant="body-md/semibold">
							Enrollment blocked until{' '}
							{status.enrollmentBlockedUntil.slice(0, 10)}.
						</Text>
					)}
					{status?.lastError && !status.suspended && (
						<Text color="text-feedback-critical">
							Last problem: {status.lastError}
						</Text>
					)}

					<TableRowGroup title="Automation">
						<TableSwitchRow
							label="Pause automation"
							subLabel="Idles the engine. A running quest stops at its next check."
							value={settings.paused}
							onValueChange={(paused: boolean) => set({ paused })}
						/>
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
							subLabel="Off by default. Claiming can trigger a captcha and adds automation footprint."
							value={settings.autoClaim}
							onValueChange={(autoClaim: boolean) => set({ autoClaim })}
						/>
						<TableSwitchRow
							label="Completion toasts"
							subLabel="Show a toast when a quest is finished or ready to claim."
							value={settings.notifyCompleted}
							onValueChange={(notifyCompleted: boolean) =>
								set({ notifyCompleted })
							}
						/>
					</TableRowGroup>

					<TableRadioGroup
						title="Reward filter"
						defaultValue={settings.rewardFilter}
						onChange={(rewardFilter: QuestCompleterSettings['rewardFilter']) =>
							set({ rewardFilter })
						}
					>
						<TableRadioRow
							label="Any reward"
							subLabel="Run every supported quest."
							value="any"
						/>
						<TableRadioRow
							label="Orbs"
							subLabel="Shop currency and Orbs."
							value="currency"
						/>
						<TableRadioRow
							label="Avatar decoration"
							subLabel="Profile and avatar decoration rewards."
							value="avatar_decoration"
						/>
						<TableRadioRow
							label="Nitro"
							subLabel="Nitro and Nitro gift rewards."
							value="nitro"
						/>
						<TableRadioRow
							label="In-game items"
							subLabel="Game items and everything else."
							value="game_item"
						/>
					</TableRadioGroup>

					<TableRadioGroup
						title="Video report pacing"
						defaultValue={settings.speedMode}
						onChange={(speedMode: QuestCompleterSettings['speedMode']) =>
							set({ speedMode })
						}
					>
						<TableRadioRow
							label="Real time"
							subLabel="Reports every 6 to 8 seconds of played time, closest to Discord's player."
							value="realtime"
						/>
						<TableRadioRow
							label="Balanced"
							subLabel="Default. A report every 12 to 18 seconds; same wall-clock time."
							value="balanced"
						/>
						<TableRadioRow
							label="Fast"
							subLabel="A report every 25 to 35 seconds. Fewer requests, same server cap."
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
									text={String(status?.trackedCount ?? 0)}
								/>
							}
						/>
						<TableRow
							label="Enrolled, unfinished"
							trailing={
								<TableRow.TrailingText
									text={String(status?.enrolledCount ?? 0)}
								/>
							}
						/>
						<TableRow
							label="Ready to claim"
							trailing={
								<TableRow.TrailingText
									text={String(status?.claimableCount ?? 0)}
								/>
							}
						/>
						<TableRow
							label="Finished this session"
							trailing={
								<TableRow.TrailingText
									text={String(status?.completedCount ?? 0)}
								/>
							}
						/>
						<TableRow
							label="Running now"
							subLabel={status?.runningQuestName ?? 'Idle'}
						/>
						<TableRow
							label="Last scan"
							subLabel={formatTime(status?.lastScanAt ?? null)}
						/>
						<TableRow
							label="Run a scan now"
							subLabel={
								scanNote || 'Enroll and complete what is eligible right now.'
							}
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
						<TableRowGroup
							title="Quests"
							description="Tap a quest for actions: enroll, complete, claim, or ignore."
						>
							{quests.map(quest => (
								<TableRow
									key={quest.id}
									label={`${quest.name}${quest.ignored ? ' (ignored)' : ''}`}
									subLabel={`${quest.detail} • ${quest.reward}`}
									arrow
									onPress={() => openQuestActions(quest)}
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
							label="Copy diagnostics"
							subLabel="Status, settings and recent log lines to the clipboard."
							arrow
							onPress={copyDiagnostics}
						/>
						<TableRow
							label="Clear log buffer"
							arrow
							onPress={() => {
								getRuntimeLog()?.clear()
								setDiagTick(value => value + 1)
							}}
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
