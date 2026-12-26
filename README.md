# Quest Completer for Valenced (Android)

A Valenced plugin that auto-enrolls in and auto-completes Discord Quests in the background, shows the global quest catalog with guided VPN unlock for region-locked quests, and supports desktop-identity play/activity heartbeats with a native Kotlin companion. First target: Valenced on Android.

> **Not in the official Valenced community repository.** Valenced's docs disallow automation plugins in the official repo. This is sideload / self-hosted. Discord has been enforcing against quest automation since April 2026 with Quest Access suspensions and Account Standing violations. The plugin stops when it sees a suspension, and aggressive features are off by default. Use at your own risk.

## Install on Valenced (Android)

1. Settings > Valenced > Plugins > gear next to Plugins > **Add a repository**:
   `https://abu103.github.io/valenced-quest-completer`
2. Browse Plugins > install **Quest Completer** > enable it.
3. Open its settings to configure. Defaults: auto enroll on, auto complete on, auto claim off, play/activity heartbeats off.

Sideload ZIP (after release):
`https://abu103.github.io/valenced-quest-completer/pool/dev.zane.questcompleter@3.0.0.zip`

Plugin id: `dev.zane.questcompleter`. The native Android component is required for play/activity heartbeats; without it the plugin runs video quests and shows "Desktop identity: Unavailable".

## Features (3.0.0)

**Quest automation**
- Auto enroll (one at a time) and auto complete video quests at Discord's pace (1x from resume, fractional timestamps, foreground only, `completed_at` confirmation).
- Optional auto claim (off by default); claim failures back off 10 min and stay available manually.
- Play/activity heartbeats (`PLAY_ON_DESKTOP`, `PLAY_ON_DESKTOP_V2`, `PLAY_ACTIVITY`) with desktop identity; mobile activity quests (feature flag 36) use the phone identity. Off by default.
- Honors `isQuestAccessSuspended`, `questAccessSuspendedUntil`, `questEnrollmentBlockedUntil` from QuestStore and REST fallback.
- Enrollment and claim use the quest record's own `trafficMetadataSealed` (IP-bound), with QuestDataUtils ad metadata when present; claim retries with `{}` on HTTP 400.
- Flux store sync (`QUESTS_ENROLL_SUCCESS`, `QUESTS_USER_STATUS_UPDATE`, `QUESTS_SEND_HEARTBEAT_SUCCESS`) plus local overlay so stale store data cannot re-enroll or re-run a quest.

**Global quest catalog + guided VPN**
- Fetches `api.discordquest.com/api/quests` and `/api/regions` (cached 12 h, active/upcoming only) and lists every active quest with reward, task type, expiry, region flags and age gate.
- Filters cycle by region (all/global/restricted), task, reward and country.
- Region-locked quests show "How to unlock": connect a VPN to a listed country, keep it connected while enrolling and completing, then tap Run a scan now. No automatic VPN switching, no proxy credentials.
- Quests already in your Quests tab use the normal actions (enroll, complete, claim, ignore).

**Native desktop identity**
- Kotlin component hooks Discord's native `User-Agent` interceptor: requests already carrying the Windows desktop UA pass untouched; every other request keeps the Android identity.
- JS sends Windows `X-Super-Properties`, `User-Agent`, `sec-ch-ua`, `Accept-Language`, `Origin`/`Referer` (POST) on play/activity heartbeats and `/applications/public` lookup.
- Native status shown in settings; missing hook disables heartbeats and leaves video working.

**Out of scope in 3.0**: stream/Go Live quests, achievements, console-only tasks, captcha solving, Vesktop/Vencord port.

## Badge Completer (standalone plugin)

Separate Valenced plugin in the same repository: id `dev.zane.badgecompleter`, version `1.0.0`, JS + native Kotlin component.

- Game Variety: rotates unplayed detectable games from `/games/detectable` (fallback list embedded), sends `launch_game` + initial `running_game_heartbeat` events to `/science`, rotates every N minutes until the target (max 100).
- Game Time: keeps 1 to 5 games running with 5-minute `running_game_heartbeat` events and 30-minute `POST /activities` play time (1x wall clock; duration clamped to 35 minutes per report), plus `LOCAL_ACTIVITY_UPDATE` presence with real game art.
- Ledger in `ledger.json` records played games and estimated seconds; analytics token is kept in memory only.
- HypeSquad: instant official `POST /hypesquad/online` for Bravery (1), Brilliance (2), Balance (3).
- Requirements: Data personalization ON, Activity sharing ON, status not Invisible, NoTrack badge tracking allowed; badges sync 12 to 72 hours later.
- Not included in v1: Streaming badge (needs real Go Live + viewer), synthetic "add hours" backfill.

Install from the same repository URL; enable **Badge Completer** separately. It is off by default and requires the native component.

## Settings overview

| Setting | Default | Notes |
| --- | --- | --- |
| Pause automation | off | Idles the engine; running quest stops at next check |
| Auto enroll / Auto complete | on | One at a time |
| Auto claim rewards | off | Manual claim always available |
| Reward filter | any | any / currency (Orbs) / avatar decoration / Nitro / in-game item |
| Video report pacing | balanced | realtime 6-8 s, balanced 12-18 s, fast 25-35 s; wall-clock is the same |
| Play and activity heartbeats (desktop identity) | off | Needs native component |
| Debug mode | off | Verbose logs and diagnostics |

## Build from source

JS only (works on any machine with Node >= 22.18 / Bun):

```powershell
cd D:\v-coded\design\valenced-quest-completer
bun install --ignore-scripts
# once, if bun skipped the CLI prepare script:
cd node_modules\@valenced\plugin-cli; ..\..\.bin\tsc -p tsconfig.json; cd ..\..\..
bun test
bun run typecheck
bun run build quest-completer
node scripts\smoke.mjs
node scripts\smoke-badge.mjs
```

`node scripts\package.mjs` skips native plugins until `plugin.jar` exists; use Gradle/CI to create installable ZIPs.

Native packaging (needs JDK 25, Android SDK build-tools + platform 36, and GitHub Packages `read:packages` for `app.valenced:core` + `app.valenced:api`):

```bash
./gradlew packageAllPlugins
```

GitHub Actions workflow `.github/workflows/native-build.yml` runs this manually; add repository secret `READ_PACKAGES_TOKEN` (classic PAT with `read:packages`). Do not run heavy Android builds on the laptop.

## Device verification checklist (native features)

1. Build via CI/Gradle, install the ZIP on Valenced Android, enable Quest Completer, open settings.
2. Confirm **Desktop identity: Active (native hook loaded)**. Check logcat if it says unavailable; the native plugin logs the interceptor class and method.
3. Enable play/activity heartbeats for a test `PLAY_ON_DESKTOP` quest you have accepted. First heartbeat should return credited progress instead of HTTP 401.
4. Claim a completed quest with the new claim body; if it returns 400 the plugin retries `{}`.
5. Test guided VPN: connect a VPN to a country listed for a locked quest, keep it connected, tap Run a scan now, confirm the quest appears in the Quests tab and can be enrolled.

Only claim native features work after step 2 and 3 pass on device.

## Research and design

- `docs/research-2026-12-26-regions-play-badges.md`
- `docs/superpowers/specs/2026-12-26-valenced-quests-v3-native-badges-design.md`
- `docs/superpowers/plans/2026-12-26-quest-completer-v3-regions-and-desktop-identity.md`

## Credits and license

GPL-3.0-or-later. Protocol knowledge adapted from KornolQuest Mobile / Questify (Talya, Etorix and contributors), Venus Patches, Orion public docs, and the discordquest.com public catalog.
