// Regression tests for the page operations in pdf-tools.js: rotatePdf / reorderPdf.
// Run with: node scripts/test-pdf-ops.mjs
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import {
  createTextPdfPage,
  cropPdf,
  extractPdfPages,
  mergePdfs,
  parsePdf,
  readPdfOutlines,
  readPdfPageBox,
  readPdfPageCount,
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
