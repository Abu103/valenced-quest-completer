# Quest Completer 3.0 (Region Catalog + Native Desktop Identity) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a global quest catalog with guided VPN unlock to Quest Completer and make `PLAY_ON_DESKTOP` / non-mobile `PLAY_ACTIVITY` heartbeats work on Valenced Android through a native Kotlin UA-interceptor hook.

**Architecture:** Extend the platform-neutral `shared/` core with catalog parsing, desktop-header building, sealed-payload helpers, and desktop-rest heartbeat routing. The Valenced adapter gets a desktop request path, catalog cache, native bridge status, and UI rows. A small Kotlin plugin component hooks Discord's native UA interceptor with `dexFinder` and reports status over the native bridge.

**Tech Stack:** TypeScript, Bun tests, Valenced plugin CLI, React Native via Valenced Design, Kotlin + Gradle Android plugin (Valenced plugin template), Xposed API + DexKit via Valenced `dexFinder`.

**Spec:** `docs/superpowers/specs/2026-12-26-valenced-quests-v3-native-badges-design.md`

## Global Constraints

- Plugin id `dev.zane.questcompleter`, version `3.0.0`; manifest dependencies `valenced.api` `>=1 <2` and `discord` `*`.
- Heartbeat setting stays stored key `experimentalHeartbeats`, default `false`.
- Desktop constants pinned: version `1.0.9265`, build `652418`, native `96160`, Electron `42.11.15`, Chrome `148.0.7778.280`, osVersion `10.0.26100`, osSdk `26100`, brands `"Not/A)Brand";v="99", "Chromium";v="148"`.
- Mobile activity quests have feature `36` (`MOBILE_ACTIVITY_QUEST`) and use the phone identity, never desktop spoof.
- No client-wide desktop spoof: the native hook only lets requests already carrying the Windows desktop UA pass untouched.
- No automatic VPN/proxy switching, no proxy credentials, no captcha, no stream/achievement/console tasks.
- Catalog TTL 12 hours, 20 s fetch timeout, store only active+upcoming compact rows; failures never throw into the UI.
- Native code is GPL-3.0-or-later, same as the repo.
- No heavy local Android/Gradle builds on this laptop; CI workflow or user build machine does the native package.

## Review Focus

- Catalog API returns malformed JSON, empty body, or times out: UI shows "Catalog unavailable", v2 video flow keeps working, no crash.
- Quest record has a null/empty `trafficMetadataSealed` while `QuestDataUtils` supplies one: enroll falls back to host payload; claim 400 retries once with `{}`.
- Native hook cannot find the interceptor or obfuscated OkHttp methods: plugin still starts, video works, heartbeat setting disabled and status says why.
- VPN region changes mid-use: each action uses the current quest record's sealed blob; 400/403/429 backs off and logs instead of reusing stale payloads.
- Odd catalog data: region code `UK`, include+exclude both set, missing region entry, replacement id, quest with no `expires_at`: displayed safely, no-expiry never treated as expired.

---

### Task 1: Preserve sealed metadata, features, and REST quest-list metadata

**Files:**
- Modify: `shared/types.ts`
- Modify: `shared/quests.ts`
- Test: `tests/shared.test.ts`

**Interfaces:**
- Consumes: existing `normalizeQuest`, `fetchQuests`, `RestClient`.
- Produces:
  - `Quest.trafficMetadataSealed: string | null`, `Quest.features: number[]`
  - `interface RestQuestList { quests: Quest[]; excludedQuestIds: string[]; accessSuspendedUntil: string | null; enrollmentBlockedUntil: string | null; source: 'store' | 'rest' }`
  - `fetchQuestsWithMeta(rest: RestClient | null, store: QuestStoreShape | null, log?: EngineLog): Promise<RestQuestList>`
  - `fetchQuests` keeps returning `Quest[]` by delegating to `fetchQuestsWithMeta`.

- [ ] **Step 1: Write failing tests in `tests/shared.test.ts`**

```ts
it('preserves trafficMetadataSealed and features', () => {
	const quest = normalizeQuest({
		id: 'q1',
		config: { features: [15, 36], taskConfigV2: { tasks: {} } },
		trafficMetadataSealed: 'sealed-abc',
	})!
	expect(quest.trafficMetadataSealed).toBe('sealed-abc')
	expect(quest.features).toEqual([15, 36])
})

it('reads REST fallback gates and excluded ids when the store is empty', async () => {
	const rest: RestClient = {
		get: async () => ({
			ok: true,
			status: 200,
			body: {
				quests: [{ id: 'q2', config: { taskConfigV2: { tasks: {} } } }],
				excluded_quests: ['ex1', { id: 'ex2' }],
				quest_access_suspended_until: '2027-01-01T00:00:00Z',
				quest_enrollment_blocked_until: '2026-12-27T00:00:00Z',
			},
		}),
		post: async () => ({ ok: true, status: 200, body: {} }),
	}
	const meta = await fetchQuestsWithMeta(rest, { quests: new Map() }, new DebugLog())
	expect(meta.source).toBe('rest')
	expect(meta.quests.map(q => q.id)).toEqual(['q2'])
	expect(meta.excludedQuestIds).toEqual(['ex1', 'ex2'])
	expect(meta.accessSuspendedUntil).toBe('2027-01-01T00:00:00Z')
	expect(meta.enrollmentBlockedUntil).toBe('2026-12-27T00:00:00Z')
})
```

Import `fetchQuestsWithMeta` in the test file.

- [ ] **Step 2: Run `bun test` and confirm the new tests fail** (missing fields/function).

- [ ] **Step 3: Implement in `shared/types.ts` and `shared/quests.ts`**

`Quest` gains `trafficMetadataSealed: string | null` and `features: number[]`. In `normalizeQuest`:
`trafficMetadataSealed: pick(raw, 'trafficMetadataSealed', 'traffic_metadata_sealed') ?? null`, `features: Array.isArray(config.features) ? config.features.filter((n: unknown): n is number => typeof n === 'number') : []`.

Add `RestQuestList`. In `restGetQuests`, parse `body.quests` AND the top-level fields `excluded_quests ?? excludedQuests`, `quest_access_suspended_until ?? questAccessSuspendedUntil`, `quest_enrollment_blocked_until ?? enrollmentBlockedUntil`. Excluded entries may be strings or `{ id }`. `fetchQuestsWithMeta`: store result returns `source: 'store'` with empty lists and null dates; REST `/quests/@me` then `/quests/user` returns `source: 'rest'`; failure returns empty quests, empty lists, nulls, `source: 'rest'`.

- [ ] **Step 4: Run `bun test` and `bun run typecheck`; both pass.**

- [ ] **Step 5: Commit** `git add shared/types.ts shared/quests.ts tests/shared.test.ts && git commit -m "feat: preserve quest sealed metadata, features and REST gates"`.

---

### Task 2: Quest-specific enroll/claim payloads and claim fallback

**Files:**
- Modify: `shared/types.ts`, `shared/quests.ts`, `shared/engine.ts`
- Test: `tests/shared.test.ts`

**Interfaces:**
- Produces:
  - `buildEnrollPayload(quest: Quest, hostPayload?: Record<string, unknown>): Record<string, unknown>`
  - `buildClaimPayload(quest: Quest, hostPayload?: Record<string, unknown>): Record<string, unknown>`
  - `claimQuest(rest, questId, log?, payload?: Record<string, unknown>): Promise<QuestResponse>`
  - `EngineHost.getEnrollPayload?(questId: string, quest: Quest): Record<string, unknown> | undefined`
  - `EngineHost.getClaimPayload?(questId: string, quest: Quest): Record<string, unknown> | undefined`
- Consumes: `defaultEnrollPayload`, `QUEST_HOME_MOBILE`, `claimQuest`, `doEnroll`, `doClaim`.

- [ ] **Step 1: Write failing tests**

```ts
it('prefers the quest sealed blob over host enrollment payload', () => {
	const quest = normalizeQuest({
		id: 'q1',
		trafficMetadataSealed: 'quest-seal',
		config: { taskConfigV2: { tasks: {} } },
	})!
	const body = buildEnrollPayload(quest, {
		location: 12,
		metadata_sealed: 'host-meta',
		traffic_metadata_sealed: 'host-traffic',
	})
	expect(body.location).toBe(12)
	expect(body.traffic_metadata_sealed).toBe('quest-seal')
	expect(body.metadata_sealed).toBe('host-meta')
	expect(buildClaimPayload(quest)).toEqual({
		platform: 0,
		location: 12,
		is_targeted: false,
		metadata_sealed: null,
		traffic_metadata_sealed: 'quest-seal',
	})
})

it('retries claim with an empty body when the extended body gets HTTP 400', async () => {
	const calls: Array<{ url: string; body: unknown }> = []
	const rest: RestClient = {
		get: async () => ({ ok: true, status: 200, body: [] }),
		post: async options => {
			calls.push({ url: options.url, body: options.body })
			if (calls.length === 1) return { ok: false, status: 400, body: {} }
			return { ok: true, status: 200, body: {} }
		},
	}
	const result = await claimQuest(rest, 'q1', undefined, buildClaimPayload({ trafficMetadataSealed: 's' } as any))
	expect(result.ok).toBe(true)
	expect(calls.map(c => c.body)).toEqual([buildClaimPayload({ trafficMetadataSealed: 's' } as any), {}])
})
```

- [ ] **Step 2: Run `bun test` and confirm missing exports fail.**

- [ ] **Step 3: Implement**

In `shared/quests.ts`, export both payload builders as specified. `claimQuest` takes optional `payload`; primary call uses `payload ?? {}`; if primary status is `400` and payload has keys, retry `/claim-reward` with `{}` once; on `404` still try legacy `/claim` (with the same payload for legacy? use `{}` for legacy).

In `shared/engine.ts`: `doEnroll` calls `this.host.getEnrollPayload?.(quest.id, quest)` and passes `buildEnrollPayload(quest, payload)`; `doClaim` builds `buildClaimPayload(quest, this.host.getClaimPayload?.(quest.id, quest))` and passes it to `claimQuest`.

- [ ] **Step 4: Run `bun test` and `bun run typecheck`; pass.**

- [ ] **Step 5: Commit** `git add shared tests && git commit -m "feat: use quest sealed blob for enroll and claim"`.

---

### Task 3: Catalog parser, region matching, and filters

**Files:**
- Create: `shared/catalog.ts`
- Test: `tests/catalog.test.ts`

**Interfaces:**
- Produces:
  - `interface RegionInfo { known: boolean; isGlobal: boolean; include: string[]; exclude: string[]; ageGate: boolean; replacementId: string | null }`
  - `interface CatalogQuestRow { id; name; reward: QuestReward; rewardText: string; tasks: string[]; taskKind: 'video'|'play'|'activity'|'other'|null; taskTarget: number | null; startsAt: string | null; expiresAt: string | null; active: boolean; upcoming: boolean; expired: boolean; region: RegionInfo; ageGate: boolean; replacementId: string | null }`
  - `interface CatalogSnapshot { fetchedAt: number; rows: CatalogQuestRow[] }`
  - `parseCatalog(rawQuests: unknown, rawRegions: unknown, now: number): CatalogQuestRow[]`
  - `compactCatalog(rows: CatalogQuestRow[], now: number): CatalogQuestRow[]`
  - `isCatalogFresh(snapshot: CatalogSnapshot, now: number, force: boolean): boolean` (fresh when `!force && rows.length > 0 && now - fetchedAt < 12*3600*1000`)
  - `matchesCountry(region: RegionInfo, country: string | null): boolean` (true when country null; global; or in include and not exclude; unknown region returns true only when no include/exclude)
  - `regionSummary(region: RegionInfo): string` (`"Global"`, `"US, CA"`, `"Not US"`, `"Unknown region"`)
  - `filterCatalogRows(rows, filters: { query?: string; region?: 'all'|'global'|'restricted'; country?: string | null; task?: 'all'|'video'|'play'|'activity'|'other'; reward?: RewardFilter }): CatalogQuestRow[]`
- Consumes: `normalizeQuest`, `chooseTask`, `rewardLabel`, `rewardMatchesFilter`.

- [ ] **Step 1: Write `tests/catalog.test.ts`**

Fixtures: raw snake_case catalog quest `{ id: 'q1', config: { starts_at, expires_at, messages: { quest_name }, task_config_v2: { tasks: { WATCH_VIDEO_ON_MOBILE: { type, target: 60 } } }, rewards_config: { rewards: [{ orbQuantity: 20, messages: { name: 'Orbs' } }] } } }`. Raw regions `{ quests: [{ id: 'q1', is_global: false, show_age_gate: false, regions: { include: ['US'], exclude: [] } }, { id: 'q2', is_global: true, show_age_gate: true, regions: { include: [], exclude: [] } }] }`.

Tests to write:
- `parseCatalog marks active, upcoming, expired and attaches region info` (expired row has `expired: true`; upcoming has `startsAt` future; missing region row has `region.known === false`).
- `matchesCountry follows include, exclude, global and unknown` (`US` true for include US; `IN` false; exclude wins; global true).
- `compactCatalog drops expired rows and keeps active plus upcoming`.
- `filterCatalogRows filters by query, task, region and reward` (a mobile video orb quest matches task `video`, reward `currency`).
- `regionSummary labels UK lists and unknown`.
- `isCatalogFresh respects 12 hour TTL and force`.

- [ ] **Step 2: Run `bun test tests/catalog.test.ts`; fails to import.**

- [ ] **Step 3: Implement `shared/catalog.ts`** using the interfaces above. `parseCatalog`: build region map keyed by id (raw entries may be `regions.include/exclude` arrays or missing); for each raw quest call `normalizeQuest`; skip null; compute `taskKind` with `chooseTask(quest, true)?.kind ?? 'other'`; `taskTarget` from the chosen task's target; `tasks = Object.keys(quest.tasks)`; compute active/upcoming/expired via `Date.parse` with missing expiry never expired; `region` default `{ known: false, isGlobal: false, include: [], exclude: [], ageGate: false, replacementId: null }`; `ageGate = region.ageGate`; `replacementId = region.replacementId`.

- [ ] **Step 4: Run tests and typecheck; pass.**

- [ ] **Step 5: Commit** `git add shared/catalog.ts tests/catalog.test.ts && git commit -m "feat: parse and filter global quest catalog"`.

---

### Task 4: Desktop identity header builder and request hook helper

**Files:**
- Create: `shared/desktop.ts`
- Test: `tests/desktop.test.ts`

**Interfaces:**
- Produces:
  - `DESKTOP_UA_PREFIX`, `DESKTOP_UA`, `DESKTOP_VERSION`, `DESKTOP_BUILD`, `DESKTOP_NATIVE`
  - `interface DesktopContext { launchId: string; signature: string; sessionId: string; sessionAt: number; locale: string }`
  - `createDesktopContext(now?: number, locale?: string, random?: () => number): DesktopContext`
  - `rotateDesktopSession(ctx: DesktopContext, now: number): DesktopContext`
  - `buildDesktopHeaders(ctx: DesktopContext, method: 'get' | 'post'): Record<string, string>`
  - `applyDesktopRequestHook(request: { set?: (...args: any[]) => any; headers?: Record<string, string> }, ctx: DesktopContext, method: 'get' | 'post'): void`
  - `isDesktopUserAgent(ua: string | null | undefined): boolean`
- Consumes: nothing.

- [ ] **Step 1: Write `tests/desktop.test.ts`**

Tests:
- `buildDesktopHeaders returns Windows UA and decodable super properties` (decode `X-Super-Properties` with `Buffer.from(..., 'base64').toString('utf8')`; assert `os: 'Windows'`, `browser: 'Discord Client'`, `has_client_mods: false`, `client_version: '1.0.9265'`, `browser_version: '42.11.15'`, `client_build_number: 652418`, `native_build_number: 96160`, `launch_signature: ctx.signature`; UA includes `discord/1.0.9265`, `Electron/42.11.15`, `Chrome/148.0.7778.280`).
- `POST headers add Origin, Referer and fetch hints while GET does not` (`Origin: https://discord.com`, `Referer: https://discord.com/channels/@me`, `Sec-Fetch-Mode: cors`; GET has neither Origin nor Referer).
- `createDesktopContext clears client-mod signature bits and rotateDesktopSession rolls after 30 minutes` (signature is a uuid; rotating at +29 min returns same object values; at +30 min returns new sessionId and sessionAt).
- `applyDesktopRequestHook overrides phone headers and drops phone-only headers` (fake request records set calls; setting `{'User-Agent':'Discord-Android/x','X-Super-Properties':'bad','x-installation-id':'id','x-fingerprint':'fp'}` results in desktop UA, desktop properties, and neither phone-only key).
- `isDesktopUserAgent only accepts the desktop prefix`.

- [ ] **Step 2: Run `bun test tests/desktop.test.ts`; fails.**

- [ ] **Step 3: Implement `shared/desktop.ts`** with the constants from Global Constraints. Implement pure-JS base64 of UTF-8 bytes (no `btoa` dependency; Hermes safe). `createDesktopContext` builds UUID v4-style strings from `random` (default `Math.random`), clears `[119,108,100,91,84,75,61,55,48,38,24,11]` bits from launch signature digits, locale default `'en-US'`, `sessionAt = now`. Headers include `X-Super-Properties`, `User-Agent`, `Accept-Language`, `sec-ch-ua-platform: "Windows"`, `sec-ch-ua`, `sec-ch-ua-mobile: "?0"`, `Accept: */*`, `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: cors`, `Sec-Fetch-Dest: empty`; POST also `Origin`, `Referer`. `applyDesktopRequestHook` wraps `request.set` to rewrite names case-insensitively like Venus: `x-super-properties` -> desktop props, `user-agent` -> desktop UA, `accept-language` -> ctx.locale, drop `x-installation-id` / `x-fingerprint`; support both `set(object)` and `set(name, original)`; then set desktop headers. If `set` is missing, copy headers into `request.headers`.

- [ ] **Step 4: Run tests and typecheck; pass.**

- [ ] **Step 5: Commit** `git add shared/desktop.ts tests/desktop.test.ts && git commit -m "feat: desktop identity header builder for Android heartbeats"`.

---

### Task 5: Engine desktop-rest heartbeat routing

**Files:**
- Modify: `shared/types.ts`, `shared/engine.ts`
- Test: `tests/shared.test.ts`

**Interfaces:**
- Produces:
  - `EngineHost.getDesktopRest?(): RestClient | null`
  - `EngineHost.refreshQuests?(force?: boolean): void`
  - `isMobileActivityQuest(quest: Quest): boolean` (in `shared/quests.ts`, `quest.features.includes(36)`)
- Consumes: existing `sendHeartbeat`, `resolveExecutablePath`, `chooseTask`, `runHeartbeatQuest`, `scanInner`, `runScanNow`.

- [ ] **Step 1: Write failing tests**

```ts
it('sends play heartbeats through the desktop rest client', async () => {
	const raw = rawQuest({
		id: 'play1',
		config: { taskConfigV2: { tasks: { PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 60, applications: [{ id: '123456' }] } } } },
	})
	const { calls, engine } = setup([raw], { settings: { experimentalHeartbeats: true, autoComplete: true }, reply: ... })
	// setup must accept desktopReply/getDesktopRest injectable; add makeHost option desktop: true
	// expected: first POST /quests/play1/heartbeat goes through desktop calls, body { terminal: false, application_id: '123456' }
})

it('uses the phone rest for mobile activity quests', async () => {
	// quest features: [36], task PLAY_ACTIVITY, applications [{id:'456'}] -> heartbeat via phone calls, not desktop calls
})

it('skips heartbeat-only quests when desktop identity is unavailable', async () => {
	// host.getDesktopRest returns null, quest has only PLAY_ON_DESKTOP -> no enroll, listQuestsForDisplay state unsupported
})

it('runScanNow forces a quest list refresh', () => {
	// host.refreshQuests spy called with true
})
```

Extend `setup()` in the test file to accept `desktopReply` and `desktopAvailable` (default false for old tests; create a desktop RestClient that records into `desktopCalls` and returns `desktopReply`).

- [ ] **Step 2: Run `bun test`; fails.**

- [ ] **Step 3: Implement**

Add `getDesktopRest` and `refreshQuests(force?)` to `EngineHost`; add `isMobileActivityQuest` to `shared/quests.ts`. In `scanInner`/`listQuestsForDisplay`, compute `const desktopAvailable = !!this.host.getDesktopRest?.()`; pass effective heartbeat flag `settings.experimentalHeartbeats && (desktopAvailable || isMobileActivityQuest(quest))` when calling `chooseTask` for a specific quest (for `usable` filters and `chooseTask` calls; video-only quests unaffected). In `runHeartbeatQuest`: choose rest once: `const desktopNeeded = !isMobileActivityQuest(quest); const rest = desktopNeeded ? this.host.getDesktopRest?.() ?? null : this.host.getRest(); if (!rest) { skipUntil.set(id, +REFUSED_BACKOFF_MS); lastError = 'Desktop identity unavailable'; log.warn; return false }`; use that rest for `resolveExecutablePath` (when kind play) and `sendHeartbeat` including terminal beat (store the rest on `RunningQuest` or recompute in `sendTerminalBeat`); pass `rest` to both. `runScanNow` calls `this.host.refreshQuests?.(true)`.

- [ ] **Step 4: Run `bun test` and `bun run typecheck`; pass (existing tests must still pass).**

- [ ] **Step 5: Commit** `git add shared tests && git commit -m "feat: route desktop heartbeats through desktop identity transport"`.

---

### Task 6: Valenced runtime desktop transport, native status, catalog fetch/cache

**Files:**
- Create: `plugins/quest-completer/js/catalog.ts`
- Modify: `plugins/quest-completer/js/runtime.ts`
- Test: pure helpers covered in `tests/catalog.test.ts` / `tests/desktop.test.ts`; runtime verified by typecheck, bundle build, smoke.

**Interfaces:**
- Produces in `runtime.ts`:
  - `getNativeDesktopStatus(): { available: boolean; reason: string | null }`
  - `getEnrollPayload(questId: string, quest: Quest): Record<string, unknown>` (existing `getEnrollPayload(questId)` keeps QuestDataUtils logic; engine merges quest sealed blob)
  - host `getDesktopRest`, `refreshQuests(force?: boolean)`
- Produces in `js/catalog.ts`:
  - `loadCatalog(force: boolean, now?: number): Promise<{ rows: CatalogQuestRow[]; updatedAt: number | null; error: string | null }>`
  - `fetchCatalogJson(url: string): Promise<unknown>`
- Consumes: `@valenced/modules/native` `callNativeMethodSync`, `getJsonStorage` from `@valenced/json-storage`, `pluginStoragePathFor` from `@valenced/plugins/constants`, `shared/desktop.ts`, `shared/catalog.ts`.

- [ ] **Step 1: Update the smoke stub first (`scripts/smoke.mjs`)** so it fails before runtime changes: add `valenced.modules.native = { callNativeMethodSync: () => 'unhooked: test stub', getBridgeInfo: () => ({ name: 'stub', version: 1 }) }` and `valenced.externals`/storage stubs needed if imported. Run `node scripts/smoke.mjs` after build later.

- [ ] **Step 2: Implement `plugins/quest-completer/js/catalog.ts`**

Use `getJsonStorage<CatalogSnapshot>(pluginStoragePathFor('dev.zane.questcompleter', 'catalog.json'), { default: { fetchedAt: 0, rows: [] }, load: true })`. `fetchCatalogJson(url)`: `AbortController` timeout 20 000 ms, `fetch(url, { headers: { Accept: 'application/json' }, credentials: 'omit' })`, throw on non-2xx; if `typeof fetch !== 'function'` fall back to the runtime HTTP module absolute GET. `loadCatalog(force, now = Date.now())`: await storage.get(); if `isCatalogFresh(snapshot, now, force)` return cached rows; otherwise fetch `https://api.discordquest.com/api/quests` and `/api/regions` in parallel, `parseCatalog(quests, regions, now)`, `compactCatalog`, save `{ fetchedAt: now, rows }` via `storage.set(snapshot, true)`, return rows; on error return previous cached rows with `error` message and previous updatedAt.

- [ ] **Step 3: Implement desktop transport in `runtime.ts`**

Import `callNativeMethodSync` from `@valenced/modules/native`, desktop helpers. Module-level `let desktopCtx = createDesktopContext()`; `let nativeStatus: { available: boolean; reason: string | null } = { available: false, reason: 'not checked' }`. `refreshNativeStatus()`: try `const reply = String(callNativeMethodSync('dev.zane.questcompleter.desktopIdentity', []))`; `"hooked"` -> available true; any other string -> unavailable with reply; catch -> unavailable `'native component not loaded'`. Call once in `startRuntime` and expose `getNativeDesktopStatus()`.

`desktopHttp(method, options)`: `const http = findRestNow(); if (!http) throw new Error(...)`; `desktopCtx = rotateDesktopSession(desktopCtx, Date.now())`; const request: any = `{ url: options.url }`; add `body`/`query`; `request.onRequestCreated = (r: any) => applyDesktopRequestHook(r, desktopCtx, method)`; also set `request.headers = buildDesktopHeaders(desktopCtx, method)` as fallback; call `method === 'get' ? http.get(request) : http.post(request)`. Note: `HttpModule` types in runtime must be widened to accept these extra fields (use `Record<string, unknown>` or `any` for request options).

`getDesktopRest()`: if `!nativeStatus.available` refreshNativeStatus once; if still unavailable return null; else return `{ get: o => desktopHttp('get', o), post: o => desktopHttp('post', o) }`. Host adds `getDesktopRest`, `getEnrollPayload`, `refreshQuests: force => refreshStoreQuests(!!force)`, `getClaimPayload: () => ({})` (engine fills sealed blob).

- [ ] **Step 4: Run `bun run typecheck`, `bun run build quest-completer`, `node scripts/smoke.mjs`; all pass.**

- [ ] **Step 5: Commit** `git add plugins/quest-completer/js scripts/smoke.mjs && git commit -m "feat: desktop request transport, native status and catalog cache"`.

---

### Task 7: Settings UI for All Quests, guided VPN unlock, and desktop identity status

**Files:**
- Modify: `plugins/quest-completer/js/settings.tsx`
- Test: pure filtering tested in catalog tests; UI verified by typecheck, build, smoke.

**Interfaces:**
- Consumes: `loadCatalog`, `getNativeDesktopStatus`, `filterCatalogRows`, `regionSummary`, `matchesCountry`, `CatalogQuestRow`, existing quest action sheet, `openQuestActions`, `Clipboard`, `showToast`.
- Produces: `CatalogQuestSheet({ row }: { row: CatalogQuestRow })` exported for the lazy ActionSheet; no storage schema changes.

- [ ] **Step 1: Add UI state in `SettingsComponent`**: `catalogRows`, `catalogUpdatedAt`, `catalogError`, `catalogLoading`, `regionFilter` (`'all'|'global'|'restricted'`), `taskFilter` (`'all'|'video'|'play'|'activity'|'other'`), `catalogReward` (`'any'|'currency'|'avatar_decoration'|'nitro'|'game_item'`), `countryFilter` (`string | null`, default null), `catalogLoaded`. On mount `useEffect(() => { void refreshCatalog(false) }, [])`.

- [ ] **Step 2: Add rows/groups**:
- In Automation: change heartbeat switch label to "Play and activity heartbeats (desktop identity)" and `subLabel` to include native status; `disabled={!nativeStatus.available}`; keep `value={settings.experimentalHeartbeats}` and same setter key.
- In Status: add `TableRow label="Desktop identity" subLabel={nativeStatus.available ? 'Active (native hook loaded)' : \`Unavailable: ${nativeStatus.reason ?? 'native component missing'}\`}`.
- New `TableRowGroup title="All Quests"` description "Catalog from discordquest.com. Region-locked quests need a VPN in a listed country.": rows "Refresh catalog" (force load), "Region filter" cycles all/global/restricted, "Task filter" cycles all/video/play/activity/other, "Country filter" cycles `Any country` -> each country code found across active rows (sorted), "Catalog updated" formatted time or error.
- Render filtered rows (limit display to active+upcoming rows; filter via `filterCatalogRows(catalogRows, { region: regionFilter, task: taskFilter, reward: catalogReward, country: countryFilter })`). For each row find local `QuestDisplayRow` by id in `quests`; label `${row.name}${local ? ' (in your Quests tab)' : row.expired ? ' (expired)' : row.upcoming ? ' (upcoming)' : ' (locked)'}`; subLabel `${row.rewardText} • ${row.taskKind ?? 'task'} • ${row.expiresAt ? 'ends ' + row.expiresAt.slice(0, 10) : 'no end date'} • ${regionSummary(row.region)}`; onPress: if local -> `openQuestActions(local)`, else -> `openCatalogQuestSheet(row)`.
- `openCatalogQuestSheet(row)`: `ActionSheetActionCreators.openLazy(Promise.resolve({ default: CatalogQuestSheet }), 'QUEST_COMPLETER_CATALOG_ACTIONS', { row })`; sheet shows title, details; when not local and active: row "How to unlock" whose `onPress` closes and shows `ToastActionCreators`? Simpler sheet renders a static `Details`/text block with instructions: if `row.region.known === false` text "Region not listed. Try connecting a VPN to another country and Scan now."; if `row.region.isGlobal` text "Global quest. Make sure it is finished/visible, then Scan now."; else `Connect a VPN to one of: ${row.region.include.join(', ') || 'the excluded list does not apply'}. Keep it connected while enrolling and completing. Then open Automations > Run a scan now.` plus warning "Changing regions often can be a signal; keep one region per session." Row "Copy quest ID" copies id via Clipboard and toast; sheet only offers actions when local (already handled by `openQuestActions`).

- [ ] **Step 3: Run `bun run typecheck`, `bun run build quest-completer`, `node scripts/smoke.mjs`; pass.**

- [ ] **Step 4: Commit** `git add plugins/quest-completer/js/settings.tsx && git commit -m "feat: All Quests catalog UI with guided VPN unlock"`.

---

### Task 8: Native Kotlin companion, Gradle build, manifest and packaging

**Files:**
- Create: `plugins/quest-completer/src/main/kotlin/dev/zane/questcompleter/DesktopIdentityPlugin.kt`, `plugins/quest-completer/src/main/AndroidManifest.xml`
- Create (copied from Valenced plugin template): `settings.gradle.kts`, `build.gradle.kts`, `gradle.properties`, `gradle/libs.versions.toml`, `gradle/wrapper/*`, `gradlew`, `gradlew.bat`
- Create: `.github/workflows/native-build.yml`
- Modify: `plugins/quest-completer/manifest.json`, `scripts/package.mjs`, `README.md`
- Test: `bun run typecheck`, `node scripts/smoke.mjs`, optional Gradle build on CI/device.

**Interfaces:**
- Produces native bridge method `dev.zane.questcompleter.desktopIdentity` returning `"hooked"` or `"unhooked: <reason>"`; manifest `version: "3.0.0"`, `dist.android = { path: "plugin.jar", class: "dev.zane.questcompleter.DesktopIdentityPlugin" }`.

- [ ] **Step 1: Copy Gradle scaffolding** from `C:\Windows\Temp\opencode\vpt` (Valenced plugin template) into the repo root; keep template `build.gradle.kts`, `settings.gradle.kts` (they auto-include `plugins/*/src/main`), `gradle/libs.versions.toml`, wrapper, `gradle.properties`; copy template's minimal `AndroidManifest.xml` into `plugins/quest-completer/src/main/AndroidManifest.xml`.

- [ ] **Step 2: Write `DesktopIdentityPlugin.kt`**

```kotlin
@file:JvmName("DesktopIdentityPlugin")
package dev.zane.questcompleter

import app.valenced.plugins.plugin
import app.valenced.xposed.api.dexFinder // verify import in Valenced API; plugin scope exposes dexFinder too
import app.valenced.xposed.api.registerNativeMethod
// ...
```

Start: find `intercept` via `dexFinder.findMethod { matcher { usingStrings("User-Agent", "Discord-Android/"); paramTypes("Lokhttp3/Interceptor\$Chain;"); returnType("Lokhttp3/Response;") } }`; if null try class name fallback `com.discord.client_info.ClientUserAgent$DiscordUserAgentInterceptor` method `intercept` with `Class.forName("okhttp3.Interceptor\$Chain")`. Resolve Request/Chain methods once: Request class = parameter type of `proceed`? Resolve by reflection with candidate names plus method-signature scan: find Chain getter with no params returning Request; Chain `proceed` one param of Request returning Response; Request header getter one String param returning String. Hook method with `before { ... }`: get chain = args[0]; request = chainGetter.invoke(chain); ua = headerGetter.invoke(request, "User-Agent") as? String; if ua != null && ua.startsWith("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/") { result = proceed.invoke(chain, request) }`. Catch all; on failure store `reason`. Register native method returning `"hooked"` or `"unhooked: $reason"`. Stop: unhook handle (`hook?.unhook()`), unregister native method if needed.

- [ ] **Step 3: Update manifest.json and `scripts/package.mjs`**: version `3.0.0`; add `dist.android`; package script includes `plugins/quest-completer/build/outputs/plugin/plugin.jar` as `plugin.jar` if present; if absent, log warning and package JS-only (keep existing zip tests working). Update artifact expectation: `dist/pool/dev.zane.questcompleter@3.0.0.zip`.

- [ ] **Step 4: Add `.github/workflows/native-build.yml`**: `workflow_dispatch`; ubuntu-latest; checkout; setup-java 25; setup-android; run `./gradlew packageAllPlugins` with env `GITHUB_ACTOR` and `GITHUB_TOKEN: ${{ secrets.READ_PACKAGES_TOKEN }}`; upload `build/dist/*.zip`. Do not run local Gradle on the laptop.

- [ ] **Step 5: Run `bun run typecheck`, `bun run build quest-completer`, `node scripts/smoke.mjs`, `node scripts/package.mjs` (JS-only path) and confirm zip builds; report native build as not run locally if no Android SDK.**

- [ ] **Step 6: Commit** `git add . && git commit -m "feat: native desktop identity companion for Valenced"`.

---

### Task 9: Release 3.0.0, docs, and verification checklist

**Files:**
- Modify: `README.md`, `plugins/quest-completer/manifest.json`, `docs/research-2026-12-26-regions-play-badges.md` only if facts changed
- Test: full local commands.

- [ ] **Step 1: Update README** with v3 features, Android build requirements, CI secret `READ_PACKAGES_TOKEN`, native device verification steps (install on Valenced, Desktop identity row Active, test PLAY_ON_DESKTOP heartbeat returns progress not 401, claim succeeds, logcat hook result), and limits (stream/achievements not included, VPN risk).

- [ ] **Step 2: Run full local verification**:
  `bun test` (all pass), `bun run typecheck` (0 errors), `bun run build quest-completer`, `node scripts/smoke.mjs`, `node scripts/package.mjs`; record output.

- [ ] **Step 3: Regenerate repository index** for `dist/pool` with base URL `https://abu103.github.io/valenced-quest-completer/pool` to `dist/repo/index.json`; verify SHA-256 and Pages URL after publish; publish main + gh-pages using the existing pattern. Native ZIP publication waits for the Android build artifact; do not claim native works until device check passes.

- [ ] **Step 4: Commit** `git add README.md && git commit -m "docs: Quest Completer 3.0"`.

---

## Self-review notes

- Spec coverage: sealed metadata/claim/gates (Tasks 1, 2); catalog + guided VPN UI/cache (Tasks 3, 6, 7); desktop headers + native hook + heartbeat routing (Tasks 4, 5, 6, 8); packaging/CI (Task 8); release/device verification (Task 9). Non-goals stay excluded.
- Type consistency: `CatalogQuestRow` fields used by `filterCatalogRows` and UI match Task 3; `getDesktopRest` and `refreshQuests(force?)` defined in Task 5 and implemented in Task 6; native method name matches Task 6 and Task 8.
- Review Focus tests are placed in Tasks 1, 2, 3, 5, 6, 7 as noted.
