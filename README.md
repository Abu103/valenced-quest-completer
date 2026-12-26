# Quest Completer for Valenced (Android)

A Valenced plugin that auto-enrolls in and auto-completes Discord Quests in the background. First target: Valenced on Android. The core engine in `shared/` is platform-neutral so desktop clients (Vencord / Equicord / Vesktop) can reuse it with a thin adapter.

> **Not in the official Valenced community repository.** Valenced's own docs say plugins that automate user actions are not allowed in the official repo. This is a sideload / self-hosted plugin. Discord has been enforcing against quest automation since April 2026 with Quest Access suspensions and Account Standing violations. The plugin stops when it sees a suspension on the account, and automation is opt-in, but use it at your own risk.

## Install on Valenced (Android)

### From this repository (recommended)

1. In Discord with Valenced loaded, open **Settings > Valenced > Plugins**.
2. Tap the settings gear next to the Plugins header.
3. **Add a repository** and paste:

   ```
   https://abu103.github.io/valenced-quest-completer
   ```

4. Go back to **Browse Plugins**, install **Quest Completer**, then enable it.
5. Open the plugin's settings to choose options. Defaults: auto enroll on, auto complete on, auto claim off, play/activity heartbeats off.

### Sideload the ZIP

Download the ZIP from the repository pool and install it from **Plugins > gear > Advanced > Install from file**:

```
https://abu103.github.io/valenced-quest-completer/pool/dev.zane.questcompleter@2.0.0.zip
```

Sideloaded plugins do not receive repository updates. The plugin id is `dev.zane.questcompleter`.

## Features (2.0.0)

**Automation**

- Auto enroll eligible quests, one at a time, soonest expiring first, using the phone enrollment body (`location: 12`) with Discord's own `QuestDataUtils` ad-decision and sealed metadata when the module is present.
- Auto complete video quests (`WATCH_VIDEO_ON_MOBILE`, `WATCH_VIDEO`) the way Discord's own player does: progress runs 1x from where this run resumed, never ahead of elapsed time since enrollment + 10 s leeway, reports go out every 6 to 8 s of played time (or larger steps), timestamps are fractional, and only while the app is in the foreground. `completed_at` in the reply confirms success; reaching the target alone does not.
- Optional auto claim rewards (off by default, same as Questify and Venus). A failed claim backs off for 10 minutes and stays available as a manual "Claim reward now" action instead of spamming the endpoint.
- Experimental play/activity heartbeats (`PLAY_ON_DESKTOP`, `PLAY_ON_DESKTOP_V2`, `PLAY_ACTIVITY`) with the request body Venus uses. Off by default because Discord normally refuses phone-identity play time with HTTP 401; a plugin cannot rewrite the client identity the way Venus's native patch does.
- Stream quests and achievements are skipped (they need a real Go Live / activity backend).

**Account safety and pacing**

- Honours account restrictions from `QuestStore`: `isQuestAccessSuspended`, `questAccessSuspendedUntil`, `questEnrollmentBlockedUntil`. The engine idles while suspended and shows the date in settings.
- Global **Pause automation** switch.
- Error handling per endpoint: 5xx and network errors retry with short exponential backoff; 429 honours `Retry-After` (returned to the engine as a quest or enrollment backoff when long); 4xx refusals back the quest off for hours instead of hammering.
- Server replies are mirrored into Discord's Flux store (`QUESTS_ENROLL_SUCCESS`, `QUESTS_USER_STATUS_UPDATE`, `QUESTS_SEND_HEARTBEAT_SUCCESS`) and overlaid locally so a stale QuestStore cannot cause duplicate enrollments or repeated runs.
- A quest-related Flux event triggers a throttled scan, and a quick follow-up scan runs after each enrollment or completion, so new quests do not wait a full poll interval.
- The adapter asks Discord's own `fetchCurrentQuests` to refresh the quest list (throttled) when available.

**Filters and per-quest actions**

- Reward filter: any, Orbs / shop currency, avatar decoration, Nitro, in-game item.
- Ignore list saved in plugin storage.
- Tap a quest in settings for actions: **Enroll now**, **Complete now**, **Claim reward now**, **Ignore / Stop ignoring**.
- Quest list shows state (not enrolled, enrolled with progress, completed, claimed, ignored, expired, unsupported), reward label, and expiry.

**Diagnostics**

- Status view: tracked quests, enrolled, ready to claim, finished this session, running quest, last scan time, last error.
- Debug mode with in-memory ring buffer (last 200 lines), **Copy diagnostics** to clipboard, **Clear log buffer**, **Refresh diagnostics**.
- Toasts for completion, claims, and errors (completion toasts can be switched off).

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Pause automation | off | Idles the engine; a running quest stops at its next check |
| Auto enroll | on | One enrollment at a time; backoff on failure |
| Auto complete | on | One quest runs at a time |
| Auto claim rewards | off | Claim failures back off 10 min; manual claim always available |
| Completion toasts | on | Finished and ready-to-claim notices |
| Reward filter | any | any / currency (Orbs) / avatar decoration / Nitro / in-game item |
| Video report pacing | balanced | `realtime` (6-8 s steps), `balanced` (12-18 s), `fast` (25-35 s); wall-clock time is the same |
| Play / activity heartbeats | off | Experimental, usually refused with 401 from a phone |
| Debug mode | off | Verbose logs plus diagnostics on the settings page |

## How it works on Valenced

- **Discord HTTP**: found with `getModules(withProps('HTTP'))` and used as the client's own authenticated HTTP module with relative URLs (`/quests/@me`, `/quests/{id}/enroll`, `/quests/{id}/video-progress`, `/quests/{id}/heartbeat`, `/quests/{id}/claim-reward`). Falls back to `GET /quests/user` and `POST /quests/{id}/claim`.
- **Quest list**: read from Flux `QuestStore` first (through `getStore('QuestStore')`), REST as fallback, with local overlays for edits not yet in the store.
- **Store sync**: `Dispatcher` from `@valenced/discord/common/flux`, `questUserStatusFromServer` and `fetchCurrentQuests` looked up defensively by prop name; every lookup degrades gracefully when a Discord build moves it.
- **Enrollment metadata**: `getAdDecisionData`, `getAdMetadataSealed`, `getAdTrafficMetadataSealed` looked up from the module that exposes `getAdDecisionData`; falls back to null sealed fields.
- **Foreground check**: React Native `AppState.currentState`; unknown is treated as active.
- **Storage**: Valenced `jsonStorage` (`storage.json` in the plugin data directory).
- **UI**: Valenced `Design` components (`TableRowGroup`, `TableSwitchRow`, `TableRadioGroup`, `TableRow`, `ActionSheet`), `Page`, and `ToastActionCreators` for notices.

Protocol and pacing are adapted from [KornolQuest Mobile](https://github.com/Talya1412/KornolQuest) by Talya (itself a port of Equicord's Questify by Etorix and contributors), cross-checked against [Venus Patches](https://github.com/VenusIsJaded/Venus-Patches)' quest completer and [Orion](https://github.com/nyxxbit/discord-quest-completer)'s public docs. GPL-3.0-or-later.

## Build from source

Requirements: Node.js >= 22.18 and Bun (or npm).

```powershell
cd D:\v-coded\design\valenced-quest-completer
bun install --ignore-scripts
# If bun skipped @valenced/plugin-cli's prepare script (git dependencies do not
# get their dev dependencies installed), compile it once:
cd node_modules\@valenced\plugin-cli; ..\..\.bin\tsc -p tsconfig.json; cd ..\..\..
bun run build quest-completer
bun run typecheck
bun test
node scripts\smoke.mjs
bun run package
```

`bun run build quest-completer` writes `plugins/quest-completer/build/js/index.js`. `bun run package` creates `dist/pool/dev.zane.questcompleter@<version>.zip` containing `manifest.json` and `index.js`.

Regenerate the repository index after packaging:

```powershell
node node_modules\@valenced\plugin-cli\bin\valenced-plugin.js generate-index --dist dist\pool --base-url https://abu103.github.io/valenced-quest-completer/pool --out dist\repo\index.json
```

To test locally against a device on the same network, run `bun run serve` (or `valenced-plugin serve --base-url http://127.0.0.1:8080`) and add the served URL in Valenced. For USB loopback: `adb reverse tcp:8080 tcp:8080`.

## Project layout

```
plugins/quest-completer/
  manifest.json      Valenced manifest (id dev.zane.questcompleter)
  js/index.tsx       plugin entry: jsonStorage, lifecycle, SettingsComponent
  js/runtime.ts      Valenced adapter: HTTP module, QuestStore, store sync, toasts, logging
  js/settings.tsx    settings screen, status, quest list, action sheet, diagnostics
shared/
  types.ts           quest model, settings, REST and store interfaces, status types
  settings.ts        defaults, normalization, video pacing
  quests.ts          quest normalization, rewards, retry-aware REST protocol
  engine.ts          automation engine (platform-neutral)
  log.ts             debug logger with in-memory ring buffer
tests/
  shared.test.ts     Bun tests for protocol, filters, restrictions, engine flows
scripts/
  package.mjs        builds the installable plugin ZIP
  smoke.mjs          headless load/start/stop check of the built bundle
```

## Status and limits

- Verified locally: 26 Bun tests passing, `tsc` typecheck clean, Valenced CLI bundle build, and headless bundle load/start/stop against stub globals.
- Not yet verified on a real phone running Valenced: the Discord module lookups (`HTTP`, `QuestStore`, `fetchCurrentQuests`, `questUserStatusFromServer`, `QuestDataUtils`) and live quest requests need one run on device. Each lookup fails soft: missing `QuestDataUtils` falls back to null sealed fields; missing `QuestStore` falls back to REST listing; missing `HTTP` idles the engine.
- Not included: captcha solving (claim failures stay manual), achievement quests, stream quests, and native desktop-identity spoofing for play/activity heartbeats (would require a Valenced Kotlin native plugin, like Venus's Morphe patch).
- Desktop clients (Vesktop / Vencord / Equicord) are the next adapter: same `shared/` engine, wired to `@webpack/common` (`RestAPI`, `QuestStore`) and Vencord settings. Not included yet.
