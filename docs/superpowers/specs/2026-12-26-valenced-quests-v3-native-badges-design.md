# Design: Quest Completer 3.0 (regions), native desktop identity, Badge Completer

Date: 2026-12-26
Status: awaiting user approval
Repo: `D:\v-coded\design\valenced-quest-completer` (`https://github.com/Abu103/valenced-quest-completer`)

## Intent and why

Quest Completer v2 handles video quests on Valenced Android. Research (see `docs/research-2026-12-26-regions-play-badges.md`) found three missing capabilities the user wants:

1. **Region discovery**: Discord hides quests by request country. Users only ever see their own region's quests. They want to see every active quest, its regions, and a guided way to reach region-locked ones on Valenced.
2. **Play time / activity**: `PLAY_ON_DESKTOP` and non-mobile `PLAY_ACTIVITY` need Windows desktop identity on the wire. Venus Patches proves this works on Android with a JS header rewrite plus one native hook. The user chose JS + a native Kotlin companion.
3. **Badges**: a separate Valenced native plugin for Discord activity badges (Game Time, Game Variety, HypeSquad), sharing the native desktop-identity hook.

The user picked these approaches from the brainstorm:
- Region quests: catalog browser + guided VPN scan (not automatic proxy sweep).
- Play time on Valenced: JS + native Kotlin companion (not JS-only).
- Badges: separate Valenced native plugin (not desktop-only).

## Goals

- Show every active Discord quest in Quest Completer, including out-of-region ones, from the public `api.discordquest.com` catalog, with region flags, age gate, reward, task type, and expiry.
- Guide the user to unlock a region-locked quest: show required countries, tell them to connect a VPN to one of those countries, keep it connected, and run Scan now. When Discord's `/quests/@me` starts returning the quest, the existing engine enrolls/completes it normally with the locally fetched sealed metadata.
- Make `PLAY_ON_DESKTOP` and non-mobile `PLAY_ACTIVITY` quests complete on Valenced using Windows desktop identity:
  - JS builds and sends desktop headers on quest request hooks.
  - Native Kotlin hooks Discord's native `User-Agent` interceptor so a request already carrying the Windows desktop UA passes through untouched; all other requests stay phone.
- Ship a separate Valenced plugin **Badge Completer** (`dev.zane.badgecompleter`) that farms Game Time and Game Variety badges through the same desktop-identity transport, plus an instant HypeSquad badge claim.
- Keep the existing v2 behaviours and tests working.

## Non-goals (v3)

- Automatic regional proxy/VPN sweep on Android. The plugin cannot switch system VPN silently; the guided flow is manual VPN per region. No proxy credentials in the plugin.
- Stream/`STREAM_ON_DESKTOP` (Go Live) automation on Valenced. Server validates a real Go Live with a viewer; not proven on mobile. A later spike may test "user starts screen share + metadata patch + alt viewer"; desktop Vesktop port is the right place for stream quests.
- `ACHIEVEMENT_IN_ACTIVITY` OAuth bypass, `ACHIEVEMENT_IN_GAME`, console-only tasks (`PLAY_ON_XBOX`, `PLAY_ON_PLAYSTATION`).
- Streaming badge (needs real Go Live + viewer) and synthetic "add hours" badge backfill in Badge Completer v1.
- Captcha solving.
- Vesktop/Vencord port (still future; shared core stays platform-neutral).

## Anti-goals

- No auto-switching countries behind the user's back; no bursts of `/quests/@me` (2-3 requests trigger 429; catalog requests are separate and cached).
- No client-wide desktop spoof: only requests that explicitly carry the desktop UA pass the native interceptor unchanged.
- No storing tokens or credentials in plugin storage.
- No badge farming without explicit user consent and a clear warning.

## Constraints

- Valenced Android plugin runtime: JS plugin API (`@valenced/*`), native Kotlin plugin with top-level `plugin {}` DSL, Xposed-style hooks, `dexFinder` (DexKit) for R8-renamed Discord code, native bridge via `registerNativeMethod`.
- R8 renames most Discord classes in 352.2+. The native hook must find the interceptor via `dexFinder` pattern, with a class-name fallback, and fail soft (plugin still runs video quests, heartbeats stay off when the hook is missing).
- Native build needs JDK 25, Android SDK build-tools and platform 36, and `app.valenced:core` + `app.valenced:api` artifacts (GitHub Packages `read:packages`, or publishToMavenLocal from Valenced source). Per user rule, no heavy local builds on this laptop; plan should use GitHub Actions or the user's build machine.
- Network: `api.discordquest.com` is a third-party, unauthenticated, read-only API. Cache responses (12 h TTL) and degrade to "catalog unavailable" on failure.
- Sealed enrollment data is IP-bound. When region is changed via VPN, enrollment and progress must go out through that same VPN egress. The plugin keeps the user on one selected region per session and warns before switching.
- Server caps video progress at elapsed time + ~10 s; unchanged from v2.

## Approaches considered (picked in brainstorm)

### Region quests
- **A. Catalog browser + guided VPN scan (chosen)**: fetch global catalog + regions map; show all quests; guide user to connect VPN to a required country; run Scan now; enroll when Discord's own list shows it. Low risk, JS-only, no proxy credentials.
- B. Automatic regional sweep via proxies/VPN: strongest reach but needs proxy handling, per-quest egress binding, and multi-country traffic from one token; rejected for Valenced now.
- C. Direct out-of-region enrollment: impossible (eligibility server-side, sealed blob IP-bound).

### Play time on Valenced
- A. JS-only + desktop port later: no native build, but play/activity stays 401.
- **B. JS + native Kotlin companion (chosen)**: one small native hook + JS desktop headers, proven by Venus; unlocks play/activity and the Android badge plugin.
- C. Morphe/APK patch set: not a Valenced plugin; rejected.

### Badges
- **A. Separate Valenced native plugin (chosen)**: shares desktop-identity technique; Game Variety fast, Game Time 1x real time, HypeSquad instant.
- B. Desktop-only BadgeFarmer: already exists; does not cover Valenced.
- C. Skip: rejected by user.

## Design

### 1. Shared core changes (`shared/`)

Keep platform-neutral TypeScript; all new network/client touching goes through injected host functions.

**Quest model**
- Keep `trafficMetadataSealed` from raw quest (`raw.trafficMetadataSealed ?? raw.traffic_metadata_sealed`) on `Quest`, plus `features: number[]` from `config.features` (used to detect `MOBILE_ACTIVITY_QUEST = 36`).
- REST fallback: when `GET /quests/@me` (or `/quests/user`) is used, capture top-level `excluded_quests` ids, `quest_access_suspended_until`, and `quest_enrollment_blocked_until` as well as `quests`; expose them through the host so gate state and the locked count work even when QuestStore is missing. `GET /quests/{id}` (any active quest config) and `GET /quests/@me/claimed` (claimed history) are optional fallbacks for catalog details/history; v3 only uses them if trivial, catalog already carries full configs.
- Enrollment payload selection for Valenced:
  1. Start with `defaultEnrollPayload()` (`location: 12`, nulls) as today.
  2. Adapter may enrich with Discord's `QuestDataUtils` (`getAdDecisionData`, `getAdMetadataSealed`, `getAdTrafficMetadataSealed`) as today.
  3. If the quest object carries `trafficMetadataSealed`, use it for `traffic_metadata_sealed` (server's own value, bound to current IP), overriding null/stale data.
  4. Claim body gains the same fields the client sends: `platform: 0`, `location` (12 mobile), `is_targeted: false`, `metadata_sealed: null`, `traffic_metadata_sealed: <quest sealed>`; fallback `{}` if unavailable. If a claim with the extended body returns 400, retry once with `{}` and log; verify on device.
  Host interface gets `getEnrollPayload(questId, quest)` and `getClaimPayload(questId, quest)` (or engine passes quest to existing methods).

**Region catalog module (`shared/catalog.ts`)**
- Pure parsers/normalizers for the two JSON datasets, testable with fixtures:
  - `parseCatalogQuests(json)` -> normalized quests (reuse `normalizeQuest` but tolerate the catalog's snake_case config shape: `task_config_v2`, `rewards_config`, `messages.quest_name`, `starts_at`, `expires_at`, `application`). Note: catalog uses snake_case; existing `normalizeQuest` mostly handles via `pick`, verify and extend for `rewards_config` + task config keys.
  - `parseCatalogRegions(json)` -> `Map<questId, RegionInfo>` where `RegionInfo = { isGlobal, include: string[], exclude: string[], ageGate: boolean, replacementId?: string }`.
  - `mergeCatalog(localQuests, catalogQuests, regions, now)` -> `CatalogRow[]`: id, name, reward, task kind/target, expiresAt, startsAt, active/upcoming/expired, region info, `inLocalList` (matched by id), `localState` if present, `replacementId`.
  - `regionSummary(regionInfo)` -> `"Global" | "US, CA" | "Not US" | "Unknown"`.
  - `matchesCountry(info, countryCode)` handles include/exclude and global.
  - Country codes from the API are non-ISO in places (`UK` rather than `GB`); display as-is; no strict ISO validation.
- Catalog client lives in the Valenced adapter (uses plain `fetch` through the HTTP module or global fetch? Prefer `fetch` to the absolute public URL; if unavailable, `HTTP.get` with absolute URL may work. Implement `fetchJson(url)` via global `fetch` with timeout, fallback to HTTP module GET).
- Cache: `jsonStorage` extra key `catalogCache = { fetchedAt, quests, regions }`? Keep in a separate JSON storage file or in settings storage as a non-UI field; Bounded size concern: catalog raw 3.7 MB + regions 79 KB is too big for plugin storage settings. Store only the normalized compact rows (~72 active quests, not all 1426 archived): `{ fetchedAt, quests: CompactCatalogQuest[], regions: Record<id, RegionInfo> }` maybe ~100-200 KB. Keep only active + upcoming (start within ±? include active and upcoming; optional show archived toggle fetched same response but drop archived to keep small). TTL 12 h; manual refresh button forces refetch.
- `getCatalogSnapshot({force})` host method in runtime: returns cached compact rows or fetches; never throws; returns `{ok, updatedAt, quests, regions, error}`.
- UI filter state local: search text, region (`all | global | restricted | my country`), country picker (list derived from all include codes/names via simple names map or `Intl.DisplayNames` if available), task type, reward, show only active, hide completed.
- Guided flow for a quest not in local list (`inLocalList=false` and active):
  - Show "Locked in your region" if local list is loaded, and `Available in: US, CA` or `Global (not in your Quests tab yet)` / `Region unknown`.
  - Action rows in the quest sheet: "How to unlock" -> shows text with required countries (copied instructions; no VPN control): connect VPN to one listed country, keep it connected for enroll + completion, then tap Scan now. Include warning that changing regions often is a signal and that Discord may suspend quest access.
  - When Scan now runs, engine refreshes Discord quest list (`refreshStoreQuests(true)` before scanning when manual scan? Add engine host `refreshQuestsNow()`; run before load in manual scan). If the quest appears locally, normal flow takes over.
  - The sheet only offers actions that work locally: for catalog-only quests, no Enroll button (server would reject because sealed blob missing/region); just "How to unlock" and "Copy quest ID".
- No automatic VPN detection or country spoofing; no system VPN access.

**Desktop identity transport (`shared/desktop.ts` + adapter)**
- Pure builder `buildDesktopHeaders({ method, locale, launch, session, origin, referer, constants })` returning headers:
  - `X-Super-Properties` base64 JSON matching Desktop stable: keys in same order as Venus: `os: "Windows"`, `browser: "Discord Client"`, `release_channel: "stable"`, `client_version`, `os_version`, `os_arch: "x64"`, `app_arch: "x64"`, `system_locale`, `has_client_mods: false`, `client_launch_id`, `browser_user_agent`, `browser_version` (Electron), `os_sdk_version`, `client_build_number`, `native_build_number`, `client_event_source: null`, `launch_signature`, `client_heartbeat_session_id`, `client_app_state: "unfocused"`.
  - `User-Agent`: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/<version> Chrome/<chrome> Electron/<electron> Safari/537.36`.
  - `Accept-Language`, `sec-ch-ua-platform: "Windows"`, `sec-ch-ua`, `sec-ch-ua-mobile: "?0"`, `Accept: */*`; for POST add `Origin: https://discord.com`, `Referer: https://discord.com/channels/@me`, `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: cors`, `Sec-Fetch-Dest: empty`.
  - Remove phone-only headers `x-installation-id`, `x-fingerprint` on the request hook.
  - Pinned constants module `DESKTOP_VERSION` (version `1.0.9265`, web build `652418`, native `96160`, Electron `42.11.15`, Chrome `148.0.7778.280`, osVersion `10.0.26100`, osSdk `26100`, brands `"Not/A)Brand";v="99", "Chromium";v="148"`), readable from one file so updates are one edit. Also configurable via host override later if needed.
  - Launch id UUID v4-like generated once per plugin start with signature bits cleared (or simpler random UUID without mod bits; follow Venus for realism), session UUID rotated every 30 min.
- Host extension `sendDesktopRequest?(method: 'get'|'post', options: { url, body?, query? }): Promise<RestResponse>` provided by Valenced runtime. Shared engine `RestClient` can also carry optional `desktop` flag: simpler, extend `RestClient` methods with optional `desktop?: boolean`, and runtime routes desktop requests through the request-hook path. `sendHeartbeat` and `resolveExecutablePath` accept desktop flag; video/enroll/claim stay phone. For `resolveExecutablePath` GET on play quests, Venus sends desktop; include desktop flag there.
- Valenced runtime implementation:
  - Find HTTP module as today.
  - For desktop requests, call `http.get/post({ url, body, headers?, onRequestCreated(r) { wrap r.set to override/hook headers; set initial desktop headers } })`. Venus's `request.set` is callable both with object and name/value; implement the same wrapper carefully against the real request object found at runtime; wrap in try/catch and fall back to `headers` option if `onRequestCreated` unsupported.
  - Native availability check: call native bridge method `dev.zane.questcompleter.desktopIdentity` -> returns `{ ok: boolean, hooked: boolean, reason?: string }`. Runtime exposes it to settings/status. If native hook missing, desktop requests still try but server will likely 401; engine logs and disables heartbeat attempts for the session (or keeps backoff). Setting "Play/activity heartbeats (desktop identity)" shown only/disabled with explanation when native missing.
  - Native hook in same plugin: Kotlin `src/main/kotlin/dev/zane/questcompleter/DesktopIdentityPlugin.kt`:
    - `@file:JvmName("DesktopIdentityPlugin")`
    - `val desktopIdentityPlugin = plugin { start { find interceptor; hook; registerNativeMethod(...) } }`
    - Find method: `dexFinder.findMethod { matcher { usingStrings("User-Agent", "Discord-Android/") ; paramTypes("Lokhttp3/Interceptor\$Chain;") ; returnType("Lokhttp3/Response;") } }` (exact DexKit syntax to verify in implementation; fallback: `classLoader.loadClass("com.discord.client_info.ClientUserAgent\$DiscordUserAgentInterceptor").method("intercept", Class.forName("okhttp3.Interceptor\$Chain"))` if loadable).
    - Hook with `before { chain = args[0]; ...; if (desktop UA) result = proceed(chain, request) }`. Discord's OkHttp is R8-obfuscated (Venus's bytecode uses `h()` for `request()` and `a(Request)` for `proceed`), so do not assume method names. Resolve once, via DexKit/reflection: the Request class, the Chain no-arg getter returning Request, Chain's single-arg `proceed(Request)` returning Response, and Request's single-arg header getter returning String; match by parameter/return types and "User-Agent" string usage where needed. Cache the reflected Methods. If any resolution fails, log, do not hook, and report native unavailable.
    - Keep hook handle; on stop unhook (or `requireReload()` if the handle cannot be removed cleanly).
    - Idempotent with Badge Completer's own identical hook: each hook is a pass-through pre-check; two hooks both return chain.proceed(request) (second sees result already set? Before hooks: first returns response and skips original + other hooks? Xposed semantics before hook with result set skips original and subsequent before hooks; safe). Still, detect if UA already passes and avoid double-hooking? Not necessary.
- Engine heartbeat changes:
  - `experimentalHeartbeats` setting renamed in UI to "Play and activity heartbeats (desktop identity)"; keep stored key `experimentalHeartbeats` for compatibility.
  - When enabled and desktop transport available, `runHeartbeatQuest`: `resolveExecutablePath(rest, appId, log, { desktop: true })`; `sendHeartbeat` called with desktop rest; body `{ application_id, terminal: false }` plus `executable_path`; terminal beat `{ terminal: true }`; pacing unchanged (60s; when target-left <= 60s wait left+1s); mobile activity (features includes 36) uses phone rest; play always desktop; activity non-mobile desktop.
  - Heartbeat confirmed constraints: Discord only counts heartbeats from a desktop client (missing `Electron/...` in the UA gets 401), each accepted beat credits up to about 2 minutes, and `stream_key` is only for stream quests (not sent here). The desktop UA builder includes `discord/<version> Chrome/<chrome> Electron/<electron> Safari/537.36`.
  - If heartbeat fails with 401/403: back off 6h as today, and set a status warning "Desktop identity may not be active"; if native reports not hooked, disable heartbeats for the session and log.
  - `PlayerActivity` / `PLAY_ACTIVITY` currently included in HEARTBEAT_TASKS; keep.
  - Settings status: native desktop identity "Active / Unavailable" row; show hint.

**Catalog + guided VPN UI (settings screen)**
- New "All Quests" section in plugin settings below the local Quests list (keep one screen to avoid new navigation APIs in v3):
  - Header row: source credit "Catalog: discordquest.com", updated time, Refresh catalog row, result count trailing.
  - Filter rows / radio group: Show (Active / Upcoming / All active+upcoming), Region (All / Global / Restricted / Available to me), Task (All / Video / Play / Activity / Other), Reward (Any / Orbs / Decoration / Nitro / Item). Keep controls compact: one `TableRow` with onPress opening an ActionSheet for each filter, or use existing radio groups? Too many radio rows. Use single "Filters" ActionSheet with options? Simplest mobile-friendly: a search template? No TextInput maybe; use ActionSheet with region filter options and task options; persistent settings fields `catalogRegionFilter`, `catalogTaskFilter` in storage? Could be local state. Design: two `TableRow`s "Region filter" and "Task filter" that cycle/choose via ActionSheet; local component state; no need persist.
  - Each catalog row: label quest name + state suffix ("In your Quests tab", "Locked", "Completed", "Ignored"), subLabel reward + task + expiry + region summary ("Global" / "US, CA" / "Unknown region"), arrow; tap opens `CatalogQuestSheet` ActionSheet with details and "How to unlock" row when not local; for local quests reuse existing quest action sheet actions (Enroll/Run/Claim/Ignore) by merging row into `QuestDisplayRow` if matched.
  - Limit render count? 72 active quests fine.
  - Warnings text: region changes via VPN can be a signal; keep one region per session; sealed data is IP-bound so stay connected until done/claimed.
- Settings extras: "Native desktop identity" status row; rename heartbeat row; no other layout overhaul.

### 2. Badge Completer plugin (`plugins/badge-completer/`)

Standalone Valenced plugin id `dev.zane.badgecompleter`, version `1.0.0`, same repo, separate ZIP in the same Pages repository index. JS + native Kotlin component. It reuses a shared badge core (`shared/badges/` or `badge-shared/`) and copies the same desktop transport/UA hook (each plugin self-contained native hook; shared source files in repo).

**Data and endpoints (from Venus Badge Completer, BadgeFarmer, Phantom):**
- `/games/detectable` (GET, public/cached): catalog of detectable Windows games `{ id, name, executables/... distributor, icon }`; keep a small fallback list like Venus (top games) if fetch fails.
- `/users/@me?with_analytics_token=true` (GET; or auth store `getAnalyticsToken()`) -> analytics token bound to current account; pass `Authorization` header explicitly per request to pin account.
- `POST /science` `{ token, events }` with desktop-identity request. Events:
  - `launch_game` with desktop launch properties.
  - `running_game_heartbeat` initial at start, every 5 minutes, final on stop; fields from Venus (game_id, game_name, game_distributor, game_executable, duration_tracked_ms, initial/final heartbeat, session ids, launch_signature, client_app_state "unfocused", sequence numbers).
- `POST /activities` with desktop-identity request `{ application_id, distributor, share_activity: true, token, duration, closed, exePath, voice_channel_id: null, session_id, media_session_id: null }`; response token cached per game; duration only counted when elapsed 0 < elapsed <= 35 min; sends at 30 min and final close.
- Presence: `Dispatcher.dispatch({ type: "LOCAL_ACTIVITY_UPDATE", socketId, pid, activity: { name, application_id, type: 0, timestamps, flags: 0 } | null })` with fake pid base 9480; also try `fetchApplication(gameId)`.
- HypeSquad: `POST /hypesquad/online` with `{ house_id: 1|2|3 }` (phone or desktop? simple REST via phone identity is fine; optional action "Join House of Bravery/Brilliance/Balance"). This is an official API; low risk; explicit button.
- No Streaming badge in v1; no synthetic `/science` backfill in v1 (note as later opt-in).
- Requirements check rows: Data personalization on (ConsentStore/personalization consent if discoverable; else user self-check), Activity sharing on, status not invisible (optional). Show warnings if BadgeFarmer-like checks are unavailable: cannot reliably read some stores on mobile; list manual checklist.
- Progress/badge directory: optional read of `BadgeDirectoryStore` (`withProps('getBadgeById')`/`fetchBadgeDirectory`) for current Game Time hours/Game Variety count; if unavailable show local session estimate and note Discord syncs every 12-72 h.

**Badge engine (`shared/badgeEngine.ts`):**
- Settings: `enabled` (plugin on), `mode` (`variety` | `time` | `both`), `varietyTarget` default 100 max, `gameTimeTargetHours` default up to tiers, `gamesAtOnce` 1-5 (display only; heartbeats dedupe to 1x wall time; extras for variety), `rotateVarietyMinutes` default 15, `debugMode`, `autoStart`.
- State machine with generation counter and timers: start -> load catalog -> pick unplayed game by ledger/localStorage and played set -> open game (presence, launch_game + initial heartbeat, /activities) -> schedule 5-min heartbeat batch, 30-min /activities, variety rotation timer, persistence every cycle -> on stop send final heartbeat, closed /activities, clear presence, clear timers.
- Ledger in jsonStorage: `played: Record<gameId, { firstAt, lastAt }>`, `hoursEstimateSeconds`, `lastRun`, `varietyCount`, `version`; cap played list (e.g., 500 recent) to bound size.
- Desktop identity transport identical to Quest Completer (shared `shared/desktop.ts` + own native hook + copy of request hook runtime); native bridge ping method `dev.zane.badgecompleter.desktopIdentity`.
- UI settings screen: risk warning, native status, mode, targets, start/stop (plugin toggle or Pause switch), progress summary, current game, last error, log diagnostics, manual checklist, HypeSquad buttons. Use Design components; no new navigation.

**Native Kotlin for badges**: same interceptor hook code; registers its own native method; plugin id different.

### 3. Packaging and publishing

- Repo stays one Valenced repository with two plugins: `plugins/quest-completer` (3.0.0), `plugins/badge-completer` (1.0.0). Each manifest declares `valenced.api >=1 <2`, `discord: *`, `dist.script`, `dist.android`.
- Gradle packaging from Valenced template (or a CI workflow) builds `index.js` + dexed `plugin.jar` into `dist/pool/<id>@<version>.zip`. JS-only `scripts/package.mjs` replaced/extended to include `plugin.jar` when present, or use Gradle package tasks.
- If native builds cannot run on the laptop: GitHub Actions workflow builds both plugins on push to main using Android SDK + JDK 25 + `READ_PACKAGES_TOKEN` secret, then publishes artifacts/index to gh-pages. Local JS build/tests still run with Bun.
- Pages index gets both plugins; Quest Completer URL unchanged.

## Testing and verification

- Unit tests (Bun, no device):
  - `normalizeQuest` catalog snake_case, rewards, tasks Map; `trafficMetadataSealed` preserved.
  - `parseCatalogRegions` / `mergeCatalog` / `matchesCountry` / region summary with fixture data and live-sample-shaped fixtures (global, restricted include/exclude, missing regions).
  - Enrollment/claim payload uses sealed value from quest; falls back to QuestDataUtils/default.
  - Desktop header builder: UA, super properties keys/base64 decode, Origin/Referer only on POST, locale, session rotation.
  - Engine heartbeat: uses desktop RestClient for PLAY_ON_DESKTOP and PLAY_ACTIVITY, phone client for mobile-activity feature 36 and video; terminal beat on stop/pause; 401 backoff; disabled when native unavailable.
  - Badge core: event builders (launch game, heartbeat initial/mid/final with duration clamp 5 min, /activities body, duration clamp 35 min), ledger mark played and persistence serialization, variety selection skips played, targets/caps; HypeSquad payload.
- Smoke test: built JS bundles evaluate with stubs including `valenced.modules.native.callNativeMethod` for both plugins; start/stop cleanly.
- Manifest/index validation via Valenced plugin CLI.
- Device verification (required before calling native features working): build with native, install on Valenced, open settings:
  - Native row says active; logcat shows hook installed and class/method found.
  - Run a test PLAY_ON_DESKTOP quest: first heartbeat gets progress; check no 401.
  - Claim body accepted.
  - Badge plugin: start variety for a few games; `/science` returns 200 and `/activities` token returned; stop clears presence.
  - Record findings in README; if hook not found on current Discord build, adjust dexFinder query or fallback.

## Risks and mitigations

- Discord enforcement (suspensions, Account Standing) is real; warn prominently; keep defaults off for heartbeats and badges; honor suspension/enrollment blocks (already); no auto-claim default; no captcha bypass.
- Native hook fragility after Discord updates: dexFinder query, class-name fallback, soft failure; JS keep video working without native.
- UA spoof detection: follow Venus's exact desktop constants/headers, one consistent desktop identity per launch, no mixing phone-only headers; note residual risk (TLS fingerprint etc. not solved).
- Native build toolchain on laptop is disallowed: CI workflow or user build machine; needs GitHub Packages token.
- Badge sync delay 24-72 h and data personalization requirement; explain in UI; no misleading immediate counts.
- Catalog API availability/rate limits: 12h cache, timeout, fallback message; only normalized active+upcoming stored.
- VPN region risk: guided, one region at a time, clear warnings and "keep VPN on until done" instruction.

## Open items / calls made

- Calls made (correct if wrong): same GitHub repo with two plugins; heartbeat setting stays off by default and uses same stored key; stream/Go Live and achievement/console quests excluded from v3; badge plugin excludes Streaming badge and synthetic hour backfill in v1; HypeSquad included; native build via GitHub Actions if local Android build is unavailable.
- Builder needs from user only if different: none blocking; CI will need a `READ_PACKAGES_TOKEN` repo secret (read:packages) or the user's own build machine.
