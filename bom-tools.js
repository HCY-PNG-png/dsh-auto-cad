// BOM xlsx parsing helpers (dependency-free).
//
// Excel users format BOM sheets in ways a raw worksheet dump does not show: a
// merged title row, a blank spacer row, the real header on row 3, merged header
// cells, and material/remark cells merged vertically. readXlsxSheet() returns
// the cell grid with those merges optionally filled in, and detectHeaderRow()
// picks the data table header among the first rows.
//
// Only the parts a BOM write-back path needs are implemented: shared strings,
// inline strings (including rich-text runs), booleans, cached formula values
// and merge ranges. The zip reader supports store/deflate only and never
// verifies CRCs; dates stay Excel serials and number formats are ignored.

import { inflateRawSync } from 'node:zlib'

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_LOCAL_SIGNATURE = 0x04034b50
const ZIP_FLAG_ENCRYPTED = 0x0001
const ZIP64_MARKER_16 = 0xffff
const ZIP64_MARKER_32 = 0xffffffff
const MAX_COLUMN_INDEX = 16383
const MAX_ROW_INDEX = 1048575

// Untrusted-input limits. A worksheet declares its own row/merge coordinates and
// a zip entry declares its own sizes, so both a zip bomb (deflate reaches about
// 1000:1) and a `r="1048576"` / `A1:XFD1048576` merge could otherwise expand to
// GBs of arrays inside the host process.
const MAX_WORKSHEET_ROWS = 200_000
const MAX_WORKSHEET_CELLS = 30_000_000
const MAX_MERGE_CELLS = 30_000_000
const MAX_ZIP_ENTRIES = 10_000
const MAX_ENTRY_UNCOMPRESSED = 64 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED = 256 * 1024 * 1024
const MAX_COMPRESSION_RATIO = 100

const XML_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

// Known BOM header words, weighted: 4 = almost always a column, 3 = very
// likely, 2 = likely. Latin entries match on word boundaries, CJK entries as
// substrings, so both "dwgno" and "图号" catch the same column.
const HEADER_KEYWORDS = new Map([
  ['句柄', 4], ['handle', 4],
  ['图号', 4], ['dwgno', 4], ['dwg no', 4], ['dwgname', 4],
  ['块名', 3], ['block', 3], ['blockname', 3], ['块名称', 3],
  ['名称', 3], ['name', 3], ['零件名', 3], ['图名', 3],
  ['序号', 3], ['编号', 2], ['代号', 2], ['件号', 2], ['零件号', 2],
  ['数量', 3], ['qty', 3], ['quantity', 3], ['数量/件', 3],
  ['材料', 3], ['材质', 3], ['material', 3],
  ['备注', 3], ['remark', 3], ['remarks', 3], ['note', 2], ['notes', 2],
  ['tag', 3], ['标签', 2], ['属性', 2], ['attribute', 2], ['attrib', 2],
  ['单件', 2], ['单重', 2], ['总重', 2], ['总计', 2], ['合计', 2], ['总数', 2],
  ['重量', 2], ['weight', 2],
  ['比例', 2], ['scale', 2], ['图幅', 2], ['张次', 2], ['张数', 2], ['页码', 2],
  ['规格', 2], ['型号', 2], ['单位', 2], ['类型', 2], ['尺寸', 2], ['size', 2],
  ['标准件', 2], ['id', 2], ['index', 2], ['no', 2], ['no.', 2],
  ['title', 2], ['标题', 2], ['bom', 2],
  ['dwg', 1], ['块', 1], ['零件', 1],
])

const HEADER_KEYWORD_PATTERNS = [...HEADER_KEYWORDS.keys()].map(word => ({
  word,
  pattern: new RegExp(`(^|[^a-z0-9])${escapeRegExp(word)}([^a-z0-9]|$)`),
}))

const NUMERIC_CELL_PATTERN = /^[-+]?\d+(?:\.\d+)?(?:%|‰)?$/

// ------------------------------------------------------------------- helpers

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (input instanceof ArrayBuffer) return Buffer.from(input)
  throw new TypeError('readXlsxSheet 需要 xlsx 文件的 Buffer（可以传 fs.readFileSync 的结果）')
}

/** Decode XML entities in one pass; numeric character references first. */
function decodeXmlText(text) {
  const source = String(text ?? '')
  if (!source.includes('&')) return source
  return source.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return safeCodePoint(parseInt(body.slice(2), 16), match)
    }
    if (body.startsWith('#')) return safeCodePoint(parseInt(body.slice(1), 10), match)
    const named = XML_ENTITIES.get(body)
    return named === undefined ? match : named
  })
}

function safeCodePoint(codePoint, fallback) {
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return fallback
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return fallback
  return String.fromCodePoint(codePoint)
}

/** Concatenate every <t> run of an <si> / <is> fragment; ignore ruby <rPh>. */
function collectTextRuns(fragment) {
  if (!fragment) return ''
  const cleaned = String(fragment).replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
  let text = ''
  for (const match of cleaned.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
    text += decodeXmlText(match[1])
  }
  return text
}

function readXmlAttribute(attributes, name) {
  const escaped = escapeRegExp(name)
  const doubleQuoted = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`).exec(attributes)
  if (doubleQuoted) return decodeXmlText(doubleQuoted[1])
  const singleQuoted = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*'([^']*)'`).exec(attributes)
  return singleQuoted ? decodeXmlText(singleQuoted[1]) : undefined
}

function parseCellReference(reference) {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(String(reference ?? '').trim())
  if (!match) return null
  const row = Number(match[2])
  if (!Number.isInteger(row) || row < 1 || row > MAX_ROW_INDEX + 1) return null
  let column = 0
  for (const char of match[1].toUpperCase()) column = column * 26 + (char.charCodeAt(0) - 64)
  const columnIndex = column - 1
  if (columnIndex < 0 || columnIndex > MAX_COLUMN_INDEX) return null
  return { row: row - 1, column: columnIndex }
}

function parseCellRange(reference) {
  const text = String(reference ?? '').trim()
  if (!text) return null
  const pieces = text.split(':')
  if (pieces.length > 2) return null
  const start = parseCellReference(pieces[0])
  if (!start) return null
  const end = pieces.length === 2 ? parseCellReference(pieces[1]) : start
  if (!end) return null
  return {
    startRow: Math.min(start.row, end.row),
    startCol: Math.min(start.column, end.column),
    endRow: Math.max(start.row, end.row),
    endCol: Math.max(start.column, end.column),
  }
}

// ------------------------------------------------------------------ zip read

/** Parse the zip central directory lazily; entry payloads are inflated on use. */
function readZipDirectory(buffer) {
  if (buffer.length < 22) throw new Error('不是有效的 zip/xlsx 文件（文件太小）')
  let eocd = -1
  const lowest = Math.max(0, buffer.length - 22 - 0xffff)
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip/xlsx 文件（找不到中央目录结尾）')
  const diskNumber = buffer.readUInt16LE(eocd + 4)
  const centralDisk = buffer.readUInt16LE(eocd + 6)
  if (diskNumber !== 0 || centralDisk !== 0) throw new Error('不支持分卷的 zip/xlsx 文件')
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (entryCount === ZIP64_MARKER_16 || centralSize === ZIP64_MARKER_32 || centralOffset === ZIP64_MARKER_32) {
    throw new Error('不支持 ZIP64 格式的 xlsx（工作簿过大），请另存为普通 xlsx 再读取')
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`xlsx 条目数过多（${entryCount}，上限 ${MAX_ZIP_ENTRIES}），文件可能损坏或异常`)
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new Error('zip 中央目录越界，xlsx 文件可能不完整')
  }
  if (centralOffset > eocd) {
    throw new Error('zip 中央目录偏移无效（位于中央目录结尾之后），xlsx 文件可能损坏')
  }
  const entries = new Map()
  let pointer = centralOffset
  for (let index = 0; index < entryCount; index += 1) {
    if (pointer + 46 > buffer.length || buffer.readUInt32LE(pointer) !== ZIP_CENTRAL_SIGNATURE) {
      throw new Error('zip 中央目录损坏，xlsx 文件可能不完整')
    }
    const flags = buffer.readUInt16LE(pointer + 8)
    const method = buffer.readUInt16LE(pointer + 10)
    const compressedSize = buffer.readUInt32LE(pointer + 20)
    const uncompressedSize = buffer.readUInt32LE(pointer + 24)
    const nameLength = buffer.readUInt16LE(pointer + 28)
    const extraLength = buffer.readUInt16LE(pointer + 30)
    const commentLength = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    // Every declared length is attacker-controlled: a central entry whose name /
    // extra field / comment would run past the file is corrupt, not "just short".
    if (pointer + 46 + nameLength + extraLength + commentLength > buffer.length) {
      throw new Error('zip 中央目录条目越界，xlsx 文件可能不完整')
    }
    if (flags & ZIP_FLAG_ENCRYPTED) {
      throw new Error('xlsx 已加密，请先在 Excel 里取消密码保护再读取')
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`xlsx 使用了不支持的压缩方式（method ${method}，仅支持 store/deflate）`)
    }
    if (compressedSize === ZIP64_MARKER_32 || uncompressedSize === ZIP64_MARKER_32 || localOffset === ZIP64_MARKER_32) {
      throw new Error('不支持 ZIP64 格式的 xlsx（工作簿过大），请另存为普通 xlsx 再读取')
    }
    const name = buffer.toString('utf8', pointer + 46, pointer + 46 + nameLength)
    if (name && !name.endsWith('/')) {
      // Two entries with the same name make "which file do I read" ambiguous
      // (the last one used to win silently). Excel never writes duplicates.
      if (entries.has(name)) {
        throw new Error(`xlsx 里有重复的压缩包条目「${name}」，文件可能损坏或被篡改`)
      }
      if (localOffset + 30 > buffer.length) {
        throw new Error(`zip 条目偏移越界：${name}（文件可能被截断）`)
      }
      entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset })
    }
    pointer += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/**
 * Read (and inflate) one zip entry. All limits are enforced on attacker-declared
 * numbers *before* inflating and on the actual output afterwards:
 * - the declared uncompressed size is checked even when it is 0 (0 used to skip
 *   the consistency check entirely);
 * - inflateRawSync gets `maxOutputLength`, so a lying header cannot expand past
 *   the per-entry cap;
 * - a compression ratio over the threshold rejects suspected zip bombs;
 * - the running total across entries is capped (context.uncompressed).
 */
function readZipEntry(buffer, entry, context) {
  const offset = entry.localOffset
  if (offset < 0 || offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== ZIP_LOCAL_SIGNATURE) {
    throw new Error(`zip 条目损坏：${entry.name}`)
  }
  const nameLength = buffer.readUInt16LE(offset + 26)
  const extraLength = buffer.readUInt16LE(offset + 28)
  const dataStart = offset + 30 + nameLength + extraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > buffer.length) throw new Error(`zip 条目被截断：${entry.name}`)
  if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
    throw new Error(`xlsx 条目过大：${entry.name}（声明 ${entry.uncompressedSize} 字节，上限 ${MAX_ENTRY_UNCOMPRESSED}）`)
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize > 0
    && entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO) {
    throw new Error(`xlsx 条目压缩比异常，疑似压缩炸弹：${entry.name}`)
  }
  const used = context?.uncompressed ?? 0
  const remaining = MAX_TOTAL_UNCOMPRESSED - used
  if (remaining <= 0) {
    throw new Error(`xlsx 解压后的内容过大（累计超过 ${MAX_TOTAL_UNCOMPRESSED} 字节上限）`)
  }
  const raw = buffer.subarray(dataStart, dataEnd)
  const charge = (size) => {
    if (size > remaining) {
      throw new Error(`xlsx 解压后的内容过大（累计超过 ${MAX_TOTAL_UNCOMPRESSED} 字节上限）`)
    }
    if (context) context.uncompressed = used + size
    return size
  }
  if (entry.method === 0) {
    if (entry.uncompressedSize !== raw.length) throw new Error(`zip 条目大小不一致：${entry.name}`)
    charge(raw.length)
    return raw
  }
  let inflated
  try {
    inflated = inflateRawSync(raw, { maxOutputLength: Math.min(MAX_ENTRY_UNCOMPRESSED, remaining) })
  } catch (error) {
    const message = error?.message ?? ''
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength|too large/i.test(message)) {
      throw new Error(`xlsx 条目解压后过大，疑似压缩炸弹：${entry.name}`)
    }
    throw new Error(`解压 xlsx 条目失败：${entry.name}（${message}）`)
  }
  // Declared 0 is not trusted (and used to skip this check): the real size is
  // still compared below through the ratio limit.
  if (entry.uncompressedSize !== 0 && inflated.length !== entry.uncompressedSize) {
    throw new Error(`zip 条目解压后大小不一致：${entry.name}`)
  }
  if (entry.uncompressedSize === 0 && entry.compressedSize > 0
    && inflated.length / entry.compressedSize > MAX_COMPRESSION_RATIO) {
    throw new Error(`xlsx 条目压缩比异常，疑似压缩炸弹：${entry.name}`)
  }
  charge(inflated.length)
  return inflated
}

function findZipEntry(entries, path) {
  const exact = entries.get(path)
  if (exact) return exact
  const wanted = path.toLowerCase()
  for (const entry of entries.values()) {
    if (entry.name.toLowerCase() === wanted) return entry
  }
  return null
}

// --------------------------------------------------------- xlsx sheet lookup

function resolveWorkbookTarget(target) {
  let targetPath = String(target ?? '').replace(/\\/g, '/').trim()
  if (!targetPath) return null
  if (targetPath.startsWith('/')) return targetPath.replace(/^\/+/, '')
  if (/^xl\//i.test(targetPath)) return targetPath
  const segments = ['xl']
  for (const segment of targetPath.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (segments.length > 1) segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

function sheetNumberFromName(name) {
  const match = /sheet(\d+)\.xml$/i.exec(name)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

function listWorksheetEntries(entries) {
  return [...entries.values()]
    .filter(entry => /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.name))
    .sort((left, right) => sheetNumberFromName(left.name) - sheetNumberFromName(right.name))
}

function fallbackSheetsFromEntries(entries) {
  return listWorksheetEntries(entries).map(entry => ({
    name: entry.name.split('/').pop().replace(/\.xml$/i, ''),
    path: entry.name,
  }))
}

function readWorkbookRelationships(buffer, entries, context) {
  const relationships = new Map()
  const relsEntry = findZipEntry(entries, 'xl/_rels/workbook.xml.rels')
  if (!relsEntry) return relationships
  const xml = readZipEntry(buffer, relsEntry, context).toString('utf8')
  for (const match of xml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
    const attributes = match[1]
    const id = readXmlAttribute(attributes, 'Id')
    const target = readXmlAttribute(attributes, 'Target')
    const targetMode = readXmlAttribute(attributes, 'TargetMode')
    if (!id || !target) continue
    if (targetMode && targetMode.toLowerCase() === 'external') continue
    relationships.set(id, { target, type: readXmlAttribute(attributes, 'Type') ?? '' })
  }
  return relationships
}

function readWorkbookSheets(buffer, entries, context) {
  const workbookEntry = findZipEntry(entries, 'xl/workbook.xml')
  if (!workbookEntry) {
    const fallback = fallbackSheetsFromEntries(entries)
    if (fallback.length === 0) throw new Error('不是有效的 xlsx 文件（缺少 xl/workbook.xml 且找不到工作表）')
    return fallback
  }
  const workbookXml = readZipEntry(buffer, workbookEntry, context).toString('utf8')
  const relationships = readWorkbookRelationships(buffer, entries, context)
  const sheets = []
  for (const match of workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const attributes = match[1]
    const name = readXmlAttribute(attributes, 'name')
    if (name === undefined) continue
    let relationshipId = readXmlAttribute(attributes, 'r:id')
    if (!relationshipId) {
      const namespaced = /(?:^|\s)([A-Za-z_][\w.-]*:id)\s*=\s*["']([^"']*)["']/.exec(attributes)
      relationshipId = namespaced ? namespaced[2] : undefined
    }
    const relationship = relationshipId ? relationships.get(relationshipId) : undefined
    let sheetPath = relationship ? resolveWorkbookTarget(relationship.target) : null
    if (sheetPath && !findZipEntry(entries, sheetPath)) sheetPath = null
    sheets.push({ name, path: sheetPath })
  }
  if (sheets.length === 0) {
    const fallback = fallbackSheetsFromEntries(entries)
    if (fallback.length === 0) throw new Error('xlsx 里找不到工作表')
    return fallback
  }
  const fallbackEntries = listWorksheetEntries(entries)
  sheets.forEach((sheet, index) => {
    if (sheet.path) return
    const candidate = `xl/worksheets/sheet${index + 1}.xml`
    if (findZipEntry(entries, candidate)) {
      sheet.path = candidate
      return
    }
    const remaining = fallbackEntries[index]
    if (remaining) sheet.path = remaining.name
  })
  return sheets
}

function readSharedStrings(buffer, entries, context) {
  const sharedEntry = findZipEntry(entries, 'xl/sharedStrings.xml')
  if (!sharedEntry) return []
  const xml = readZipEntry(buffer, sharedEntry, context).toString('utf8')
  const sharedStrings = []
  for (const match of xml.matchAll(/<si\b([^>]*?)(?:\/>|>([\s\S]*?)<\/si>)/g)) {
    sharedStrings.push(collectTextRuns(match[2] ?? ''))
  }
  return sharedStrings
}

// --------------------------------------------------------- worksheet parsing

function parseWorksheetXml(xml, sharedStrings) {
  const rows = []
  const merges = []
  let materializedCells = 0

  for (const rowMatch of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowAttributes = rowMatch[1]
    const rowBody = rowMatch[2] ?? ''
    const rowReference = /\br="(\d+)"/.exec(rowAttributes)
    const rowIndex = rowReference ? Number(rowReference[1]) - 1 : rows.length
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex > MAX_ROW_INDEX) continue
    // A declared row index drives `rows.length` directly, so it must be capped
    // before the sparse-row padding below can allocate the whole grid.
    if (rowIndex >= MAX_WORKSHEET_ROWS) {
      throw new Error(`工作表行数超过上限（第 ${rowIndex + 1} 行，上限 ${MAX_WORKSHEET_ROWS} 行）`)
    }
    const cells = []
    if (rowBody) {
      for (const cellMatch of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const cellAttributes = cellMatch[1]
        const cellBody = cellMatch[2] ?? ''
        if (!cellBody) continue // self-closing <c/>: no value at all
        const referenceMatch = /\br="([^"]*)"/.exec(cellAttributes)
        let columnIndex = cells.length
        if (referenceMatch) {
          const position = parseCellReference(referenceMatch[1])
          if (!position) continue
          columnIndex = position.column
        }
        if (columnIndex > MAX_COLUMN_INDEX) continue
        const typeMatch = /\bt="([^"]*)"/.exec(cellAttributes)
        const cellType = typeMatch ? typeMatch[1] : ''
        let value
        if (cellType === 'inlineStr') {
          value = collectTextRuns(cellBody)
        } else {
          const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cellBody)
          const rawValue = valueMatch ? decodeXmlText(valueMatch[1]) : ''
          if (cellType === 's') {
            const sharedIndex = Number(rawValue)
            value = Number.isInteger(sharedIndex) ? sharedStrings[sharedIndex] ?? '' : ''
          } else if (cellType === 'b') {
            value = rawValue === '1' || rawValue.toLowerCase() === 'true' ? 'TRUE' : 'FALSE'
          } else {
            value = rawValue
          }
        }
        while (cells.length < columnIndex) cells.push('')
        cells[columnIndex] = value
      }
    }
    while (rows.length < rowIndex) rows.push([])
    rows[rowIndex] = cells
    materializedCells += cells.length
    if (materializedCells > MAX_WORKSHEET_CELLS) {
      throw new Error(`工作表单元格过多（超过上限 ${MAX_WORKSHEET_CELLS} 个），疑似异常文件`)
    }
  }

  for (const match of xml.matchAll(/<mergeCell\b([^>]*?)\/?>/g)) {
    const reference = readXmlAttribute(match[1], 'ref')
    if (!reference) continue
    const range = parseCellRange(reference)
    if (!range) continue
    if (range.startRow === range.endRow && range.startCol === range.endCol) continue
    merges.push({ ref: reference, ...range })
  }

  return { rows, merges }
}

function fillMergedValues(rows, merges) {
  let filledCells = 0
  for (const merge of merges) {
    // A merge range declares its own extent; `A1:XFD1048576` would otherwise
    // loop about 1.7e10 times and push millions of empty rows/columns.
    if (merge.endRow >= MAX_WORKSHEET_ROWS) {
      throw new Error(`合并单元格区域过大（${merge.ref}：结束行 ${merge.endRow + 1}，上限 ${MAX_WORKSHEET_ROWS} 行）`)
    }
    const rowSpan = merge.endRow - merge.startRow + 1
    const columnSpan = merge.endCol - merge.startCol + 1
    const cellCount = rowSpan * columnSpan
    if (!Number.isSafeInteger(cellCount) || cellCount > MAX_MERGE_CELLS) {
      throw new Error(`合并单元格区域过大（${merge.ref} 约 ${cellCount} 个单元格，上限 ${MAX_MERGE_CELLS}）`)
    }
    filledCells += cellCount
    if (filledCells > MAX_WORKSHEET_CELLS) {
      throw new Error(`合并单元格展开后单元格过多（超过上限 ${MAX_WORKSHEET_CELLS} 个），疑似异常文件`)
    }
    const sourceRow = rows[merge.startRow]
    const value = sourceRow ? sourceRow[merge.startCol] : undefined
    if (value === undefined || value === null || value === '') continue
    for (let rowIndex = merge.startRow; rowIndex <= merge.endRow; rowIndex += 1) {
      while (rows.length <= rowIndex) rows.push([])
      const row = rows[rowIndex]
      while (row.length <= merge.endCol) row.push('')
      for (let columnIndex = merge.startCol; columnIndex <= merge.endCol; columnIndex += 1) {
        const current = row[columnIndex]
        if (current === undefined || current === null || current === '') row[columnIndex] = value
      }
    }
  }
}

/**
 * Read one worksheet of an .xlsx buffer.
 *
 * sheet: undefined = first sheet, string = sheet name (case-insensitive),
 *        number = 1-based sheet index.
 * fillMerged: when true (default) every blank cell of a merged range receives
 *        the top-left value; existing values are never overwritten.
 */
export function readXlsxSheet(buffer, options = {}) {
  const settings = options ?? {}
  const { sheet, fillMerged = true } = settings
  const data = toBuffer(buffer)
  const entries = readZipDirectory(data)
  const context = { uncompressed: 0 }
  const sheets = readWorkbookSheets(data, entries, context)
  const sheetNames = sheets.map(item => item.name)

  let sheetIndex = 0
  if (sheet !== undefined && sheet !== null) {
    if (typeof sheet === 'number') {
      if (!Number.isInteger(sheet) || sheet < 1) {
        throw new Error(`sheet 序号必须是 1 起的整数（收到 ${sheet}）`)
      }
      if (sheet > sheets.length) {
        throw new Error(`找不到第 ${sheet} 个工作表（共 ${sheets.length} 个：${sheetNames.join('、')}）`)
      }
      sheetIndex = sheet - 1
    } else if (typeof sheet === 'string') {
      const wanted = sheet.trim().toLowerCase()
      if (!wanted) throw new Error('sheet 参数不能是空字符串（省略时读取第一个工作表）')
      sheetIndex = sheets.findIndex(item => item.name.trim().toLowerCase() === wanted)
      if (sheetIndex < 0) throw new Error(`找不到名为「${sheet}」的工作表（可用：${sheetNames.join('、')}）`)
    } else {
      throw new TypeError('sheet 参数必须是工作表名（字符串）或 1 起的序号（数字）')
    }
  }

  const target = sheets[sheetIndex]
  if (!target || !target.path) throw new Error(`工作表「${target?.name ?? sheetIndex + 1}」缺少内容文件`)
  const sheetEntry = findZipEntry(entries, target.path)
  if (!sheetEntry) throw new Error(`xlsx 里找不到工作表「${target.name}」的内容文件（${target.path}）`)
  const sheetXml = readZipEntry(data, sheetEntry, context).toString('utf8')
  if (/<chartsheet\b/.test(sheetXml.slice(0, 4096))) {
    throw new Error(`工作表「${target.name}」是图表工作表，暂不支持读取`)
  }

  const sharedStrings = readSharedStrings(data, entries, context)
  const { rows, merges } = parseWorksheetXml(sheetXml, sharedStrings)
  if (fillMerged) fillMergedValues(rows, merges)

  return {
    rows,
    merges,
    sheetName: target.name,
    sheetNames,
    sheetIndex,
  }
}

// ---------------------------------------------------------- header detection

/**
 * Normalize one header cell for comparison: collapse all whitespace (including
 * the full-width space), trim, lowercase Latin letters; Chinese is kept as-is.
 */
export function normalizeHeaderCell(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function headerLookupKey(cell) {
  const trimmed = cell.replace(/[：:]+$/, '').trim()
  const withoutUnit = trimmed.replace(/\s*[（(【\[][^（）()【】\[\]]*[）)】\]]\s*$/, '').trim()
  return withoutUnit || trimmed
}

function scoreHeaderRow(normalizedCells, keyTag, customNames) {
  let score = 0
  let nonEmpty = 0
  let numeric = 0
  let totalLength = 0
  let maxLength = 0
  const distinct = new Set()

  for (const cell of normalizedCells) {
    if (!cell) continue
    nonEmpty += 1
    distinct.add(cell)
    totalLength += cell.length
    if (cell.length > maxLength) maxLength = cell.length
    if (NUMERIC_CELL_PATTERN.test(cell)) numeric += 1

    let cellScore = 0
    if (keyTag && cell === keyTag) cellScore += 12
    else if (keyTag.length >= 2 && cell.includes(keyTag)) cellScore += 6
    if (customNames.has(cell)) {
      cellScore += 6
    } else {
      for (const name of customNames) {
        if (name.length >= 2 && cell.includes(name)) {
          cellScore += 2
          break
        }
      }
    }

    const exactWeight = HEADER_KEYWORDS.get(cell) ?? HEADER_KEYWORDS.get(headerLookupKey(cell))
    if (exactWeight) {
      cellScore += exactWeight
    } else {
      let hits = 0
      for (const { pattern } of HEADER_KEYWORD_PATTERNS) {
        if (pattern.test(cell)) {
          hits += 1
          if (hits >= 2) break
        }
      }
      cellScore += Math.min(hits, 2)
    }
    if (cellScore > 20) cellScore = 20
    score += cellScore
  }

  // A filled merged title repeats one value across the row; scale the penalty
  // with the row width so a title like "BOM" cannot score like a real header.
  if (nonEmpty >= 3 && distinct.size === 1) score -= 4 * Math.min(nonEmpty, 8)
  if (maxLength >= 24) score -= 4
  else if (nonEmpty > 0 && totalLength / nonEmpty >= 14) score -= 2
  // Pure numeric rows are data (e.g. a serial column exported first).
  if (nonEmpty > 0 && numeric === nonEmpty) score -= 8
  else if (numeric >= 2 && numeric >= nonEmpty * 0.8) score -= 3
  return score
}

function headerResult(rows, index, score) {
  const cells = Array.isArray(rows[index]) ? rows[index] : []
  return {
    index,
    score,
    row: cells.map(cell => String(cell ?? '').trim()),
    normalized: cells.map(cell => normalizeHeaderCell(cell)),
  }
}

function findFirstNonEmptyRow(rows) {
  for (let index = 0; index < rows.length; index += 1) {
    const cells = Array.isArray(rows[index]) ? rows[index] : []
    if (cells.some(cell => normalizeHeaderCell(cell))) return index
  }
  return -1
}

/**
 * Find the most likely header row among the first `maxScanRows` rows.
 *
 * Scoring: known BOM words (handle/块名/序号/数量/材料/…), an exact keyTag hit
 * (+12) and customNames; title rows, long sentence rows and pure numeric rows
 * are penalised. Rows with fewer than two non-empty cells never win. When no
 * row looks like a header, the first non-empty row is returned (index -1 when
 * there is no non-empty row at all).
 */
export function detectHeaderRow(rows, options = {}) {
  const settings = options ?? {}
  const { keyTag = '', customNames = [], maxScanRows = 15 } = settings
  const list = Array.isArray(rows) ? rows : []
  const normalizedKeyTag = normalizeHeaderCell(keyTag)
  const customNameList = Array.isArray(customNames) ? customNames : customNames ? [customNames] : []
  const customNameSet = new Set(customNameList.map(name => normalizeHeaderCell(name)).filter(Boolean))
  const scanLimit = Number.isFinite(maxScanRows) && maxScanRows > 0 ? Math.floor(maxScanRows) : 15

  let best = null
  for (let index = 0; index < Math.min(list.length, scanLimit); index += 1) {
    const cells = Array.isArray(list[index]) ? list[index] : []
    const normalized = cells.map(cell => normalizeHeaderCell(cell))
    const nonEmpty = normalized.reduce((count, cell) => (cell ? count + 1 : count), 0)
    if (nonEmpty < 2) continue
    const score = scoreHeaderRow(normalized, normalizedKeyTag, customNameSet)
    if (!best || score > best.score) best = { index, score }
  }

  if (best && best.score > 0) return headerResult(list, best.index, best.score)
  const fallbackIndex = findFirstNonEmptyRow(list)
  if (fallbackIndex < 0) return { index: -1, score: 0, row: [], normalized: [] }
  return headerResult(list, fallbackIndex, 0)
}

/**
 * Validate a user-supplied 1-based `headerRow` against the parsed sheet and
 * return the 0-based row index (the equivalent of `rows.slice(headerRow - 1)`
 * done safely). A headerRow past the last row used to yield an empty table:
 * dryRun reported success and only the real write failed, so callers should
 * validate up front with this helper.
 */
export function resolveHeaderRow(headerRow, rows) {
  const rowCount = Array.isArray(rows) ? rows.length : Number(rows)
  if (!Number.isInteger(rowCount) || rowCount < 0) {
    throw new Error(`行数必须是 0 起的整数（收到 ${rows}）`)
  }
  if (headerRow === undefined || headerRow === null) return 0
  const value = Number(headerRow)
  if (!Number.isFinite(value)) throw new Error(`headerRow 不是有效数字（收到 ${headerRow}）`)
  const rounded = Math.trunc(value)
  if (rounded < 1) throw new Error(`headerRow 必须从 1 开始（收到 ${headerRow}）`)
  if (rounded > rowCount) {
    throw new Error(`headerRow 越界：指定第 ${rounded} 行，但工作表只有 ${rowCount} 行`)
  }
  return rounded - 1
}
