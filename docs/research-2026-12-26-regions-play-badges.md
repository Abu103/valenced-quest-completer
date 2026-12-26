# Research: region quests, play time / Go Live, and badges

Date: 2026-12-26. Sources checked: Orion 4.11.x, QuestMaster, KornolQuest, Discord Quest Helper, Discord Quest Manager, Discord Quest Phantom 1.3.0, Venus Patches (Quest Completer + Badge Completer), BadgeFarmer, api.discordquest.com live data.

## 1. Region-specific quests

### Facts

- Quest eligibility follows the request IP (country Discord sees), not locale headers. Phantom measured 22 locales returning the same quest set. Discord Support: ineligible regions cannot complete the quest. Reddit: VPN to USA exposes extra quests.
- `GET /quests/@me` returns `quests`, `excluded_quests` (IDs only: withheld for region/platform/eligibility/replaced campaigns), `quest_access_suspended_until`, `quest_enrollment_blocked_until`. Discord rate-limits this endpoint: 2-3 request burst then 429 with `retry_after` 5-10 s (Phantom).
- Full global catalog is public: `https://api.discordquest.com/api/quests` and `/api/regions`.
  - Live sample 2026-12-26: 1426 total quest configs, 72 active. Of the 72: 2 global, 39 region-restricted, 31 with no region entry; 24 age-gated. Includes: US 17, CA 4, UK 4, MX/ES/DE/FR/IT 2 each, etc.
  - `/api/regions` entries: `{ id, replacement_id, show_age_gate, is_global, regions: { include, exclude } }`.
- Discord Quest Helper shows a Global Quests tab from this catalog with region filters and restrictions, and can only open a quest in Discord; enrollment still needs eligibility.
- Discord Quest Manager (Vencord) uses a local ExpressVPN MCP server to switch regions, calls `/quests/@me` per region, and auto-enrolls whatever appears.
- Phantom sweeps local egress + regional proxies, unions by quest id, and routes each quest's enroll/progress calls through the proxy that discovered it. Reason: the enrollment fields include `traffic_metadata_sealed` from the quest list, and that sealed blob is bound to the IP that fetched it.
- Current desktop client enroll/claim body shape (Orion): `{ platform: 0, location: 11, is_targeted: false, metadata_sealed: null, traffic_metadata_sealed: <quest.trafficMetadataSealed> }`. Our v2 plugin still sends the phone body (`location: 12`) plus QuestDataUtils sealed fields; returning the store's own `trafficMetadataSealed` is more accurate.
- Reddit reports: VPN extra quests work; some users disconnect VPN before claiming; frequent exit-node switching or claiming regional quests via VPN is mentioned in the suspension megathread as a possible signal (unproven, caution).

### Approaches

A. **Regional catalog browser + guided scan** (JS-only, low risk). Fetch and cache the discordquest.com catalog (12 h). New "All Quests" list: every active quest, reward, task, region flags, age gate, whether it is in your Quests tab. Filter by country, reward, task. For ineligible quests show "Available in US, CA. Connect a VPN to that country, keep it on, then Scan now." When the region view changes, `/quests/@me` returns the quest locally; the plugin then enrolls normally with the locally sealed blob. No proxy credentials, no country hopping inside the plugin.

B. **Automatic regional sweep with proxies / VPN** (desktop-first, higher complexity and risk). Desktop: per-proxy `/quests/@me` probes, union, route each quest through its proxy (Phantom / Quest Manager). Android/Valenced: the plugin cannot switch system VPN silently; it would need an embedded VPN or native proxy plumbing, or manual VPN + guided scan. Repeated exit-node switching and multi-country traffic from one token is the strongest signal tools emit.

C. **Direct enroll of out-of-region quests via API** (rejected). Eligibility is server-enforced and sealed metadata is IP-bound; no locale/header trick works.

Recommendation: A for Valenced now; B only as an optional desktop (Vesktop/Vencord) feature using proxies, and on Android stay with manual VPN + guided scan.

## 2. Play time, Go Live and other task types

### What current tools do

- **Orion** (780 stars, pushed 2026-12-09): userscript/Vencord; all 5 types incl. ACHIEVEMENT_IN_ACTIVITY via OAuth + discordsays; desktop play via fake process in RunningGameStore; stream needs real Go Live + another viewer, spoofs metadata only; video float timestamps/random cadence; Traffic queue with Retry-After; suspension/enrollment block; Orb-only filter; per-type concurrency.
- **QuestMaster** (local install, pushed 2026-12-24): auto accept/complete/claim, spoof speed profiles, reward filter, auto-claim with captcha solvers, redeem code capture, voice auto-join/invite for stream, panel, retry.
- **KornolQuest** (26 stars, Dec 07): universal Vencord/Equicord/Vesktop/web + mobile Revenge/Kettu; mobile play/activity heartbeats experimental/off.
- **Discord Quest Helper** (184 stars, Dec 17): Tauri; multi-account, CDP, game simulator, proxy, global catalog, notifications.
- **Quest Manager** (7 stars, Dec 02): background scan/enroll, VPN scanner, pause while in voice/playing/outside hours, schedule, stall handling, rewards ledger, dev bridge.
- **Phantom 1.3.0** (Dec 19): headless Go; regional proxy sweep, sealed enrollment, 429 pacing, concurrency 5, captcha LAN portal, HypeSquad badge; notes Dec 18 2026 auth/session change (bare tokens revoked; in-client plugins unaffected).
- **Venus Patches** (Android Morphe): Quest Completer handles video, PLAY_ON_DESKTOP, PLAY_ACTIVITY by sending Desktop-Windows identity: JS rewrites `X-Super-Properties`, `User-Agent`, sec-ch-ua, Origin/Referer, Accept-Language via HTTP `onRequestCreated`, and a native patch stops Discord's `ClientUserAgent$DiscordUserAgentInterceptor` from replacing the desktop UA (`keepDesktopQuestAgent`). Mobile activity quests (feature flag 36) are reported as phone, no spoof.
- **BadgeFarmer** (55 stars, pushed Dec 25): desktop only; Game Variety via `/science` (~4 s, 100 games), Game Time via live presence + 5-min heartbeats (1x time), Streaming via real Go Live + alt watching; notes mobile client alone does not count.

### Feasibility on Valenced Android

- **Video**: already done.
- **PLAY_ON_DESKTOP / non-mobile PLAY_ACTIVITY**: feasible only with a native Kotlin companion plugin that hooks Discord's native UA interceptor (Valenced provides Xposed-style hooks; classes are R8-renamed, need dexFinder/pattern hook), plus JS desktop headers and heartbeat body `{application_id, terminal:false}` (+ `executable_path` from `/applications/public`); `{terminal:true}` on stop. Proven by Venus, untested in Valenced. Needs JDK 25 + Android SDK platform 36 + Valenced API Maven + real device.
- **STREAM_ON_DESKTOP (Go Live)**: server validates a real Go Live and a viewer; spoofing metadata only works with a real stream active. On Valenced this means user screen shares in a voice channel with an alt watching, plus metadata patch; experimental and fragile. Vesktop/Vencord port can use Orion's proven approach.
- **ACHIEVEMENT_IN_ACTIVITY**: OAuth + proxy ticket + discordsays POST `{progress: target, quest_id}`; high enforcement risk; optional consent-gated future feature. ACHIEVEMENT_IN_GAME and console-only tasks are not automatable.
- Multiple video quests can run in parallel (Orion 2, Phantom 5); desktop games one at a time.

### Approaches

A. **JS-only Valenced now + desktop port for play/stream**. Quick, no Android build. Play/activity stay experimental/off. Build the Vesktop/Vencord adapter next for full play/stream.
B. **Valenced JS + native Kotlin companion** replicating Venus. Unlocks play/activity heartbeats and the badge plugin's desktop-spoofed `/science` + `/activities`. Requires native build environment and device verification; medium effort, real gain.
C. **Morphe-style full patch set**: not a Valenced plugin; out of scope.

Recommendation: B if native build/test is available; otherwise A first. Stream quests on Valenced only experimental; do stream on Vesktop.

## 3. Badges (separate standalone plugin)

- Venus Patches has a Badge Completer on Android: Game Time and Game Variety via desktop-spoofed `/science` events (`launch_game`, `running_game_heartbeat` every 5 min, initial/final) with the account's analytics token, plus `POST /activities` play time and gateway presence (`LOCAL_ACTIVITY_UPDATE` / `RUNNING_GAMES_CHANGE`); game catalog from `/games/detectable`; "Add hours now" backfills synthetic sessions capped 500 h/day; Account Age only shown. Same native UA interceptor hook is required. Does not do Streaming badge.
- BadgeFarmer (desktop) covers Game Time, Game Variety and Streaming (real Go Live + alt viewer). Requirements: data personalization on, activity sharing on, status not Invisible, NoTrack allows badge tracking.
- HypeSquad badge is instant pure REST (`POST /hypesquad/online`, houses 1-3), done by Phantom.
- Mobile-only app without desktop spoof is not counted for Game Time/Variety/Streaming (BadgeFarmer README).

### Approaches

A. **Valenced Badge Completer (JS + native companion)**: Game Variety (~minutes), Game Time (1x real time, presence + heartbeats + `/activities`), HypeSquad instant; optional "add hours" caution; Streaming not included or only user-driven Go Live + alt.
B. **Vesktop/Vencord badge plugin**: duplicate of BadgeFarmer; only useful if you want one codebase or extra features.
C. **Skip badges** unless the native hook is built.

Recommendation: A as a separate plugin only if the native hook path (2B) is chosen; share one native "desktop identity" plugin/library between Quest Completer and Badge Completer.

## Open decisions

1. Native Kotlin companion for Valenced (needed for play time, non-mobile activity, Android badges) or JS-only for now and desktop Vesktop port for those?
2. Region quests: catalog browser + guided VPN scan (A) or automatic proxy/VPN sweep too (B)?
3. Badges: separate Valenced plugin (needs native) or leave to desktop BadgeFarmer?
