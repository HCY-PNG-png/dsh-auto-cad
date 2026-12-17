/**
 * v0.49.0 G3.5 — native ACAD_TABLE readback + D5 parameter evidence layer.
 * Offline: no AutoCAD, no worker process.
 *
 *  - Static gates: deliver-readback.lsp / cad-worker.ps1 stay ASCII-only, the
 *    append-only TABLE/TCELL/TABLECELLERR markers exist and the ENT/ATTR/
 *    SUMMARY contract is untouched; the worker op table is still 42 entries.
 *  - Real PowerShell parser: the actual Get-CadAnsiEncoding + Convert-Deliver-
 *    Readback* + ConvertFrom-DeliverReadbackDump functions are copied out of
 *    cad-worker.ps1 and fed synthetic dumps written in the ANSI encoding the
 *    worker uses (Windows only, same harness idea as test-plot-answers.mjs).
 *  - Host: normalizeDeliverDrawingFacts tables/tablesReported/tableReadErrors,
 *    deliverGearParameterAnalysis native 14-field parsing and paramSets, and
 *    the three-state gear.params rule through evaluateDeliverGear.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { __test } from '../index.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
let checks = 0
let failures = 0
function record(ok, label, detail = '') {
  checks += 1
  if (ok) {
    console.log(`ok - ${label}`)
  } else {
    failures += 1
    console.log(`FAIL - ${label}${detail ? ` ${detail}` : ''}`)
  }
}
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  record(ok, label, ok ? '' : `(expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}
function checkIncludes(label, actual, needle) {
  const text = String(actual ?? '')
  const ok = text.includes(needle)
  record(ok, label, ok ? '' : `(expected to include ${JSON.stringify(needle)}, got ${JSON.stringify(text.slice(0, 360))})`)
}
function checkNotIncludes(label, actual, needle) {
  const text = String(actual ?? '')
  const ok = !text.includes(needle)
  record(ok, label, ok ? '' : `(expected NOT to include ${JSON.stringify(needle)}, got ${JSON.stringify(text.slice(0, 360))})`)
}
function checkMatch(label, actual, pattern) {
  const text = String(actual ?? '')
  record(pattern.test(text), label, `(expected to match ${String(pattern)}, got ${JSON.stringify(text.slice(0, 360))})`)
}

// ---------------------------------------------------------------------------
// 1. Static gates
// ---------------------------------------------------------------------------
const lispBytes = readFileSync(path.join(root, 'deliver-readback.lsp'))
const lispText = lispBytes.toString('ascii')
const workerBytes = readFileSync(path.join(root, 'cad-worker.ps1'))
const workerText = workerBytes.toString('ascii')
const indexText = readFileSync(path.join(root, 'index.js'), 'utf8')

check('G3.5 static: deliver-readback.lsp is ASCII-only', lispBytes.length > 0 && lispBytes.every(byte => byte < 128), true)
check('G3.5 static: cad-worker.ps1 is ASCII-only', workerBytes.length > 0 && workerBytes.every(byte => byte < 128), true)

function extractLispForm(text, marker) {
  const start = text.indexOf(marker)
  if (start < 0) return ''
  let depth = 0
  let inString = false
  let escaped = false
  let inComment = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inComment) { if (ch === '\n') inComment = false; continue }
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === ';') { inComment = true; continue }
    if (ch === '"') { inString = true; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') { depth -= 1; if (depth === 0) return text.slice(start, i + 1) }
  }
  return ''
}
function extractWorkerFunction(name) {
  const lines = workerText.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^function ${name} \\{`).test(line))
  if (start < 0) throw new Error(`function ${name} not found in cad-worker.ps1`)
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index] === '}') return lines.slice(start, index + 1).join('\n')
  }
  throw new Error(`function ${name} has no closing brace`)
}

const fullFn = extractLispForm(lispText, '(defun dsh-rb-full-p ')
const emitFn = extractLispForm(lispText, '(defun dsh-rb-emit-aux ')
const acadTableFn = extractLispForm(lispText, '(defun dsh-rb-write-acadtable ')
const tableSafeFn = extractLispForm(lispText, '(defun dsh-rb-table-safe ')
const walkFn = extractLispForm(lispText, '(defun dsh-rb-walk ')
const scrubFn = extractLispForm(lispText, '(defun dsh-rb-text ')
checkTrue('G3.5 LISP: dsh-rb-text scrubs tab/CR/LF to spaces for every cell text, message and readError',
  scrubFn.includes('(chr 9)') && scrubFn.includes('(chr 10)') && scrubFn.includes('(chr 13)')
  && acadTableFn.includes('(dsh-rb-text val)') && acadTableFn.includes('(dsh-rb-text msg)') && acadTableFn.includes('(dsh-rb-text rerr)'))
checkTrue('G3.5 LISP: shared budget helper adds ENT + auxiliary rows against dsh-rb-row-limit',
  fullFn.includes('(>= (+ *dsh-rb-count* *dsh-rb-aux-count*) dsh-rb-row-limit)'))
checkTrue('G3.5 LISP: aux emitter writes one line, bumps only *dsh-rb-aux-count* and marks truncated when full',
  emitFn.includes("(write-line line *dsh-rb-f*)")
  && emitFn.includes('(setq *dsh-rb-aux-count* (1+ *dsh-rb-aux-count*))')
  && emitFn.includes('(setq *dsh-rb-truncated* T)')
  && !emitFn.includes('*dsh-rb-count*')
  && !emitFn.includes('*dsh-rb-attr-count*'))
checkTrue('G3.5 LISP: ACAD_TABLE writer exists and reads Rows/Columns + every cell via ActiveX GetText',
  acadTableFn.length > 0
  && acadTableFn.includes("'vla-get-Rows")
  && acadTableFn.includes("'vla-get-Columns")
  && acadTableFn.includes("'vla-gettext")
  && acadTableFn.includes('vl-catch-all-apply')
  && acadTableFn.includes('vl-catch-all-error-p')
  && acadTableFn.includes('vl-catch-all-error-message'))
checkTrue('G3.5 LISP: GetText failure writes TABLECELLERR with the message instead of an empty TCELL',
  acadTableFn.includes('"TABLECELLERR"')
  && acadTableFn.includes('(dsh-rb-text msg)')
  && acadTableFn.includes('(if (= rerr "")')
  && acadTableFn.includes('"TCELL"')
  && acadTableFn.includes('"TABLE"')
  && acadTableFn.includes('(dsh-rb-text val)')
  && acadTableFn.includes('(dsh-rb-text rerr)'))
checkTrue('G3.5 LISP: TABLE/TCELL/TABLECELLERR rows never touch ENT/ATTR counters or SPACE rowCount',
  !acadTableFn.includes('*dsh-rb-count*')
  && !tableSafeFn.includes('*dsh-rb-count*')
  && !acadTableFn.includes('*dsh-rb-attr-count*')
  && !tableSafeFn.includes('*dsh-rb-attr-count*'))
checkTrue('G3.5 LISP: table writer is budget-bounded before TABLE and before every cell; truncation is flagged',
  acadTableFn.includes('(if (dsh-rb-full-p)') && acadTableFn.includes('(setq cut T)')
  && acadTableFn.split('(dsh-rb-full-p)').length - 1 >= 3
  && acadTableFn.includes('(if cut (setq *dsh-rb-truncated* T))')
  && acadTableFn.includes('(dsh-rb-emit-aux'))
checkTrue('G3.5 LISP: one table cannot abort the container walk; failure still yields a TABLE/truncated marker',
  tableSafeFn.includes("(vl-catch-all-apply 'dsh-rb-write-acadtable")
  && tableSafeFn.includes('*dsh-rb-table-row-written*')
  && tableSafeFn.includes('(setq *dsh-rb-truncated* T)'))
checkTrue('G3.5 LISP: walk calls the table helper only for ACAD_TABLE and uses the shared budget',
  walkFn.includes('(if (dsh-rb-full-p)') && !walkFn.includes('dsh-rb-row-limit')
  && walkFn.includes('(if (= typ "ACAD_TABLE")')
  && walkFn.includes('(dsh-rb-table-safe en (dsh-rb-text (cdr (assoc 5 ed))) kind (dsh-rb-text name))')
  && walkFn.includes('(if (= typ "INSERT")'))
checkTrue('G3.5 LISP: existing ENT/ATTR/LAYER/DIMSTYLE/SECTIONERR/SPACE writers are preserved',
  lispText.includes('(defun dsh-rb-write-ent ')
  && lispText.includes('(defun dsh-rb-write-attrs ')
  && lispText.includes('(defun dsh-rb-write-tables ')
  && lispText.includes('tblnext "LAYER"') && lispText.includes('tblnext "DIMSTYLE"')
  && lispText.includes('"ENT" (chr 9)') && lispText.includes('"ATTR" (chr 9)')
  && lispText.includes('"SPACE" (chr 9)') && lispText.includes('"SECTIONERR" (chr 9)')
  && lispText.includes('(vla-get-ModelSpace doc)') && lispText.includes('(vla-get-Block lay)') && lispText.includes('(vla-get-Blocks doc)'))
const summaryCall = lispText.slice(lispText.indexOf('"SUMMARY" (chr 9) (itoa *dsh-rb-count*)'))
checkTrue('G3.5 LISP: SUMMARY keeps its 4 original columns (ENT, skipped, truncated, ATTR) and excludes aux counts',
  lispText.includes('"SUMMARY" (chr 9) (itoa *dsh-rb-count*) (chr 9) (itoa *dsh-rb-skipped*) (chr 9)')
  && summaryCall.includes('(if *dsh-rb-truncated* "1" "0") (chr 9) (itoa *dsh-rb-attr-count*)')
  && !summaryCall.slice(0, 500).includes('aux-count'))
const countIncrements = lispText.match(/\(setq \*dsh-rb-count\* \(1\+ \*dsh-rb-count\*\)\)/g) ?? []
const attrIncrements = lispText.match(/\(setq \*dsh-rb-attr-count\* \(1\+ \*dsh-rb-attr-count\*\)\)/g) ?? []
check('G3.5 LISP: only dsh-rb-write-ent bumps the ENT count and only dsh-rb-write-attrs bumps the ATTR count',
  `${countIncrements.length}|${attrIncrements.length}|${lispText.includes('*dsh-rb-aux-count* 0')}`,
  '1|1|true')

const parserFn = extractWorkerFunction('ConvertFrom-DeliverReadbackDump')
const opReadbackFn = extractWorkerFunction('Op-DeliverReadback')
checkTrue('G3.5 worker: parser switches on TABLE/TCELL/TABLECELLERR and tracks internal per-table cells',
  /'TABLE'\s*\{/.test(parserFn) && /'TCELL'\s*\{/.test(parserFn) && /'TABLECELLERR'\s*\{/.test(parserFn)
  && parserFn.includes('_cells') && parserFn.includes('_cellErrors') && parserFn.includes('_errorCount'))
checkTrue('G3.5 worker: parser reports missing/duplicate/out-of-range/orphan/cell-read errors with handle+row+col messages',
  parserFn.includes('missing TCELL') && parserFn.includes('duplicate TCELL')
  && parserFn.includes('cell outside declared rows x columns')
  && parserFn.includes('TCELL without TABLE row') && parserFn.includes('(no TABLE row)'))
checkTrue('G3.5 worker: parser returns tables/tableReadErrors/tablesComplete alongside the old keys',
  parserFn.includes('tables        = $finishedTables.ToArray()')
  && parserFn.includes('tableReadErrors = $tableReadErrors.ToArray()')
  && parserFn.includes('tablesComplete = $tablesComplete')
  && parserFn.includes('pendingAttributes = $pendingAttributes')
  && parserFn.includes('entRows       = $entRows')
  && parserFn.includes('attrRows      = $attrRows'))
checkTrue('G3.5 worker: Op-DeliverReadback gates complete on tablesComplete and adds tables/counts without changing schema/counts',
  opReadbackFn.includes('($dump.tablesComplete -eq $true)')
  && opReadbackFn.includes('tables         = @($dump.tables).Count')
  && opReadbackFn.includes('tables            = @($dump.tables)')
  && opReadbackFn.includes('tableReadErrors   = @($dump.tableReadErrors)')
  && opReadbackFn.includes("schema            = 'deliver-readback-1'")
  && opReadbackFn.includes('modelEntities  = [int]$modelSections[0].rowCount')
  && opReadbackFn.includes('attributes     = [int]$dump.summary.attrCount'))
const dispatchBody = /function Invoke-CadRequest[\s\S]*?\n\}/.exec(workerText)?.[0] ?? ''
const dispatchCases = [...dispatchBody.matchAll(/^\s+'([a-z_]+)'\s*\{\s*\$data\s*=\s*(Op-[A-Za-z]+)/gm)]
check('G3.5 worker: dispatch table still has exactly 42 ops and deliver_readback remains read-only',
  `${dispatchCases.length}|${dispatchCases.some(match => match[1] === 'deliver_readback')}|${/function ReadOnlyOps|ReadOnlyOps\s*=\s*@\([\s\S]*?'deliver_readback'[\s\S]*?\)/.test(workerText)}`,
  '42|true|true')
checkTrue('G3.5 host: normalize + native table parser + readable/complete evidence hooks exist',
  indexText.includes('function normalizeDeliverTable(')
  && indexText.includes('tablesReported: hasTablesField')
  && indexText.includes('function deliverTablesReported(')
  && indexText.includes('function deliverGearParseNativeFields(')
  && indexText.includes('function deliverGearNativeTableReadable(')
  && indexText.includes("const nativeTables = parameterAnalysis.tables.filter(table => table.native === true && (table.type ?? 'gear') === 'gear')")
  && indexText.includes('原生 TABLE handle '))

// ---------------------------------------------------------------------------
// 2. Real PowerShell parser harness (synthetic dumps)
// ---------------------------------------------------------------------------
const T = '\t'
const line = (...cols) => cols.join(T)
function entLine(type, handle, overrides = {}) {
  const fields = Array(31).fill('')
  fields[0] = 'ENT'; fields[1] = type; fields[2] = handle; fields[3] = '0'; fields[4] = '256'
  fields[5] = 'Continuous'; fields[6] = '0'; fields[16] = overrides.text ?? ''; fields[17] = '4'; fields[18] = '0'
  fields[19] = overrides.closed ?? ''; fields[20] = overrides.vertexCount ?? ''; fields[22] = overrides.points ?? ''
  fields[23] = overrides.blockName ?? ''; fields[28] = 'Standard'; fields[29] = overrides.effectiveName ?? ''
  return fields.join(T)
}
const attrLine = (tag, handle, parent, value) => line('ATTR', tag, handle, parent, '0', value, '0', '3.5', '0', '0', '0', 'Standard', '')
const spaceLine = (kind, name, handle, declared) => line('SPACE', kind, name, handle, String(declared))
const tableLine = (handle, kind, name, rows, cols, readError = '') => line('TABLE', handle, kind, name, String(rows), String(cols), readError)
const cellLine = (handle, r, c, text) => line('TCELL', handle, String(r), String(c), text)
const cellErrLine = (handle, r, c, message) => line('TABLECELLERR', handle, String(r), String(c), message)
const summaryLine = (entCount, skipped, truncated, attrCount) => line('SUMMARY', String(entCount), String(skipped), truncated ? '1' : '0', String(attrCount))
const layerLine = 'LAYER\t0\t7\tContinuous\t-3\t0\t1'
const dimStyleLine = 'DIMSTYLE\tStandard\t11\t40=3.5\t180=0\t'

const straightDumpCells = [
  ['齿轮参数表', '', ''],
  ['参数', '符号', '数值'],
  ['法向模数', 'mn', '2'],
  ['齿数', 'z', '20'],
  ['法向压力角', 'alpha_n', '20'],
  ['螺旋角', 'beta', '0'],
  ['变位系数', 'x', '0'],
  ['齿顶圆直径', 'da', '44'],
  ['分度圆直径', 'd', '40'],
  ['齿根圆直径', 'df', '35'],
  ['公法线长度', 'Wk', '15.3209'],
  ['跨齿数', 'k', '3'],
]
const dumpCells = (handle, cells, skip = []) => cells
  .flatMap((row, r) => row.map((text, c) => ({ r, c, text })))
  .filter(item => !skip.some(([r, c]) => r === item.r && c === item.c))
  .map(item => cellLine(handle, item.r, item.c, item.text))

const parserCases = [
  {
    id: 'old-dump',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('TEXT', '20', { text: '技术要求' }),
      attrLine('TAG', '21', '23', 'val'),
      layerLine,
      dimStyleLine,
      summaryLine(1, 0, false, 1),
    ],
  },
  {
    id: 'complete-table',
    lines: [
      spaceLine('model', 'Model', '1F', 2),
      entLine('ACAD_TABLE', '2B'),
      entLine('INSERT', '23', { blockName: 'TITLE' }),
      attrLine('TAG', '24', '23', 'val'),
      tableLine('2B', 'model', 'Model', 3, 3),
      cellLine('2B', 0, 0, '齿轮参数表'), cellLine('2B', 0, 1, ''), cellLine('2B', 0, 2, ''),
      cellLine('2B', 1, 0, '参数'), cellLine('2B', 1, 1, '符号'), cellLine('2B', 1, 2, '数值'),
      cellLine('2B', 2, 0, '法向模数'), cellLine('2B', 2, 1, 'mn'), cellLine('2B', 2, 2, '2'),
      summaryLine(2, 0, false, 1),
    ],
  },
  {
    id: 'multi-container',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', 'AAA1'),
      tableLine('AAA1', 'model', 'Model', 1, 1),
      cellLine('AAA1', 0, 0, 'A'),
      spaceLine('layout', '布局1', 'P1F', 1),
      entLine('ACAD_TABLE', 'BBB2'),
      tableLine('BBB2', 'layout', '布局1', 2, 1),
      cellLine('BBB2', 0, 0, '右旋'), cellLine('BBB2', 1, 0, '左旋'),
      spaceLine('block', 'GEAR_TAG', 'B1F', 2),
      entLine('ACAD_TABLE', 'CCC3'), entLine('ACAD_TABLE', 'EMPTY'),
      tableLine('CCC3', 'block', 'GEAR_TAG', 1, 2),
      cellLine('CCC3', 0, 0, '齿轮参数表'), cellLine('CCC3', 0, 1, ''),
      tableLine('EMPTY', 'block', 'GEAR_TAG', 0, 0),
      summaryLine(3, 0, false, 0),
    ],
  },
  {
    id: 'missing-cell',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      tableLine('2B', 'model', 'Model', 3, 3),
      ...dumpCells('2B', straightDumpCells, [[2, 1]]),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'gettext-error',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      tableLine('2B', 'model', 'Model', 2, 2),
      cellLine('2B', 0, 0, 'A'), cellLine('2B', 0, 1, 'B'), cellLine('2B', 1, 0, 'C'),
      cellErrLine('2B', 1, 1, 'GetText failed: cell locked'),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'table-readerror',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      tableLine('2B', 'model', 'Model', 0, 0, 'GetText failed: table object has no rows'),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'range-dup-missing',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      tableLine('2B', 'model', 'Model', 2, 2),
      cellLine('2B', 0, 0, 'A'), cellLine('2B', 0, 0, 'B'), cellLine('2B', 0, 1, 'C'), cellLine('2B', 1, 0, 'D'),
      cellLine('2B', 2, 0, 'E'),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'orphans',
    lines: [
      spaceLine('model', 'Model', '1F', 2),
      entLine('ACAD_TABLE', 'OK'), entLine('ACAD_TABLE', 'ZZ'),
      tableLine('OK', 'model', 'Model', 1, 1),
      cellLine('OK', 0, 0, 'ok'),
      cellLine('ZZ', 0, 0, 'orphan'),
      cellErrLine('YY', 0, 0, 'Boom'),
      summaryLine(2, 0, false, 0),
    ],
  },
  {
    id: 'extra-tab-cell',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', 'T1'),
      tableLine('T1', 'model', 'Model', 1, 1),
      line('TCELL', 'T1', '0', '0', 'A', 'B'),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'extra-tab-cellerr',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', 'T1'),
      tableLine('T1', 'model', 'Model', 1, 2),
      cellLine('T1', 0, 0, 'hello'),
      line('TABLECELLERR', 'T1', '0', '1', 'GetText', 'failed', 'x'),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'malformed-table-fields',
    lines: [spaceLine('model', 'Model', '1F', 1), 'TABLE\tBAD\tmodel', summaryLine(1, 0, false, 0)],
  },
  {
    id: 'malformed-table-rows',
    lines: [spaceLine('model', 'Model', '1F', 1), 'TABLE\tBAD\tmodel\tModel\tabc\t3\t', summaryLine(1, 0, false, 0)],
  },
  {
    id: 'duplicate-table',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      tableLine('DUP', 'model', 'Model', 1, 1), tableLine('DUP', 'model', 'Model', 1, 1),
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'malformed-tcell',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', 'T1'),
      tableLine('T1', 'model', 'Model', 1, 1),
      'TCELL\tT1\t0', 'TCELL\tT1\tx\t0\tA', 'TCELL\tT1\t-1\t0\tA',
      summaryLine(1, 0, false, 0),
    ],
  },
  {
    id: 'truncated-partial',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      tableLine('2B', 'model', 'Model', 2, 2),
      cellLine('2B', 0, 0, '齿轮参数表'), cellLine('2B', 0, 1, ''),
      summaryLine(1, 0, true, 0),
    ],
  },
  {
    id: 'truncated-before-table',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', '2B'),
      summaryLine(1, 0, true, 0),
    ],
  },
  {
    id: 'oversized-table',
    lines: [
      spaceLine('model', 'Model', '1F', 1),
      entLine('ACAD_TABLE', 'BIG'),
      tableLine('BIG', 'model', 'Model', 100000, 100000),
      summaryLine(1, 0, false, 0),
    ],
  },
]

const parsedByShell = {}
if (process.platform !== 'win32') {
  console.log('SKIP - the real PowerShell parser harness requires Windows')
} else {
  const functionNames = ['Get-CadAnsiEncoding', 'Convert-DeliverReadbackInt', 'Convert-DeliverReadbackDouble', 'Convert-DeliverReadbackScalar', 'Convert-DeliverReadbackEntity', 'ConvertFrom-DeliverReadbackDump']
  const functionSources = functionNames.map(extractWorkerFunction)
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-g3-readback-'))
  const harnessPath = path.join(tempDir, 'readback-harness.ps1')
  const casesPath = path.join(tempDir, 'readback-cases.json')
  const outPath = path.join(tempDir, 'readback-results.json')
  writeFileSync(casesPath, `\uFEFF${JSON.stringify(parserCases)}`, 'utf8')
  const quote = value => `'${value.replace(/'/g, "''")}'`
  const harness = [
    ...functionSources,
    '',
    '$script:AnsiEncoding = Get-CadAnsiEncoding',
    // The synthetic dumps contain Chinese table text and simulate the zh-CN
    // AutoCAD/Windows host (ACP 936). GitHub's windows-latest runner is en-US
    // (ACP 1252): writing these fixtures through the host ACP turns every CJK
    // character into "?" and fails parser assertions for a reason unrelated to
    // the parser. Keep the real Get-CadAnsiEncoding call, but fall back to
    // CP936 for the synthetic fixtures when the host ACP cannot represent them.
    "$probeText = '齿轮参数表 右旋 左旋 法向模数 布局1'",
    'if ($script:AnsiEncoding.GetString($script:AnsiEncoding.GetBytes($probeText)) -ne $probeText) { $script:AnsiEncoding = [System.Text.Encoding]::GetEncoding(936) }',
    `$loadedCases = Get-Content -LiteralPath ${quote(casesPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
    // Windows PowerShell 5.1 returns a top-level JSON array as one object[]; the
    // ForEach-Object hop enumerates it in both 5.1 and 7 (no nested array).
    '$cases = @($loadedCases | ForEach-Object { $_ })',
    '$all = New-Object System.Collections.Generic.List[object]',
    'foreach ($case in $cases) {',
    "    $entry = [ordered]@{ id = [string]$case.id; ok = $true; error = ''; result = $null }",
    "    $dumpPath = Join-Path $env:TEMP ('dsh-g3-rb-' + [guid]::NewGuid().ToString('N') + '.txt')",
    '    try {',
    '        $lines = New-Object System.Collections.Generic.List[string]',
    '        foreach ($item in @($case.lines)) { $lines.Add([string]$item) }',
    '        [System.IO.File]::WriteAllLines($dumpPath, $lines.ToArray(), $script:AnsiEncoding)',
    '        $entry.result = ConvertFrom-DeliverReadbackDump -Path $dumpPath',
    '    } catch {',
    '        $entry.ok = $false',
    '        $entry.error = [string]$_.Exception.Message',
    '    } finally {',
    '        if (Test-Path -LiteralPath $dumpPath) { Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue }',
    '    }',
    '    $all.Add($entry)',
    '}',
    '$json = ConvertTo-Json -InputObject $all.ToArray() -Depth 16 -Compress',
    `[System.IO.File]::WriteAllText(${quote(outPath)}, $json, (New-Object System.Text.UTF8Encoding($false)))`,
  ].join('\n')
  writeFileSync(harnessPath, `\uFEFF${harness}`, 'utf8')
  const shells = process.env.DSH_AUTO_CAD_SHELL === 'powershell' ? ['powershell.exe'] : ['pwsh.exe', 'powershell.exe']
  try {
    for (const shell of shells) {
      const run = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harnessPath], {
        encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
      })
      if (run.error && run.error.code === 'ENOENT') {
        console.log(`skip - PowerShell not installed: ${shell}`)
        continue
      }
      if (run.error || run.status !== 0) {
        record(false, `[${shell}] parser harness exits 0`, `(status ${run.status}; ${String(run.error?.message ?? run.stderr ?? run.stdout ?? '').slice(0, 400)})`)
        continue
      }
      try {
        parsedByShell[shell] = JSON.parse(readFileSync(outPath, 'utf8'))
        record(true, `[${shell}] real ConvertFrom-DeliverReadbackDump runs on ${parserCases.length} synthetic dumps`, true)
      } catch (error) {
        record(false, `[${shell}] parser harness result is valid JSON`, `(${error.message})`)
      }
    }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
  }
}
if (process.platform === 'win32') {
  check('G3.5 parser harness ran on at least one real PowerShell', Object.keys(parsedByShell).length > 0, true)
} else {
  console.log('SKIP - real PowerShell parser checks (non-Windows host); host normalize/D5 checks still ran')
}

for (const [shell, resultList] of Object.entries(parsedByShell)) {
  const byId = new Map(resultList.map(entry => [entry.id, entry]))
  const parsedCase = (id, expectOk = true) => {
    const entry = byId.get(id)
    record(Boolean(entry) && entry.ok === expectOk, `[${shell}] ${id}: parse ok=${expectOk}`, `(got ${JSON.stringify(entry && { ok: entry.ok, error: String(entry.error || '').slice(0, 200) })})`)
    return entry && entry.ok === expectOk ? entry : null
  }
  const errorText = (entry, id) => {
    const t = entry?.result
    return t ? `${(t.tableReadErrors ?? []).join(' | ')} ;; summary=${JSON.stringify(t.summary)} ;; tables=${JSON.stringify((t.tables ?? []).map(x => ({ h: x.handle, c: x.complete, e: x.readError })))}` : ''
  }

  // old dump, no TABLE rows
  {
    const entry = parsedCase('old-dump')
    const r = entry?.result
    if (r) {
      check(`[${shell}] old dump: tables=[], tableReadErrors=[], tablesComplete=true`,
        `${JSON.stringify(r.tables)}|${JSON.stringify(r.tableReadErrors)}|${r.tablesComplete}`, '[]|[]|true')
      check(`[${shell}] old dump: ENT/ATTR/layer/dimstyle/summary counts unchanged`,
        `${r.entRows}|${r.attrRows}|${r.sections.length}|${r.sections[0].rowCount}|${r.sections[0].entities.length}|${r.layers.length}|${r.dimStyles.length}|${r.summary.attrCount}`,
        '1|1|1|1|1|1|1|1')
    }
  }
  // complete model table with empty cells, Chinese text, ENT/ATTR counts not polluted
  {
    const entry = parsedCase('complete-table')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      check(`[${shell}] complete table: fields + 3x3 cells in row/col order (empty cells kept as "")`,
        JSON.stringify({ handle: t.handle, kind: t.containerKind, name: t.containerName, rows: t.rows, cols: t.columns, readError: t.readError, complete: t.complete, cells: t.cells }),
        JSON.stringify({ handle: '2B', kind: 'model', name: 'Model', rows: 3, cols: 3, readError: '', complete: true, cells: [['齿轮参数表', '', ''], ['参数', '符号', '数值'], ['法向模数', 'mn', '2']] }))
      check(`[${shell}] complete table: table aux rows do not change ENT/ATTR counts or section rowCount`,
        `${r.entRows}|${r.attrRows}|${r.sections[0].rowCount}|${r.sections[0].entities.length}|${r.sections[0].declaredCount}|${r.summary.attrCount}|${r.summary.entCount}`,
        '2|1|2|2|2|1|2')
      check(`[${shell}] complete table: tablesComplete=true and no tableReadErrors`,
        `${r.tablesComplete}|${r.tableReadErrors.length}`, 'true|0')
    }
  }
  // model + layout + block + empty table; single-row/single-col nested arrays stay nested
  {
    const entry = parsedCase('multi-container')
    const r = entry?.result
    if (r) {
      check(`[${shell}] multi-container: every ACAD_TABLE in model/layout/block is reported in order with its container`,
        JSON.stringify((r.tables ?? []).map(t => [t.handle, t.containerKind, t.containerName, t.rows, t.columns, t.complete])),
        JSON.stringify([['AAA1', 'model', 'Model', 1, 1, true], ['BBB2', 'layout', '布局1', 2, 1, true], ['CCC3', 'block', 'GEAR_TAG', 1, 2, true], ['EMPTY', 'block', 'GEAR_TAG', 0, 0, true]]))
      check(`[${shell}] multi-container: 1x1 / 2x1 / 1x2 cells stay nested arrays`,
        JSON.stringify((r.tables ?? []).slice(0, 3).map(t => t.cells)),
        JSON.stringify([[['A']], [['右旋'], ['左旋']], [['齿轮参数表', '']]]))
      check(`[${shell}] multi-container: 0x0 empty table has [] cells and stays complete; tablesComplete=true`,
        `${JSON.stringify(r.tables?.[3]?.cells)}|${r.tables?.[3]?.complete}|${r.tablesComplete}|${r.tableReadErrors.length}`, '[]|true|true|0')
    }
  }
  // missing cell
  {
    const entry = parsedCase('missing-cell')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] missing cell: complete=false, readError non-empty, missing cell stays "" and other cells remain`,
        `${t.complete}|${String(t.readError ?? '').length > 0}|${t.cells?.[2]?.[1] === ''}|${t.cells?.[2]?.[2] === '2'}|${t.cells?.[2]?.[0] === '法向模数'}|${r.tablesComplete}`,
        'false|true|true|true|true|false')
      checkIncludes(`[${shell}] missing cell: tableReadErrors locates handle 2B row 2 col 1 missing TCELL`, errors, 'handle 2B row 2 col 1: missing TCELL')
      checkIncludes(`[${shell}] missing cell: bounded summary says missing 1 of 9 cells`, errors, 'handle 2B: missing 1 of 9 cells')
      check(`[${shell}] missing cell: every tableReadErrors item is a string`, (r.tableReadErrors ?? []).every(item => typeof item === 'string'), true)
    }
  }
  // GetText failure
  {
    const entry = parsedCase('gettext-error')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] TABLECELLERR: failed cell stays "" but table is incomplete with a synthesized readError`,
        `${t.cells?.[1]?.[1] === ''}|${t.complete}|${String(t.readError ?? '').length > 0}|${r.tablesComplete}`, 'true|false|true|false')
      checkIncludes(`[${shell}] TABLECELLERR: message is kept with handle row col`, errors, 'handle 2B row 1 col 1: GetText failed: cell locked')
      checkNotIncludes(`[${shell}] TABLECELLERR: the failed cell is not double-reported as missing TCELL`, errors, 'missing TCELL')
    }
  }
  // TABLE-level readError
  {
    const entry = parsedCase('table-readerror')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] TABLE readError: kept verbatim, complete=false, reported in tableReadErrors, tablesComplete=false`,
        `${t.readError}|${t.complete}|${r.tablesComplete}`, 'GetText failed: table object has no rows|false|false')
      checkIncludes(`[${shell}] TABLE readError: tableReadErrors contains handle + message`, errors, 'handle 2B: GetText failed: table object has no rows')
    }
  }
  // duplicate + out-of-range + missing in one table
  {
    const entry = parsedCase('range-dup-missing')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] duplicate/out-of-range: first value kept, bad rows not stored, missing cell "", complete=false`,
        `${JSON.stringify(t.cells)}|${t.complete}|${r.tablesComplete}`, JSON.stringify([['A', 'C'], ['D', '']]) + '|false|false')
      checkIncludes(`[${shell}] duplicate TCELL is reported with handle row col`, errors, 'handle 2B row 0 col 0: duplicate TCELL')
      checkIncludes(`[${shell}] out-of-range TCELL is reported with handle row col`, errors, 'handle 2B row 2 col 0: cell outside declared rows x columns')
      checkIncludes(`[${shell}] remaining missing cell is still reported`, errors, 'handle 2B row 1 col 1: missing TCELL')
      checkIncludes(`[${shell}] missing summary counts only the truly missing cell`, errors, 'handle 2B: missing 1 of 4 cells')
    }
  }
  // orphan TCELL / TABLECELLERR rows do not invent tables
  {
    const entry = parsedCase('orphans')
    const r = entry?.result
    if (r) {
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] orphan rows: only the declared table exists and it stays complete; tablesComplete=false`,
        `${r.tables?.length}|${r.tables?.[0]?.handle}|${r.tables?.[0]?.complete}|${JSON.stringify(r.tables?.[0]?.cells)}|${r.tablesComplete}`,
        '1|OK|true|[["ok"]]|false')
      checkIncludes(`[${shell}] orphan TCELL names its handle and row/col`, errors, 'handle ZZ row 0 col 0: TCELL without TABLE row')
      checkIncludes(`[${shell}] orphan TABLECELLERR keeps its message next to the unknown handle`, errors, 'handle YY row 0 col 0: Boom (no TABLE row)')
    }
  }
  // extra tab columns in TCELL text are re-joined with spaces
  {
    const entry = parsedCase('extra-tab-cell')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      check(`[${shell}] TCELL extra tab columns: joined with a space, table complete`, `${JSON.stringify(t.cells)}|${t.complete}|${r.tablesComplete}`, '[["A B"]]|true|true')
    }
  }
  // extra tab columns in TABLECELLERR message are re-joined with spaces
  {
    const entry = parsedCase('extra-tab-cellerr')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] TABLECELLERR extra tab columns: message joined with spaces, table incomplete`, `${JSON.stringify(t.cells)}|${t.complete}|${r.tablesComplete}`, '[["hello",""]]|false|false')
      checkIncludes(`[${shell}] TABLECELLERR joined message keeps handle row col`, errors, 'handle T1 row 0 col 1: GetText failed x')
    }
  }
  // malformed / duplicate TABLE rows throw
  {
    const entry = parsedCase('malformed-table-fields', false)
    if (entry) checkMatch(`[${shell}] malformed TABLE row (3 fields) throws a clear error`, entry.error, /malformed TABLE row/)
  }
  {
    const entry = parsedCase('malformed-table-rows', false)
    if (entry) checkMatch(`[${shell}] malformed TABLE rows/columns throws a clear error`, entry.error, /malformed TABLE row/)
  }
  {
    const entry = parsedCase('duplicate-table', false)
    if (entry) checkMatch(`[${shell}] duplicate TABLE handle throws a clear error`, entry.error, /duplicate TABLE row/)
  }
  // malformed TCELL rows are recorded per table instead of silently ignored or thrown
  {
    const entry = parsedCase('malformed-tcell')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = r.tableReadErrors ?? []
      check(`[${shell}] malformed TCELL rows: parse does not throw; table becomes incomplete with an error message`,
        `${t.complete}|${r.tablesComplete}|${errors.some(item => /malformed TCELL row/.test(item))}|${t.cells?.[0]?.[0] === ''}`, 'false|false|true|true')
      check(`[${shell}] malformed TCELL rows: each error carries handle + the raw row/col for localization`,
        `${errors.some(item => item.includes('handle T1 row x col 0: malformed TCELL row'))}|${errors.some(item => item.includes('handle T1 row -1 col 0: malformed TCELL row'))}`,
        'true|true')
    }
  }
  // truncation mid-table: partial cells + truncated summary never look complete
  {
    const entry = parsedCase('truncated-partial')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] truncated partial table: summary.truncated=true, table incomplete, missing cells reported, tablesComplete=false`,
        `${r.summary?.truncated}|${t.complete}|${r.tablesComplete}|${t.cells?.[1]?.[0] === ''}|${t.cells?.[1]?.[1] === ''}`, 'true|false|false|true|true')
      checkIncludes(`[${shell}] truncated partial table: missing 2 of 4 cells is reported`, errors, 'handle 2B: missing 2 of 4 cells')
    }
  }
  // truncation before the TABLE row: only SUMMARY carries the signal; tablesComplete itself stays true (Op combines)
  {
    const entry = parsedCase('truncated-before-table')
    const r = entry?.result
    if (r) {
      check(`[${shell}] truncated before TABLE: summary.truncated=true with no table rows (tablesComplete is parser-local)`,
        `${r.summary?.truncated}|${JSON.stringify(r.tables)}|${r.tablesComplete}`, 'true|[]|true')
    }
  }
  // absurd declared dimensions never allocate a giant matrix
  {
    const entry = parsedCase('oversized-table')
    const r = entry?.result
    if (r) {
      const t = r.tables?.[0] ?? {}
      const errors = (r.tableReadErrors ?? []).join(' | ')
      check(`[${shell}] oversized declared rows x columns: no matrix allocation, complete=false, sentinel readError, tablesComplete=false`,
        `${t.complete}|${JSON.stringify(t.cells)}|${t.readError}|${r.tablesComplete}`, 'false|[]|declared rows/columns too large|false')
      checkIncludes(`[${shell}] oversized table is reported with its handle in tableReadErrors`, errors, 'handle BIG')
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Host normalizeDeliverDrawingFacts
// ---------------------------------------------------------------------------
const rawModel = () => [{
  name: 'Model', isModel: true, kind: 'model', blockHandle: '1F', declaredCount: 0, rowCount: 0, entities: [],
}]
const rawFacts = (overrides = {}) => ({
  schema: 'deliver-readback-1', format: 'dwg', variables: { INSUNITS: 4 }, variablesMissing: [],
  layouts: rawModel(), blocks: [], layers: [], textStyles: [], dimStyles: [],
  summary: { entCount: 0, skipped: 0, truncated: false, attrCount: 0 },
  counts: { modelEntities: 0, tables: 0 },
  complete: true, coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
  ...overrides,
})
const rawNativeTable = (cells, overrides = {}) => ({
  handle: '2B', containerKind: 'model', containerName: 'Model',
  rows: cells.length, columns: 3, readError: '', complete: true, cells: cells.map(row => row.slice()), ...overrides,
})

{
  const oldNorm = __test.normalizeDeliverDrawingFacts(rawFacts())
  check('G3.5 normalize: old raw without a tables key → tables=[], tableReadErrors=[], tablesReported=false',
    `${JSON.stringify(oldNorm.tables)}|${JSON.stringify(oldNorm.tableReadErrors)}|${oldNorm.tablesReported}|${oldNorm.complete}|${oldNorm.counts.tables}`,
    '[]|[]|false|true|0')
  const emptyNorm = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [], tableReadErrors: [], counts: { modelEntities: 0, tables: 0 } }))
  check('G3.5 normalize: raw with tables:[] → tablesReported=true (reported zero tables, not "not reported")',
    `${emptyNorm.tablesReported}|${emptyNorm.tables.length}|${JSON.stringify(emptyNorm.tableReadErrors)}`, 'true|0|[]')

  const rawWithTable = rawFacts({
    tables: [rawNativeTable(straightDumpCells, { rows: 12 })],
    tableReadErrors: ['handle 2B row 3 col 2: GetText failed', 7],
    counts: { modelEntities: 0, tables: 1 },
  })
  const norm = __test.normalizeDeliverDrawingFacts(rawWithTable)
  const nt = norm.tables[0]
  check('G3.5 normalize: table fields (handle/kind/name/rows/columns/readError/complete/cells) are passed through',
    JSON.stringify({ h: nt.handle, k: nt.containerKind, n: nt.containerName, r: nt.rows, c: nt.columns, e: nt.readError, ok: nt.complete, cells: nt.cells }),
    JSON.stringify({ h: '2B', k: 'model', n: 'Model', r: 12, c: 3, e: '', ok: true, cells: straightDumpCells }))
  check('G3.5 normalize: tableReadErrors are stringified and tablesReported=true',
    `${norm.tablesReported}|${JSON.stringify(norm.tableReadErrors)}|${norm.counts.tables}`, 'true|["handle 2B row 3 col 2: GetText failed","7"]|1')
  nt.cells[0][0] = 'HACK'
  check('G3.5 normalize: cells are copied (mutating normalized cells never touches raw worker data)',
    rawWithTable.tables[0].cells[0][0], '齿轮参数表')
  rawWithTable.tables[0].cells[1][0] = 'MUTATED'
  check('G3.5 normalize: cells are copied (mutating raw cells never changes facts)', norm.tables[0].cells[1][0], '参数')

  const badShapeRows = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [rawNativeTable(straightDumpCells, { rows: 2, columns: 2 })] }))
  check('G3.5 normalize: declared rows/columns that do not match the cell matrix can never stay complete',
    `${badShapeRows.tables[0].complete}|${badShapeRows.tables[0].cells.length}|${badShapeRows.tables[0].cells.every(row => row.length === 2)}|${badShapeRows.tables[0].rows}`, 'false|2|true|2')
  const badReadError = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [rawNativeTable(straightDumpCells, { rows: 12, readError: 'boom', complete: true })] }))
  check('G3.5 normalize: a non-empty readError forces complete=false even if raw says true', `${badReadError.tables[0].complete}|${badReadError.tables[0].readError}`, 'false|boom')
  const badShapeCells = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [{ handle: 'X', containerKind: 'model', containerName: 'Model', rows: 2, columns: 2, readError: '', complete: true, cells: [['a']] }] }))
  check('G3.5 normalize: ragged cells are padded to rows x columns with "" and complete=false',
    `${JSON.stringify(badShapeCells.tables[0].cells)}|${badShapeCells.tables[0].complete}`, '[["a",""],["",""]]|false')
  const badRowsValue = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [{ handle: 'X', rows: '3', columns: 2, readError: '', complete: true, cells: [] }] }))
  check('G3.5 normalize: non-integer rows/columns fall back to 0 and complete=false', `${badRowsValue.tables[0].rows}|${badRowsValue.tables[0].columns}|${badRowsValue.tables[0].complete}`, '0|0|false')
  const badErrors = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [], tableReadErrors: 'not-an-array' }))
  check('G4.5 T1-M1 normalize: non-array tableReadErrors with a non-empty value is preserved as a diagnostic + malformed flag (never silently [])',
    `${badErrors.tableReadErrors.length}|${badErrors.tableReadErrors[0]?.includes('tableReadErrors 字段不是字符串数组')}|${badErrors.tableReadErrors[0]?.includes('not-an-array')}|${badErrors.tableReadErrorsMalformed}`,
    '1|true|true|true')
  const nullErrors = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [], tableReadErrors: null }))
  const absentErrors = __test.normalizeDeliverDrawingFacts(rawFacts({ tables: [] }))
  check('G4.5 T1-M1 normalize: null/absent tableReadErrors stay [] with malformed=false (valid normal input unchanged)',
    `${JSON.stringify(nullErrors.tableReadErrors)}|${nullErrors.tableReadErrorsMalformed}|${JSON.stringify(absentErrors.tableReadErrors)}|${absentErrors.tableReadErrorsMalformed}`,
    '[]|false|[]|false')

  let threwNull = false
  try { __test.normalizeDeliverDrawingFacts(rawFacts({ tables: null })) } catch (error) { threwNull = /tables/.test(error.message) }
  check('G3.5 normalize: tables:null is rejected (not silently treated as no tables)', threwNull, true)
  let threwObject = false
  try { __test.normalizeDeliverDrawingFacts(rawFacts({ tables: {} })) } catch (error) { threwObject = /tables/.test(error.message) }
  check('G3.5 normalize: non-array tables is rejected', threwObject, true)
  let threwSchema = false
  try { __test.normalizeDeliverDrawingFacts(rawFacts({ schema: 'other' })) } catch (error) { threwSchema = /schema/.test(error.message) }
  check('G3.5 normalize: existing schema rejection is unchanged', threwSchema, true)
  let threwModel = false
  try { __test.normalizeDeliverDrawingFacts(rawFacts({ layouts: [{ name: '布局1', isModel: false, entities: [] }] })) } catch (error) { threwModel = /模型空间/.test(error.message) }
  check('G3.5 normalize: existing missing-model-space rejection is unchanged', threwModel, true)
  let threwNotObject = false
  try { __test.normalizeDeliverDrawingFacts(null) } catch (error) { threwNotObject = /结构化对象/.test(error.message) }
  check('G3.5 normalize: existing non-object rejection is unchanged', threwNotObject, true)
  const undefinedTables = rawFacts()
  undefinedTables.tables = undefined
  const undefNorm = __test.normalizeDeliverDrawingFacts(undefinedTables)
  check('G3.5 normalize: an own tables key with undefined is treated as not reported', `${undefNorm.tablesReported}|${undefNorm.tables.length}`, 'false|0')
}

// ---------------------------------------------------------------------------
// 4. D5 native table parsing + paramSets + gear.params
// ---------------------------------------------------------------------------
const NATIVE_FIELDS = ['mn', 'z', 'alphaN', 'beta', 'hand', 'x', 'accuracyGrade', 'da', 'd', 'df', 'Wk', 'k', 'centerDistance', 'mateTeeth']
const cloneCells = rows => rows.map(row => row.slice())
function withoutSymbol(rows, symbol) {
  return rows.filter(row => row[1] !== symbol).map(row => row.slice())
}
function withValue(rows, symbol, value) {
  return rows.map(row => row[1] === symbol ? [row[0], row[1], value] : row.slice())
}
function insertAfter(rows, symbol, newRow) {
  const out = []
  for (const row of rows) {
    out.push(row.slice())
    if (row[1] === symbol) out.push(newRow.slice())
  }
  return out
}
function nativeTable(cells, overrides = {}) {
  const columns = cells.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0)
  return {
    handle: '2B', containerKind: 'model', containerName: 'Model', rows: cells.length, columns,
    readError: '', complete: true, cells: cloneCells(cells), ...overrides,
  }
}
function nativeDrawing(tables, overrides = {}) {
  return {
    schema: 'deliver-readback-1', format: 'dwg', complete: true,
    variables: {}, variablesMissing: [], layouts: rawModel(), blocks: [], layers: [], textStyles: [], dimStyles: [],
    summary: { entCount: 0, skipped: 0, truncated: false, attrCount: 0 },
    counts: { modelEntities: 0, tables: tables.length },
    coverageNotes: [], sectionErrors: [], rowMismatches: [], layoutMetaError: '',
    tablesReported: true, tables, tableReadErrors: [], ...overrides,
  }
}
const textEntity = (handle, text, extra = {}) => ({
  type: 'TEXT', handle, layer: '0', text, x1: 10, y1: 120, z1: 0, height: 4, rotation: 0,
  color: null, linetype: '', lineweight: null, x2: null, y2: null, z2: null, radius: null,
  startAngle: null, endAngle: null, closed: null, vertexCount: null, area: null, points: [],
  blockName: '', dimKind: null, measurement: null, dimStyleName: '', flags: null, textStyleName: 'Standard',
  effectiveName: '', attributes: [], ...extra,
})
const rowsOf = drawing => Object.fromEntries(__test.evaluateDeliverGear(drawing, '交付/gear.dwg', { status: 'none' }).map(row => [row.id, row]))
const analysisOf = drawing => __test.deliverGearParameterAnalysis(drawing)
const paramsOf = drawing => rowsOf(drawing)['gear.params']

const baseNormalized = __test.normalizeDeliverDrawingFacts(rawFacts({
  tables: [rawNativeTable(straightDumpCells, { rows: 12 })],
  tableReadErrors: [], counts: { modelEntities: 0, tables: 1 },
}))

// 4.1 complete straight native table
{
  const analysis = analysisOf(baseNormalized)
  const item = analysis.tables[0] ?? {}
  check('G3.5 D5: a complete straight native table yields one native item with fields/missing/invalid/complete',
    `${analysis.tables.length}|${item.source}|${item.native}|${item.handle}|${item.complete}|${item.validParams}|${item.readable}|${JSON.stringify(item.missingFields)}|${JSON.stringify(item.invalidFields)}|${item.problem === ''}`,
    '1|table|true|2B|true|true|true|[]|[]|true')
  check('G3.5 D5: fields always holds the fixed 14 keys in schema order',
    JSON.stringify(Object.keys(item.fields ?? {})), JSON.stringify(NATIVE_FIELDS))
  check('G3.5 D5: straight gear fields come from the real cells (14 values)',
    JSON.stringify(item.fields),
    JSON.stringify({ mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, accuracyGrade: null, da: 44, d: 40, df: 35, Wk: 15.3209, k: 3, centerDistance: null, mateTeeth: null }))
  check('G3.5 D5: legacy-compatible item fields stay populated (m/z/layout/layoutName/lines)',
    `${item.m}|${item.z}|${item.layout?.name}|${item.layoutName}|${item.lines?.[0]}|${item.lines?.includes('法向模数 mn 2')}|${item.containerKind}|${item.containerName}|${item.rows}|${item.columns}`,
    '2|20|Model|Model|齿轮参数表|true|model|Model|12|3')
  check('G3.5 D5: complete native table enters paramSets with the full evidence shape',
    JSON.stringify(analysis.paramSets),
    JSON.stringify([{ m: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, sourceTableHandle: '2B', complete: true }]))
  check('G3.5 D5: a clean native table has no labels and no legacy duplicates', `${analysis.labels.length}|${analysis.tables.length}`, '0|1')

  const rows = rowsOf(baseNormalized)
  const params = rows['gear.params']
  check('G3.5 gear.params: complete native table → true/error', `${params.ok}|${params.severity}`, 'true|error')
  checkIncludes('G3.5 gear.params: passing detail cites the real native TABLE handle', params.detail, '原生 TABLE handle 2B')
  checkIncludes('G3.5 gear.params: passing detail states the core fields are complete', params.detail, '核心字段齐全')
  check('G3.5 gear.params: six gear rows remain in frozen order', Object.keys(rows).join(','),
    'gear.process_match,gear.contour_closed,gear.params,gear.process_default,gear.process_declared,gear.process_unrecorded')
}

// 4.2 helical table with hand/grades and optional fields
{
  const helical = cloneCells(straightDumpCells)
  helical[5] = ['螺旋角', 'beta', '15']
  // insert hand right after beta; omit Wk/k (optional on a helical table)
  const rows = []
  for (const row of helical) {
    rows.push(row)
    if (row[1] === 'beta') rows.push(['旋向', 'hand', '右旋'])
  }
  const helicalRows = withoutSymbol(withoutSymbol(rows, 'Wk'), 'k')
  helicalRows.splice(7, 0, ['精度等级', 'grade', '8-8-7 GB/T 10095.1'])
  helicalRows.push(['中心距', 'a', '42.5'], ['配对齿数', 'z2', '40'])
  const drawing = nativeDrawing([nativeTable(helicalRows, { handle: 'H1' })])
  const analysis = analysisOf(drawing)
  const item = analysis.tables[0] ?? {}
  check('G3.5 D5 helical: beta>0 accepts right hand, optional Wk/k may be absent, grade/a/z2 are optional and parsed',
    JSON.stringify(item.fields),
    JSON.stringify({ mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0, accuracyGrade: '8-8-7 GB/T 10095.1', da: 44, d: 40, df: 35, Wk: null, k: null, centerDistance: 42.5, mateTeeth: 40 }))
  check('G3.5 D5 helical: complete=true, validParams=true, paramSets carries hand/beta/x/alphaN',
    `${item.complete}|${item.validParams}|${JSON.stringify(item.missingFields)}|${JSON.stringify(item.invalidFields)}|${JSON.stringify(analysis.paramSets)}`,
    'true|true|[]|[]|' + JSON.stringify([{ m: 2, z: 20, alphaN: 20, beta: 15, hand: 'right', x: 0, sourceTableHandle: 'H1', complete: true }]))
  const params = paramsOf(drawing)
  check('G3.5 gear.params helical: complete table → true and detail cites handle H1', `${params.ok}|${params.detail.includes('原生 TABLE handle H1')}`, 'true|true')

  const withSpan = cloneCells(helicalRows)
  withSpan.push(['公法线长度', 'Wk', '15.3209'], ['跨齿数', 'k', '3'])
  const spanItem = analysisOf(nativeDrawing([nativeTable(withSpan)])).tables[0] ?? {}
  check('G3.5 D5 helical: optional Wk/k pair, when both valid, is parsed and stays complete',
    `${spanItem.fields?.Wk}|${spanItem.fields?.k}|${spanItem.complete}`, '15.3209|3|true')

  const left = mapHand(helicalRows, '左旋')
  const leftItem = analysisOf(nativeDrawing([nativeTable(left)])).tables[0] ?? {}
  check('G3.5 D5 helical: 左旋 normalizes to left', `${leftItem.fields?.hand}|${leftItem.complete}`, 'left|true')
  function mapHand(cells, handValue) {
    return cells.map(row => row[1] === 'hand' ? [row[0], row[1], handValue] : row.slice())
  }
  const rightEnglish = mapHand(helicalRows, 'RIGHT')
  check('G3.5 D5 helical: English right (case-insensitive) normalizes to right',
    analysisOf(nativeDrawing([nativeTable(rightEnglish)])).tables[0]?.fields?.hand, 'right')
}

// 4.3 heading-only / missing core / invalid fields
{
  const headingOnly = [['齿轮参数表', '', '']]
  const drawing = nativeDrawing([nativeTable(headingOnly, { handle: 'HD' })])
  const analysis = analysisOf(drawing)
  const item = analysis.tables[0] ?? {}
  check('G3.5 D5 heading-only native table: readable but missing all 8 core fields, complete=false',
    `${item.native}|${item.readable}|${item.complete}|${item.validParams}|${item.m}|${item.z}|${JSON.stringify(item.missingFields)}|${JSON.stringify(item.invalidFields)}|${/缺少字段/.test(item.problem)}`,
    'true|true|false|false|null|null|' + JSON.stringify(['mn', 'z', 'alphaN', 'beta', 'x', 'da', 'd', 'df']) + '|[]|true')
  check('G3.5 D5 heading-only native table does not enter paramSets', JSON.stringify(analysis.paramSets), '[]')
  const params = paramsOf(drawing)
  check('G3.5 gear.params heading-only native table → false/error', `${params.ok}|${params.severity}`, 'false|error')
  checkIncludes('G3.5 gear.params heading-only: detail cites the real table handle', params.detail, '原生 TABLE handle HD')
  checkIncludes('G3.5 gear.params heading-only: detail lists missing core fields', params.detail, '缺失字段 mn、z、alphaN（alpha_n）')
  checkIncludes('G3.5 gear.params heading-only: detail names da/d/df as missing', params.detail, 'da、d、df')

  const coreSymbols = [['mn', 'mn'], ['z', 'z'], ['alpha_n', 'alphaN'], ['beta', 'beta'], ['x', 'x'], ['da', 'da'], ['d', 'd'], ['df', 'df']]
  const missingResults = []
  for (const [symbol, field] of coreSymbols) {
    const item = analysisOf(nativeDrawing([nativeTable(withoutSymbol(straightDumpCells, symbol))])).tables[0] ?? {}
    missingResults.push(`${field}:${JSON.stringify(item.missingFields)}:${item.complete}`)
  }
  check('G3.5 D5: removing any one of the 8 core fields lands in missingFields and fails complete',
    missingResults.join('|'),
    coreSymbols.map(([, field]) => `${field}:["${field}"]:false`).join('|'))
  const blankCore = analysisOf(nativeDrawing([nativeTable(withValue(straightDumpCells, 'mn', ''))])).tables[0] ?? {}
  check('G3.5 D5: a blank core value is missing (not invalid)', `${JSON.stringify(blankCore.missingFields)}|${JSON.stringify(blankCore.invalidFields)}`, '["mn"]|[]')

  const invalidCases = [
    ['mn', '0', 'mn'], ['mn', '-1', 'mn'], ['mn', 'abc', 'mn'],
    ['z', '20.5', 'z'], ['z', '5', 'z'], ['z', '121', 'z'], ['z', '-20', 'z'],
    ['alpha_n', '9', 'alphaN'], ['alpha_n', '46', 'alphaN'],
    ['beta', '46', 'beta'], ['beta', '-1', 'beta'],
    ['x', '1.5', 'x'], ['x', '-1.2', 'x'],
    ['da', '0', 'da'], ['d', '-1', 'd'], ['df', 'abc', 'df'],
  ]
  const invalidResults = []
  for (const [symbol, value, field] of invalidCases) {
    const item = analysisOf(nativeDrawing([nativeTable(withValue(straightDumpCells, symbol, value))])).tables[0] ?? {}
    invalidResults.push(`${symbol}=${value}→${JSON.stringify(item.invalidFields)}|${item.fields?.[field]}|${item.complete}|${JSON.stringify(item.missingFields)}`)
  }
  check('G3.5 D5: invalid/out-of-range core values land in invalidFields, field null, complete=false (and invalid beta does not cascade missing hand/Wk/k)',
    invalidResults.join('\n'),
    invalidCases.map(([symbol, value, field]) => `${symbol}=${value}→["${field}"]|null|false|[]`).join('\n'))

  for (const [label, rows, field] of [
    ['beta=0 with a hand row → invalid hand', insertAfter(straightDumpCells, 'beta', ['旋向', 'hand', '右旋']), 'hand'],
    ['beta>0 missing hand → missing hand', withoutSymbol(withValue(withoutSymbol(withoutSymbol(straightDumpCells, 'Wk'), 'k'), 'beta', '15'), 'hand'), 'hand'],
  ]) {
    const item = analysisOf(nativeDrawing([nativeTable(rows)])).tables[0] ?? {}
    const missing = item.missingFields ?? []
    const invalid = item.invalidFields ?? []
    record(missing.includes(field) || invalid.includes(field), `G3.5 D5: ${label}`, `(got missing=${JSON.stringify(missing)} invalid=${JSON.stringify(invalid)})`)
  }

  const helicalBase = insertAfter(withoutSymbol(withoutSymbol(withValue(straightDumpCells, 'beta', '15'), 'Wk'), 'k'), 'beta', ['旋向', 'hand', '左旋'])
  const badHand = helicalBase.map(row => row[1] === 'hand' ? ['旋向', 'hand', '上旋'] : row)
  const badHandItem = analysisOf(nativeDrawing([nativeTable(badHand)])).tables[0] ?? {}
  check('G3.5 D5 helical: an unrecognized hand value is invalidFields hand (not missing)',
    `${JSON.stringify(badHandItem.invalidFields)}|${JSON.stringify(badHandItem.missingFields)}|${badHandItem.complete}`, '["hand"]|[]|false')

  const noHand = withoutSymbol(withValue(withoutSymbol(withoutSymbol(straightDumpCells, 'Wk'), 'k'), 'beta', '15'), 'hand')
  const noHandItem = analysisOf(nativeDrawing([nativeTable(noHand)])).tables[0] ?? {}
  check('G3.5 D5 helical: beta>0 without a hand row → missingFields hand',
    `${JSON.stringify(noHandItem.missingFields)}|${JSON.stringify(noHandItem.invalidFields)}|${noHandItem.complete}`, '["hand"]|[]|false')

  const wkOnly = insertAfter(withoutSymbol(withoutSymbol(withValue(straightDumpCells, 'beta', '15'), 'Wk'), 'k'), 'beta', ['旋向', 'hand', '右旋'])
  wkOnly.push(['公法线长度', 'Wk', '15.3209'])
  const wkOnlyItem = analysisOf(nativeDrawing([nativeTable(wkOnly)])).tables[0] ?? {}
  check('G3.5 D5 helical: Wk present without k → missingFields k; k present without Wk → missingFields Wk',
    `${JSON.stringify(wkOnlyItem.missingFields)}|${JSON.stringify(wkOnlyItem.invalidFields)}`, '["k"]|[]')
  const kOnly = helicalBase.concat([['跨齿数', 'k', '3']])
  const kOnlyItem = analysisOf(nativeDrawing([nativeTable(kOnly)])).tables[0] ?? {}
  check('G3.5 D5 helical: k present without Wk → missingFields Wk', `${JSON.stringify(kOnlyItem.missingFields)}|${JSON.stringify(kOnlyItem.invalidFields)}`, '["Wk"]|[]')

  const straightNoWk = withoutSymbol(straightDumpCells, 'Wk')
  const straightNoK = withoutSymbol(straightDumpCells, 'k')
  const straightNoBoth = withoutSymbol(withoutSymbol(straightDumpCells, 'Wk'), 'k')
  check('G3.5 D5 straight: beta=0 requires Wk and k (missing individually or together)',
    `${JSON.stringify(analysisOf(nativeDrawing([nativeTable(straightNoWk)])).tables[0]?.missingFields)}|${JSON.stringify(analysisOf(nativeDrawing([nativeTable(straightNoK)])).tables[0]?.missingFields)}|${JSON.stringify(analysisOf(nativeDrawing([nativeTable(straightNoBoth)])).tables[0]?.missingFields)}`,
    '["Wk"]|["k"]|["Wk","k"]')
  const badWk = analysisOf(nativeDrawing([nativeTable(withValue(straightDumpCells, 'Wk', 'abc'))])).tables[0] ?? {}
  check('G3.5 D5 straight: non-numeric Wk is invalidFields Wk', `${JSON.stringify(badWk.invalidFields)}|${JSON.stringify(badWk.missingFields)}|${badWk.fields?.Wk}`, '["Wk"]|[]|null')
  const badK = analysisOf(nativeDrawing([nativeTable(withValue(straightDumpCells, 'k', '2.5'))])).tables[0] ?? {}
  check('G3.5 D5 straight: non-integer k is invalidFields k', `${JSON.stringify(badK.invalidFields)}|${JSON.stringify(badK.missingFields)}|${badK.fields?.k}`, '["k"]|[]|null')
  const zeroWk = analysisOf(nativeDrawing([nativeTable(withValue(straightDumpCells, 'Wk', '0'))])).tables[0] ?? {}
  check('G3.5 D5 straight: Wk must be > 0', `${JSON.stringify(zeroWk.invalidFields)}|${zeroWk.complete}`, '["Wk"]|false')
}

// 4.4 optional accuracyGrade / centerDistance / mateTeeth
{
  const gradeValues = [
    ['8-8-7 GB/T 10095.1', true], ['8-8-7', true], ['7', true], ['12-12-12 GB/T 10095.2', true], ['  8-8-7  ', true],
    ['0', false], ['13', false], ['8-13-7', false], ['8-8-7 DIN', false], ['abc', false], ['1-2-3-4', false],
  ]
  const observed = gradeValues.map(([raw]) => {
    const item = analysisOf(nativeDrawing([nativeTable(insertAfter(straightDumpCells, 'x', ['精度等级', 'grade', raw]))])).tables[0] ?? {}
    return `${item.complete}|${item.fields?.accuracyGrade}|${(item.invalidFields ?? []).includes('accuracyGrade')}`
  })
  check('G3.5 D5: optional grade row is validated by the schema regex when present (valid variants / invalid formats)',
    observed.join('\n'),
    gradeValues.map(([raw, ok]) => ok ? `true|${raw.trim()}|false` : 'false|null|true').join('\n'))
  const absentGrade = analysisOf(nativeDrawing([nativeTable(straightDumpCells)])).tables[0] ?? {}
  check('G3.5 D5: a missing optional grade/a/z2 is null and never reported as missing',
    `${absentGrade.complete}|${absentGrade.fields?.accuracyGrade}|${absentGrade.fields?.centerDistance}|${absentGrade.fields?.mateTeeth}|${JSON.stringify(absentGrade.missingFields)}`,
    'true|null|null|null|[]')

  const optionalCases = [
    [['中心距', 'a', '42.5'], 'centerDistance', 42.5, true],
    [['中心距', 'a', '0'], 'centerDistance', null, false],
    [['中心距', 'a', '-3'], 'centerDistance', null, false],
    [['配对齿数', 'z2', '40'], 'mateTeeth', 40, true],
    [['配对齿数', 'z2', '20.5'], 'mateTeeth', null, false],
    [['配对齿数', 'z2', '5'], 'mateTeeth', null, false],
    [['配对齿数', 'z2', '130'], 'mateTeeth', null, false],
  ]
  const optionalObserved = optionalCases.map(([row, key]) => {
    const item = analysisOf(nativeDrawing([nativeTable(straightDumpCells.concat([row.slice()]))])).tables[0] ?? {}
    return `${item.fields?.[key]}|${item.complete}|${JSON.stringify(item.invalidFields)}`
  })
  check('G3.5 D5: optional centerDistance/mateTeeth must be valid when present (a>0 finite, z2 integer 6–120)',
    optionalObserved.join('\n'),
    optionalCases.map(([, key, value, ok]) => `${value}|${ok}|${ok ? '[]' : `["${key}"]`}`).join('\n'))
}

// 4.5 symbol / whitespace / Chinese-name fallback / unknown rows / value normalizations
{
  const variantRows = cloneCells(straightDumpCells)
  variantRows[2] = ['法向模数', ' MN ', '2']
  variantRows[3] = ['齿数', ' Z ', '+20']
  variantRows[4] = ['法向压力角', 'ALPHA_N', '20']
  variantRows[5] = ['螺旋角', 'Beta', '0']
  variantRows[6] = ['变位系数', ' X ', '−0.2']
  variantRows[7] = ['齿顶圆直径', ' da ', '44']
  variantRows[8] = ['分度圆直径', 'D', '40']
  variantRows[9] = ['齿根圆直径', 'df', '35']
  variantRows[10] = ['公法线长度', ' wk ', '15.3209']
  variantRows[11] = ['跨齿数', 'K', '3']
  variantRows.splice(12, 0, ['备注', 'note', 'unknown row'], ['', '', ''], ['随机', 'xyz', '1'])
  const item = analysisOf(nativeDrawing([nativeTable(variantRows)])).tables[0] ?? {}
  check('G3.5 D5: symbol is case/space/underscore insensitive, Unicode minus + leading + parse, unknown rows are ignored',
    JSON.stringify(item.fields),
    JSON.stringify({ mn: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: -0.2, accuracyGrade: null, da: 44, d: 40, df: 35, Wk: 15.3209, k: 3, centerDistance: null, mateTeeth: null }))
  check('G3.5 D5: symbol variants still complete', `${item.complete}|${JSON.stringify(item.missingFields)}|${JSON.stringify(item.invalidFields)}`, 'true|[]|[]')

  const noHeader = straightDumpCells.filter((_, index) => index !== 1)
  const noHeaderItem = analysisOf(nativeDrawing([nativeTable(noHeader)])).tables[0] ?? {}
  check('G3.5 D5: data rows starting at row 1 (no header row) are recognized; header/unknown rows are ignored naturally',
    `${noHeaderItem.complete}|${noHeaderItem.fields?.mn}|${JSON.stringify(noHeaderItem.missingFields)}`, 'true|2|[]')

  const chineseOnly = [
    ['齿轮参数表', '', ''],
    ['参数', '符号', '数值'],
    ['法向模数', '', '2'],
    ['齿数', '', '20'],
    ['法向压力角', '', '20'],
    ['螺旋角', '', '15'],
    ['旋向', '', '左旋'],
    ['变位系数', '', '-0.2'],
    ['精度等级', '', '8-8-7'],
    ['齿顶圆直径', '', '44'],
    ['分度圆直径', '', '40'],
    ['齿根圆直径', '', '35'],
    ['中心距', '', '42.5'],
    ['配对齿数', '', '40'],
    ['公法线长度', '', ''],
  ]
  const chineseItem = analysisOf(nativeDrawing([nativeTable(chineseOnly)])).tables[0] ?? {}
  check('G3.5 D5: an empty symbol column falls back to the Chinese name for all 14 fields (helical: blank optional Wk is absent)',
    JSON.stringify(chineseItem.fields),
    JSON.stringify({ mn: 2, z: 20, alphaN: 20, beta: 15, hand: 'left', x: -0.2, accuracyGrade: '8-8-7', da: 44, d: 40, df: 35, Wk: null, k: null, centerDistance: 42.5, mateTeeth: 40 }))
  check('G3.5 D5: Chinese-name fallback table is complete (no missing Wk/k on a helical table)', `${chineseItem.complete}|${JSON.stringify(chineseItem.missingFields)}`, 'true|[]')

  const unknownSymbol = straightDumpCells.map(row => row[1] === 'x' ? ['变位系数', '???', '0'] : row.slice())
  const unknownItem = analysisOf(nativeDrawing([nativeTable(unknownSymbol)])).tables[0] ?? {}
  check('G3.5 D5: a non-empty unrecognized symbol does not fall back to the Chinese name (row is ignored)',
    `${JSON.stringify(unknownItem.missingFields)}|${unknownItem.complete}`, '["x"]|false')

  const formattedTitle = [['{\\fSimSun;齿轮参数表}', '', ''], ...straightDumpCells.slice(1)]
  const formattedItem = analysisOf(nativeDrawing([nativeTable(formattedTitle, { handle: 'FMT' })])).tables[0] ?? {}
  check('G3.5 D5: only cells[0][0] (after CAD formatting/whitespace folding) identifies the gear table',
    `${formattedItem.handle}|${formattedItem.complete}`, 'FMT|true')
  const titleElsewhere = [['参数表', '', ''], ['齿轮参数表', '', ''], ...straightDumpCells.slice(1)]
  check('G3.5 D5: a gear title in any other row/column does not make the table native gear evidence',
    analysisOf(nativeDrawing([nativeTable(titleElsewhere)])).tables.length, 0)
  const nonGear = nativeDrawing([nativeTable([['明细表', '', ''], ['序号', '名称', '数量'], ['1', '轴', '2']], { handle: 'BOM1' })])
  check('G3.5 D5: a non-gear native table is ignored (no native analysis item, no gear.params failure)',
    `${analysisOf(nonGear).tables.length}|${paramsOf(nonGear).ok}`, '0|true')
}

// 4.6 duplicate fields inside one table
{
  const sameValue = straightDumpCells.concat([['法向模数', 'mn', '2.0']])
  const sameItem = analysisOf(nativeDrawing([nativeTable(sameValue)])).tables[0] ?? {}
  check('G3.5 D5 duplicates: the same value repeated is tolerated', `${sameItem.complete}|${sameItem.fields?.mn}|${JSON.stringify(sameItem.invalidFields)}`, 'true|2|[]')
  const conflict = straightDumpCells.concat([['法向模数', 'mn', '3']])
  const conflictItem = analysisOf(nativeDrawing([nativeTable(conflict)])).tables[0] ?? {}
  check('G3.5 D5 duplicates: a conflicting value invalidates the field, nulls it and blocks paramSets',
    `${conflictItem.complete}|${conflictItem.fields?.mn}|${conflictItem.m}|${JSON.stringify(conflictItem.invalidFields)}|${JSON.stringify(conflictItem.missingFields)}|${/非法字段/.test(conflictItem.problem)}|${JSON.stringify(analysisOf(nativeDrawing([nativeTable(conflict)])).paramSets)}`,
    'false|null|null|["mn"]|[]|true|[]')
  const conflictGrade = straightDumpCells.concat([['精度等级', 'grade', '8-8-7'], ['精度等级', 'grade', '7-6-6']])
  const conflictGradeItem = analysisOf(nativeDrawing([nativeTable(conflictGrade)])).tables[0] ?? {}
  check('G3.5 D5 duplicates: a conflicting optional field is also invalidFields',
    `${JSON.stringify(conflictGradeItem.invalidFields)}|${conflictGradeItem.complete}`, '["accuracyGrade"]|false')
  const firstBad = straightDumpCells.concat([['法向模数', 'mn', 'abc'], ['法向模数', 'mn', '2']])
  const firstBadItem = analysisOf(nativeDrawing([nativeTable(firstBad)])).tables[0] ?? {}
  check('G3.5 D5 duplicates: invalid first occurrence + different second value is a conflict → invalid',
    `${JSON.stringify(firstBadItem.invalidFields)}|${firstBadItem.fields?.mn}`, '["mn"]|null')
}

// 4.7 paramSets merging (native priority, legacy only {m,z})
{
  const textLabel = textEntity('GL', 'm=2 z=20')
  const withLabel = nativeDrawing([nativeTable(straightDumpCells)], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textLabel] }],
  })
  const a = analysisOf(withLabel)
  check('G3.5 paramSets: native table + same m|z TEXT label merge to one native entry (labels still recorded)',
    `${a.paramSets.length}|${JSON.stringify(a.paramSets)}|${a.labels.length}|${a.tables.length}`,
    '1|' + JSON.stringify([{ m: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, sourceTableHandle: '2B', complete: true }]) + '|1|1')

  const diffLabel = textEntity('GL', 'm=3 z=30')
  const withDiff = nativeDrawing([nativeTable(straightDumpCells)], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [diffLabel] }],
  })
  const b = analysisOf(withDiff)
  check('G3.5 paramSets: a complete native table plus a different m|z TEXT label keeps both entries',
    `${b.paramSets.length}|${JSON.stringify(b.paramSets.map(item => [item.m, item.z, item.sourceTableHandle ?? null, item.complete ?? null]))}`,
    '2|' + JSON.stringify([[2, 20, '2B', true], [3, 30, null, null]]))

  const incompleteRows = withoutSymbol(straightDumpCells, 'x')
  const incompleteWithLabel = nativeDrawing([nativeTable(incompleteRows)], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textLabel] }],
  })
  const c = analysisOf(incompleteWithLabel)
  check('G3.5 paramSets: an incomplete native table never enters; the legacy label still contributes {m,z}',
    `${c.paramSets.length}|${JSON.stringify(c.paramSets)}|${c.tables.length}|${c.tables[0]?.complete}`, '1|[{"m":2,"z":20}]|1|false')

  const twoSame = nativeDrawing([nativeTable(straightDumpCells, { handle: 'T1' }), nativeTable(cloneCells(straightDumpCells), { handle: 'T2' })])
  const d = analysisOf(twoSame)
  check('G3.5 paramSets: two complete native tables with the same m|z dedupe to one (first native kept)',
    `${d.paramSets.length}|${d.paramSets[0]?.sourceTableHandle}|${d.tables.length}`, '1|T1|2')

  const different = cloneCells(straightDumpCells)
  different[2] = ['法向模数', 'mn', '2.5']
  different[3] = ['齿数', 'z', '30']
  const twoDifferent = nativeDrawing([nativeTable(straightDumpCells, { handle: 'T1' }), nativeTable(different, { handle: 'T2' })])
  const e = analysisOf(twoDifferent)
  check('G3.5 paramSets: two complete native tables with different m|z both enter',
    `${e.paramSets.length}|${JSON.stringify(e.paramSets.map(item => [item.m, item.z, item.sourceTableHandle]))}`, '2|[[2,20,"T1"],[2.5,30,"T2"]]')

  const blockDrawing = nativeDrawing([], {
    layouts: [{
      name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1,
      entities: [{ type: 'INSERT', handle: 'PB', blockName: 'GEAR_PARAMS', effectiveName: 'GEAR_PARAMS', attributes: [{ tag: 'M', value: '2' }, { tag: 'Z', value: '20' }], x1: 0, y1: 0 }],
    }],
  })
  const blockAnalysis = analysisOf(blockDrawing)
  check('G3.5 paramSets: legacy gear parameter block attributes still contribute {m,z}',
    `${blockAnalysis.tables.length}|${blockAnalysis.tables[0]?.source}|${blockAnalysis.tables[0]?.validParams}|${JSON.stringify(blockAnalysis.paramSets)}`,
    '1|block|true|[{"m":2,"z":20}]')
  const blockPlusNative = nativeDrawing([nativeTable(straightDumpCells, { handle: 'T9' })], {
    layouts: blockDrawing.layouts,
  })
  const blockPlus = analysisOf(blockPlusNative)
  check('G3.5 paramSets: legacy block with the same m|z never duplicates the native entry and native wins',
    `${blockPlus.paramSets.length}|${JSON.stringify(blockPlus.paramSets[0])}|${blockPlus.tables.length}`, '1|' + JSON.stringify({ m: 2, z: 20, alphaN: 20, beta: 0, hand: null, x: 0, sourceTableHandle: 'T9', complete: true }) + '|2')
}

// 4.8 gear.params three-state + read failures + legacy compatibility
{
  const emptyDrawing = nativeDrawing([])
  const noGear = paramsOf(emptyDrawing)
  check('G3.5 gear.params: no gear evidence at all → true (not applicable, unchanged)', `${noGear.ok}|${noGear.detail.includes('未发现齿轮')}`, 'true|true')

  // legacy TEXT heading table (valid) still passes; the detail keeps the old format + handle
  const legacyDwg = nativeDrawing([], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textEntity('GT', '齿轮参数表：模数 m=2，齿数 z=20')] }],
  })
  const legacyRows = rowsOf(legacyDwg)
  check('G3.5 gear.params legacy: TEXT heading table with valid m,z still passes (old shape, no tables key needed)',
    `${legacyRows['gear.params'].ok}|${legacyRows['gear.params'].severity}|${legacyRows['gear.process_match'].ok}|${legacyRows['gear.params'].detail.includes('handle GT：m=2, z=20')}`,
    'true|error|true|true')
  const legacyOnly = Object.assign({}, legacyDwg)
  delete legacyOnly.tablesReported; delete legacyOnly.tables; delete legacyOnly.tableReadErrors
  check('G3.5 gear.params legacy: an old drawing without tables/tablesReported keeps the same true result',
    `${paramsOf(legacyOnly).ok}|${paramsOf(legacyOnly).detail.includes('handle GT：m=2, z=20')}`, 'true|true')

  // old raw drawing with only a heading TEXT: used to pass, now must be error
  const headingOnlyTxt = nativeDrawing([], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textEntity('GT', '齿轮参数表')] }],
  })
  const headingTxtParams = paramsOf(headingOnlyTxt)
  check('G3.5 gear.params legacy: heading-only TEXT table is now an error (no valid m,z) and keeps 参数行不完整',
    `${headingTxtParams.ok}|${headingTxtParams.severity}|${headingTxtParams.detail.includes('参数行不完整')}|${headingTxtParams.detail.includes('handle GT')}`, 'false|error|true|true')
  const headingTxtOld = Object.assign({}, headingOnlyTxt)
  delete headingTxtOld.tablesReported; delete headingTxtOld.tables; delete headingTxtOld.tableReadErrors
  check('G3.5 gear.params legacy: heading-only without tables fields is still error (tightened for old/unknown workers too)',
    `${paramsOf(headingTxtOld).ok}|${paramsOf(headingTxtOld).severity}`, 'false|error')

  // new worker, old drawing: tablesReported=true tables=[] → legacy path
  const newWorkerLegacy = nativeDrawing([], {
    layouts: legacyDwg.layouts,
  })
  check('G3.5 gear.params: tablesReported=true with tables=[] falls back to the legacy TEXT table (true)',
    `${paramsOf(newWorkerLegacy).ok}|${paramsOf(newWorkerLegacy).detail.includes('原生 TABLE handle')}`, 'true|false')
  const newWorkerHeading = nativeDrawing([], {
    layouts: headingOnlyTxt.layouts,
  })
  check('G3.5 gear.params: tablesReported=true with tables=[] and heading-only TEXT → false/error',
    `${paramsOf(newWorkerHeading).ok}|${paramsOf(newWorkerHeading).severity}`, 'false|error')

  // standalone label only → not a parameter table
  const labelOnly = nativeDrawing([], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textEntity('GL', 'm=2 z=20')] }],
  })
  const labelParams = paramsOf(labelOnly)
  check('G3.5 gear.params: standalone m/z labels remain NOT a parameter table', `${labelParams.ok}|${labelParams.severity}|${labelParams.detail.includes('仅有 m=… z=… 标注不算参数表')}`, 'false|error|true')

  // block table
  const blockParams = paramsOf(nativeDrawing([], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [{ type: 'INSERT', handle: 'PB', blockName: 'GEAR_PARAMS', effectiveName: 'GEAR_PARAMS', attributes: [{ tag: 'M', value: '2' }, { tag: 'Z', value: '20' }] }] }],
  }))
  check('G3.5 gear.params legacy: gear parameter block attributes still pass', `${blockParams.ok}|${blockParams.detail.includes('handle PB：m=2, z=20')}`, 'true|true')

  // heading-only native table + TEXT annotation: error, no fields from the label
  const headingNative = nativeDrawing([nativeTable([['齿轮参数表', '', '']], { handle: '2B' })], {
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textEntity('GL', 'm=2 z=20'), textEntity('GT', '齿轮参数表：模数 m=2，齿数 z=20')] }],
  })
  const headingNativeParams = paramsOf(headingNative)
  check('G3.5 gear.params: heading-only native table + matching TEXT labels/heading → false/error (labels cannot fill native fields)',
    `${headingNativeParams.ok}|${headingNativeParams.severity}|${headingNativeParams.detail.includes('原生 TABLE handle 2B')}|${headingNativeParams.detail.includes('缺失字段')}|${headingNativeParams.detail.includes('mn')}|${headingNativeParams.detail.includes('x')}`,
    'false|error|true|true|true|true')

  // native readable but missing / invalid fields → error
  const missingX = nativeDrawing([nativeTable(withoutSymbol(straightDumpCells, 'x'), { handle: '2C' })])
  const missingXParams = paramsOf(missingX)
  check('G3.5 gear.params: readable native table missing x → false/error naming handle and missing field',
    `${missingXParams.ok}|${missingXParams.severity}|${missingXParams.detail.includes('原生 TABLE handle 2C')}|${missingXParams.detail.includes('缺失字段 x')}|${missingXParams.detail.includes('非法字段')}`,
    'false|error|true|true|false')
  const invalidDa = nativeDrawing([nativeTable(withValue(straightDumpCells, 'da', '0'), { handle: '2D' })])
  const invalidDaParams = paramsOf(invalidDa)
  check('G3.5 gear.params: readable native table with invalid da → false/error naming handle and invalid field',
    `${invalidDaParams.ok}|${invalidDaParams.severity}|${invalidDaParams.detail.includes('原生 TABLE handle 2D')}|${invalidDaParams.detail.includes('非法字段 da')}`, 'false|error|true|true')
  const missingHand = nativeDrawing([nativeTable(withoutSymbol(withValue(withoutSymbol(withoutSymbol(straightDumpCells, 'Wk'), 'k'), 'beta', '15'), 'hand'), { handle: '2E' })])
  const missingHandParams = paramsOf(missingHand)
  check('G3.5 gear.params: readable helical native table missing hand → false/error naming missing hand',
    `${missingHandParams.ok}|${missingHandParams.severity}|${missingHandParams.detail.includes('原生 TABLE handle 2E')}|${missingHandParams.detail.includes('缺失字段 hand')}`, 'false|error|true|true')
  const missingWk = nativeDrawing([nativeTable(withoutSymbol(straightDumpCells, 'Wk'), { handle: '2F' })])
  const missingWkParams = paramsOf(missingWk)
  check('G3.5 gear.params: readable straight native table missing Wk → false/error naming missing Wk',
    `${missingWkParams.ok}|${missingWkParams.severity}|${missingWkParams.detail.includes('缺失字段 Wk')}`, 'false|error|true')

  // readable invalid table + another valid table → error takes precedence
  const invalidPlusValid = nativeDrawing([
    nativeTable(withoutSymbol(straightDumpCells, 'x'), { handle: 'BAD1' }),
    nativeTable(cloneCells(straightDumpCells), { handle: 'GOOD1' }),
  ])
  const invalidPlusValidParams = paramsOf(invalidPlusValid)
  check('G3.5 gear.params: one readable invalid native table plus one valid table → false/error (readable-invalid wins)',
    `${invalidPlusValidParams.ok}|${invalidPlusValidParams.severity}|${invalidPlusValidParams.detail.includes('原生 TABLE handle BAD1')}|${invalidPlusValidParams.detail.includes('缺失字段 x')}`,
    'false|error|true|true')

  // read failures → unknown
  const badTable = straightDumpCells.map(row => row.slice())
  const brokenDrawing = nativeDrawing([nativeTable(badTable, { handle: '2B', complete: false, readError: 'GetText failed: cell locked' })], {
    tableReadErrors: ['handle 2B row 1 col 2: GetText failed: cell locked'],
  })
  const brokenParams = paramsOf(brokenDrawing)
  check('G3.5 gear.params: broken native table (readError + tableReadErrors) with no usable table → ok:null, not pass/error',
    `${brokenParams.ok}|${brokenParams.severity}|${brokenParams.detail.includes('handle 2B')}|${brokenParams.detail.includes('读表失败')}|${brokenParams.detail.includes('回读不完整')}|${/不折成 pass/.test(brokenParams.detail)}`,
    'null|error|true|true|true|true')
  const brokenByErrors = nativeDrawing([nativeTable(straightDumpCells, { handle: '2B', complete: true, readError: '' })], {
    tableReadErrors: ['handle 2B row 1 col 2: GetText failed'],
  })
  const brokenByErrorsItem = analysisOf(brokenByErrors).tables[0] ?? {}
  check('G3.5 D5 readable: a related tableReadErrors entry makes the native item unreadable and gear.params unknown',
    `${brokenByErrorsItem.readable}|${brokenByErrorsItem.complete}|${paramsOf(brokenByErrors).ok}`, 'false|false|null')
  const brokenNonGear = nativeDrawing([nativeTable([['明细表', '', ''], ['序号', '名称', '数量']], { handle: 'ZZ', complete: false, readError: 'Rows failed' })], {
    tableReadErrors: ['handle ZZ: Rows failed'],
  })
  check('G3.5 gear.params: a broken (possibly gear) table with no gear evidence is unknown before the not-applicable shortcut',
    paramsOf(brokenNonGear).ok, null)
  const truncatedDrawing = nativeDrawing([], { summary: { entCount: 1, skipped: 0, truncated: true, attrCount: 0 } })
  check('G3.5 gear.params: summary.truncated=true with no tables is unknown (a gear table may have been cut off)',
    paramsOf(truncatedDrawing).ok, null)

  // broken table + valid native table → true, but say the bad table was not used
  const brokenPlusValid = nativeDrawing([
    nativeTable(cloneCells(straightDumpCells), { handle: '2B', complete: false, readError: 'GetText failed: cell locked' }),
    nativeTable(cloneCells(straightDumpCells), { handle: '2C', complete: true, readError: '' }),
  ], { tableReadErrors: ['handle 2B row 1 col 2: GetText failed: cell locked'] })
  const brokenPlusValidParams = paramsOf(brokenPlusValid)
  check('G3.5 gear.params: broken table + another complete valid native table → true, detail uses GOOD handle and says the bad table was not used',
    `${brokenPlusValidParams.ok}|${brokenPlusValidParams.detail.includes('原生 TABLE handle 2C')}|${brokenPlusValidParams.detail.includes('未采用')}|${brokenPlusValidParams.detail.includes('handle 2B')}|${brokenPlusValidParams.detail.includes('核心字段齐全')}`,
    'true|true|true|true|true')

  // broken table + only legacy TEXT table → unknown (legacy cannot compensate)
  const brokenPlusLegacy = nativeDrawing([
    nativeTable(cloneCells(straightDumpCells), { handle: '2B', complete: false, readError: 'GetText failed: cell locked' }),
  ], {
    tableReadErrors: ['handle 2B row 1 col 2: GetText failed: cell locked'],
    layouts: [{ name: 'Model', isModel: true, kind: 'model', declaredCount: 1, rowCount: 1, entities: [textEntity('GT', '齿轮参数表：模数 m=2，齿数 z=20')] }],
  })
  const brokenPlusLegacyParams = paramsOf(brokenPlusLegacy)
  check('G3.5 gear.params: broken native table + only a valid legacy TEXT table → unknown (legacy cannot compensate)',
    `${brokenPlusLegacyParams.ok}|${brokenPlusLegacyParams.detail.includes('handle 2B')}`, 'null|true')

  // Fix round 1 (reviewer Important 1 / F-04:164 / AC-F04-6:176 / analysis §3.5):
  // readable-invalid native + broken table + NO complete valid native table →
  // ok:null unknown. Read-table capability failure is judged BEFORE the
  // readable-invalid field error: the broken table could itself be the gear table.
  const invalidPlusBroken = nativeDrawing([
    nativeTable(withoutSymbol(straightDumpCells, 'x'), { handle: '2X' }),
    nativeTable(cloneCells(straightDumpCells), { handle: '2Y', complete: false, readError: 'GetText failed' }),
  ], { tableReadErrors: ['handle 2Y: GetText failed'] })
  const invalidPlusBrokenAnalysis = analysisOf(invalidPlusBroken).tables
  const invalidPlusBrokenParams = paramsOf(invalidPlusBroken)
  check('G3.5 fix1 repro: 2X readable/missing-x + 2Y complete=false/GetText failed + no valid complete table → gear.params ok:null (not false/error)',
    `${invalidPlusBrokenParams.ok}|${invalidPlusBrokenParams.severity}`, 'null|error')
  check('G3.5 fix1 repro: the two-table setup really is one readable-invalid native table (2X) + one unreadable native table (2Y)',
    `${invalidPlusBrokenAnalysis.length}|${invalidPlusBrokenAnalysis[0]?.handle}|${invalidPlusBrokenAnalysis[0]?.readable}|${invalidPlusBrokenAnalysis[0]?.complete}|${JSON.stringify(invalidPlusBrokenAnalysis[0]?.missingFields)}|${invalidPlusBrokenAnalysis[1]?.handle}|${invalidPlusBrokenAnalysis[1]?.readable}|${invalidPlusBrokenAnalysis[1]?.complete}|${JSON.stringify(invalidPlusBrokenAnalysis[1]?.missingFields)}`,
    '2|2X|true|false|["x"]|2Y|false|false|[]')
  check('G3.5 fix1 repro: unknown detail names broken handle 2Y and says read failed/incomplete, not a field-validation error on 2X',
    `${invalidPlusBrokenParams.detail.includes('handle 2Y')}|${invalidPlusBrokenParams.detail.includes('读表失败')}|${invalidPlusBrokenParams.detail.includes('回读不完整')}|${invalidPlusBrokenParams.detail.includes('不折成 pass')}|${invalidPlusBrokenParams.detail.includes('字段校验失败')}`,
    'true|true|true|true|false')

  // No read failure at all: a readable-invalid native table alone still fails
  // with false/error naming its handle and missing field.
  const readableInvalidOnly = nativeDrawing([nativeTable(withoutSymbol(straightDumpCells, 'x'), { handle: '2X' })])
  const readableInvalidOnlyParams = paramsOf(readableInvalidOnly)
  check('G3.5 fix1: readable-invalid native without any read failure remains false/error naming handle 2X and missing x',
    `${readableInvalidOnlyParams.ok}|${readableInvalidOnlyParams.severity}|${readableInvalidOnlyParams.detail.includes('原生 TABLE handle 2X')}|${readableInvalidOnlyParams.detail.includes('缺失字段 x')}`,
    'false|error|true|true')

  // A complete valid native table exists alongside readable-invalid + broken:
  // the read failure no longer blocks (validNatives>0), and the readable-invalid
  // table still makes the row false/error (brief: any readable invalid → error).
  const invalidPlusBrokenPlusValid = nativeDrawing([
    nativeTable(withoutSymbol(straightDumpCells, 'x'), { handle: '2X' }),
    nativeTable(cloneCells(straightDumpCells), { handle: '2Y', complete: false, readError: 'GetText failed' }),
    nativeTable(cloneCells(straightDumpCells), { handle: '2Z', complete: true, readError: '' }),
  ], { tableReadErrors: ['handle 2Y: GetText failed'] })
  const mixedValidParams = paramsOf(invalidPlusBrokenPlusValid)
  check('G3.5 fix1 mix: readable-invalid 2X + broken 2Y + complete valid 2Z → false/error on readable-invalid 2X (valid table does not mask it)',
    `${mixedValidParams.ok}|${mixedValidParams.severity}|${mixedValidParams.detail.includes('原生 TABLE handle 2X')}|${mixedValidParams.detail.includes('缺失字段 x')}|${mixedValidParams.detail.includes('字段校验失败')}`,
    'false|error|true|true|true')

  // Only a complete valid native table + a broken table → still true with the
  // bad table explicitly marked unused (also for a broken non-gear table).
  const validPlusBrokenNonGear = nativeDrawing([
    nativeTable(cloneCells(straightDumpCells), { handle: '2Z' }),
    nativeTable([['明细表', '', ''], ['序号', '名称', '数量']], { handle: 'BOMX', complete: false, readError: 'Rows failed' }),
  ], { tableReadErrors: ['handle BOMX: Rows failed'] })
  const validPlusBrokenNonGearParams = paramsOf(validPlusBrokenNonGear)
  check('G3.5 fix1 mix: complete valid native 2Z + unrelated broken BOMX (no readable-invalid) → true, bad table marked unused',
    `${validPlusBrokenNonGearParams.ok}|${validPlusBrokenNonGearParams.detail.includes('原生 TABLE handle 2Z')}|${validPlusBrokenNonGearParams.detail.includes('未采用')}|${validPlusBrokenNonGearParams.detail.includes('handle BOMX')}`,
    'true|true|true|true')
}

// ---------------------------------------------------------------------------
// 5. Summary
// ---------------------------------------------------------------------------
console.log('')
console.log(`G3.5 deliver-readback checks: ${checks - failures} passed, ${failures} failed (total ${checks})`)
if (failures > 0) {
  console.error(`FAILED: ${failures} check(s) failed`)
  process.exit(1)
}
console.log('ALL G3.5 DELIVER-READBACK TESTS PASSED')
