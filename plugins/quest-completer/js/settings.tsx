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
	filterCatalogRows,
	regionSummary,
	type CatalogQuestRow,
	type CatalogRegionFilter,
	type CatalogTaskKind,
} from '../../../shared/catalog'
import { loadCatalog } from './catalog'
import {
	getEngine,
	getNativeDesktopStatus,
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
const CATALOG_SHEET_KEY = 'QUEST_COMPLETER_CATALOG_ACTIONS'

function unlockInstructions(row: CatalogQuestRow): string {
	if (!row.region.known)
		return 'Region not listed. Try a VPN in another country, keep it connected, then tap Run a scan now.'
	if (row.region.isGlobal)
		return 'Global quest. If it is active and not in your Quests tab yet, tap Run a scan now.'
	if (row.region.include.length > 0)
		return `Connect a VPN to one of: ${row.region.include.join(', ')}. Keep it connected while enrolling and completing, then tap Run a scan now.`
	if (row.region.exclude.length > 0)
		return `Unavailable in: ${row.region.exclude.join(', ')}. Connect a VPN outside those countries, then tap Run a scan now.`
	return 'Region restricted. Connect a VPN in an eligible country, then tap Run a scan now.'
}

function CatalogQuestSheet({ row }: { row: CatalogQuestRow }) {
	const close = () => ActionSheetActionCreators.hideActionSheet(CATALOG_SHEET_KEY)
	const copyId = () => {
		close()
		try {
			const result = Clipboard.setString(row.id)
			if (result && typeof (result as Promise<unknown>).catch === 'function') {
				;(result as Promise<unknown>).catch(() => {})
			}
			showToast('Quest ID copied.', 'success')
		} catch {
			showToast('Could not copy quest ID.', 'critical')
		}
	}
	return (
		<ActionSheet>
			<BottomSheetTitleHeader title={row.name} />
			<TableRowGroup
				description={`${row.rewardText} • ${row.taskKind} • ${regionSummary(row.region)}`}
			>
				<TableRow label="How to unlock" subLabel={unlockInstructions(row)} />
				<TableRow
					label="Region caution"
					subLabel="Changing regions often can be a signal. Keep one VPN region per session and stay connected until the quest is done."
				/>
				<TableRow label="Copy quest ID" onPress={copyId} />
			</TableRowGroup>
		</ActionSheet>
	)
}

function openCatalogQuestSheet(row: CatalogQuestRow): void {
	ActionSheetActionCreators.openLazy(
		Promise.resolve({ default: CatalogQuestSheet }),
		CATALOG_SHEET_KEY,
		{ row },
	)
}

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
	const [catalogRows, setCatalogRows] = useState<CatalogQuestRow[]>([])
	const [catalogUpdatedAt, setCatalogUpdatedAt] = useState<number | null>(null)
	const [catalogError, setCatalogError] = useState<string | null>(null)
	const [catalogLoading, setCatalogLoading] = useState(false)
	const [catalogLoaded, setCatalogLoaded] = useState(false)
	const [regionFilter, setRegionFilter] =
		useState<CatalogRegionFilter>('all')
	const [taskFilter, setTaskFilter] = useState<'all' | CatalogTaskKind>('all')
	const [catalogReward, setCatalogReward] =
		useState<QuestCompleterSettings['rewardFilter']>('any')
	const [countryFilter, setCountryFilter] = useState<string | null>(null)

	useEffect(() => {
		const id = setInterval(() => setTick(value => value + 1), 5_000)
		return () => clearInterval(id)
	}, [])

	async function refreshCatalog(force = false) {
		if (catalogLoading) return
		setCatalogLoading(true)
		try {
			const result = await loadCatalog(force)
			setCatalogRows(result.rows)
			setCatalogUpdatedAt(result.updatedAt)
			setCatalogError(result.error)
		} catch (error) {
			setCatalogError(error instanceof Error ? error.message : 'Catalog unavailable')
		} finally {
			setCatalogLoaded(true)
			setCatalogLoading(false)
		}
	}

	useEffect(() => {
		void refreshCatalog(false)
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
	const nativeStatus = getNativeDesktopStatus()
	const countryCodes = Array.from(
		new Set(
			catalogRows.flatMap(row => [
				...(row.region.include ?? []),
				...(row.region.exclude ?? []),
			]),
		),
	).sort()
	const labeledCountryCodes = countryCodes.filter(code => code !== '__none__')
	const filteredCatalogRows = filterCatalogRows(catalogRows, {
		region: regionFilter,
		task: taskFilter,
		reward: catalogReward,
		country: countryFilter,
	})
	const localById = new Map(quests.map(quest => [quest.id, quest]))

	const cycleRegionFilter = () =>
		setRegionFilter(current =>
			current === 'all' ? 'global' : current === 'global' ? 'restricted' : 'all',
		)
	const cycleTaskFilter = () =>
		setTaskFilter(current =>
			current === 'all'
				? 'video'
				: current === 'video'
					? 'play'
					: current === 'play'
						? 'activity'
						: current === 'activity'
							? 'other'
							: 'all',
		)
	const cycleRewardFilter = () =>
		setCatalogReward(current =>
			current === 'any'
				? 'currency'
				: current === 'currency'
					? 'avatar_decoration'
					: current === 'avatar_decoration'
						? 'nitro'
						: current === 'nitro'
							? 'game_item'
							: 'any',
		)
	const cycleCountryFilter = () => {
		if (labeledCountryCodes.length === 0) return
		setCountryFilter(current => {
			if (!current) return labeledCountryCodes[0]
			const index = labeledCountryCodes.indexOf(current)
			return index >= 0 && index + 1 < labeledCountryCodes.length
				? labeledCountryCodes[index + 1]
				: null
		})
	}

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
							label="Play and activity heartbeats (desktop identity)"
							subLabel={
								nativeStatus.available
									? 'Off by default. Sends play/activity heartbeats as a Windows desktop client. Mobile activity quests stay phone.'
									: `Native component unavailable: ${nativeStatus.reason ?? 'not loaded'}. Heartbeats are disabled until the native part is installed.`
							}
							disabled={!nativeStatus.available}
							value={settings.experimentalHeartbeats && nativeStatus.available}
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
							label="Desktop identity"
							subLabel={
								nativeStatus.available
									? 'Active (native hook loaded)'
									: `Unavailable: ${nativeStatus.reason ?? 'native component missing'}`
							}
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

					<TableRowGroup
						title="All Quests"
						description="Catalog from discordquest.com. Region-locked quests need a VPN in a listed country, kept connected while enrolling and completing."
					>
						<TableRow
							label="Refresh catalog"
							subLabel={
								catalogLoading
									? 'Loading...'
									: catalogError
										? `Catalog unavailable (${catalogError}). Showing previous results.`
										: `Updated ${
												catalogUpdatedAt
													? formatTime(new Date(catalogUpdatedAt).toISOString())
													: 'never'
											} • ${catalogRows.length} active or upcoming`
							}
							arrow
							onPress={() => {
								void refreshCatalog(true)
							}}
						/>
						<TableRow
							label="Region filter"
							subLabel={
								regionFilter === 'all'
									? 'All quests'
									: regionFilter === 'global'
										? 'Global only'
										: 'Region restricted only'
							}
							arrow
							onPress={cycleRegionFilter}
						/>
						<TableRow
							label="Task filter"
							subLabel={
								taskFilter === 'all'
									? 'All task types'
									: `${taskFilter} tasks`
							}
							arrow
							onPress={cycleTaskFilter}
						/>
						<TableRow
							label="Reward filter"
							subLabel={catalogReward === 'any' ? 'Any reward' : catalogReward}
							arrow
							onPress={cycleRewardFilter}
						/>
						<TableRow
							label="Country filter"
							subLabel={
								countryFilter
									? `Available in ${countryFilter}`
									: `Any country (${labeledCountryCodes.length} listed)`
							}
							arrow
							onPress={cycleCountryFilter}
						/>
						<TableRow
							label="Catalog results"
							subLabel={`${filteredCatalogRows.length} of ${catalogRows.length} shown below`}
						/>
					</TableRowGroup>

					{filteredCatalogRows.length > 0 && (
						<TableRowGroup
							title="Global Quest Catalog"
							description="Tap a quest for details. Quests in your Quests tab use the normal actions."
						>
							{filteredCatalogRows.map(row => {
								const local = localById.get(row.id)
								const suffix = local
									? local.state === 'claimed'
										? ' (claimed)'
										: local.state === 'completed'
											? ' (ready to claim)'
											: ' (in your Quests tab)'
									: row.upcoming
										? ' (upcoming)'
										: ' (locked)'
								return (
									<TableRow
										key={row.id}
										label={`${row.name}${suffix}`}
										subLabel={`${row.rewardText} • ${row.taskKind} • ${
											row.expiresAt
												? `ends ${row.expiresAt.slice(0, 10)}`
												: 'no end date'
										} • ${regionSummary(row.region)}`}
										arrow
										onPress={() =>
											local
												? openQuestActions(local)
												: openCatalogQuestSheet(row)
										}
									/>
								)
							})}
						</TableRowGroup>
					)}
					{catalogLoaded &&
						!catalogLoading &&
						catalogRows.length > 0 &&
						filteredCatalogRows.length === 0 && (
							<Text>No catalog quests match these filters.</Text>
						)}
					{catalogLoaded && catalogRows.length === 0 && catalogError && (
						<Text>
							Catalog unavailable: {catalogError}. Automation still works with
							your own Quests tab.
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
