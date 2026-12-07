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

import { inflateSync } from 'node:zlib'

/** Format a number for a PDF array without exponent notation. */
function pdfNumber(value) {
  const fixed = value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')
  return fixed === '-0' ? '0' : fixed
}

/**
 * Read the first page box of a PDF.
 * @returns `{ box, widthMm, heightMm }` or throws when no MediaBox exists.
 */
export function readPdfPageBox(buffer) {
  const text = buffer.toString('latin1')
  const match = /\/MediaBox\s*\[([^\]]*)\]/.exec(text)
  if (!match) throw new Error('this PDF has no /MediaBox')
  const numbers = match[1].trim().split(/\s+/).map(Number)
  if (numbers.length !== 4 || numbers.some((value) => !Number.isFinite(value))) {
    throw new Error('this PDF has an unreadable /MediaBox')
  }
  const [x0, y0, x1, y1] = numbers
  return {
    box: [x0, y0, x1, y1],
    widthMm: (x1 - x0) * MM_PER_PT,
    heightMm: (y1 - y0) * MM_PER_PT,
  }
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
  const boxMatch = /\/MediaBox\s*\[([^\]]*)\]/.exec(firstPage.dict)
  if (!boxMatch) throw new Error('this PDF page has no /MediaBox')
  const numbers = boxMatch[1].trim().split(/\s+/).map(Number)
  if (numbers.length !== 4 || numbers.some((value) => !Number.isFinite(value))) {
    throw new Error('this PDF has an unreadable /MediaBox')
  }
  const [x0, y0, x1, y1] = numbers
  const pageWidth = x1 - x0
  const pageHeight = y1 - y0
  const targetWidth = (widthMm + marginMm * 2) * PT_PER_MM
  const targetHeight = (heightMm + marginMm * 2) * PT_PER_MM
  if (!(targetWidth > 0) || !(targetHeight > 0)) throw new Error('crop size must be positive')
  const cropped = targetWidth <= pageWidth + 0.5 && targetHeight <= pageHeight + 0.5
  let box
  if (cropped) {
    const centerX = (x0 + x1) / 2
    const centerY = (y0 + y1) / 2
    box = [
      centerX - targetWidth / 2,
      centerY - targetHeight / 2,
      centerX + targetWidth / 2,
      centerY + targetHeight / 2,
    ]
  } else {
    box = [x0, y0, x1, y1]
  }
  const arrayText = `[${box.map(pdfNumber).join(' ')}]`
  for (const pageId of source.pageOrder) {
    const page = source.objects.get(pageId)
    if (!page) continue
    page.dict = page.dict.replace(/\/MediaBox\s*\[[^\]]*\]/, `/MediaBox ${arrayText}`)
  }
  const output = serializePdf(source.objects, { rootId: source.rootId, infoId: source.infoId })
  return {
    buffer: output,
    originalBox: [x0, y0, x1, y1],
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

function parseXref(text, start) {
  const offsets = new Map()
  let trailer = ''
  let cursor = start
  let guard = 0
  while (guard < 20) {
    guard += 1
    if (text.slice(cursor, cursor + 4) !== 'xref') break
    cursor += 4
    while (text[cursor] === '\r' || text[cursor] === '\n' || text[cursor] === ' ') cursor += 1
    while (true) {
      const sub = /^(\d+)\s+(\d+)\s*\r?\n/.exec(text.slice(cursor))
      if (!sub) break
      cursor += sub[0].length
      const first = Number(sub[1])
      const count = Number(sub[2])
      for (let i = 0; i < count; i += 1) {
        const entry = /^(\d{10})\s+(\d{5})\s+([nf])\s*/.exec(text.slice(cursor))
        if (!entry) throw new Error('malformed xref entry')
        cursor += entry[0].length
        if (entry[3] === 'n') offsets.set(first + i, Number(entry[1]))
      }
    }
    const trailerIndex = text.indexOf('trailer', cursor)
    if (trailerIndex < 0) break
    const parsed = readDictionary(text, trailerIndex + 'trailer'.length)
    trailer += parsed.dict
    const prev = /\/Prev\s+(\d+)/.exec(parsed.dict)
    if (!prev) break
    cursor = Number(prev[1])
  }
  return { offsets, trailer }
}

export function parsePdf(buffer) {
  const text = buffer.toString('latin1')
  const start = findStartXref(text)
  if (start === null) throw new Error('this PDF has no classic xref table')
  const { offsets, trailer } = parseXref(text, start)
  const rootMatch = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(trailer)
  if (!rootMatch) throw new Error('this PDF has no /Root catalog')
  const catalogId = Number(rootMatch[1])

  const ids = [...offsets.keys()].sort((a, b) => a - b)
  const offsetsByPosition = [...offsets.values()].sort((a, b) => a - b)
  const objects = new Map()
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]
    const offset = offsets.get(id)
    // Object numbers are not written in file order (the content stream can be
    // first), so the next object is the next higher byte offset, not the next id.
    const position = offsetsByPosition.indexOf(offset)
    const limit = position + 1 < offsetsByPosition.length ? offsetsByPosition[position + 1] : text.length
    const header = /^(\d+)\s+(\d+)\s+obj\b/.exec(text.slice(offset, offset + 60))
    if (!header) throw new Error(`object ${id} is not at its xref offset`)
    const bodyStart = offset + header[0].length
    const segment = text.slice(bodyStart, limit)
    let streamAt = -1
    let search = 0
    while (search < segment.length) {
      const at = segment.indexOf('stream', search)
      if (at < 0) break
      if (/^stream(?:\r\n|\n|\r)/.test(segment.slice(at, at + 10))) {
        streamAt = at
        break
      }
      search = at + 6
    }
    if (streamAt >= 0) {
      const dict = segment.slice(0, streamAt)
      const marker = /^stream(?:\r\n|\n|\r)/.exec(segment.slice(streamAt, streamAt + 10))[0]
      const dataStart = bodyStart + streamAt + marker.length
      const lengthMatch = /\/Length\s+(\d+)(?:\s+(\d+)\s+R)?/.exec(dict)
      objects.set(id, {
        id,
        dict,
        dataStart,
        directLength: lengthMatch && lengthMatch[2] === undefined ? Number(lengthMatch[1]) : null,
        indirectLength: lengthMatch && lengthMatch[2] !== undefined ? Number(lengthMatch[1]) : null,
      })
    } else {
      const end = segment.indexOf('endobj')
      objects.set(id, {
        id,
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

/** Re-serialize a parsed PDF with a rebuilt xref table. */
function serializePdf(objects, { rootId, infoId = null }) {
  const list = [...objects.values()].sort((a, b) => a.id - b.id)
  if (list.length === 0) throw new Error('nothing to serialize')
  const maxId = list[list.length - 1].id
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
    push(`${object.id} 0 obj\n`)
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
    else push(`${String(position).padStart(10, '0')} 00000 n \n`)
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

/** Write a list of {id, dict, stream} objects as a fresh, xref-complete PDF. */
function serializeObjects(objects, { rootId, infoId = null } = {}) {
  const allObjects = objects.sort((a, b) => a.id - b.id)
  const maxId = allObjects[allObjects.length - 1]?.id ?? 0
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
    push(`${object.id} 0 obj\n`)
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
  let nextId = 1

  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex]
    const catalogDict = source.catalog.dict
    const sourceOcgs = collectReferences(catalogDict, 'OCGs')
    const sourceOff = collectReferences(catalogDict, 'OFF')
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
      copied.push({
        id: idMap.get(oldId),
        dict: rewriteReferences(object.dict, idMap),
        stream: object.stream ?? null,
        page: source.pageIdSet.has(oldId),
      })
    }
    for (const oldOcg of sourceOcgs) {
      const mapped = idMap.get(oldOcg)
      if (mapped !== undefined) ocgRefs.push(mapped)
    }
    for (const oldOff of sourceOff) {
      const mapped = idMap.get(oldOff)
      if (mapped !== undefined) offRefs.push(mapped)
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
  if (ocgRefs.length > 0) {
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
    copied.push({
      id: idMap.get(oldId),
      dict: rewriteReferences(object.dict, idMap),
      stream: object.stream ?? null,
      page: source.pageIdSet.has(oldId),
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

  const sourceOcgs = collectReferences(source.catalog.dict, 'OCGs')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  const sourceOff = collectReferences(source.catalog.dict, 'OFF')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  let ocProperties = ''
  if (sourceOcgs.length > 0) {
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

function mediaBoxOf(dict, objects, depth = 0) {
  const match = /\/MediaBox\s*\[([^\]]*)\]/.exec(dict)
  if (match) {
    const values = match[1].trim().split(/\s+/).map(Number)
    if (values.length === 4 && values.every(Number.isFinite)) {
      return {
        x0: Math.min(values[0], values[2]),
        y0: Math.min(values[1], values[3]),
        width: Math.abs(values[2] - values[0]),
        height: Math.abs(values[3] - values[1]),
      }
    }
  }
  const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (parent && depth < 10) {
    const parentObject = objects.get(Number(parent[1]))
    if (parentObject) return mediaBoxOf(parentObject.dict, objects, depth + 1)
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

function contentStreamText(object) {
  if (!object?.stream) return ''
  const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(object.dict ?? '')
  if (filterMatch) {
    if (!/FlateDecode/.test(filterMatch[1])) return ''
    try { return inflateSync(object.stream).toString('latin1') } catch { return '' }
  }
  return object.stream.toString('latin1')
}

/**
 * Net `q` minus `Q` count of a page's original content. Some plots leave an
 * unbalanced `q`/clip behind, which would also clip an appended stamp, so the
 * wrapper emits one `Q` per leftover level.
 */
function graphicsStackImbalance(pageDict, objects) {
  const { refs } = pageContentReferences(pageDict, objects)
  let text = ''
  for (const ref of refs) {
    const object = objects.get(Number(ref))
    if (object) text += `${contentStreamText(object)}\n`
  }
  const cleaned = text
    .replace(/%[^\r\n]*/g, '')
    .replace(/\((?:\\.|[^)\\])*\)/g, '')
  const opens = (cleaned.match(/(?:^|\s)q(?=\s|$)/g) ?? []).length
  const closes = (cleaned.match(/(?:^|\s)Q(?=\s|$)/g) ?? []).length
  return opens - closes
}

/**
 * Add a text watermark and/or "n / N" page numbers to every page.
 *
 * The stamp is written as an extra content stream on top of the existing page
 * content and uses a built-in Helvetica font, so no font file is embedded and
 * only Latin-1 text can be drawn. Existing content, layers and bookmarks are
 * untouched: object numbers are preserved and the page dictionaries are patched
 * in place before re-serialising.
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

  const ensureFontOnObject = (objectId, depth = 0) => {
    if (depth > 3) return
    const object = objects.get(objectId)
    if (!object) return
    let dict = patched.get(objectId) ?? object.dict
    if (dict.includes(STAMP_FONT_RESOURCE)) return
    const directFont = /\/Font\s*<</.exec(dict)
    if (directFont) {
      patched.set(objectId, dict.replace(/\/Font\s*<</, `/Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R `))
      return
    }
    const indirectFont = /\/Font\s+(\d+)\s+\d+\s+R/.exec(dict)
    if (indirectFont) {
      ensureFontOnObject(Number(indirectFont[1]), depth + 1)
      return
    }
    const open = dict.indexOf('<<')
    if (open < 0) return
    patched.set(objectId, `${dict.slice(0, open + 2)} /Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >>${dict.slice(open + 2)}`)
  }

  for (let index = 0; index < pageCount; index += 1) {
    const pageId = source.pageOrder[index]
    const page = objects.get(pageId)
    if (!page) continue
    let dict = page.dict
    const box = mediaBoxOf(dict, objects) ?? { x0: 0, y0: 0, width: 595.28, height: 841.89 }

    const resourceRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(dict)
    if (resourceRef) {
      ensureFontOnObject(Number(resourceRef[1]))
    } else if (/\/Resources\s*<</.test(dict)) {
      if (dict.includes(STAMP_FONT_RESOURCE)) {
        // font already present
      } else {
        const afterResources = dict.indexOf('/Resources')
        const tail = dict.slice(afterResources)
        const fontMatch = /\/Font\s*<</.exec(tail)
        if (fontMatch) {
          const absolute = afterResources + fontMatch.index
          dict = `${dict.slice(0, absolute)}/Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R ${dict.slice(absolute + '/Font <<'.length)}`
        } else {
          dict = dict.replace(/\/Resources\s*<</, `/Resources << /Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >> `)
        }
      }
    } else {
      dict = beforeClosingDict(dict, ` /Resources << /Font << ${STAMP_FONT_RESOURCE} ${fontId} 0 R >> >>`)
    }

    const operations = []
    if (text) {
      const size = Math.max(8, Number(fontSize) || 56)
      const angle = Math.atan2(box.height, box.width)
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const x = box.x0 + box.width * 0.12
      const y = box.y0 + box.height * 0.22
      operations.push('q 0.82 0.82 0.82 rg')
      operations.push(`BT ${STAMP_FONT_RESOURCE} ${size} Tf ${cos.toFixed(4)} ${sin.toFixed(4)} ${(-sin).toFixed(4)} ${cos.toFixed(4)} ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapeText}) Tj ET`)
      operations.push('Q')
    }
    if (pageNumbers) {
      const label = pdfLiteralText(`${index + 1} / ${pageCount}`)
      const size = Math.max(6, Number(numberSize) || 10)
      const labelWidth = String(`${index + 1} / ${pageCount}`).length * size * 0.5
      const x = box.x0 + (box.width - labelWidth) / 2
      const y = box.y0 + 18
      operations.push(`q 0 0 0 rg BT ${STAMP_FONT_RESOURCE} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${label}) Tj ET Q`)
    }
    const content = operations.join('\n')
    const contentBuffer = Buffer.from(content, 'latin1')
    const streamId = nextId
    nextId += 1
    streams.push({ id: streamId, dict: `<< /Length ${contentBuffer.length} >>`, stream: contentBuffer })
    const closeCount = Math.max(1, graphicsStackImbalance(dict, objects) + 1)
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

/**
 * Read bookmark entries from a PDF: [{title, pageIndex}] where pageIndex is the
 * 0-based page the bookmark points at (or null when the destination is not a
 * direct page reference). Nested bookmarks are flattened in document order.
 */
export function readPdfOutlines(buffer) {
  const source = parsePdf(buffer)
  const catalogRef = /\/Outlines\s+(\d+)\s+\d+\s+R/.exec(source.catalog.dict)
  if (!catalogRef) return []
  const pageIndex = new Map(source.pageOrder.map((id, index) => [id, index]))
  const entries = []
  const walk = (startId, depth) => {
    if (depth > 20 || !startId) return
    let current = startId
    let guard = 0
    while (current && guard < 500) {
      guard += 1
      const object = source.objects.get(current)
      if (!object) break
      const titleMatch = /\/Title\s*(<[0-9A-Fa-f\s]+>|\((?:\\.|[^)\\]|\\(?:[()\\]|\d{1,3}))*\))/.exec(object.dict)
      const title = titleMatch ? decodePdfOutlineString(titleMatch[1]) : ''
      const dest = /\/Dest\s*\[\s*(\d+)\s+\d+\s+R/.exec(object.dict)
      let targetIndex = dest ? pageIndex.get(Number(dest[1])) : undefined
      if (targetIndex === undefined) {
        const actionDest = /\/A\s*<<[\s\S]*?\/D\s*\[\s*(\d+)\s+\d+\s+R/.exec(object.dict)
        if (actionDest) targetIndex = pageIndex.get(Number(actionDest[1]))
      }
      if (title) entries.push({ title, pageIndex: targetIndex === undefined ? null : targetIndex })
      const first = /\/First\s+(\d+)\s+\d+\s+R/.exec(object.dict)
      if (first) walk(Number(first[1]), depth + 1)
      const next = /\/Next\s+(\d+)\s+\d+\s+R/.exec(object.dict)
      current = next ? Number(next[1]) : 0
    }
  }
  walk(Number(catalogRef[1]), 0)
  return entries
}

// ------------------------------------------------- page rotation & reorder

/** Normalise any /Rotate value into 0/90/180/270. */
function normalizeRotation(value) {
  return ((Math.round(Number(value)) % 360) + 360) % 360
}

/** Effective /Rotate of a page dictionary, following inherited /Parent values. */
function pageRotation(dict, objects, depth = 0) {
  const match = /\/Rotate\s+(-?\d+)/.exec(dict)
  if (match) return Number(match[1])
  const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(dict)
  if (!parent || depth >= 10) return 0
  const parentObject = objects.get(Number(parent[1]))
  return parentObject ? pageRotation(parentObject.dict, objects, depth + 1) : 0
}

/** Replace or append an absolute /Rotate value on a page dictionary. */
function setPageRotation(dict, value) {
  if (/\/Rotate\s+-?\d+/.test(dict)) return dict.replace(/\/Rotate\s+-?\d+/, `/Rotate ${value}`)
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

/** Parse a page selection into 1-based numbers; duplicates are kept. */
function parsePageSelection(pages, pageCount, optionName = 'pages') {
  const numbers = []
  const addToken = (raw) => {
    const token = String(raw).trim()
    if (!token) throw new Error(`${optionName} has an empty page number`)
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(token)
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (from > to) throw new Error(`${optionName} range "${token}" is reversed`)
      for (let page = from; page <= to; page += 1) numbers.push(page)
      return
    }
    if (!/^\d+$/.test(token)) throw new Error(`${optionName} has an invalid page number "${token}"`)
    numbers.push(Number(token))
  }
  if (pages === 'all' || pages === undefined) {
    for (let page = 1; page <= pageCount; page += 1) numbers.push(page)
  } else if (Array.isArray(pages)) {
    for (const entry of pages) addToken(entry)
  } else if (typeof pages === 'string') {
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
  const copied = []
  const copiedById = new Map()
  for (const oldId of oldIds) {
    if (!idMap.has(oldId)) continue
    const object = source.objects.get(oldId)
    const copy = {
      id: idMap.get(oldId),
      dict: rewriteReferences(object.dict, idMap),
      stream: object.stream ?? null,
      page: source.pageIdSet.has(oldId),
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
      inherited = normalizeRotation(pageRotation(pageObject.dict, source.objects))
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

  const sourceOcgs = collectReferences(source.catalog.dict, 'OCGs')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  const sourceOff = collectReferences(source.catalog.dict, 'OFF')
    .map((id) => idMap.get(id))
    .filter((id) => id !== undefined)
  let ocProperties = ''
  const indirectOcProperties = /\/OCProperties\s+(\d+)\s+\d+\s+R/.exec(source.catalog.dict)
  if (indirectOcProperties) {
    // Some producers keep /OCProperties in its own object; reuse it by reference
    // so layers survive (the generic copy already remapped its references).
    const mapped = idMap.get(Number(indirectOcProperties[1]))
    if (mapped !== undefined) ocProperties = ` /OCProperties ${mapped} 0 R`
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
  const operations = []
  for (const item of items ?? []) {
    const color = Array.isArray(item.rgb) ? item.rgb.map(value => Number(value).toFixed(3)).join(' ') : '0.100 0.120 0.160'
    if (item.type === 'rule') {
      operations.push(`q ${color} RG ${Number(item.width ?? 1).toFixed(2)} w ${Number(item.x1).toFixed(2)} ${Number(item.y1).toFixed(2)} m ${Number(item.x2).toFixed(2)} ${Number(item.y2).toFixed(2)} l S Q`)
      continue
    }
    const text = String(item.text ?? '')
    if (!text) continue
    const size = Number(item.size ?? 14)
    const width = measurePdfTextWidth(text, size)
    let x = Number(item.x ?? 0)
    if (item.align === 'center') x -= width / 2
    else if (item.align === 'right') x -= width
    operations.push(`q ${color} rg BT /DSH1 ${size.toFixed(2)} Tf 1 0 0 1 ${x.toFixed(2)} ${Number(item.y ?? 0).toFixed(2)} Tm <${pdfUtf16BeHex(text)}> Tj ET Q`)
  }
  const content = Buffer.from(operations.join('\n'), 'latin1')
  const objects = [
    { id: 1, dict: '<< /Type /Catalog /Pages 2 0 R >>', stream: null },
    { id: 2, dict: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', stream: null },
    {
      id: 3,
      dict: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Number(widthPt).toFixed(2)} ${Number(heightPt).toFixed(2)}] /Resources << /Font << /DSH1 5 0 R >> >> /Contents 4 0 R >>`,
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
