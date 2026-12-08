// Regression tests for png-tools.js: readPngInfo / decodePng / encodePng / cropPng.
// Run with: node scripts/test-png-tools.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { deflateSync, inflateSync } from 'node:zlib'
import { cropPng, decodePng, encodePng, readPngInfo } from '../png-tools.js'

const failures = []

function test(name, body) {
  try {
    body()
    console.log(`ok - ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`not ok - ${name}\n    ${error.message}`)
  }
}

// ------------------------------------------------------- independent PNG kit

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// Own CRC32 so the encoder output is validated independently of png-tools.js.
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(8 + data.length + 4)
  out.writeUInt32BE(data.length, 0)
  typeAndData.copy(out, 4)
  out.writeUInt32BE(crc32(typeAndData), 8 + data.length)
  return out
}

/** Walk a PNG's chunks and verify every CRC as we go. */
function walkChunks(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG signature')
  const chunks = []
  let offset = 8
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    const stored = buffer.readUInt32BE(offset + 8 + length)
    const computed = crc32(buffer.subarray(offset + 4, offset + 8 + length))
    chunks.push({ type, data, stored, computed })
    offset += 12 + length
  }
  return chunks
}

/**
 * Build a PNG by hand: IHDR + optional PLTE + `idatChunks` IDAT pieces + IEND.
 * `raw` must already contain the filtered scanlines (filter byte + row data).
 */
function makePng({ width, height, colorType, bitDepth = 8, interlace = 0, raw, palette = null, idatChunks = 1 }) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = interlace
  const parts = [PNG_SIGNATURE, chunk('IHDR', ihdr)]
  if (palette) parts.push(chunk('PLTE', Buffer.from(palette)))

  const compressed = deflateSync(raw)
  const pieces = []
  const step = Math.max(1, Math.ceil(compressed.length / Math.max(1, idatChunks)))
  for (let start = 0; start < compressed.length; start += step) {
    pieces.push(compressed.subarray(start, start + step))
  }
  for (const piece of pieces) parts.push(chunk('IDAT', piece))
  parts.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

/**
 * Build a PNG whose IDAT payload is supplied verbatim (already-deflated), so a
 * test can forge a bomb / a truncated deflate stream that makePng() cannot.
 */
function makePngWithIdat({ width, height, colorType, bitDepth = 8, interlace = 0, compressed }) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function paeth(a, b, c) {  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Forward-filter raw pixel bytes into PNG scanlines (filters cycle per row). */
function filterScanlines(pixels, width, height, bpp, filters) {
  const rowBytes = width * bpp
  const rowStride = rowBytes + 1
  const raw = Buffer.allocUnsafe(height * rowStride)
  for (let y = 0; y < height; y += 1) {
    const filter = filters[y % filters.length]
    raw[y * rowStride] = filter
    for (let i = 0; i < rowBytes; i += 1) {
      const value = pixels[y * rowBytes + i]
      const left = i >= bpp ? pixels[y * rowBytes + i - bpp] : 0
      const up = y > 0 ? pixels[(y - 1) * rowBytes + i] : 0
      const upLeft = y > 0 && i >= bpp ? pixels[(y - 1) * rowBytes + i - bpp] : 0
      let predictor = 0
      if (filter === 1) predictor = left
      else if (filter === 2) predictor = up
      else if (filter === 3) predictor = (left + up) >> 1
      else if (filter === 4) predictor = paeth(left, up, upLeft)
      else if (filter !== 0) throw new Error(`test helper: bad filter ${filter}`)
      raw[y * rowStride + 1 + i] = (value - predictor) & 0xff
    }
  }
  return raw
}

// ------------------------------------------------------------- img helpers

/** Deterministic 8x6-style RGB gradient: every byte is a distinct pattern. */
function gradient(width, height) {
  const data = Buffer.allocUnsafe(width * height * 3)
  let offset = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[offset] = (x * 32) & 0xff
      data[offset + 1] = (y * 40) & 0xff
      data[offset + 2] = (x * 17 + y * 7) & 0xff
      offset += 3
    }
  }
  return data
}

function rgbAt(data, width, x, y) {
  const offset = (y * width + x) * 3
  return [data[offset], data[offset + 1], data[offset + 2]]
}

function cropOf(data, width, x, y, w, h) {
  const out = Buffer.allocUnsafe(w * h * 3)
  for (let row = 0; row < h; row += 1) {
    data.copy(out, row * w * 3, ((y + row) * width + x) * 3, ((y + row) * width + x + w) * 3)
  }
  return out
}

function assertBytes(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: byte length`)
  assert.ok(actual.equals(expected), `${label}: pixel bytes match`)
}

// ------------------------------------------------------------------ 1. basic

test('encodePng -> decodePng round-trip on an 8x6 gradient', () => {
  const width = 8
  const height = 6
  const source = gradient(width, height)
  const png = encodePng({ width, height, data: source })

  assert.deepEqual(readPngInfo(png), { width, height, bitDepth: 8, colorType: 2, interlace: 0 })

  const decoded = decodePng(png)
  assert.equal(decoded.width, width)
  assert.equal(decoded.height, height)
  assertBytes(decoded.data, source, 'gradient round-trip')

  // Structurally validate the encoder output with the independent kit.
  const chunks = walkChunks(png)
  assert.deepEqual(chunks.map((entry) => entry.type), ['IHDR', 'IDAT', 'IEND'])
  for (const entry of chunks) assert.equal(entry.stored, entry.computed, `${entry.type} CRC`)
  const ihdr = chunks[0].data
  assert.equal(ihdr.length, 13)
  assert.equal(ihdr.readUInt32BE(0), width)
  assert.equal(ihdr.readUInt32BE(4), height)
  assert.deepEqual([...ihdr.subarray(8)], [8, 2, 0, 0, 0], 'IHDR bitDepth/colorType/compression/filter/interlace')

  // Every encoded row must be filter 0 and carry the exact RGB bytes.
  const rowBytes = width * 3
  const raw = inflateSync(chunks[1].data)
  assert.equal(raw.length, height * (rowBytes + 1))
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * (rowBytes + 1)], 0, `row ${y} uses filter 0`)
    assertBytes(raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1)), source.subarray(y * rowBytes, (y + 1) * rowBytes), `row ${y}`)
  }
})

// ---------------------------------------------------------------- 2. palette

test('palette PNG (colorType 3) resolves colours through PLTE', () => {
  const palette = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255] // red, green, blue, white
  const width = 4
  const height = 5
  // One row per filter type: the palette index stream (bpp=1) must survive
  // Sub/Up/Average/Paeth, not just filter 0.
  const indices = Buffer.from([
    0, 1, 2, 0,
    1, 2, 3, 0,
    2, 3, 0, 1,
    3, 0, 1, 2,
    0, 2, 1, 3,
  ])
  const raw = filterScanlines(indices, width, height, 1, [0, 1, 2, 3, 4])
  // Three IDAT pieces on purpose: the decoder must concatenate them in order.
  const png = makePng({ width, height, colorType: 3, raw, palette, idatChunks: 3 })

  assert.deepEqual(readPngInfo(png), { width, height, bitDepth: 8, colorType: 3, interlace: 0 })
  const { data } = decodePng(png)
  const expected = Buffer.allocUnsafe(width * height * 3)
  for (let i = 0; i < indices.length; i += 1) {
    expected[i * 3] = palette[indices[i] * 3]
    expected[i * 3 + 1] = palette[indices[i] * 3 + 1]
    expected[i * 3 + 2] = palette[indices[i] * 3 + 2]
  }
  assertBytes(data, expected, 'palette colours')
})

// --------------------------------------------------- 3. grayscale / alpha

test('grayscale (0) and gray+alpha (4) replicate to RGB', () => {
  const grayRaw = Buffer.from([0, 0, 85, 170, 255, 0, 10, 20, 30, 40])
  const gray = makePng({ width: 4, height: 2, colorType: 0, raw: grayRaw })
  assert.deepEqual(readPngInfo(gray), { width: 4, height: 2, bitDepth: 8, colorType: 0, interlace: 0 })
  assertBytes(
    decodePng(gray).data,
    Buffer.from([0, 0, 0, 85, 85, 85, 170, 170, 170, 255, 255, 255, 10, 10, 10, 20, 20, 20, 30, 30, 30, 40, 40, 40]),
    'grayscale to RGB',
  )

  // gray+alpha: alpha bytes are ignored.
  const grayAlphaRaw = Buffer.from([0, 10, 255, 20, 0, 0, 30, 128, 40, 7])
  const grayAlpha = makePng({ width: 2, height: 2, colorType: 4, raw: grayAlphaRaw })
  assert.equal(readPngInfo(grayAlpha).colorType, 4)
  assertBytes(decodePng(grayAlpha).data, Buffer.from([10, 10, 10, 20, 20, 20, 30, 30, 30, 40, 40, 40]), 'gray+alpha drop alpha')
})

test('RGBA (colorType 6) drops the alpha channel', () => {
  const width = 3
  const height = 2
  const pixels = Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 0, 0, 0, 255, 128,
    12, 34, 56, 7, 78, 90, 123, 200, 200, 150, 100, 0,
  ])
  const png = makePng({ width, height, colorType: 6, raw: filterScanlines(pixels, width, height, 4, [0]) })
  assert.deepEqual(readPngInfo(png), { width, height, bitDepth: 8, colorType: 6, interlace: 0 })
  const expected = Buffer.allocUnsafe(width * height * 3)
  for (let i = 0; i < width * height; i += 1) {
    expected[i * 3] = pixels[i * 4]
    expected[i * 3 + 1] = pixels[i * 4 + 1]
    expected[i * 3 + 2] = pixels[i * 4 + 2]
  }
  assertBytes(decodePng(png).data, expected, 'RGBA drop alpha')
})

// --------------------------------------------------------------- 4. filters

test('all five PNG filter types (None/Sub/Up/Average/Paeth) decode correctly', () => {
  const width = 5
  const height = 5
  const pixels = gradient(width, height)
  const raw = filterScanlines(pixels, width, height, 3, [0, 1, 2, 3, 4])
  const png = makePng({ width, height, colorType: 2, raw })
  assertBytes(decodePng(png).data, pixels, 'filtered rows')

  // Each filter type must also work on its own for every row.
  for (let filter = 0; filter <= 4; filter += 1) {
    const single = makePng({ width, height, colorType: 2, raw: filterScanlines(pixels, width, height, 3, [filter]) })
    assertBytes(decodePng(single).data, pixels, `filter ${filter}`)
  }
})

// ----------------------------------------------------------------- 5. crop

test('cropPng slices the requested rectangle pixel-exactly', () => {
  const width = 8
  const height = 6
  const source = gradient(width, height)
  const png = encodePng({ width, height, data: source })

  const cropped = cropPng(png, { x: 2, y: 1, width: 3, height: 2 })
  assert.deepEqual(readPngInfo(cropped), { width: 3, height: 2, bitDepth: 8, colorType: 2, interlace: 0 })
  const decoded = decodePng(cropped)
  assertBytes(decoded.data, cropOf(source, width, 2, 1, 3, 2), 'cropped pixels')
  assert.deepEqual(rgbAt(decoded.data, 3, 0, 0), rgbAt(source, width, 2, 1), 'crop top-left maps to (2,1)')
  assert.deepEqual(rgbAt(decoded.data, 3, 2, 1), rgbAt(source, width, 4, 2), 'crop bottom-right maps to (4,2)')

  // Whole-image crop keeps the pixels.
  assertBytes(decodePng(cropPng(png, { x: 0, y: 0, width, height })).data, source, 'full-image crop')

  // Out-of-bounds / degenerate rectangles are rejected.
  assert.throws(() => cropPng(png, { x: 7, y: 0, width: 2, height: 2 }), /exceeds image 8x6/)
  assert.throws(() => cropPng(png, { x: 0, y: 5, width: 2, height: 2 }), /exceeds image 8x6/)
  assert.throws(() => cropPng(png, { x: 0, y: 0, width: 0, height: 2 }), /must be positive/)
  assert.throws(() => cropPng(png, { x: 0, y: 0, width: 2, height: 0 }), /must be positive/)
  assert.throws(() => cropPng(png, { x: -1, y: 0, width: 2, height: 2 }), /must not be negative/)
  assert.throws(() => cropPng(png, { x: 1.5, y: 0, width: 2, height: 2 }), /must be an integer/)
  assert.throws(() => cropPng(png, { x: '2', y: 0, width: 2, height: 2 }), /must be an integer/)
})

// -------------------------------------------------------- 6. real-size images

// The deterministic 1920x1080 fixture below replaces the old "real AutoCAD
// preview" cases, which hardcoded the author's %TEMP% paths and silently passed
// whenever those files were missing. A real preview PNG can still be checked by
// pointing DSH_AUTO_CAD_PNG_SAMPLE at it (opt-in, fail-fast if the path is bad).

/** White sheet with frame/grid lines — a stand-in for an AutoCAD preview PNG. */
function drawingPixels(width, height) {
  const data = Buffer.alloc(width * height * 3, 0xff)
  const paint = (x, y, value) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const offset = (y * width + x) * 3
    data[offset] = value
    data[offset + 1] = value
    data[offset + 2] = value
  }
  // Sheet frame (2 px thick).
  for (let x = 0; x < width; x += 1) {
    for (const y of [0, 1, height - 2, height - 1]) paint(x, y, 0)
  }
  for (let y = 0; y < height; y += 1) {
    for (const x of [0, 1, width - 2, width - 1]) paint(x, y, 0)
  }
  // Drawing grid, thick enough to leave plenty of non-white pixels.
  for (let y = 120; y < height; y += 120) {
    for (let x = 0; x < width; x += 1) {
      paint(x, y, 40)
      paint(x, y + 1, 40)
    }
  }
  for (let x = 120; x < width; x += 120) {
    for (let y = 0; y < height; y += 1) {
      paint(x, y, 40)
      paint(x + 1, y, 40)
    }
  }
  return data
}

function countNonWhite(data) {
  let count = 0
  for (let i = 0; i < data.length; i += 3) {
    if (data[i] !== 255 || data[i + 1] !== 255 || data[i + 2] !== 255) count += 1
  }
  return count
}

test('1920x1080 AutoCAD-preview-size PNG decodes and crops pixel-exactly', () => {
  const width = 1920
  const height = 1080
  const pixels = drawingPixels(width, height)
  // Hand-built chunks + per-row filters (the independent kit), not encodePng().
  const raw = filterScanlines(pixels, width, height, 3, [0, 1, 2, 3, 4])
  const png = makePng({ width, height, colorType: 2, raw })
  assert.deepEqual(readPngInfo(png), { width, height, bitDepth: 8, colorType: 2, interlace: 0 })

  const started = performance.now()
  const decoded = decodePng(png)
  const decodeMs = performance.now() - started
  assert.equal(decoded.data.length, 1920 * 1080 * 3)
  assertBytes(decoded.data, pixels, '1920x1080 round-trip')
  const nonWhite = countNonWhite(decoded.data)
  console.log(`    synthetic 1920x1080: ${png.length} bytes, decode ${decodeMs.toFixed(0)} ms, non-white pixels ${nonWhite}`)
  assert.ok(nonWhite > 1000, `fixture has drawing content (non-white pixels ${nonWhite} > 1000)`)
  assert.ok(decodeMs < 5000, `decode ${decodeMs.toFixed(0)} ms < 5000 ms`)

  const cropped = cropPng(png, { x: 100, y: 100, width: 640, height: 480 })
  assert.deepEqual(readPngInfo(cropped), { width: 640, height: 480, bitDepth: 8, colorType: 2, interlace: 0 })
  const cropDecoded = decodePng(cropped)
  assertBytes(cropDecoded.data, cropOf(decoded.data, 1920, 100, 100, 640, 480), 'preview-size crop pixels')
})

test('real AutoCAD preview PNG (opt-in via DSH_AUTO_CAD_PNG_SAMPLE)', () => {
  const samplePath = process.env.DSH_AUTO_CAD_PNG_SAMPLE
  if (!samplePath) {
    console.log('    skipped: DSH_AUTO_CAD_PNG_SAMPLE not set (real AutoCAD preview sample is opt-in)')
    return
  }
  // Explicitly configured sample: a missing/broken file must fail the suite.
  assert.ok(existsSync(samplePath), `DSH_AUTO_CAD_PNG_SAMPLE 指向的文件不存在：${samplePath}`)
  const buffer = readFileSync(samplePath)
  const info = readPngInfo(buffer)
  assert.ok(info.width > 0 && info.height > 0, `sample dimensions ${info.width}x${info.height}`)
  const started = performance.now()
  const decoded = decodePng(buffer)
  const decodeMs = performance.now() - started
  assert.equal(decoded.data.length, info.width * info.height * 3)
  console.log(`    ${samplePath}: ${info.width}x${info.height}, ${buffer.length} bytes, decode ${decodeMs.toFixed(0)} ms`)
  const cropWidth = Math.min(640, info.width)
  const cropHeight = Math.min(480, info.height)
  const cropped = cropPng(buffer, { x: 0, y: 0, width: cropWidth, height: cropHeight })
  assert.deepEqual(readPngInfo(cropped), { width: cropWidth, height: cropHeight, bitDepth: 8, colorType: 2, interlace: 0 })
})

// ---------------------------------------------------- 7. malformed input

test('round-trip and malformed input errors', () => {
  const width = 12
  const height = 9
  const source = gradient(width, height)
  const png = encodePng({ width, height, data: source })
  const decoded = decodePng(png)
  assert.equal(decoded.width, width)
  assert.equal(decoded.height, height)
  assertBytes(decoded.data, source, '12x9 round-trip')

  assert.throws(() => decodePng(Buffer.from('this is definitely not a png')), /not a PNG file/)
  assert.throws(() => decodePng(png.subarray(0, 40)), /truncated/i)
  assert.throws(() => decodePng(Buffer.alloc(0)), /not a PNG file/)
  assert.throws(() => decodePng(png.subarray(0, 20)), /truncated/i)
  const badSignature = Buffer.from(png)
  badSignature[1] = 0x00
  assert.throws(() => decodePng(badSignature), /signature mismatch/)

  const sixteenBit = makePng({ width: 2, height: 2, colorType: 2, bitDepth: 16, raw: Buffer.alloc(30) })
  assert.throws(() => decodePng(sixteenBit), /bitDepth=16/)

  const interlaced = makePng({ width: 2, height: 2, colorType: 2, raw: Buffer.alloc(2 * 7), interlace: 1 })
  assert.throws(() => decodePng(interlaced), /interlace=1/)

  const badFilter = makePng({ width: 2, height: 1, colorType: 2, raw: Buffer.from([9, 0, 0, 0, 0, 0, 0]) })
  assert.throws(() => decodePng(badFilter), /filter type 9 on row 0/)

  const badPaletteIndex = makePng({
    width: 1,
    height: 1,
    colorType: 3,
    raw: Buffer.from([0, 5]),
    palette: [1, 2, 3],
  })
  assert.throws(() => decodePng(badPaletteIndex), /palette index 5 is out of range \(1 entries\)/)

  // A corrupted IDAT payload byte is caught when CRC verification is requested.
  // Layout: signature(8) + IHDR chunk(25) + IDAT length/type(8) + 2 data bytes.
  const corrupted = Buffer.from(png)
  corrupted[8 + 25 + 8 + 2] ^= 0xff
  assert.throws(() => decodePng(corrupted, { verifyCrc: true }), /bad CRC/)
  // decodePng(corrupted) without verifyCrc is allowed to fail differently.

  assert.throws(() => encodePng({ width: 8, height: 6, data: Buffer.alloc(10) }), /data has 10 bytes, expected 144/)
  assert.throws(() => encodePng({ width: 0, height: 6, data: Buffer.alloc(0) }), /width must be a positive integer/)
  assert.throws(() => encodePng({ width: 8, height: 6, data: 'nope' }), /must be a Buffer or Uint8Array/)
})

// ------------------------------------------- 8. decompression / pixel limits

test('decodePng rejects absurd IHDR dimensions before inflating (pixel cap)', () => {
  // 8193x8193 = 67,141,249 pixels > 64M pixel cap. The IDAT is one byte, so only
  // the header check can reject this in bounded time/memory.
  const huge = makePng({ width: 8193, height: 8193, colorType: 2, raw: Buffer.from([0]) })
  const started = Date.now()
  assert.throws(
    () => decodePng(huge),
    (error) => {
      assert.match(error.message, /像素数过多/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
  assert.ok(Date.now() - started < 1000, 'header rejection is immediate')
  // readPngInfo only reads the header, so it still reports the forged size.
  assert.deepEqual(readPngInfo(huge), { width: 8193, height: 8193, bitDepth: 8, colorType: 2, interlace: 0 })
})

test('decodePng caps IDAT inflate at the size the IHDR declares (zip bomb)', () => {
  // 2 MiB of zeros compresses to ~2 KiB; the IHDR claims a 8x6 RGB image, whose
  // decoded size is 6*(8*3+1)=150 bytes. Without maxOutputLength the inflate
  // would allocate the whole 2 MiB before the size check.
  const bomb = makePng({ width: 8, height: 6, colorType: 2, raw: Buffer.alloc(2 * 1024 * 1024) })
  assert.ok(bomb.length < 100 * 1024, `bomb fixture is small (${bomb.length} bytes)`)
  const started = Date.now()
  assert.throws(
    () => decodePng(bomb),
    (error) => {
      assert.match(error.message, /压缩炸弹|超过声明尺寸/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
  assert.ok(Date.now() - started < 3000, 'inflate stops early instead of expanding 2 MiB')
})

test('decodePng reports a truncated IDAT deflate stream', () => {
  const width = 8
  const height = 6
  const raw = filterScanlines(gradient(width, height), width, height, 3, [0])
  const compressed = deflateSync(raw)
  const truncated = makePngWithIdat({
    width,
    height,
    colorType: 2,
    compressed: compressed.subarray(0, Math.floor(compressed.length / 2)),
  })
  assert.throws(() => decodePng(truncated), /could not be decompressed/i)
})

test('encodePng and cropPng enforce the pixel cap before allocating pixels', () => {
  assert.throws(
    () => encodePng({ width: 8193, height: 8193, data: Buffer.alloc(0) }),
    (error) => {
      assert.match(error.message, /像素数过多/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
  assert.throws(() => encodePng({ width: 65535, height: 65535, data: Buffer.alloc(0) }), /像素数过多/)

  const png = encodePng({ width: 8, height: 6, data: gradient(8, 6) })
  assert.throws(() => cropPng(png, { x: 0, y: 0, width: 8193, height: 8193 }), /像素数过多/)
  // Out-of-bounds rectangles are still reported against the real source size.
  assert.throws(() => cropPng(png, { x: 7, y: 0, width: 2, height: 2 }), /exceeds image 8x6/)

  // Normal images are unaffected by the new caps.
  const decoded = decodePng(png)
  assert.equal(decoded.width, 8)
  assert.equal(decoded.height, 6)
})

// ----------------------------------------------------------- 9. performance

test('performance sanity: 3840x2160 decode and encode each under 5 s', () => {
  const width = 3840
  const height = 2160
  const pixels = Buffer.alloc(width * height * 3, 0x80)

  const encodeStart = performance.now()
  const png = encodePng({ width, height, data: pixels })
  const encodeMs = performance.now() - encodeStart

  const decodeStart = performance.now()
  const decoded = decodePng(png)
  const decodeMs = performance.now() - decodeStart
  console.log(`    3840x2160: encode ${encodeMs.toFixed(0)} ms, decode ${decodeMs.toFixed(0)} ms, png ${(png.length / 1024).toFixed(0)} KiB`)

  assert.equal(decoded.width, width)
  assert.equal(decoded.height, height)
  assert.equal(decoded.data.length, width * height * 3)
  assert.deepEqual(rgbAt(decoded.data, width, 0, 0), [0x80, 0x80, 0x80])
  assert.deepEqual(rgbAt(decoded.data, width, width - 1, height - 1), [0x80, 0x80, 0x80])
  assert.ok(encodeMs < 5000, `encode ${encodeMs.toFixed(0)} ms < 5000 ms`)
  assert.ok(decodeMs < 5000, `decode ${decodeMs.toFixed(0)} ms < 5000 ms`)
})

// ------------------------------------------------------------------ report

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed`)
  for (const failure of failures) {
    console.error(`\n--- ${failure.name}`)
    console.error(failure.error?.stack ?? failure.error)
  }
  process.exitCode = 1
} else {
  console.log('\nALL TESTS PASSED')
}
