// Regression tests for bom-tools.js: readXlsxSheet / detectHeaderRow / normalizeHeaderCell.
// Run with: node scripts/test-bom-tools.mjs
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { detectHeaderRow, normalizeHeaderCell, readXlsxSheet, resolveHeaderRow } from '../bom-tools.js'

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

// ------------------------------------------------------- independent zip kit
// A minimal .xlsx writer: local headers + central directory + EOCD, matching
// what Excel produces. CRC32 is computed here so the fixtures are real zips.

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let value = n
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  CRC_TABLE[n] = value >>> 0
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildZip(entries, { compress = true, encrypt = false } = {}) {
  const flags = 0x0800 | (encrypt ? 0x0001 : 0)
  const localParts = []
  const centralParts = []
  let localOffset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.from(entry.data, 'utf8')
    // Zip stores raw DEFLATE (RFC 1951), so no zlib wrapper here.
    const payload = compress ? deflateRawSync(data) : data
    const method = compress ? 8 : 0
    const checksum = crc32(data)
    // Declared size can be overridden to forge a zip-bomb style header.
    const declaredUncompressed = entry.declaredUncompressedSize !== undefined
      ? entry.declaredUncompressedSize
      : data.length

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(declaredUncompressed, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(declaredUncompressed, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, name)

    localOffset += local.length + name.length + payload.length
  }
  const centralDirectory = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(localOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralDirectory, eocd])
}

// ------------------------------------------------------------ xlsx fixtures

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function sheetXml(rows, merges = []) {
  const mergeXml = merges.length > 0
    ? `<mergeCells count="${merges.length}">${merges.map(ref => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    : ''
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${rows}</sheetData>${mergeXml}</worksheet>`
}

function buildWorkbookXml(sheetNames) {
  const sheets = sheetNames
    .map((name, index) => `<sheet name="${xmlEscape(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
    .join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${sheets}</sheets></workbook>`
}

function buildRelsXml(sheetCount) {
  const rels = Array.from({ length: sheetCount }, (_, index) => (
    `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
  )).join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + `${rels}</Relationships>`
}

function buildSharedStringsXml(items) {
  const sst = items.map(item => `<si>${item}</si>`).join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${items.length}" uniqueCount="${items.length}">`
    + `${sst}</sst>`
}

function makeXlsx({ sheets, sharedStrings, compress = true, includeRels = true, encrypt = false }) {
  const entries = [
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    },
    { name: 'xl/workbook.xml', data: buildWorkbookXml(sheets.map(sheet => sheet.name)) },
  ]
  if (includeRels) entries.push({ name: 'xl/_rels/workbook.xml.rels', data: buildRelsXml(sheets.length) })
  sheets.forEach((sheet, index) => {
    entries.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheet.xml })
  })
  if (sharedStrings) entries.push({ name: 'xl/sharedStrings.xml', data: buildSharedStringsXml(sharedStrings) })
  return buildZip(entries, { compress, encrypt })
}

function inlineCell(reference, text) {
  return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`
}

function sharedCell(reference, index) {
  return `<c r="${reference}" t="s"><v>${index}</v></c>`
}

function numberCell(reference, value) {
  return `<c r="${reference}"><v>${value}</v></c>`
}

function rowXml(index, cells) {
  return `<row r="${index}">${cells.join('')}</row>`
}

function textRun(text) {
  return `<t>${xmlEscape(text)}</t>`
}

// --------------------------------------------------------------- 1. basics

test('simple sheet: sharedStrings + inlineStr + numeric cells', () => {
  const xml = sheetXml(
    rowXml(1, [sharedCell('A1', 0), sharedCell('B1', 1), inlineCell('C1', '数量')])
    + rowXml(2, [inlineCell('A2', 'A1'), sharedCell('B2', 2), numberCell('C2', 2), inlineCell('E2', '补充')])
    + rowXml(3, [inlineCell('A3', 'A2'), sharedCell('B3', 2), numberCell('C3', 5)])
    + rowXml(4, [inlineCell('A4', 'A3'), sharedCell('B4', 3), numberCell('C4', 1)]),
  )
  const buffer = makeXlsx({
    sheets: [{ name: '明细表', xml }],
    sharedStrings: [textRun('句柄'), textRun('块名'), textRun('端盖'), textRun('轴')],
  })

  const result = readXlsxSheet(buffer)
  assert.equal(result.sheetName, '明细表')
  assert.deepEqual(result.sheetNames, ['明细表'])
  assert.equal(result.sheetIndex, 0)
  assert.deepEqual(result.merges, [])
  assert.deepEqual(result.rows, [
    ['句柄', '块名', '数量'],
    ['A1', '端盖', '2', '', '补充'],
    ['A2', '端盖', '5'],
    ['A3', '轴', '1'],
  ])
  assert.equal(detectHeaderRow(result.rows).index, 0)

  // Uint8Array input is accepted just like a Buffer.
  assert.deepEqual(readXlsxSheet(new Uint8Array(buffer)).rows, result.rows)
})

test('stored (method 0) zip entries are supported', () => {
  const buffer = makeXlsx({
    sheets: [{ name: 'S', xml: sheetXml(rowXml(1, [inlineCell('A1', '句柄'), inlineCell('B1', '数量')])) }],
    compress: false,
  })
  assert.deepEqual(readXlsxSheet(buffer).rows, [['句柄', '数量']])
})

// ------------------------------------------- 2. merged title / merged header

test('merged title row + merged header row: fillMerged on/off', () => {
  const xml = sheetXml(
    rowXml(1, [inlineCell('A1', '减速器明细表')])
    + '<row r="2"/>'
    + rowXml(3, [
      inlineCell('A3', '句柄'),
      inlineCell('B3', '块名'),
      inlineCell('D3', '数量'),
      inlineCell('E3', '材料'),
      inlineCell('F3', '备注'),
    ])
    + rowXml(4, [inlineCell('A4', 'A1'), inlineCell('B4', '端盖'), numberCell('D4', 2), inlineCell('E4', 'Q235')])
    + rowXml(5, [inlineCell('A5', 'A2'), inlineCell('B5', '轴'), numberCell('D5', 1), inlineCell('E5', '45钢')]),
    ['A1:F1', 'B3:C3', 'D9:D9'],
  )
  const buffer = makeXlsx({ sheets: [{ name: '明细表', xml }] })

  const filled = readXlsxSheet(buffer)
  assert.equal(filled.rows[0].length, 6)
  assert.ok(filled.rows[0].every(cell => cell === '减速器明细表'))
  assert.equal(filled.rows[1].length, 0)
  assert.equal(filled.rows[2][1], '块名')
  assert.equal(filled.rows[2][2], '块名')
  assert.deepEqual(filled.merges, [
    { ref: 'A1:F1', startRow: 0, startCol: 0, endRow: 0, endCol: 5 },
    { ref: 'B3:C3', startRow: 2, startCol: 1, endRow: 2, endCol: 2 },
  ])
  assert.equal(detectHeaderRow(filled.rows).index, 2)

  const raw = readXlsxSheet(buffer, { fillMerged: false })
  assert.deepEqual(raw.rows[0], ['减速器明细表'])
  assert.equal(raw.rows[2][2], '')
  assert.equal(raw.merges.length, 2)
  assert.equal(detectHeaderRow(raw.rows).index, 2)
})

test('fillMerged never overwrites a cell that already has a value', () => {
  const xml = sheetXml(rowXml(1, [inlineCell('A1', '标题'), inlineCell('B1', '保留')]), ['A1:B1'])
  const filled = readXlsxSheet(makeXlsx({ sheets: [{ name: 'S', xml }] }))
  assert.deepEqual(filled.rows[0], ['标题', '保留'])
})

// ------------------------------------------------ 3. vertical data merges

test('vertical data merge fills every row only when fillMerged=true', () => {
  const xml = sheetXml(
    rowXml(1, [inlineCell('A1', '序号'), inlineCell('B1', '名称'), inlineCell('C1', '数量')])
    + rowXml(2, [inlineCell('A2', '部件A'), inlineCell('B2', '端盖'), numberCell('C2', 2)])
    + rowXml(3, [inlineCell('B3', '轴'), numberCell('C3', 1)])
    + rowXml(4, [inlineCell('B4', '螺栓'), numberCell('C4', 8)]),
    ['A2:A4'],
  )
  const buffer = makeXlsx({ sheets: [{ name: '明细表', xml }] })

  const filled = readXlsxSheet(buffer)
  assert.deepEqual(filled.merges, [{ ref: 'A2:A4', startRow: 1, startCol: 0, endRow: 3, endCol: 0 }])
  assert.equal(filled.rows[1][0], '部件A')
  assert.equal(filled.rows[2][0], '部件A')
  assert.equal(filled.rows[3][0], '部件A')

  const raw = readXlsxSheet(buffer, { fillMerged: false })
  assert.equal(raw.rows[1][0], '部件A')
  assert.equal(raw.rows[2][0], '')
  assert.equal(raw.rows[3][0], '')
})

// ------------------------------------------------------- 4. multiple sheets

test('multiple sheets: default/first, by name, by 1-based number', () => {
  const intro = sheetXml(rowXml(1, [inlineCell('A1', '本文件为减速器明细表模板')]))
  const detail = sheetXml(
    rowXml(1, [inlineCell('A1', '句柄'), inlineCell('B1', '块名'), inlineCell('C1', '数量')])
    + rowXml(2, [inlineCell('A2', 'A1'), inlineCell('B2', '端盖'), numberCell('C2', 2)]),
  )
  const buffer = makeXlsx({ sheets: [{ name: '说明', xml: intro }, { name: '明细表', xml: detail }] })

  const first = readXlsxSheet(buffer)
  assert.equal(first.sheetName, '说明')
  assert.equal(first.sheetIndex, 0)
  assert.deepEqual(first.sheetNames, ['说明', '明细表'])
  assert.equal(first.rows[0][0], '本文件为减速器明细表模板')

  const byName = readXlsxSheet(buffer, { sheet: '明细表' })
  assert.equal(byName.sheetName, '明细表')
  assert.equal(byName.sheetIndex, 1)
  assert.deepEqual(byName.rows[0], ['句柄', '块名', '数量'])

  const byNumber = readXlsxSheet(buffer, { sheet: 2 })
  assert.equal(byNumber.sheetIndex, 1)
  assert.equal(byNumber.rows[1][1], '端盖')

  const paddedName = readXlsxSheet(buffer, { sheet: '  明细表  ' })
  assert.equal(paddedName.sheetIndex, 1)
})

test('sheet name lookup is case-insensitive', () => {
  const buffer = makeXlsx({
    sheets: [
      { name: 'Summary', xml: sheetXml(rowXml(1, [inlineCell('A1', 'intro')])) },
      { name: 'BOM Detail', xml: sheetXml(rowXml(1, [inlineCell('A1', '句柄')])) },
    ],
  })
  assert.equal(readXlsxSheet(buffer, { sheet: 'bom detail' }).sheetIndex, 1)
  assert.equal(readXlsxSheet(buffer, { sheet: 'BOM DETAIL' }).sheetIndex, 1)
})

test('missing workbook rels falls back to xl/worksheets/sheetN.xml', () => {
  const buffer = makeXlsx({
    sheets: [
      { name: '说明', xml: sheetXml(rowXml(1, [inlineCell('A1', '说明')])) },
      { name: '明细表', xml: sheetXml(rowXml(1, [inlineCell('A1', '句柄'), inlineCell('B1', '数量')])) },
    ],
    includeRels: false,
  })
  const result = readXlsxSheet(buffer, { sheet: '明细表' })
  assert.equal(result.sheetIndex, 1)
  assert.deepEqual(result.rows[0], ['句柄', '数量'])
})

// ------------------------------- 5. rich text, escapes, booleans, formulas

test('rich text, XML entities, booleans and cached formula values', () => {
  const xml = sheetXml(
    rowXml(1, [
      '<c r="A1" t="inlineStr"><is><r><t>减速</t></r><r><t>器</t></r></is></c>',
      '<c r="B1" t="inlineStr"><is><t>a&lt;b&amp;c</t></is></c>',
      '<c r="C1" t="inlineStr"><is><t>&#x4E2D;&#25991;</t></is></c>',
    ])
    + rowXml(2, [
      '<c r="A2" t="b"><v>1</v></c>',
      '<c r="B2" t="b"><v>0</v></c>',
      '<c r="C2"><f>1+1</f><v>2</v></c>',
    ])
    + rowXml(3, [
      '<c r="A3" t="str"><f>CONCATENATE("A","B")</f><v>A&amp;B</v></c>',
      sharedCell('B3', 0),
      '<c r="C3" t="str"><v>&lt;tag&gt;</v></c>',
      '<c r="D3"/>',
    ]),
  )
  const buffer = makeXlsx({
    sheets: [{ name: '明细表', xml }],
    sharedStrings: ['<r><t>共</t></r><r><t>享</t></r>'],
  })
  const { rows } = readXlsxSheet(buffer)
  assert.deepEqual(rows[0], ['减速器', 'a<b&c', '中文'])
  assert.deepEqual(rows[1], ['TRUE', 'FALSE', '2'])
  assert.deepEqual(rows[2], ['A&B', '共享', '<tag>'])
  assert.equal(rows[2].length, 3, 'self-closing <c/> adds no cell')
})

// -------------------------------------------------------------- 6. failures

test('clear errors for invalid input and missing sheets', () => {
  assert.throws(
    () => readXlsxSheet(Buffer.from('this is not a zip file, just plain text')),
    /不是有效的 zip\/xlsx 文件/,
  )

  const buffer = makeXlsx({
    sheets: [
      { name: '说明', xml: sheetXml(rowXml(1, [inlineCell('A1', '说明')])) },
      { name: '明细表', xml: sheetXml(rowXml(1, [inlineCell('A1', '句柄')])) },
    ],
  })
  assert.throws(() => readXlsxSheet(buffer, { sheet: '不存在' }), /找不到名为「不存在」的工作表/)
  assert.throws(() => readXlsxSheet(buffer, { sheet: 99 }), /找不到第 99 个工作表/)
  assert.throws(() => readXlsxSheet(buffer, { sheet: 1.5 }), /sheet 序号必须是 1 起的整数/)
  assert.throws(() => readXlsxSheet(buffer, { sheet: '   ' }), /sheet 参数不能是空字符串/)
  assert.throws(() => readXlsxSheet(buffer, { sheet: {} }), /sheet 参数必须是/)
  assert.throws(() => readXlsxSheet(null), /Buffer/)
  assert.throws(() => readXlsxSheet(buffer.subarray(0, 80)), /不是有效的 zip\/xlsx 文件|zip 中央目录|zip 条目/)

  const encrypted = makeXlsx({
    sheets: [{ name: 'S', xml: sheetXml(rowXml(1, [inlineCell('A1', 'x')])) }],
    encrypt: true,
  })
  assert.throws(() => readXlsxSheet(encrypted), /已加密/)
})

// --------------------------------------------------- 7. header detection

test('detectHeaderRow: keyTag beats a pure numeric first row', () => {
  const rows = [
    ['1', '2', '3', '4'],
    ['编号', 'TAG', '名称', 'qty'],
    ['1', 'TAG-01', '端盖', '2'],
  ]
  const detected = detectHeaderRow(rows, { keyTag: 'TAG' })
  assert.equal(detected.index, 1)
  assert.ok(detected.score >= 12, `keyTag score ${detected.score} >= 12`)
  assert.deepEqual(detected.row, ['编号', 'TAG', '名称', 'qty'])
  assert.deepEqual(detected.normalized, ['编号', 'tag', '名称', 'qty'])

  // Without keyTag the known words still identify the same row.
  assert.equal(detectHeaderRow(rows).index, 1)

  // Padded cells are trimmed in `row` but still normalized for scoring.
  const padded = detectHeaderRow([
    ['  1 ', ' 2 '],
    ['  句柄  ', '  Handle '],
    ['  A1 ', ' 端盖 '],
  ])
  assert.equal(padded.index, 1)
  assert.deepEqual(padded.row, ['句柄', 'Handle'])
  assert.deepEqual(padded.normalized, ['句柄', 'handle'])

  // A merged title filled across six cells must not beat a real (even weak)
  // header row: the repeated value is penalised by row width.
  assert.equal(detectHeaderRow([
    ['BOM', 'BOM', 'BOM', 'BOM', 'BOM', 'BOM'],
    ['A1', '端盖', '2'],
    ['序号', '名称'],
  ]).index, 2)

  // An unstandard column name can be supplied through customNames.
  const custom = detectHeaderRow(
    [['1', '2'], ['物料编码', '规格'], ['A', 'B']],
    { customNames: ['物料编码'] },
  )
  assert.equal(custom.index, 1)
  assert.ok(custom.score > 0)
})

test('detectHeaderRow falls back to the first non-empty row', () => {
  assert.deepEqual(detectHeaderRow([]), { index: -1, score: 0, row: [], normalized: [] })
  assert.equal(detectHeaderRow([[], [], []]).index, -1)

  const rows = [[], ['说明：本表由系统导出'], ['甲', '乙']]
  assert.equal(detectHeaderRow(rows).index, 1)
  assert.deepEqual(detectHeaderRow(rows).row, ['说明：本表由系统导出'])
})

test('detectHeaderRow only scans maxScanRows rows', () => {
  const rows = []
  for (let index = 0; index < 20; index += 1) rows.push(['A1', '端盖', '2'])
  rows.push(['句柄', '块名', '数量'])
  assert.equal(detectHeaderRow(rows).index, 0, 'header on row 21 is outside the default scan')
  assert.equal(detectHeaderRow(rows, { maxScanRows: 30 }).index, 20)
})

test('normalizeHeaderCell collapses width/newline whitespace and lowercases Latin', () => {
  assert.equal(normalizeHeaderCell('  块\u3000名\r\n\t称  '), '块 名 称')
  assert.equal(normalizeHeaderCell('  Handle\nNo  '), 'handle no')
  assert.equal(normalizeHeaderCell('\u00a0数量\u00a0'), '数量')
  assert.equal(normalizeHeaderCell('数量（件）'), '数量（件）')
  assert.equal(normalizeHeaderCell(undefined), '')
  assert.equal(normalizeHeaderCell(null), '')
})

// --------------------------------------- 8. H1: decompression / resource limits

function buildXlsxWithSheetEntry(sheetEntryOverrides) {
  const sheet = sheetXml(rowXml(1, [inlineCell('A1', 'x')]))
  return buildZip([
    { name: 'xl/workbook.xml', data: buildWorkbookXml(['S']) },
    { name: 'xl/_rels/workbook.xml.rels', data: buildRelsXml(1) },
    { name: 'xl/worksheets/sheet1.xml', data: sheet, ...sheetEntryOverrides },
  ])
}

test('H1: declared uncompressedSize=0 cannot skip the size/ratio check (zip bomb)', () => {
  // 2MB of spaces compresses to a couple of KB (~1000:1) and the central
  // directory lies that it is 0 bytes.
  const bombXml = sheetXml(rowXml(1, [inlineCell('A1', 'x')])) + ' '.repeat(2 * 1024 * 1024)
  const buffer = buildZip([
    { name: 'xl/workbook.xml', data: buildWorkbookXml(['S']) },
    { name: 'xl/_rels/workbook.xml.rels', data: buildRelsXml(1) },
    { name: 'xl/worksheets/sheet1.xml', data: bombXml, declaredUncompressedSize: 0 },
  ])
  assert.throws(() => readXlsxSheet(buffer), /压缩炸弹|压缩比/)
})

test('H1: a lying non-zero uncompressedSize is detected after inflating', () => {
  assert.throws(
    () => readXlsxSheet(buildXlsxWithSheetEntry({ declaredUncompressedSize: 10 })),
    /大小不一致/,
  )
})

test('H1: an entry declaring more than the per-entry cap is rejected before inflating', () => {
  assert.throws(
    () => readXlsxSheet(buildXlsxWithSheetEntry({ declaredUncompressedSize: 200 * 1024 * 1024 })),
    /条目过大/,
  )
})

test('H1: an absurd zip entry count is rejected', () => {
  const entries = []
  for (let index = 0; index < 10001; index += 1) entries.push({ name: `x/${index}.txt`, data: 'x' })
  const buffer = buildZip(entries, { compress: false })
  assert.throws(() => readXlsxSheet(buffer), /条目数过多/)
})

// -------------------------------- 9. H1: worksheet coordinate expansion limits

test('H1: a huge declared row index is rejected before the sparse grid is allocated', () => {
  const xml = sheetXml(rowXml(200001, [inlineCell('A200001', 'x')]))
  const buffer = makeXlsx({ sheets: [{ name: 'S', xml }] })
  const started = Date.now()
  assert.throws(() => readXlsxSheet(buffer), /行数超过上限/)
  assert.ok(Date.now() - started < 2000, 'rejection happens before allocating 200k rows')
})

test('H1: an oversized merge range is rejected before it is expanded', () => {
  const xml = sheetXml(
    rowXml(1, [inlineCell('A1', '标题')]),
    ['A1:XFD1048576'],
  )
  const buffer = makeXlsx({ sheets: [{ name: 'S', xml }] })
  assert.throws(() => readXlsxSheet(buffer), /合并单元格区域过大/)
  // fillMerged:false only records the range; it must stay usable.
  const raw = readXlsxSheet(buffer, { fillMerged: false })
  assert.equal(raw.merges.length, 1)
  assert.equal(raw.merges[0].ref, 'A1:XFD1048576')
})

test('resolveHeaderRow rejects an out-of-range headerRow up front', () => {
  const rows = [['a'], ['b'], ['c']]
  assert.equal(resolveHeaderRow(2, rows), 1)
  assert.equal(resolveHeaderRow(1, 3), 0)
  assert.equal(resolveHeaderRow(undefined, rows), 0)
  assert.throws(() => resolveHeaderRow(4, rows), /越界/)
  assert.throws(() => resolveHeaderRow(99, rows), /越界/)
  assert.throws(() => resolveHeaderRow(0, rows), /从 1 开始/)
  assert.throws(() => resolveHeaderRow('abc', rows), /不是有效数字/)
  assert.throws(() => resolveHeaderRow(2, -1), /行数必须是/)
  // The old `rows.slice(headerRow - 1)` silently produced an empty table.
  assert.deepEqual(rows.slice(99 - 1), [])
})

// ------------------------------ 10. H1: central directory / entry integrity

test('H1: duplicate zip entry names are rejected instead of last-one-wins', () => {
  const sheet = sheetXml(rowXml(1, [inlineCell('A1', 'first')]))
  const buffer = buildZip([
    { name: 'xl/workbook.xml', data: buildWorkbookXml(['S']) },
    { name: 'xl/_rels/workbook.xml.rels', data: buildRelsXml(1) },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
    // Second entry with the same name: the old reader silently kept this one.
    { name: 'xl/worksheets/sheet1.xml', data: sheet.replace('first', 'second') },
  ])
  assert.throws(
    () => readXlsxSheet(buffer),
    (error) => {
      assert.match(error.message, /重复的压缩包条目/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
})

/** Valid one-sheet xlsx buffer plus its EOCD / first central-directory offsets. */
function validXlsxWithOffsets() {
  const buffer = buildXlsxWithSheetEntry({})
  const eocd = buffer.length - 22
  assert.equal(buffer.readUInt32LE(eocd), 0x06054b50, 'EOCD signature')
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  assert.equal(buffer.readUInt32LE(centralOffset), 0x02014b50, 'first central entry signature')
  return { buffer, eocd, centralOffset }
}

test('H1: a central directory offset past the end of the file is rejected', () => {
  const { buffer, eocd } = validXlsxWithOffsets()
  const broken = Buffer.from(buffer)
  broken.writeUInt32LE(broken.length + 1000, eocd + 16) // central directory offset
  assert.throws(() => readXlsxSheet(broken), /中央目录越界/)
})

test('H1: a central offset after the EOCD record is rejected', () => {
  const { buffer, eocd } = validXlsxWithOffsets()
  const broken = Buffer.from(buffer)
  broken.writeUInt32LE(0, eocd + 12) // central directory size
  broken.writeUInt32LE(eocd + 2, eocd + 16) // inside the EOCD record
  assert.throws(() => readXlsxSheet(broken), /偏移无效|中央目录/)
})

test('H1: a central entry whose name/extra/comment runs past the file is rejected', () => {
  const { buffer, centralOffset } = validXlsxWithOffsets()
  const broken = Buffer.from(buffer)
  broken.writeUInt16LE(0xffff, centralOffset + 28) // name length
  assert.throws(() => readXlsxSheet(broken), /中央目录条目越界|中央目录损坏/)
})

test('H1: a zip entry pointing past the end of the file is rejected', () => {
  const { buffer, centralOffset } = validXlsxWithOffsets()
  const broken = Buffer.from(buffer)
  broken.writeUInt32LE(broken.length + 500, centralOffset + 42) // local header offset
  assert.throws(
    () => readXlsxSheet(broken),
    (error) => {
      assert.match(error.message, /条目偏移越界/)
      assert.match(error.message, /[\u4e00-\u9fa5]/)
      return true
    },
  )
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
