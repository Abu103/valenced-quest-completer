# Quest Completer for Valenced (Android)

A Valenced plugin that auto-enrolls in and auto-completes Discord Quests in the background. First target: Valenced on Android. The core engine in `shared/` is platform-neutral so desktop clients (Vencord / Equicord / Vesktop) can reuse it with a thin adapter.

> **Not in the official Valenced community repository.** Valenced's own docs say plugins that automate user actions are not allowed in the official repo. This is a sideload / self-hosted plugin. Quest automation can violate Discord's Terms of Service, and Discord can pause Quests account-wide (`isQuestAccessSuspended`), which the engine checks and idles on. Use at your own risk.

## Install on Valenced (Android)

### From this repository (recommended)

1. In Discord with Valenced loaded, open **Settings > Valenced > Plugins**.
2. Tap the settings gear next to the Plugins header.
3. **Add a repository** and paste:

   ```
   https://abu103.github.io/valenced-quest-completer
   ```

4. Go back to **Browse Plugins**, install **Quest Completer**, then enable it.
5. Open the plugin's settings to choose options. Nothing is automated until the plugin is enabled; defaults are auto enroll on, auto complete on, auto claim off, play/activity heartbeats off.

### Sideload the ZIP

Download the ZIP from the repository pool and install it from **Plugins > gear > Advanced > Install from file**:

```
https://abu103.github.io/valenced-quest-completer/pool/dev.mudas.questcompleter@1.0.0.zip
```

Sideloaded plugins do not receive repository updates.

## What it does

- Auto enrolls in eligible quests, one at a time, soonest expiring first, using the phone enrollment body (`location: 12`, `QUEST_HOME_MOBILE`).
- Auto completes video quests (`WATCH_VIDEO_ON_MOBILE`, `WATCH_VIDEO`) at the server's own pace: progress is capped at elapsed time since enrollment + 10 s of leeway, like Discord's video player. The pacing presets only change report step size.
- Optionally claims completed rewards (off by default; follows Questify and Venus, which leave claiming to a manual tap).
- Experimental play/activity heartbeats (`PLAY_ON_DESKTOP`, `PLAY_ON_DESKTOP_V2`, `PLAY_ACTIVITY`) with the request body Venus uses (`{ application_id, terminal: false }` plus `executable_path` for play quests). Off by default because Discord normally refuses phone-identity play time with HTTP 401; a plugin cannot rewrite the client identity the way Venus's native patch does.
- Stream quests are skipped (they need a real Go Live session).
- Status panel with tracked quest count, a "Run a scan now" button, a quest list with progress, and an optional debug diagnostics log (last 200 lines in memory).

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Auto enroll | on | One enrollment per scan, backed off for 5 minutes on failure |
| Auto complete | on | One quest runs at a time |
| Auto claim rewards | off | Extra automation footprint |
| Video report pacing | balanced | `realtime` (7 s), `balanced` (15 s), `fast` (30 s); server cap is the same |
| Play / activity heartbeats | off | Experimental, usually refused with 401 from a phone |
| Debug mode | off | Verbose logs plus diagnostics on the settings page |

## How it works on Valenced

- **Discord HTTP**: found with `getModules(withProps('HTTP'))` and used as the client's own authenticated HTTP module with relative URLs (`/quests/@me`, `/quests/{id}/enroll`, `/quests/{id}/video-progress`, `/quests/{id}/heartbeat`, `/quests/{id}/claim-reward`). Falls back to `GET /quests/user` and `POST /quests/{id}/claim`.
- **Quest list**: read from Flux `QuestStore` first (through `getStore('QuestStore')`), REST as fallback.
- **Storage**: Valenced `jsonStorage` (`storage.json` in the plugin data directory).
- **UI**: Valenced `Design` components (`TableRowGroup`, `TableSwitchRow`, `TableRadioGroup`, `TableRow`), `Page`, and `ToastActionCreators` for notices.

Protocol and pacing are adapted from [KornolQuest Mobile](https://github.com/Talya1412/KornolQuest) by Talya (itself a port of Equicord's Questify by Etorix and contributors), cross-checked against Venus Patches' mobile quest completer. GPL-3.0-or-later.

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

`bun run build quest-completer` writes `plugins/quest-completer/build/js/index.js`. `bun run package` creates `dist/pool/dev.mudas.questcompleter@<version>.zip` containing `manifest.json` and `index.js`.

Regenerate the repository index after packaging:

```powershell
node node_modules\@valenced\plugin-cli\bin\valenced-plugin.js generate-index --dist dist\pool --base-url https://abu103.github.io/valenced-quest-completer/pool --out dist\repo\index.json
```

To test locally against a device on the same network, run `bun run serve` (or `valenced-plugin serve --base-url http://127.0.0.1:8080`) and add the served URL in Valenced. For USB loopback: `adb reverse tcp:8080 tcp:8080`.

## Project layout

```
plugins/quest-completer/
  manifest.json      Valenced manifest (id dev.mudas.questcompleter)
  js/index.tsx       plugin entry: jsonStorage, lifecycle, SettingsComponent
  js/runtime.ts      Valenced adapter: HTTP module, QuestStore, toasts, logging
  js/settings.tsx    settings screen
shared/
  types.ts           quest model, settings, REST and store interfaces
  settings.ts        defaults, normalization, video pacing
  quests.ts          quest normalization and REST protocol
  engine.ts          automation engine (platform-neutral)
  log.ts             debug logger with in-memory ring buffer
tests/
  shared.test.ts     Bun tests for protocol, settings, engine flows
scripts/
  package.mjs        builds the installable plugin ZIP
  smoke.mjs          headless load/start/stop check of the built bundle
```

## Status and limits

- Verified locally: `bun test` (14 tests), `tsc` typecheck, Valenced CLI bundle build, and headless bundle load/start/stop against stub globals.
- Not yet verified on a real phone running Valenced: the Discord module lookups (`HTTP`, `QuestStore`) and the live quest requests need one run on device. A failed lookup degrades only that feature (REST fallback for quest listing; nothing else runs without the HTTP module).
- Desktop clients (Vesktop / Vencord / Equicord) are the next adapter: same `shared/` engine, wired to `@webpack/common` (`RestAPI`, `QuestStore`) and Vencord settings. Not included yet in this first Valenced build.
