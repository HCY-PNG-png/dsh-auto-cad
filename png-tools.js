/**
 * Minimal, dependency-free PNG helpers for windowed preview cropping.
 *
 * The inputs are PNGs produced by AutoCAD's PublishToWeb driver (8-bit RGB,
 * colorType 2, non-interlaced), but the decoder also accepts grayscale, palette
 * and alpha variants at 8 bits per sample. Adam7 interlacing and 16-bit samples
 * are rejected with an explicit error.
 *
 * Decoding streams the scanlines row by row (two row buffers, no full-image
 * intermediate), so a 7680x4320 preview decodes in roughly the size of its RGB
 * output instead of several copies of it. Encoding writes filter 0 on every row
 * and compresses the result with zlib.
 */

import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Bytes per pixel for each supported PNG color type. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

// Untrusted PNG limits. A forged IHDR can declare billions of pixels (the
// decoder would allocate width*height*3 bytes before noticing the data is
// bogus) and a tiny IDAT can inflate to GBs (deflate reaches ~1000:1). Both are
// capped *before* the allocation/inflate: pixels for every operation that
// produces an image, and the inflate output to the size the header implies plus a
// small slack for the (rejected) "oversized" case.
const MAX_PIXELS = 64 * 1024 * 1024
const IDAT_SLACK_BYTES = 64 * 1024

/** Reject dimensions whose pixel count exceeds MAX_PIXELS (Chinese error). */
function assertPixelBudget(width, height, label) {
  if (width > MAX_PIXELS || height > MAX_PIXELS || width * height > MAX_PIXELS) {
    throw new Error(
      `${label} 像素数过多：${width}x${height} 超过上限 ${MAX_PIXELS} 像素（疑似异常文件或压缩炸弹）`,
    )
  }
}

// ------------------------------------------------------------------ CRC32

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** CRC32 over a buffer (the PNG chunk checksum). */
function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// ------------------------------------------------------------------ chunk IO

/** Wrap `buffer` in a Uint8Array view as a Buffer without copying when possible. */
function asBuffer(value, name) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  throw new TypeError(`${name} must be a Buffer or Uint8Array, got ${value === null ? 'null' : typeof value}`)
}

/**
 * Walk the PNG chunk list.
 *
 * @param {Buffer} buffer raw file bytes
 * @param {{ verifyCrc?: boolean }} options `verifyCrc` validates every chunk
 *   checksum and reports the offending chunk type and offset (slower).
 * @returns {{ info: object, chunks: Array<{ type: string, data: Buffer, offset: number }> }}
 */
function parsePng(buffer, { verifyCrc = false } = {}) {
  const bytes = asBuffer(buffer, 'PNG input')
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file: signature mismatch')
  }
  const chunks = []
  let offset = 8
  let sawIend = false
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`PNG chunk ${type} at offset ${offset} is truncated: length=${length} exceeds the file`)
    }
    if (verifyCrc) {
      const stored = bytes.readUInt32BE(dataEnd)
      const computed = crc32(bytes.subarray(offset + 4, dataEnd))
      if (stored !== computed) {
        throw new Error(
          `PNG chunk ${type} at offset ${offset} has a bad CRC: stored=${stored.toString(16)}, computed=${computed.toString(16)}`,
        )
      }
    }
    chunks.push({ type, data: bytes.subarray(dataStart, dataEnd), offset })
    if (type === 'IEND') {
      sawIend = true
      break
    }
    offset = dataEnd + 4
  }
  if (!sawIend) throw new Error('PNG is truncated: no IEND chunk')
  return { info: readHeader(chunks), chunks }
}

/** Read the five IHDR fields, validating them. */
function readHeader(chunks) {
  const ihdr = chunks.find((chunk) => chunk.type === 'IHDR')
  if (!ihdr) throw new Error('PNG has no IHDR chunk')
  if (ihdr.data.length !== 13) throw new Error(`PNG IHDR must be 13 bytes, got ${ihdr.data.length}`)
  const width = ihdr.data.readUInt32BE(0)
  const height = ihdr.data.readUInt32BE(4)
  if (width === 0 || height === 0) throw new Error(`PNG has invalid dimensions ${width}x${height}`)
  return {
    width,
    height,
    bitDepth: ihdr.data[8],
    colorType: ihdr.data[9],
    interlace: ihdr.data[12],
  }
}

/**
 * Read the header of a PNG without touching its pixel data.
 * @returns {{ width: number, height: number, bitDepth: number, colorType: number, interlace: number }}
 */
export function readPngInfo(buffer) {
  return parsePng(buffer).info
}

// ------------------------------------------------------------------ decoding

/** PNG Paeth predictor (filter type 4). */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Undo one PNG filter into `current`. `previous` is the already reconstructed
 * row above (all zeros for the first row); for Sub/Average/Paeth the left byte
 * is read from `current` because it has already been restored.
 */
function unfilterRow(raw, offset, current, previous, filter, rowBytes, bpp, y) {
  switch (filter) {
    case 0:
      raw.copy(current, 0, offset, offset + rowBytes)
      return
    case 1:
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= bpp ? current[i - bpp] : 0
        current[i] = (raw[offset + i] + left) & 0xff
      }
      return
    case 2:
      for (let i = 0; i < rowBytes; i += 1) current[i] = (raw[offset + i] + previous[i]) & 0xff
      return
    case 3:
      for (let i = 0; i < rowBytes; i += 1) {
        const left = i >= bpp ? current[i - bpp] : 0
        current[i] = (raw[offset + i] + ((left + previous[i]) >> 1)) & 0xff
      }
      return
    case 4:
      for (let i = 0; i < rowBytes; i += 1) {
        const a = i >= bpp ? current[i - bpp] : 0
        const b = previous[i]
        const c = i >= bpp ? previous[i - bpp] : 0
        current[i] = (raw[offset + i] + paeth(a, b, c)) & 0xff
      }
      return
    default:
      throw new Error(`invalid PNG filter type ${filter} on row ${y}`)
  }
}

/** Expand one decoded scanline into the RGB output buffer, dropping alpha. */
function writeRgbRow(row, data, dataOffset, width, colorType, palette, y) {
  switch (colorType) {
    case 0:
      for (let x = 0; x < width; x += 1) {
        const value = row[x]
        data[dataOffset] = value
        data[dataOffset + 1] = value
        data[dataOffset + 2] = value
        dataOffset += 3
      }
      return
    case 2:
      row.copy(data, dataOffset, 0, width * 3)
      return
    case 3: {
      const entries = palette.length / 3
      for (let x = 0; x < width; x += 1) {
        const index = row[x]
        if (index >= entries) {
          throw new Error(`PNG palette index ${index} is out of range (${entries} entries) at x=${x}, y=${y}`)
        }
        data[dataOffset] = palette[index * 3]
        data[dataOffset + 1] = palette[index * 3 + 1]
        data[dataOffset + 2] = palette[index * 3 + 2]
        dataOffset += 3
      }
      return
    }
    case 4:
      for (let x = 0; x < width; x += 1) {
        const source = x * 2
        data[dataOffset] = row[source]
        data[dataOffset + 1] = row[source]
        data[dataOffset + 2] = row[source]
        dataOffset += 3
      }
      return
    case 6:
      for (let x = 0; x < width; x += 1) {
        const source = x * 4
        data[dataOffset] = row[source]
        data[dataOffset + 1] = row[source + 1]
        data[dataOffset + 2] = row[source + 2]
        dataOffset += 3
      }
      return
    default:
      throw new Error(`unsupported PNG: colorType=${colorType}`)
  }
}

/**
 * Decode a PNG into 8-bit RGB pixels.
 *
 * Supports color types 0 (grayscale), 2 (RGB), 3 (palette), 4 (gray+alpha) and
 * 6 (RGBA) at bitDepth 8, non-interlaced. Alpha is dropped and grayscale is
 * replicated to R/G/B.
 *
 * @param {Buffer} buffer raw PNG bytes
 * @param {{ verifyCrc?: boolean }} options `verifyCrc` also checks every chunk
 *   checksum (off by default for speed).
 * @returns {{ width: number, height: number, data: Buffer }} `data` has
 *   `width * height * 3` bytes.
 */
export function decodePng(buffer, { verifyCrc = false } = {}) {
  const { info, chunks } = parsePng(buffer, { verifyCrc })
  const { width, height, bitDepth, colorType, interlace } = info
  if (bitDepth !== 8) throw new Error(`unsupported PNG: bitDepth=${bitDepth} (only 8-bit samples are supported)`)
  if (interlace !== 0) throw new Error(`unsupported PNG: interlace=${interlace} (interlaced/Adam7 PNG is not supported)`)
  const bpp = CHANNELS[colorType]
  if (bpp === undefined) throw new Error(`unsupported PNG: colorType=${colorType}`)
  assertPixelBudget(width, height, 'PNG 图像')

  let palette = null
  if (colorType === 3) {
    const plte = chunks.find((chunk) => chunk.type === 'PLTE')
    if (!plte) throw new Error('unsupported PNG: colorType=3 has no PLTE chunk')
    if (plte.data.length === 0 || plte.data.length % 3 !== 0) {
      throw new Error(`unsupported PNG: PLTE length ${plte.data.length} is not a positive multiple of 3`)
    }
    palette = plte.data
  }

  const idat = chunks.filter((chunk) => chunk.type === 'IDAT')
  if (idat.length === 0) throw new Error('PNG has no IDAT chunk')
  const compressed = idat.length === 1 ? idat[0].data : Buffer.concat(idat.map((chunk) => chunk.data))
  const rowBytes = width * bpp
  const expected = height * (rowBytes + 1)
  if (!Number.isSafeInteger(expected) || expected <= 0) {
    throw new Error(`PNG image data size ${expected} for ${width}x${height} is not a safe integer`)
  }
  let raw
  try {
    // The header fixes the decoded size exactly; anything bigger than that plus
    // a small slack for the "oversized" error below is a lie/bomb, so make zlib
    // stop there instead of allocating whatever the IDAT expands to.
    raw = inflateSync(compressed, { maxOutputLength: expected + IDAT_SLACK_BYTES })
  } catch (error) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength|too large/i.test(error?.message ?? '')) {
      throw new Error(
        `PNG 图像数据解压后超过声明尺寸（${width}x${height} 期望 ${expected} 字节），疑似压缩炸弹`,
      )
    }
    throw new Error(`PNG image data could not be decompressed: ${error.message}`)
  }

  if (raw.length !== expected) {
    throw new Error(
      `PNG image data is ${raw.length < expected ? 'truncated' : 'oversized'}: expected ${expected} bytes for ${width}x${height}, got ${raw.length}`,
    )
  }

  const data = Buffer.allocUnsafe(width * height * 3)
  let previous = Buffer.alloc(rowBytes)
  let current = Buffer.alloc(rowBytes)
  let offset = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[offset]
    offset += 1
    unfilterRow(raw, offset, current, previous, filter, rowBytes, bpp, y)
    offset += rowBytes
    writeRgbRow(current, data, y * width * 3, width, colorType, palette, y)
    const swap = previous
    previous = current
    current = swap
  }
  return { width, height, data }
}

// ------------------------------------------------------------------ encoding

/** Serialize one PNG chunk (length, type, data, CRC). */
function encodeChunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const chunk = Buffer.alloc(8 + data.length + 4)
  chunk.writeUInt32BE(data.length, 0)
  typeAndData.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(typeAndData), 8 + data.length)
  return chunk
}

/**
 * Encode 8-bit RGB pixels as a non-interlaced PNG (colorType 2, filter 0 rows).
 *
 * @param {{ width: number, height: number, data: Buffer|Uint8Array }} image
 *   `data` must hold exactly `width * height * 3` bytes.
 * @returns {Buffer} a complete PNG file.
 */
export function encodePng({ width, height, data } = {}) {
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`encodePng: width must be a positive integer, got ${width}`)
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new Error(`encodePng: height must be a positive integer, got ${height}`)
  }
  assertPixelBudget(width, height, 'encodePng 图像')
  const pixels = asBuffer(data, 'encodePng: data')
  const rowBytes = width * 3
  const expected = rowBytes * height
  if (pixels.length !== expected) {
    throw new Error(`encodePng: data has ${pixels.length} bytes, expected ${expected} (${width}x${height} RGB)`)
  }

  // Filter 0 scans: one zero filter byte followed by the raw RGB row.
  const raw = Buffer.allocUnsafe(height * (rowBytes + 1))
  for (let y = 0; y < height; y += 1) {
    const target = y * (rowBytes + 1)
    raw[target] = 0
    pixels.copy(raw, target + 1, y * rowBytes, y * rowBytes + rowBytes)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: RGB
  ihdr[10] = 0 // compression: deflate
  ihdr[11] = 0 // filter method: adaptive
  ihdr[12] = 0 // interlace: none

  return Buffer.concat([
    PNG_SIGNATURE,
    encodeChunk('IHDR', ihdr),
    encodeChunk('IDAT', deflateSync(raw)),
    encodeChunk('IEND', Buffer.alloc(0)),
  ])
}

// ------------------------------------------------------------------ cropping

/**
 * Crop a rectangle out of a PNG and return a new PNG (decoded, sliced, encoded).
 *
 * The rectangle must be integral and lie fully inside the source image.
 *
 * @param {Buffer} buffer source PNG
 * @param {{ x: number, y: number, width: number, height: number }} rectangle
 *   `x`/`y` are the top-left pixel of the crop.
 * @returns {Buffer} a PNG of exactly `width` x `height`.
 */
export function cropPng(buffer, { x, y, width, height } = {}) {
  for (const [name, value] of [
    ['x', x],
    ['y', y],
    ['width', width],
    ['height', height],
  ]) {
    if (!Number.isInteger(value)) throw new Error(`cropPng: ${name} must be an integer, got ${value}`)
  }
  if (width <= 0 || height <= 0) throw new Error(`cropPng: width and height must be positive, got ${width}x${height}`)
  if (x < 0 || y < 0) throw new Error(`cropPng: x and y must not be negative, got (${x}, ${y})`)
  assertPixelBudget(width, height, 'cropPng 结果')

  const source = decodePng(buffer)
  if (x + width > source.width || y + height > source.height) {
    throw new Error(
      `cropPng: rectangle ${width}x${height} at (${x}, ${y}) exceeds image ${source.width}x${source.height}`,
    )
  }

  const cropRowBytes = width * 3
  const sourceRowBytes = source.width * 3
  const cropped = Buffer.allocUnsafe(cropRowBytes * height)
  for (let row = 0; row < height; row += 1) {
    const start = (y + row) * sourceRowBytes + x * 3
    source.data.copy(cropped, row * cropRowBytes, start, start + cropRowBytes)
  }
  return encodePng({ width, height, data: cropped })
}
