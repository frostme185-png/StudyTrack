# CLAUDE.md

Context for Claude Code when working in this repo. This is a personal-use desktop app — prioritize data accuracy, customization, and self-serve insight over engagement/gamification mechanics (streak freezes, badges, social features) when proposing features.

## What this is

StudyTrack — Electron desktop app (ships for Windows and, since v1.5.4, macOS on Apple Silicon; see "Developing on macOS") that auto-tracks time spent studying on websites and native apps (e.g. Claude desktop), with a dashboard, subjects, floating widget, manual timer, and optional cloud sync across devices.

**Since 2026-12-08 the owner develops on a MacBook.** Windows machines only run installed copies and receive updates via electron-updater; releases are built by GitHub Actions (`.github/workflows/release.yml`), not on any local machine. On a fresh Mac clone, start with "Developing on macOS" below.

No framework, no bundler, no TypeScript — plain HTML/CSS/JS in the renderer, plain Node in the main process.

## Architecture

- `src/main/main.js` — single file containing everything in the main process: data load/save, the 1s auto-track polling loop, the manual timer's clock, native helper compilation, IPC handlers, tray, sticky widget lifecycle, daily reminder notifications, auto-updater.
- `src/main/preload.js` — contextBridge API exposed to renderers as `window.api`.
- `src/renderer/index.html` — main window, all in one file (inline `<style>` + `<script>`). A left sidebar navigates Overview / History / Subjects / Tracked apps / Settings (Ctrl+1…5, ⌘1…5 on macOS, where the sidebar labels switch to match); Account is reached from the sync status at the bottom of the sidebar, Debug from Settings → Advanced. See "Overview layout" below.
- `src/renderer/sticky.html` — floating widget: progress ring, mascot emoji, level icon, collapsible badge strip, running-manual-timer display, 6 themes.
- `src/renderer/shared.js` and `src/renderer/achievements.js` — plain `<script src>` includes loaded by **both** renderers, in that order, before their own inline scripts. With no build step this is the only way the two pages share code. `shared.js` holds `dateStr`/`todayStr`/`studyNow`/`setDayStartHour`/`monthStr`, `sessionKey`, `fmtClock` and `ACCENT_COLORS`; put anything else both pages need here rather than copying it.
- `src/renderer/tokens.css` — typography tokens linked by both pages (see Conventions).
- `design-mockups/` (untracked, not shipped) — the two HTML mockups from the 1.5.0 redesign; Option B is what was built.
- `src/renderer/firebase-config.js` — **gitignored**, contains real Firebase API key. Copy from `firebase-config.example.js` and fill in your own project to get login/sync working. Without it, everything except the Account tab works fine.

## Data model

`%APPDATA%\studytrack\data.json` on Windows, `~/Library/Application Support/studytrack/data.json` on macOS:
```
{
  sites: [{ name, color, domain, kind?, process? }],
  sessions: [{ domain, seconds, manual, date, device, hours?, updatedAt? }],
  deletedSites: [{ domain, deletedAt }], deletedSessions: [{ key, deletedAt }],
  taxonomy: { subjects, assign, aliases, updatedAt },   // see "Subjects and label merges"
  activeManual: { label, domain, accumSecs, idleSecs } | null,   // crash net, local only
  devices: { [deviceId]: { name, lastSync } },   // roster cache, see "Cloud sync"
  settings: { goalHours, autoTrack, idlePause, notifications, reminderHour,
              dayStartHour, streakColor, accentColor, dashTheme, titlebarStyle,
              showSticky, widgetTheme, startOnBoot, deviceId, deviceName, ... }
}
```

- **`domain`** is the universal tracking key for both websites and apps — an app entry stores `domain: "app:<process>"` so every existing piece of code keyed on `domain` (sessions, breakdown, sync merge) works for apps with zero extra plumbing. Real field for matching an app is `process` (exe name without `.exe`); `kind: 'app'` distinguishes it from a website entry.
- **`device`** = a per-install UUID (`settings.deviceId`). Used so cloud-sync merges never let one device's row get overwritten by another device's stale snapshot — see "Cloud sync" below.
- **`hours`** = optional `{hourOfDay: seconds}` map feeding the dashboard's Focus Heatmap. Recorded at capture time (auto-track buckets each tick by current hour via `liveHours`; the manual timer walks its duration backwards from stop-time in `hoursSpread()`) because a day-level total can't be split back into hours later. Rows from before this field existed just lack it — the heatmap skips them rather than guessing a distribution. No field-level sync merge needed: `hours` rides along whole session rows, and each device is authoritative for its own rows.

## Personalization settings

All live under Settings → Display and are applied by `applySettings()` in `index.html`, which is also what the `settings-updated` IPC event re-runs — a new option must be handled there, not just in its own setter, or it won't survive a reload.

- **`streakColor`** picks the 4-step intensity ramp (`--sc1..4`) for the calendar and heatmap; **`accentColor`** independently picks `--accent` for buttons/toggles/tabs. They were one value once, which meant choosing a colour visibly changed the widget but nothing on the dashboard. `ACCENT_COLORS` lives in `shared.js` and is read by both pages; `STREAK_PALETTE` (the 4-step ramps) stays in `index.html`, which is the only page that needs it. The two used to be separate identical tables, one per renderer, so adding a colour to one left the other silently falling back to green.
- **`dashTheme`** (`default` | `glass`) and **`titlebarStyle`** (`mac` | `windows`) are both applied as `data-` attributes on `<body>`, with all the actual styling in CSS. The titlebar keeps **one** set of buttons wired to one set of IPC calls; the Windows style only reorders them with flex `order` and reshapes them, so don't add a second markup block for it. `mac` stays the default so existing installs don't change appearance on update.

## Tracking mechanics (the part most likely to break)

- `tick()` runs every 1s in main.js, calls `getActiveWindowInfo()` → `{ proc, title }` for the foreground window.
- Fast path: a tiny native helper (`WINHELPER_CS`, compiled with `csc.exe` on first run, cached in `%TEMP%`) — falls back to a PowerShell one-liner if no C# compiler is found.
- **Cache invalidation gotcha (already fixed once, watch for regressions):** the compiled helper is cached by content hash (`WINHELPER_HASH` in main.js) precisely because editing `WINHELPER_CS` without bumping anything used to silently keep using the stale cached `.exe` forever — this broke website auto-track for a while (title came back empty) while app-tracking partially worked by coincidence. If you touch `WINHELPER_CS` or `PS_SCRIPT`, the hash changes automatically and the cache self-invalidates — no manual step needed, but if tracking misbehaves after an edit, check `%TEMP%\studytrack_winhelper.*` first.
- **Titles are Unicode end to end.** `GetWindowText` is imported with `CharSet = CharSet.Unicode` and the helper/scripts write UTF-8 (`Console.OutputEncoding` / `[Console]::OutputEncoding`). Without both, Vietnamese/CJK titles came through as `?` or `Gi� Thi�n` — which also breaks title-keyword matching for websites with such titles. Keep both if you touch `WINHELPER_CS`, `PS_SCRIPT` or `PS_SCRIPT_APPS`.
- `matchSite(info)` — website entries match by domain keyword in title; app entries match by exact process name (case-insensitive). Shared keyword logic lives in `matchesByTitle()`.
- Cross-process string passing uses `\x01` as a field separator (titles/URLs can contain `|`, so plain pipe-delimiting was unsafe). When editing the PowerShell scripts, the separator is written as `` $([char]1) `` — don't try to type a literal control character into a string edit; use `[char]1` in PowerShell or `'\x01'` in JS.
- **Claude desktop's window title is always just "Claude"**, whatever conversation is open, so per-conversation or per-project tracking of it isn't possible from the title. Users get finer grouping by assigning it a subject instead.
- Only **two** PowerShell paths remain: `PS_SCRIPT` (foreground window, fallback for the native helper) and `PS_SCRIPT_APPS` (running-app list, runs only when the "Add app" picker opens). A third one used to walk the UI Automation tree to enumerate browser tabs for the manual timer — that's gone, see below.

- **Minimum visit (`MIN_VISIT_SECS`, 30s).** A focus visit shorter than this is discarded when it ends. The periodic flush waits until a visit reaches the minimum, so a short visit never touches disk and `flushAutoSession()` can drop all of `todayLiveExtra` safely. Don't let the periodic flush run before the minimum, or a discarded visit would already be half-written.
- **Auto-track stands down while a manual timer runs** (the `if (manualTimer)` block in `tick()`, plus a guard in `onTitleResolved()` for a lookup already in flight). Both used to count at once, so a manual hour with Claude open beside it logged up to two hours in one clock hour. The renderers show this as `pausedForManual` on `auto-track-update`.

## Single instance

`app.requestSingleInstanceLock()` runs at the very top of main.js, before `data.json` is loaded: a second launch hands off through `second-instance` (shows the running window) and returns from module scope without registering anything. Closing the window only hides it to the tray, so clicking the desktop icon while the app ran used to start a second full tracker writing the same `data.json`. That is easy to do right after logon, because the startup task waits 10s before it starts the app.

## Study day boundary

`settings.dayStartHour` (0–6, default 4): the study day ends at that hour, not at midnight, so a 23:00–01:00 session counts toward one evening. `todayStr()` in main.js and `studyNow()`/`todayStr()` in shared.js must agree. Renderer code that anchors on "today" starts from `studyNow()`, never `new Date()`. Only new sessions are dated this way; stored rows keep their date. `hours` buckets keep the real clock hour.

## Subjects and label merges

`appData.taxonomy = { subjects:[{id,name,color}], assign:{domain:subjectId}, aliases:{fromLabel:toLabel}, updatedAt }`, normalized by `normalizeTaxonomy()` in main.js and saved through `save-taxonomy`. It is a **view over `sessions[]`**: merging labels never renames stored rows. A rename would need tombstones plus new rows owned by other devices, and those devices would never adopt them (`apply-synced-data` only takes other devices' rows). Anything that groups time by item must go through `canonDomain()` (follows `aliases`), or a merged label shows up as its own row again. Only free-text manual labels can be merged away. A tracked item's key is what auto-track writes to, so aliasing it would hide time that is still being logged. Sync is whole-object last-writer-wins on `updatedAt`. UI: the Subjects page (Subjects / Assign & merge); the Overview breakdown tile has a Subjects/Items toggle.

## Manual timer

For study the auto-tracker cannot see at all: a PDF, a paper textbook, a lecture, time away from the machine.

It takes a **free-text label**, not a picker. It previously listed open browser *tabs*, enumerated through a UI Automation walk in PowerShell refreshed on a 10s interval — which meant the one feature meant for untrackable study could only name browser tabs, and could not express "the PDF I'm reading". It went unused. Don't reintroduce window/tab scanning here; suggestions come from `refreshTimerSuggestions()` using only in-memory data (past manual labels, most-recent first, then tracked item names).

**`resolveManualDomain()` must stay in the Start path.** Typing the name of something already tracked has to log against that item's real `domain` key — typing "Anki" stores `app:anki`, not the literal `"Anki"` — or manual time would accumulate in a second bucket beside the auto-tracked one and split the same activity across two rows in every breakdown, insight and chart.

### The clock lives in the main process

`manualTimer` in main.js, not the dashboard renderer. It was renderer-only once, and that single fact caused three separate failures: it kept counting invisibly while the window sat hidden in the tray (`window-close` only hides), the widget could never show it (sticky.html had the display code but nothing ever told it a timer was running), and quitting discarded the elapsed time outright because `before-quit` flushed the auto session only. Renderers now just render `manual-update` broadcasts and call `manual-start`/`manual-stop`/`manual-state`.

- **`tickManual()` runs before both early-returns in `tick()`.** Ahead of the `tickBusy` guard, or a slow window lookup (~1s on the PowerShell fallback) silently drops seconds off the timer; ahead of the idle return, because a manual session must keep counting while the machine is idle.
- **Idle is measured but never stops the clock.** This timer exists for study the machine can't observe, where an hour without input is normal and indistinguishable from having walked away. `idleSecs` is surfaced live on the widget and offered as a trim when stopping — the person who was there decides. Don't "fix" this into an auto-stop.
- **`stopManualTimer()` writes nothing.** It returns the elapsed/idle split; the renderer decides how much to keep and calls `log-session`. Keeps the trim decision in one place.
- **`appData.activeManual`** persists a running timer (every 30s) purely as a crash net. On startup `recoverManualSession()` banks it as a session rather than resuming — the app wasn't running in between, so neither was the clock. It's local-only: `syncWithCloud()` sends sites/sessions/tombstones and never touches it.

## Overview layout

The Overview (`#view-dash`) is a 6-column bento grid of `.tile`s (`s2/s3/s4/s6` spans; below 980px the 2/4-span tiles go full width). The **Week / Month / Year** switch in the titlebar sets `overviewRange`; `periodRange()` turns it into calendar dates anchored on `studyNow()` plus the same elapsed part of the previous period. Three things follow it: the period tile (`renderPeriod()`), the bars (`buildBarChart()`: per day for week/month with a dashed goal line, per month for year) and the breakdown donut (`buildSiteDist()`, which also flags the biggest unassigned item when it is ≥20% of the range; slice colours come from the theme's `--sc1..4` ramp by rank, not from each subject's own colour, with Unassigned/Other in neutral grey). The streak calendar fits as many weeks as its tile allows and rebuilds on resize. Insights all show at once in their tile, one compact line each (`insightRows`, `renderInsight()`) — a one-at-a-time carousel was tried and hid everything but the first. The sidebar's mini card mirrors today/goal, streak and level on every page — `setTodayStats()`, `setStreak()` and `buildLevel()` update it, so set those values through them, not by writing to `#s-streak` directly.

## Insights (Overview)

Self-serve analytics built from `sessions[]` already in memory — no extra tracking. Lives in `buildInsights()` in `index.html`, rendered into `#insightsBox`.

- **Trend vs last week** — anchored to the actual Monday-start calendar week (not a rolling 7-day window), comparing the same number of elapsed days on both sides so a partial current week isn't unfairly stacked against a full previous week. **`weekTotals()` is the single source of truth for this window** — both this insight and the Overview's week numbers read from it (the period tile uses `periodRange()`, the same Monday-start window), and `renderPeriod()` owns the ▲/▼ badge. They were separate before: the box summed a rolling 7 days while the arrow *inside the same box* was already calendar-week based, so the number and the percentage described different windows (the box read ~4× high). Don't reintroduce a second week calculation.
- **Goal hit-rate** — % of days in a trailing window that hit `goalHours`; window caps at 30 days but shrinks to days-since-first-session so a new install isn't penalized for days before tracking started. Only shown once ≥3 days of history exist.
- **Best weekday** — average seconds per occurrence (not total), so a weekday with more calendar occurrences in the data doesn't win unfairly.
- **Peak focus window** — best contiguous 3-hour block in the `hours` buckets, wrapping past midnight. Its share is measured against *bucketed* time, not all-time, because rows predating the `hours` field carry none and would deflate every percentage. Stays silent below 25% (a flat spread gives 3/24 ≈ 13%, so anything near that is a maximum picked out of noise, not a finding).
- **Habit shift** — biggest month-over-month move in one item's *share* of the month; share rather than raw seconds, so a busier month doesn't read as a change in what you're doing. Needs ≥30 min in both months and a ≥15-point move. Shares are zero-sum within a month, so a riser always has a mirror-image faller tied with it — ties break toward the riser, which is the more useful sentence ("Anki is new and already 66%" over the same fact told backwards).
- **Top item this month** — % share of this month's total time.
- **By subject** — top three subjects' share of this month. Only once subjects exist, and skipped when it would just restate the top-item line (one subject holding only that item).

Every per-item grouping here (habit shift, top item) runs through `canonDomain()`, so merged labels count as one item.

**User-facing text must go through `siteLabel()` / `siteIcon()`, never the raw `domain`.** `domain` is a storage key (`app:anki`); Insights used to print that verbatim beside a globe icon while the Time Breakdown right above it showed "Anki". Both helpers fall back sensibly for domains no longer in the tracked list, which still own history.

**Parsing a `date` key back into a `Date` must use `new Date(key + 'T00:00:00')`.** Bare `new Date("2026-08-18")` is parsed as *UTC* midnight, so anywhere behind UTC it lands on the previous local day — which silently shifts weekday attribution and displayed dates. Going the other way (Date → key) always goes through `dateStr()`, which mirrors main.js's `todayStr()`.

`sessions[]` stores one row per `domain`+`date`+`device` (merged, see `addOrMergeSession()` in main.js). There's no per-session start/end timestamp, so *session-length* insights ("longest unbroken stretch") still aren't possible without a data-model change — but time-of-day **is** available via the `hours` bucket map on each row (see Data model above), which is what the Focus Heatmap uses.

## Achievements (Level + Badges)

The one deliberate exception to the anti-gamification principle above — added on request, kept **non-punitive**: both are derived from cumulative, monotonically-increasing totals (all-time hours, current streak), so a level never drops and a badge, once earned, is never revoked. No streak-freezes, no loss mechanics.

Data + pure computation live in `src/renderer/achievements.js`, loaded by both pages after `shared.js` (it calls `dateStr()` from there) and before their own inline `<script>`.

- **Level** — 21 ranks by cumulative all-time study hours, defined in `LEVELS` (0h → 550h). 6 tiers (Sprout/Student/Diligent/Elite/Legend/Eternal); tiers 1-5 each split into 4 sub-ranks I-IV, tier 6 ("Eternal") is a single capstone rank with no sub-rank — mirrors Valorant's Radiant sitting alone above Immortal I-III. `computeLevel()`'s current/next lookup is index-generic so the tier/sub-rank split is just data, not special-cased in code.
- **Badges** — 10 one-time achievements defined in `BADGES`, each with a `kind` that `computeBadgeStates()` maps to a computed value: `hours` (total all-time hours: 10/50/100/500), `streak` (longest streak ever, via `longestStreak()` — not the current streak, which re-locked a badge after one missed day: 7/30/100 days), `sessions` (any session ever — "First Step"), `multisite` (max distinct sites/apps studied in one day, peak-so-far — "Multitasker"), `perfectweek` (any Mon-Sun week, scanned via `hasPerfectWeek()`, where every day hit `goalHours` — "Perfect Week"). Perfect Week still depends on the *current* `goalHours`, so computing alone isn't enough: earned badges are recorded in `appData.earnedBadges` (`{id: earnedAt}`, via `record-badges`, synced as a union keeping the earliest date) and `computeBadgeStates()` treats a recorded badge as earned. Only the dashboard records; the widget reads. All UI text (titles/labels) is English, matching the rest of the app.
- **Icons**: a complete set ships in `assets/badges/`, produced by `assets/badges/generate.js` — edit that and re-run `node assets/badges/generate.js` rather than hand-editing the SVGs, which it overwrites. Keeping 21 level icons generated is what holds them to one silhouette, one palette and one set of proportions. Design notes (why tier reads from shape+material and sub-rank from pip count, why Diligent is a gem and not a flame) are in `assets/badges/README.md`. Hand-drawn art dropped in under the same filename wins; missing files still fall back to a built-in emoji (`resolveAchievementIcon()`), so nothing breaks if one is deleted.
- **Overview** (`index.html`) — `buildLevel()`/`buildBadges()` render into `#levelCard`/`#badgeGrid` (collapsed behind the "n / 10 badges" button; the "Next badge" pill picks the locked badge with the most progress, using the `value` that `computeBadgeStates()` returns). Rebuilt at init and after cloud-sync merges only (same cadence as Insights/Streak/Bar chart) — not live-updated on every `stats-updated` tick.
- **Widget** (`sticky.html`) — the current Level icon is always visible in the site-row (`#levelIcon`); the 10-badge strip (`.badge-strip`, a fixed 5-column grid so all 10 show with no horizontal scrollbar) is collapsed by default and toggled via the 🏅 header button (`toggleBadgeStrip()`), which also **resizes the widget's actual OS window** via `window.api.setStickyExpanded()` → main.js's `set-sticky-expanded` handler (`STICKY_H_COMPACT`/`STICKY_H_EXPANDED`, 258/380px) rather than permanently reserving that space — deliberate choice so the always-on widget footprint doesn't grow. The 258/380 in sticky.html's `toggleBadgeStrip()` must stay in sync with main.js's constants. Rebuilt at init and on `stats-updated` (re-fetches full `sessions[]` via `getData()`, same "don't trust a stale cached aggregate" approach as `syncWithCloud()`).

## Cloud sync

- **Device roster** (`devices` in the cloud doc, Account tab → Devices). Each sync rewrites *this* device's entry `{ name, lastSync }`; every other entry keeps whichever copy — cached in `appData.devices` or in the cloud — reported most recently (`mergeDevices()`). Each device is authoritative for its own entry, same as its own session rows, so nothing needs reconciling; `deviceName` lives in local `settings` (settings never sync) and defaults to `os.hostname()`, exposed via `get-data`. The local cache is deliberate: a device still on a pre-roster version rewrites the whole cloud doc without `devices`, and the next sync from a current device restores the others from its cache. A device with sessions but no roster entry is a pre-roster version — the list still shows it from its session rows. A peer silent for over 2 days (`DEVICE_QUIET_MS`) is shown in amber: sync failures here were invisible twice before, noticed only as missing hours on another machine.

- Firebase Auth (email/password) + Firestore, loaded via CDN ES module imports directly in `index.html` (no npm package) — requires internet to load that script block; rest of the app works offline.
- Merge logic lives in two halves: renderer (`syncWithCloud()`) computes a dedup-union by `domain|date|manual|device` — `mergeSessions()` takes the **cloud** copy of another device's row (that device pushed it; our copy is an older snapshot) and the **local** copy of our own and legacy rows. It used to let a stale local copy win for every row, which could push an old value of another device's row back over its newer one. Main process (`apply-synced-data` handler) only ever *adopts* rows from **other** devices — it never lets a sync overwrite this device's own rows, because the renderer's snapshot can be stale by the time the Firestore round-trip finishes. Don't "simplify" this back to a blind overwrite — it was the cause of a visible time-jumping-backward bug.
- `syncWithCloud()` always re-fetches fresh data via `window.api.getData()` right before merging — don't let it merge from a cached renderer-side `appData` variable.
- **The 30s `autoSyncInterval` lives entirely in the main window's renderer, not the main process.** Closing the window via the titlebar ✕ only hides it (`mainWin.hide()`), so people who close-to-tray leave that renderer running hidden all day — and Chromium throttles hidden-renderer timers hard by default, which silently stalled the sync interval (auto-tracking itself kept working fine, since that's all in main.js and never throttled; only the Firestore push stopped). Symptom: a device tracks correctly all day, but another device syncing that evening sees none of it. Fixed with `backgroundThrottling: false` on `mainWin` plus a `trigger-sync` IPC event fired on `mainWin.on('show', ...)` so reopening the dashboard syncs immediately rather than waiting on a possibly-throttled tick. Don't remove either half — they cover different gaps (throttling disabled the whole time hidden vs. an instant catch-up sync when shown again).
- **First sync of a device with an account that already has data adopts the account** (`joinView()` in `syncWithCloud()`).
  - Every merge here is a union, so a fresh install's sample sites (Coursera, Khan Academy, YouTube, Duolingo) used to spread to every device on login, and YouTube then counted any video as study everywhere.
  - On first join, a local site is kept only if this device has logged time on it and the account doesn't have it. Cloud copies win for everything else, and so do the cloud's subjects.
  - Nothing local is tombstoned, so no other device loses anything. This device's own session rows still go up.
  - "First" means the account doesn't know this device yet: it isn't in the `devices` roster and the cloud has no rows with its `deviceId`. Devices that were already syncing stay on the ordinary union, and so does this one after its first push.
  - An empty account (no sites, no sessions) also gets the ordinary union, so the device's data is pushed up as is.
- **The daily goal is the one setting that syncs** (`goal: { hours, updatedAt }` in the cloud doc; `settings.goalHours` + `settings.goalUpdatedAt` locally). Other settings (colours, theme, widget, notifications) stay per device. Before this the Mac sat at the default 3h while Windows had its own goal, so goal-met days, the goal line, the hit-rate insight, the reminder and Perfect Week all differed per machine.
  - Last writer wins on `goalUpdatedAt`, which `save-settings` in main.js stamps when `goalHours` changes (the renderer's copy can be stale, so it never sets the stamp). `apply-synced-data` adopts only a newer goal and sends `settings-updated`.
  - A goal from before this has no stamp. At load, one that isn't the default 3h gets stamp `1`, so it beats another device's untouched default (stamp `0`) instead of tying with it.
  - A device's first join takes the account's goal, like its subjects.
  - A device on an older version rewrites the cloud doc without `goal`; the next sync from a current device puts its own back.
- **Site entries merge last-writer-wins on `updatedAt`** (`mergeSites()`), stamped by `add-site`/`update-site`. On a tie, including entries from before the field existed, the local copy wins, which is how every merge used to go. Before this a site edit never left the device that made it (a rename, a `processMac` link), because each device's own copy always won.
- **Site removal uses tombstones (`appData.deletedSites: [{domain, deletedAt}]`), not a plain delete.** `mergeSites()` in index.html is a pure union and has no concept of "removed" — without a tombstone, removing a site locally only lasted until the next `autoSyncInterval` tick (≤30s), because Firestore still had the old copy and the union merged it right back in. `remove-site` in main.js now records a tombstone; `mergeDeletedSites()` unions tombstones (keeping the newest `deletedAt` per domain) and the result is used to filter `mergedSites` before it's pushed to Firestore and applied locally. `add-site`/`update-site` clear a domain's tombstone (re-adding means the user wants it tracked again). Don't go back to a bare `sites.filter()` removal without the tombstone — it'll silently resurrect on the next sync.
- **Same tombstone pattern applies to individual sessions** (`appData.deletedSessions: [{key, deletedAt}]`, `key` = `sessionKey()` = `domain|date|manual|device`). Confirmed by reproducing it: manually deleting old/test rows straight out of `data.json` got pulled right back in on the next app launch because `mergeSessions()` is also a plain union and Firestore still had them. `mergeDeletedSessions()` mirrors `mergeDeletedSites()` and filters `mergedSessions` the same way before push/apply. **Session tombstones are time-aware**: a row is dead only if `row.updatedAt <= tombstone.deletedAt` (`isDeadSession()` in main.js, `isDead` in `syncWithCloud()`). `addOrMergeSession()` stamps `updatedAt` on every write, so studying the same item later on the same day after deleting its row revives the row instead of being silently swallowed by the old tombstone. Rows with no `updatedAt` (older data) count as 0, i.e. covered by any tombstone.

## History tab (day log + report)

`#view-history` in index.html, two modes:
- **Day log** — every row for one study day. Edit duration (`edit-session`), delete (`delete-session`, which writes a tombstone), or add forgotten time (`add-past-session`: manual row, ≥1 min, never a future date, label goes through `resolveManualDomain()` like the timer). **Only this device's rows (and legacy rows) are editable** — another device would overwrite the edit on its next push, since each device is authoritative for its own rows. Any row can be deleted: the tombstone travels. Editing scales the row's `hours` buckets proportionally (remainder on the largest bucket) so the heatmap stays consistent. Durations are parsed by `parseDuration()` (`1:30`, `90`, `90m`, `1h30`).
- **Report** — totals, active days, goal-met days and best day for a range (this/last week, this/last month, last 30 days, this year, all, custom), a breakdown by subject (with items) or by item via `canonDomain()`, and a chart per day (≤62 days) or per Monday-start week. A range starting before the first record is clamped to it so averages aren't diluted by days before tracking began.

After any change, `reloadAll()` re-reads data and rebuilds every view; don't patch `appData` in the renderer by hand.

## Testing changes (no test suite — drive the real app)

There are no unit tests. Changes are verified by launching the real `main.js` under Electron from a throwaway harness directory (outside the repo, e.g. the session scratchpad) that:
- copies the real `%APPDATA%\studytrack\data.json` into a fresh `userData` folder and calls `app.setPath('userData', …)` **before** `require(APP_MAIN)` — never touch the real `data.json`; a fresh `userData` also has no Firebase session, so nothing syncs to the cloud;
- stubs `app.setLoginItemSettings = () => {}` so a test run never rewrites the startup registration;
- waits ~4.5s, finds the window by URL (`index.html` / `sticky.html`), drives it with `webContents.executeJavaScript(...)` (e.g. `gotoView`, `setOverviewRange`, `addPastSession`), logs `console-message` level ≥2 as errors, and saves `capturePage()` screenshots;
- run as `REAL_DATA="$APPDATA/studytrack/data.json" APP_MAIN=<repo>/src/main/main.js ./node_modules/.bin/electron <harness-dir>` with a `package.json` of `{"name":"studytrack-e2e","main":"main.js"}`.

Gotchas: a stray `<harness-dir>.js` file next to the directory makes Electron load that file instead (it silently never runs); a killed run can leave orphan `electron.exe` processes that must be stopped before the next one; tests that need the foreground window will fight whatever the user is doing — don't steal focus repeatedly. Syntax-check the inline scripts by extracting each `<script>` block to an `.mjs` file and running `node --check`.

On macOS the same harness works with `REAL_DATA="$HOME/Library/Application Support/studytrack/data.json"` (if that file doesn't exist yet, seed the fresh `userData` with an empty or exported `data.json`). Auto-track works there through the Swift helper (see "Developing on macOS"), but the Windows paths don't run, so anything touching `WINHELPER_CS`, the PowerShell scripts or the shared matching code (`matchSite()`, `parseProcTitle()`) must still be checked on a Windows machine before tagging a release.

## Developing on macOS

### First-time setup on a fresh clone

1. `git clone https://github.com/frostme185-png/StudyTrack.git && cd StudyTrack` — `main` is the default branch and the one to work on.
2. `npm install` (never copy `node_modules` from Windows — Electron's binary is per-OS). **Then re-sign Electron** (below), or macOS kills it on launch.
3. Optional, for login/sync while developing: put `src/renderer/firebase-config.js` in place (copied by hand from a Windows checkout or extracted from an install's `app.asar`; never commit it, never paste it into chat). Without it everything except the Account tab works.
4. `npm start` opens the app. `start.bat` is Windows-only (elevation), ignore it on Mac.
5. Check that the repo secret `FIREBASE_CONFIG_JS` exists (`gh secret list`); the release workflow refuses to run without it. The owner sets it themselves: `gh secret set FIREBASE_CONFIG_JS < src/renderer/firebase-config.js`.

**Don't sign in with the real account under `npm start` on the Mac** unless that's intended: the Mac then joins the device roster and pushes its rows (manual sessions, edits, tombstones) into the real cloud data. For UI/feature work use the test harness above, whose fresh `userData` has no Firebase session.

### Electron gets blocked as "malware" (macOS 26)

The Electron 31 darwin-arm64 zip is only ad-hoc signed, and on macOS 26 its signature fails verification (`code has no resources but signature indicates they must be present`). The binary is SIGKILLed on launch (exit 137), Gatekeeper shows a malware warning, and `dist/Electron.app` then disappears. Also seen: under Node 26, Electron's `install.js` exits before extraction finishes and never writes `path.txt`. Fix (re-run after every `npm install` that reinstalls Electron):

```
cd node_modules/electron
rm -rf dist && mkdir dist
ditto -x -k ~/Library/Caches/electron/*/electron-v31.7.7-darwin-arm64.zip dist
mv -f dist/electron.d.ts . 2>/dev/null
codesign --force --deep --sign - dist/Electron.app
printf 'Electron.app/Contents/MacOS/Electron' > path.txt
```

Check with `./node_modules/.bin/electron --version`. The cached zip's checksum matches `checksums.json`, so the download isn't the problem.

### What works on macOS today (unpackaged, `npm start`)

- **Auto-track.** `getActiveWindowInfoMac()` runs a small Swift helper (`src/main/machelper.swift`). A packaged build ships it precompiled at `Contents/Resources/machelper` (built by `scripts/after-pack.js`), so users don't need the Command Line Tools. A dev run compiles it with `swiftc` into `$TMPDIR/studytrack_machelper`, cached by a hash of the source, the same self-invalidating scheme as `WINHELPER_HASH`. The frontmost app comes from `NSWorkspace` and the window title from Accessibility `AXFocusedWindow`/`AXTitle`, written as `proc\x01title`. Until the helper is built, or if the Command Line Tools are missing, it falls back to `osascript` (`OSA_FRONT`). `xcode-select -p` is checked first, because calling `/usr/bin/swiftc` without the CLT pops Apple's install dialog. Debug shows "Native helper" or "AppleScript fallback".
- **`proc` is the bundle's executable name**, not `localizedName`: Apple's own apps get translated names under a Vietnamese locale. Claude is `Claude` on both OSes, so it matches. Apps named differently per OS are linked through `processMac` (next bullet).
- **Per-OS process names.** An app entry may carry `processMac`, which is used only for matching: `siteProcess()` returns `processMac || process` on darwin and `process` elsewhere. `domain` never changes, because it is the session key. On a Mac, the Tracked apps picker edits `processMac`: editing a Windows-created `chrome` entry and picking `Google Chrome` links them, and a new entry added on the Mac gets both fields. `normalizeSiteEntry(site, prev)` keeps an existing app entry's `domain` when it is edited, so re-picking the process on either OS doesn't orphan its history. Before this, an edit that changed the process moved the entry to a new key.
- **Accessibility permission.** Without it the title is empty but `proc` still resolves, so app entries track and website entries don't. `checkAccessibility()` polls `systemPreferences.isTrustedAccessibilityClient` every 5s and sends `accessibility`. `index.html` shows `#axBanner` while it's `false`, with a button that prompts and opens the Accessibility pane (`request-accessibility`). The permission belongs to the responsible process: Terminal under `npm start` from a terminal, the app itself when packaged.
- **"Add app" picker.** `getRunningAppsMac()` lists regular apps (helper `apps` mode, or System Events), excluding Electron, StudyTrack and Finder.
- **Icons.** `icon.ico` has no source and stops at 256px, so the artwork is redrawn as vectors in `assets/icons/generate.js`. The script measures its geometry off `icon.ico` and places it on Apple's icon grid (824px body on a 1024px canvas). On a Mac it writes:
  - `assets/icon.icns` for the build (`build.mac.icon`);
  - `assets/icon.png` (512px), which is `ICON_PATH` on darwin and the Dock icon under `npm start` (`app.dock.setIcon`);
  - `assets/trayTemplate.png` + `@2x`, a monochrome menu-bar glyph that macOS recolours for light/dark menu bars because the name ends in `Template`.

  Like the badge icons, edit the script and re-run `node assets/icons/generate.js` instead of editing the outputs (it rasterises with `sips` and `iconutil`). Windows still uses `icon.ico` unchanged.
- **Widget** (`createStickyWindow()` darwin branch, `html.mac` in `sticky.html`), styled after the system's desktop widgets:
  - The window is opaque with `vibrancy: 'popover'` (`visualEffectState: 'active'`) and `roundedCorners`, so the system supplies the blurred material, corners and shadow. A transparent window can only blur its own web content, never the desktop behind it. The card drops its own border, radius and shadow there, and the default (`minimal`) theme lets the material show through with translucent label colours, because solid greys lost contrast as the material shifted with the wallpaper.
  - It's an ordinary-level window, behind whatever window is in use. `settings.stickyOnTop` (Settings → Display, Mac only) restores the always-on-top overlay; toggling it recreates the window in `save-settings`. Electron's `type: 'desktop'` was tried for a real desktop-widget layer: it puts the window below the desktop, where it can't be clicked.
  - The window follows the card's real height (`fitWindowToCard()` → `set-sticky-height`), because the 258/380px heights were measured against Windows fonts and left an empty band under the card on the Mac. Windows keeps the transparent always-on-top window and fixed heights.
- **Notifications go through `notifyMac()`**, which runs `osascript` `display notification`. Electron 31 posts through `NSUserNotificationCenter`, which shows nothing on macOS 27 while its `show` event still fires, so every notification (goal reminder, manual-timer nudge, update ready) was silently lost. An AppleScript notification can't call back into the app, and macOS shows it as Script Editor's, so clicking it opens Script Editor; anything actionable needs its own place in the UI, like the update banner. Windows still uses Electron's `Notification`.
- **The widget is left out of the Dock icon's window list** (`excludedFromShownWindowsMenu`). macOS lists every window there, and the widget showed as a second "studytrack" beside the dashboard. `sticky.html` also has a `<title>` now.
- **Dock click** (`activate`) shows the hidden main window. The Dock icon stays while the window is hidden, as in most Mac apps. It isn't a menu-bar-only app (`app.dock.hide()`).
- **App menu** (`buildMacMenu()`, darwin only):
  - Without our own menu, Electron's default one applies. Its ⌘W destroyed the main window, and with it the renderer that runs the cloud-sync interval, so sync stopped until the window was reopened. ⌘W on the widget also left `showSticky` on with no widget.
  - Close (⌘W) now does what the ✕ buttons do: it hides the main window or turns the widget off through `setStickyEnabled(false)`.
  - The Edit menu is what makes ⌘C/⌘V work in inputs. Settings… is ⌘, and Quit is ⌘Q (`before-quit` banks both sessions).
  - Reload/DevTools appear only unpackaged.
- `compileWinHelperAsync()` (csc.exe), `setStartupTask()` (schtasks) and `setAppUserModelId` only run on win32.

- **Launch at startup** (`syncLoginItemMac()`): a login item through `setLoginItemSettings({ openAtLogin })`, Electron's SMAppService type on macOS 13+.
  - The system list is the source of truth. The user can turn the item off in System Settings → General → Login Items, so at launch `loginItemFromSystemMac()` copies the system state into `settings.startOnBoot`. It does not re-register from the saved setting, which would override the user's choice.
  - If macOS holds the new item for approval (`status === 'requires-approval'`), the Login Items pane is opened.
  - A dev run never registers anything, because it would be the bare Electron.app opening an empty window at login. Settings shows a note under the toggle instead.
  - None of this is testable without a packaged build. The harness checked the logic by faking `app.isPackaged` and stubbing `get/setLoginItemSettings`.

Also works normally: dashboard, History, Subjects, Settings, manual timer, widget, idle detection (`powerMonitor`), sync.

### Plan: make the app run on macOS as well as Windows

All eight steps are done. See "What works on macOS today" above. Keep Windows behaviour byte-for-byte unchanged while doing this — every Windows install auto-updates to whatever ships. Suggested order:

1. **Foreground window on darwin.** Return the same `{ proc, title }` shape and keep `\x01` as the separator. Fast path: a small Swift helper compiled with `swiftc` on first run and cached by content hash, mirroring `WINHELPER_CS`/`WINHELPER_HASH` (frontmost app via `NSWorkspace`, window title via Accessibility `AXFocusedWindow`/`AXTitle`). Fallback: `osascript` (System Events frontmost process + its front window name). Both need the **Accessibility** permission (System Settings → Privacy & Security); detect a denied permission and surface it in the UI instead of silently tracking nothing. Browsers: Chrome/Safari/Arc can give the actual URL via AppleScript, which is more reliable than title keywords — optional, but `matchSite()` would then need to accept a URL.
2. **Process names differ per OS** (`chrome` vs `Google Chrome`, `Code` vs `Electron`…). An app entry's `domain` (`app:<process>`) is the session key, so the Mac must log the *same* key as Windows or one app's time splits into two rows. Add an optional per-platform match list on the site entry (e.g. `processMac`) used only by `matchSite()`, and keep `domain` unchanged. Don't use taxonomy aliases for this (they can't alias a tracked item's key, see "Subjects and label merges").
3. **Running-app list on darwin** for the "Add app" picker: `osascript` → System Events processes where `background only is false`.
4. **Icons:** add `assets/icon.icns` (or a 512×512+ `icon.png`) for the build and a template tray image (`assets/trayTemplate.png` + `@2x`) chosen by platform in `createTray()`/`ICON_PATH`.
5. **macOS app lifecycle:** dock click (`app.on('activate')`) should show the main window; `window-all-closed` must not quit (the app lives in the menu bar); consider `app.dock.hide()` if it should be menu-bar-only.
6. **Start on boot:** `app.setLoginItemSettings({ openAtLogin })` works on packaged macOS builds as is; the scheduled-task logic stays win32-only.
7. **Build/release:** done, see "Build / release". arm64 only, signed with a self-signed certificate, auto-updating through electron-updater. A Developer ID (paid) would add notarization, so Gatekeeper wouldn't ask on first open.
8. **Data path:** done.
   - `app.getPath('userData')` is `~/Library/Application Support/studytrack/` for both `npm start` and the packaged app. The packaged `package.json` has no top-level `productName` (only `build.productName`), so the app name is `name` = `studytrack`. This was checked by pausing the packaged app with `--inspect-brk` and reading `app.getPath`.
   - Don't add a top-level `productName`: it would move the data folder on every install, Windows included (`%APPDATA%\studytrack`).
   - Because dev and installed share the folder, and Electron's single-instance lock is per userData, the two can't run at once. The second one hands off to the first, so they never both write `data.json`.
   - `requestedExecutionLevel` is Windows-only.

## Build / release

Releases are built by **GitHub Actions** (`.github/workflows/release.yml`, `windows-latest`), triggered by pushing a `vX.Y.Z` tag. Nothing is built locally any more; a Mac can't produce the Windows installer without Wine (rcedit embeds the icon and the `requireAdministrator` manifest into the .exe — turning that step off would silently drop admin rights).

- **Release routine (from the Mac):** bump `version` in package.json, commit, `git tag vX.Y.Z`, `git push origin main vX.Y.Z`. The workflow checks the tag matches package.json, refuses if that release already exists, writes `firebase-config.js` from the `FIREBASE_CONFIG_JS` secret, runs `npm run release` with the workflow's `GITHUB_TOKEN`, then verifies that `app.asar` contains `firebase-config.js`, that `latest.yml` names the version, and that the release is published (not draft/prerelease) with `.exe`, `.blockmap` and `latest.yml`. Watch it with `gh run watch`. Installed copies pick it up through auto-update. **Never move or force-push a tag** — if a tagged commit needs changes, or a run fails after publishing, bump to the next patch version instead (v1.3.1, v1.3.2 and v1.5.3 exist as tags without releases for exactly this reason). If a run fails *before* publishing, fix on `main`, bump the patch version and tag again rather than re-tagging.
- Before tagging a change that touches tracking, test it on a Windows machine (`git pull` + `npm start` from a checkout there).
- **macOS dmg (job `release-mac`):**
  - **When it runs:** after the Windows job has published the release, on `macos-latest`. It only adds the Mac files to that release (`gh release upload --clobber`), so a failure never holds back the Windows update.
  - **Re-running it:** "Re-run failed jobs" works when the job failed for outside reasons. GitHub's macOS arm64 runners are sometimes short: v1.5.8's Mac job was cancelled twice with "The job was not acquired by Runner … even after multiple attempts", so just re-run. When the workflow itself needed a fix, a re-run doesn't help, because it uses the tagged commit's workflow and tags never move. Then run the workflow by hand from main for the existing tag (`gh workflow run release.yml -f tag=vX.Y.Z`): the Windows job is skipped, and the Mac job checks out the tag's code and builds it with main's workflow.
  - **CI keychain:** on the runner, codesign reported "no identity found" for a keychain it was only pointed at with `--keychain`, though that works on the dev Mac. The job therefore puts the temporary keychain on the search list and signs by the certificate's SHA-1, not its name.
  - **Build:** `npm run build:mac` (also works locally, output in `dist/`), targets `dmg` and `zip`. `build.mac.identity` is `null`, and `scripts/after-pack.js` compiles `machelper` into Resources and then signs the bundle. Without that re-sign, the bundle keeps Electron's signature, which no longer verifies after electron-builder edits the app, and Apple Silicon kills it on launch.
  - **Signing certificate.** Releases are signed with a self-signed code-signing certificate, "StudyTrack Self-Signed" (SHA-1 `403b1fad4f18790e4d7f0a9068e0b6a332700f6a`, valid until 2046). The job imports it into a temporary keychain from the secrets `MAC_CERT_P12` (base64 of the .p12) and `MAC_CERT_PASSWORD`, and `after-pack.js` signs with it when `STUDYTRACK_MAC_IDENTITY` is set (ad-hoc otherwise, e.g. a local build).
    - The app's designated requirement is then `certificate root = H"403b…"` instead of one build's hash, so it is the same in every version. That is what lets Squirrel.Mac accept the next version and macOS keep the Accessibility grant. macOS doesn't trust the certificate (`find-identity` shows `CSSMERR_TP_NOT_TRUSTED`); signing and both checks work regardless.
    - **Never sign a release with a different certificate**: installed Macs would refuse it as an update and stay on their version until the dmg is installed by hand. The verify step checks the hash for this reason.
    - The certificate and key live only on the owner's Mac in `~/.studytrack-signing/` (`studytrack-signing.p12`, `p12-password.txt`, `cert.pem`) and in the two secrets. Back that folder up; if it's lost, a new certificate means one more manual install on every Mac. The owner sets the secrets themselves: `base64 -i ~/.studytrack-signing/studytrack-signing.p12 | gh secret set MAC_CERT_P12` and `gh secret set MAC_CERT_PASSWORD < ~/.studytrack-signing/p12-password.txt`.
  - **Verify step:** checks `firebase-config.js` in the asar, `codesign --verify --deep --strict`, `machelper`, the dmg name, the certificate hash, the update zip and blockmap, and that `latest-mac.yml` names the version. The upload sends the dmg, zip and blockmap first and `latest-mac.yml` last, so a Mac never sees a feed pointing at a missing zip.
  - **Auto-update on macOS** (`initAutoUpdater()`). electron-updater downloads the zip and hands it to Squirrel.Mac, which checks the signature and swaps the bundle. Instead of the Windows dialog, `onUpdateReadyMac()` shows a banner on the dashboard (`#updBanner`) and a "Restart to update" item in the menu-bar menu, both calling `quitAndInstall()`, plus a notification. Otherwise it installs the next time the app quits (`autoInstallOnAppQuit` is true on darwin only). In the packaged Mac app the Windows dialog resolved at once with "Restart now" before anyone clicked, so updates restarted the app on their own; the cause wasn't found (the same dialog waits normally in a bare Electron app, even hidden). Tested end to end on 2026-12-10 with two local builds (9.0.0 → 9.0.1, own name and data folder, generic feed on localhost): install on quit, and restart into the new version through `quitAndInstall()`. The first real update through GitHub (1.5.8 → 1.5.9, installed on quit) kept the Accessibility grant.
  - Versions up to 1.5.7 are ad-hoc signed and have no Mac updater, so each Mac installs the first certificate-signed version by hand once (and grants Accessibility one last time).
  - **First open:** Gatekeeper blocks an app from an unknown developer. On recent macOS, use System Settings → Privacy & Security → "Open Anyway", or `xattr -dr com.apple.quarantine /Applications/StudyTrack.app`.
  - **Accessibility after updates:** kept from the first certificate-signed version on, since the signature's requirement no longer changes. An ad-hoc build (≤1.5.7, or a local build) changes it every time, and the banner asks again.
  - The afterPack hook also runs for the Windows build, where it returns immediately.

Notes that still apply to the build itself (and to a manual fallback build on Windows):

- `npm run build` → `electron-builder`, produces `dist/StudyTrack Setup x.x.x.exe`.
- **Local Windows builds require Developer Mode enabled** (Settings → Privacy & security → For developers) — without it, `electron-builder`'s winCodeSign extraction fails on symlink creation (non-admin accounts can't create symlinks otherwise).
- `assets/icon.ico` must exist (256×256) or the build fails outright.
- **`src/renderer/firebase-config.js` must exist before any release build.** It's gitignored, so a fresh clone lacks it, and the build still succeeds without it — shipping a release where cloud sync silently fails on every device that auto-updates. CI writes it from the `FIREBASE_CONFIG_JS` secret and fails if the secret is missing. If the original file is gone, extract it from a previous install's `resources/app.asar` (`npx asar extract-file`).
- Auto-update: `electron-updater`, checks GitHub Releases (`build.publish` in package.json points at `frostme185-png/StudyTrack`). Only active when `app.isPackaged` — never fires under `npm start`.
- `build.publish.releaseType: "release"` is set so `npm run release` auto-publishes instead of leaving a draft — electron-builder's GitHub provider defaults to `draft: true`, and `electron-updater` ignores draft/prerelease releases entirely, so a forgotten unpublished draft silently breaks auto-update for every other device until someone notices and clicks Publish on GitHub manually.
- Manual fallback only if Actions is unavailable: on a Windows checkout, the owner runs `npm run release` themselves with `GH_TOKEN` entered via `Read-Host` — never handle the token — then does the same checks the workflow's last step does.
- `requestedExecutionLevel: requireAdministrator` is intentional — reading other processes' window titles needs it.
- **Launch at startup is a scheduled task, not the Run key** (packaged Windows builds, `setStartupTask()` in main.js). With UAC on, Windows silently skips Run-key entries that need elevation at logon, so the Run key only ever worked on machines with UAC off. The task (`StudyTrack`, logon trigger, `HighestAvailable`) starts it elevated with no prompt. `ExecutionTimeLimit PT0S` and the battery flags are required: the task defaults kill the app after 72h and skip it off AC power. `syncLoginItem()` removes the Run entries (current and legacy names) so a UAC-off machine doesn't start two copies; it falls back to the Run key only if `schtasks` fails.

## Known environment quirks (not code bugs)

- Multiple `electron.exe` entries in Task Manager for one running app instance is normal (Chromium multi-process: main + GPU + renderer, etc).
- If `start.bat` (which relaunches itself elevated) was used, leftover admin-elevated `electron.exe` processes can survive and can't be killed from a non-elevated shell — they can also race-write `data.json`. Kill via Task Manager or reboot if test data looks inconsistent.

## Status (2026-12-10)

- Latest release: **v1.5.11** (same code as v1.5.10). On the Mac, notifications go through `notifyMac()` (osascript), and a downloaded update shows a "Restart to update" banner on the dashboard and an item in the menu-bar menu (see "Auto-update on macOS"). The owner's MacBook (device name "MacBook Air") got it by auto-update.
  - v1.5.11 (no code changes) checked the update path: the banner appeared and its button restarted into the new version. The "update ready" notification appeared too, but clicking it opens Script Editor, because an `osascript` notification belongs to Script Editor (see `notifyMac()`). The menu-bar item wasn't checked.
  - v1.5.8 was the first Mac release signed with the "StudyTrack Self-Signed" certificate and published with `latest-mac.yml` + zip, installed by hand on the MacBook as the last manual install. Its Mac job first failed twice for lack of a macOS runner and then on signing ("no identity found" on the runner); the workflow fix landed on main after the tag, and the Mac files were built with `gh workflow run release.yml -f tag=v1.5.8`.
  - v1.5.9 (no code changes) was the first real Mac update through GitHub: downloaded on launch, installed on quit, signature and Accessibility grant kept. Its "update ready" notification never appeared, which is how the Electron notification problem was found (see `notifyMac()`). 1.5.9 → 1.5.10 went the same way, Accessibility grant kept again.
- Earlier Mac-only releases, each installed by hand:
  - v1.5.5: the first-join sync rule (`joinView()`, see "Cloud sync"). A device's first sync with an account that already has data adopts the account's tracked list and subjects instead of pushing its sample sites up.
  - v1.5.6: the widget window fits its card on the Mac.
  - v1.5.7: the widget is styled after the system's desktop widgets, with the "Keep widget above windows" setting.
- v1.5.4 was the first release built by the release workflow and the first with a macOS dmg (`StudyTrack-1.5.4-arm64.dmg`) beside the Windows installer. It carries the whole macOS port, plus two changes that also reach Windows: site entries merge last-writer-wins on `updatedAt`, and editing an app entry keeps its `domain`. Tracking on Windows hadn't been re-tested on a Windows machine before it shipped, so check it there.
- **v1.5.3 is a tag without a release.** Its run stopped at the secret check before building, because `FIREBASE_CONFIG_JS` had been set from content that wasn't the real config. A fresh Mac clone has no `firebase-config.js`, so `gh secret set … < src/renderer/firebase-config.js` there fails or sends the wrong thing. After setting the secret, confirm with `gh secret list` that its update time is new before tagging. The real file now also exists on the dev Mac (gitignored).
- Development moved to the owner's MacBook; the Windows checkout at `D:\dev\StudyTrack-master\StudyTrack-master` is no longer where changes are made (pull there only to test tracking). macOS port: done and released in v1.5.4. Auto-track, the app picker, the Accessibility banner, tray and dock work unpackaged. All eight plan steps are done (see "Developing on macOS").
- A manual `npm run release` must run from the git checkout, never from the install folder (default `%LOCALAPPDATA%\Programs\StudyTrack`, but the installer lets you pick another — one machine has it at `D:\StudyTrack`), which has no real `package.json`. Checkout and install locations differ per machine; find them rather than assuming.
- Firestore security rules live in the Firebase Console; `firestore.rules` in the repo is a reference copy only (nothing deploys it). If you change the rules in the Console, update that file too.
- The owner writes to Claude in Vietnamese; reply in Vietnamese. All in-app UI text stays English.

## Conventions

- Comments explain *why*, not *what* — only added where the reasoning isn't obvious from the code itself (a past bug, a non-obvious constraint, a perf tradeoff). Don't add docstring-style comments.
- No build step for the renderer — keep it plain HTML/CSS/JS that runs unmodified in Chromium.
- **Typography comes only from `src/renderer/tokens.css`** (linked by both pages before their own `<style>`): `--font`, `--fs-xs/sm/md/base/lg/xl` (10/11/12/13/16/26px, 10px is the floor), `--fw-normal/semi/bold` and `--lh-tight/body`. Don't write a raw px font size or numeric weight — pick the nearest token; the only literals are emoji icon boxes and the streak labels' 13px line height that matches the cell grid. It also makes form controls inherit the page font (Chromium doesn't, which left every button/input/select in Arial). Section headers (`.sec-hd`, `.s-group-title`, `.t-hd`) share one style — sentence case, no uppercase — so write header text in sentence case.
