// Rasterizes resources/icon.svg into the PNG and ICO assets used for the
// Electron window / Windows taskbar icon. Run with: npm run icons
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import pngToIco from 'png-to-ico'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const resources = join(root, 'resources')
const svgPath = join(resources, 'icon.svg')

const svg = await readFile(svgPath)

// Main window / packaged app icon. 512×512 is the minimum macOS requires to
// generate its .icns during packaging; Windows (.ico below) and Linux use it
// directly. Electron accepts PNG on Windows/Linux.
const png512 = await sharp(svg, { density: 512 }).resize(512, 512).png().toBuffer()
await writeFile(join(resources, 'icon.png'), png512)

// Multi-size .ico for crisp taskbar / packaged-exe rendering.
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const icoPngs = await Promise.all(
  icoSizes.map((size) => sharp(svg, { density: 384 }).resize(size, size).png().toBuffer())
)
await writeFile(join(resources, 'icon.ico'), await pngToIco(icoPngs))

// Busy-indicator frames: the awning's white stripes slide one stripe period
// (12 units) across the frames, so cycling them makes the awning march. The
// first frame is the idle icon. src/main/busy.ts cycles these on Windows/macOS.
const FRAME_COUNT = 8
const STRIPE_PERIOD = 12
await mkdir(join(resources, 'busy'), { recursive: true })
for (let i = 0; i < FRAME_COUNT; i++) {
  const shift = (i * STRIPE_PERIOD) / FRAME_COUNT
  const stripes = [-1, 0, 1, 2, 3, 4]
    .map((n) => 12 + n * STRIPE_PERIOD + shift)
    .filter((x) => x < 60)
    .map((x) => `M${x} 18 V24`)
    .join(' ')
  const frame = svg
    .toString()
    .replace(
      /<path d="M12 18 V24[^>]*\/>/,
      `<clipPath id="awning"><rect x="4" y="18" width="56" height="6"/></clipPath>` +
        `<path d="${stripes}" stroke="#ffffff" stroke-width="4" clip-path="url(#awning)"/>`
    )
  const out = await sharp(Buffer.from(frame), { density: 512 }).resize(512, 512).png().toBuffer()
  await writeFile(join(resources, 'busy', `frame-${i}.png`), out)
}

// The phone web app's home-screen icon (src/phone/public), drawn edge to edge.
const phone = join(root, 'src', 'phone', 'public')
await sharp(await readFile(join(phone, 'icon.svg')), { density: 768 }).resize(512, 512).png().toFile(join(phone, 'icon.png'))

console.log(`Wrote resources/icon.png, resources/icon.ico, ${FRAME_COUNT} busy frames and the phone icon`)
