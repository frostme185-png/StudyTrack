const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, powerMonitor, screen, Notification, dialog, systemPreferences, shell } = require('electron')
const path = require('path')
const fs   = require('fs')
const crypto = require('crypto')
const os     = require('os')
const { exec, execFile } = require('child_process')
const { autoUpdater } = require('electron-updater')

// One copy at a time. Closing the window only hides it to the tray, so the
// desktop icon was easy to click while the app was already running, and each
// click started another full tracker writing the same data.json. A second
// launch now hands off to the running copy and exits before touching data.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  return   // CommonJS module scope: stop here, register nothing
}
app.on('second-instance', () => {
  if (mainWin) { mainWin.show(); mainWin.focus() } else if (app.isReady()) createMainWindow()
})

const DATA_PATH = path.join(app.getPath('userData'), 'data.json')

// ── Data ──────────────────────────────────────────────────────
function loadData() {
  try { if (fs.existsSync(DATA_PATH)) return JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')) } catch {}
  return {
    sites: [
      { name: 'Coursera',     domain: 'coursera.com',    color: '#378ADD' },
      { name: 'Khan Academy', domain: 'khanacademy.org', color: '#D4537E' },
      { name: 'YouTube Edu',  domain: 'youtube.com',     color: '#EF9F27' },
      { name: 'Duolingo',     domain: 'duolingo.com',    color: '#7F77DD' },
    ],
    sessions: [],
    deletedSites: [],
    deletedSessions: [],
    settings: {
      goalHours: 3, autoTrack: true, idlePause: true,
      notifications: true, startOnBoot: false,
      streakColor: 'green', accentColor: 'green', dashTheme: 'default',
      titlebarStyle: 'mac', showSticky: true,
    }
  }
}
// Write to a temp file then rename — rename is atomic on the same volume, so a
// crash/power-loss mid-write can't leave data.json half-written/corrupted.
function saveData(d) {
  try {
    const tmp = DATA_PATH + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2))
    fs.renameSync(tmp, DATA_PATH)
  } catch {}
}
let appData = loadData()
if (!Array.isArray(appData.deletedSites)) appData.deletedSites = []
if (!Array.isArray(appData.deletedSessions)) appData.deletedSessions = []
appData.taxonomy = normalizeTaxonomy(appData.taxonomy)
// { badgeId: earnedAt } — once earned, kept (see computeBadgeStates()).
if (!appData.earnedBadges || typeof appData.earnedBadges !== 'object') appData.earnedBadges = {}
// Last-known roster of devices on this account ({ [deviceId]: { name, lastSync } }),
// cached from the cloud so the Account tab can say which machine has gone
// quiet. Kept locally on purpose: a device still on a pre-roster version
// rewrites the whole cloud document without this field, and the cache is
// what lets the next sync from here put the other entries back.
if (!appData.devices || typeof appData.devices !== 'object') appData.devices = {}
// The daily goal is the one setting that syncs (see syncWithCloud()): last
// writer wins on goalUpdatedAt, stamped by save-settings. A goal set before
// this existed has no stamp; one that isn't the default 3h was clearly chosen,
// so it gets the weakest real stamp and wins over another device's untouched
// default instead of tying with it.
if (appData.settings.goalUpdatedAt == null) {
  appData.settings.goalUpdatedAt = (appData.settings.goalHours || 3) !== 3 ? 1 : 0
}

// Union of two earned-badge maps, keeping the earliest date for each badge,
// so a badge earned on any device stays earned on all of them.
function mergeEarnedBadges(a, b) {
  const out = { ...(a || {}) }
  for (const [id, t] of Object.entries(b || {})) if (!out[id] || t < out[id]) out[id] = t
  return out
}

// Subjects and label merges are a view over sessions[], never a rewrite of it:
//  - subjects: [{ id, name, color }]
//  - assign:   { <domain key>: <subject id> } — tracked items and manual labels alike
//  - aliases:  { <manual label>: <label it was merged into> }
// Rewriting stored rows to merge labels would need a tombstone per old row and
// fresh rows owned by other devices, which those devices would never adopt
// (apply-synced-data only takes other devices' rows, and their own copy keeps
// the old name). An alias map is reversible and syncs as one small object,
// last writer wins on updatedAt.
function normalizeTaxonomy(t) {
  t = t && typeof t === 'object' ? t : {}
  return {
    subjects: Array.isArray(t.subjects) ? t.subjects : [],
    assign:   t.assign  && typeof t.assign  === 'object' ? t.assign  : {},
    aliases:  t.aliases && typeof t.aliases === 'object' ? t.aliases : {},
    updatedAt: Number(t.updatedAt) || 0,
  }
}

// Stable per-install id so cloud-synced sessions can be tagged by the device
// that recorded them. Without this, merging two devices' sessions by
// domain/date/kind alone would let addOrMergeSession on device A silently
// absorb seconds that device B already recorded, double-counting on next sync.
if (!appData.settings.deviceId) {
  appData.settings.deviceId = crypto.randomUUID()
  saveData(appData)
}
const DEVICE_ID = appData.settings.deviceId

// Strips protocol/www/path so users can paste a full URL and still get a
// clean matchable domain (e.g. "https://www.coursera.org/learn/x" → "coursera.org").
function normalizeDomain(input) {
  let v = String(input || '').trim()
  if (!v) return v
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v
  try { return new URL(v).hostname.replace(/^www\./i, '').toLowerCase() }
  catch { return String(input).trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase() }
}

// Adds seconds to an existing same-domain/same-day/same-kind (auto vs manual)
// session instead of appending a new row every flush — keeps data.json from
// growing one entry per 30s tick and makes "Website Breakdown" sums accurate
// without needing to group at read time.
// Mirrors sessionKey() in index.html's sync code — identifies a session row
// for tombstoning, same shape used to key the merge-dedup map.
function sessionKey(s) { return `${s.domain}|${s.date}|${!!s.manual}|${s.device || 'legacy'}` }

// hours ({hourOfDay: seconds}) rides along the same row — it must be recorded
// at capture time because a day-level total can't be split back into hours later.
function addOrMergeSession(domain, seconds, manual, hours, date = todayStr()) {
  let row = appData.sessions.find(s => s.domain === domain && s.date === date && !!s.manual === !!manual && s.device === DEVICE_ID)
  if (!row) { row = { domain, seconds: 0, manual, date, device: DEVICE_ID }; appData.sessions.push(row) }
  row.seconds += seconds
  row.updatedAt = Date.now()
  if (hours) {
    row.hours = row.hours || {}
    for (const h in hours) row.hours[h] = (row.hours[h] || 0) + hours[h]
  }
}

// A session tombstone only kills what existed when it was made. Keys are
// domain|date|manual|device, so deleting today's row and then studying on
// would recreate the same key — a bare key match deleted that new time on the
// next sync. Rows carry updatedAt; a row written after the tombstone lives.
// Rows from before updatedAt existed count as 0, i.e. older than any tombstone.
// Mirrored by isDeadSession() in index.html.
function deadSessionMap(tombs) {
  const m = new Map()
  ;(tombs || []).forEach(t => { if (!m.has(t.key) || t.deletedAt > m.get(t.key)) m.set(t.key, t.deletedAt) })
  return m
}
function isDeadSession(s, dead) {
  const at = dead.get(sessionKey(s))
  return at !== undefined && (s.updatedAt || 0) <= at
}

// The manual timer runs continuously right up to the moment it's stopped, so
// its hour buckets can be recovered by walking the duration backwards from
// "now" across each hour boundary it crossed — no per-tick state needed.
function hoursSpread(seconds) {
  const hours = {}
  const end = Date.now()
  let t = end - seconds * 1000
  while (t < end) {
    const d = new Date(t)
    const next = new Date(t); next.setMinutes(60, 0, 0)
    const chunkEnd = Math.min(next.getTime(), end)
    const secs = Math.round((chunkEnd - t) / 1000)
    if (secs > 0) hours[d.getHours()] = (hours[d.getHours()] || 0) + secs
    t = chunkEnd
  }
  return hours
}

// ── Windows ───────────────────────────────────────────────────
let mainWin = null, stickyWin = null, tray = null

// macOS nativeImage can't decode .ico, which left the menu-bar icon blank.
const ICON_PATH = path.join(__dirname, '../../assets', process.platform === 'darwin' ? 'icon.png' : 'icon.ico')

function send(win, channel, data) {
  try { if (win && !win.isDestroyed()) win.webContents.send(channel, data) } catch {}
}

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1080, height: 760, minWidth: 880, minHeight: 560,
    frame: false, backgroundColor: '#1c1c1e',
    // Packaged builds get this from the .exe's own resource (electron-builder
    // embeds win.icon), but under `npm start` the process IS electron.exe, so
    // without this the taskbar/alt-tab shows the default Electron logo.
    icon: ICON_PATH,
    // backgroundThrottling:false — window-close only hides this window (see
    // 'window-close' handler below), it never destroys it, so people who
    // close-to-tray leave this renderer running hidden all day. Chromium
    // throttles hidden-renderer timers hard by default, which was silently
    // stalling the cloud-sync setInterval in index.html — auto-tracking kept
    // working fine (that's all in this main process, never throttled), but
    // the day's sessions never made it to Firestore until the window was
    // shown again, so another device syncing in the evening saw nothing.
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  })
  mainWin.loadFile(path.join(__dirname, '../renderer/index.html'))
  mainWin.on('closed', () => { mainWin = null })
  // Belt-and-suspenders alongside backgroundThrottling:false — sync the
  // moment the window is shown again instead of waiting for the next 30s
  // interval tick, so reopening the dashboard never shows stale totals.
  mainWin.on('show', () => send(mainWin, 'trigger-sync'))
}

// Widget stays this compact by default; only grows when the badge strip is
// toggled open (see 'set-sticky-expanded' below) — not a permanent resize.
const STICKY_W = 200, STICKY_H_COMPACT = 258, STICKY_H_EXPANDED = 258 + 122

function createStickyWindow() {
  const x = appData.settings.stickyX ?? 40
  const y = appData.settings.stickyY ?? 40
  const webPreferences = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  stickyWin = process.platform === 'darwin'
    // macOS: styled after the system's desktop widgets. A transparent window
    // can only blur its own web content, never the desktop behind it, so the
    // window is opaque-with-vibrancy instead: the real system material, the
    // system's rounded corners and shadow. It stays among ordinary windows
    // unless settings.stickyOnTop asks for the old floating overlay. The
    // system widgets' own layer (above the desktop icons, below windows)
    // isn't reachable: Electron's type 'desktop' puts the window under the
    // desktop, where it can't be clicked. Toggling recreates the window
    // (save-settings) so every option is set at creation.
    ? new BrowserWindow({
        width: STICKY_W, height: STICKY_H_COMPACT, x, y,
        frame: false, transparent: false, backgroundColor: '#00000000',
        vibrancy: 'popover', visualEffectState: 'active', roundedCorners: true,
        alwaysOnTop: !!appData.settings.stickyOnTop,
        resizable: false, skipTaskbar: true, hasShadow: true, webPreferences,
      })
    : new BrowserWindow({
        width: STICKY_W, height: STICKY_H_COMPACT, x, y,
        frame: false, transparent: true, alwaysOnTop: true,
        resizable: false, skipTaskbar: true, hasShadow: true, webPreferences,
      })
  // macOS lists every window in the Dock icon's menu; the widget showed there
  // as a second "studytrack" beside the dashboard.
  if (process.platform === 'darwin') stickyWin.excludedFromShownWindowsMenu = true
  stickyWin.loadFile(path.join(__dirname, '../renderer/sticky.html'))
  stickyWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false })
  stickyWin.on('closed', () => { stickyWin = null; rebuildTrayMenu() })
}

function createTray() {
  // The "Template" suffix makes macOS recolour it for light/dark menu bars,
  // and the @2x file beside it is picked up on Retina. Generated by
  // assets/icons/generate.js.
  const icon = process.platform === 'darwin'
    ? nativeImage.createFromPath(path.join(__dirname, '../../assets/trayTemplate.png'))
    : nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 })
  tray = new Tray(icon)
  tray.setToolTip('StudyTrack')
  rebuildTrayMenu()
  tray.on('click', () => { if (mainWin) mainWin.show(); else createMainWindow() })
}
function rebuildTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open StudyTrack', click: () => { if (mainWin) mainWin.show(); else createMainWindow() } },
    { label: stickyWin ? 'Hide widget' : 'Show widget', click: () => setStickyEnabled(!stickyWin) },
    ...(updateReadyVersion ? [{ label: `Restart to update (${updateReadyVersion})`, click: () => autoUpdater.quitAndInstall() }] : []),
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]))
}

// Single source of truth for the floating widget: the Settings toggle, the
// titlebar pin button, the widget's own ✕, and the tray menu item all call
// this — so toggling it from any one of them keeps the rest in sync (they
// used to be two disconnected states: a persisted setting and a runtime-only
// show/hide, which could disagree about whether the widget was "on").
function setStickyEnabled(enabled) {
  appData.settings.showSticky = enabled
  saveData(appData)
  if (enabled) { if (!stickyWin) createStickyWindow(); else stickyWin.show() }
  else if (stickyWin) { stickyWin.destroy(); stickyWin = null }
  rebuildTrayMenu()
  send(mainWin, 'settings-updated', appData.settings)
}

// ── Native window-info helper ──────────────────────────────────
// Spawning `powershell -Command "Add-Type ..."` every tick was costing
// 1000-1200ms PER CALL (Roslyn/csc compiling the inline C# fresh each time),
// which is *slower than the 1s poll interval itself* — that's what caused
// the visible jitter/resets. Fix: compile a tiny native helper .exe ONCE
// (cached in temp, reused across app launches) and just run that directly
// each tick — no PowerShell, no compile, typically <30ms.
// Only handles "title" (the 1s auto-track hot path); listing running apps for
// the "Add app" picker stays on PowerShell (PS_SCRIPT_APPS), since it runs
// only when that picker is opened.
// Window titles must come back as UTF-16 → UTF-8 end to end: GetWindowText
// without CharSet.Unicode binds to the ANSI GetWindowTextA (Vietnamese and
// CJK characters become "?"), and the console writes in the OEM codepage
// while Node decodes stdout as UTF-8 ("Gi� Thi�n"). The PowerShell
// fallbacks below set the same two things.
const WINHELPER_CS = `
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Diagnostics;

class WinHelper {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

  static void Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    IntPtr h = GetForegroundWindow();
    StringBuilder sb = new StringBuilder(512);
    GetWindowText(h, sb, 512);
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    string proc = "";
    try { proc = Process.GetProcessById((int)pid).ProcessName; } catch {}
    Console.WriteLine(proc + "" + sb.ToString());
  }
}
`.trim()

let winHelperExe   = null      // path once compiled/found, else null (fallback to PowerShell)
let trackingMethod = 'powershell'   // 'native' | 'powershell' — surfaced in the Debug tab

function setTrackingMethod(m) {
  trackingMethod = m
  send(mainWin, 'tracking-method', m)
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ]
  return candidates.find(p => fs.existsSync(p)) || null
}

// Compiles the helper once in the background; until it's ready (or if it can't
// be compiled), getActiveWindowInfo falls back to PowerShell.
// A "failed" marker is cached so a machine without csc.exe doesn't retry (and
// wait out the same failure) on every single app launch.
// Hash of the current WINHELPER_CS source, stored alongside the compiled
// .exe — lets us tell a stale cached binary (compiled from an older version
// of this source, e.g. before it learned to also emit the process name)
// apart from an up-to-date one. Without this, editing WINHELPER_CS here
// would silently keep using the old cached .exe forever, since the original
// cache check only asked "does a file exist at this path", not "does it
// match what we'd compile today" — that's what broke website auto-track
// after the app-tracking feature added a proc/title separator to the output.
const WINHELPER_HASH = crypto.createHash('md5').update(WINHELPER_CS).digest('hex')

function compileWinHelperAsync() {
  if (process.platform !== 'win32') return
  const dir       = app.getPath('temp')
  const csPath    = path.join(dir, 'studytrack_winhelper.cs')
  const exePath   = path.join(dir, 'studytrack_winhelper.exe')
  const hashPath  = path.join(dir, 'studytrack_winhelper.hash')
  const failFlag  = path.join(dir, 'studytrack_winhelper.failed')
  const cacheIsCurrent = fs.existsSync(exePath) && fs.existsSync(hashPath) &&
    fs.readFileSync(hashPath, 'utf8') === WINHELPER_HASH
  if (cacheIsCurrent) { winHelperExe = exePath; setTrackingMethod('native'); return }
  if (fs.existsSync(failFlag)) { setTrackingMethod('powershell'); return }
  try {
    fs.writeFileSync(csPath, WINHELPER_CS, 'utf8')
    const csc = findCsc()
    if (!csc) { try { fs.writeFileSync(failFlag, 'csc.exe not found') } catch {}; setTrackingMethod('powershell'); return }
    exec(`"${csc}" /nologo /target:exe /out:"${exePath}" "${csPath}"`, { windowsHide: true, timeout: 15000 }, (err) => {
      if (!err && fs.existsSync(exePath)) {
        try { fs.writeFileSync(hashPath, WINHELPER_HASH) } catch {}
        winHelperExe = exePath; setTrackingMethod('native')
      } else { try { fs.writeFileSync(failFlag, String(err)) } catch {}; setTrackingMethod('powershell') }
    })
  } catch { setTrackingMethod('powershell') }
}

// ── PowerShell fallback (only used if the native helper isn't available) ──
const PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class ForeWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$h = [ForeWin]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[ForeWin]::GetWindowText($h, $sb, 512) | Out-Null
$procId = 0
[ForeWin]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
$proc = ''
try { $proc = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {}
"$proc$([char]1)$($sb.ToString())"
`.trim()

let psTempFile = null
function getPsFile() {
  if (psTempFile && fs.existsSync(psTempFile)) return psTempFile
  psTempFile = path.join(app.getPath('temp'), 'studytrack_win.ps1')
  fs.writeFileSync(psTempFile, PS_SCRIPT, 'utf8')
  return psTempFile
}

// Returns { proc, title } for the foreground window — proc is the raw exe
// process name (no ".exe"), used to match native-app tracked items by
// identity instead of by window title text (titles change, exe names don't).
function parseProcTitle(raw) {
  const [proc, ...rest] = raw.split('\x01')
  return { proc: (proc || '').trim(), title: rest.join('\x01').trim() }
}

function getActiveWindowInfo(callback) {
  if (process.platform === 'darwin') return getActiveWindowInfoMac(callback)
  if (process.platform !== 'win32') return callback({ proc: '', title: 'StudyTrack (non-Windows demo)' })
  if (winHelperExe) {
    return execFile(winHelperExe, ['title'], { timeout: 800, windowsHide: true }, (err, stdout) => callback(err ? { proc: '', title: '' } : parseProcTitle(stdout.toString())))
  }
  exec(
    `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${getPsFile()}"`,
    { timeout: 1200, windowsHide: true },
    (err, stdout) => callback(err ? { proc: '', title: '' } : parseProcTitle(stdout.toString()))
  )
}

// Lists currently running apps that have a visible top-level window — lets
// the "Add app to track" picker show real running apps (e.g. Claude desktop)
// instead of making the user type an exe name from Task Manager.
const PS_SCRIPT_APPS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WinEnum2 {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$SEP = [char]1
$excludeProcs = @('electron','studytrack','explorer','shellexperiencehost','searchhost','startmenuexperiencehost','textinputhost','applicationframehost','systemsettings')
$results = New-Object System.Collections.Generic.List[string]
$cb = {
  param($hWnd, $lParam)
  if ([WinEnum2]::IsWindowVisible($hWnd) -and [WinEnum2]::GetWindowTextLength($hWnd) -gt 0) {
    $procId = 0
    [WinEnum2]::GetWindowThreadProcessId($hWnd, [ref]$procId) | Out-Null
    $proc = ''
    try { $proc = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch {}
    if ($proc -and ($excludeProcs -notcontains $proc.ToLower())) {
      $sb = New-Object System.Text.StringBuilder 512
      [WinEnum2]::GetWindowText($hWnd, $sb, 512) | Out-Null
      $title = $sb.ToString().Trim()
      if ($title.Length -gt 0) { $results.Add("$proc$SEP$title") }
    }
  }
  return $true
}
[WinEnum2]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
$results -join "\`n"
`.trim()

let psAppsTempFile = null
function getPsAppsFile() {
  if (psAppsTempFile && fs.existsSync(psAppsTempFile)) return psAppsTempFile
  psAppsTempFile = path.join(app.getPath('temp'), 'studytrack_apps.ps1')
  fs.writeFileSync(psAppsTempFile, PS_SCRIPT_APPS, 'utf8')
  return psAppsTempFile
}

function parseAppList(raw) {
  const byProc = new Map()
  raw.split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
    const [proc, title] = line.split('\x01')
    if (!proc || !title) return
    const existing = byProc.get(proc)
    if (!existing || title.trim().length > existing.length) byProc.set(proc, title.trim())
  })
  return [...byProc.entries()].map(([proc, title]) => ({ proc, title }))
}

function getRunningApps(callback) {
  if (process.platform === 'darwin') return getRunningAppsMac(callback)
  if (process.platform !== 'win32') return callback([])
  exec(
    `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${getPsAppsFile()}"`,
    { timeout: 4000, windowsHide: true },
    (err, stdout) => callback(err ? [] : parseAppList(stdout.toString()))
  )
}

// ── macOS window-info helper ───────────────────────────────────
// Same shape as the Windows side: a small native helper (machelper.swift)
// with osascript as the slow fallback. Output keeps the proc\x01title shape.
// `proc` is the bundle's executable name, not localizedName: Apple's own apps
// get translated names under a Vietnamese system locale, and `proc` ends up
// in a tracked app's session key.
// The window title comes from the Accessibility API, which needs the
// Accessibility permission; without it the title is empty but `proc` still
// resolves, so app entries keep tracking and only website entries go blind —
// hence the permission is surfaced in the UI (see accessibility state below).
// A packaged build ships the helper precompiled in Resources (built by
// scripts/after-pack.js), so users don't need the Command Line Tools. A dev
// run compiles it once and caches it by content hash, so editing the source
// self-invalidates the cache (the WINHELPER_HASH lesson).
const MACHELPER_SRC = path.join(__dirname, 'machelper.swift')
let macHelperBin = null

// A cold swiftc run takes ~30s, so this runs in the background and the
// osascript fallback covers the gap. /usr/bin/swiftc is only a shim when the
// Command Line Tools are missing — invoking it pops Apple's install dialog —
// so `xcode-select -p` is checked first and a missing toolchain just stays on
// the fallback.
function compileMacHelperAsync() {
  if (process.platform !== 'darwin') return
  const bundled = path.join(process.resourcesPath, 'machelper')
  if (app.isPackaged && fs.existsSync(bundled)) { macHelperBin = bundled; setTrackingMethod('native'); return }
  let source
  try { source = fs.readFileSync(MACHELPER_SRC, 'utf8') } catch { setTrackingMethod('osascript'); return }
  const MACHELPER_HASH = crypto.createHash('md5').update(source).digest('hex')
  const dir      = app.getPath('temp')
  const srcPath  = path.join(dir, 'studytrack_machelper.swift')
  const binPath  = path.join(dir, 'studytrack_machelper')
  const hashPath = path.join(dir, 'studytrack_machelper.hash')
  const failFlag = path.join(dir, 'studytrack_machelper.failed')
  let cacheIsCurrent = false
  try { cacheIsCurrent = fs.existsSync(binPath) && fs.readFileSync(hashPath, 'utf8') === MACHELPER_HASH } catch {}
  if (cacheIsCurrent) { macHelperBin = binPath; setTrackingMethod('native'); return }
  setTrackingMethod('osascript')
  // The fail marker carries the hash, so a fixed helper source gets retried.
  try { if (fs.readFileSync(failFlag, 'utf8') === MACHELPER_HASH) return } catch {}
  execFile('xcode-select', ['-p'], { timeout: 5000 }, err => {
    if (err) { try { fs.writeFileSync(failFlag, MACHELPER_HASH) } catch {}; return }
    try { fs.writeFileSync(srcPath, source, 'utf8') } catch { return }
    execFile('swiftc', ['-O', '-o', binPath, srcPath], { timeout: 180000 }, err2 => {
      if (!err2 && fs.existsSync(binPath)) {
        try { fs.writeFileSync(hashPath, MACHELPER_HASH) } catch {}
        macHelperBin = binPath; setTrackingMethod('native')
      } else {
        try { fs.writeFileSync(failFlag, MACHELPER_HASH) } catch {}
      }
    })
  })
}

const OSA_FRONT = `
tell application "System Events"
  set p to first application process whose frontmost is true
  set n to name of p
  set t to ""
  try
    set t to name of front window of p
  end try
end tell
return n & (ASCII character 1) & t
`.trim()

function getActiveWindowInfoMac(callback) {
  const done = (err, stdout) => callback(err ? { proc: '', title: '' } : parseProcTitle(stdout.toString()))
  if (macHelperBin) return execFile(macHelperBin, ['title'], { timeout: 800 }, done)
  execFile('osascript', ['-e', OSA_FRONT], { timeout: 1500 }, done)
}

// Mirrors PS_SCRIPT_APPS's exclusions: the app itself (Electron under
// `npm start`) and the desktop shell aren't things anyone studies in.
const MAC_EXCLUDE_PROCS = ['electron', 'studytrack', 'finder']

function getRunningAppsMac(callback) {
  const finish = list => callback(list.filter(a => !MAC_EXCLUDE_PROCS.includes(a.proc.toLowerCase())))
  if (macHelperBin) {
    return execFile(macHelperBin, ['apps'], { timeout: 4000 }, (err, stdout) => finish(err ? [] : parseAppList(stdout.toString())))
  }
  execFile('osascript', ['-e', 'tell application "System Events" to get name of every application process whose background only is false'],
    { timeout: 4000 }, (err, stdout) => {
      if (err) return finish([])
      finish(stdout.toString().split(',').map(s => s.trim()).filter(Boolean).map(proc => ({ proc, title: proc })))
    })
}

// Without the Accessibility permission macOS gives us no window titles at all,
// which looks exactly like "nothing is being tracked". Polled because granting
// it happens in System Settings with no event back to us.
let axTrusted = null   // null off macOS
function checkAccessibility() {
  if (process.platform !== 'darwin') return
  const now = systemPreferences.isTrustedAccessibilityClient(false)
  if (now === axTrusted) return
  axTrusted = now
  send(mainWin, 'accessibility', axTrusted)
}

// ── Tracking state (all in main process) ─────────────────────
let autoCurrentDomain = null   // domain being tracked right now
let autoAccumSecs     = 0      // seconds for current session (not yet flushed)
let todayLiveExtra    = 0      // live seconds not yet in sessions[] (auto)
let liveHours         = {}     // hourOfDay → unflushed seconds; mirrors todayLiveExtra, reset together
let lastFlushTime     = Date.now()
let trackInterval     = null

const FLUSH_MS = 30_000   // save to disk every 30s
// Shorter focus visits are discarded: alt-tabbing through a tracked app to
// copy something isn't study, and those blips were leaving day rows of a few
// seconds that cluttered every breakdown.
const MIN_VISIT_SECS = 30

function startTracking() {
  if (trackInterval) return
  compileWinHelperAsync()   // build the fast native helper in the background
  compileMacHelperAsync()
  checkAccessibility()
  if (process.platform === 'darwin') setInterval(checkAccessibility, 5000)
  // Poll every 1 second for responsive UI
  trackInterval = setInterval(tick, 1000)
}

let tickBusy = false

// ── Manual timer ──────────────────────────────────────────────
// Owned by the main process, not the dashboard renderer. It used to live
// entirely in index.html, which meant it kept counting invisibly while the
// window was hidden to the tray, the widget could never show it (sticky.html
// had the display code but nothing ever told it a timer was running), and
// quitting mid-session silently discarded the elapsed time — before-quit
// flushed the auto session only.
//
// `idleSecs` is measured but never used to stop the clock on its own: this
// timer exists for study the machine cannot observe — a paper book, a lecture
// — where zero input for an hour is the normal case, indistinguishable from
// having walked away. So it is recorded, surfaced live, and offered back at
// stop time as a trim, leaving the call to the person who was there.
let manualTimer = null   // { label, domain, accumSecs, idleSecs, notifiedAt }

const MANUAL_IDLE_AFTER  = 300      // seconds of no input before counting a second as idle
const MANUAL_REMIND_EVERY = 2 * 3600  // nudge this often while a timer runs

function manualState() {
  if (!manualTimer) return { running: false }
  return {
    running: true,
    label: manualTimer.label,
    seconds: manualTimer.accumSecs,
    idleSeconds: manualTimer.idleSecs,
  }
}

function broadcastManual() {
  const s = manualState()
  send(mainWin,   'manual-update', s)
  send(stickyWin, 'manual-update', s)
}

// Persisted so a crash or a forced quit can't take the session with it —
// cleared as soon as it's been written into sessions[].
function persistManual() {
  appData.activeManual = manualTimer
    ? { label: manualTimer.label, domain: manualTimer.domain, accumSecs: manualTimer.accumSecs, idleSecs: manualTimer.idleSecs }
    : null
  saveData(appData)
}

function stopManualTimer() {
  if (!manualTimer) return { seconds: 0, idleSeconds: 0 }
  const { domain, accumSecs, idleSecs } = manualTimer
  manualTimer = null
  persistManual()
  broadcastManual()
  return { domain, seconds: accumSecs, idleSeconds: idleSecs }
}

function tickManual(systemIdleSecs) {
  if (!manualTimer) return
  manualTimer.accumSecs += 1
  if (systemIdleSecs > MANUAL_IDLE_AFTER) manualTimer.idleSecs += 1

  // Still-running nudge. Fires on elapsed time rather than idle time so it
  // also catches "left it on and kept working in another app".
  if (appData.settings.notifications && Notification.isSupported()) {
    const due = Math.floor(manualTimer.accumSecs / MANUAL_REMIND_EVERY)
    if (due > 0 && due !== manualTimer.notifiedAt) {
      manualTimer.notifiedAt = due
      const title = 'StudyTrack — manual timer still running'
      const body = `"${manualTimer.label}" has been timing for ${Math.floor(manualTimer.accumSecs / 3600)}h. Stop it if you're done.`
      if (process.platform === 'darwin') notifyMac(title, body)
      else {
        const n = new Notification({ title, body, icon: ICON_PATH })
        n.on('click', () => { if (mainWin) { mainWin.show(); mainWin.focus() } else createMainWindow() })
        n.show()
      }
    }
  }

  if (manualTimer.accumSecs % 30 === 0) persistManual()
  broadcastManual()
}

function tick() {
  const idleSecs = powerMonitor.getSystemIdleTime()

  // Runs before BOTH early-returns below, and that ordering is load-bearing:
  //  - ahead of the tickBusy guard, because a slow window lookup (the
  //    PowerShell fallback costs ~1s per call) would otherwise skip this beat
  //    and quietly drop seconds off a hand-started timer;
  //  - ahead of the idle return, because a manual session keeps counting while
  //    the machine is idle — that's the paper-book case — and only books those
  //    seconds as idle as well.
  tickManual(idleSecs)

  // Auto-track stands down while a manual timer runs. Both used to count at
  // once — a manual "B1" hour with Claude open beside it logged up to 2h in a
  // single clock hour — so totals were inflated by the overlap.
  if (manualTimer) {
    if (autoCurrentDomain) flushAutoSession('manual')
    awayTicks = 0
    const p = { domain: null, pausedForManual: true, isIdle: false }
    send(mainWin,   'auto-track-update', p)
    send(stickyWin, 'auto-track-update', p)
    return
  }

  if (tickBusy) return   // previous PowerShell call hasn't returned yet — skip this beat
  const isIdle = appData.settings.idlePause && idleSecs > 300

  if (isIdle) {
    if (autoCurrentDomain) flushAutoSession('idle')
    awayTicks = 0
    send(mainWin,   'idle-state', true)
    send(stickyWin, 'idle-state', true)
    return
  }

  tickBusy = true
  getActiveWindowInfo(info => {
    tickBusy = false
    onTitleResolved(info)
  })
}

// Website-kind entries match by keyword-in-title, on the 1s auto-track path.
function matchesByTitle(site, titleLo) {
  const kw = site.domain.replace(/^www\./, '').split('.')[0].toLowerCase()
  return titleLo.includes(kw) || titleLo.includes(site.domain.toLowerCase())
}

// Matches the foreground window against tracked items. Website-kind entries
// match by keyword-in-title; app-kind entries match by exe process name
// instead, since a native app's title text varies per document/view (e.g.
// Claude's window title changes per conversation) but its process name doesn't.
function matchSite(info) {
  const sites   = appData.sites || []
  const titleLo = (info.title || '').toLowerCase()
  const procLo  = (info.proc  || '').toLowerCase()
  return sites.find(s => {
    if (s.kind === 'app') { const p = siteProcess(s); return !!p && procLo === p.toLowerCase() }
    return matchesByTitle(s, titleLo)
  })
}

// The same app has different process names per OS (chrome vs Google Chrome),
// but its `domain` is the session key, so it can't change per OS or one app's
// time splits into two rows. `processMac` is a match-only override; without
// one the Mac falls back to `process`, which already fits apps named the same
// on both (Claude, Anki).
function siteProcess(s) {
  return process.platform === 'darwin' ? (s.processMac || s.process) : s.process
}

// Tolerates brief "not matched" reads (PowerShell polling lag, momentary alt-tab,
// title not yet updated) for a few seconds before actually ending the session —
// otherwise a single flaky tick reset the whole session timer back to 0.
let awayTicks       = 0
let lastMatchedName = null
const GRACE_TICKS = 3   // seconds of "no match" tolerated before treating the site as left

function onTitleResolved(info) {
  const title = info.title
  send(mainWin, 'active-window', title)   // debug panel

  if (!appData.settings.autoTrack) {
    send(mainWin,   'idle-state', false)
    return
  }
  if (manualTimer) return   // lookup was in flight when the manual timer started

  // ── match against tracked sites/apps ──
  const matched = matchSite(info)

  if (matched) {
    awayTicks        = 0
    lastMatchedName  = matched.name
  } else if (autoCurrentDomain) {
    awayTicks++
  }

  // Still within grace period? keep counting the previous site instead of resetting.
  const effective = matched || (autoCurrentDomain && awayTicks < GRACE_TICKS
    ? { domain: autoCurrentDomain, name: lastMatchedName }
    : null)

  if (effective) {
    // switched site mid-session → flush old, start new
    if (autoCurrentDomain && autoCurrentDomain !== effective.domain) {
      flushAutoSession('switch', true)
    }
    autoCurrentDomain = effective.domain
    autoAccumSecs    += 1   // total seconds of this continuous session — only reset on switch/leave/idle
    todayLiveExtra   += 1   // seconds not yet written to disk — reset on every flush (periodic or full stop)
    const hr = new Date().getHours()
    liveHours[hr] = (liveHours[hr] || 0) + 1

    const todaySecs = todaySeconds() + todayLiveExtra

    const payload = {
      domain:        effective.domain,
      siteName:      effective.name,
      accumSecs:     autoAccumSecs,   // current session seconds (keeps counting across periodic flushes) — for the dashboard's session clock
      liveUnflushed: todayLiveExtra,  // seconds NOT yet on disk — this is what the widget should add on top of its saved total
      todaySecs,                      // total today (saved + live)
      title,
      isIdle:        false,
    }
    send(mainWin,   'auto-track-update', payload)
    send(stickyWin, 'auto-track-update', payload)  // ← sticky gets every tick

    // periodic flush: write progress to disk WITHOUT resetting the session timer
    if (Date.now() - lastFlushTime >= FLUSH_MS && autoAccumSecs >= MIN_VISIT_SECS) flushAutoSession('periodic', false)

  } else {
    // genuinely not on a study site (grace period exhausted)
    if (autoCurrentDomain) flushAutoSession('left', true)
    awayTicks = 0
    send(mainWin,   'auto-track-update', { domain: null, title, isIdle: false })
    send(stickyWin, 'auto-track-update', { domain: null, title, isIdle: false })
  }

  send(mainWin,   'idle-state', false)
}

// stop=true fully ends the session (switch/leave/idle/quit) and resets the session timer.
// stop=false is a periodic checkpoint write — keeps autoCurrentDomain/autoAccumSecs running.
function flushAutoSession(reason, stop = true) {
  if (autoCurrentDomain && autoAccumSecs < MIN_VISIT_SECS) {
    // A visit this short never reached disk (the periodic flush waits for
    // MIN_VISIT_SECS), so all of todayLiveExtra is this visit: drop it.
    if (stop) { todayLiveExtra = 0; liveHours = {} }
  } else if (autoCurrentDomain && todayLiveExtra >= 2) {
    addOrMergeSession(autoCurrentDomain, todayLiveExtra, false, liveHours)
    saveData(appData)
    lastFlushTime  = Date.now()
    todayLiveExtra = 0   // now counted in sessions[]
    liveHours      = {}
  }
  if (stop) {
    autoCurrentDomain = null
    autoAccumSecs     = 0
  }

  const payload = { todaySeconds: todaySeconds(), streak: streakDays() }
  send(mainWin,   'stats-updated', payload)
  send(stickyWin, 'stats-updated', payload)
}

// ── Helpers ───────────────────────────────────────────────────
// Local calendar date, NOT toISOString() (which is UTC and rolls over at
// local midnight minus the timezone offset — e.g. 7-8am for UTC+7/+8 —
// causing today's total to suddenly drop sessions logged just before that
// moment, then "catch up" as new ones land under the now-current date key).
// The study day ends at settings.dayStartHour, not midnight: a session that
// runs from 23:00 to 01:00 belongs to one evening. Splitting it at 00:00 put
// the tail on the next day, so one late night counted toward two days' streak
// and goal. Mirrors normDayStartHour()/studyNow() in shared.js.
const DEFAULT_DAY_START_HOUR = 4
function dayStartHour() {
  const h = appData.settings.dayStartHour
  return Number.isInteger(h) && h >= 0 && h <= 6 ? h : DEFAULT_DAY_START_HOUR
}
function todayStr() {
  const d = new Date()
  d.setHours(d.getHours() - dayStartHour())
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`
}
function todaySeconds() {
  const t = todayStr()
  return appData.sessions.filter(s => s.date === t).reduce((a, s) => a + s.seconds, 0)
}
function streakDays() {
  const dates = [...new Set(appData.sessions.map(s => s.date))].sort()
  if (!dates.length) return 0
  let streak = 0, cur = new Date(todayStr())
  for (let i = dates.length - 1; i >= 0; i--) {
    if (Math.round((cur - new Date(dates[i])) / 86400000) > 1) break
    streak++; cur = new Date(dates[i])
  }
  return streak
}

// ── Auto-update ───────────────────────────────────────────────
// Checks GitHub Releases (configured under "build.publish" in package.json)
// for a newer published version, downloads it silently in the background,
// then asks the user to restart — never interrupts an active session by
// restarting on its own. No-op when running unpackaged (npm start), since
// electron-updater requires a real installed/signed app to apply updates to.
// Not on macOS: electron-updater only applies updates to an app signed with a
// Developer ID, and the Mac build is ad-hoc signed (see scripts/after-pack.js),
// so it would download every release and then fail to install it.
function initAutoUpdater() {
  if (!app.isPackaged) return
  // macOS updates through Squirrel.Mac, which installs a version only if it is
  // signed by the same certificate as the running one (scripts/after-pack.js).
  // An ad-hoc local build fails that check; the error is ignored like a
  // failed check.
  if (process.platform === 'darwin') autoUpdater.on('error', () => {})
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = process.platform === 'darwin'

  autoUpdater.on('update-downloaded', info => {
    if (process.platform === 'darwin') return onUpdateReadyMac(info)
    dialog.showMessageBox({
      type: 'info',
      title: 'StudyTrack',
      message: 'A new update is available',
      detail: 'The update has finished downloading. Restart StudyTrack to install it?',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) autoUpdater.quitAndInstall()
    })
  })

  autoUpdater.checkForUpdates().catch(() => {})   // silent — no internet / no releases yet is fine
}

// macOS: not the Windows dialog. In the packaged Mac app that dialog resolved
// at once with "Restart now" before anyone clicked, so an update restarted the
// app on its own. A notification can't offer the restart either (notifyMac()
// can't call back), so the dashboard banner and the tray menu do. The update
// also installs whenever the app next quits (autoInstallOnAppQuit).
let updateReadyVersion = null
function onUpdateReadyMac(info) {
  updateReadyVersion = info?.version || 'A new version'
  rebuildTrayMenu()
  send(mainWin, 'update-ready', updateReadyVersion)
  notifyMac('StudyTrack — update ready',
    `${updateReadyVersion} installs the next time StudyTrack quits. To install it now, choose Restart to update in the dashboard or the menu bar icon.`)
}
ipcMain.on('install-update', () => { if (updateReadyVersion) autoUpdater.quitAndInstall() })

// macOS: Electron 31 posts notifications through NSUserNotificationCenter,
// which shows nothing on macOS 27 (the 'show' event still fires, so nothing
// looked wrong). AppleScript's display notification does show. It can't call
// back into the app, so a click on it does nothing for StudyTrack; text and
// title travel as arguments, never inside the script.
function notifyMac(title, body) {
  execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body], { timeout: 5000 }, () => {})
}

// ── Daily reminder ────────────────────────────────────────────
// Tracked separately from data.json (not persisted) — a missed/duplicate
// reminder across a restart is harmless, so it's not worth the disk write.
let lastReminderDate = null

function checkDailyReminder() {
  if (!appData.settings.notifications) return
  const reminderHour = appData.settings.reminderHour ?? 20
  if (new Date().getHours() < reminderHour) return   // not at the user's reminder hour yet
  const today = todayStr()
  if (lastReminderDate === today) return   // already reminded today
  const totalSecs = todaySeconds() + todayLiveExtra
  const goalSecs   = (appData.settings.goalHours || 3) * 3600
  if (totalSecs >= goalSecs) return        // goal already met
  lastReminderDate = today
  const remainingMin = Math.max(1, Math.round((goalSecs - totalSecs) / 60))
  const title = 'StudyTrack — goal not reached today'
  const body = `About ${remainingMin} more minutes to reach today's ${appData.settings.goalHours || 3}h goal.`
  if (process.platform === 'darwin') return notifyMac(title, body)
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body, icon: ICON_PATH })
  n.on('click', () => { if (mainWin) { mainWin.show(); mainWin.focus() } else createMainWindow() })
  n.show()
}

// ── Start on boot ─────────────────────────────────────────────
// On Windows the Run-key value name defaults to the AppUserModelId. Before
// 1.1.3 that was Electron's implicit "electron.app.StudyTrack"; setting it to
// com.studytrack.app made later toggles write a second value while the old
// one stayed behind, so the app launched twice at login. Pin the name so a
// future id change can't do that again, and remove the legacy value.
const LOGIN_ITEM_NAME = 'com.studytrack.app'
const LEGACY_LOGIN_ITEM_NAMES = ['electron.app.StudyTrack']

// Packaged Windows builds start at logon through a scheduled task, not the Run
// key. The exe is requireAdministrator (see package.json), and with UAC on,
// Windows silently skips Run-key entries that need elevation at logon, so the
// app never started on machines with UAC enabled and did on ones without it.
// A logon task with HighestAvailable starts it elevated with no prompt.
const STARTUP_TASK = 'StudyTrack'

function xmlEsc(s) { return String(s).replace(/[<>&'"]/g, c => ({ '<':'&lt;', '>':'&gt;', '&':'&amp;', "'":'&apos;', '"':'&quot;' }[c])) }

function startupTaskXml(exe, user) {
  // ExecutionTimeLimit PT0S: the default (72h) would kill a long-running app.
  // Battery flags off: the defaults skip the task, or stop it, off AC power.
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts StudyTrack when you sign in.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId><Delay>PT10S</Delay></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${xmlEsc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(exe)}</Command></Exec></Actions>
</Task>`
}

function setStartupTask(enabled) {
  const runKey = on => app.setLoginItemSettings({ openAtLogin: on, name: LOGIN_ITEM_NAME, path: process.execPath })
  if (!enabled) {
    execFile('schtasks', ['/Delete', '/F', '/TN', STARTUP_TASK], { windowsHide: true }, () => {})
    return
  }
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  const file = path.join(app.getPath('temp'), 'studytrack_task.xml')
  try {
    // schtasks reads task XML as UTF-16 LE with a BOM.
    fs.writeFileSync(file, Buffer.from('﻿' + startupTaskXml(process.execPath, user), 'utf16le'))
  } catch { runKey(true); return }
  execFile('schtasks', ['/Create', '/F', '/TN', STARTUP_TASK, '/XML', file], { windowsHide: true }, err => {
    fs.unlink(file, () => {})
    // Without the task, the Run key is still better than nothing: it works
    // wherever UAC is off.
    if (err) runKey(true)
  })
}

// macOS: a login item through SMAppService (Electron's default type on
// macOS 13+), and the system list is the source of truth. The user can switch
// it off in System Settings → General → Login Items, and re-registering it
// from our saved setting at every launch would override that, so the setting
// follows the system instead (loginItemFromSystemMac at startup).
// Unpackaged, the only thing to register is the bare Electron.app, which
// would open an empty Electron window at login, so dev runs do nothing.
function syncLoginItemMac(enabled) {
  if (!app.isPackaged) return
  app.setLoginItemSettings({ openAtLogin: enabled })
  // macOS may hold a new login item for the user's approval instead of
  // enabling it; it then does nothing until switched on in that pane.
  if (enabled && app.getLoginItemSettings().status === 'requires-approval') {
    shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension')
  }
}

function loginItemFromSystemMac() {
  if (process.platform !== 'darwin' || !app.isPackaged) return
  const st = app.getLoginItemSettings()
  const on = st.openAtLogin || st.status === 'enabled'
  if (!!appData.settings.startOnBoot !== on) { appData.settings.startOnBoot = on; saveData(appData) }
}

function syncLoginItem(enabled) {
  if (process.platform === 'darwin') return syncLoginItemMac(enabled)
  if (process.platform === 'win32') {
    LEGACY_LOGIN_ITEM_NAMES.forEach(name =>
      app.setLoginItemSettings({ openAtLogin: false, name, path: process.execPath }))
  }
  if (process.platform === 'win32' && app.isPackaged) {
    // The Run entry goes either way: where UAC is off it would start a second
    // copy alongside the task, and where UAC is on it never worked.
    app.setLoginItemSettings({ openAtLogin: false, name: LOGIN_ITEM_NAME, path: process.execPath })
    setStartupTask(enabled)
    return
  }
  // Unpackaged (npm start / electron .), process.execPath is the generic
  // electron.exe — without passing this app's path as an arg, Windows would
  // launch a blank Electron shell on login instead of StudyTrack. Packaged
  // builds don't need this since execPath already points at StudyTrack.exe.
  app.setLoginItemSettings({
    openAtLogin: enabled,
    name: LOGIN_ITEM_NAME,
    path: process.execPath,
    args: app.isPackaged ? [] : [app.getAppPath()],
  })
}

// ── IPC ───────────────────────────────────────────────────────
ipcMain.handle('get-data', () => ({
  ...appData,
  deletedSites: appData.deletedSites || [],
  deletedSessions: appData.deletedSessions || [],
  todaySeconds: todaySeconds() + todayLiveExtra,
  streak: streakDays(),
  trackingMethod,
  accessibility: axTrusted,
  platform: process.platform,   // the Tracked apps page edits processMac on darwin
  isPackaged: app.isPackaged,
  updateReady: updateReadyVersion,   // macOS: version waiting for a restart
  hostname: os.hostname(),   // default name for this device in the Account tab
}))

ipcMain.handle('save-settings', (_, s) => {
  const stickyWasEnabled = appData.settings.showSticky
  const onTopChanged = !!s.stickyOnTop !== !!appData.settings.stickyOnTop
  // The stamp is owned here, not by the renderer, whose copy can be stale.
  s.goalUpdatedAt = s.goalHours !== appData.settings.goalHours ? Date.now() : appData.settings.goalUpdatedAt
  appData.settings = s; saveData(appData); rebuildTrayMenu()
  if (!!s.showSticky !== !!stickyWasEnabled) setStickyEnabled(!!s.showSticky)
  else if (onTopChanged && process.platform === 'darwin' && stickyWin) { setStickyEnabled(false); setStickyEnabled(true) }
  send(stickyWin, 'settings-updated', s)
  syncLoginItem(!!s.startOnBoot)
  if (!s.autoTrack) flushAutoSession('settings-off')
  return true
})

// Running apps with a visible window — candidates for the "Add app to track"
// picker, excluding ones already tracked (so re-adding shows as unavailable).
// Registers the app in the Accessibility list (prompt) and opens that pane, so
// granting it is one toggle rather than a hunt through System Settings.
ipcMain.on('request-accessibility', () => {
  if (process.platform !== 'darwin') return
  systemPreferences.isTrustedAccessibilityClient(true)
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
})

ipcMain.handle('get-running-apps', () => new Promise(resolve => {
  getRunningApps(apps => resolve(
    apps.filter(a => !appData.sites.some(s => s.kind === 'app' && siteProcess(s)?.toLowerCase() === a.proc.toLowerCase()))
  ))
}))

// App-kind entries are keyed by domain = "app:<process>" so every existing
// session/breakdown/sync code path (all keyed on the generic `domain` string)
// works unchanged — no separate storage needed for native-app tracking.
// An existing app entry keeps its domain when edited: re-picking its process
// (e.g. linking a Mac-created entry to the Windows exe) must not move the
// key, or the history already logged under it would be orphaned.
// updatedAt lets mergeSites() take the newer copy of an entry, so an edit
// (a rename, a processMac link) reaches the other devices instead of each
// device's own copy winning forever.
function normalizeSiteEntry(site, prev) {
  if (site.kind === 'app') {
    const entry = { name: site.name, kind: 'app', process: site.process,
      domain: prev?.domain || `app:${site.process.toLowerCase()}`, color: site.color, updatedAt: Date.now() }
    const mac = site.processMac ?? prev?.processMac
    if (mac) entry.processMac = mac
    return entry
  }
  return { ...site, domain: normalizeDomain(site.domain), updatedAt: Date.now() }
}

// Re-adding a domain that was previously removed means the user wants it
// tracked again, so any tombstone for it must be cleared — otherwise the
// next cloud sync would treat it as still-deleted and merge it back out.
function clearTombstone(domain) {
  appData.deletedSites = appData.deletedSites.filter(d => d.domain !== domain)
}

ipcMain.handle('add-site', (_, site) => {
  const entry = normalizeSiteEntry(site)
  appData.sites.push(entry)
  clearTombstone(entry.domain)
  saveData(appData)
  return appData.sites
})
// Removing only locally isn't enough: the next periodic sync would re-merge
// this domain back in from Firestore (which still has the old copy). Record
// a tombstone (domain + timestamp) so the merge in syncWithCloud knows to
// drop it everywhere, not just here.
ipcMain.handle('remove-site', (_, domain) => {
  appData.sites = appData.sites.filter(s => s.domain !== domain)
  appData.deletedSites = appData.deletedSites.filter(d => d.domain !== domain)
  appData.deletedSites.push({ domain, deletedAt: Date.now() })
  saveData(appData)
  return appData.sites
})
ipcMain.handle('update-site', (_, { domain, site }) => {
  const idx = appData.sites.findIndex(s => s.domain === domain)
  if (idx !== -1) appData.sites[idx] = normalizeSiteEntry(site, appData.sites[idx].kind === 'app' ? appData.sites[idx] : null)
  clearTombstone(domain)
  saveData(appData)
  return appData.sites
})

// Applies a cloud-merge computed in the renderer (Firestore SDK only runs
// there). The renderer's snapshot of THIS device's rows can be a few hundred
// ms to seconds stale by the time the Firestore round-trip finishes — ticks
// or a periodic flush may have advanced autoAccumSecs/sessions in the
// meantime. Blindly replacing appData.sessions with that snapshot would roll
// this device's own seconds backward (visible as the count "jumping back"
// then re-climbing). So only adopt rows belonging to OTHER devices from the
// synced set; this device's own rows stay whatever main.js currently has.
const isOwnRow = s => !s.device || s.device === DEVICE_ID

ipcMain.handle('save-taxonomy', (_, t) => {
  appData.taxonomy = { ...normalizeTaxonomy(t), updatedAt: Date.now() }
  saveData(appData)
  return appData.taxonomy
})

ipcMain.handle('record-badges', (_, ids) => {
  const now = Date.now()
  ;(ids || []).forEach(id => { if (!appData.earnedBadges[id]) appData.earnedBadges[id] = now })
  saveData(appData)
  return appData.earnedBadges
})

ipcMain.handle('apply-synced-data', (_, { sites, sessions, deletedSites, deletedSessions, taxonomy, earnedBadges, devices, goal }) => {
  if (devices && typeof devices === 'object') appData.devices = devices
  if (goal && goal.hours >= 1 && goal.hours <= 12 && (Number(goal.updatedAt) || 0) > (appData.settings.goalUpdatedAt || 0)) {
    appData.settings.goalHours = goal.hours
    appData.settings.goalUpdatedAt = Number(goal.updatedAt)
    send(mainWin, 'settings-updated', appData.settings)
    send(stickyWin, 'settings-updated', appData.settings)
  }
  if (earnedBadges) appData.earnedBadges = mergeEarnedBadges(appData.earnedBadges, earnedBadges)
  if (taxonomy && (Number(taxonomy.updatedAt) || 0) > appData.taxonomy.updatedAt) appData.taxonomy = normalizeTaxonomy(taxonomy)
  if (Array.isArray(deletedSites)) appData.deletedSites = deletedSites
  if (Array.isArray(deletedSessions)) appData.deletedSessions = deletedSessions
  if (Array.isArray(sites)) {
    const deadDomains = new Set((appData.deletedSites || []).map(d => d.domain))
    appData.sites = sites.filter(s => !deadDomains.has(s.domain))
  }
  if (Array.isArray(sessions)) {
    const dead        = deadSessionMap(appData.deletedSessions)
    const deadDomains = new Set((appData.deletedSites    || []).map(d => d.domain))
    // Own rows are still never taken from the snapshot, but another device
    // may have deleted one of them (History tab) — honour that tombstone.
    const ownRows     = appData.sessions.filter(s => isOwnRow(s) && !isDeadSession(s, dead))
    const otherRows   = sessions.filter(s => !isOwnRow(s) && !isDeadSession(s, dead) && !deadDomains.has(s.domain))
    appData.sessions = [...ownRows, ...otherRows]
  }
  saveData(appData)
  const payload = { todaySeconds: todaySeconds() + todayLiveExtra, streak: streakDays() }
  send(stickyWin, 'stats-updated', payload)
  send(mainWin,   'stats-updated', payload)
  return payload
})

ipcMain.handle('log-session', (_, session) => {
  if (!session || session.seconds < 2) return { todaySeconds: todaySeconds() + todayLiveExtra, streak: streakDays() }
  addOrMergeSession(session.domain, session.seconds, true, hoursSpread(session.seconds))
  saveData(appData)
  const payload = { todaySeconds: todaySeconds() + todayLiveExtra, streak: streakDays() }
  send(stickyWin, 'stats-updated', payload)   // ← sync widget on manual save
  send(mainWin,   'stats-updated', payload)
  return payload
})

// ── History edits (History tab) ───────────────────────────────
function statsPayload() {
  const payload = { todaySeconds: todaySeconds() + todayLiveExtra, streak: streakDays() }
  send(stickyWin, 'stats-updated', payload)
  send(mainWin,   'stats-updated', payload)
  return payload
}

// Study the timer never saw (forgot to start it). Logged as a manual row on
// the chosen day; no hour split, since when in the day it happened is unknown
// and the heatmap only shows what was measured.
ipcMain.handle('add-past-session', (_, { domain, seconds, date }) => {
  if (!domain || !(seconds >= 60) || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date > todayStr()) return { ok: false }
  addOrMergeSession(String(domain), Math.round(seconds), true, null, date)
  saveData(appData)
  return { ok: true, ...statsPayload() }
})

// Only this device's rows can be edited: every device is authoritative for
// its own rows (see apply-synced-data), so an edit to another device's row
// would be overwritten by that device's next sync. Those can only be deleted.
ipcMain.handle('edit-session', (_, { key, seconds }) => {
  const row = appData.sessions.find(s => sessionKey(s) === key && s.device === DEVICE_ID)
  if (!row || !(seconds >= 0)) return { ok: false }
  const next = Math.round(seconds)
  if (row.hours && row.seconds > 0) {
    // Scale the hour split with the total so the heatmap stays consistent;
    // the rounding remainder goes to the largest bucket.
    const f = next / row.seconds, hours = {}
    let sum = 0, big = null
    for (const [h, v] of Object.entries(row.hours)) {
      hours[h] = Math.round(v * f); sum += hours[h]
      if (big === null || v > row.hours[big]) big = h
    }
    if (big !== null) hours[big] += next - sum
    row.hours = hours
  }
  row.seconds = next
  row.updatedAt = Date.now()
  saveData(appData)
  return { ok: true, ...statsPayload() }
})

ipcMain.handle('delete-session', (_, { key }) => {
  if (!appData.sessions.some(s => sessionKey(s) === key)) return { ok: false }
  appData.sessions = appData.sessions.filter(s => sessionKey(s) !== key)
  appData.deletedSessions = appData.deletedSessions.filter(d => d.key !== key)
  appData.deletedSessions.push({ key, deletedAt: Date.now() })
  saveData(appData)
  return { ok: true, ...statsPayload() }
})

// A timer left in data.json means the last run ended without going through
// before-quit — a crash, a kill, a power cut. Bank the seconds rather than
// resuming: the app wasn't running in between, so the clock wasn't either,
// and silently restarting it would keep counting something long finished.
function recoverManualSession() {
  const pending = appData.activeManual
  if (!pending) return
  appData.activeManual = null
  if (!(pending.accumSecs >= 2)) { saveData(appData); return }
  addOrMergeSession(pending.domain, pending.accumSecs, true, hoursSpread(pending.accumSecs))
  saveData(appData)
  if (appData.settings.notifications) {
    const title = 'StudyTrack — recovered a manual session'
    const body = `Saved ${Math.round(pending.accumSecs / 60)}m for "${pending.label}" from a timer that was still running.`
    if (process.platform === 'darwin') notifyMac(title, body)
    else if (Notification.isSupported()) new Notification({ title, body, icon: ICON_PATH }).show()
  }
}

ipcMain.handle('manual-start', (_, { label, domain }) => {
  if (manualTimer) return manualState()   // already running — don't restart it
  manualTimer = { label: String(label || '').trim() || 'Study', domain, accumSecs: 0, idleSecs: 0, notifiedAt: 0 }
  persistManual()
  broadcastManual()
  return manualState()
})

// Returns the elapsed/idle split without writing anything — the renderer
// decides how much to keep and calls log-session itself, so trimming idle
// time is a choice made once, in one place.
ipcMain.handle('manual-stop',  () => stopManualTimer())
ipcMain.handle('manual-state', () => manualState())

ipcMain.on('window-minimize', () => mainWin?.minimize())
ipcMain.on('window-maximize', () => mainWin?.isMaximized() ? mainWin.unmaximize() : mainWin?.maximize())
ipcMain.on('window-close',    () => mainWin?.hide())

// macOS only. Without our own menu Electron installs its default one, whose
// Close (⌘W) destroys the main window: the cloud sync interval lives in that
// renderer, so sync stopped until the window was reopened, and ⌘W on the
// widget left showSticky on with no widget. Close here does what the
// titlebar and widget ✕ buttons do. Edit is required for ⌘C/⌘V in inputs.
// Reload and DevTools stay out of packaged builds.
function buildMacMenu() {
  if (process.platform !== 'darwin') return
  const openSettings = () => {
    if (!mainWin) createMainWindow()
    mainWin.show()
    mainWin.webContents.executeJavaScript("gotoView('cfg', document.querySelector('.nav[data-view=cfg]'))").catch(() => {})
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { role: 'editMenu' },
    ...(app.isPackaged ? [] : [{ label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] }]),
    { label: 'Window', submenu: [
      { role: 'minimize' },
      { label: 'Close', accelerator: 'Cmd+W', click: (_, win) => {
        if (win && win === stickyWin) setStickyEnabled(false)
        else mainWin?.hide()
      } },
    ] },
  ]))
}
ipcMain.on('toggle-sticky',   () => setStickyEnabled(!stickyWin))
ipcMain.on('open-main',       () => { if (mainWin) mainWin.show(); else createMainWindow() })
// ✕ on the widget just flips the same persisted setting the Settings toggle
// and the titlebar pin button (toggle-sticky) use — see setStickyEnabled for
// why that replaced the old separate runtime-only show/hide.
ipcMain.on('close-sticky',    () => setStickyEnabled(false))
// Badge strip toggle — grows/shrinks the widget's own OS window height
// (resizable:false only blocks user drag-resize, not this) instead of
// permanently making the widget taller. x/y stay put, so it expands downward.
ipcMain.on('set-sticky-expanded', (_, expanded) => {
  if (!stickyWin) return
  const b = stickyWin.getBounds()
  stickyWin.setBounds({ x: b.x, y: b.y, width: STICKY_W, height: expanded ? STICKY_H_EXPANDED : STICKY_H_COMPACT })
})
// macOS only: the widget reports its card's height (see fitWindowToCard() in
// sticky.html), since fonts there leave the fixed heights too tall.
ipcMain.on('set-sticky-height', (_, h) => {
  if (process.platform !== 'darwin' || !stickyWin || stickyWin.isDestroyed()) return
  const height = Math.max(100, Math.min(STICKY_H_EXPANDED, Math.ceil(Number(h) || 0)))
  const b = stickyWin.getBounds()
  if (b.height !== height) stickyWin.setBounds({ x: b.x, y: b.y, width: STICKY_W, height })
})
// ── Manual drag for sticky widget ──────────────────────────────
// Native -webkit-app-region:drag freezes the transparent/blurred widget's
// content mid-move on Windows (OS move loop blocks Chromium repaint until
// mouse-up). Polling the cursor and calling setBounds ourselves keeps it
// rendering smoothly throughout the drag.
let dragInterval = null
ipcMain.on('sticky-drag-start', () => {
  if (!stickyWin || dragInterval) return
  const startCursor = screen.getCursorScreenPoint()
  const startBounds = stickyWin.getBounds()
  dragInterval = setInterval(() => {
    if (!stickyWin || stickyWin.isDestroyed()) { clearInterval(dragInterval); dragInterval = null; return }
    const cur = screen.getCursorScreenPoint()
    stickyWin.setBounds({
      x: startBounds.x + (cur.x - startCursor.x),
      y: startBounds.y + (cur.y - startCursor.y),
      width: startBounds.width, height: startBounds.height
    })
  }, 16)
})
ipcMain.on('sticky-drag-end', () => {
  if (dragInterval) { clearInterval(dragInterval); dragInterval = null }
  if (stickyWin) {
    const b = stickyWin.getBounds()
    appData.settings.stickyX = b.x; appData.settings.stickyY = b.y
    saveData(appData)
  }
})

// ── Lifecycle ─────────────────────────────────────────────────
app.whenReady().then(() => {
  // Must match "appId" in package.json's build config and be set before any
  // window exists. Windows keys taskbar identity off this: without it a
  // running window and the pinned/Start-menu shortcut are treated as two
  // different apps (so pinning doesn't stick to the live window), and toast
  // notifications — the daily reminder — render with a generic icon instead
  // of ours.
  if (process.platform === 'win32') app.setAppUserModelId('com.studytrack.app')
  // A packaged Mac build takes its Dock icon from icon.icns; under `npm start`
  // the process is Electron.app, which would show Electron's logo.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock.setIcon(ICON_PATH)
  buildMacMenu()
  if (process.platform === 'darwin') loginItemFromSystemMac()
  // Clears the duplicate entry left by older versions on existing installs.
  // Packaged only, so a dev run never points the login item at electron.exe.
  else if (app.isPackaged) syncLoginItem(!!appData.settings.startOnBoot)
  recoverManualSession()
  createMainWindow()
  if (appData.settings.showSticky) createStickyWindow()
  createTray()
  startTracking()
  checkDailyReminder()
  setInterval(checkDailyReminder, 60_000)
  initAutoUpdater()
})
app.on('window-all-closed', () => {})
// Dock click on macOS. Closing only hides the window, so it usually still
// exists and just needs showing.
app.on('activate',          () => { if (mainWin) mainWin.show(); else createMainWindow() })
app.on('before-quit',       () => {
  if (trackInterval) clearInterval(trackInterval)
  flushAutoSession('quit')
  // Quitting mid-session used to drop the manual timer's elapsed time on the
  // floor — it only existed in the dashboard renderer. Bank it like the auto
  // session, minus nothing: the trim prompt needs a user, and there isn't one
  // at quit time.
  const m = stopManualTimer()
  if (m.seconds >= 2) {
    addOrMergeSession(m.domain, m.seconds, true, hoursSpread(m.seconds))
    saveData(appData)
  }
})
