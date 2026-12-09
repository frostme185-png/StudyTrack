// electron-builder afterPack hook (build.afterPack in package.json). It runs
// for every platform but only does anything for a macOS build.
//
// 1. Compiles src/main/machelper.swift into the app's Resources, so a user's
//    Mac doesn't need the Command Line Tools (main.js prefers this copy and
//    only compiles at runtime in a dev run).
// 2. Signs the whole bundle. There is no Developer ID, so build.mac.identity
//    is null and electron-builder skips signing, which would leave Electron's
//    own ad-hoc signature on a bundle electron-builder has since renamed and
//    edited. That signature no longer verifies, and Apple Silicon kills
//    unsigned or invalidly signed code on launch (seen on macOS 26 as a
//    "malware" warning, exit 137).
//    Releases sign with the self-signed "StudyTrack Self-Signed" certificate
//    (STUDYTRACK_MAC_IDENTITY, plus STUDYTRACK_MAC_KEYCHAIN in CI). Its
//    designated requirement names that certificate, not this build's hash,
//    so it stays the same across versions: macOS keeps the Accessibility
//    grant, and Squirrel.Mac accepts the next version as an update. Without
//    the identity (a local build) the bundle is signed ad-hoc, which runs but
//    can't auto-update. Gatekeeper still asks once on first open either way.

const { execFileSync } = require('child_process')
const path = require('path')
const { Arch } = require('builder-util')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return

  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const arch = Arch[context.arch]
  const target = arch === 'x64' ? 'x86_64-apple-macos10.15' : 'arm64-apple-macos11'
  const src = path.join(context.packager.projectDir, 'src', 'main', 'machelper.swift')
  const out = path.join(app, 'Contents', 'Resources', 'machelper')

  execFileSync('swiftc', ['-O', '-target', target, '-o', out, src], { stdio: 'inherit' })
  const identity = process.env.STUDYTRACK_MAC_IDENTITY
  const keychain = process.env.STUDYTRACK_MAC_KEYCHAIN
  const sign = identity
    ? ['--sign', identity, ...(keychain ? ['--keychain', keychain] : [])]
    : ['--sign', '-']
  execFileSync('codesign', ['--force', '--deep', ...sign, app], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
