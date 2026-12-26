# Badge Completer (Valenced Native Plugin) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a standalone Valenced Android plugin (`dev.zane.badgecompleter`) that farms Game Variety and Game Time badges through desktop-identity `/science` events and `/activities` play time, plus an instant HypeSquad badge claim.

**Architecture:** Platform-neutral `shared/badges.ts` builds Discord's analytics/activity payloads and a persistent ledger; `shared/badgeEngine.ts` owns timers and the game lifecycle with an injectable host. The Valenced plugin supplies desktop HTTP transport (same technique as Quest Completer v3), auth/session lookups, presence dispatch, and storage. A small Kotlin companion hooks Discord's native UA interceptor and reports over the native bridge.

**Tech Stack:** TypeScript, Bun tests, Valenced plugin CLI + Design UI, Kotlin/Gradle Android plugin with `dexFinder` + Xposed hooks, native bridge.

**Spec:** `docs/superpowers/specs/2026-12-26-valenced-quests-v3-native-badges-design.md`

## Global Constraints

- Plugin id `dev.zane.badgecompleter`, version `1.0.0`, `valenced.api` `>=1 <2`, `discord` `*`.
- Excluded in v1: Streaming badge (needs real Go Live + viewer), synthetic "add hours" `/science` backfill, other badges except HypeSquad.
- Desktop constants identical to Quest Completer v3 (`shared/desktop.ts`): version `1.0.9265`, build `652418`, native `96160`, Electron `42.11.15`, Chrome `148.0.7778.280`.
- Limits: `BADGE_HEARTBEAT_MS = 300000`, `BADGE_ACTIVITY_MS = 1800000`, `BADGE_MAX_DURATION_MS = 2100000`, `BADGE_VARIETY_TOP = 100`, `BADGE_PID = 9480`, `BADGES_MAX_PLAYED = 2000`.
- Default off; user must enable. Show risk warning and required Discord settings checklist. Never auto-enable.
- Desktop spoof only on `/science`, `/activities`, and `/games/detectable` lookup; other requests stay phone.
- No streaming, no S2/VPN code, no tokens persisted. Analytics token stays in memory only.
- GPL-3.0-or-later headers; no heavy local Android builds on this laptop.

## Review Focus

- `/science` returns 401/403 (bad or expired analytics token, wrong account): engine records error, stops sending beats, retries token fetch once next start; never spams.
- Game catalog `/games/detectable` empty or malformed: fall back to `BADGE_FALLBACK_GAMES`; game picker never returns undefined.
- App backgrounded or clock jumps: heartbeat `duration_tracked_ms` clamps to at most 2 intervals; `/activities` duration clamps to `0` or `<= BADGE_MAX_DURATION_MS`; resume stays consistent.
- Native hook unavailable or desktop UA missing: plugin starts, status shows why, Start disabled or errors without posting spoofed requests.
- Stop/unload during in-flight request: generation counter prevents stale replies from marking played or dispatching presence; stop still sends final heartbeat/closed activity best effort and clears presence.

---

### Task 1: Badge payload builders, catalog parser, and ledger

**Files:**
- Create: `shared/badges.ts`
- Test: `tests/badges.test.ts`

**Interfaces:**
- Produces:
  - constants `BADGE_HEARTBEAT_MS`, `BADGE_ACTIVITY_MS`, `BADGE_MAX_DURATION_MS`, `BADGE_VARIETY_TOP`, `BADGE_PID`, `BADGE_FALLBACK_GAMES`
  - `interface BadgeGame { id: string; name: string; exePath: string; distributor: string; sku: string | null; iconHash: string | null }`
  - `parseDetectableGames(raw: unknown): BadgeGame[]` (raw entries have `id`, `name`, `executables`/`executables[].name` or `exePath`, distributor/sku/icon fields; pick a Windows `.exe` path, skip entries without id/name; de-dupe by id)
  - `interface BadgeLedger { version: 1; played: Record<string, { firstAt: number; lastAt: number }>; secondsSession: number }`
  - `parseLedger(raw: unknown): BadgeLedger`, `markPlayed(ledger: BadgeLedger, gameId: string, now: number): BadgeLedger`
  - `pickNextGame(catalog: BadgeGame[], ledger: BadgeLedger, avoidIds?: Set<string>, random?: () => number): BadgeGame | null` (unplayed first; if all played pick from catalog silently; fallback list when catalog empty)
  - `interface BadgeScienceEvent { type: 'launch_game' | 'running_game_heartbeat'; properties: Record<string, unknown> }`
  - `buildLaunchEvent(game: BadgeGame, ctx: DesktopContext, now: number, seq: number): BadgeScienceEvent`
  - `buildHeartbeatEvent(game: BadgeGame, entry: { sessionId: string; startedAt: number; heartbeatAt: number }, initial: boolean, final: boolean, now: number, seq: number, ctx: DesktopContext): BadgeScienceEvent`
  - `buildActivitiesBody(input: { game: BadgeGame; token: string | null; durationSeconds: number; closed: boolean; sessionId: string | null; mediaSessionId?: string | null }): Record<string, unknown>`
- Consumes: `shared/desktop.ts` (`DesktopContext`, `createDesktopContext`, `buildDesktopHeaders`), `shared/types.ts`.

- [ ] **Step 1: Write `tests/badges.test.ts`**
- `parseDetectableGames picks Windows executable paths and skips bad entries` (valid game, entry missing name, duplicate id).
- `pickNextGame prefers games not in the ledger and falls back to the fallback list` (two games, one played; empty catalog returns fallback game).
- `markPlayed is immutable` (original ledger unchanged; played game gets firstAt/lastAt; repeat updates lastAt).
- `buildLaunchEvent matches desktop launch_game fields` (type `launch_game`, `properties.game_id`, `game`, `executable_path`, `game_platform: 'desktop'`, `detection_method: 'verified_game'`, `client_app_state: 'unfocused'`, `launch_signature: ctx.signature`, `event_sequence_number`).
- `buildHeartbeatEvent clamps tracked duration and marks initial/final` (entry.heartbeatAt = now - 20 min -> `duration_tracked_ms` equals `2 * BADGE_HEARTBEAT_MS`; initial true sets initial heartbeat true; final true sets final true; game_session_id matches).
- `buildActivitiesBody clamps duration and includes required fields` (durationSeconds -5 -> 0; 9999999 -> 2100; `duration` in body is clamped; `application_id`, `distributor`, `share_activity: true`, `closed`, `exePath`, `session_id`).
- `parseLedger tolerates garbage and caps played entries at 2000` (null -> empty ledger; >2000 entries keeps newest 2000 by lastAt).

- [ ] **Step 2: Run `bun test tests/badges.test.ts`; fails.**

- [ ] **Step 3: Implement `shared/badges.ts`** using the field shapes from Venus's badge completer (`launch_game`, `running_game_heartbeat`, `/activities`) as summarized in the spec. `buildLaunchEvent`/`buildHeartbeatEvent` include `client_track_timestamp`, `client_heartbeat_session_id: ctx.sessionId`, `event_sequence_number: seq`, `launch_signature: ctx.signature`, `client_app_state: 'unfocused'`, `client_send_timestamp: now`.

- [ ] **Step 4: Run tests and typecheck; pass.**

- [ ] **Step 5: Commit** `git add shared/badges.ts tests/badges.test.ts && git commit -m "feat: badge payload builders, catalog parser and ledger"`.

---

### Task 2: Badge engine state machine

**Files:**
- Create: `shared/badgeEngine.ts`
- Test: `tests/badgeEngine.test.ts`

**Interfaces:**
- Produces:
  - `type BadgeMode = 'variety' | 'time' | 'both'`
  - `interface BadgeSettings { enabled: boolean; mode: BadgeMode; varietyTarget: number; gameTimeTargetSeconds: number; gamesAtOnce: number; rotateMinutes: number; debugMode: boolean }` and `defaultBadgeSettings` (enabled false, mode `'both'`, varietyTarget 100, gameTimeTargetSeconds 5000*3600, gamesAtOnce 1, rotateMinutes 15)
  - `interface BadgeHost { log: EngineLog; notify(message: string, tone?: 'default'|'success'|'critical'): void; getDesktopRest(): RestClient | null; getPhoneRest(): RestClient | null; getSettings(): BadgeSettings; getAnalyticsToken(): Promise<string | null>; getAuthorization(): string | null; getSessionId(): string | null; dispatchPresence(game: BadgeGame | null, slot: number): void; loadCatalog(): Promise<BadgeGame[]>; storage: { get(): Promise<BadgeLedger>; set(ledger: BadgeLedger): Promise<void> } }`
  - `interface BadgeEngineOptions { now?: () => number; setTimer?: (fn: () => void, ms: number) => any; clearTimer?: (id: any) => void; random?: () => number }`
  - `class BadgeEngine { constructor(host: BadgeHost, options?: BadgeEngineOptions); start(): void; stop(): void; getStatus(): { running: boolean; gameName: string | null; varietyCount: number; secondsEstimate: number; lastError: string | null } }`
- Consumes: `shared/badges.ts`, `shared/desktop.ts`, `shared/types.ts` (`RestClient`, `EngineLog`).

- [ ] **Step 1: Write `tests/badgeEngine.test.ts`** with a fake host that records calls (`science`, `activities`, `presence`, `storage`), a manual timer queue (`setTimer` stores `{fn, ms}`; helper `runDue(ms)`), `now` controlled by a variable, and a fake desktop rest returning `{ ok: true, status: 200, body: { token: 'act-1' } }` for `/activities` and `{ ok: true, status: 200, body: {} }` for `/science`; fixed analytics token `'an-1'`.

Tests:
- `start opens one game with presence, launch_game, initial heartbeat and activities`: start -> one presence dispatch with game, two events posted to `/science` (`launch_game`, initial `running_game_heartbeat`), one `/activities` POST, ledger marks the game played.
- `heartbeat timer posts 5 minute running_game_heartbeat and 30 minute activities`: advance 5 min -> one extra `/science` with `duration_tracked_ms` 300000; advance to 30 min -> `/activities` called with duration 1800 and closed false.
- `stop sends final heartbeat, closed activities and clears presence`: stop -> `/science` final event, `/activities` closed true, presence null, running false.
- `variety rotation switches game after rotateMinutes when target not reached`: mode `'variety'`, rotateMinutes 15, advance 15 min -> old game stopped (final), new game opened, ledger has both ids.
- `missing desktop rest or analytics token sets error and posts nothing`: host getDesktopRest null -> start sets lastError and no `/science`; token null -> same.
- `stale generation after stop does not dispatch presence or mark played` (resolve an in-flight `/science` promise after stop and assert no presence/played change).

- [ ] **Step 2: Run `bun test tests/badgeEngine.test.ts`; fails.**

- [ ] **Step 3: Implement `shared/badgeEngine.ts`** with a generation counter, one rotating game (slot 0) plus optional extra game slots up to `gamesAtOnce` for mode time/both (extra games kept running for Game Time; only slot 0 rotates for variety), timers via injected `setTimer`/`clearTimer`, desktop rest for `/science` and `/activities` (POST `{url:'/science', body:{token, events}}` and `{url:'/activities', body:buildActivitiesBody(...)}`), token from `/activities` reply stored per game, sequence counter, ledger persist after changes. Status `secondsEstimate` = accumulated `/activities` duration + live elapsed since last activity tick; clamp durations as in tests. All desktop requests use the desktop rest client; missing client/token -> `lastError` and no requests.

- [ ] **Step 4: Run tests and typecheck; pass.**

- [ ] **Step 5: Commit** `git add shared/badgeEngine.ts tests/badgeEngine.test.ts && git commit -m "feat: badge farming engine with generation-safe timers"`.

---

### Task 3: Valenced Badge Completer runtime and plugin entry

**Files:**
- Create: `plugins/badge-completer/manifest.json`, `plugins/badge-completer/tsconfig.json`, `plugins/badge-completer/js/index.tsx`, `plugins/badge-completer/js/runtime.ts`
- Modify: `scripts/smoke.mjs` (stub native bridge and badge storage)
- Test: typecheck, build, smoke; pure core tested in Tasks 1 and 2.

**Interfaces:**
- Produces in `runtime.ts`:
  - `startBadgeRuntime(api): BadgeEngine`, `stopBadgeRuntime()`, `readBadgeSettings(): BadgeSettings`, `patchBadgeSettings(patch)`, `getBadgeNativeStatus(): { available: boolean; reason: string | null }`, `claimHypeSquad(houseId: 1 | 2 | 3): Promise<{ ok: boolean; status: number }>`
- Consumes: `@valenced/modules/native` (`callNativeMethodSync`), `@valenced/discord/actions` (`ToastActionCreators`), `@valenced/discord/common/flux` (`Dispatcher`), `@valenced/discord/flux` (`getStore`), `@valenced/modules/finders` (`lookupModule`), `@valenced/modules/finders/filters` (`withProps`), `react-native` (`AppState` optional), `@valenced/json-storage` (`getJsonStorage`), `@valenced/plugins/constants` (`pluginStoragePathFor`), `shared/badges.ts`, `shared/badgeEngine.ts`, `shared/desktop.ts`, and Valenced HTTP module `withProps('HTTP')`.

- [ ] **Step 1: Create manifest and tsconfig**

Manifest: `format: 1`, `id: "dev.zane.badgecompleter"`, `name: "Badge Completer"`, description, author `zane (https://github.com/Abu103 "GitHub")`, `version: "1.0.0"`, dependencies `valenced.api: ">=1 <2"`, `discord: "*"`, `dist: { script: "index.js", android: { path: "plugin.jar", class: "dev.zane.badgecompleter.DesktopIdentityPlugin" } }`. `tsconfig.json` extends `../../tsconfig.base.json`.

- [ ] **Step 2: Implement `js/runtime.ts`**

- HTTP module lookup as in Quest Completer runtime.
- Desktop transport: `desktopCtx = createDesktopContext()`; `desktopHttp(method, options)` sets `onRequestCreated` via `applyDesktopRequestHook`, adds headers, uses `buildDesktopHeaders`; `getDesktopRest()` returns desktop client only when native status `'hooked'` from `callNativeMethodSync('dev.zane.badgecompleter.desktopIdentity', [])`.
- Auth helpers (defensive, from Venus patterns): look up auth module with `withProps('getId', 'getSessionId', 'getAnalyticsToken')` (or scan candidates by props); `getAuthorization()` returns token store token (`withProps('getToken')` module's `getToken()`), `getSessionId()` returns auth `getSessionId()`; `getAnalyticsToken()` uses auth `getAnalyticsToken()` when available with matching user, else GET `/users/@me?with_analytics_token=true` through phone rest with `Authorization` header and accept `body.analytics_token` if `body.id` matches current user; cache in memory only.
- `loadCatalog()`: GET `/games/detectable` through phone rest (could use desktop rest; phone is fine), parse with `parseDetectableGames`; if fewer than 10 games return `BADGE_FALLBACK_GAMES`.
- `dispatchPresence(game, slot)`: `Dispatcher.dispatch({ type: 'LOCAL_ACTIVITY_UPDATE', socketId: 'zane-badges' + (slot ? '-' + slot : ''), pid: BADGE_PID + slot, activity: game ? { name: game.name, application_id: game.id, type: 0, timestamps: { start: Date.now() }, flags: 0 } : null })`; on game also try `lookupModule(withProps('fetchApplication'))` and call `fetchApplication(game.id)` catching errors.
- Settings via `api.jsonStorage` (`normalizeBadgeSettings` in runtime or shared; defaults from `defaultBadgeSettings`, coerce numbers/min/max, mode enum); ledger via `getJsonStorage<BadgeLedger>(pluginStoragePathFor('dev.zane.badgecompleter', 'ledger.json'), { default: parseLedger(null), load: true })`.
- Build `BadgeHost` and `new BadgeEngine(host)`; store module-level engine/storage; `claimHypeSquad(houseId)` POST `/hypesquad/online` `{ house_id: houseId }` via phone rest, toast result.

- [ ] **Step 3: Implement `js/index.tsx`**

`export default plugin<{ jsonStorage: BadgeSettings }>({ jsonStorage: { load: true, default: defaultBadgeSettings }, start({ cleanup, jsonStorage, logger, plugin }) { try { const engine = startBadgeRuntime({ jsonStorage, logger }); cleanup(() => stopBadgeRuntime()); if (readBadgeSettings().enabled) engine.start(); logger?.log?.('Badge Completer started') } catch (error) { plugin.reportError(error); stopBadgeRuntime() } }, SettingsComponent })`. SettingsComponent added in Task 5 (temporary placeholder returning null until then, replaced in Task 5).

- [ ] **Step 4: Update `scripts/smoke.mjs`** to evaluate both bundles or a new `scripts/smoke-badge.mjs`; add stubs: `valenced.modules.native.callNativeMethodSync`, `valenced.jsonStorage`, HTTP module, Dispatcher, `getJsonStorage`/plugin constants; start/cleanup runs cleanly.

- [ ] **Step 5: Run `bun run typecheck` (both plugin tsconfigs), `bun run build badge-completer`, smoke; pass. Commit** `git add plugins/badge-completer scripts/smoke.mjs && git commit -m "feat: Valenced Badge Completer plugin runtime"`.

---

### Task 4: Badge native Kotlin companion, Gradle, packaging

**Files:**
- Create: `plugins/badge-completer/src/main/kotlin/dev/zane/badgecompleter/DesktopIdentityPlugin.kt`, `plugins/badge-completer/src/main/AndroidManifest.xml`
- Modify: `scripts/package.mjs` to package both plugins (find `plugins/*/manifest.json`, include `plugin.jar` when built)
- Test: JS smoke, optional Gradle on CI.

**Interfaces:**
- Produces native bridge method `dev.zane.badgecompleter.desktopIdentity` returning `"hooked"` or `"unhooked: <reason>"`; manifest `dist.android.class = dev.zane.badgecompleter.DesktopIdentityPlugin`.

- [ ] **Step 1: Copy DesktopIdentityPlugin.kt** from `plugins/quest-completer/src/main/kotlin/dev/zane/questcompleter/DesktopIdentityPlugin.kt` (Task 8 of Plan 1), change package to `dev.zane.badgecompleter`, `@file:JvmName("DesktopIdentityPlugin")`, native method name `dev.zane.badgecompleter.desktopIdentity`, and constants/file header. Keep the same interceptor find/hook logic (idempotent pass-through before hook).

- [ ] **Step 2: Add `plugins/badge-completer/src/main/AndroidManifest.xml`** (same minimal manifest as quest-completer).

- [ ] **Step 3: Generalize `scripts/package.mjs`** to loop over plugin directories, read each manifest, include `build/js/index.js` and `build/outputs/plugin/plugin.jar` when present, write `dist/pool/<id>@<version>.zip`. Verify `node scripts/package.mjs` creates both zips (JS-only path if Gradle not run) with expected names.

- [ ] **Step 4: Ensure `.github/workflows/native-build.yml` from Plan 1 packages all plugins** (`./gradlew packageAllPlugins`); badge plugin is included automatically by Gradle template once `src/main` exists.

- [ ] **Step 5: Run `bun run build` (all JS), `node scripts/smoke.mjs`, `node scripts/smoke-badge.mjs`, `node scripts/package.mjs`; commit** `git add plugins/badge-completer scripts .github && git commit -m "feat: native desktop identity companion for Badge Completer"`.

---

### Task 5: Badge settings UI and HypeSquad actions

**Files:**
- Modify: `plugins/badge-completer/js/index.tsx`, create `plugins/badge-completer/js/settings.tsx`
- Test: typecheck, build, smoke.

**Interfaces:**
- Consumes: `readBadgeSettings`, `patchBadgeSettings`, `getBadgeEngine`, `getBadgeRuntimeLog`, `getBadgeNativeStatus`, `claimHypeSquad`, `showToast`/`ToastActionCreators`, `Clipboard`.
- Produces: `SettingsComponent` default export used in `index.tsx`.

- [ ] **Step 1: Build `settings.tsx`** using Valenced `Page`, `ScrollView`, `Stack`, `TableRowGroup`, `TableSwitchRow`, `TableRadioGroup`, `TableRadioRow`, `TableRow`, `Text`, `ActionSheet` if needed:
- Critical warning text: fakes desktop game activity; ToS risk; badges sync 12 to 72 h; Data personalization must be on.
- Status group: native desktop identity row (Active / Unavailable reason), running state, current game, games played (ledger count) / variety count, estimated hours this run, last error; tap a row to Refresh.
- Mode radio group: Variety only / Game Time only / Both (default Both); target rows: Variety target (cycle 20/40/60/80/100), Game Time target tier (pick from tiers 1/5/20/75/150/300/500/1000/2000/5000 hours as label), Games at once (1..5), Rotate variety every (10/15/30/60 min). Use simple cycling `TableRow`s or ActionSheets; keep compact.
- Checklist group (manual checks): Data personalization ON, Activity sharing ON, status not Invisible, NoTrack allows badge tracking if present.
- HypeSquad group: three rows "Join House of Bravery/Brilliance/Balance" calling `claimHypeSquad(1|2|3)` and toast; note it uses Discord's official endpoint.
- Developer group: Debug mode switch (gates verbose log lines shown in diagnostics); recent log lines text (last 30).
- Start/stop is the plugin toggle plus a "Pause badge farming" switch mapped to `enabled` (settings.enabled); when toggled while running, runtime must start/stop engine. Add export `syncBadgeEngineWithSettings()` in runtime called from settings setter and `SettingsComponent` effect.

- [ ] **Step 2: Wire SettingsComponent in `index.tsx`.**

- [ ] **Step 3: Run typecheck, build, smoke; pass.**

- [ ] **Step 4: Commit** `git add plugins/badge-completer && git commit -m "feat: Badge Completer settings UI and HypeSquad actions"`.

---

### Task 6: Docs, packaging, publish, device verification checklist

**Files:**
- Modify: `README.md`, `repo.config.json` (description mention both plugins)
- Test: full local commands.

- [ ] **Step 1: README section** for Badge Completer: install URL same repository, plugin id, features/limits (no Streaming, no backfill, HypeSquad included), requirements checklist, device verification steps (install, native row active, start variety for 3 games and see `/science` 200, `/activities` token returned, stop clears presence, profile updates 12-72 h), ToS warning.

- [ ] **Step 2: Run `bun test`, `bun run typecheck`, `bun run build`, `node scripts/smoke.mjs`, `node scripts/smoke-badge.mjs`, `node scripts/package.mjs`; all pass.**

- [ ] **Step 3: Regenerate `index.json`** for both plugin zips with base URL `https://abu103.github.io/valenced-quest-completer/pool`; publish main + gh-pages when both artifacts are built; native zips only after Android build/device check; verify Pages index lists `dev.zane.questcompleter` and `dev.zane.badgecompleter` with matching SHA-256.

- [ ] **Step 4: Commit** `git add README.md repo.config.json && git commit -m "docs: Badge Completer 1.0"`.

---

## Self-review notes

- Spec coverage: `/science` launch/heartbeat + `/activities` + presence + ledger + variety rotation + limits (Tasks 1, 2); desktop identity transport and native hook (Tasks 3, 4); HypeSquad, settings, checklist, diagnostics (Task 5); no streaming/backfill (constraints); packaging/publish/device check (Task 6).
- Type consistency: `BadgeEngine` host methods match runtime Task 3; native method name matches Task 4; manifest id/class match.
- Review Focus tests are in Tasks 1, 2, 3, 5 as noted.
