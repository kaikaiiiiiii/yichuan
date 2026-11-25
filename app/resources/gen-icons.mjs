#!/usr/bin/env node
/**
 * Icon generator (BUILD.md §2: `resources/` holds packaged assets).
 *
 * Zero dependencies — the app's dependency policy forbids adding packages, and
 * icons must not be an external binary blob. It draws a rounded navy tile with
 * two white upward chevrons (the "relay" mark) and encodes:
 *
 *   resources/tray.png   32 × 32 RGBA PNG  (tray icon, GUI.md §9)
 *   resources/icon.png  256 × 256 RGBA PNG (window / taskbar icon)
 *   resources/icon.ico   ICO container with the 256 × 256 PNG inside
 *                        (electron-builder `win.icon`)
 *
 * Run from anywhere:  node app/resources/gen-icons.mjs
 */

import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SS = 4 // supersampling factor (anti-aliasing)

// ---------------------------------------------------------------------------
// PNG encoder
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

/** Encode an RGBA pixel buffer (width*height*4) as a PNG file. */
function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0 // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** Minimal ICO containing a single PNG-compressed 256 × 256 image. */
function encodeIco(png, size) {
  const count = 1
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(count, 4)

  const entry = Buffer.alloc(16)
  entry[0] = size >= 256 ? 0 : size // width (0 means 256)
  entry[1] = size >= 256 ? 0 : size // height
  entry[2] = 0 // color count
  entry[3] = 0 // reserved
  entry.writeUInt16LE(1, 4) // color planes
  entry.writeUInt16LE(32, 6) // bits per pixel
  entry.writeUInt32LE(png.length, 8) // bytes in resource
  entry.writeUInt32LE(6 + 16 * count, 12) // image offset
  return Buffer.concat([header, entry, png])
}

// ---------------------------------------------------------------------------
// Geometry (rendered at SS × size, then box-filtered down)
// ---------------------------------------------------------------------------

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value
}

/** Signed distance to a rounded rectangle centred at (cx, cy). */
function roundedRectDistance(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(x - cx) - (halfW - radius)
  const dy = Math.abs(y - cy) - (halfH - radius)
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0))
  return outside + Math.min(Math.max(dx, dy), 0) - radius
}

/** Distance from a point to a line segment. */
function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const lengthSq = dx * dx + dy * dy
  const t = lengthSq === 0 ? 0 : clamp01(((px - ax) * dx + (py - ay) * dy) / lengthSq)
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/**
 * Draw the Yichuan mark into an RGBA buffer.
 * @param {number} size final pixel size
 * @param {number} scale geometry space (size * SS)
 */
function renderMark(size) {
  const s = size * SS
  const hi = new Float32Array(s * s * 4)
  const unit = (value) => value * s // geometry is expressed in 0..1 units

  // Palette.
  const bgTop = [0x23, 0x2d, 0x40]
  const bgBottom = [0x18, 0x1f, 0x2d]
  const arrow = [0xf3, 0xf7, 0xff]

  const cx = unit(0.5)
  const cy = unit(0.5)
  const half = unit(0.5)
  const radius = unit(size <= 40 ? 0.22 : 0.2)

  // Two upward chevrons + a short stem = "relay" (a baton passed upward).
  const stroke = unit(size <= 40 ? 0.11 : 0.075) / 2
  const arm = unit(0.2)
  const drop = unit(0.13)
  const apex1 = unit(0.335)
  const apex2 = unit(0.585)
  const chevrons = [
    [[cx - arm, apex1 + drop], [cx, apex1], [cx + arm, apex1 + drop]],
    [[cx - arm, apex2 + drop], [cx, apex2], [cx + arm, apex2 + drop]]
  ]
  const stem = [[cx, unit(0.63)], [cx, unit(0.77)]]

  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const px = x + 0.5
      const py = y + 0.5
      const index = (y * s + x) * 4

      // Rounded tile background with a subtle vertical gradient.
      const dist = roundedRectDistance(px, py, cx, cy, half - unit(0.005), half - unit(0.005), radius)
      if (dist > 0) {
        hi[index + 3] = 0
        continue
      }
      const t = clamp01(py / s)
      hi[index] = bgTop[0] + (bgBottom[0] - bgTop[0]) * t
      hi[index + 1] = bgTop[1] + (bgBottom[1] - bgTop[1]) * t
      hi[index + 2] = bgTop[2] + (bgBottom[2] - bgTop[2]) * t
      hi[index + 3] = 255

      // White chevrons / stem (round caps via segment distance).
      let onArrow = false
      for (const [a, b, c] of chevrons) {
        if (segmentDistance(px, py, a[0], a[1], b[0], b[1]) <= stroke) onArrow = true
        if (segmentDistance(px, py, b[0], b[1], c[0], c[1]) <= stroke) onArrow = true
      }
      if (segmentDistance(px, py, stem[0][0], stem[0][1], stem[1][0], stem[1][1]) <= stroke) onArrow = true

      if (onArrow) {
        hi[index] = arrow[0]
        hi[index + 1] = arrow[1]
        hi[index + 2] = arrow[2]
      }
    }
  }

  // Box-filter downsample (alpha-weighted to avoid dark fringes).
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const i = ((y * SS + sy) * s + (x * SS + sx)) * 4
          const alpha = hi[i + 3]
          r += hi[i] * alpha
          g += hi[i + 1] * alpha
          b += hi[i + 2] * alpha
          a += alpha
        }
      }
      const o = (y * size + x) * 4
      if (a === 0) {
        out[o] = 0
        out[o + 1] = 0
        out[o + 2] = 0
        out[o + 3] = 0
      } else {
        out[o] = Math.round(r / a)
        out[o + 1] = Math.round(g / a)
        out[o + 2] = Math.round(b / a)
        out[o + 3] = Math.round(a / (SS * SS))
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const trayPng = encodePng(32, 32, renderMark(32))
const iconPng = encodePng(256, 256, renderMark(256))
const iconIco = encodeIco(iconPng, 256)

writeFileSync(path.join(HERE, 'tray.png'), trayPng)
writeFileSync(path.join(HERE, 'icon.png'), iconPng)
writeFileSync(path.join(HERE, 'icon.ico'), iconIco)

console.log(
  `gen-icons: tray.png ${trayPng.length}B · icon.png ${iconPng.length}B · icon.ico ${iconIco.length}B`
)
