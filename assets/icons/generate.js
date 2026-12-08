// Generates the macOS app icon (icon.icns) and the menu-bar tray image from
// vector sources, on a Mac:   node assets/icons/generate.js
//
// icon.ico (Windows) has no source file and only goes up to 256px, which is
// blurry as a Dock / Finder icon, so the artwork is redrawn here as vectors:
// geometry measured off icon.ico in its 256px space and placed on Apple's icon
// grid (824px body on a 1024px canvas, 100px margin), so it sits at the same
// size as other apps in the Dock instead of bleeding to the edge.
// The tray image is a separate monochrome drawing: macOS recolours an image
// whose name ends in "Template" for light/dark menu bars, and only its alpha
// channel counts.
// Rasterising uses sips (it renders SVG) and iconutil, so this is macOS-only.
// Edit and re-run rather than hand-editing the outputs.

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')

const ASSETS = path.join(__dirname, '..')

// Shared shapes, in icon.ico's 256px coordinate space.
const RING_R = 85, RING_W = 14
const ARC = `M128 ${128 - RING_R} A${RING_R} ${RING_R} 0 1 1 ${128 - RING_R} 128`   // 12 o'clock clockwise to 9
const BULB = 'M124 85 C112 96 99 110 99 126 C99 142 112 153 128 153 C144 153 157 142 157 126 C157 110 144 96 132 85 L128 103 Z'
const DROP = 'M128 101 C124 112 116 122 116 133 C116 140 121 145 128 145 C135 145 140 140 140 133 C140 122 132 112 128 101 Z'

const appIcon = () => `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <radialGradient id="glow"><stop offset="0" stop-color="#18ab87" stop-opacity=".45"/><stop offset="1" stop-color="#18ab87" stop-opacity="0"/></radialGradient>
    <linearGradient id="bulb" x1="0" x2="1"><stop offset="0" stop-color="#f4f4f4"/><stop offset="1" stop-color="#dcdcdd"/></linearGradient>
    <linearGradient id="body" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a2a2e"/><stop offset="1" stop-color="#202023"/></linearGradient>
  </defs>
  <filter id="shadow" x="-10%" y="-10%" width="120%" height="125%"><feGaussianBlur stdDeviation="14"/></filter>
  <rect x="100" y="112" width="824" height="824" rx="185" fill="#000" opacity=".35" filter="url(#shadow)"/>
  <g transform="translate(100 100) scale(3.21875)">
    <rect width="256" height="256" rx="57.5" fill="url(#body)"/>
    <circle cx="128" cy="128" r="${RING_R}" fill="none" stroke="#313135" stroke-width="${RING_W}"/>
    <circle cx="${128 - RING_R}" cy="128" r="26" fill="url(#glow)"/>
    <path d="${ARC}" fill="none" stroke="#18ab87" stroke-width="${RING_W}" stroke-linecap="round"/>
    <path d="${BULB}" fill="url(#bulb)"/>
    <path d="${DROP}" fill="#6fc1ab"/>
  </g>
</svg>`

// 18pt menu-bar glyph (36px @2x). The ring and bulb are scaled up relative to
// the app icon, and the inner drop is cut out of the bulb, because at this
// size the original proportions turn into a dot.
const trayIcon = px => `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 256 256">
  <circle cx="128" cy="128" r="104" fill="none" stroke="#000" stroke-opacity=".35" stroke-width="22"/>
  <path d="M128 24 A104 104 0 1 1 24 128" fill="none" stroke="#000" stroke-width="22" stroke-linecap="round"/>
  <g transform="translate(128 124) scale(1.45) translate(-128 -119)">
    <path d="${BULB} ${DROP}" fill="#000" fill-rule="evenodd"/>
  </g>
</svg>`

function render(svg, outPng) {
  const tmp = path.join(os.tmpdir(), `studytrack-icon-${process.pid}.svg`)
  fs.writeFileSync(tmp, svg)
  execFileSync('sips', ['-s', 'format', 'png', tmp, '--out', outPng], { stdio: 'ignore' })
  fs.rmSync(tmp)
}

if (process.platform !== 'darwin') { console.error('Needs macOS (sips, iconutil).'); process.exit(1) }

fs.writeFileSync(path.join(__dirname, 'app-icon.svg'), appIcon())
fs.writeFileSync(path.join(__dirname, 'tray-template.svg'), trayIcon(36))

// icon.icns from a 1024px master, downscaled for each slot of the iconset.
const iconset = path.join(os.tmpdir(), `studytrack-${process.pid}.iconset`)
fs.mkdirSync(iconset, { recursive: true })
const master = path.join(iconset, 'icon_512x512@2x.png')
render(appIcon(), master)
for (const s of [16, 32, 128, 256, 512]) {
  for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
    const out = path.join(iconset, `icon_${s}x${s}${suffix}.png`)
    if (out === master) continue
    execFileSync('sips', ['-z', String(s * scale), String(s * scale), master, '--out', out], { stdio: 'ignore' })
  }
}
execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(ASSETS, 'icon.icns')])
// Window / notification icon on macOS (ICON_PATH in main.js).
execFileSync('sips', ['-z', '512', '512', master, '--out', path.join(ASSETS, 'icon.png')], { stdio: 'ignore' })
fs.rmSync(iconset, { recursive: true })

render(trayIcon(18), path.join(ASSETS, 'trayTemplate.png'))
render(trayIcon(36), path.join(ASSETS, 'trayTemplate@2x.png'))
console.log('Wrote icon.icns, icon.png, trayTemplate.png, trayTemplate@2x.png')
