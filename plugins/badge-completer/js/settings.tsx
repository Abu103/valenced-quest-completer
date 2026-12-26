/*
 * Badge Completer - Valenced settings screen
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Page from '@valenced/components/Page'
import { Design } from '@valenced/discord/design'
import { useEffect, useState } from 'react'
import { ScrollView } from 'react-native'
import {
	defaultBadgeSettings,
	normalizeBadgeSettings,
	type BadgeSettings,
} from '../../../shared/badgeEngine'
import {
	claimHypeSquad,
	getBadgeEngine,
	getBadgeNativeStatus,
	getBadgeRuntimeLog,
	patchBadgeSettings,
	syncBadgeEngineWithSettings,
} from './runtime'

const {
	Stack,
	TableRadioGroup,
	TableRadioRow,
	TableRow,
	TableRowGroup,
	TableSwitchRow,
	Text,
} = Design

interface BadgeSettingsProps {
	api: {
		jsonStorage: {
			use(): Partial<BadgeSettings> | undefined
			set(patch: Partial<BadgeSettings>): Promise<void>
		}
	}
}

const VARIETY_TARGETS = [20, 40, 60, 80, 100]
const HOUR_TARGETS = [1,5,20,75,150,300,500,1000,2000,5000]
const ROTATE_OPTIONS = [10, 15, 30, 60]

function nextIn(list: number[], current: number): number {
	const index = list.indexOf(current)
	return index >= 0 && index + 1 < list.length ? list[index + 1] : list[0]
}

function formatDuration(seconds: number): string {
	const hours = Math.floor(seconds / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	return `${hours}h ${minutes}m`
}

export default function BadgeSettingsComponent({ api }: BadgeSettingsProps) {
	const stored = api.jsonStorage.use()
	const settings = normalizeBadgeSettings({
		...defaultBadgeSettings,
		...(stored ?? {}),
	})
	const [, setTick] = useState(0)
	const [, setDiagTick] = useState(0)

	useEffect(() => {
		const id = setInterval(() => setTick(value => value + 1), 5_000)
		return () => clearInterval(id)
	}, [])

	const set = (patch: Partial<BadgeSettings>) => {
		void patchBadgeSettings(patch).then(() => syncBadgeEngineWithSettings())
	}

	const engine = getBadgeEngine()
	const status = engine?.getStatus()
	const log = getBadgeRuntimeLog()
	const logLines = log ? log.getBuffer().slice(-30).reverse() : []
	const nativeStatus = getBadgeNativeStatus()
	const varietyCount = status?.varietyCount ?? 0
	const hoursTarget = Math.round(settings.gameTimeTargetSeconds / 3600)

	return (
		<Page>
			<ScrollView>
				<Stack spacing={24}>
					<Text color="text-feedback-critical" variant="body-md/semibold">
						This plugin tells Discord you are playing real PC games you are not
						playing, to earn profile badges. It breaks Discord's Terms of Service
						and can put your account at risk. Off by default. Badges sync 12 to 72
						hours after farming.
					</Text>

					{status?.lastError && (
						<Text color="text-feedback-critical">
							Last problem: {status.lastError}
						</Text>
					)}

					<TableRowGroup title="Badge farming">
						<TableSwitchRow
							label="Pause badge farming"
							subLabel={
								nativeStatus.available
									? 'Starts or stops desktop-identity badge reports.'
									: `Native component unavailable: ${nativeStatus.reason ?? 'not loaded'}`
							}
							disabled={!nativeStatus.available}
							value={settings.enabled && nativeStatus.available}
							onValueChange={(enabled: boolean) => set({ enabled })}
						/>
					</TableRowGroup>

					<TableRadioGroup
						title="Mode"
						defaultValue={settings.mode}
						onChange={(mode: BadgeSettings['mode']) => set({ mode })}
					>
						<TableRadioRow
							label="Variety only"
							subLabel="Rotates through unplayed detectable games for Game Variety."
							value="variety"
						/>
						<TableRadioRow
							label="Game Time only"
							subLabel="Keeps games running in real time for Game Time."
							value="time"
						/>
						<TableRadioRow
							label="Both"
							subLabel="Rotates for Variety while keeping Game Time running."
							value="both"
						/>
					</TableRadioGroup>

					<TableRowGroup title="Targets">
						<TableRow
							label="Variety target"
							subLabel={`${settings.varietyTarget} unique games (${varietyCount} recorded locally)`}
							arrow
							onPress={() =>
								set({
									varietyTarget: nextIn(
										VARIETY_TARGETS,
										settings.varietyTarget,
									),
								})
							}
						/>
						<TableRow
							label="Game Time target"
							subLabel={`${hoursTarget} hour target tier`}
							arrow
							onPress={() =>
								set({
									gameTimeTargetSeconds:
										nextIn(
											HOUR_TARGETS,
											hoursTarget,
										) * 3600,
								})
							}
						/>
						<TableRow
							label="Games at once"
							subLabel={`${settings.gamesAtOnce} game(s). Play time is counted at 1x wall time.`}
							arrow
							onPress={() =>
								set({
									gamesAtOnce:
										settings.gamesAtOnce >= 5
											? 1
											: settings.gamesAtOnce + 1,
								})
							}
						/>
						<TableRow
							label="Rotate variety every"
							subLabel={`${settings.rotateMinutes} minutes`}
							arrow
							onPress={() =>
								set({
									rotateMinutes: nextIn(
										ROTATE_OPTIONS,
										settings.rotateMinutes,
									),
								})
							}
						/>
					</TableRowGroup>

					<TableRowGroup title="Status">
						<TableRow
							label="Desktop identity"
							subLabel={
								nativeStatus.available
									? 'Active (native hook loaded)'
									: `Unavailable: ${nativeStatus.reason ?? 'native component missing'}`
							}
						/>
						<TableRow
							label="Running"
							subLabel={status?.running ? 'Yes' : 'No'}
						/>
						<TableRow
							label="Current game"
							subLabel={status?.gameName ?? 'None'}
						/>
						<TableRow
							label="Variety recorded"
							subLabel={`${varietyCount} games`}
						/>
						<TableRow
							label="Session play time"
							subLabel={formatDuration(status?.secondsEstimate ?? 0)}
						/>
					</TableRowGroup>

					<TableRowGroup title="Required Discord settings">
						<TableRow
							label="Data personalization is ON"
							subLabel="User Settings > Data & Privacy > Use data to personalize my Discord experience. Required for badges."
						/>
						<TableRow
							label="Activity sharing is ON"
							subLabel="User Settings > Activity Privacy > Share your detected activity with others."
						/>
						<TableRow
							label="Status is not Invisible"
							subLabel="Use Online, Idle or Do Not Disturb."
						/>
						<TableRow
							label="NoTrack allows badge tracking"
							subLabel="If you use NoTrack, turn on Allow Badge Tracking and reload Discord."
						/>
					</TableRowGroup>

					<TableRowGroup title="HypeSquad badge">
						<TableRow
							label="Join House of Bravery"
							subLabel="Official Discord endpoint, instant badge."
							arrow
							onPress={() => {
								void claimHypeSquad(1)
							}}
						/>
						<TableRow
							label="Join House of Brilliance"
							arrow
							onPress={() => {
								void claimHypeSquad(2)
							}}
						/>
						<TableRow
							label="Join House of Balance"
							arrow
							onPress={() => {
								void claimHypeSquad(3)
							}}
						/>
					</TableRowGroup>

					<TableRowGroup title="Developer">
						<TableSwitchRow
							label="Debug mode"
							subLabel="Verbose logs and diagnostics below."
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
									: 'No log lines yet. Start badge farming, then refresh diagnostics.'}
							</Text>
						</TableRowGroup>
					)}
				</Stack>
			</ScrollView>
		</Page>
	)
}
