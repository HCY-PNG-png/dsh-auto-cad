/**
 * Minimal, dependency-free PDF helpers for the batch plot pipeline.
 *
 * The inputs are PDFs produced by AutoCAD's "DWG To PDF.pc3": classic xref
 * tables, Flate-compressed content streams, no object streams and no
 * encryption. `cropPdf` only rewrites the MediaBox (keeping the byte length, so
 * the xref stays valid). `mergePdfs` copies every object of every input into one
 * new document with a rebuilt page tree, optional content (layer) definitions
 * and one bookmark per page.
 */

const MM_PER_PT = 25.4 / 72
const PT_PER_MM = 72 / 25.4

// Untrusted input limits. A page selection is expanded before use, so it has to
// be validated (and length-capped) *before* the expansion loop, and every
// inflate of a PDF stream/xlsx entry needs an output cap: deflate reaches about
// 1000:1, so a few KB can otherwise expand to GBs inside the host process.
const MAX_PAGE_SELECTION_TEXT = 64 * 1024
const MAX_EXPANDED_PAGES = 100_000
const MAX_XREF_SECTIONS = 200
const MAX_INFLATED_STREAM = 64 * 1024 * 1024
const MAX_TOTAL_INFLATED_CONTENT = 256 * 1024 * 1024
// Bookmark trees and named-destination trees are untrusted: a depth limit alone
// does not bound work when siblings point back into the same sub-tree (each node
// can be reached through "First" and "Next"), so a total-node budget and a
// visited set are applied as well.
const MAX_PDF_OUTLINE_ITEMS = 20_000
const MAX_PDF_OUTLINE_DEPTH = 20
const MAX_PDF_OUTLINE_SIBLINGS = 500
// A PDF number may not carry an exponent (`1e+21 Tf` is invalid syntax), and
// `Number#toFixed` switches to exponent notation at 1e21. Coordinates far below
// that are already implausible for a plot (1e9 pt ≈ 35 000 km), so anything
// outside ±1e9 is treated as corrupt input instead of being written out.
const MAX_PDF_NUMBER = 1e9
const MAX_STAMP_FONT_SIZE = 500
const MIN_STAMP_FONT_SIZE = 4

// `readPdfPageCountFromFile`: the page-tree `/Count` is usually in the last
// chunk of the file, so a 512 KiB tail read avoids scanning large PDFs. When the
// tail does not carry it (page tree before a huge stream, incremental updates),
// fall back to a chunked `/Type /Page` scan with a hard byte budget and a small
// overlap so a token split across two chunks is still counted once.
const PDF_PAGE_COUNT_TAIL_BYTES = 512 * 1024
const PDF_PAGE_COUNT_SCAN_CHUNK = 1024 * 1024
const PDF_PAGE_COUNT_SCAN_OVERLAP = 32
const DEFAULT_PDF_PAGE_COUNT_MAX_BYTES = 256 * 1024 * 1024

const ENCRYPTED_PDF_ERROR = '加密 PDF 不支持（检测到 /Encrypt）：请先另存为未加密 PDF 再操作'

import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

/** Reject numbers that cannot be written as a plain PDF number token. */
function assertPdfNumber(value, label = 'PDF 数值') {
  const number = Number(value)
  if (!Number.isFinite(number) || Math.abs(number) > MAX_PDF_NUMBER) {
    throw new Error(`${label}无效：${JSON.stringify(value)}（必须是绝对值不超过 ${MAX_PDF_NUMBER} 的有限数）`)
  }
  return number
}

/** Format a number for a PDF array/operator without exponent notation. */
function pdfNumber(value, label = 'PDF 数值') {
  const number = assertPdfNumber(value, label)
  const fixed = number.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return fixed === '-0' ? '0' : fixed
}

/** Parse `x1 y1 x2 y2` (or a `[...]` array body) into a normalised box. */
function boxFromPdfArray(values) {
  const body = String(values ?? '').trim().replace(/^\[/, '').replace(/\]$/, '').trim()
  const numbers = body.split(/\s+/).filter(Boolean).map(Number)
  if (numbers.length !== 4 || numbers.some((value) => !Number.isFinite(value))) return null
  const [x0, y0, x1, y1] = numbers
  return {
    x0: Math.min(x0, x1),
    y0: Math.min(y0, y1),
    x1: Math.max(x0, x1),
    y1: Math.max(y0, y1),
  }
}

/**
 * Read `/Key` from a dictionary: either as a literal array or through an
 * indirect object (`/MediaBox 12 0 R`), which is legal and used by several
 * producers. Returns a normalised box or null.
 */
function resolvePdfBoxInDict(dict, key, objects, depth = 0) {
  if (!dict || depth > 10) return null
  const literal = new RegExp(`/${key}\\s*\\[([^\\]]*)\\]`).exec(dict)
  if (literal) return boxFromPdfArray(literal[1])
  const indirect = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`).exec(dict)
  if (indirect) {
    const target = objects?.get(Number(indirect[1]))
    if (target) {
      return boxFromPdfArray(target.dict) ?? resolvePdfBoxInDict(target.dict, key, objects, depth + 1)
    }
  }
  return null
}

/**
 * Effective page box: the page's own value first, then inherited values from
 * the /Parent (/Pages) chain — /MediaBox, /CropBox and /Rotate are all
 * inheritable page attributes in PDF.
 */
function inheritedPdfBox(dict, key, objects) {
  let current = dict
  for (let depth = 0; current && depth < 10; depth += 1) {
    const box = resolvePdfBoxInDict(current, key, objects)
    if (box) return box
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(current)
    if (!parent) break
    current = objects.get(Number(parent[1]))?.dict ?? ''
  }
  return null
}

function pageBoxResult(box) {
  return {
    box: [box.x0, box.y0, box.x1, box.y1],
    widthMm: (box.x1 - box.x0) * MM_PER_PT,
    heightMm: (box.y1 - box.y0) * MM_PER_PT,
  }
}

/** Replace or append an explicit /MediaBox array on a page dictionary. */
function setMediaBox(dict, arrayText) {
  if (/\/MediaBox\s*\[[^\]]*\]/.test(dict)) return dict.replace(/\/MediaBox\s*\[[^\]]*\]/, `/MediaBox ${arrayText}`)
  if (/\/MediaBox\s+\d+\s+\d+\s+R/.test(dict)) return dict.replace(/\/MediaBox\s+\d+\s+\d+\s+R/, `/MediaBox ${arrayText}`)
  return beforeClosingDict(dict, ` /MediaBox ${arrayText}`)
}

/**
 * Read the effective first page box of a PDF. Prefers the object graph so an
 * inherited or indirect /MediaBox is resolved and the *first page* (not the
 * first /MediaBox literal anywhere in the file) wins; falls back to the literal
 * scan for PDFs the classic-xref parser cannot read.
 *
 * @returns `{ box, widthMm, heightMm }` or throws when no MediaBox exists.
 */
export function readPdfPageBox(buffer) {
  let parsed = null
  try {
    parsed = parsePdf(buffer)
  } catch (error) {
    if (/加密/.test(error?.message ?? '')) throw error
  }
  if (parsed) {
    const firstPage = parsed.objects.get(parsed.pageOrder[0])
    const box = inheritedPdfBox(firstPage?.dict ?? '', 'MediaBox', parsed.objects)
    if (!box) throw new Error('this PDF has no /MediaBox')
    return pageBoxResult(box)
  }
  const text = buffer.toString('latin1')
  if (/\/Encrypt\b/.test(text)) throw new Error(ENCRYPTED_PDF_ERROR)
  const match = /\/MediaBox\s*\[([^\]]*)\]/.exec(text)
  if (!match) throw new Error('this PDF has no /MediaBox')
  const box = boxFromPdfArray(match[1])
  if (!box) throw new Error('this PDF has an unreadable /MediaBox')
  return pageBoxResult(box)
}

/**
 * Crop every page to a centered box of the given size in millimetres.
 *
 * The batch plot renders the drawing at 1:1 and centered on a larger sheet, so
 * the drawing area sits exactly in the middle of the page box. The PDF is
 * re-serialized with a fresh xref because the new MediaBox usually needs more
 * bytes than the compact one AutoCAD writes.
 *
 * @returns `{ buffer, pageBox, originalBox, cropped, widthMm, heightMm }`
 */
export function cropPdf(buffer, { widthMm, heightMm, marginMm = 0 }) {
  if (!(widthMm > 0) || !(heightMm > 0)) throw new Error('crop size must be positive')
  const source = parsePdf(buffer)
  const firstPage = source.objects.get(source.pageOrder[0])
  if (!firstPage) throw new Error('this PDF has no page object')
  const firstBox = inheritedPdfBox(firstPage.dict, 'MediaBox', source.objects)
  if (!firstBox) throw new Error('this PDF page has no /MediaBox')
  const targetWidth = (widthMm + marginMm * 2) * PT_PER_MM
  const targetHeight = (heightMm + marginMm * 2) * PT_PER_MM
  if (!(targetWidth > 0) || !(targetHeight > 0)) throw new Error('crop size must be positive')
  const cropBoxFor = (original) => {
    const pageWidth = original.x1 - original.x0
    const pageHeight = original.y1 - original.y0
    if (targetWidth <= pageWidth + 0.5 && targetHeight <= pageHeight + 0.5) {
      const centerX = (original.x0 + original.x1) / 2
      const centerY = (original.y0 + original.y1) / 2
      return {
        cropped: true,
        box: [
          centerX - targetWidth / 2,
          centerY - targetHeight / 2,
          centerX + targetWidth / 2,
          centerY + targetHeight / 2,
        ],
      }
    }
    return { cropped: false, box: [original.x0, original.y0, original.x1, original.y1] }
  }
  const firstTarget = cropBoxFor(firstBox)
  const box = firstTarget.box
  const cropped = firstTarget.cropped
  // Each page is cropped around its own effective box: an inherited or indirect
  // /MediaBox must be written out explicitly on the page, otherwise the page
  // keeps inheriting the old box and the crop silently does nothing.
  for (const pageId of source.pageOrder) {
    const page = source.objects.get(pageId)
    if (!page) continue
    const pageBox = inheritedPdfBox(page.dict, 'MediaBox', source.objects) ?? firstBox
    const target = cropBoxFor(pageBox)
    page.dict = setMediaBox(page.dict, `[${target.box.map((value) => pdfNumber(value)).join(' ')}]`)
  }
  const output = serializePdf(source.objects, { rootId: source.rootId, infoId: source.infoId })
  return {
    buffer: output,
    originalBox: [firstBox.x0, firstBox.y0, firstBox.x1, firstBox.y1],
    pageBox: box,
    cropped,
    widthMm: (box[2] - box[0]) * MM_PER_PT,
    heightMm: (box[3] - box[1]) * MM_PER_PT,
  }
}

// ----------------------------------------------------------------- merging

function findStartXref(text) {
  const index = text.lastIndexOf('startxref')
  if (index < 0) return null
  const match = /startxref\s+(\d+)/.exec(text.slice(index))
  return match ? Number(match[1]) : null
}

function readDictionary(text, index) {
  let cursor = index
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  if (!text.startsWith('<<', cursor)) throw new Error('expected a PDF dictionary')
  let depth = 0
  let i = cursor
  while (i < text.length) {
    if (text.startsWith('<<', i)) {
      depth += 1
      i += 2
      continue
    }
    if (text.startsWith('>>', i)) {
      depth -= 1
      i += 2
      if (depth === 0) return { dict: text.slice(cursor, i), end: i }
      continue
    }
    i += 1
  }
  throw new Error('unterminated PDF dictionary')
}

/**
 * Read the classic xref chain from the newest section backwards (/Prev).
 *
 * Incremental updates append a new xref section whose entries override the older
 * ones, so the traversal must be newest-first and the *first* entry seen for an
 * object id wins. A newest-section `f` entry marks the id as free, which stops an
 * older section's `n` entry from resurrecting a deleted object. Live entries keep
 * their generation: a `N 1 R` reference is only valid against `N 1 obj`.
 */
function parseXref(text, start) {
  const offsets = new Map() // id -> { offset, generation }
  const trailers = []
  const seen = new Set()
  const visited = new Set()
  let cursor = start
  let sections = 0
  while (sections < MAX_XREF_SECTIONS) {
    let at = cursor
    while (at < text.length && (text[at] === '\r' || text[at] === '\n' || text[at] === ' ')) at += 1
    if (!Number.isInteger(at) || at < 0 || at >= text.length || visited.has(at)) break
    visited.add(at)
    sections += 1
    if (text.slice(at, at + 4) !== 'xref') {
      if (sections === 1) throw new Error('this PDF has no classic xref table (xref streams are not supported)')
      break
    }
    cursor = at + 4
    while (text[cursor] === '\r' || text[cursor] === '\n' || text[cursor] === ' ') cursor += 1
    while (true) {
      const sub = /^(\d+)\s+(\d+)\s*\r?\n/.exec(text.slice(cursor))
      if (!sub) break
      cursor += sub[0].length
      const first = Number(sub[1])
      const count = Number(sub[2])
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < 0 || count < 0) {
        throw new Error('malformed xref subsection header')
      }
      for (let i = 0; i < count; i += 1) {
        const entry = /^(\d{10})\s+(\d{5})\s+([nf])\s*/.exec(text.slice(cursor))
        if (!entry) throw new Error('malformed xref entry')
        cursor += entry[0].length
        const id = first + i
        if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue
        seen.add(id)
        if (entry[3] === 'n') offsets.set(id, { offset: Number(entry[1]), generation: Number(entry[2]) })
        // A free entry still marks the id as seen: older sections must not
        // restore an object the newest section deleted.
      }
    }
    const trailerIndex = text.indexOf('trailer', cursor)
    if (trailerIndex < 0) break
    const parsed = readDictionary(text, trailerIndex + 'trailer'.length)
    trailers.push(parsed.dict)
    const prev = /\/Prev\s+(\d+)/.exec(parsed.dict)
    if (!prev) break
    cursor = Number(prev[1])
  }
  return { offsets, trailer: trailers.join('\n') }
}

export function parsePdf(buffer) {
  const text = buffer.toString('latin1')
  const start = findStartXref(text)
  if (start === null) throw new Error('this PDF has no classic xref table')
  const { offsets, trailer } = parseXref(text, start)
  if (/\/Encrypt\b/.test(trailer)) throw new Error(ENCRYPTED_PDF_ERROR)
  const rootMatch = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(trailer)
  if (!rootMatch) throw new Error('this PDF has no /Root catalog')
  const catalogId = Number(rootMatch[1])

  const ids = [...offsets.keys()].sort((a, b) => a - b)
  const offsetsByPosition = [...offsets.values()].map((entry) => entry.offset).sort((a, b) => a - b)
  const positionByOffset = new Map()
  offsetsByPosition.forEach((value, index) => {
    if (!positionByOffset.has(value)) positionByOffset.set(value, index)
  })
  const objects = new Map()
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]
    const offset = offsets.get(id).offset
    const header = /^(\d+)\s+(\d+)\s+obj\b/.exec(text.slice(offset, offset + 60))
    if (!header || Number(header[1]) !== id) throw new Error(`object ${id} is not at its xref offset`)
    const generation = Number(header[2])
    const bodyStart = offset + header[0].length
    try {
      // The dictionary boundary — not the next live xref offset — decides where
      // this object ends. In an incrementally updated PDF the superseded bytes
      // of an earlier version stay in the gap between live objects, and an old
      // `stream` keyword there used to be mistaken for this object's stream.
      const parsedDict = readDictionary(text, bodyStart)
      const afterDict = parsedDict.end
      const streamMatch = /^\s*stream(?:\r\n|\n|\r)/.exec(text.slice(afterDict, afterDict + 12))
      if (streamMatch) {
        const dict = parsedDict.dict
        const lengthMatch = /\/Length\s+(\d+)(?:\s+(\d+)\s+R)?/.exec(dict)
        objects.set(id, {
          id,
          generation,
          dict,
          dataStart: afterDict + streamMatch[0].length,
          directLength: lengthMatch && lengthMatch[2] === undefined ? Number(lengthMatch[1]) : null,
          indirectLength: lengthMatch && lengthMatch[2] !== undefined ? Number(lengthMatch[1]) : null,
        })
      } else {
        objects.set(id, {
          id,
          generation,
          dict: parsedDict.dict,
          dataStart: 0,
          directLength: null,
          indirectLength: null,
        })
      }
    } catch {
      // Non-dictionary objects (indirect /Length integers, indirect box arrays)
      // end at their own `endobj`.
      const position = positionByOffset.get(offset) ?? 0
      const limit = position + 1 < offsetsByPosition.length ? offsetsByPosition[position + 1] : text.length
      const segment = text.slice(bodyStart, limit)
      const end = segment.indexOf('endobj')
      objects.set(id, {
        id,
        generation,
        dict: end >= 0 ? segment.slice(0, end) : segment,
        dataStart: 0,
        directLength: null,
        indirectLength: null,
      })
    }
  }

  for (const object of objects.values()) {
    let length = object.directLength
    if (length === null && object.indirectLength !== null) {
      const lengthObject = objects.get(object.indirectLength)
      const value = lengthObject ? /^\s*(\d+)\s*$/.exec(lengthObject.dict) : null
      if (!value) throw new Error(`cannot resolve indirect /Length for object ${object.id}`)
      length = Number(value[1])
    }
    if (length !== null) {
      object.stream = buffer.subarray(object.dataStart, object.dataStart + length)
      const tail = text.slice(object.dataStart + length, object.dataStart + length + 20)
      if (!/^\r?\n?endstream/.test(tail)) throw new Error(`object ${object.id} has a bad stream length`)
    }
  }

  const catalog = objects.get(catalogId)
  if (!catalog) throw new Error('catalog object missing')
  const pagesMatch = /\/Pages\s+(\d+)\s+(\d+)\s+R/.exec(catalog.dict)
  if (!pagesMatch) throw new Error('catalog has no /Pages')
  const pagesRoot = Number(pagesMatch[1])

  const pageOrder = []
  const visited = new Set()
  const walk = (id, depth) => {
    if (visited.has(id) || depth > 50) return
    visited.add(id)
    const object = objects.get(id)
    if (!object) return
    if (/\/Type\s*\/Pages\b/.test(object.dict)) {
      const kids = /\/Kids\s*\[([\s\S]*?)\]/.exec(object.dict)
      if (!kids) return
      for (const match of kids[1].matchAll(/(\d+)\s+(\d+)\s+R/g)) walk(Number(match[1]), depth + 1)
    } else if (/\/Type\s*\/Page\b/.test(object.dict)) {
      pageOrder.push(id)
    }
  }
  walk(pagesRoot, 0)
  if (pageOrder.length === 0) throw new Error('this PDF has no pages')

  const skipIds = new Set([catalogId])
  for (const [id, object] of objects) {
    if (/\/Type\s*\/Pages\b/.test(object.dict)) skipIds.add(id)
  }
  const infoMatch = /\/Info\s+(\d+)\s+(\d+)\s+R/.exec(trailer)

  return {
    objects,
    catalog,
    catalogId,
    rootId: catalogId,
    infoId: infoMatch ? Number(infoMatch[1]) : null,
    pageOrder,
    skipIds,
    pageIdSet: new Set(pageOrder),
  }
}

/**
 * Reject generation-nonzero references that cannot be kept valid. Objects are
 * re-serialised with their original generation, so a `N 1 R` reference is only
 * written when the matching `N 1 obj` is present; otherwise the output would
 * silently point at a different (`N 0 obj`) slot.
 */
function assertPdfGenerations(list) {
  const byId = new Map(list.map((object) => [object.id, object]))
  for (const object of list) {
    for (const match of object.dict.matchAll(/(\d+)\s+(\d+)\s+R/g)) {
      const generation = Number(match[2])
      if (generation === 0) continue
      const targetId = Number(match[1])
      const target = byId.get(targetId)
      if (!target) {
        throw new Error(`PDF 引用了不存在的对象 ${targetId} ${generation} R（增量更新可能已删除它），不支持重写此 PDF`)
      }
      const targetGeneration = Number(target.generation ?? 0)
      if (targetGeneration !== generation) {
        throw new Error(`PDF 引用 ${targetId} ${generation} R 与对象实际 generation ${targetGeneration} 不一致，不支持重写此 PDF`)
      }
    }
  }
}

/** Re-serialize a parsed PDF with a rebuilt xref table, keeping generations. */
function serializePdf(objects, { rootId, infoId = null }) {
  const list = [...objects.values()].sort((a, b) => a.id - b.id)
  if (list.length === 0) throw new Error('nothing to serialize')
  const maxId = list[list.length - 1].id
  assertPdfGenerations(list)
  const byId = new Map(list.map((object) => [object.id, object]))
  const generationOf = (object) => {
    const generation = Number(object?.generation ?? 0)
    return Number.isInteger(generation) && generation > 0 && generation <= 65535 ? generation : 0
  }
  const chunks = []
  let offset = 0
  const push = (value) => {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1')
    chunks.push(buffer)
    offset += buffer.length
  }
  push('%PDF-1.7\n')
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
  const offsets = new Map()
  for (const object of list) {
    offsets.set(object.id, offset)
    push(`${object.id} ${generationOf(object)} obj\n`)
    push(`${object.dict.trim()}\n`)
    if (object.stream) {
      push('stream\n')
      push(object.stream)
      push('\nendstream\n')
    }
    push('endobj\n')
  }
  const xrefStart = offset
  push(`xref\n0 ${maxId + 1}\n`)
  push('0000000000 65535 f \n')
  for (let id = 1; id <= maxId; id += 1) {
    const position = offsets.get(id)
    if (position === undefined) push('0000000000 00000 f \n')
    else push(`${String(position).padStart(10, '0')} ${String(generationOf(byId.get(id))).padStart(5, '0')} n \n`)
  }
  const info = infoId === null ? '' : ` /Info ${infoId} 0 R`
  push(`trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R${info} >>\nstartxref\n${xrefStart}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

function rewriteReferences(dict, idMap) {
  return dict.replace(/(\d+)\s+(\d+)\s+R/g, (whole, idText) => {
    const mapped = idMap.get(Number(idText))
    return mapped === undefined ? whole : `${mapped} 0 R`
  })
}

function collectReferences(dict, key) {
  const match = new RegExp(`/${key}\\s*\\[([\\s\\S]*?)\\]`).exec(dict)
  if (!match) return []
  const refs = []
  for (const ref of match[1].matchAll(/(\d+)\s+(\d+)\s+R/g)) refs.push(Number(ref[1]))
  return refs
}

/**
 * Locate a catalog's /OCProperties value. Some producers inline the dictionary,
 * others keep it in its own object (`/OCProperties 8 0 R`); both forms carry the
 * layer definitions and the /D /OFF state. Returns the dictionary text plus the
 * source object id for the indirect form, so a caller that copies every object
 * can either reference the copied object or rebuild a combined dictionary.
 */
function locateOcProperties(catalogDict, objects) {
  const indirect = /\/OCProperties\s+(\d+)\s+(\d+)\s+R(?![\w])/.exec(catalogDict)
  if (indirect) {
    const object = objects.get(Number(indirect[1]))
    return { indirectId: Number(indirect[1]), dict: object ? object.dict : '' }
  }
  const inline = /\/OCProperties\s*<</.exec(catalogDict)
  if (!inline) return { indirectId: null, dict: '' }
  try {
    return { indirectId: null, dict: readDictionary(catalogDict, inline.index + inline[0].length - 2).dict }
  } catch {
    return { indirectId: null, dict: '' }
  }
}

/** True when `key` is present directly on the page dictionary (not inherited). */
function hasDirectPageKey(dict, key) {
  return new RegExp(`/${key}(?![A-Za-z0-9])`).test(dict)
}

/**
 * Effective value of an inheritable page attribute: the page's own value or the
 * first one found on the /Parent chain, returned in source object numbering as a
 * PDF value token (`[...]`, `<< ... >>` or `N 0 R`). Null when absent.
 */
function inheritedPageAttributeValue(dict, key, objects, depth = 0) {
  if (!dict || depth > 10) return null
  const keyMatch = new RegExp(`/${key}(?![A-Za-z0-9])`).exec(dict)
  if (keyMatch) {
    const at = skipPdfWhitespace(dict, keyMatch.index + keyMatch[0].length)
    const rest = dict.slice(at)
    if (key === 'MediaBox' || key === 'CropBox') {
      const array = readPdfArrayToken(dict, at)
      if (array) return array.raw
    } else if (rest.startsWith('<<')) {
      try {
        return readDictionary(dict, at).dict
      } catch {
        return null
      }
    }
    const reference = /^(\d+)\s+(\d+)\s+R/.exec(rest)
    if (reference) return `${reference[1]} ${reference[2]} R`
    // A malformed own value falls through to the /Parent chain, which is what a
    // reader does when the own value cannot be used.
  }
  const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (!parent) return null
  const parentObject = objects.get(Number(parent[1]))
  return parentObject ? inheritedPageAttributeValue(parentObject.dict, key, objects, depth + 1) : null
}

/**
 * Write the inheritable page attributes explicitly on a page dictionary of the
 * rebuilt flat page tree. The new /Pages root carries none of them, so without
 * this a page that inherited its /MediaBox, /CropBox, /Resources or /Rotate
 * would silently fall back to the defaults (wrong size, missing fonts, wrong
 * orientation). Must run on the source dictionary before /Parent is repointed.
 */
function materializeInheritedPageAttributes(pageDict, objects) {
  let additions = ''
  for (const key of ['MediaBox', 'CropBox']) {
    if (hasDirectPageKey(pageDict, key)) continue
    const value = inheritedPageAttributeValue(pageDict, key, objects)
    if (value) additions += ` /${key} ${value}`
  }
  if (!hasDirectPageKey(pageDict, 'Resources')) {
    const resources = inheritedPageAttributeValue(pageDict, 'Resources', objects)
    if (resources) additions += ` /Resources ${resources}`
  }
  if (!hasDirectPageKey(pageDict, 'Rotate')) {
    const rotation = normalizeRotation(pageRotation(pageDict, objects))
    if (rotation !== 0) additions += ` /Rotate ${rotation}`
  }
  return additions ? beforeClosingDict(pageDict, additions) : pageDict
}

function pdfStringUtf16(text) {
  const buffer = Buffer.from(text, 'utf16le')
  for (let i = 0; i < buffer.length; i += 2) {
    const high = buffer[i]
    buffer[i] = buffer[i + 1]
    buffer[i + 1] = high
  }
  return `<FEFF${buffer.toString('hex').toUpperCase()}>`
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Every object written by serializeObjects gets generation 0 (the copy/move
 * operations renumber objects via rewriteReferences). References that survive
 * verbatim — stampPdf keeps object numbers — may point at a nonzero generation
 * of an incremental-update source; rewrite those to `<id> 0 R` so they match
 * the generation-0 objects actually written.
 */
function normalizeReferenceGenerations(dict, idSet) {
  return dict.replace(/(\d+)\s+(\d+)\s+R/g, (whole, idText, generationText) => {
    if (Number(generationText) === 0) return whole
    if (!idSet.has(Number(idText))) return whole
    return `${idText} 0 R`
  })
}

function needsGenerationRewrite(dict, idSet) {
  for (const match of dict.matchAll(/(\d+)\s+(\d+)\s+R/g)) {
    if (Number(match[2]) !== 0 && idSet.has(Number(match[1]))) return true
  }
  return false
}

/** Write a list of {id, dict, stream} objects as a fresh, xref-complete PDF. */
function serializeObjects(objects, { rootId, infoId = null } = {}) {
  const allObjects = objects.sort((a, b) => a.id - b.id)
  const maxId = allObjects[allObjects.length - 1]?.id ?? 0
  const idSet = new Set(allObjects.map((object) => object.id))
  const rewriteGenerations = allObjects.some((object) => needsGenerationRewrite(object.dict, idSet))
  const chunks = []
  let offset = 0
  const push = (value) => {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'latin1')
    chunks.push(buffer)
    offset += buffer.length
  }
  push('%PDF-1.7\n')
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
  const offsets = new Map()
  for (const object of allObjects) {
    offsets.set(object.id, offset)
    const dict = object.dict.trim()
    push(`${object.id} 0 obj\n`)
    push(`${rewriteGenerations ? normalizeReferenceGenerations(dict, idSet) : dict}\n`)
    if (object.stream) {
      push('stream\n')
      push(object.stream)
      push('\nendstream\n')
    }
    push('endobj\n')
  }
  const xrefStart = offset
  push(`xref\n0 ${maxId + 1}\n`)
  push('0000000000 65535 f \n')
  for (let id = 1; id <= maxId; id += 1) {
    const position = offsets.get(id)
    if (position === undefined) {
      // Sparse ids are legal (a parsed source can skip freed objects); they must
      // be written as free entries or strict readers reject the xref.
      push('0000000000 00000 f \n')
    } else {
      push(`${String(position).padStart(10, '0')} 00000 n \n`)
    }
  }
  const trailerInfo = infoId === null ? '' : ` /Info ${infoId} 0 R`
  push(`trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R${trailerInfo} >>\nstartxref\n${xrefStart}\n%%EOF\n`)
  return Buffer.concat(chunks)
}

/**
 * Merge one or more PDFs (typically one page each) into a single document.
 * Layers from every source are preserved through a combined /OCProperties, and
 * every page gets a bookmark.
 *
 * @param inputs - array of Buffers.
 * @param options.titles - one bookmark title per input (a multi-page input gets a
 *   ` (n)` suffix); when omitted, `pageTitles` is used instead.
 * @param options.pageTitles - one bookmark title per merged page, in page order.
 * @returns the merged PDF as a Buffer.
 */
export function mergePdfs(inputs, { titles = [], pageTitles = [] } = {}) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('mergePdfs needs at least one PDF')
  const sources = inputs.map(parsePdf)
  const copied = []
  const pageRefs = []
  const ocgRefs = []
  const offRefs = []
  // An indirect /OCProperties object cannot be merged into a single /OCProperties
  // key when several sources provide layers; with exactly one layered source the
  // copied object is referenced as-is so every key (not only /D) survives.
  let indirectOcRef = null
  let indirectOcCount = 0
  let layeredSourceCount = 0
  let nextId = 1

  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex]
    const catalogDict = source.catalog.dict
    const ocProperties = locateOcProperties(catalogDict, source.objects)
    const idMap = new Map()
    const oldIds = [...source.objects.keys()].sort((a, b) => a - b)
    for (const oldId of oldIds) {
      if (source.skipIds.has(oldId)) continue
      idMap.set(oldId, nextId)
      nextId += 1
    }
    for (const oldId of oldIds) {
      if (!idMap.has(oldId)) continue
      const object = source.objects.get(oldId)
      const isPage = source.pageIdSet.has(oldId)
      // The rebuilt page tree is flat, so attributes inherited from the old
      // /Pages nodes have to be written onto the page itself (T2).
      const sourceDict = isPage ? materializeInheritedPageAttributes(object.dict, source.objects) : object.dict
      copied.push({
        id: idMap.get(oldId),
        dict: rewriteReferences(sourceDict, idMap),
        stream: object.stream ?? null,
        page: isPage,
      })
    }
    const sourceOcgs = collectReferences(ocProperties.dict, 'OCGs')
    const sourceOff = collectReferences(ocProperties.dict, 'OFF')
    let sourceIndirectRef = null
    if (ocProperties.indirectId !== null) {
      const mapped = idMap.get(ocProperties.indirectId)
      if (mapped !== undefined) sourceIndirectRef = mapped
    }
    for (const oldOcg of sourceOcgs) {
      const mapped = idMap.get(oldOcg)
      if (mapped !== undefined) ocgRefs.push(mapped)
    }
    for (const oldOff of sourceOff) {
      const mapped = idMap.get(oldOff)
      if (mapped !== undefined) offRefs.push(mapped)
    }
    if (sourceIndirectRef !== null || sourceOcgs.length > 0) layeredSourceCount += 1
    if (sourceIndirectRef !== null) {
      indirectOcCount += 1
      if (indirectOcRef === null) indirectOcRef = sourceIndirectRef
    }
    source.pageOrder.forEach((oldPageId, pageIndex) => {
      const mapped = idMap.get(oldPageId)
      if (mapped === undefined) throw new Error(`page object ${oldPageId} was not copied`)
      const mergedPageIndex = pageRefs.length
      const explicitPageTitle = pageTitles[mergedPageIndex]
      pageRefs.push({
        id: mapped,
        title: explicitPageTitle !== undefined
          ? String(explicitPageTitle)
          : titles[sourceIndex] !== undefined
            ? titles[sourceIndex] + (source.pageOrder.length > 1 ? ` (${pageIndex + 1})` : '')
            : `Page ${pageRefs.length + 1}`,
      })
    })
  }

  const pagesId = nextId
  nextId += 1
  const catalogId = nextId
  nextId += 1
  let outlinesRootId = null
  const outlineItemIds = []
  if (pageRefs.length > 0) {
    outlinesRootId = nextId
    nextId += 1
    for (const _page of pageRefs) {
      outlineItemIds.push(nextId)
      nextId += 1
    }
  }
  const infoId = nextId
  nextId += 1

  for (const object of copied) {
    if (object.page) {
      object.dict = object.dict.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${pagesId} 0 R`)
    }
  }

  const newObjects = []
  const kids = pageRefs.map((page) => `${page.id} 0 R`).join(' ')
  newObjects.push({
    id: pagesId,
    dict: `<< /Type /Pages /Kids [${kids}] /Count ${pageRefs.length} >>`,
    stream: null,
  })

  let outlineDict = ''
  if (outlinesRootId !== null && pageRefs.length > 0) {
    newObjects.push({
      id: outlinesRootId,
      dict: `<< /Type /Outlines /Count ${pageRefs.length} /First ${outlineItemIds[0]} 0 R /Last ${outlineItemIds[outlineItemIds.length - 1]} 0 R >>`,
      stream: null,
    })
    pageRefs.forEach((page, index) => {
      const id = outlineItemIds[index]
      const parts = [
        '/Title ' + pdfStringUtf16(page.title),
        `/Parent ${outlinesRootId} 0 R`,
        `/Dest [${page.id} 0 R /Fit]`,
      ]
      if (index > 0) parts.push(`/Prev ${outlineItemIds[index - 1]} 0 R`)
      if (index < pageRefs.length - 1) parts.push(`/Next ${outlineItemIds[index + 1]} 0 R`)
      newObjects.push({ id, dict: `<< ${parts.join(' ')} >>`, stream: null })
    })
    outlineDict = ` /Outlines ${outlinesRootId} 0 R /PageMode /UseOutlines`
  }

  let ocProperties = ''
  if (indirectOcCount === 1 && layeredSourceCount === 1) {
    // A single layered source keeps its own /OCProperties object: it already
    // carries the layer list and the /D /OFF state, and the generic copy
    // remapped its references.
    ocProperties = ` /OCProperties ${indirectOcRef} 0 R`
  } else if (ocgRefs.length > 0) {
    const all = [...new Set(ocgRefs)].map((id) => `${id} 0 R`).join(' ')
    const off = [...new Set(offRefs)].map((id) => `${id} 0 R`).join(' ')
    ocProperties = ` /OCProperties << /OCGs [${all}] /D << /Order [${all}] /OFF [${off}] >> >>`
  }
  newObjects.push({
    id: catalogId,
    dict: `<< /Type /Catalog /Pages ${pagesId} 0 R${outlineDict}${ocProperties} >>`,
    stream: null,
  })
  newObjects.push({
    id: infoId,
    dict: `<< /Producer (dsh-auto-cad) /CreationDate (D:${stamp()}+08'00') >>`,
    stream: null,
  })

  return serializeObjects(copied.concat(newObjects), { rootId: catalogId, infoId })
}

/**
 * Copy a subset of pages into a new PDF. Page indexes are 0-based.
 * All non-page objects (fonts, images, content streams) are copied with
 * renumbered references, unselected page objects are dropped, and a fresh
 * single-level page tree plus one bookmark per page is written.
 *
 * @param buffer - source PDF.
 * @param pageIndexes - 0-based page indexes, duplicates are removed.
 * @param options.titles - optional bookmark titles, same order as pageIndexes.
 * @returns the extracted PDF as a Buffer.
 */
export function extractPdfPages(buffer, pageIndexes, { titles = [] } = {}) {
  const source = parsePdf(buffer)
  const pageCount = source.pageOrder.length
  if (!Array.isArray(pageIndexes) || pageIndexes.length === 0) {
    throw new Error('extractPdfPages needs at least one page index')
  }
  const wanted = []
  const seen = new Set()
  for (const raw of pageIndexes) {
    const index = Number(raw)
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) {
      throw new Error(`page ${raw} is outside 1-${pageCount}`)
    }
    if (seen.has(index)) continue
    seen.add(index)
    wanted.push(index)
  }
  const unselected = new Set()
  source.pageOrder.forEach((id, index) => {
    if (!seen.has(index)) unselected.add(id)
  })
  const skip = new Set([...source.skipIds, ...unselected])
  const idMap = new Map()
  let nextId = 1
  const oldIds = [...source.objects.keys()].sort((a, b) => a - b)
  for (const oldId of oldIds) {
    if (skip.has(oldId)) continue
    idMap.set(oldId, nextId)
    nextId += 1
  }
  const copied = []
  for (const oldId of oldIds) {
    if (!idMap.has(oldId)) continue
    const object = source.objects.get(oldId)
    const isPage = source.pageIdSet.has(oldId)
    // The rebuilt page tree is flat, so attributes inherited from the old
    // /Pages nodes have to be written onto the page itself (T2).
    const sourceDict = isPage ? materializeInheritedPageAttributes(object.dict, source.objects) : object.dict
    copied.push({
      id: idMap.get(oldId),
      dict: rewriteReferences(sourceDict, idMap),
      stream: object.stream ?? null,
      page: isPage,
    })
  }
  const pagesId = nextId
  nextId += 1
  const catalogId = nextId
  nextId += 1
  const outlineItemIds = []
  for (const _page of wanted) {
    outlineItemIds.push(nextId)
    nextId += 1
  }
  const outlinesRootId = nextId
  nextId += 1
  const infoId = nextId
  nextId += 1

  for (const object of copied) {
    if (object.page) {
      object.dict = object.dict.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${pagesId} 0 R`)
    }
  }
  const pageRefs = wanted.map((index) => ({ id: idMap.get(source.pageOrder[index]), index }))
  const newObjects = []
  const kids = pageRefs.map((page) => `${page.id} 0 R`).join(' ')
  newObjects.push({
    id: pagesId,
    dict: `<< /Type /Pages /Kids [${kids}] /Count ${pageRefs.length} >>`,
    stream: null,
  })
  newObjects.push({
    id: outlinesRootId,
    dict: `<< /Type /Outlines /Count ${pageRefs.length} /First ${outlineItemIds[0]} 0 R /Last ${outlineItemIds[outlineItemIds.length - 1]} 0 R >>`,
    stream: null,
  })
  pageRefs.forEach((page, index) => {
    const title = titles[index] !== undefined ? String(titles[index]) : `Page ${page.index + 1}`
    const parts = [
      '/Title ' + pdfStringUtf16(title),
      `/Parent ${outlinesRootId} 0 R`,
      `/Dest [${page.id} 0 R /Fit]`,
    ]
    if (index > 0) parts.push(`/Prev ${outlineItemIds[index - 1]} 0 R`)
    if (index < pageRefs.length - 1) parts.push(`/Next ${outlineItemIds[index + 1]} 0 R`)
    newObjects.push({ id: outlineItemIds[index], dict: `<< ${parts.join(' ')} >>`, stream: null })
  })

  const ocSource = locateOcProperties(source.catalog.dict, source.objects)
  const sourceOcgs = collectReferences(ocSource.dict, 'OCGs')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  const sourceOff = collectReferences(ocSource.dict, 'OFF')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  let ocProperties = ''
  const mappedOcProperties = ocSource.indirectId === null ? undefined : idMap.get(ocSource.indirectId)
  if (mappedOcProperties !== undefined) {
    // The source keeps /OCProperties in its own object: reference the copied
    // object so the layer definitions and the /D /OFF state survive (T1).
    ocProperties = ` /OCProperties ${mappedOcProperties} 0 R`
  } else if (sourceOcgs.length > 0) {
    const all = [...new Set(sourceOcgs)].map((id) => `${id} 0 R`).join(' ')
    const off = [...new Set(sourceOff)].map((id) => `${id} 0 R`).join(' ')
    ocProperties = ` /OCProperties << /OCGs [${all}] /D << /Order [${all}] /OFF [${off}] >> >>`
  }
  newObjects.push({
    id: catalogId,
    dict: `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlinesRootId} 0 R /PageMode /UseOutlines${ocProperties} >>`,
    stream: null,
  })
  newObjects.push({
    id: infoId,
    dict: `<< /Producer (dsh-auto-cad) /CreationDate (D:${stamp()}+08'00') >>`,
    stream: null,
  })
  return serializeObjects(copied.concat(newObjects), { rootId: catalogId, infoId })
}

const STAMP_FONT_RESOURCE = '/DSHStamp'

function pdfLiteralText(text) {
  return String(text)
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
}

function beforeClosingDict(dict, addition) {
  const index = dict.lastIndexOf('>>')
  if (index < 0) return `${dict}${addition}`
  return `${dict.slice(0, index)}${addition}${dict.slice(index)}`
}

/**
 * Visible page area: the effective /CropBox intersected with /MediaBox (both may
 * be inherited or indirect). Falls back to /MediaBox when there is no CropBox.
 */
function visiblePageBox(dict, objects) {
  const media = inheritedPdfBox(dict, 'MediaBox', objects)
  if (!media) return { x0: 0, y0: 0, x1: 595.28, y1: 841.89 }
  const crop = inheritedPdfBox(dict, 'CropBox', objects)
  if (!crop) return media
  const box = {
    x0: Math.max(media.x0, crop.x0),
    y0: Math.max(media.y0, crop.y0),
    x1: Math.min(media.x1, crop.x1),
    y1: Math.min(media.y1, crop.y1),
  }
  return box.x1 > box.x0 && box.y1 > box.y0 ? box : media
}

/**
 * `/Rotate` is applied by the reader to the whole page, including an appended
 * content stream, so a stamp drawn in plain user space appears rotated. This
 * returns the inverse rotation as a `cm` matrix plus the displayed page size, so
 * the stamp can be positioned in display coordinates (origin = bottom-left of
 * the page as the reader shows it, CropBox applied).
 */
function rotationCompensation(rotation, box) {
  const value = normalizeRotation(rotation)
  const width = box.x1 - box.x0
  const height = box.y1 - box.y0
  switch (value) {
    case 90:
      return { matrix: [0, 1, -1, 0, box.x1, box.y0], width: height, height: width }
    case 180:
      return { matrix: [-1, 0, 0, -1, box.x1, box.y1], width, height }
    case 270:
      return { matrix: [0, -1, 1, 0, box.x0, box.y1], width: height, height: width }
    default:
      return { matrix: [1, 0, 0, 1, box.x0, box.y0], width, height }
  }
}

function matrixText(matrix) {
  return matrix.map((value) => pdfNumber(value)).join(' ')
}

/** Locate an inline `/Resources << ... >>` dictionary inside a page/parent dict. */
function locateInlineResources(dict) {
  const keyAt = dict.indexOf('/Resources')
  if (keyAt < 0) return null
  const tail = dict.slice(keyAt)
  if (!/^\/Resources\s*<</.test(tail)) return null
  const dictStart = keyAt + tail.indexOf('<<')
  try {
    const parsed = readDictionary(dict, dictStart)
    return { start: dictStart, end: parsed.end, dict: parsed.dict }
  } catch {
    return null
  }
}

/** Add the stamp font to a font-mapping dictionary object (`<< /F1 5 0 R >>`). */
function injectStampFontIntoFontDict(dict, fontId) {
  if (dict.includes(STAMP_FONT_RESOURCE)) return dict
  const open = dict.indexOf('<<')
  if (open < 0) return dict
  return `${dict.slice(0, open + 2)} ${STAMP_FONT_RESOURCE} ${fontId} 0 R${dict.slice(open + 2)}`
}

/**
 * Merge the stamp font into a resources dictionary. The existing /Font entry is
 * reused — direct `<< ... >>` by injecting a name, indirect `N 0 R` by patching
 * the referenced font-mapping object — so the file never ends up with two /Font
 * keys or with a font resource that the content stream cannot reference.
 */
function injectStampFontIntoResourcesDict(dict, objects, patched, fontId) {
  if (dict.includes(STAMP_FONT_RESOURCE)) return dict
  const directFont = /\/Font\s*<</.exec(dict)
  const indirectFont = /\/Font\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (directFont && (!indirectFont || directFont.index < indirectFont.index)) {
    const insertAt = directFont.index + '/Font <<'.length
    return `${dict.slice(0, insertAt)} ${STAMP_FONT_RESOURCE} ${fontId} 0 R${dict.slice(insertAt)}`
  }
  if (indirectFont) {
    const fontObjectId = Number(indirectFont[1])
    const fontObject = objects.get(fontObjectId)
    const currentFontDict = patched.get(fontObjectId) ?? fontObject?.dict
    if (typeof currentFontDict === 'string' && currentFontDict.includes('<<')) {
      patched.set(fontObjectId, injectStampFontIntoFontDict(currentFontDict, fontId))
      return dict
    }
    // Dangling /Font reference: replace it rather than emitting a second /Font key.
    return dict.replace(indirectFont[0], `/Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >>`)
  }
  const open = dict.indexOf('<<')
  if (open < 0) return dict
  return `${dict.slice(0, open + 2)} /Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >>${dict.slice(open + 2)}`
}

/**
 * Find where a page gets its resources from and merge the stamp font in: the
 * page's own inline/indirect /Resources first, then the inherited /Resources of
 * the /Parent chain. Returns the patched owner dict, or null when the page has
 * no resources anywhere (the caller then writes a new /Resources).
 */
function ensureStampFontOnPage(pageDict, objects, patched, fontId) {
  const attachToOwner = (ownerDict) => {
    if (ownerDict === null || ownerDict === undefined) return null
    const resourceRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(ownerDict)
    if (resourceRef) {
      const resourceId = Number(resourceRef[1])
      const resourceObject = objects.get(resourceId)
      const current = patched.get(resourceId) ?? resourceObject?.dict
      if (typeof current === 'string') {
        patched.set(resourceId, injectStampFontIntoResourcesDict(current, objects, patched, fontId))
      }
      return ownerDict
    }
    const inline = locateInlineResources(ownerDict)
    if (!inline) return null
    const updated = injectStampFontIntoResourcesDict(inline.dict, objects, patched, fontId)
    return `${ownerDict.slice(0, inline.start)}${updated}${ownerDict.slice(inline.end)}`
  }
  const pageResult = attachToOwner(pageDict)
  if (pageResult !== null) return pageResult
  let current = pageDict
  for (let depth = 0; depth < 10; depth += 1) {
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(current)
    if (!parent) break
    const parentId = Number(parent[1])
    const parentObject = objects.get(parentId)
    if (!parentObject) break
    const parentDict = patched.get(parentId) ?? parentObject.dict
    const parentResult = attachToOwner(parentDict)
    if (parentResult !== null) {
      patched.set(parentId, parentResult)
      return pageDict
    }
    current = parentDict
  }
  return null
}

function patchContents(pageDict, streamId) {
  const array = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageDict)
  if (array) {
    return pageDict.replace(array[0], `/Contents [${array[1].trim()} ${streamId} 0 R ]`)
  }
  const reference = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageDict)
  if (reference) {
    return pageDict.replace(reference[0], `/Contents [${reference[1]} 0 R ${streamId} 0 R ]`)
  }
  return beforeClosingDict(pageDict, ` /Contents ${streamId} 0 R`)
}

/** Existing page content references, with an indirect array unwrapped into its stream refs. */
function pageContentReferences(pageDict, objects) {
  const array = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageDict)
  if (array) {
    return { refs: [...array[1].matchAll(/(\d+)\s+\d+\s+R/g)].map(match => match[1]), clause: array[0] }
  }
  const reference = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageDict)
  if (reference) {
    const target = objects.get(Number(reference[1]))
    const targetDict = target?.dict?.trim() ?? ''
    if (targetDict.startsWith('[')) {
      const refs = [...targetDict.matchAll(/(\d+)\s+\d+\s+R/g)].map(match => match[1])
      return { refs, clause: reference[0] }
    }
    return { refs: [reference[1]], clause: reference[0] }
  }
  return { refs: [], clause: '' }
}

/**
 * Put the original content between `q` and `Q` and then append the stamp.
 * AutoCAD plots start with an unbalanced `cm` scale, so a plain appended stream
 * inherits that transform and the stamp lands off the visible page.
 */
function patchContentsWrapped(pageDict, prefixId, restoreId, stampId, objects) {
  const { refs, clause } = pageContentReferences(pageDict, objects)
  const inner = refs.map(id => `${id} 0 R`).join(' ')
  return { dict: replaceContentsClause(pageDict, clause, `[${prefixId} 0 R ${inner} ${restoreId} 0 R ${stampId} 0 R ]`), wrapped: refs.length > 0 }
}

function replaceContentsClause(pageDict, clause, replacement) {
  if (clause) return pageDict.replace(clause, `/Contents ${replacement}`)
  return beforeClosingDict(pageDict, ` /Contents ${replacement}`)
}

/**
 * Decode one content stream with an explicit success flag. The v0.45 analyser
 * only inflates plain FlateDecode streams; other filters, corrupt Flate data,
 * oversized streams and exhausted budgets used to collapse into the empty
 * string, which made "could not read" indistinguishable from "no operators".
 * D4's pdf.text needs that distinction (unknown vs a real zero-text failure).
 */
function decodeContentStream(object, budget) {
  if (!object?.stream) return { ok: false, text: '', reason: 'missing-stream' }
  const dict = object.dict ?? ''
  const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict)
  const remaining = MAX_TOTAL_INFLATED_CONTENT - budget.used
  if (remaining <= 0) return { ok: false, text: '', reason: 'inflate-budget-exhausted' }
  if (!filterMatch && /\/Filter\s+\d+\s+\d+\s+R/.test(dict)) {
    return { ok: false, text: '', reason: 'unsupported-filter:indirect' }
  }
  if (filterMatch) {
    const filters = [...filterMatch[1].matchAll(/\/([A-Za-z0-9]+)/g)].map(match => match[1])
    if (filters.length !== 1 || filters[0] !== 'FlateDecode') {
      return { ok: false, text: '', reason: `unsupported-filter:${filters.join('+') || 'unknown'}` }
    }
    const maxOutputLength = Math.min(MAX_INFLATED_STREAM, remaining)
    try {
      const inflated = inflateSync(object.stream, { maxOutputLength }).toString('latin1')
      budget.used += inflated.length
      return { ok: true, text: inflated, reason: '' }
    } catch {
      return { ok: false, text: '', reason: 'flate-decode-failed' }
    }
  }
  if (object.stream.length > Math.min(MAX_INFLATED_STREAM, remaining)) {
    return { ok: false, text: '', reason: 'stream-too-large' }
  }
  const raw = object.stream.toString('latin1')
  budget.used += raw.length
  return { ok: true, text: raw, reason: '' }
}

/** Legacy string wrapper: callers that only measure line widths keep '' on failure. */
function contentStreamText(object, budget) {
  const decoded = decodeContentStream(object, budget)
  return decoded.ok ? decoded.text : ''
}

/**
 * Net `q` minus `Q` count of a page's original content. Some plots leave an
 * unbalanced `q`/clip behind, which would also clip an appended stamp, so the
 * wrapper emits one `Q` per leftover level.
 */
function graphicsStackImbalance(pageDict, objects, budget) {
  const { refs } = pageContentReferences(pageDict, objects)
  let text = ''
  for (const ref of refs) {
    const object = objects.get(Number(ref))
    if (object) text += `${contentStreamText(object, budget)}\n`
  }
  const cleaned = text
    .replace(/%[^\r\n]*/g, '')
    .replace(/\((?:\\.|[^)\\])*\)/g, '')
  const opens = (cleaned.match(/(?:^|\s)q(?=\s|$)/g) ?? []).length
  const closes = (cleaned.match(/(?:^|\s)Q(?=\s|$)/g) ?? []).length
  return opens - closes
}

/**
 * Validate a stamp font size (pt). Silent clamping used to turn `fontSize: 1e21`
 * into a `1e+21 Tf` token, which is invalid PDF number syntax; an out-of-range
 * size is now a readable Chinese error instead.
 */
function resolveStampFontSize(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  const size = Number(value)
  if (!Number.isFinite(size) || size < MIN_STAMP_FONT_SIZE || size > MAX_STAMP_FONT_SIZE) {
    throw new Error(
      `${label} 必须在 ${MIN_STAMP_FONT_SIZE}–${MAX_STAMP_FONT_SIZE} 之间（单位 pt），收到 ${JSON.stringify(value)}`,
    )
  }
  return size
}

/**
 * Add a text watermark and/or "n / N" page numbers to every page.
 *
 * The stamp is written as an extra content stream on top of the existing page
 * content and uses a built-in Helvetica font, so no font file is embedded and
 * only Latin-1 text can be drawn. Existing content, layers and bookmarks are
 * untouched: object numbers are preserved and the page dictionaries are patched
 * in place before re-serialising. The position compensates the page /Rotate and
 * uses the visible (CropBox ∩ MediaBox) area, so the watermark stays upright and
 * the page number stays at the bottom of the displayed page.
 *
 * @returns the stamped PDF as a Buffer.
 */
export function stampPdf(buffer, { watermark = '', pageNumbers = false, fontSize = 56, numberSize = 10 } = {}) {
  const text = String(watermark ?? '').trim()
  if (!text && !pageNumbers) throw new Error('stampPdf needs a watermark text or pageNumbers')
  const source = parsePdf(buffer)
  const objects = source.objects
  const pageCount = source.pageOrder.length
  if (pageCount === 0) throw new Error('this PDF has no pages')
  const maxId = Math.max(0, ...[...objects.keys()])
  let nextId = maxId + 1
  const fontId = nextId
  nextId += 1
  // Original content streams are wrapped in q...Q so a stray transform from a
  // plot (AutoCAD writes an unbalanced `cm`) does not leak into the stamp.
  const prefixContextId = nextId
  nextId += 1

  const patched = new Map()
  const pageDicts = new Map()
  const streams = [
    { id: prefixContextId, dict: '<< /Length 2 >>', stream: Buffer.from('q\n', 'latin1') },
  ]
  const escapeText = pdfLiteralText(text)
  const inflateBudget = { used: 0 }

  const watermarkSize = resolveStampFontSize(fontSize, 56, '水印字号 fontSize')
  const pageNumberSize = resolveStampFontSize(numberSize, 10, '页码字号 numberSize')

  for (let index = 0; index < pageCount; index += 1) {
    const pageId = source.pageOrder[index]
    const page = objects.get(pageId)
    if (!page) continue
    let dict = page.dict

    const resourceResult = ensureStampFontOnPage(dict, objects, patched, fontId)
    if (resourceResult !== null) {
      dict = resourceResult
    } else {
      dict = beforeClosingDict(dict, ` /Resources << /Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >> >>`)
    }

    const box = visiblePageBox(dict, objects)
    // A forged /MediaBox (e.g. `[0 0 1e30 1e30]`) would otherwise be written into
    // the appended content stream as an exponent token, which is invalid PDF.
    assertPdfNumber(box.x0, '页面 MediaBox 坐标')
    assertPdfNumber(box.y0, '页面 MediaBox 坐标')
    assertPdfNumber(box.x1, '页面 MediaBox 坐标')
    assertPdfNumber(box.y1, '页面 MediaBox 坐标')
    const compensation = rotationCompensation(pageRotation(dict, objects), box)
    const display = compensation

    const operations = []
    if (text) {
      const angle = Math.atan2(display.height, display.width)
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const x = display.width * 0.12
      const y = display.height * 0.22
      operations.push('q 0.82 0.82 0.82 rg')
      operations.push(`q ${matrixText(compensation.matrix)} cm`)
      operations.push(`BT ${STAMP_FONT_RESOURCE} ${watermarkSize} Tf ${cos.toFixed(4)} ${sin.toFixed(4)} ${(-sin).toFixed(4)} ${cos.toFixed(4)} ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapeText}) Tj ET`)
      operations.push('Q')
      operations.push('Q')
    }
    if (pageNumbers) {
      const label = pdfLiteralText(`${index + 1} / ${pageCount}`)
      const labelWidth = String(`${index + 1} / ${pageCount}`).length * pageNumberSize * 0.5
      const x = (display.width - labelWidth) / 2
      const y = 18
      operations.push(`q 0 0 0 rg q ${matrixText(compensation.matrix)} cm BT ${STAMP_FONT_RESOURCE} ${pageNumberSize} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${label}) Tj ET Q Q`)
    }
    const content = operations.join('\n')
    const contentBuffer = Buffer.from(content, 'latin1')
    const streamId = nextId
    nextId += 1
    streams.push({ id: streamId, dict: `<< /Length ${contentBuffer.length} >>`, stream: contentBuffer })
    const closeCount = Math.max(1, graphicsStackImbalance(dict, objects, inflateBudget) + 1)
    const restoreBody = Buffer.from('Q\n'.repeat(closeCount), 'latin1')
    const restoreId = nextId
    nextId += 1
    streams.push({ id: restoreId, dict: `<< /Length ${restoreBody.length} >>`, stream: restoreBody })
    dict = patchContentsWrapped(dict, prefixContextId, restoreId, streamId, objects).dict
    pageDicts.set(pageId, dict)
  }

  const result = []
  for (const [id, object] of objects) {
    const dict = pageDicts.get(id) ?? patched.get(id) ?? object.dict
    result.push({ id, dict, stream: object.stream ?? null })
  }
  result.push({
    id: fontId,
    dict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    stream: null,
  })
  for (const stream of streams) result.push(stream)
  return serializeObjects(result, { rootId: source.catalogId, infoId: source.infoId })
}

function decodePdfOutlineString(raw) {
  if (raw.startsWith('<')) {
    let hex = raw.slice(1, -1).replace(/\s+/g, '')
    if (hex.length % 2 === 1) hex += '0'
    const bytes = Buffer.from(hex, 'hex')
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      const rest = Buffer.from(bytes.subarray(2))
      rest.swap16()
      return rest.toString('utf16le')
    }
    return bytes.toString('latin1')
  }
  return raw.slice(1, -1).replace(/\\([()\\])/g, '$1')
}

// ------------------------------------------------- named destinations / bookmarks
// Word/WPS-style PDFs bookmark with named destinations (/Dest (name) plus a
// /Names /Dests tree) instead of a direct `[page 0 R /Fit]` array. Resolving
// them keeps the TOC page numbers and the reorder bookmark titles.

function skipPdfWhitespace(text, index) {
  let cursor = index
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  return cursor
}

/** Read one PDF literal/hex string token starting at `index`. */
function readPdfStringToken(text, index) {
  const cursor = skipPdfWhitespace(text, index)
  if (text[cursor] === '(') {
    let depth = 0
    let i = cursor
    while (i < text.length) {
      const char = text[i]
      if (char === '\\') {
        i += 2
        continue
      }
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) return { raw: text.slice(cursor, i + 1), end: i + 1 }
      }
      i += 1
    }
    return null
  }
  if (text[cursor] === '<' && text[cursor + 1] !== '<') {
    const close = text.indexOf('>', cursor + 1)
    if (close < 0) return null
    return { raw: text.slice(cursor, close + 1), end: close + 1 }
  }
  return null
}

/** Read a balanced `[...]` token; strings and hex strings may contain brackets. */
function readPdfArrayToken(text, index) {
  let cursor = skipPdfWhitespace(text, index)
  if (text[cursor] !== '[') return null
  const start = cursor
  let depth = 0
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '(' || (char === '<' && text[cursor + 1] !== '<')) {
      const token = readPdfStringToken(text, cursor)
      if (!token) return null
      cursor = token.end
      continue
    }
    if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) return { raw: text.slice(start, cursor + 1), end: cursor + 1 }
    }
    cursor += 1
  }
  return null
}

/** Decode a PDF name token (`/Name#20X` -> `Name X`). */
function decodePdfName(raw) {
  return String(raw ?? '').replace(/^\//, '').replace(/#([0-9A-Fa-f]{2})/g, (match, hex) => {
    const code = parseInt(hex, 16)
    return code > 0 && code < 128 ? String.fromCharCode(code) : match
  })
}

/** Read the value of `/key` from a dictionary: array, dict, string, name or indirect object. */
function readPdfValueForKey(dict, key, objects, depth = 0) {
  if (!dict || depth > 8) return null
  const keyMatch = new RegExp(`/${key}(?![A-Za-z0-9])`).exec(dict)
  if (!keyMatch) return null
  const valueAt = skipPdfWhitespace(dict, keyMatch.index + keyMatch[0].length)
  const rest = dict.slice(valueAt)
  if (rest.startsWith('[')) {
    const array = readPdfArrayToken(dict, valueAt)
    return array ? array.raw : null
  }
  if (rest.startsWith('<<')) {
    try {
      return readDictionary(dict, valueAt).dict
    } catch {
      return null
    }
  }
  if (rest.startsWith('(') || (rest.startsWith('<') && rest[1] !== '<')) {
    return readPdfStringToken(dict, valueAt)?.raw ?? null
  }
  const nameMatch = /^\/[^\s/<>\[\](){}%]*/.exec(rest)
  if (nameMatch) return nameMatch[0]
  const refMatch = /^(\d+)\s+(\d+)\s+R/.exec(rest)
  if (refMatch && objects) {
    const target = objects.get(Number(refMatch[1]))
    return target ? target.dict.trim() : null
  }
  return null
}

/** Read any PDF value token (array/dict/string/name/ref/number) at `index`. */
function readPdfObjectToken(text, index, objects) {
  const at = skipPdfWhitespace(text, index)
  if (text[at] === '[') return readPdfArrayToken(text, at)
  if (text.startsWith('<<', at)) {
    try {
      const parsed = readDictionary(text, at)
      return { raw: parsed.dict, end: parsed.end }
    } catch {
      return null
    }
  }
  if (text[at] === '(' || (text[at] === '<' && text[at + 1] !== '<')) return readPdfStringToken(text, at)
  const nameMatch = /^\/[^\s/<>\[\](){}%]*/.exec(text.slice(at))
  if (nameMatch) return { raw: nameMatch[0], end: at + nameMatch[0].length }
  const refMatch = /^(\d+)\s+(\d+)\s+R/.exec(text.slice(at))
  if (refMatch) {
    const target = objects.get(Number(refMatch[1]))
    return { raw: target ? target.dict.trim() : null, end: at + refMatch[0].length }
  }
  const numberMatch = /^[-+]?\d+(?:\.\d+)?/.exec(text.slice(at))
  if (numberMatch) return { raw: numberMatch[0], end: at + numberMatch[0].length }
  return null
}

/** Resolve a destination value (array, named string or `<< /D ... >>`) to a page index. */
function destinationPageIndex(rawValue, objects, pageIndexMap, namedDestinations, depth = 0) {
  if (rawValue === null || rawValue === undefined || depth > 6) return undefined
  const value = String(rawValue).trim()
  if (value.startsWith('<<')) {
    const nested = readPdfValueForKey(value, 'D', objects, depth + 1)
    return nested === null ? undefined : destinationPageIndex(nested, objects, pageIndexMap, namedDestinations, depth + 1)
  }
  if (value.startsWith('[')) {
    const refMatch = /^\[\s*(\d+)\s+(\d+)\s+R/.exec(value)
    if (refMatch) return pageIndexMap.get(Number(refMatch[1]))
    const numberMatch = /^\[\s*(\d+)(?=\s|\])/.exec(value)
    if (numberMatch) {
      const index = Number(numberMatch[1])
      return Number.isInteger(index) && index >= 0 ? index : undefined
    }
    return undefined
  }
  if (value.startsWith('(') || (value.startsWith('<') && !value.startsWith('<<'))) {
    const name = decodePdfOutlineString(value)
    const named = namedDestinations.get(name)
    return named === undefined ? undefined : destinationPageIndex(named, objects, pageIndexMap, namedDestinations, depth + 1)
  }
  if (value.startsWith('/')) {
    const named = namedDestinations.get(decodePdfName(value))
    return named === undefined ? undefined : destinationPageIndex(named, objects, pageIndexMap, namedDestinations, depth + 1)
  }
  return undefined
}

/** Collect named destinations from catalog /Dests and /Names /Dests name trees. */
function collectNamedDestinations(source) {
  const destinations = new Map()
  const objects = source.objects
  const addEntry = (name, value) => {
    if (destinations.size >= MAX_PDF_OUTLINE_ITEMS) return
    const key = decodePdfName(name)
    if (key && value && !destinations.has(key)) destinations.set(key, value)
  }
  const addNameTreePairs = (arrayText) => {
    let cursor = arrayText.indexOf('[') + 1
    let guard = 0
    while (cursor > 0 && cursor < arrayText.length && guard < 20000) {
      guard += 1
      cursor = skipPdfWhitespace(arrayText, cursor)
      if (cursor >= arrayText.length || arrayText[cursor] === ']') break
      const nameToken = readPdfStringToken(arrayText, cursor)
      if (!nameToken) {
        cursor += 1
        continue
      }
      const value = readPdfObjectToken(arrayText, nameToken.end, objects)
      if (!value) break
      if (value.raw !== null) addEntry(decodePdfOutlineString(nameToken.raw), value.raw)
      cursor = value.end
    }
  }
  const addDestsDict = (dictText) => {
    // Old style `<< /name [page 0 R /Fit] ... >>`.
    let cursor = dictText.indexOf('<<')
    if (cursor < 0) return
    cursor += 2
    let guard = 0
    while (cursor < dictText.length && guard < 20000) {
      guard += 1
      cursor = skipPdfWhitespace(dictText, cursor)
      if (dictText.startsWith('>>', cursor) || cursor >= dictText.length) break
      const nameMatch = /^\/[^\s/<>\[\](){}%]*/.exec(dictText.slice(cursor))
      if (!nameMatch) {
        cursor += 1
        continue
      }
      const value = readPdfObjectToken(dictText, cursor + nameMatch[0].length, objects)
      if (!value) {
        cursor += 1
        continue
      }
      if (value.raw !== null) addEntry(nameMatch[0], value.raw)
      cursor = value.end
    }
  }
  const visitedTrees = new Set()
  let treeBudget = MAX_PDF_OUTLINE_ITEMS
  const addDestsValue = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 8 || treeBudget <= 0) return
    treeBudget -= 1
    const text = String(value).trim()
    if (text.startsWith('[')) {
      addNameTreePairs(text)
      return
    }
    if (!text.startsWith('<<')) return
    const kids = readPdfValueForKey(text, 'Kids', objects)
    if (kids) {
      for (const match of kids.matchAll(/(\d+)\s+\d+\s+R/g)) {
        const id = Number(match[1])
        // Name trees are supposed to be trees; a cycle would otherwise make the
        // recursion exponential (depth limit alone does not bound the work).
        if (visitedTrees.has(id)) continue
        visitedTrees.add(id)
        const object = objects.get(id)
        if (object) addDestsValue(object.dict, depth + 1)
      }
      return
    }
    const namesValue = readPdfValueForKey(text, 'Names', objects)
    if (namesValue !== null) {
      addDestsValue(namesValue, depth + 1)
      return
    }
    addDestsDict(text)
  }
  const catalog = source.catalog.dict
  const catalogDests = readPdfValueForKey(catalog, 'Dests', objects)
  if (catalogDests) addDestsValue(catalogDests)
  const namesValue = readPdfValueForKey(catalog, 'Names', objects)
  if (namesValue) {
    const namesDests = readPdfValueForKey(namesValue, 'Dests', objects)
    if (namesDests) addDestsValue(namesDests)
  }
  return destinations
}

/**
 * Read bookmark entries from a PDF: [{title, pageIndex}] where pageIndex is the
 * 0-based page the bookmark points at (or null when the destination cannot be
 * resolved). Nested bookmarks are flattened in document order.
 */
/**
 * Walk the outline tree and report whether the walk was complete. The public
 * readPdfOutlines() keeps returning just the entry titles; D4's title pairing
 * uses the detailed form so a truncated/dangling outline tree is unknown, not
 * evidence that "there are no matching bookmarks".
 */
export function readPdfOutlinesDetailed(buffer) {
  const source = parsePdf(buffer)
  const catalogRef = /\/Outlines\s+(\d+)\s+\d+\s+R/.exec(source.catalog.dict)
  if (!catalogRef) return { entries: [], complete: true, notes: [] }
  const pageIndex = new Map(source.pageOrder.map((id, index) => [id, index]))
  const namedDestinations = collectNamedDestinations(source)
  const entries = []
  const visited = new Set()
  const notes = []
  let inspected = 0
  const mark = note => { if (!notes.includes(note)) notes.push(note) }
  const walk = (startId, depth) => {
    if (!startId) return
    if (depth > MAX_PDF_OUTLINE_DEPTH) { mark('outline-depth-limit'); return }
    let current = startId
    let guard = 0
    while (current) {
      if (guard >= MAX_PDF_OUTLINE_SIBLINGS) { mark('outline-sibling-limit'); break }
      // A corrupt outline can reach the same object through several paths; only
      // walk it once so the traversal stays linear in the number of objects.
      if (visited.has(current)) { mark('outline-cycle-or-shared-link'); break }
      if (inspected >= MAX_PDF_OUTLINE_ITEMS) { mark('outline-item-limit'); break }
      guard += 1
      visited.add(current)
      inspected += 1
      const object = source.objects.get(current)
      if (!object) { mark(`outline-object-missing:${current}`); break }
      const titleMatch = /\/Title\s*(<[0-9A-Fa-f\s]+>|\((?:\\.|[^)\\]|\\(?:[()\\]|\d{1,3}))*\))/.exec(object.dict)
      const title = titleMatch ? decodePdfOutlineString(titleMatch[1]) : ''
      let targetIndex
      const destValue = readPdfValueForKey(object.dict, 'Dest', source.objects)
      if (destValue !== null) {
        targetIndex = destinationPageIndex(destValue, source.objects, pageIndex, namedDestinations)
      }
      if (targetIndex === undefined) {
        const actionValue = readPdfValueForKey(object.dict, 'A', source.objects)
        if (actionValue && String(actionValue).trim().startsWith('<<')) {
          const actionDest = readPdfValueForKey(actionValue, 'D', source.objects)
          if (actionDest !== null) {
            targetIndex = destinationPageIndex(actionDest, source.objects, pageIndex, namedDestinations)
          }
        }
      }
      if (title) entries.push({ title, pageIndex: targetIndex === undefined ? null : targetIndex })
      const first = /\/First\s+(\d+)\s+\d+\s+R/.exec(object.dict)
      if (first) walk(Number(first[1]), depth + 1)
      const next = /\/Next\s+(\d+)\s+\d+\s+R/.exec(object.dict)
      current = next ? Number(next[1]) : 0
    }
  }
  walk(Number(catalogRef[1]), 0)
  return { entries, complete: notes.length === 0, notes }
}

export function readPdfOutlines(buffer) {
  return readPdfOutlinesDetailed(buffer).entries
}

// ------------------------------------------------- page rotation & reorder

/** Normalise any /Rotate value into 0/90/180/270. */
function normalizeRotation(value) {
  return ((Math.round(Number(value)) % 360) + 360) % 360
}

/** Effective /Rotate of a page dictionary, following inherited /Parent values. */
function pageRotation(dict, objects, depth = 0) {
  // /Rotate may be an indirect integer (`/Rotate 6 0 R`, object 6 = 90). Reading
  // the "6" as the angle would write an invalid /Rotate into rebuilt pages.
  const indirect = /\/Rotate\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (indirect) {
    if (depth >= 10) return 0
    const target = objects.get(Number(indirect[1]))
    const value = target ? /^\s*([+-]?\d+)/.exec(String(target.dict).trim()) : null
    return value ? Number(value[1]) : 0
  }
  const match = /\/Rotate\s+([+-]?\d+)(?!\s+\d+\s+R)/.exec(dict)
  if (match) return Number(match[1])
  const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (!parent || depth >= 10) return 0
  const parentObject = objects.get(Number(parent[1]))
  return parentObject ? pageRotation(parentObject.dict, objects, depth + 1) : 0
}

/** Replace or append an absolute /Rotate value on a page dictionary. */
function setPageRotation(dict, value) {
  if (/\/Rotate\s+\d+\s+\d+\s+R/.test(dict)) return dict.replace(/\/Rotate\s+\d+\s+\d+\s+R/, `/Rotate ${value}`)
  if (/\/Rotate\s+[+-]?\d+/.test(dict)) return dict.replace(/\/Rotate\s+[+-]?\d+/, `/Rotate ${value}`)
  return beforeClosingDict(dict, ` /Rotate ${value}`)
}

/** Point a page dictionary at the rebuilt page tree root. */
function setPageParent(dict, pagesId) {
  if (/\/Parent\s+\d+\s+\d+\s+R/.test(dict)) return dict.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${pagesId} 0 R`)
  return beforeClosingDict(dict, ` /Parent ${pagesId} 0 R`)
}

/** Validate a rotation angle and normalise it to 0/90/180/270. */
function rotationDelta(degrees) {
  const value = Number(degrees)
  if (!Number.isFinite(value) || value % 90 !== 0) {
    throw new Error('degrees must be a multiple of 90 (90, 180 or 270)')
  }
  return normalizeRotation(value)
}

/**
 * Parse a page selection into 1-based numbers; duplicates are kept.
 *
 * Every limit is checked *before* a range is expanded: a token like
 * `1-999999999999999999999` used to push numbers in a loop until the process ran
 * out of memory (and `page += 1` stops making progress above 2^53, so the loop
 * never ended). A range longer than the document is necessarily out of bounds,
 * so it is rejected without expanding.
 */
function parsePageSelection(pages, pageCount, optionName = 'pages') {
  const numbers = []
  const pushChecked = (value, token) => {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${optionName} has an invalid page number "${token}"`)
    }
    numbers.push(value)
    if (numbers.length > MAX_EXPANDED_PAGES) {
      throw new Error(`${optionName} selects more than ${MAX_EXPANDED_PAGES} pages`)
    }
  }
  const addToken = (raw) => {
    const token = String(raw).trim()
    if (!token) throw new Error(`${optionName} has an empty page number`)
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
        throw new Error(`${optionName} range "${token}" is not a valid page range`)
      }
      if (from > to) throw new Error(`${optionName} range "${token}" is reversed`)
      const length = to - from + 1
      if (!Number.isSafeInteger(length) || length > pageCount) {
        throw new Error(`${optionName} range "${token}" is outside 1-${pageCount}`)
      }
      if (from > pageCount) throw new Error(`page ${from} is outside 1-${pageCount}`)
      if (numbers.length + length > MAX_EXPANDED_PAGES) {
        throw new Error(`${optionName} selects more than ${MAX_EXPANDED_PAGES} pages`)
      }
      for (let page = from; page <= to; page += 1) numbers.push(page)
      return
    }
    if (!/^\d+$/.test(token)) throw new Error(`${optionName} has an invalid page number "${token}"`)
    pushChecked(Number(token), token)
  }
  if (pages === 'all' || pages === undefined) {
    if (pageCount > MAX_EXPANDED_PAGES) throw new Error(`this PDF has more than ${MAX_EXPANDED_PAGES} pages; select pages explicitly`)
    for (let page = 1; page <= pageCount; page += 1) numbers.push(page)
  } else if (Array.isArray(pages)) {
    if (pages.length > MAX_EXPANDED_PAGES) throw new Error(`${optionName} selects more than ${MAX_EXPANDED_PAGES} pages`)
    for (const entry of pages) addToken(entry)
  } else if (typeof pages === 'string') {
    if (pages.length > MAX_PAGE_SELECTION_TEXT) {
      throw new Error(`${optionName} is longer than ${MAX_PAGE_SELECTION_TEXT} characters`)
    }
    for (const entry of pages.split(',')) addToken(entry)
  } else {
    throw new Error(`${optionName} must be 'all', an array or a page range string`)
  }
  if (numbers.length === 0) throw new Error(`${optionName} must not be empty`)
  for (const page of numbers) {
    if (page < 1 || page > pageCount) throw new Error(`page ${page} is outside 1-${pageCount}`)
  }
  return numbers
}

/**
 * Add a relative rotation to the selected pages (default: all of them).
 *
 * Existing /Rotate values accumulate, so rotating twice by 90 ends at 180.
 * Only the page dictionaries are patched: bookmarks, layers and every other
 * object survive because the document is re-serialised with a fresh xref.
 *
 * @param buffer - source PDF.
 * @param options.pages - 'all' (default), [1, 3] or '1-3,5'.
 * @param options.degrees - relative angle, a multiple of 90; -90 and 450 work.
 * @returns the rotated PDF as a Buffer.
 */
export function rotatePdf(buffer, { pages = 'all', degrees = 90 } = {}) {
  const delta = rotationDelta(degrees)
  const source = parsePdf(buffer)
  const selected = new Set(parsePageSelection(pages, source.pageOrder.length, 'pages'))
  for (const pageNumber of selected) {
    const page = source.objects.get(source.pageOrder[pageNumber - 1])
    if (!page) continue
    page.dict = setPageRotation(page.dict, normalizeRotation(pageRotation(page.dict, source.objects) + delta))
  }
  return serializePdf(source.objects, { rootId: source.rootId, infoId: source.infoId })
}

/**
 * Rebuild a document with the pages in a new order.
 *
 * Repeated pages are allowed: every occurrence becomes its own page object,
 * while shared objects (fonts, content streams, layers) are copied once.
 * Pages missing from the order are dropped. The page tree and the bookmarks are
 * rewritten; bookmark titles are reused from the source when possible.
 *
 * @param buffer - source PDF.
 * @param options.order - required, 1-based, e.g. '3,1,2' or [3, 1, 2].
 * @param options.rotate - optional {pages, degrees} applied after reordering;
 *   pages refer to the new page numbers.
 * @returns the reordered PDF as a Buffer.
 */
export function reorderPdf(buffer, { order, rotate } = {}) {
  if (order === undefined || order === null) throw new Error('reorderPdf needs an order')
  const source = parsePdf(buffer)
  const pageCount = source.pageOrder.length
  const positions = parsePageSelection(order, pageCount, 'order').map((page) => page - 1)
  let rotation = null
  if (rotate !== undefined && rotate !== null) {
    if (typeof rotate !== 'object') throw new Error('rotate must be an object like {pages, degrees}')
    rotation = {
      delta: rotationDelta(rotate.degrees ?? 90),
      positions: new Set(parsePageSelection(rotate.pages ?? 'all', positions.length, 'rotate.pages')),
    }
  }

  const wanted = new Set(positions)
  const unselected = new Set()
  source.pageOrder.forEach((id, index) => {
    if (!wanted.has(index)) unselected.add(id)
  })
  const skip = new Set([...source.skipIds, ...unselected])
  const oldIds = [...source.objects.keys()].sort((a, b) => a - b)
  const idMap = new Map()
  let nextId = 1
  for (const oldId of oldIds) {
    if (skip.has(oldId)) continue
    idMap.set(oldId, nextId)
    nextId += 1
  }
  // Effective rotation is read from the source object graph before references are
  // remapped: after rewriteReferences the /Parent chain points at output ids that
  // source.objects does not describe.
  const sourceRotations = source.pageOrder.map((id) => normalizeRotation(pageRotation(source.objects.get(id)?.dict ?? '', source.objects)))
  const copied = []
  const copiedById = new Map()
  for (const oldId of oldIds) {
    if (!idMap.has(oldId)) continue
    const object = source.objects.get(oldId)
    const isPage = source.pageIdSet.has(oldId)
    // The rebuilt page tree is flat, so attributes inherited from the old
    // /Pages nodes have to be written onto the page itself (T2).
    const sourceDict = isPage ? materializeInheritedPageAttributes(object.dict, source.objects) : object.dict
    const copy = {
      id: idMap.get(oldId),
      dict: rewriteReferences(sourceDict, idMap),
      stream: object.stream ?? null,
      page: isPage,
    }
    copied.push(copy)
    copiedById.set(copy.id, copy)
  }

  const firstPageObjects = new Map()
  const pageRefs = []
  for (const index of positions) {
    const originalId = source.pageOrder[index]
    const firstId = idMap.get(originalId)
    if (firstId === undefined) throw new Error(`page object ${originalId} was not copied`)
    const existing = firstPageObjects.get(index)
    let pageObject
    let inherited
    if (existing) {
      pageObject = { id: nextId, dict: existing.object.dict, stream: existing.object.stream, page: true }
      nextId += 1
      copied.push(pageObject)
      copiedById.set(pageObject.id, pageObject)
      inherited = existing.rotation
    } else {
      pageObject = copiedById.get(firstId)
      inherited = sourceRotations[index]
      firstPageObjects.set(index, { object: pageObject, rotation: inherited })
    }
    pageRefs.push({ id: pageObject.id, index, object: pageObject, rotation: inherited })
  }

  const pagesId = nextId
  nextId += 1
  const catalogId = nextId
  nextId += 1
  const outlineItemIds = []
  for (const _page of pageRefs) {
    outlineItemIds.push(nextId)
    nextId += 1
  }
  const outlinesRootId = nextId
  nextId += 1
  const infoId = nextId
  nextId += 1

  for (const object of copied) {
    if (!object.page) continue
    object.dict = setPageParent(object.dict, pagesId)
  }
  pageRefs.forEach((page, index) => {
    const extra = rotation && rotation.positions.has(index + 1) ? rotation.delta : 0
    const value = normalizeRotation(page.rotation + extra)
    if (value !== 0) page.object.dict = setPageRotation(page.object.dict, value)
  })

  const sourceTitles = new Map()
  try {
    for (const entry of readPdfOutlines(buffer)) {
      if (entry.pageIndex === null || entry.pageIndex === undefined) continue
      if (!sourceTitles.has(entry.pageIndex)) sourceTitles.set(entry.pageIndex, entry.title)
    }
  } catch {
    sourceTitles.clear()
  }

  const newObjects = []
  const kids = pageRefs.map((page) => `${page.id} 0 R`).join(' ')
  newObjects.push({
    id: pagesId,
    dict: `<< /Type /Pages /Kids [${kids}] /Count ${pageRefs.length} >>`,
    stream: null,
  })
  newObjects.push({
    id: outlinesRootId,
    dict: `<< /Type /Outlines /Count ${pageRefs.length} /First ${outlineItemIds[0]} 0 R /Last ${outlineItemIds[outlineItemIds.length - 1]} 0 R >>`,
    stream: null,
  })
  pageRefs.forEach((page, index) => {
    const title = sourceTitles.get(page.index) ?? `Page ${index + 1}`
    const parts = [
      '/Title ' + pdfStringUtf16(title),
      `/Parent ${outlinesRootId} 0 R`,
      `/Dest [${page.id} 0 R /Fit]`,
    ]
    if (index > 0) parts.push(`/Prev ${outlineItemIds[index - 1]} 0 R`)
    if (index < pageRefs.length - 1) parts.push(`/Next ${outlineItemIds[index + 1]} 0 R`)
    newObjects.push({ id: outlineItemIds[index], dict: `<< ${parts.join(' ')} >>`, stream: null })
  })

  const ocSource = locateOcProperties(source.catalog.dict, source.objects)
  let ocProperties = ''
  const mappedOcProperties = ocSource.indirectId === null ? undefined : idMap.get(ocSource.indirectId)
  if (mappedOcProperties !== undefined) {
    // Some producers keep /OCProperties in its own object; reuse it by reference
    // so layers survive (the generic copy already remapped its references).
    ocProperties = ` /OCProperties ${mappedOcProperties} 0 R`
  } else {
    const sourceOcgs = collectReferences(ocSource.dict, 'OCGs')
      .map((id) => idMap.get(id))
      .filter((id) => id !== undefined)
    const sourceOff = collectReferences(ocSource.dict, 'OFF')
      .map((id) => idMap.get(id))
      .filter((id) => id !== undefined)
    if (sourceOcgs.length > 0) {
      const all = [...new Set(sourceOcgs)].map((id) => `${id} 0 R`).join(' ')
      const off = [...new Set(sourceOff)].map((id) => `${id} 0 R`).join(' ')
      ocProperties = ` /OCProperties << /OCGs [${all}] /D << /Order [${all}] /OFF [${off}] >> >>`
    }
  }
  newObjects.push({
    id: catalogId,
    dict: `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlinesRootId} 0 R /PageMode /UseOutlines${ocProperties} >>`,
    stream: null,
  })
  newObjects.push({
    id: infoId,
    dict: `<< /Producer (dsh-auto-cad) /CreationDate (D:${stamp()}+08'00') >>`,
    stream: null,
  })
  return serializeObjects(copied.concat(newObjects), { rootId: catalogId, infoId })
}

function measurePdfTextWidth(text, size) {
  let width = 0
  for (const char of String(text)) {
    const code = char.codePointAt(0)
    if (code > 0x2e7f) width += size
    else if (char === ' ') width += size * 0.28
    else width += size * 0.52
  }
  return width
}

function pdfUtf16BeHex(text) {
  const bytes = Buffer.from(String(text), 'utf16le')
  for (let index = 0; index < bytes.length; index += 2) {
    const high = bytes[index]
    bytes[index] = bytes[index + 1]
    bytes[index + 1] = high
  }
  return bytes.toString('hex').toUpperCase()
}

/**
 * Create a one-page PDF from text/rule items. Text uses the predefined CJK font
 * STSong-Light (UniGB-UCS2-H), so Chinese renders in viewers with CJK support
 * without embedding a font file. Items:
 *   {text, size, x, y, align:'left'|'center'|'right', rgb:[r,g,b]}
 *   {type:'rule', x1, y1, x2, y2, width, rgb}
 */
export function createTextPdfPage(items, { widthPt = 595.28, heightPt = 841.89 } = {}) {
  const pageWidth = assertPdfNumber(widthPt, 'PDF 页面宽度 widthPt')
  const pageHeight = assertPdfNumber(heightPt, 'PDF 页面高度 heightPt')
  if (!(pageWidth > 0) || !(pageHeight > 0)) {
    throw new Error(`PDF 页面宽高必须是正数，收到 ${pageWidth} x ${pageHeight} pt`)
  }
  const operations = []
  // Every number in the content stream/MediaBox goes through pdfNumber: a raw
  // `toFixed` on NaN/Infinity/1e21 wrote `NaN` or `1e+21 Tf`, which are invalid
  // PDF tokens (audit low: createTextPdfPage validated only widthPt/heightPt).
  const pdfColor = (value, label) => {
    if (value === undefined || value === null) return '0.100 0.120 0.160'
    if (!Array.isArray(value) || value.length !== 3) {
      throw new Error(`${label} 必须是 [r,g,b] 三个数字，收到 ${JSON.stringify(value)}`)
    }
    return value.map((component, index) => pdfNumber(component, `${label}[${index}]`)).join(' ')
  }
  for (const item of items ?? []) {
    const color = pdfColor(item.rgb, 'PDF 颜色 rgb')
    if (item.type === 'rule') {
      operations.push(
        `q ${color} RG ${pdfNumber(item.width ?? 1, 'PDF 线条宽度 width')} w`
        + ` ${pdfNumber(item.x1, 'PDF 线条坐标 x1')} ${pdfNumber(item.y1, 'PDF 线条坐标 y1')} m`
        + ` ${pdfNumber(item.x2, 'PDF 线条坐标 x2')} ${pdfNumber(item.y2, 'PDF 线条坐标 y2')} l S Q`,
      )
      continue
    }
    const text = String(item.text ?? '')
    if (!text) continue
    const size = pdfNumber(item.size ?? 14, 'PDF 文字字号 size')
    const width = measurePdfTextWidth(text, Number(size))
    let x = pdfNumber(item.x ?? 0, 'PDF 文字坐标 x')
    if (item.align === 'center') x -= width / 2
    else if (item.align === 'right') x -= width
    operations.push(
      `q ${color} rg BT /DSH1 ${size} Tf 1 0 0 1 ${pdfNumber(x, 'PDF 文字坐标 x')}`
      + ` ${pdfNumber(item.y ?? 0, 'PDF 文字坐标 y')} Tm <${pdfUtf16BeHex(text)}> Tj ET Q`,
    )
  }
  const content = Buffer.from(operations.join('\n'), 'latin1')
  const objects = [
    { id: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>', stream: null },
    { id: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', stream: null },
    {
      id: 3,
      dict: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth.toFixed(2)} ${pageHeight.toFixed(2)}] /Resources << /Font << /DSH1 5 0 R >> >> /Contents 4 0 R >>`,
      stream: null,
    },
    { id: 4, dict: `<< /Length ${content.length} >>`, stream: content },
    {
      id: 5,
      dict: '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >>',
      stream: null,
    },
    {
      id: 6,
      dict: '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 7 0 R /DW 1000 >>',
      stream: null,
    },
    {
      id: 7,
      dict: '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >>',
      stream: null,
    },
    {
      id: 8,
      dict: `<< /Producer (dsh-auto-cad) /CreationDate (D:${stamp()}+08'00') >>`,
      stream: null,
    },
  ]
  return serializeObjects(objects, { rootId: 1, infoId: 8 })
}

/** Page count for a merged/regular PDF (single MediaBox per page assumptions are not needed). */
export function readPdfPageCount(buffer) {
  const text = buffer.toString('latin1')
  const counts = [...text.matchAll(/\/Type\s*\/Page(?!s)\b/g)]
  return counts.length
}

/**
 * Find the dictionary that contains `index`: walk backwards to the unmatched
 * `<<` and parse it forward. Returns null when the enclosing dictionary starts
 * before the scanned text (truncated tail) or cannot be balanced.
 */
function enclosingPdfDict(text, index) {
  let depth = 0
  let cursor = index - 1
  while (cursor >= 1) {
    if (text[cursor] === '>' && text[cursor - 1] === '>') {
      depth += 1
      cursor -= 2
      continue
    }
    if (text[cursor] === '<' && text[cursor - 1] === '<') {
      if (depth === 0) {
        try {
          const parsed = readDictionary(text, cursor - 1)
          return parsed.end >= index ? parsed.dict : null
        } catch {
          return null
        }
      }
      depth -= 1
      cursor -= 2
      continue
    }
    cursor -= 1
  }
  return null
}

/**
 * Find a plausible page-tree `/Count` near a `/Type /Pages` dictionary in the
 * tail of a PDF. Returns null when the tail carries none (or only absurd ones):
 * a page tree node can be split, so the *largest* sane value is the root count
 * and every child count is a subset of it. Values outside MAX_EXPANDED_PAGES are
 * ignored so a corrupt `/Count 200000` cannot win over the real page count.
 */
function pageCountFromPdfTail(tailText) {
  let best = null
  for (const match of tailText.matchAll(/\/Type\s*\/Pages\b/g)) {
    // Scope the `/Count` to the enclosing page-tree dictionary: a nearby object
    // (e.g. `/Type /Outlines`) also has a `/Count` with an unrelated meaning.
    const scope = enclosingPdfDict(tailText, match.index)
      ?? tailText.slice(Math.max(0, match.index - 1024), Math.min(tailText.length, match.index + 2048))
    const countMatch = /\/Count\s+(\d+)/.exec(scope)
    if (!countMatch) continue
    const count = Number(countMatch[1])
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_EXPANDED_PAGES) continue
    if (best === null || count > best) best = count
  }
  return best
}

/**
 * Page count of a PDF on disk without loading the whole file. Tries the page-tree
 * `/Count` in the last 512 KiB first, then streams the file in 1 MiB chunks
 * (32-byte overlap) counting `/Type /Page` tokens. The scan never reads more than
 * `maxBytes`; a larger file throws a Chinese error instead.
 *
 * @param {string} filePath PDF file path (any size the tail heuristic can handle)
 * @param {{ maxBytes?: number }} options byte budget for the fallback full scan
 * @returns {number} page count (matches `readPdfPageCount(buffer)` for the PDFs
 *   this module writes when the tail `/Count` is trustworthy)
 */
export function readPdfPageCountFromFile(filePath, { maxBytes = DEFAULT_PDF_PAGE_COUNT_MAX_BYTES } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error(`filePath 必须是非空字符串，收到 ${JSON.stringify(filePath)}`)
  }
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`maxBytes 必须是正数，收到 ${JSON.stringify(maxBytes)}`)
  }
  const budget = Math.floor(maxBytes)
  let fd = null
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (!Number.isFinite(size) || size < 0) throw new Error('无法读取 PDF 文件大小')
    const tailLength = Math.min(size, PDF_PAGE_COUNT_TAIL_BYTES)
    if (tailLength > 0) {
      const tail = Buffer.allocUnsafe(tailLength)
      const got = readSync(fd, tail, 0, tailLength, size - tailLength)
      if (got !== tailLength) throw new Error('读取 PDF 文件尾部失败（文件可能已被截断）')
      const tailCount = pageCountFromPdfTail(tail.toString('latin1'))
      if (tailCount !== null) return tailCount
    }
    if (size > budget) {
      throw new Error(
        `PDF 文件过大（${size} 字节，超过页数扫描上限 ${budget} 字节），无法统计页数：`
        + '请提高 maxBytes，或先拆分/压缩该 PDF 再操作',
      )
    }
    let count = 0
    let position = 0
    while (position < size) {
      const readLength = Math.min(PDF_PAGE_COUNT_SCAN_CHUNK + PDF_PAGE_COUNT_SCAN_OVERLAP, size - position)
      const chunk = Buffer.allocUnsafe(readLength)
      const got = readSync(fd, chunk, 0, readLength, position)
      if (got <= 0) break
      const text = chunk.toString('latin1', 0, got)
      // Only count matches that *start* in this chunk; matches inside the
      // 32-byte lookahead are counted by the next iteration (once, not twice).
      for (const match of text.matchAll(/\/Type\s*\/Page(?!s)\b/g)) {
        if (match.index >= PDF_PAGE_COUNT_SCAN_CHUNK) break
        count += 1
      }
      position += PDF_PAGE_COUNT_SCAN_CHUNK
    }
    return count
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // The count/error result above is what matters; a closing failure is moot.
      }
    }
  }
}

// ----------------------------------------- A3.1 content-stream analysis
// `analyzePdfContent` is the factual basis of the A2 post-plot verification: it
// reports what is *actually* inside a plotted PDF (visible page box, where the
// content sits, which physical stroke widths survived) instead of trusting the
// -PLOT request. Only the page content streams are read; nothing is rendered.
//
// Conventions (deliberately approximate, never fatal):
// - Stroke width: a `w` value is in user space. The physical width of a stroke
//   is `w * sqrt(|det(CTM)|)` evaluated with the CTM current at the stroking
//   operator (`S s B B* b b*`); it is rounded to 4 decimals and counted under
//   `String(value)`, so a 1pt stroke is `"1"` and a 1.44pt stroke under a 2x
//   `cm` is `"2.88"`. Fill-only operators record no width; a page without any
//   stroking operator reports `{}`.
// - Content bbox: every constructed-path bbox is transformed by the current CTM
//   (curves use their control points, so the bbox is >= the real curve bbox) and
//   unioned. Visible = path bbox ∩ active W/W* clip ∩ visible page box
//   (CropBox ∩ MediaBox, clipping reduced to an axis-aligned box); raw = the
//   same union *without* clipping, which shows content the page frame cuts
//   away. Text, shadings and XObjects are not measured; fill-only paths count
//   as content.
// - Pages: omitted/null analyses every page, a number the first N pages, a
//   number[] those 1-based pages in the given order (duplicates removed).
//   Analysis is capped at MAX_ANALYZED_CONTENT_PAGES; `summary.pagesAnalyzed`
//   reports how many pages were actually read. Invalid values throw Chinese
//   errors.
// - Robustness: an unreadable stream (bad Flate data, wild tokens, unbalanced
//   q/Q) degrades only its own page; `parsePdf` errors (not a PDF, encrypted)
//   still propagate.
//
// Known limits (documented, not bugs): form XObjects/patterns/shadings are not
// expanded, `/gs` /LW is ignored, text is counted but not measured, /Rotate is
// not compensated (boxes stay in unrotated page space), and clipping is reduced
// to an axis-aligned bounding box.

const MAX_ANALYZED_CONTENT_PAGES = 500
const CONTENT_OUTSIDE_PAGE_TOLERANCE_MM = 0.5
// An unbalanced q/Q (some plots leave one behind) must not grow memory forever.
const MAX_CONTENT_GRAPHICS_DEPTH = 1024
// A malformed stream may carry runs of numbers without an operator; only the
// last few operands can be meaningful for the operators handled here.
const MAX_CONTENT_OPERANDS = 32
const IDENTITY_CONTENT_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0])
const EMPTY_CONTENT_BOX = Object.freeze({ x0: 0, y0: 0, x1: -1, y1: -1 })
const CONTENT_NUMBER_PATTERN = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)/y
const CONTENT_OPERATOR_PATTERN = /[^\s\x00()<>\[\]{}\/%]+/y
const CONTENT_INLINE_IMAGE_ID = /(?:^|[\s\x00])ID[\s\x00]/g
const CONTENT_INLINE_IMAGE_END = /[\s\x00]EI(?=[\s\x00]|$)/g

/**
 * Analyse what a PDF actually draws, page by page, without rendering it.
 *
 * Returns JSON-serialisable facts for the selected pages plus a merged summary:
 * `mediaBoxMm`/`cropBoxMm` (pt -> mm), `contentBBoxMm` (path bbox clipped to
 * W/W* and to the visible page box), `contentBBoxRawMm` (unclipped), the
 * physical `lineWidthsPt` histogram, `hasClip`, `textCount` and the page's
 * `q`-`Q` balance. See the section comment above for the exact conventions.
 *
 * @param {Buffer} buffer PDF bytes (classic xref; the same subset as parsePdf).
 * @param {{ pages?: number|number[]|null }} [options] page selection.
 * @returns {{ pages: object[], summary: object }} analysis result.
 * @throws {Error} Chinese error for an invalid `pages` value; whatever
 *   `parsePdf` throws for a non-PDF or encrypted input.
 */
export function analyzePdfContent(buffer, { pages } = {}) {
  const source = parsePdf(buffer)
  const pageCount = source.pageOrder.length
  const selectedPages = selectContentAnalysisPages(pages, pageCount)
  // One inflate budget across pages: a zip-bomb style stream on page 1 must not
  // leave an unbounded budget for the rest of the document.
  const budget = { used: 0 }
  const analyzed = selectedPages.map((pageNumber) => analyzeContentPage(source, pageNumber, budget))
  const lineWidths = new Map()
  let textCount = 0
  let hasClipPages = 0
  let contentPages = 0
  let contentOutsidePages = 0
  for (const page of analyzed) {
    for (const [width, count] of Object.entries(page.lineWidthsPt)) {
      lineWidths.set(width, (lineWidths.get(width) ?? 0) + count)
    }
    textCount += page.textCount
    if (page.hasClip) hasClipPages += 1
    if (page.contentBBoxMm !== null) contentPages += 1
    if (page.contentExtendsOutsidePage) contentOutsidePages += 1
  }
  return {
    pages: analyzed,
    summary: {
      pages: pageCount,
      pagesAnalyzed: analyzed.length,
      lineWidthsPt: Object.fromEntries(lineWidths),
      textCount,
      hasClipPages,
      contentPages,
      contentOutsidePages,
    },
  }
}

// ------------------------------------------------------------ content lexer
// A deliberately forgiving tokeniser: strings, arrays, dictionaries, names and
// inline images are skipped as opaque tokens (their bytes must never be read as
// operators), comments run to the end of the line. Only numbers and operators
// are returned; malformed input just ends the scan instead of throwing.

function isContentWhitespaceChar(char) {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t' || char === '\f' || char === '\x00'
}

function isContentDelimiterChar(char) {
  return isContentWhitespaceChar(char)
    || char === '(' || char === ')' || char === '<' || char === '>' || char === '['
    || char === ']' || char === '{' || char === '}' || char === '/' || char === '%'
}

/** `cursor` points at `(`; returns the index just past the matching `)`. */
function skipContentLiteralString(text, index) {
  let depth = 0
  let cursor = index
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '\\') {
      cursor += 2
      continue
    }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return cursor + 1
    }
    cursor += 1
  }
  return text.length
}

/** `cursor` points at a single `<` (never `<<`); returns the index past `>`. */
function skipContentHexString(text, index) {
  const close = text.indexOf('>', index + 1)
  return close < 0 ? text.length : close + 1
}

/** `cursor` points at `<<`; returns the index past the matching `>>`. */
function skipContentDictionary(text, index) {
  let depth = 0
  let cursor = index
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '(') {
      cursor = skipContentLiteralString(text, cursor)
      continue
    }
    if (char === '<' && text[cursor + 1] === '<') {
      depth += 1
      cursor += 2
      continue
    }
    if (char === '<') {
      cursor = skipContentHexString(text, cursor)
      continue
    }
    if (char === '>' && text[cursor + 1] === '>') {
      depth -= 1
      cursor += 2
      if (depth <= 0) return cursor
      continue
    }
    cursor += 1
  }
  return text.length
}

/** `cursor` points at `[`; returns the index past the matching `]`. */
function skipContentArray(text, index) {
  let depth = 0
  let cursor = index
  while (cursor < text.length) {
    const char = text[cursor]
    if (char === '(') {
      cursor = skipContentLiteralString(text, cursor)
      continue
    }
    if (char === '<' && text[cursor + 1] === '<') {
      cursor = skipContentDictionary(text, cursor)
      continue
    }
    if (char === '<') {
      cursor = skipContentHexString(text, cursor)
      continue
    }
    if (char === '[') {
      depth += 1
      cursor += 1
      continue
    }
    if (char === ']') {
      depth -= 1
      cursor += 1
      if (depth <= 0) return cursor
      continue
    }
    cursor += 1
  }
  return text.length
}

/** `cursor` points at `/`; returns the index past the name. */
function skipContentName(text, index) {
  let cursor = index + 1
  while (cursor < text.length && !isContentDelimiterChar(text[cursor])) cursor += 1
  return cursor
}

/**
 * `cursor` points just past `BI`. Inline image data is binary and can contain
 * anything, so it is skipped as a whole: find the `ID` keyword, then the first
 * whitespace-delimited `EI`. A missing terminator ends the scan for this page.
 */
function skipContentInlineImage(text, index) {
  CONTENT_INLINE_IMAGE_ID.lastIndex = Math.max(0, index - 1)
  const id = CONTENT_INLINE_IMAGE_ID.exec(text)
  if (!id) return text.length
  const dataStart = id.index + id[0].length
  CONTENT_INLINE_IMAGE_END.lastIndex = dataStart
  const end = CONTENT_INLINE_IMAGE_END.exec(text)
  return end ? end.index + end[0].length : text.length
}

/**
 * Next meaningful content token: `{ type: 'number'|'operator', value, next }`
 * or null at the end of the stream. Never throws.
 */
function nextContentToken(text, index, withNames = false) {
  let cursor = index
  while (cursor < text.length) {
    const char = text[cursor]
    if (isContentWhitespaceChar(char)) {
      cursor += 1
      continue
    }
    if (char === '%') {
      while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1
      continue
    }
    if (char === '(') {
      cursor = skipContentLiteralString(text, cursor)
      continue
    }
    if (char === '<') {
      cursor = text[cursor + 1] === '<' ? skipContentDictionary(text, cursor) : skipContentHexString(text, cursor)
      continue
    }
    if (char === '[') {
      cursor = skipContentArray(text, cursor)
      continue
    }
    if (char === '/') {
      if (withNames) {
        let end = cursor + 1
        while (end < text.length && !isContentDelimiterChar(text[end])) end += 1
        return { type: 'name', value: text.slice(cursor + 1, end), next: end }
      }
      cursor = skipContentName(text, cursor)
      continue
    }
    if (char === ']' || char === ')' || char === '>' || char === '}' || char === '{') {
      cursor += 1
      continue
    }
    if (char === '+' || char === '-' || char === '.' || (char >= '0' && char <= '9')) {
      CONTENT_NUMBER_PATTERN.lastIndex = cursor
      const number = CONTENT_NUMBER_PATTERN.exec(text)
      if (number) {
        return { type: 'number', value: Number(number[0]), next: cursor + number[0].length }
      }
      // A stray sign/period: fall through to the operator scanner (ignored later).
    }
    CONTENT_OPERATOR_PATTERN.lastIndex = cursor
    const operator = CONTENT_OPERATOR_PATTERN.exec(text)
    if (!operator) {
      cursor += 1
      continue
    }
    const next = cursor + operator[0].length
    if (operator[0] === 'BI') return { type: 'operator', value: 'BI', next: skipContentInlineImage(text, next) }
    return { type: 'operator', value: operator[0], next }
  }
  return null
}

// -------------------------------------------------------- content geometry

/** Round to 4 decimals and normalise -0 to 0 (analysis output convention). */
function roundContentNumber(value) {
  if (!Number.isFinite(value)) return 0
  const rounded = Math.round(value * 10000) / 10000
  return rounded === 0 ? 0 : rounded
}

function isEmptyContentBox(box) {
  return !box || box.x1 < box.x0 || box.y1 < box.y0
}

/** Intersection; a null operand means "unbounded" (no clip). */
function intersectContentBoxes(a, b) {
  if (!a) return b
  if (!b) return a
  const box = {
    x0: Math.max(a.x0, b.x0),
    y0: Math.max(a.y0, b.y0),
    x1: Math.min(a.x1, b.x1),
    y1: Math.min(a.y1, b.y1),
  }
  return isEmptyContentBox(box) ? EMPTY_CONTENT_BOX : box
}

function unionContentBoxes(a, b) {
  if (!a) return b
  if (!b) return a
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  }
}

function expandContentBox(box, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return box
  if (!box) return { x0: x, y0: y, x1: x, y1: y }
  return {
    x0: Math.min(box.x0, x),
    y0: Math.min(box.y0, y),
    x1: Math.max(box.x1, x),
    y1: Math.max(box.y1, y),
  }
}

/** PDF box (pt) -> millimetre box with the 4-decimal analysis convention. */
function contentBoxMm(box) {
  if (!box) return null
  return {
    x0: roundContentNumber(box.x0 * MM_PER_PT),
    y0: roundContentNumber(box.y0 * MM_PER_PT),
    x1: roundContentNumber(box.x1 * MM_PER_PT),
    y1: roundContentNumber(box.y1 * MM_PER_PT),
    widthMm: roundContentNumber((box.x1 - box.x0) * MM_PER_PT),
    heightMm: roundContentNumber((box.y1 - box.y0) * MM_PER_PT),
  }
}

/**
 * Compose a `cm` matrix with the current CTM (row-vector PDF convention:
 * newCTM = M x CTM). A point is therefore transformed as
 * `x' = a*x + c*y + e`, `y' = b*x + d*y + f`, and `cm 2 0 0 2 0 0` doubles it.
 */
function multiplyContentMatrix(matrix, current) {
  const [a, b, c, d, e, f] = matrix
  const [A, B, C, D, E, F] = current
  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ]
}

function transformContentPoint(matrix, x, y) {
  return {
    x: matrix[0] * x + matrix[2] * y + matrix[4],
    y: matrix[1] * x + matrix[3] * y + matrix[5],
  }
}

/** The trailing `count` numeric operands, or null when the stack is too short. */
function trailingContentNumbers(operands, count) {
  if (operands.length < count) return null
  return operands.slice(operands.length - count)
}

// ---------------------------------------------------- content state machine

function createContentAnalysisState() {
  return {
    matrix: IDENTITY_CONTENT_MATRIX,
    lineWidth: 1,
    clipBox: null,
    pendingClip: false,
    stack: [],
    stackOverflow: 0,
    pathBox: null,
    rawBox: null,
    visibleBox: null,
    lineWidths: new Map(),
    hasClip: false,
    textCount: 0,
    qBalance: 0,
  }
}

function pushContentGraphicsState(state) {
  if (state.stack.length >= MAX_CONTENT_GRAPHICS_DEPTH) {
    // Past the cap the *oldest* levels are unreachable for painting anyway; keep
    // the pairing with `Q` sane instead of allocating unboundedly.
    state.stackOverflow += 1
    return
  }
  state.stack.push({
    matrix: state.matrix,
    lineWidth: state.lineWidth,
    clipBox: state.clipBox,
    pendingClip: state.pendingClip,
  })
}

function popContentGraphicsState(state) {
  if (state.stackOverflow > 0) {
    state.stackOverflow -= 1
    return
  }
  const saved = state.stack.pop()
  if (!saved) return
  state.matrix = saved.matrix
  state.lineWidth = saved.lineWidth
  state.clipBox = saved.clipBox
  state.pendingClip = saved.pendingClip
}

/** A pending W/W* becomes the active clip when the path is consumed. */
function applyPendingContentClip(state) {
  if (!state.pendingClip) return
  state.pendingClip = false
  // An empty path as clipping path clips everything away (PDF semantics).
  state.clipBox = state.pathBox ? intersectContentBoxes(state.clipBox, state.pathBox) : EMPTY_CONTENT_BOX
}

function addContentPathPoint(state, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  const point = transformContentPoint(state.matrix, x, y)
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return
  state.pathBox = expandContentBox(state.pathBox, point.x, point.y)
}

function addContentPathRectangle(state, x, y, width, height) {
  addContentPathPoint(state, x, y)
  addContentPathPoint(state, x + width, y)
  addContentPathPoint(state, x + width, y + height)
  addContentPathPoint(state, x, y + height)
}

/**
 * Count the physical width of the stroke that a stroking operator is about to
 * paint: `w * sqrt(|det(CTM)|)`, rounded to 4 decimals, keyed by `String(value)`.
 */
function recordContentLineWidth(state) {
  const [a, b, c, d] = state.matrix
  const width = state.lineWidth * Math.sqrt(Math.abs(a * d - b * c))
  if (!Number.isFinite(width)) return
  const key = String(roundContentNumber(width))
  state.lineWidths.set(key, (state.lineWidths.get(key) ?? 0) + 1)
}

/** Consume the current path: apply a pending clip, then record raw + visible box. */
function paintContentPath(state, stroking) {
  applyPendingContentClip(state)
  const pathBox = state.pathBox
  if (pathBox) {
    state.rawBox = unionContentBoxes(state.rawBox, pathBox)
    const visible = intersectContentBoxes(pathBox, state.clipBox)
    if (!isEmptyContentBox(visible)) state.visibleBox = unionContentBoxes(state.visibleBox, visible)
  }
  if (stroking) recordContentLineWidth(state)
  state.pathBox = null
}

/**
 * Run the operator machine over one page's concatenated content streams. Unknown
 * operators are ignored; malformed operands are silently dropped.
 */
function analyzeContentStreamText(text) {
  const state = createContentAnalysisState()
  const operands = []
  let index = 0
  for (;;) {
    const token = nextContentToken(text, index)
    if (!token) break
    index = token.next
    if (token.type === 'number') {
      operands.push(token.value)
      if (operands.length > MAX_CONTENT_OPERANDS) operands.length = 0
      continue
    }
    switch (token.value) {
      case 'q':
        state.qBalance += 1
        pushContentGraphicsState(state)
        break
      case 'Q':
        state.qBalance -= 1
        popContentGraphicsState(state)
        break
      case 'cm': {
        const values = trailingContentNumbers(operands, 6)
        if (values && values.every(Number.isFinite)) {
          state.matrix = multiplyContentMatrix(values, state.matrix)
        }
        break
      }
      case 'w': {
        const values = trailingContentNumbers(operands, 1)
        if (values && Number.isFinite(values[0])) state.lineWidth = Math.max(0, values[0])
        break
      }
      case 'm':
      case 'l': {
        const values = trailingContentNumbers(operands, 2)
        if (values) addContentPathPoint(state, values[0], values[1])
        break
      }
      case 'c': {
        const values = trailingContentNumbers(operands, 6)
        if (values) {
          addContentPathPoint(state, values[0], values[1])
          addContentPathPoint(state, values[2], values[3])
          addContentPathPoint(state, values[4], values[5])
        }
        break
      }
      case 'v':
      case 'y': {
        // Control points + end point approximate the curve; the start point is
        // already in the path, so both operand pairs are enough for a bbox.
        const values = trailingContentNumbers(operands, 4)
        if (values) {
          addContentPathPoint(state, values[0], values[1])
          addContentPathPoint(state, values[2], values[3])
        }
        break
      }
      case 're': {
        const values = trailingContentNumbers(operands, 4)
        if (values) addContentPathRectangle(state, values[0], values[1], values[2], values[3])
        break
      }
      case 'h':
        // Closing a subpath cannot grow the axis-aligned bbox.
        break
      case 'W':
      case 'W*':
        state.hasClip = true
        state.pendingClip = true
        break
      case 'n':
        applyPendingContentClip(state)
        state.pathBox = null
        break
      case 'S':
      case 's':
      case 'B':
      case 'B*':
      case 'b':
      case 'b*':
        paintContentPath(state, true)
        break
      case 'f':
      case 'F':
      case 'f*':
        paintContentPath(state, false)
        break
      case 'Tj':
      case 'TJ':
      case "'":
      case '"':
        state.textCount += 1
        break
      default:
        // Colour, text-state, inline-image and unknown operators are irrelevant
        // here; their operands are dropped by the clear below.
        break
    }
    operands.length = 0
  }
  return {
    visibleBox: state.visibleBox,
    rawBox: state.rawBox,
    lineWidthsPt: Object.fromEntries(state.lineWidths),
    hasClip: state.hasClip,
    textCount: state.textCount,
    qBalance: state.qBalance,
  }
}

// ------------------------------------------------------ page-level analysis

/**
 * Concatenated decoded text of every content stream referenced by a page, with
 * an explicit ok flag. Missing referenced streams, unsupported filters, corrupt
 * Flate data, oversized streams and budget exhaustion are reported as reasons
 * instead of being indistinguishable from a genuinely empty content stream.
 */
function readPageContentStreamsText(pageDict, objects, budget) {
  const { refs } = pageContentReferences(pageDict, objects)
  const parts = []
  const reasons = []
  if (refs.length === 0) {
    if (/\/Contents\b/.test(pageDict) && !/\/Contents\s*\[\s*\]/.test(pageDict)) reasons.push('content-reference-unresolved')
    return { text: '', ok: reasons.length === 0, reasons: [...new Set(reasons)] }
  }
  for (const ref of refs) {
    const object = objects.get(Number(ref))
    if (!object || !object.stream) {
      reasons.push(`missing-content-stream:${ref}`)
      continue
    }
    const decoded = decodeContentStream(object, budget)
    if (!decoded.ok) {
      reasons.push(decoded.reason)
      continue
    }
    if (decoded.text) parts.push(decoded.text)
  }
  return { text: parts.join('\n'), ok: reasons.length === 0, reasons: [...new Set(reasons)] }
}

/** Legacy string view (kept for existing internal callers). */
function pageContentStreamsText(pageDict, objects, budget) {
  return readPageContentStreamsText(pageDict, objects, budget).text
}

/**
 * Names used as operands of `Do` in a content stream. Names are normally
 * skipped by the operator machine; this scan asks nextContentToken to surface
 * them so Form XObject invocations can be told apart from plain image XObjects.
 */
function collectContentXObjectNames(text) {
  const names = []
  let pendingName = null
  let index = 0
  for (;;) {
    const token = nextContentToken(text, index, true)
    if (!token) break
    index = token.next
    if (token.type === 'name') {
      pendingName = token.value
      continue
    }
    if (token.type === 'number') continue
    if (token.value === 'Do' && pendingName !== null) names.push(pendingName)
    pendingName = null
  }
  return names
}

/** The effective /Resources dictionary of a page (own or inherited via /Parent). */
function pageResourcesDictionary(pageDict, objects) {
  let current = pageDict
  for (let depth = 0; depth < 12 && current; depth += 1) {
    if (/\/Resources\b/.test(current)) {
      const value = readPdfValueForKey(current, 'Resources', objects)
      return typeof value === 'string' ? value : null
    }
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(current)
    if (!parent) break
    const parentObject = objects.get(Number(parent[1]))
    if (!parentObject) break
    current = parentObject.dict
  }
  return null
}

/**
 * Count `Do` invocations of Form XObjects (which the v0.45 analyser does not
 * expand, so text inside them is invisible to textCount). Image XObjects carry
 * no text operators and are ignored. Anything unresolved is marked so callers
 * can stay unknown instead of treating it as "no text".
 */
function scanPageFormXObjects(text, pageDict, objects) {
  const names = collectContentXObjectNames(text)
  if (names.length === 0) return { formXObjects: 0, unresolved: false }
  const resources = pageResourcesDictionary(pageDict, objects)
  const xobjects = resources ? readPdfValueForKey(resources, 'XObject', objects) : null
  let formXObjects = 0
  let unresolved = false
  for (const rawName of names) {
    if (typeof xobjects !== 'string') {
      unresolved = true
      continue
    }
    const escaped = String(rawName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const target = readPdfValueForKey(xobjects, escaped, objects)
    if (typeof target !== 'string') {
      unresolved = true
      continue
    }
    const subtype = /\/Subtype\s*\/([A-Za-z0-9]+)/.exec(target)?.[1] ?? ''
    if (subtype === 'Image') continue
    if (subtype === 'Form') {
      formXObjects += 1
      continue
    }
    unresolved = true
  }
  return { formXObjects, unresolved }
}

/** True when the raw content box sticks out of the visible page by > 0.5 mm. */
function contentExtendsOutsidePage(rawBox, visibleBox) {
  if (!rawBox || !visibleBox) return false
  const tolerance = CONTENT_OUTSIDE_PAGE_TOLERANCE_MM / MM_PER_PT
  return rawBox.x0 < visibleBox.x0 - tolerance
    || rawBox.y0 < visibleBox.y0 - tolerance
    || rawBox.x1 > visibleBox.x1 + tolerance
    || rawBox.y1 > visibleBox.y1 + tolerance
}

/**
 * Analysis result for one page. Existing numeric fields keep their v0.45
 * semantics (an unreadable stream still contributes zero text/widths); new
 * additive reliability fields let D4 distinguish "read successfully and truly
 * has no text operators" from "content could not be read / may contain text
 * inside a Form XObject".
 */
function analyzeContentPage(source, pageNumber, budget) {
  const pageDict = source.objects.get(source.pageOrder[pageNumber - 1])?.dict ?? ''
  const mediaBox = inheritedPdfBox(pageDict, 'MediaBox', source.objects)
  const cropBox = inheritedPdfBox(pageDict, 'CropBox', source.objects)
  const visibleBox = mediaBox ? (cropBox ? intersectContentBoxes(mediaBox, cropBox) : mediaBox) : null
  const result = {
    page: pageNumber,
    // A page without a readable /MediaBox is not displayable by a viewer; its
    // box is reported as null instead of inventing one.
    mediaBoxMm: mediaBox ? contentBoxMm(mediaBox) : null,
    cropBoxMm: cropBox ? contentBoxMm(cropBox) : null,
    contentBBoxMm: null,
    contentBBoxRawMm: null,
    contentExtendsOutsidePage: false,
    lineWidthsPt: {},
    hasClip: false,
    textCount: 0,
    qBalance: 0,
    contentStreamsReadable: false,
    contentStreamsErrors: [],
    contentAnalysisComplete: false,
    formXObjects: 0,
    formXObjectsUnresolved: false,
  }
  const streams = readPageContentStreamsText(pageDict, source.objects, budget)
  if (!streams.ok) result.contentStreamsErrors = streams.reasons
  result.contentStreamsReadable = streams.ok
  // Legacy numeric facts are computed from whatever streams did decode (the
  // v0.45 behaviour for a partially readable page); only the new reliability
  // flag records that the analysis was incomplete.
  if (!streams.ok && !streams.text) return result
  let analysis = null
  try {
    analysis = analyzeContentStreamText(streams.text)
  } catch {
    // A single page must never take the whole document down; the reliability
    // flags stay false so D4's pdf.text reports unknown rather than error.
    return result
  }
  result.contentAnalysisComplete = streams.ok
  result.lineWidthsPt = analysis.lineWidthsPt
  result.hasClip = analysis.hasClip
  result.textCount = analysis.textCount
  result.qBalance = analysis.qBalance
  const formScan = scanPageFormXObjects(streams.text, pageDict, source.objects)
  result.formXObjects = formScan.formXObjects
  result.formXObjectsUnresolved = formScan.unresolved
  result.contentBBoxRawMm = analysis.rawBox ? contentBoxMm(analysis.rawBox) : null
  if (visibleBox && !isEmptyContentBox(visibleBox)) {
    const clipped = analysis.visibleBox ? intersectContentBoxes(analysis.visibleBox, visibleBox) : null
    result.contentBBoxMm = clipped && !isEmptyContentBox(clipped) ? contentBoxMm(clipped) : null
    result.contentExtendsOutsidePage = contentExtendsOutsidePage(analysis.rawBox, visibleBox)
  }
  return result
}

/** Validate the `pages` option into an ordered, deduplicated, capped page list. */
function selectContentAnalysisPages(pages, pageCount) {
  const limit = Math.min(pageCount, MAX_ANALYZED_CONTENT_PAGES)
  if (pages === undefined || pages === null) {
    return Array.from({ length: limit }, (_, index) => index + 1)
  }
  if (typeof pages === 'number') {
    if (!Number.isInteger(pages) || pages < 1) {
      throw new Error(`pages 参数无效：${JSON.stringify(pages)}（应为不小于 1 的整数，表示只分析前 N 页）`)
    }
    const count = Math.min(pages, limit)
    return Array.from({ length: count }, (_, index) => index + 1)
  }
  if (Array.isArray(pages)) {
    if (pages.length === 0) throw new Error('pages 数组不能为空（省略或传 null 表示分析全部页）')
    const selected = []
    const seen = new Set()
    for (const value of pages) {
      if (!Number.isInteger(value) || value < 1 || value > pageCount) {
        throw new Error(`pages 页号无效：${JSON.stringify(value)}（必须是 1-${pageCount} 之间的整数）`)
      }
      if (seen.has(value)) continue
      seen.add(value)
      selected.push(value)
      if (selected.length >= MAX_ANALYZED_CONTENT_PAGES) break
    }
    return selected
  }
  throw new Error(
    `pages 参数无效：${JSON.stringify(pages)}（应为 null/undefined 表示全部页、正整数表示前 N 页，或 1 基页号数组）`,
  )
}
