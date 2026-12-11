// Regression tests for the page operations in pdf-tools.js: rotatePdf / reorderPdf.
// Run with: node scripts/test-pdf-ops.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'
import {
  analyzePdfContent,
  createTextPdfPage,
  cropPdf,
  extractPdfPages,
  mergePdfs,
  parsePdf,
  readPdfOutlines,
  readPdfPageBox,
  readPdfPageCount,
  readPdfPageCountFromFile,
  reorderPdf,
  rotatePdf,
  stampPdf,
} from '../pdf-tools.js'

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

// ------------------------------------------------------------------ helpers

/** Decoded content-stream text of one page (handles raw and Flate streams). */
function pageContent(buffer, pageIndex) {
  const parsed = parsePdf(buffer)
  assert.ok(pageIndex >= 0 && pageIndex < parsed.pageOrder.length, `page ${pageIndex} exists`)
  const pageDict = parsed.objects.get(parsed.pageOrder[pageIndex]).dict
  const refs = []
  const array = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageDict)
  if (array) {
    for (const match of array[1].matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(Number(match[1]))
  } else {
    const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageDict)
    if (single) refs.push(Number(single[1]))
  }
  const parts = []
  for (const id of refs) {
    const object = parsed.objects.get(id)
    if (!object?.stream) continue
    const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(object.dict ?? '')
    if (filter && !/FlateDecode/.test(filter[1])) throw new Error(`unsupported filter ${filter[1]}`)
    // createTextPdfPage / mergePdfs write raw streams; a re-compressed source
    // (e.g. DWG To PDF) would need inflateSync, hence the fallback.
    parts.push((filter ? inflateSync(object.stream) : object.stream).toString('latin1'))
  }
  return parts.join('\n')
}

/** Visible text drawn by a page (UTF-16BE hex strings and literal strings). */
function pageText(buffer, pageIndex) {
  const content = pageContent(buffer, pageIndex)
  let text = ''
  for (const match of content.matchAll(/<([0-9A-Fa-f\s]+)>\s*Tj/g)) {
    const hex = match[1].replace(/\s+/g, '')
    if (hex.length === 0 || hex.length % 4 !== 0) continue
    const bytes = Buffer.from(hex, 'hex')
    bytes.swap16()
    text += bytes.toString('utf16le')
  }
  for (const match of content.matchAll(/\(((?:\\.|[^)\\])*)\)\s*Tj/g)) {
    text += match[1].replace(/\\([()\\])/g, '$1')
  }
  return text
}

/** Page texts of a whole document, in page-tree order. */
function pageTexts(buffer) {
  return parsePdf(buffer).pageOrder.map((_, index) => pageText(buffer, index))
}

/** Per-page effective /Rotate values, read from the page dictionaries. */
function rotations(buffer) {
  const parsed = parsePdf(buffer)
  return parsed.pageOrder.map((id) => {
    const dict = parsed.objects.get(id)?.dict ?? ''
    const match = /\/Rotate\s+(-?\d+)/.exec(dict)
    return match ? ((Number(match[1]) % 360) + 360) % 360 : 0
  })
}

/** Basic structural checks of a re-serialised PDF. */
function assertValidPdf(buffer) {
  assert.ok(Buffer.isBuffer(buffer), 'result is a Buffer')
  assert.equal(buffer.subarray(0, 5).toString('latin1'), '%PDF-')
  assert.equal(buffer.subarray(-6).toString('latin1').trim(), '%%EOF')
  assert.ok(buffer.length > 200, 'result is not empty')
}

/** The rebuilt page tree must list exactly pageCount kids and be the parents. */
function assertPageTree(buffer, pageCount) {
  const parsed = parsePdf(buffer)
  assert.equal(parsed.pageOrder.length, pageCount)
  for (const id of parsed.pageOrder) {
    const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(parsed.objects.get(id).dict)
    assert.ok(parent, `page ${id} has a /Parent`)
    const parentDict = parsed.objects.get(Number(parent[1])).dict
    assert.match(parentDict, /\/Type\s*\/Pages/)
    assert.match(parentDict, new RegExp(`/Count\\s+${pageCount}\\b`))
  }
}

// ----------------------------------------------------------------- fixture

const one = createTextPdfPage([{ text: 'ONE', size: 28, x: 120, y: 420 }])
const two = createTextPdfPage([{ text: 'TWO', size: 28, x: 120, y: 420 }])
const three = createTextPdfPage([{ text: 'THREE', size: 28, x: 120, y: 420 }])
const fixture = mergePdfs([one, two, three], { titles: ['ONE', 'TWO', 'THREE'] })
const PAGE_COUNT = 3

test('fixture: 3-page merged PDF with the expected content and bookmarks', () => {
  assert.equal(parsePdf(fixture).pageOrder.length, PAGE_COUNT)
  assert.equal(readPdfPageCount(fixture), PAGE_COUNT)
  assert.deepEqual(pageTexts(fixture), ['ONE', 'TWO', 'THREE'])
  assert.deepEqual(rotations(fixture), [0, 0, 0])
  assert.deepEqual(readPdfOutlines(fixture).map((entry) => entry.title), ['ONE', 'TWO', 'THREE'])
})

// -------------------------------------------------------------- rotatePdf

test('rotatePdf({pages:"all",degrees:90}) writes /Rotate 90 on every page', () => {
  const rotated = rotatePdf(fixture, { pages: 'all', degrees: 90 })
  assertValidPdf(rotated)
  const parsed = parsePdf(rotated)
  assert.equal(parsed.pageOrder.length, PAGE_COUNT)
  for (const id of parsed.pageOrder) {
    assert.match(parsed.objects.get(id).dict, /\/Rotate\s+90\b/)
  }
  assert.deepEqual(rotations(rotated), [90, 90, 90])
  assert.equal(readPdfPageCount(rotated), PAGE_COUNT)
  // rotation must not disturb content or bookmarks
  assert.deepEqual(pageTexts(rotated), ['ONE', 'TWO', 'THREE'])
  assert.deepEqual(readPdfOutlines(rotated).map((entry) => entry.title), ['ONE', 'TWO', 'THREE'])
})

test('rotatePdf is relative, supports page subsets and normalises degrees', () => {
  const twice = rotatePdf(rotatePdf(fixture, { degrees: 90 }), { degrees: 90 })
  assert.deepEqual(rotations(twice), [180, 180, 180])

  const subset = rotatePdf(fixture, { pages: [2], degrees: 90 })
  assert.deepEqual(rotations(subset), [0, 90, 0])
  assert.deepEqual(pageTexts(subset), ['ONE', 'TWO', 'THREE'])

  const deduped = rotatePdf(fixture, { pages: '1-3,1', degrees: -90 })
  assert.deepEqual(rotations(deduped), [270, 270, 270])

  const wrapped = rotatePdf(fixture, { degrees: 450 })
  assert.deepEqual(rotations(wrapped), [90, 90, 90])

  const fullTurn = rotatePdf(rotatePdf(fixture, { degrees: 180 }), { degrees: 180 })
  assert.deepEqual(rotations(fullTurn), [0, 0, 0])
})

// ------------------------------------------------------------- reorderPdf

test('reorderPdf({order:[3,1,2]}) reorders pages and their bookmarks', () => {
  const reordered = reorderPdf(fixture, { order: [3, 1, 2] })
  assertValidPdf(reordered)
  assert.equal(readPdfPageCount(reordered), PAGE_COUNT)
  assertPageTree(reordered, PAGE_COUNT)
  assert.deepEqual(pageTexts(reordered), ['THREE', 'ONE', 'TWO'])

  const outlines = readPdfOutlines(reordered)
  assert.deepEqual(outlines.map((entry) => entry.title), ['THREE', 'ONE', 'TWO'])
  assert.deepEqual(outlines.map((entry) => entry.pageIndex), [0, 1, 2])

  const byString = reorderPdf(fixture, { order: '3,1,2' })
  assert.deepEqual(pageTexts(byString), ['THREE', 'ONE', 'TWO'])

  const subset = reorderPdf(fixture, { order: [2] })
  assert.equal(parsePdf(subset).pageOrder.length, 1)
  assert.deepEqual(pageTexts(subset), ['TWO'])
})

test('reorderPdf allows repeated pages with independent page objects', () => {
  const duplicated = reorderPdf(fixture, { order: [1, 1, 2] })
  assertValidPdf(duplicated)
  assertPageTree(duplicated, PAGE_COUNT)
  assert.deepEqual(pageTexts(duplicated), ['ONE', 'ONE', 'TWO'])
  const parsed = parsePdf(duplicated)
  assert.notEqual(parsed.pageOrder[0], parsed.pageOrder[1], 'duplicate pages are separate objects')
  assert.deepEqual(readPdfOutlines(duplicated).map((entry) => entry.title), ['ONE', 'ONE', 'TWO'])
  // the duplicated positions share the same content stream object
  const firstContents = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(parsed.objects.get(parsed.pageOrder[0]).dict)
  const secondContents = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(parsed.objects.get(parsed.pageOrder[1]).dict)
  assert.equal(firstContents[1], secondContents[1])
})

test('reorderPdf optional rotate is relative to the source /Rotate', () => {
  const rotated = reorderPdf(fixture, { order: [3, 2, 1], rotate: { pages: 'all', degrees: 270 } })
  assert.deepEqual(rotations(rotated), [270, 270, 270])
  assert.deepEqual(pageTexts(rotated), ['THREE', 'TWO', 'ONE'])

  const partial = reorderPdf(fixture, { order: [3, 2, 1], rotate: { pages: '2-3', degrees: 180 } })
  assert.deepEqual(rotations(partial), [0, 180, 180])

  const duplicatePages = reorderPdf(fixture, { order: [1, 1], rotate: { pages: [2], degrees: 90 } })
  assert.deepEqual(rotations(duplicatePages), [0, 90])
  assert.deepEqual(pageTexts(duplicatePages), ['ONE', 'ONE'])

  // relative: pre-rotated pages gain the extra angle instead of replacing it
  const preRotated = rotatePdf(fixture, { degrees: 90 })
  const compounded = reorderPdf(preRotated, { order: [1, 2, 3], rotate: { degrees: 90 } })
  assert.deepEqual(rotations(compounded), [180, 180, 180])
})

test('reorderPdf falls back to "Page N" bookmarks when the source has none', () => {
  const plain = reorderPdf(one, { order: [1, 1] })
  assert.equal(parsePdf(plain).pageOrder.length, 2)
  assert.deepEqual(readPdfOutlines(plain).map((entry) => entry.title), ['Page 1', 'Page 2'])
})

test('invalid pages, order and degrees throw', () => {
  assert.throws(() => reorderPdf(fixture, {}), /order/)
  assert.throws(() => reorderPdf(fixture), /order/)
  assert.throws(() => reorderPdf(fixture, { order: [] }), /empty/)
  assert.throws(() => reorderPdf(fixture, { order: '' }), /empty/)
  assert.throws(() => reorderPdf(fixture, { order: [4] }), /outside 1-3/)
  assert.throws(() => reorderPdf(fixture, { order: [0] }), /outside 1-3/)
  assert.throws(() => reorderPdf(fixture, { order: '1-4' }), /outside 1-3/)
  assert.throws(() => reorderPdf(fixture, { order: '1,,2' }), /empty/)
  assert.throws(() => reorderPdf(fixture, { order: [1], rotate: { degrees: 45 } }), /multiple of 90/)
  assert.throws(() => reorderPdf(fixture, { order: [1], rotate: { pages: [2], degrees: 90 } }), /outside 1-1/)

  assert.throws(() => rotatePdf(fixture, { degrees: 45 }), /multiple of 90/)
  assert.throws(() => rotatePdf(fixture, { degrees: 1 }), /multiple of 90/)
  assert.throws(() => rotatePdf(fixture, { degrees: Number.NaN }), /multiple of 90/)
  assert.throws(() => rotatePdf(fixture, { degrees: 0.5 }), /multiple of 90/)
  assert.throws(() => rotatePdf(fixture, { pages: [4] }), /outside 1-3/)
  assert.throws(() => rotatePdf(fixture, { pages: '0' }), /outside 1-3/)
  assert.throws(() => rotatePdf(fixture, { pages: 'abc' }), /invalid page number/)
  assert.throws(() => rotatePdf(fixture, { pages: '3-1' }), /reversed/)
  assert.throws(() => rotatePdf(fixture, { pages: [] }), /empty/)
})

// -------------------------------------------------------------- regression

test('regression: mergePdfs / extractPdfPages / stampPdf / cropPdf still work', () => {
  const merged = mergePdfs([one, two, three], { titles: ['ONE', 'TWO', 'THREE'] })
  assert.equal(readPdfPageCount(merged), PAGE_COUNT)
  assert.equal(parsePdf(merged).pageOrder.length, PAGE_COUNT)

  const box = readPdfPageBox(merged)
  assert.ok(Math.abs(box.widthMm - 210) < 1)
  assert.ok(Math.abs(box.heightMm - 297) < 1)

  const extracted = extractPdfPages(merged, [2, 0])
  assert.equal(readPdfPageCount(extracted), 2)
  assert.deepEqual(pageTexts(extracted), ['THREE', 'ONE'])

  const stamped = stampPdf(merged, { watermark: 'DRAFT', pageNumbers: true })
  assert.equal(readPdfPageCount(stamped), PAGE_COUNT)
  for (let index = 0; index < PAGE_COUNT; index += 1) {
    const text = pageText(stamped, index)
    assert.ok(text.includes('DRAFT'), `page ${index + 1} carries the watermark`)
    assert.ok(text.includes(`${index + 1} / ${PAGE_COUNT}`), `page ${index + 1} carries its page number`)
  }

  const cropped = cropPdf(merged, { widthMm: 190, heightMm: 277 })
  assert.ok(cropped.cropped)
  assert.ok(Math.abs(cropped.widthMm - 190) < 0.1)
  assert.ok(Math.abs(cropped.heightMm - 277) < 0.1)
})

test('regression: page operations chain on stamped output', () => {
  const stamped = stampPdf(fixture, { pageNumbers: true })
  const rotated = rotatePdf(stamped, { degrees: 90 })
  assert.deepEqual(rotations(rotated), [90, 90, 90])
  assert.deepEqual(pageTexts(rotated), ['ONE1 / 3', 'TWO2 / 3', 'THREE3 / 3'])

  const reordered = reorderPdf(stamped, { order: '2,3' })
  assert.equal(readPdfPageCount(reordered), 2)
  assert.equal(pageText(reordered, 0), 'TWO2 / 3')
  assert.equal(pageText(reordered, 1), 'THREE3 / 3')
})

// ------------------------------------------------- hand-built classic PDFs
// pdf-tools targets classic-xref PDFs, so the fixtures are written by hand:
// object bodies are appended verbatim and the xref offsets are computed here.
// This is also what makes an incremental-update fixture (two xref sections) and
// a forged /Encrypt trailer possible.

function streamBody(dict, text) {
  const length = Buffer.byteLength(text, 'latin1')
  return `${dict.trim().replace(/>>$/, `/Length ${length} >>`)}\nstream\n${text}\nendstream`
}

function buildClassicPdf(objects, { rootId = 1, infoId = null, trailerExtra = '' } = {}) {
  let out = '%PDF-1.4\n'
  const offsets = new Map()
  for (const object of objects) {
    offsets.set(object.id, out.length)
    out += `${object.id} ${object.gen ?? 0} obj\n${object.body}\nendobj\n`
  }
  const xrefStart = out.length
  const maxId = Math.max(...objects.map((object) => object.id))
  out += `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= maxId; id += 1) {
    const object = objects.find((entry) => entry.id === id)
    if (!object) out += '0000000000 00000 f \n'
    else out += `${String(offsets.get(id)).padStart(10, '0')} ${String(object.gen ?? 0).padStart(5, '0')} n \n`
  }
  out += `trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R`
    + `${infoId === null ? '' : ` /Info ${infoId} 0 R`}${trailerExtra} >>\n`
    + `startxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** Append one incremental-update section; `body` omitted means a free entry. */
function appendIncrementalUpdate(base, entries, { rootId = 1, infoId = null } = {}) {
  const baseText = base.toString('latin1')
  const startIndex = baseText.lastIndexOf('startxref')
  const previousXref = Number(/startxref\s+(\d+)/.exec(baseText.slice(startIndex))[1])
  let out = baseText
  const offsets = new Map()
  for (const entry of entries) {
    if (entry.body === undefined) continue
    offsets.set(entry.id, out.length)
    out += `${entry.id} ${entry.gen ?? 0} obj\n${entry.body}\nendobj\n`
  }
  const xrefStart = out.length
  const maxId = Math.max(...entries.map((entry) => entry.id))
  out += 'xref\n'
  for (const entry of entries) {
    const generation = entry.gen ?? 0
    if (entry.body === undefined) {
      out += `${entry.id} 1\n0000000000 ${String(generation + 1).padStart(5, '0')} f \n`
    } else {
      out += `${entry.id} 1\n${String(offsets.get(entry.id)).padStart(10, '0')} ${String(generation).padStart(5, '0')} n \n`
    }
  }
  out += `trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R`
    + `${infoId === null ? '' : ` /Info ${infoId} 0 R`} /Prev ${previousXref} >>\n`
    + `startxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

function buildSamplePdf({ content = 'OLDSTREAM', trailerExtra = '' } = {}) {
  return buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>' },
    { id: 4, body: streamBody('<< >>', content) },
    { id: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
  ], { rootId: 1, trailerExtra })
}

// --------------------------------------------------- H20: incremental xref

test('H20 incremental xref: the newest section wins over /Prev for the same object', () => {
  const base = buildSamplePdf({ content: 'OLDSTREAM' })
  const updated = appendIncrementalUpdate(base, [
    { id: 4, body: streamBody('<< >>', 'NEWSTREAM') },
  ], { rootId: 1 })
  assert.equal(parsePdf(updated).objects.get(4).stream.toString('latin1'), 'NEWSTREAM')

  const rotated = rotatePdf(updated, { degrees: 90 })
  assertValidPdf(rotated)
  const text = rotated.toString('latin1')
  assert.match(text, /NEWSTREAM/, 'the updated version is what gets re-serialised')
  assert.doesNotMatch(text, /OLDSTREAM/, 'the superseded version must not win')
  // The old object bytes sit between live objects; they must not be mistaken for
  // the page's stream (the page object is rotated, not the content stream).
  const rotatedParsed = parsePdf(rotated)
  assert.match(rotatedParsed.objects.get(rotatedParsed.pageOrder[0]).dict, /\/Rotate 90/)
  assert.equal(rotatedParsed.objects.get(4).stream.toString('latin1'), 'NEWSTREAM')

  const merged = mergePdfs([updated], { titles: ['X'] })
  assert.match(pageContent(merged, 0), /NEWSTREAM/)
  assert.doesNotMatch(merged.toString('latin1'), /OLDSTREAM/)
})

test('H20 incremental xref: a newest-section free entry does not resurrect an old object', () => {
  const base = buildSamplePdf()
  assert.ok(parsePdf(base).objects.has(5), 'fixture starts with object 5')
  const updated = appendIncrementalUpdate(base, [{ id: 5 }], { rootId: 1 })
  assert.equal(parsePdf(updated).objects.has(5), false, 'the freed object is not parsed')

  const rotated = rotatePdf(updated, { degrees: 90 })
  assertValidPdf(rotated)
  assert.doesNotMatch(rotated.toString('latin1'), /Helvetica/, 'a freed object must not be re-serialised')
})

test('H20 generation is preserved by rotate/crop instead of being rewritten to 0', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 1 R >>' },
    { id: 4, gen: 1, body: streamBody('<< >>', 'GENONESTREAM') },
  ], { rootId: 1 })
  assert.equal(parsePdf(pdf).objects.get(4).generation, 1)

  const rotated = rotatePdf(pdf, { degrees: 90 })
  const text = rotated.toString('latin1')
  assert.match(text, /4 1 obj/, 'object header keeps its generation')
  assert.match(text, /4 1 R/, 'the generation-1 reference is not turned into 4 0 R')
  assert.match(text, /00001 n/, 'the xref entry keeps its generation')
  assert.equal(parsePdf(rotated).objects.get(4).generation, 1)
  assert.match(text, /GENONESTREAM/)

  const cropped = cropPdf(pdf, { widthMm: 190, heightMm: 277 })
  assert.match(cropped.buffer.toString('latin1'), /4 1 obj/)
  assert.equal(parsePdf(cropped.buffer).objects.get(4).generation, 1)
})

test('H20 a non-zero-generation reference that cannot be kept valid is rejected', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Broken 9 1 R >>' },
    { id: 4, body: streamBody('<< >>', 'BODY') },
  ], { rootId: 1 })
  assert.throws(() => rotatePdf(pdf, { degrees: 90 }), /不支持重写此 PDF/)
})

// ------------------------------------------------------ /Encrypt rejection

test('/Encrypt PDFs are rejected with a clear error instead of a broken output file', () => {
  const encrypted = buildSamplePdf({ trailerExtra: ' /Encrypt 5 0 R' })
  assert.throws(() => parsePdf(encrypted), /加密 PDF 不支持/)
  assert.throws(() => mergePdfs([encrypted]), /加密 PDF 不支持/)
  assert.throws(() => readPdfPageBox(encrypted), /加密 PDF 不支持/)
})

// ------------------------------------- MediaBox: inheritance / indirect / crop

test('readPdfPageBox resolves an inherited /MediaBox on the /Pages node', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 842 1191] >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INHERITED') },
  ], { rootId: 1 })
  const box = readPdfPageBox(pdf)
  assert.ok(Math.abs(box.widthMm - (842 * 25.4 / 72)) < 0.1, 'width from the inherited A3 box')
  assert.ok(Math.abs(box.heightMm - (1191 * 25.4 / 72)) < 0.1)

  // cropPdf must write the new box explicitly on the page, not leave it inheriting.
  const cropped = cropPdf(pdf, { widthMm: 190, heightMm: 277 })
  assert.ok(cropped.cropped)
  const parsed = parsePdf(cropped.buffer)
  assert.match(parsed.objects.get(parsed.pageOrder[0]).dict, /\/MediaBox\s*\[/)
  const croppedBox = readPdfPageBox(cropped.buffer)
  assert.ok(Math.abs(croppedBox.widthMm - 190) < 0.1)
  assert.ok(Math.abs(croppedBox.heightMm - 277) < 0.1)
})

test('readPdfPageBox / cropPdf resolve an indirect /MediaBox', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox 6 0 R /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INDIRECTBOX') },
    { id: 6, body: '[0 0 595 842]' },
  ], { rootId: 1 })
  const box = readPdfPageBox(pdf)
  assert.ok(Math.abs(box.widthMm - 210) < 0.5, `A4 width from indirect box, got ${box.widthMm}`)
  const cropped = cropPdf(pdf, { widthMm: 190, heightMm: 277 })
  assert.ok(cropped.cropped)
  const croppedBox = readPdfPageBox(cropped.buffer)
  assert.ok(Math.abs(croppedBox.widthMm - 190) < 0.1)
})

test('readPdfPageBox uses the first page of the current order, not the first literal', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 5 0 R >>' },
    { id: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 1191] /Contents 5 0 R >>' },
    { id: 5, body: streamBody('<< >>', 'SHARED') },
  ], { rootId: 1 })
  const reordered = reorderPdf(pdf, { order: [2, 1] })
  const box = readPdfPageBox(reordered)
  assert.ok(box.widthMm > 250, `first page is now A3, got ${box.widthMm}mm`)
})

test('cropPdf crops every page around its own MediaBox', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 5 0 R >>' },
    { id: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 1191] /Contents 5 0 R >>' },
    { id: 5, body: streamBody('<< >>', 'SHARED') },
  ], { rootId: 1 })
  const cropped = cropPdf(pdf, { widthMm: 190, heightMm: 277 })
  const parsed = parsePdf(cropped.buffer)
  const boxes = parsed.pageOrder.map((id) => {
    const match = /\/MediaBox\s*\[([^\]]*)\]/.exec(parsed.objects.get(id).dict)
    return match[1].trim().split(/\s+/).map(Number)
  })
  const targetWidth = 190 * 72 / 25.4
  assert.ok(Math.abs((boxes[0][2] - boxes[0][0]) - targetWidth) < 0.5, 'A4 page cropped to 190mm')
  assert.ok(Math.abs((boxes[1][2] - boxes[1][0]) - targetWidth) < 0.5, 'A3 page cropped to 190mm')
  assert.ok(Math.abs((boxes[0][1] + boxes[0][3]) / 2 - 421) < 0.5, 'A4 crop stays centred on A4')
  assert.ok(Math.abs((boxes[1][1] + boxes[1][3]) / 2 - 595.5) < 0.5, 'A3 crop stays centred on A3')
})

// ------------------------------- T1: indirect /OCProperties (layers + /OFF state)

test('mergePdfs / extractPdfPages / reorderPdf keep an indirect /OCProperties object', () => {
  // AutoCAD keeps /OCProperties in its own object; the layer definitions and the
  // "layer off" state only survive when that object is copied and referenced.
  const layered = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /OCProperties 6 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'LAYERED') },
    { id: 5, body: '<< /Type /OCG /Name (LAYER_A) >>' },
    { id: 6, body: '<< /OCGs [5 0 R] /D << /Order [5 0 R] /OFF [5 0 R] >> >>' },
  ], { rootId: 1 })

  for (const [name, output] of [
    ['mergePdfs', mergePdfs([layered], { titles: ['L'] })],
    ['extractPdfPages', extractPdfPages(layered, [0])],
    ['reorderPdf', reorderPdf(layered, { order: [1] })],
  ]) {
    const parsed = parsePdf(output)
    assert.match(parsed.catalog.dict, /\/OCProperties\s+\d+\s+0\s+R/, `${name}: keeps an indirect /OCProperties reference`)
    const referenceId = Number(/\/OCProperties\s+(\d+)\s+0\s+R/.exec(parsed.catalog.dict)[1])
    const properties = parsed.objects.get(referenceId)
    assert.ok(properties, `${name}: the referenced object was copied`)
    assert.match(properties.dict, /\/OFF\s*\[/, `${name}: keeps the /OFF layer state`)
    const ocgId = Number(/\/OCGs\s*\[\s*(\d+)\s+0\s+R/.exec(properties.dict)[1])
    const ocg = parsed.objects.get(ocgId)
    assert.ok(ocg, `${name}: the OCG object was copied`)
    assert.match(ocg.dict, /\/Type\s*\/OCG/, `${name}: the OCG object survives`)
    assert.equal(pageContent(output, 0), 'LAYERED', `${name}: page content survives`)
  }

  // Two layered sources cannot share one /OCProperties key: they are combined
  // into a rebuilt inline dictionary listing both layer sets.
  const combined = mergePdfs([layered, layered], { titles: ['A', 'B'] })
  const combinedCatalog = parsePdf(combined).catalog.dict
  assert.match(combinedCatalog, /\/OCProperties\s*<</, 'two layered sources are combined inline')
  const combinedOcgs = /\/OCGs\s*\[([^\]]*)\]/.exec(combinedCatalog)[1]
  assert.equal((combinedOcgs.match(/\d+\s+0\s+R/g) ?? []).length, 2, 'both sources OCGs are merged')
  assert.deepEqual([pageContent(combined, 0), pageContent(combined, 1)], ['LAYERED', 'LAYERED'])
})

// ------------- T2: inherited /MediaBox /CropBox /Resources /Rotate (flat page tree)

test('mergePdfs / extractPdfPages / reorderPdf materialise inherited page attributes', () => {
  // The rebuilt page tree is flat: a page that inherited these attributes from
  // its old /Pages parent must get them written explicitly or it falls back to
  // the defaults (wrong size, no fonts, wrong orientation).
  const inherited = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 842 1191] /CropBox [10 20 832 1171] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INHERITEDATTRS') },
    { id: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
  ], { rootId: 1 })

  for (const [name, output] of [
    ['mergePdfs', mergePdfs([inherited], { titles: ['I'] })],
    ['extractPdfPages', extractPdfPages(inherited, [0])],
    ['reorderPdf', reorderPdf(inherited, { order: [1] })],
  ]) {
    const parsed = parsePdf(output)
    const pageDict = parsed.objects.get(parsed.pageOrder[0]).dict
    assert.match(pageDict, /\/MediaBox\s*\[0 0 842 1191\]/, `${name}: inherited /MediaBox is written out`)
    assert.match(pageDict, /\/CropBox\s*\[10 20 832 1171\]/, `${name}: inherited /CropBox is written out`)
    assert.match(pageDict, /\/Resources\s*<</, `${name}: inherited /Resources is written out`)
    assert.match(pageDict, /\/Rotate\s+90\b/, `${name}: inherited /Rotate is written out`)
    assert.equal(pageContent(output, 0), 'INHERITEDATTRS', `${name}: page content survives`)
    assert.deepEqual(rotations(output), [90], `${name}: effective rotation`)
    const box = readPdfPageBox(output)
    assert.ok(Math.abs(box.widthMm - (842 * 25.4 / 72)) < 0.5, `${name}: A3 width from the materialised box`)
    const font = /\/F1\s+(\d+)\s+0\s+R/.exec(pageDict)
    assert.ok(font, `${name}: the inherited font mapping is reachable`)
    assert.match(parsed.objects.get(Number(font[1])).dict, /\/Helvetica/, `${name}: font object survives`)
  }

  // Relative rotation still adds to the now-explicit inherited value.
  const compounded = reorderPdf(inherited, { order: [1], rotate: { degrees: 90 } })
  assert.deepEqual(rotations(compounded), [180], 'reorderPdf(rotate) is relative to the inherited /Rotate')

  // An indirect inherited /MediaBox stays a reference to the copied array object.
  const indirectBox = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox 6 0 R >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INDIRECTBOX') },
    { id: 6, body: '[0 0 595 842]' },
  ], { rootId: 1 })
  for (const [name, output] of [
    ['mergePdfs', mergePdfs([indirectBox])],
    ['extractPdfPages', extractPdfPages(indirectBox, [0])],
    ['reorderPdf', reorderPdf(indirectBox, { order: [1] })],
  ]) {
    const parsed = parsePdf(output)
    assert.match(
      parsed.objects.get(parsed.pageOrder[0]).dict,
      /\/MediaBox\s+\d+\s+0\s+R/,
      `${name}: inherited indirect /MediaBox is referenced`,
    )
    const box = readPdfPageBox(output)
    assert.ok(Math.abs(box.widthMm - 210) < 0.5, `${name}: indirect inherited /MediaBox resolves to A4`)
  }

  // An indirect inherited /Rotate (`/Rotate 6 0 R`, object 6 = 90) must resolve
  // to the integer value, not to the object number 6 (which is not a valid
  // /Rotate and would leave the page orientation wrong).
  const indirectRotation = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 595 842] /Rotate 6 0 R >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INDIRECTROT') },
    { id: 6, body: '90' },
  ], { rootId: 1 })
  for (const [name, output] of [
    ['mergePdfs', mergePdfs([indirectRotation])],
    ['extractPdfPages', extractPdfPages(indirectRotation, [0])],
    ['reorderPdf', reorderPdf(indirectRotation, { order: [1] })],
  ]) {
    const parsed = parsePdf(output)
    assert.match(
      parsed.objects.get(parsed.pageOrder[0]).dict,
      /\/Rotate\s+90\b/,
      `${name}: an indirect inherited /Rotate resolves to 90, not to the object number`,
    )
    assert.deepEqual(rotations(output), [90], `${name}: effective rotation from the indirect /Rotate`)
  }
})

// ------------------------------------------------------ H21: page selection

test('H21 huge page ranges are rejected before they are expanded', () => {
  const started = Date.now()
  assert.throws(() => rotatePdf(fixture, { pages: '1-999999999999999999999' }), /valid page range/)
  assert.throws(() => reorderPdf(fixture, { order: '1-999999999999999999999' }), /valid page range/)
  assert.throws(() => rotatePdf(fixture, { pages: '1-20000000' }), /outside 1-3/)
  assert.throws(() => reorderPdf(fixture, { order: '1-20000000' }), /outside 1-3/)
  assert.throws(() => rotatePdf(fixture, { pages: '9'.repeat(70 * 1024) }), /longer than/)
  assert.throws(() => rotatePdf(fixture, { pages: Array.from({ length: 100001 }, () => 1) }), /more than/)
  assert.ok(Date.now() - started < 3000, 'rejection is immediate, no expansion loop')
})

// -------------------------------------------- stamp: rotation / CropBox / fonts

test('stampPdf compensates /Rotate so the stamp is upright in the displayed page', () => {
  const rotated = rotatePdf(fixture, { degrees: 90 })
  const stamped = stampPdf(rotated, { watermark: 'DRAFT', pageNumbers: true })
  assertValidPdf(stamped)
  const content = pageContent(stamped, 0)
  // A4 595.28x841.89 with /Rotate 90: inverse matrix anchors at (x1, y0).
  assert.match(content, /0 1 -1 0 595\.28 0 cm/)
  const text = pageText(stamped, 0)
  assert.ok(text.includes('DRAFT'))
  assert.ok(text.includes('1 / 3'))
})

test('stampPdf positions on the visible CropBox (combined with /Rotate)', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /CropBox [50 60 545 782] /Rotate 90 /Resources << >> /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'CROPPED') },
  ], { rootId: 1 })
  const stamped = stampPdf(pdf, { watermark: 'X', pageNumbers: true })
  assertValidPdf(stamped)
  const content = pageContent(stamped, 0)
  assert.match(content, /0 1 -1 0 545 60 cm/, 'rotation anchor comes from the CropBox, not the MediaBox')
  assert.ok(pageText(stamped, 0).includes('X'))
})

test('stampPdf merges the font into inherited /Resources instead of shadowing them', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INHERITED') },
    { id: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>' },
  ], { rootId: 1 })
  const stamped = stampPdf(pdf, { watermark: 'WM', pageNumbers: true })
  assertValidPdf(stamped)
  const parsed = parsePdf(stamped)
  const pageDict = parsed.objects.get(parsed.pageOrder[0]).dict
  assert.doesNotMatch(pageDict, /\/Resources/, 'page keeps inheriting the parent resources')
  const pagesRoot = [...parsed.objects.values()].find((object) => /\/Type\s*\/Pages\b/.test(object.dict))
  assert.ok(pagesRoot, 'pages root exists')
  assert.match(pagesRoot.dict, /\/F1 5 0 R/, 'original font stays reachable')
  assert.match(pagesRoot.dict, /\/DSHStamp/)
  assert.ok(pageText(stamped, 0).includes('WM'))
})

test('stampPdf resolves an indirect /Font and never writes a duplicate /Font key', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font 6 0 R >> /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'INDIRECTFONT') },
    { id: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>' },
    { id: 6, body: '<< /F1 5 0 R >>' },
  ], { rootId: 1 })
  const stamped = stampPdf(pdf, { watermark: 'WM', pageNumbers: true })
  assertValidPdf(stamped)
  const parsed = parsePdf(stamped)
  const pageDict = parsed.objects.get(parsed.pageOrder[0]).dict
  assert.equal((pageDict.match(/\/Font\b/g) ?? []).length, 1, 'exactly one /Font key on the page')
  const fontMap = [...parsed.objects.values()].find((object) => /\/F1 5 0 R/.test(object.dict) && object.id !== 3)
  assert.ok(fontMap, 'the font mapping object survives')
  assert.match(fontMap.dict, /\/DSHStamp/)
  assert.ok(pageText(stamped, 0).includes('WM'))
})

test('stampPdf caps content-stream inflate output (zip-bomb style stream)', () => {
  // ~66MB of zeros compresses to a few KB; without maxOutputLength the inflate
  // for the q/Q balance scan would balloon in host memory.
  const bomb = deflateSync(Buffer.alloc(66 * 1024 * 1024))
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< /Filter /FlateDecode >>', bomb.toString('latin1')) },
  ], { rootId: 1 })
  const started = Date.now()
  const stamped = stampPdf(pdf, { watermark: 'BOMB' })
  assertValidPdf(stamped)
  assert.match(stamped.toString('latin1'), /\(BOMB\) Tj/)
  assert.ok(Date.now() - started < 10000, 'oversized stream is skipped quickly')
})

// ------------------------------------------- bookmarks: named destinations

test('readPdfOutlines resolves named destinations (name tree and action /D)', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R /Names 10 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Type /Outlines /Count 2 /First 7 0 R /Last 8 0 R >>' },
    { id: 7, body: '<< /Title (Chapter One) /Parent 6 0 R /Dest (chap1) /Next 8 0 R >>' },
    { id: 8, body: '<< /Title (Chapter Two) /Parent 6 0 R /A << /S /GoTo /D (chap2) >> >>' },
    { id: 10, body: '<< /Dests 11 0 R >>' },
    { id: 11, body: '<< /Names [(chap1) [3 0 R /Fit] (chap2) [4 0 R /Fit]] >>' },
  ], { rootId: 1 })
  const outlines = readPdfOutlines(pdf)
  assert.deepEqual(outlines.map((entry) => entry.title), ['Chapter One', 'Chapter Two'])
  assert.deepEqual(outlines.map((entry) => entry.pageIndex), [0, 1], 'named destinations resolve to pages')

  // reorderPdf reuses those titles for the rebuilt bookmarks instead of "Page N".
  const reordered = reorderPdf(pdf, { order: [2, 1] })
  const reorderedOutlines = readPdfOutlines(reordered)
  assert.deepEqual(reorderedOutlines.map((entry) => entry.title), ['Chapter Two', 'Chapter One'])
  assert.deepEqual(reorderedOutlines.map((entry) => entry.pageIndex), [0, 1])
})

test('readPdfOutlines resolves old-style catalog /Dests entries', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R /Dests << /intro [3 0 R /Fit] >> >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Type /Outlines /Count 1 /First 7 0 R /Last 7 0 R >>' },
    { id: 7, body: '<< /Title (Intro) /Parent 6 0 R /Dest /intro >>' },
  ], { rootId: 1 })
  assert.deepEqual(readPdfOutlines(pdf), [{ title: 'Intro', pageIndex: 0 }])
})

test('an unresolvable bookmark keeps its title with pageIndex null instead of throwing', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Type /Outlines /Count 1 /First 7 0 R /Last 7 0 R >>' },
    { id: 7, body: '<< /Title (Ghost) /Parent 6 0 R /Dest (missing-dest) >>' },
  ], { rootId: 1 })
  assert.deepEqual(readPdfOutlines(pdf), [{ title: 'Ghost', pageIndex: null }])
})

// ------------------------------------- page count from file (streaming helper)

// Temp files for readPdfPageCountFromFile; removed right after the tests below.
const PAGE_COUNT_TMP = mkdtempSync(join(tmpdir(), 'dsh-pdf-page-count-'))

function writeTempPdf(name, buffer) {
  const file = join(PAGE_COUNT_TMP, name)
  writeFileSync(file, buffer)
  return file
}

test('readPdfPageCountFromFile matches readPdfPageCount on written PDFs', () => {
  const twoPage = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 1191] >>' },
  ], { rootId: 1 })
  for (const [name, pdf, expected] of [
    ['fixture.pdf', fixture, PAGE_COUNT],
    ['one.pdf', one, 1],
    ['two-page.pdf', twoPage, 2],
  ]) {
    const file = writeTempPdf(name, pdf)
    assert.equal(readPdfPageCountFromFile(file), expected, `${name}: streaming count`)
    assert.equal(readPdfPageCountFromFile(file), readPdfPageCount(pdf), `${name}: agrees with the buffer reader`)
    assert.equal(parsePdf(pdf).pageOrder.length, expected, `${name}: parser page order`)
  }
  // Options object is accepted (and the default maxBytes used when omitted).
  assert.equal(readPdfPageCountFromFile(writeTempPdf('opts.pdf', fixture), { maxBytes: 1024 * 1024 }), PAGE_COUNT)
  // Invalid arguments produce Chinese errors instead of reading the file.
  assert.throws(() => readPdfPageCountFromFile(''), /filePath/)
  assert.throws(() => readPdfPageCountFromFile(writeTempPdf('bad-opt.pdf', one), { maxBytes: 0 }), /maxBytes/)
  assert.throws(() => readPdfPageCountFromFile(writeTempPdf('bad-opt2.pdf', one), { maxBytes: Number.NaN }), /maxBytes/)
  assert.throws(() => readPdfPageCountFromFile(writeTempPdf('bad-opt3.pdf', one), { maxBytes: '1024' }), /maxBytes/)
})

test('readPdfPageCountFromFile falls back to a chunked scan when the tail has no /Count', () => {
  // The page tree sits at the start of the file; a ~700 KiB stream pushes it out
  // of the 512 KiB tail, so the file helper must stream-scan instead.
  const big = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'A'.repeat(700 * 1024)) },
  ], { rootId: 1 })
  assert.ok(big.length > 512 * 1024, `fixture must exceed the tail window (${big.length} bytes)`)
  const file = writeTempPdf('big-tail.pdf', big)
  const started = Date.now()
  assert.equal(readPdfPageCountFromFile(file), 1, 'scan finds the single /Type /Page object')
  assert.equal(readPdfPageCountFromFile(file), readPdfPageCount(big), 'agrees with the buffer reader')
  assert.ok(Date.now() - started < 3000, 'the scan is bounded and quick')
})

test('readPdfPageCountFromFile ignores an unreasonable page-tree /Count', () => {
  // /Count 200000 exceeds MAX_EXPANDED_PAGES: not trusted, so the fallback scan
  // (which counts page objects) decides and both readers still agree.
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 200000 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
  ], { rootId: 1 })
  const file = writeTempPdf('unreasonable-count.pdf', pdf)
  assert.equal(readPdfPageCountFromFile(file), 1)
  assert.equal(readPdfPageCountFromFile(file), readPdfPageCount(pdf))
})

test('readPdfPageCountFromFile scopes /Count to the page tree, not a nearby /Outlines', () => {
  // The /Outlines object sits right before the page tree and has its own
  // /Count 7; a naive "first /Count in a window" heuristic would return 7.
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>' },
    { id: 5, body: '<< /Type /Outlines /Count 7 /First 6 0 R /Last 6 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Title (Chapter) /Parent 5 0 R /Dest [3 0 R /Fit] >>' },
  ], { rootId: 1 })
  const file = writeTempPdf('outline-count.pdf', pdf)
  assert.equal(readPdfPageCountFromFile(file), 2, 'page-tree /Count wins over the adjacent outlines /Count')
  assert.equal(readPdfPageCountFromFile(file), readPdfPageCount(pdf))
})

test('readPdfPageCountFromFile enforces maxBytes with a Chinese error', () => {  const big = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'B'.repeat(700 * 1024)) },
  ], { rootId: 1 })
  const file = writeTempPdf('max-bytes.pdf', big)
  assert.throws(
    () => readPdfPageCountFromFile(file, { maxBytes: 100 * 1024 }),
    (error) => {
      assert.match(error.message, /文件过大/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
  // The tail /Count fast path is allowed to answer even when the file is larger
  // than maxBytes, because it never scans the whole file.
  const withCount = writeTempPdf('tail-count.pdf', buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
  ], { rootId: 1 }))
  assert.equal(readPdfPageCountFromFile(withCount, { maxBytes: 10 }), 1)
})

test('readPdfPageCountFromFile agrees with readPdfPageCount on every operation output', () => {
  const variants = [
    ['merged', fixture, PAGE_COUNT],
    ['rotated', rotatePdf(fixture, { degrees: 90 }), PAGE_COUNT],
    ['reordered', reorderPdf(fixture, { order: [3, 1, 2] }), PAGE_COUNT],
    ['extracted', extractPdfPages(fixture, [2, 0]), 2],
    ['stamped', stampPdf(fixture, { watermark: 'X', pageNumbers: true }), PAGE_COUNT],
    ['cropped', cropPdf(fixture, { widthMm: 190, heightMm: 277 }).buffer, PAGE_COUNT],
  ]
  for (const [name, pdf, expected] of variants) {
    const file = writeTempPdf(`ops-${name}.pdf`, pdf)
    assert.equal(readPdfPageCountFromFile(file), expected, `${name}: streamed count`)
    assert.equal(readPdfPageCountFromFile(file), readPdfPageCount(pdf), `${name}: agrees with the buffer reader`)
  }
})

test('readPdfOutlines stops at its recursion limit on a cyclic /First chain', () => {  const objects = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Type /Outlines /Count 1 /First 7 0 R /Last 7 0 R >>' },
  ]
  for (let id = 7; id <= 40; id += 1) {
    // Every item points its /First at the next one; the last one loops back to 7.
    objects.push({ id, body: `<< /Title (Node ${id}) /Parent 6 0 R /First ${id === 40 ? 7 : id + 1} 0 R >>` })
  }
  const pdf = buildClassicPdf(objects, { rootId: 1 })
  const started = Date.now()
  const outlines = readPdfOutlines(pdf)
  assert.ok(outlines.length > 0, 'at least the first levels are read')
  assert.ok(outlines.length <= 21, `recursion depth is capped (got ${outlines.length} entries)`)
  assert.ok(Date.now() - started < 2000, 'a cyclic outline chain cannot hang the reader')
})

test('readPdfOutlines survives a cyclic named-destination name tree', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R /Names 10 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
    { id: 6, body: '<< /Type /Outlines /Count 1 /First 7 0 R /Last 7 0 R >>' },
    { id: 7, body: '<< /Title (Loop) /Parent 6 0 R /Dest (missing) >>' },
    { id: 10, body: '<< /Dests 11 0 R >>' },
    { id: 11, body: '<< /Kids [12 0 R] >>' },
    { id: 12, body: '<< /Kids [11 0 R 10 0 R] >>' },
  ], { rootId: 1 })
  const started = Date.now()
  assert.deepEqual(readPdfOutlines(pdf), [{ title: 'Loop', pageIndex: null }])
  assert.ok(Date.now() - started < 2000, 'a cyclic name tree cannot hang the reader')
})

test('corrupt xref offsets are reported instead of silently producing 0 pages', () => {
  const missingXref = Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nendobj\n', 'latin1')
  assert.throws(() => parsePdf(missingXref), /xref|classic/i)
  assert.throws(() => readPdfPageBox(missingXref), /xref|classic|MediaBox/i)

  const brokenStartxref = Buffer.from(
    buildSamplePdf({ content: 'BROKEN' }).toString('latin1').replace(/startxref\s+\d+/, 'startxref 9999999'),
    'latin1',
  )
  assert.throws(() => parsePdf(brokenStartxref), /xref|classic|\/Root|catalog/i)
  assert.throws(() => rotatePdf(brokenStartxref, { degrees: 90 }), /xref|classic|\/Root|catalog/i)
})

// ---------------------------------------- stamp font sizes / PDF number range

test('stampPdf validates fontSize/numberSize (4–500) instead of emitting exponent tokens', () => {
  for (const bad of [0, 3, 3.99, 501, 1e21, Number.NaN, Number.POSITIVE_INFINITY, 'large']) {
    assert.throws(
      () => stampPdf(fixture, { watermark: 'X', fontSize: bad }),
      (error) => {
        assert.match(error.message, /fontSize/)
        assert.match(error.message, /[\u4e00-\u9fa5]/)
        return true
      },
      `fontSize ${String(bad)} should be rejected`,
    )
  }
  assert.throws(() => stampPdf(fixture, { pageNumbers: true, numberSize: 3 }), /numberSize/)
  assert.throws(() => stampPdf(fixture, { pageNumbers: true, numberSize: 501 }), /numberSize/)
  assert.throws(() => stampPdf(fixture, { pageNumbers: true, numberSize: 1e21 }), /numberSize/)

  // Boundary values are accepted and written as plain decimal numbers.
  for (const size of [4, 500]) {
    const stamped = stampPdf(fixture, { watermark: 'X', fontSize: size })
    assertValidPdf(stamped)
    assert.match(pageContent(stamped, 0), new RegExp(` ${size} Tf`), `fontSize ${size} Tf`)
  }
  const numbered = stampPdf(fixture, { pageNumbers: true, numberSize: 4 })
  assert.match(pageContent(numbered, 0), / 4 Tf/, 'numberSize 4 Tf')
  // Defaults (56 / 10) still apply when the options are omitted.
  const defaults = stampPdf(fixture, { watermark: 'X', pageNumbers: true })
  assert.match(pageContent(defaults, 0), / 56 Tf/)
  assert.match(pageContent(defaults, 0), / 10 Tf/)
})

test('PDF numbers in the exponent range are rejected instead of written as 1e+30', () => {
  const hugeBox = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1e30 1e30] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< >>', 'HUGE') },
  ], { rootId: 1 })
  assert.throws(
    () => cropPdf(hugeBox, { widthMm: 190, heightMm: 277 }),
    (error) => {
      assert.match(error.message, /数值无效/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
  assert.throws(() => createTextPdfPage([], { widthPt: 1e21, heightPt: 842 }), /widthPt/)
  assert.throws(() => createTextPdfPage([], { widthPt: 595.28, heightPt: Number.NaN }), /heightPt/)
  assert.throws(() => createTextPdfPage([], { widthPt: 0, heightPt: 842 }), /正数/)
  assert.throws(() => createTextPdfPage([], { widthPt: 1e30, heightPt: 842 }), /widthPt/)
  // A forged page size must also be rejected before a stamp writes exponent tokens.
  assert.throws(() => stampPdf(hugeBox, { watermark: 'X' }), /无效/)
  // Normal sizes still produce a plain MediaBox without exponent notation.
  const normal = createTextPdfPage([{ text: 'OK', size: 12, x: 10, y: 10 }], { widthPt: 595.28, heightPt: 841.89 })
  assert.match(normal.toString('latin1'), /\/MediaBox \[0 0 595\.28 841\.89\]/)
  assert.doesNotMatch(normal.toString('latin1'), /e[+-]\d/)
})

test('createTextPdfPage validates every written number instead of emitting NaN/1e+21 tokens', () => {
  // 审计低优先：以前只校验 widthPt/heightPt，条目级的 size/x/y/rgb/rule 坐标
  // 直接 toFixed，NaN/Infinity/1e30 会写成非法 PDF token。
  assert.throws(() => createTextPdfPage([{ text: 'X', size: Number.NaN }]), /字号|无效/)
  assert.throws(() => createTextPdfPage([{ text: 'X', x: 1e30 }]), /坐标|无效/)
  assert.throws(() => createTextPdfPage([{ text: 'X', y: Number.POSITIVE_INFINITY }]), /坐标|无效/)
  assert.throws(() => createTextPdfPage([{ text: 'X', rgb: [0, Number.NaN, 0] }]), /颜色|无效/)
  assert.throws(() => createTextPdfPage([{ text: 'X', rgb: 'red' }]), /颜色/)
  assert.throws(
    () => createTextPdfPage([{ type: 'rule', x1: 0, y1: 0, x2: 1e30, y2: 1 }]),
    /坐标|无效/,
  )
  assert.throws(() => createTextPdfPage([{ type: 'rule', y2: 1 }]), /坐标|无效/)
  // 合法条目仍生成普通十进制 token（没有 NaN/科学计数法）。
  const page = createTextPdfPage([
    { text: 'OK', size: 12, x: 10.5, y: 20, align: 'center', rgb: [0.1, 0.2, 0.3] },
    { type: 'rule', x1: 0, y1: 5, x2: 100, y2: 5, width: 0.5, rgb: [0.6, 0.6, 0.6] },
  ])
  assertValidPdf(page)
  assert.doesNotMatch(page.toString('latin1'), /NaN/)
  assert.doesNotMatch(page.toString('latin1'), /e[+-]\d/)
  assert.match(page.toString('latin1'), /\/MediaBox \[0 0 595\.28 841\.89\]/)
})

// ------------------------------------- T3 guard: dump.lsp static contract check
// AutoLISP cannot run offline, so this guards the source-level contract that the
// worker parser depends on: ASCII-only source, balanced parentheses (ignoring
// strings and comments) and the 27-column TSV row / ATTRIB row formats.

test('T3 guard: dump.lsp stays ASCII-only, balanced and keeps its 27-column rows', () => {
  const source = readFileSync(new URL('../dump.lsp', import.meta.url))
  // ASCII only: AutoCAD reads LISP source with the ANSI code page.
  const nonAscii = [...source].filter((byte) => byte > 0x7f)
  assert.equal(nonAscii.length, 0, `dump.lsp must be ASCII-only (found ${nonAscii.length} bytes)`)
  const text = source.toString('latin1').replace(/\r\n/g, '\n')
  let depth = 0
  let parens = 0
  let inString = false
  let inComment = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\n') { inComment = false; continue }
    if (inComment) continue
    if (inString) {
      if (char === '\\') { i += 1; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === ';') { inComment = true; continue }
    if (char === '"') { inString = true; continue }
    if (char === '(') { depth += 1; parens += 1 } else if (char === ')') { depth -= 1; parens += 1 }
    assert.ok(depth >= 0, `dump.lsp closes a parenthesis before it opens one (offset ${i})`)
  }
  assert.equal(depth, 0, `dump.lsp parentheses are not balanced (${parens} parens)`)
  assert.equal(inString, false, 'dump.lsp has an unterminated string')
  // 27 columns = 26 tab separators in the primary entity row and the ATTRIB row.
  const rowStart = text.indexOf('(write-line\n          (strcat *dsh-typ*')
  assert.ok(rowStart >= 0, 'the primary TSV row writer still exists')
  const rowEnd = text.indexOf('*dsh-flg*)', rowStart)
  assert.ok(rowEnd > rowStart, 'the primary TSV row writer ends as expected')
  const rowTabs = (text.slice(rowStart, rowEnd).match(/\(chr 9\)/g) ?? []).length
  assert.equal(rowTabs, 26, 'the primary entity row keeps 27 tab-separated columns')
  const attrStart = text.indexOf('(strcat "ATTRIB" (chr 9)')
  assert.ok(attrStart >= 0, 'the ATTRIB row writer still exists')
  const attrEnd = text.indexOf('(dsh-num (cdr (assoc 70 ad))))', attrStart)
  assert.ok(attrEnd > attrStart, 'the ATTRIB row writer ends as expected')
  const attrTabs = (text.slice(attrStart, attrEnd).match(/\(chr 9\)/g) ?? []).length
  assert.equal(attrTabs, 26, 'the ATTRIB row keeps 27 tab-separated columns')
})

// ------------------------------------ A3.1 analyzePdfContent: content facts
// Content streams are written by hand here so every operator under test is
// explicit; buildClassicPdf / streamBody above supply the classic xref.

const PT_TO_MM = 25.4 / 72

/** N-page PDF, one handwritten content stream per page. */
function contentPagesPdf(contents, { mediaBox = [0, 0, 595.28, 841.89], cropBox = null, flate = false } = {}) {
  const objects = [{ id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }]
  const kids = []
  let nextId = 3
  for (const content of contents) {
    const pageId = nextId
    const streamId = nextId + 1
    nextId += 2
    const crop = cropBox === null ? '' : ` /CropBox [${cropBox.join(' ')}]`
    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(' ')}]${crop} /Contents ${streamId} 0 R >>`,
    })
    const data = flate ? deflateSync(Buffer.from(content, 'latin1')).toString('latin1') : content
    objects.push({ id: streamId, body: streamBody(`<<${flate ? ' /Filter /FlateDecode' : ''} >>`, data) })
    kids.push(`${pageId} 0 R`)
  }
  objects.splice(1, 0, { id: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>` })
  return buildClassicPdf(objects, { rootId: 1 })
}

/** One-page PDF with a handwritten content stream. */
function contentPagePdf(content, options) {
  return contentPagesPdf([content], options)
}

function assertNearMm(actual, expected, tolerance, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ≈${expected} (±${tolerance}), got ${actual}`,
  )
}

test('analyzePdfContent: strokes with "0 w" report lineWidthsPt {"0":2} (N2 counter-example)', () => {
  const result = analyzePdfContent(contentPagePdf('0 w 10 10 m 100 10 l S 0 w 20 20 m 120 30 l S'))
  assert.equal(result.pages.length, 1)
  // A1 的 N2 反例：修复前 PDF 里全是 0 宽线，这里必须如实分档而不是假装没有线宽。
  assert.deepEqual(result.pages[0].lineWidthsPt, { 0: 2 })
  assert.deepEqual(result.summary.lineWidthsPt, { 0: 2 })
  // 0 宽不代表没有内容：路径 bbox 仍要量出来（A2 用它判断内容是否被裁）。
  assert.ok(result.pages[0].contentBBoxMm)
})

test('analyzePdfContent: stroke widths are physicalised through the CTM (2x cm -> 2.88/1.44)', () => {
  const page = analyzePdfContent(
    contentPagePdf('q 2 0 0 2 0 0 cm 1.44 w 0 0 m 100 0 l S 0.72 w 0 0 m 100 100 l S Q'),
  ).pages[0]
  // 口径见 pdf-tools.js：物理线宽 = w × sqrt(|det(CTM)|)，2 倍缩放后为 2.88 / 1.44。
  assert.deepEqual(page.lineWidthsPt, { '2.88': 1, '1.44': 1 })
})

test('analyzePdfContent: contentBBoxMm is the stroke path bbox converted to mm', () => {
  const page = analyzePdfContent(contentPagePdf('0 0 m 100 50 l 0 50 l h S')).pages[0]
  const box = page.contentBBoxMm
  assert.ok(box, 'a stroked path yields a content bbox')
  assertNearMm(box.x0, 0, 0.01, 'x0')
  assertNearMm(box.y0, 0, 0.01, 'y0')
  assertNearMm(box.x1, 35.28, 0.01, 'x1')
  assertNearMm(box.y1, 17.64, 0.01, 'y1')
  assertNearMm(box.widthMm, 35.28, 0.01, 'widthMm')
  assertNearMm(box.heightMm, 17.64, 0.01, 'heightMm')
  // 无裁剪且未超出页框：raw 与 visible 相同。
  assert.deepEqual(page.contentBBoxRawMm, box)
  assert.equal(page.contentExtendsOutsidePage, false)
  assert.equal(page.hasClip, false)

  // AutoCAD 的典型内容流以一个翻转 cm 开头：翻转后的 bbox 必须在页内正确位置。
  const flipped = analyzePdfContent(contentPagePdf('q 1 0 0 -1 0 841.89 cm 0 0 m 100 50 l S Q')).pages[0]
  assertNearMm(flipped.contentBBoxMm.y0, 841.89 * PT_TO_MM - 50 * PT_TO_MM, 0.01, 'flipped y0')
  assertNearMm(flipped.contentBBoxMm.y1, 841.89 * PT_TO_MM, 0.01, 'flipped y1')
})

test('analyzePdfContent: W/n clipping limits the visible bbox but not the raw bbox', () => {
  const content = 'q 0 0 100 100 re W n 0 0 m 200 200 l S Q'
  const plain = analyzePdfContent(contentPagePdf(content)).pages[0]
  assert.equal(plain.hasClip, true)
  assertNearMm(plain.contentBBoxMm.x1, 35.28, 0.01, 'clipped x1')
  assertNearMm(plain.contentBBoxMm.y1, 35.28, 0.01, 'clipped y1')
  assertNearMm(plain.contentBBoxRawMm.x1, 70.56, 0.01, 'raw x1')
  assertNearMm(plain.contentBBoxRawMm.y1, 70.56, 0.01, 'raw y1')
  // 200pt ≈ 70.56mm 仍在 A4 页内：被 W 裁掉不等于被页框裁掉。
  assert.equal(plain.contentExtendsOutsidePage, false)

  // CropBox 小于原始内容时才真正“超出可见页框”>0.5mm。
  const cropped = analyzePdfContent(contentPagePdf(content, { cropBox: [0, 0, 100, 100] })).pages[0]
  assert.equal(cropped.hasClip, true)
  assertNearMm(cropped.cropBoxMm.widthMm, 35.28, 0.01, 'CropBox widthMm')
  assertNearMm(cropped.contentBBoxMm.x1, 35.28, 0.01, 'cropped visible x1')
  assertNearMm(cropped.contentBBoxRawMm.x1, 70.56, 0.01, 'cropped raw x1')
  assert.equal(cropped.contentExtendsOutsidePage, true)
})

test('analyzePdfContent: MediaBox/CropBox are converted from pt to mm', () => {
  const plain = analyzePdfContent(contentPagePdf('')).pages[0]
  assertNearMm(plain.mediaBoxMm.widthMm, 210, 0.01, 'A4 widthMm')
  assertNearMm(plain.mediaBoxMm.heightMm, 297, 0.01, 'A4 heightMm')
  assertNearMm(plain.mediaBoxMm.x1, 595.28 * PT_TO_MM, 0.01, 'mediaBox x1')
  assert.equal(plain.cropBoxMm, null, 'no /CropBox -> null')
  assert.equal(plain.contentBBoxMm, null, 'empty page -> no content bbox')

  const cropped = analyzePdfContent(contentPagePdf('0 0 m 10 10 l S', { cropBox: [10, 20, 110, 220] })).pages[0]
  assert.ok(cropped.cropBoxMm)
  assertNearMm(cropped.cropBoxMm.x0, 10 * PT_TO_MM, 0.01, 'crop x0')
  assertNearMm(cropped.cropBoxMm.y0, 20 * PT_TO_MM, 0.01, 'crop y0')
  assertNearMm(cropped.cropBoxMm.widthMm, 100 * PT_TO_MM, 0.01, 'crop widthMm')
  assertNearMm(cropped.cropBoxMm.heightMm, 200 * PT_TO_MM, 0.01, 'crop heightMm')
})

test('analyzePdfContent: {pages} selects pages and summary.pagesAnalyzed is truthful', () => {
  const fixturePages = contentPagesPdf([
    '1 w 0 0 m 10 0 l S',
    '2 w 0 0 m 10 0 l S q 0 0 5 5 re W n',
    '(Tj) Tj 3 w 0 0 m 10 0 l S',
  ])
  const all = analyzePdfContent(fixturePages)
  assert.equal(all.pages.length, 3)
  assert.deepEqual(all.pages.map((page) => page.page), [1, 2, 3])
  assert.equal(all.summary.pages, 3)
  assert.equal(all.summary.pagesAnalyzed, 3)
  assert.deepEqual(all.summary.lineWidthsPt, { 1: 1, 2: 1, 3: 1 })
  assert.equal(all.summary.textCount, 1)
  assert.equal(all.summary.hasClipPages, 1)
  assert.equal(all.summary.contentPages, 3)
  assert.equal(all.summary.contentOutsidePages, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(all)), all, 'result is JSON-serialisable')

  const firstTwo = analyzePdfContent(fixturePages, { pages: 2 })
  assert.equal(firstTwo.pages.length, 2)
  assert.deepEqual(firstTwo.pages.map((page) => page.page), [1, 2])
  assert.equal(firstTwo.summary.pages, 3)
  assert.equal(firstTwo.summary.pagesAnalyzed, 2)
  assert.deepEqual(firstTwo.summary.lineWidthsPt, { 1: 1, 2: 1 })

  const second = analyzePdfContent(fixturePages, { pages: [2] })
  assert.equal(second.pages.length, 1)
  assert.equal(second.pages[0].page, 2)
  assert.deepEqual(second.summary.lineWidthsPt, { 2: 1 })

  const reversed = analyzePdfContent(fixturePages, { pages: [3, 1, 3] })
  assert.deepEqual(reversed.pages.map((page) => page.page), [3, 1], 'requested order, duplicates removed')

  assert.equal(analyzePdfContent(fixturePages, { pages: null }).pages.length, 3)
  assert.equal(analyzePdfContent(fixturePages, { pages: 99 }).pages.length, 3, 'N beyond the document clamps')

  for (const invalid of [0, -1, 1.5, Number.NaN, [], 'x', {}, [0], [4], [1.5], [null]]) {
    assert.throws(
      () => analyzePdfContent(fixturePages, { pages: invalid }),
      (error) => /pages/.test(error.message) && /[\u4e00-\u9fa5]/.test(error.message),
      `pages=${JSON.stringify(invalid)} is rejected with a Chinese message`,
    )
  }
})

test('analyzePdfContent: analysis is capped at 500 pages and reports it', () => {
  const big = contentPagesPdf(Array.from({ length: 501 }, () => '0 0 m 10 10 l S'))
  const all = analyzePdfContent(big)
  assert.equal(all.summary.pages, 501)
  assert.equal(all.summary.pagesAnalyzed, 500)
  assert.equal(all.pages.length, 500)
  assert.equal(all.pages[499].page, 500)

  const requested = analyzePdfContent(big, { pages: 501 })
  assert.equal(requested.summary.pagesAnalyzed, 500)
  assert.equal(requested.pages.length, 500)

  // 上限限制的是“分析页数”，不是页号：显式选第 501 页仍然可以分析。
  const explicit = analyzePdfContent(big, { pages: [501, 1, 2] })
  assert.deepEqual(explicit.pages.map((page) => page.page), [501, 1, 2])
  assert.equal(explicit.summary.pagesAnalyzed, 3)
})

test('analyzePdfContent: FlateDecode content gives exactly the same facts as raw content', () => {
  const content = 'q 0.5 w 0 0 m 100 0 l S 0.25 w 0 10 m 100 10 l S Q (Tj) Tj'
  const raw = analyzePdfContent(contentPagePdf(content))
  const flated = analyzePdfContent(contentPagePdf(content, { flate: true }))
  assert.deepEqual(flated, raw)
  assert.deepEqual(raw.pages[0].lineWidthsPt, { '0.5': 1, '0.25': 1 })
  assert.equal(raw.pages[0].textCount, 1)
})

test('analyzePdfContent: text is counted but never becomes a path bbox', () => {
  const page = analyzePdfContent(createTextPdfPage([{ text: 'HELLO', size: 20, x: 100, y: 100 }])).pages[0]
  assert.ok(page.textCount >= 1)
  assert.equal(page.contentBBoxMm, null)
  assert.equal(page.contentBBoxRawMm, null)
  assert.deepEqual(page.lineWidthsPt, {})
  assertNearMm(page.mediaBoxMm.widthMm, 210, 0.01, 'text page widthMm')

  // ' 与 " 也是文本显示操作（各自带字符串/字距操作数），同样不计入路径 bbox。
  const quoted = analyzePdfContent(contentPagePdf("(A) ' 0 0 (B) \"")).pages[0]
  assert.equal(quoted.textCount, 2)
  assert.equal(quoted.contentBBoxMm, null)
})

test('analyzePdfContent: qBalance counts q-Q and an unbalanced stream does not throw', () => {
  assert.equal(analyzePdfContent(contentPagePdf('q q Q Q')).pages[0].qBalance, 0)
  assert.equal(analyzePdfContent(contentPagePdf('Q Q q')).pages[0].qBalance, -1)
  const unbalanced = analyzePdfContent(contentPagePdf('q 0 0 m 1 1 l S')).pages[0]
  assert.equal(unbalanced.qBalance, 1)
  assert.ok(unbalanced.contentBBoxMm, 'an unbalanced q still yields the content bbox')
})

test('analyzePdfContent: comments, strings, arrays, dicts and inline images are skipped', () => {
  const content = [
    '% 999 w 0 0 m 500 500 l S',
    'q (0 0 m 200 200 l S) Tj [ (0 0 m 300 300 l S) 12 ] TJ',
    '<48656C6C6F> Tj',
    '/Weird#20Name << /A 1 >> BDC',
    `BI /W 2 /H 2 /BPC 8 /CS /RGB ID ${String.fromCharCode(0x00, 0xff)} 0 0 m 400 400 l S EI`,
    'EMC Q',
    '0.5 w 0 0 m 10 0 l S',
  ].join('\n')
  const page = analyzePdfContent(contentPagePdf(content)).pages[0]
  assert.equal(page.textCount, 3, 'only the three real text-showing operators count')
  assert.equal(page.hasClip, false)
  assert.deepEqual(page.lineWidthsPt, { '0.5': 1 }, 'only the real stroke counts its width')
  assertNearMm(page.contentBBoxMm.x1, 10 * PT_TO_MM, 0.01, 'no fake path from string/array/inline image')
  assertNearMm(page.contentBBoxMm.y1, 0, 0.01, 'only the real horizontal stroke')
})

test('analyzePdfContent: wild tokens and truncated structures never throw', () => {
  const cases = [
    '<< /Unclosed [ (unterminated',
    'BI /W 2 /H 2 ID',
    'q 1 0 0 1 0 0 cm [ << /A () >> ] TJ } { > ) ]',
    '\x01\x02\xff ~ ! & ` Tj % trailing comment',
  ]
  for (const content of cases) {
    assert.doesNotThrow(() => analyzePdfContent(contentPagePdf(content)), `content ${JSON.stringify(content)}`)
  }
})

test('analyzePdfContent: a corrupt stream degrades only its own page; parsePdf errors still propagate', () => {
  const badStream = deflateSync(Buffer.from('0 0 m 100 100 l S', 'latin1'))
  badStream[badStream.length - 1] ^= 0xff
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 4 0 R >>' },
    { id: 4, body: streamBody('<< /Filter /FlateDecode >>', badStream.toString('latin1')) },
    { id: 5, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 6 0 R >>' },
    { id: 6, body: streamBody('<< >>', '5 w 0 0 m 50 0 l S') },
  ], { rootId: 1 })
  const result = analyzePdfContent(pdf)
  assert.equal(result.pages.length, 2)
  assert.ok(result.pages[0].mediaBoxMm, 'the page box survives a bad content stream')
  assert.equal(result.pages[0].contentBBoxMm, null)
  assert.deepEqual(result.pages[0].lineWidthsPt, {})
  assert.ok(result.pages[1].contentBBoxMm, 'the next page is unaffected')
  assert.deepEqual(result.pages[1].lineWidthsPt, { 5: 1 })

  assert.throws(() => analyzePdfContent(Buffer.from('not a pdf')), /xref/, 'non-PDF input propagates parsePdf errors')
  assert.throws(() => analyzePdfContent(buildSamplePdf({ trailerExtra: ' /Encrypt 9 0 R' })), /加密/)
})

test('analyzePdfContent: a page\'s multiple content streams are concatenated', () => {
  const pdf = buildClassicPdf([
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents [4 0 R 5 0 R] >>' },
    { id: 4, body: streamBody('<< >>', 'q 2 w 0 0 m 100 0 l') },
    { id: 5, body: streamBody('<< >>', 'S Q 0 0 m 0 50 l S') },
  ], { rootId: 1 })
  const page = analyzePdfContent(pdf).pages[0]
  assert.deepEqual(page.lineWidthsPt, { 2: 1, 1: 1 })
  assert.equal(page.qBalance, 0)
  assertNearMm(page.contentBBoxMm.y1, 50 * PT_TO_MM, 0.01, 'stroke from the second stream')
})

try {
  rmSync(PAGE_COUNT_TMP, { recursive: true, force: true })
} catch {
  // Temp cleanup is best-effort; the OS removes %TEMP% leftovers.
}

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
