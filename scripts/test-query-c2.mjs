#!/usr/bin/env node
/**
 * v0.51.0 C2 offline gate: cad_query pagination/summary and renderResult (F-02/F-06).
 *
 * No AutoCAD is started. Covers:
 *   - renderResult: valid JSON, exact MAX_TEXT boundary, prefix-only trimming,
 *     metadata/warnings preservation, omitted/budgetExceeded, top-level arrays,
 *     unserializable values, and the "all tools stay JSON" sweep;
 *   - F-06.3 continuation: a rendered text/entities page can be followed through
 *     its new nextOffset without losing or duplicating items;
 *   - cad_query schema/docs/tool face;
 *   - host tool path against a fake worker: argument forwarding, key order,
 *     per-maxChars/summary cache keys, and render after host merging.
 *
 * Real worker text/entities/summary/window samples live in
 * scripts/test-query-c2-real.mjs and 中间/v0.51.0-c2/.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const read = rel => readFileSync(path.join(root, ...rel.split('/')), 'utf8')
let failures = 0
function check(label, actual, expected) {
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, actual) {
  check(label, Boolean(actual), true)
}
function checkSame(label, actual, expected) {
  check(label, JSON.stringify(actual), JSON.stringify(expected))
}
function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null) return fallback
  return Math.min(max, Math.max(min, Math.trunc(Number(value))))
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c2-offline-'))
const fakeWorker = path.join(tempDir, 'fake-c2-worker.ps1')
const configPath = path.join(tempDir, 'c2-config.json')
const logPath = path.join(tempDir, 'c2-requests.ndjson')

writeFileSync(fakeWorker, String.raw`param([switch]$Server, [string]$RequestFile)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Out([object]$payload) {
  $json = $payload | ConvertTo-Json -Depth 30 -Compress
  $bytes = $utf8.GetBytes($json + [string][char]10)
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}
function Handle-Request($req) {
  $log = [string]$env:DSH_C2_LOG
  if ($log) {
    [System.IO.File]::AppendAllText($log, (($req | ConvertTo-Json -Depth 30 -Compress) + [string][char]10), $utf8)
  }
  $cfg = ([System.IO.File]::ReadAllText([string]$env:DSH_C2_CFG, $utf8) | ConvertFrom-Json)
  $op = [string]$req.op
  if ($op -eq 'fingerprint') {
    $d = [ordered]@{
      name = 'C2目标.dwg'
      path = 'C:\fake\c2-target.dwg'
      saved = $true
      readOnly = $false
      activeLayout = 'Model'
      modelSpaceCount = 1
      paperSpaceCount = 0
      dbmod = 0
      fileSize = 0
      fileMtime = 0
    }
    return [ordered]@{ ok = $true; data = $d; warnings = @() }
  }
  if ($op -eq 'query') {
    $warnings = @()
    if ($null -ne $cfg.warnings) { $warnings = @($cfg.warnings) }
    return [ordered]@{ ok = $true; data = $cfg.query; warnings = $warnings }
  }
  return [ordered]@{ ok = $true; data = [ordered]@{ op = $op }; warnings = @() }
}
if ($RequestFile) {
  $request = ([System.IO.File]::ReadAllText($RequestFile, $utf8) | ConvertFrom-Json)
  Write-Out (Handle-Request $request)
} else {
  $reader = New-Object System.IO.StreamReader([System.IO.Console]::OpenStandardInput(), $utf8)
  while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $request = $line | ConvertFrom-Json
    $payload = Handle-Request $request
    if ($null -ne $request.id) { $payload.id = [int]$request.id }
    Write-Out $payload
  }
}
`, 'ascii')

process.env.DSH_AUTO_CAD_WORKER = fakeWorker
process.env.LOCALAPPDATA = path.join(tempDir, 'localappdata')
process.env.DSH_C2_CFG = configPath
process.env.DSH_C2_LOG = logPath
process.env.DSH_AUTO_CAD_NO_PWSH7_NOTICE = '1'
process.env.DSH_AUTO_CAD_NO_DIAGNOSTICS = '1'
process.env.DSH_AUTO_CAD_NO_BACKUP = '1'
delete process.env.DSH_AUTO_CAD_NO_DAEMON

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)
const render = (args, value) => __test.renderResult(args, value)
const renderJson = (args, value) => {
  const blocks = render(args, value)
  const block = blocks[0]
  return { blocks, text: block?.text ?? '', parsed: JSON.parse(block?.text ?? 'null') }
}
function configure(query, warnings) {
  const payload = { query }
  if (warnings !== undefined) payload.warnings = warnings
  writeFileSync(configPath, JSON.stringify(payload), 'utf8')
}
function clearLog() { writeFileSync(logPath, '', 'utf8') }
function readRequests() {
  try {
    return readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  } catch { return [] }
}
function summaryOf(rows) {
  const byType = {}
  const byLayer = {}
  for (const row of rows) {
    byType[row.type] = (byType[row.type] ?? 0) + 1
    byLayer[row.layer] = (byLayer[row.layer] ?? 0) + 1
  }
  return { byType, byLayer }
}
function sumValues(object) { return Object.values(object).reduce((sum, value) => sum + value, 0) }

// Pure worker oracles for F-06.3 continuation (the real PowerShell branch is
// asserted separately on AutoCAD). They follow F-02's page contract exactly.
function simulateTextPage(items, rawArgs = {}) {
  const limit = clampInt(rawArgs.limit, 1, 1000, 50)
  const offset = Math.max(0, Math.trunc(Number(rawArgs.offset ?? 0)))
  const maxChars = clampInt(rawArgs.maxChars, 1, 40000, 16000)
  const matches = []
  let used = 0
  for (let index = offset; index < items.length; index += 1) {
    if (matches.length >= limit) break
    const length = items[index].text.length
    if (matches.length > 0 && used + length > maxChars) break
    matches.push(items[index])
    used += length
  }
  const more = offset + matches.length < items.length
  return {
    what: 'text', total: items.length, truncated: more,
    nextOffset: more ? offset + matches.length : null, done: !more,
    matches, count: matches.length, offset, limit, maxChars,
    containsMatchesVisibleText: true, textIsRaw: true, dump: { hit: true, rows: items.length },
  }
}
function simulateEntitiesPage(items, rawArgs = {}) {
  const limit = clampInt(rawArgs.limit, 1, 1000, 100)
  const offset = Math.max(0, Math.trunc(Number(rawArgs.offset ?? 0)))
  const after = items.filter(item => item.index >= offset)
  const page = after.slice(0, limit)
  const more = after.length > page.length
  return {
    what: 'entities', total: rawArgs.total ?? items.length, matched: items.length,
    returned: page.length, truncated: more, nextOffset: more ? after[limit].index : null,
    done: !more, entities: page, offset, limit,
    summary: summaryOf(items), dump: { hit: true, rows: items.length },
  }
}

try {
  // ---------------------------------------------------------------- F-06 pure
  {
    const small = { ok: true, text: '丙', nested: { a: [1, 2, 3] } }
    const smallText = JSON.stringify(small, null, 2)
    const blocks = render({}, small)
    check('F-06.1: small value is one text block', `${blocks.length}|${blocks[0].type}`, '1|text')
    check('F-06.1: small value is byte-identical JSON', blocks[0].text === smallText, true)

    const sized = { ok: true, note: '' }
    const baseLength = JSON.stringify(sized, null, 2).length
    sized.note = 'x'.repeat(12000 - baseLength)
    const exact = JSON.stringify(sized, null, 2)
    check('F-06.1: exact MAX_TEXT fixture is 12000 chars', exact.length, 12000)
    check('F-06.1: exactly 12000 stays byte-identical', render({}, sized)[0].text === exact, true)
    sized.note += 'y'
    const over = renderJson({}, sized)
    check('F-06.2: 12001 triggers the JSON envelope', over.parsed.ok && over.parsed.note === sized.note, true)
    check('F-06.2: metadata-only overflow keeps omitted=0 and flags budgetExceeded', `${over.parsed.omitted}|${over.parsed.budgetExceeded}`, '0|true')
    check('F-06.2: metadata-only overflow keeps all metadata', over.text.includes(sized.note), true)
  }

  {
    const matches = Array.from({ length: 50 }, (_, i) => ({
      index: i, type: 'AcDbMText', text: `条目${i}-` + '字'.repeat(240), handle: `M${i}`, position: [i, 0, 0],
    }))
    const warnings = ['警告甲：保留', '警告乙：一个字也不能丢']
    const value = {
      what: 'text', total: 100, truncated: true, nextOffset: 50, done: false,
      matches, count: 50, offset: 0, limit: 50, maxChars: 16000, warnings,
    }
    const originalText = JSON.stringify(value, null, 2)
    const { text, parsed } = renderJson({ what: 'text' }, value)
    checkTrue('F-06.2: large text result exceeds old MAX_TEXT', originalText.length > 12000)
    checkTrue('F-06.2: large text result JSON.parse succeeds', parsed && typeof parsed === 'object')
    checkTrue('F-06.2: large text result <= MAX_TEXT', text.length <= 12000)
    check('F-06.2: old half-JSON truncation marker is gone', /结果已截断（完整长度/.test(text), false)
    checkSame('F-06.2: non-array metadata is unchanged', {
      what: parsed.what, total: parsed.total, offset: parsed.offset, limit: parsed.limit, maxChars: parsed.maxChars,
      truncated: parsed.truncated, nextOffset: parsed.nextOffset, done: parsed.done, count: parsed.count,
      warnings: parsed.warnings,
    }, {
      what: 'text', total: 100, offset: 0, limit: 50, maxChars: 16000,
      truncated: true, nextOffset: parsed.nextOffset, done: false, count: parsed.matches.length,
      warnings,
    })
    check('F-06.2: kept matches are a strict prefix', parsed.matches.every((item, i) => JSON.stringify(item) === JSON.stringify(matches[i])), true)
    checkTrue('F-06.2: matches actually trimmed (n < 50)', parsed.matches.length < 50)
    check('F-06.2: omitted equals removed items', parsed.omitted, 50 - parsed.matches.length)
    check('F-06.2: ordinary trimming does not set budgetExceeded', Object.hasOwn(parsed, 'budgetExceeded'), false)
    check('F-02.1: metadata keys precede matches after render', ['total', 'truncated', 'nextOffset', 'done'].every(key => parsed[key] !== undefined && Object.keys(parsed).indexOf(key) < Object.keys(parsed).indexOf('matches')), true)
  }

  {
    const warnings = ['w'.repeat(13000)]
    const value = {
      ok: true, truncated: false, nextOffset: null, done: true, warnings,
      matches: [{ index: 0, text: 'a' }, { index: 1, text: 'b' }], total: 2,
    }
    const { text, parsed } = renderJson({ what: 'text' }, value)
    check('F-06.2: warnings array is protected metadata', parsed.warnings.length === 1 && parsed.warnings[0] === warnings[0], true)
    checkTrue('F-06.2: metadata larger than MAX_TEXT gives valid JSON over budget', parsed && text.length > 12000)
    check('F-06.2: metadata overflow flags budgetExceeded', parsed.budgetExceeded, true)
    checkTrue('F-06.2: paginated array keeps at least one item', parsed.matches.length >= 1)
  }

  {
    const huge = {
      what: 'text', total: 3, truncated: true, nextOffset: 1, done: false,
      matches: [{ index: 0, type: 'AcDbMText', text: '巨'.repeat(12500), handle: 'BIG', position: [0, 0, 0] }],
      count: 1, offset: 0, limit: 50, maxChars: 16000, warnings: [],
    }
    const { text, parsed } = renderJson({ what: 'text' }, huge)
    check('F-06.2: a single over-budget item is kept whole', parsed.matches.length === 1 && parsed.matches[0].text === huge.matches[0].text, true)
    check('F-06.2: single over-budget item flags budgetExceeded', parsed.budgetExceeded, true)
    checkTrue('F-06.2: single over-budget item still yields valid JSON', text.length > 12000 && parsed.ok !== false)
    check('F-06.3: untrimmed matches keep worker pagination fields', `${parsed.count}|${parsed.nextOffset}|${parsed.truncated}|${parsed.done}|${parsed.omitted}`, '1|1|true|false|0')
  }

  {
    const alpha = Array.from({ length: 70 }, (_, i) => ({ i, text: 'A'.repeat(220) }))
    const beta = Array.from({ length: 6 }, (_, i) => ({ i, text: 'B'.repeat(40) }))
    const value = {
      ok: true, truncated: false, nextOffset: null, done: true, warnings: ['保留'],
      alpha, beta, summary: { keep: '原样' }, note: '元数据',
    }
    const { text, parsed } = renderJson({}, value)
    checkTrue('F-06.2: multiple arrays result is <= MAX_TEXT', text.length <= 12000)
    check('F-06.2: longest array is trimmed first', parsed.alpha.length < alpha.length && parsed.beta.length === beta.length, true)
    check('F-06.2: kept prefixes keep order/content', parsed.alpha.every((item, i) => item.i === i && item.text === alpha[i].text) && parsed.beta.every((item, i) => item.i === i), true)
    check('F-06.2: omitted sums removed items across arrays', parsed.omitted, (alpha.length - parsed.alpha.length) + (beta.length - parsed.beta.length))
    check('F-06.2: non-paginated metadata is not rewritten', `${parsed.truncated}|${parsed.nextOffset}|${parsed.done}|${parsed.warnings[0]}|${parsed.summary.keep}`, 'false|null|true|保留|原样')
  }

  {
    const issues = Array.from({ length: 120 }, (_, i) => ({ id: `I${i}`, detail: '问'.repeat(140) }))
    const value = { ok: true, truncated: false, nextOffset: null, done: true, summary: { total: 120 }, warnings: ['W'], issues }
    const { text, parsed } = renderJson({}, value)
    checkTrue('F-06.2: non-query tool large array stays <= MAX_TEXT', text.length <= 12000)
    checkTrue('F-06.2: non-query tool keeps a non-empty issues prefix', parsed.issues.length >= 1 && parsed.issues.length < issues.length)
    check('F-06.2: non-query tool omitted is exact', parsed.omitted, issues.length - parsed.issues.length)
    check('F-06.2: non-query tool business truncated/nextOffset/done untouched', `${parsed.truncated}|${parsed.nextOffset}|${parsed.done}`, 'false|null|true')
  }

  {
    const arr = Array.from({ length: 100 }, (_, i) => ({ i, text: '数'.repeat(250) }))
    const { text, parsed } = renderJson({}, arr)
    checkTrue('F-06.2: top-level array is wrapped with items/omitted', Array.isArray(parsed.items) && parsed.items.length >= 1 && parsed.items.length < arr.length && parsed.omitted === arr.length - parsed.items.length)
    checkTrue('F-06.2: top-level array remains valid JSON within budget', text.length <= 12000 && parsed.items.every((item, i) => item.i === i))
    const single = renderJson({}, ['Z'.repeat(13000)])
    check('F-06.2: top-level single huge item keeps one item and budgetExceeded', `${single.parsed.items.length}|${single.parsed.omitted}|${single.parsed.budgetExceeded}`, '1|0|true')
    const primitive = renderJson({}, 'Q'.repeat(12500))
    check('F-06.2: huge primitive is kept inside valid JSON', primitive.parsed.value.length === 12500 && primitive.parsed.budgetExceeded === true, true)
  }

  {
    const cyclic = {}
    cyclic.self = cyclic
    for (const [label, value] of [['cyclic', cyclic], ['BigInt', { n: 1n }], ['undefined', undefined]]) {
      const blocks = render({}, value)
      let parsed = null
      let threw = false
      try { parsed = JSON.parse(blocks[0].text) } catch { threw = true }
      check(`F-06.2: ${label} renders as valid JSON error object`, `${threw}|${blocks.length}|${parsed?.ok}|${parsed?.error}|${parsed?.truncated}`, 'false|1|false|RESULT_NOT_SERIALIZABLE|true')
    }
  }

  {
    const tools = __test.toolList()
    let allOk = true
    let checked = 0
    for (const tool of tools) {
      const value = {
        ok: true, truncated: false, nextOffset: null, done: true, matched: 1, total: 1,
        warnings: ['工具保留'], items: Array.from({ length: 160 }, (_, i) => ({ i, payload: `${tool.name}-` + 'x'.repeat(180) })),
      }
      try {
        const parsed = JSON.parse(render({}, value)[0].text)
        checked += 1
        if (parsed.warnings[0] !== '工具保留' || parsed.items.length < 1 || parsed.omitted !== 160 - parsed.items.length
          || parsed.truncated !== false || parsed.nextOffset !== null || parsed.done !== true) allOk = false
      } catch { allOk = false }
    }
    check('F-06.2: all 39 tool-shaped oversized outputs parse as valid JSON with metadata intact', `${checked}|${allOk}`, '39|true')
  }

  // ------------------------------------------- F-06.3 continuation (text)
  {
    const items = Array.from({ length: 100 }, (_, i) => ({
      index: i, type: i % 4 === 0 ? 'AcDbText' : 'AcDbMText',
      text: `T${String(i).padStart(3, '0')}-` + '汉字'.repeat(100) + '🙂'.repeat(i % 3),
      handle: `T${i}`, position: [i, 1, 0],
    }))
    let offset = 0
    let pages = 0
    let trimmedPages = 0
    let exactNext = true
    let validMeta = true
    const seen = []
    while (pages < 50) {
      const args = { what: 'text', limit: 50, maxChars: 16000, offset }
      const worker = simulateTextPage(items, args)
      const { parsed } = renderJson(args, worker)
      pages += 1
      const omitted = worker.count - parsed.matches.length
      if (omitted > 0) {
        trimmedPages += 1
        if (parsed.omitted !== omitted || parsed.count !== parsed.matches.length
          || parsed.nextOffset !== worker.offset + parsed.matches.length
          || parsed.truncated !== true || parsed.done !== false) exactNext = false
      }
      if (parsed.total !== items.length || parsed.offset !== worker.offset || parsed.limit !== 50
        || parsed.maxChars !== 16000 || parsed.count !== parsed.matches.length
        || parsed.done !== (parsed.nextOffset === null) || parsed.truncated !== !parsed.done) validMeta = false
      seen.push(...parsed.matches.map(item => item.index))
      if (parsed.done) break
      if (!Number.isInteger(parsed.nextOffset) || parsed.nextOffset <= offset) { validMeta = false; break }
      offset = parsed.nextOffset
    }
    checkTrue('F-06.3 text: render actually trimmed pages', trimmedPages > 0)
    checkTrue('F-06.3 text: trimmed page count/nextOffset/truncated/done sync', exactNext)
    checkTrue('F-06.3 text: every rendered page keeps consistent pagination metadata', validMeta)
    check('F-06.3 text: following rendered nextOffset yields all 100 matches once and in order', `${pages > 1}|${seen.length}|${new Set(seen).size}|${seen.every((v, i) => v === i)}`, 'true|100|100|true')
  }

  {
    const items = Array.from({ length: 45 }, (_, i) => ({
      index: i, type: 'AcDbMText', text: `尾页${i}-` + '长文本'.repeat(90), handle: `L${i}`, position: [0, i, 0],
    }))
    const firstArgs = { what: 'text', limit: 50, maxChars: 16000, offset: 0 }
    const workerFirst = simulateTextPage(items, firstArgs)
    const first = renderJson(firstArgs, workerFirst).parsed
    check('F-06.3 text: worker last page truncated:false becomes true when render trims', `${workerFirst.truncated}|${first.truncated}|${first.done}|${first.nextOffset === first.count}`, 'false|true|false|true')
    const seen = [...first.matches.map(item => item.index)]
    let offset = first.nextOffset
    let pages = 1
    let done = first.done
    while (!done && pages < 20) {
      const args = { what: 'text', limit: 50, maxChars: 16000, offset }
      const page = renderJson(args, simulateTextPage(items, args)).parsed
      seen.push(...page.matches.map(item => item.index))
      pages += 1
      done = page.done
      if (!done) offset = page.nextOffset
    }
    check('F-06.3 text: final-page trim continuation still recovers all 45 matches', `${done}|${seen.length}|${new Set(seen).size}|${seen.every((v, i) => v === i)}`, 'true|45|45|true')
  }

  {
    const value = {
      what: 'text', total: 2, truncated: false, nextOffset: null, done: true,
      matches: [{ index: 0, text: 'a' }, { index: 1, text: 'b' }], count: 2, offset: 0, limit: 50,
      maxChars: 16000, issues: Array.from({ length: 200 }, (_, i) => ({ i, detail: 'x'.repeat(100) })),
    }
    const { parsed } = renderJson({ what: 'text' }, value)
    check('F-06.3: trimming a non-matches array leaves text pagination fields intact', parsed.matches.length === 2 && parsed.count === 2 && parsed.nextOffset === null && parsed.truncated === false && parsed.done === true && parsed.omitted > 0, true)
  }

  // --------------------------------------- F-06.3 continuation (entities)
  {
    const items = Array.from({ length: 90 }, (_, i) => ({
      index: i * 5 + 2, type: i % 2 ? 'AcDbMText' : 'AcDbLine', handle: `E${i}`,
      layer: i % 3 ? '0' : '标注层', color: 256, linetype: 'ByLayer',
      payload: `实体${i}-` + '内容'.repeat(85) + 'x'.repeat(45),
    }))
    const expectedSummary = summaryOf(items)
    let offset = items[0].index
    let pages = 0
    let trimmedPages = 0
    let nextExact = true
    let summaryKept = true
    let countsKept = true
    const seen = []
    while (pages < 100) {
      const args = { what: 'entities', limit: 40, offset }
      const worker = simulateEntitiesPage(items, { ...args, total: 123 })
      const { parsed } = renderJson(args, worker)
      pages += 1
      if (parsed.returned !== parsed.entities.length) countsKept = false
      if (JSON.stringify(parsed.summary) !== JSON.stringify(expectedSummary)) summaryKept = false
      if (parsed.matched !== items.length || parsed.total !== 123 || parsed.offset !== worker.offset) countsKept = false
      if (parsed.omitted > 0) {
        trimmedPages += 1
        const firstOmitted = worker.entities[parsed.returned]
        if (!firstOmitted || parsed.nextOffset !== firstOmitted.index
          || parsed.truncated !== true || parsed.done !== false || parsed.omitted !== worker.entities.length - parsed.returned) nextExact = false
      }
      if (parsed.done !== (parsed.nextOffset === null) || parsed.truncated !== !parsed.done) countsKept = false
      seen.push(...parsed.entities.map(item => item.handle))
      if (parsed.done) break
      if (!Number.isInteger(parsed.nextOffset) || parsed.nextOffset <= offset) { countsKept = false; break }
      offset = parsed.nextOffset
    }
    checkTrue('F-06.3 entities: render trimmed at least one page', trimmedPages > 0)
    checkTrue('F-06.3 entities: returned/nextOffset/truncated/done sync to first omitted entity index', nextExact)
    checkTrue('F-06.3 entities: summary stays full-layout on every rendered page', summaryKept)
    checkTrue('F-06.3 entities: total/matched/offset/returned invariants hold', countsKept)
    check('F-06.3 entities: following rendered nextOffset yields all 90 entities once and in order', `${pages > 1}|${seen.length}|${new Set(seen).size}|${seen.every((v, i) => v === 'E' + i)}`, 'true|90|90|true')
  }

  {
    const noFirstIndex = {
      what: 'entities', total: 20, matched: 3, returned: 3, truncated: false, nextOffset: null, done: true,
      entities: [
        { index: 10, type: 'AcDbLine', handle: 'A', payload: 'A'.repeat(6000) },
        { type: 'AcDbLine', handle: 'B', payload: 'B'.repeat(6000) },
        { index: 12, type: 'AcDbLine', handle: 'C', payload: 'C'.repeat(1000) },
      ],
      offset: 10, limit: 3, summary: { byType: { AcDbLine: 3 }, byLayer: { '0': 3 } },
    }
    const { parsed } = renderJson({ what: 'entities' }, noFirstIndex)
    check('F-06.3 entities: missing first-omitted index falls back to last kept index+1', `${parsed.returned}|${parsed.nextOffset}|${parsed.truncated}|${parsed.done}`, '1|11|true|false')
    check('F-06.3 entities: missing-index fallback still keeps matched/total/summary', `${parsed.matched}|${parsed.total}|${parsed.summary.byType.AcDbLine}`, '3|20|3')
  }

  {
    const noIndexes = {
      what: 'entities', total: 20, matched: 2, returned: 2, truncated: false, nextOffset: null, done: true,
      entities: [{ handle: 'A', payload: 'A'.repeat(7000) }, { handle: 'B', payload: 'B'.repeat(7000) }],
      offset: 7, limit: 2, summary: { byType: {}, byLayer: {} },
    }
    const { parsed } = renderJson({ what: 'entities' }, noIndexes)
    check('F-06.3 entities: no indexes falls back to offset+n', `${parsed.returned}|${parsed.nextOffset}|${parsed.truncated}|${parsed.done}`, '1|8|true|false')
  }

  // ---------------------------------------------------------- schema contract
  {
    const schemas = __test.toolSchemas()
    const query = schemas.cad_query
    const props = query.properties
    const tools = __test.toolList()
    const desc = tools.reduce((sum, tool) => sum + tool.description.length, 0)
    const schemaChars = tools.reduce((sum, tool) => sum + tool.schemaChars, 0)
    check('C2 schema: tools/core/routes remain 39/17/16', `${tools.length}/${__test.coreToolNames().length}/${__test.panelRoutePaths().length}`, '39/17/16')
    check('C2 face: total stays within 33,500', `${schemaChars + desc <= 33500}|${schemaChars + desc}|${desc}|${schemaChars}`, 'true|33486|3828|29658')
    check('C2 schema: cad_query.what enum still has 9 kinds', props.what.enum.length, 9)
    check('C2 schema: limit keeps 1..1000', `${props.limit.type}|${props.limit.minimum}|${props.limit.maximum}`, 'integer|1|1000')
    checkTrue('C2 schema: limit says text default 50, others default 100, 1000, truncated',
      /1000/.test(props.limit.description) && /截断|truncated/.test(props.limit.description)
      && /text[^。；]*默认\s*50/.test(props.limit.description) && /其[它他][^。；]*默认\s*100/.test(props.limit.description))
    checkTrue('C2 schema: offset description names both semantics and nextOffset',
      /text\s*=\s*匹配序号/.test(props.offset.description) && /entities\s*=\s*空间序号/.test(props.offset.description) && /nextOffset/.test(props.offset.description))
    check('C2 schema: maxChars is integer 1..40000', `${props.maxChars.type}|${props.maxChars.minimum}|${props.maxChars.maximum}|${props.maxChars.default ?? ''}`, 'integer|1|40000|')
    checkTrue('C2 schema: maxChars says text-only, default 16000', /text/.test(props.maxChars.description) && /16000/.test(props.maxChars.description))
    check('C2 schema: summary is boolean, no unsupported default keyword needed', `${props.summary.type}|${props.summary.default ?? ''}`, 'boolean|')
    checkTrue('C2 schema: summary says entities-only full-layout counts and default false', /entities/.test(props.summary.description) && /(全量|全布局|全命中|匹配)/.test(props.summary.description) && /默认\s*false/.test(props.summary.description))
    check('C2 schema: refresh unchanged', props.refresh.type, 'boolean')
  }

  // -------------------------------------------------- schema / docs / static
  {
    const workerText = read('cad-worker.ps1')
    const guide = read('docs/guide.md')
    const limits = read('docs/limits.md')
    const pkg = JSON.parse(read('package.json'))
    checkTrue('C2 wiring: offline suite is wired into test:offline', String(pkg.scripts?.['test:offline'] ?? '').includes('node scripts/test-query-c2.mjs'))
    const textBlock = workerText.slice(workerText.indexOf("        'text' {"), workerText.indexOf("        'entities' {"))
    const at = (block, pattern) => block.search(pattern)
    const textMatchesAt = at(textBlock, /\bmatches\s+= \$hits\b/)
    checkTrue('C2 static text: worker has total/maxChars and metadata ahead of matches',
      textBlock.length > 0 && textMatchesAt > 0
      && /\btotal\s+= \$total\b/.test(textBlock) && /\bmaxChars\s+= \$maxChars\b/.test(textBlock)
      && /\btruncated\s+= \$hasMore\b/.test(textBlock) && /\bnextOffset\s+= \$nextOffsetValue\b/.test(textBlock)
      && /\bdone\s+= \(-not \$hasMore\)/.test(textBlock)
      && at(textBlock, /\btotal\s+= \$total\b/) < textMatchesAt
      && at(textBlock, /\btruncated\s+= \$hasMore\b/) < textMatchesAt
      && at(textBlock, /\bnextOffset\s+= \$nextOffsetValue\b/) < textMatchesAt
      && at(textBlock, /\bdone\s+= \(-not \$hasMore\)/) < textMatchesAt)
    const entitiesBlock = workerText.slice(workerText.indexOf("        'entities' {"), workerText.indexOf("        'bbox' {"))
    checkTrue('C2 static entities: worker returns total/matched/returned/done/summary and clamps limit to >=1',
      entitiesBlock.length > 0 && /\bmatched\s+= \$matchedCount\b/.test(entitiesBlock)
      && /\bdone\s+= \(-not \$truncated\)/.test(entitiesBlock)
      && entitiesBlock.includes('if ($limit -lt 1) { $limit = 1 }')
      && entitiesBlock.includes('if ($wantSummary) { $data.summary = $summaryObject }'))
    checkTrue('C2 docs guide: describes text/entities pagination and both offset meanings',
      guide.includes('maxChars') && guide.includes('byType') && guide.includes('byLayer')
      && /匹配序号/.test(guide) && /空间序号|空间位置/.test(guide))
    checkTrue('C2 docs limits: obsolete "text 不返回 total" is removed and new pagination limits documented',
      !limits.includes('只给 `truncated`/`nextOffset`，不返回 total') && limits.includes('maxChars') && limits.includes('summary'))
  }

  // ----------------------------------------------- host tool path (fake worker)
  const exec = { signal: undefined }
  const runQuery = args => __test.runTool(__test.findTool('cad_query'), args, exec)
  try {
    const textData = {
      what: 'text', total: 3, truncated: true, nextOffset: 2, done: false,
      matches: [
        { index: 3, type: 'AcDbText', text: '甲', handle: 'A', position: [1, 2, 3] },
        { index: 5, type: 'AcDbText', text: '乙', handle: 'B', position: [4, 5, 6] },
      ],
      count: 2, offset: 0, limit: 2, maxChars: 16000,
      containsMatchesVisibleText: true, textIsRaw: true, dump: { hit: false, rows: 9 },
    }
    configure(textData, ['假 worker 警告'])
    clearLog()
    const args = { what: 'text', contains: '甲', limit: 2, maxChars: 16000 }
    const first = await runQuery(args)
    const firstReq = readRequests().find(req => req.op === 'query')
    check('C2 host: text args pass through maxChars/limit/contains', `${firstReq?.args?.maxChars}|${firstReq?.args?.limit}|${firstReq?.args?.contains}`, '16000|2|甲')
    check('C2 host: worker metadata/order and warnings survive callCad', `${first.ok}|${first.total}|${first.nextOffset}|${first.matches.length}|${first.warnings?.[0]}`, 'true|3|2|2|假 worker 警告')
    const rendered = renderJson(args, first)
    const keys = Object.keys(rendered.parsed)
    const matchPos = keys.indexOf('matches')
    check('C2 host: merged result key order keeps total/truncated/nextOffset/done before matches',
      ['total', 'truncated', 'nextOffset', 'done'].every(key => keys.indexOf(key) >= 0 && keys.indexOf(key) < matchPos), true)

    clearLog()
    configure({ ...textData, matches: [{ index: 99, text: '新', handle: 'N', position: [0, 0, 0] }], total: 1, count: 1, nextOffset: null, truncated: false, done: true })
    const cached = await runQuery(args)
    const cachedReqs = readRequests()
    check('C2 host cache: identical args hit host cache without a query RPC', `${cached.cache?.hit}|${typeof cached.cache?.ageMs}|${cachedReqs.filter(req => req.op === 'query').length}`, 'true|number|0')
    check('C2 host cache: cached value is the original envelope', cached.matches?.[0]?.handle, 'A')
    const varied = await runQuery({ ...args, maxChars: 16001 })
    const variedReq = readRequests().filter(req => req.op === 'query').at(-1)
    check('C2 host cache: changing maxChars misses cache and reaches worker', `${varied.cache?.hit}|${variedReq?.args?.maxChars}|${varied.matches?.[0]?.handle}`, 'false|16001|N')
    __test.invalidateDrawingCaches()

    const entitiesData = {
      what: 'entities', total: 12, matched: 3, returned: 2, truncated: true, nextOffset: 8, done: false,
      entities: [
        { type: 'AcDbLine', handle: 'E1', layer: '0', index: 2 },
        { type: 'AcDbLine', handle: 'E2', layer: '0', index: 5 },
      ],
      summary: { byType: { AcDbLine: 3 }, byLayer: { '0': 3 } },
      offset: 0, limit: 2, dump: { hit: true, rows: 13 },
    }
    configure(entitiesData)
    clearLog()
    const entArgs = { what: 'entities', summary: true, type: 'line', limit: 2 }
    const entFirst = await runQuery(entArgs)
    const entReq = readRequests().find(req => req.op === 'query')
    check('C2 host: entities summary/type/limit forwarded and summary returned',
      `${entReq?.args?.summary}|${entReq?.args?.type}|${entReq?.args?.limit}|${entFirst.summary?.byType?.AcDbLine}|${entFirst.summary?.byLayer?.['0']}`, 'true|line|2|3|3')
    clearLog()
    configure({ ...entitiesData, total: 99, matched: 99, summary: { byType: { AcDbCircle: 99 }, byLayer: { X: 99 } } })
    const entCached = await runQuery(entArgs)
    check('C2 host cache: identical summary query hits cache (summary included in key)', `${entCached.cache?.hit}|${readRequests().filter(req => req.op === 'query').length}|${entCached.summary?.byType?.AcDbLine}`, 'true|0|3')
    const { summary: _omittedSummary, ...noSummaryData } = entitiesData
    configure({ ...noSummaryData, total: 99, matched: 99 })
    const entNoSummary = await runQuery({ what: 'entities', type: 'line', limit: 2 })
    check('C2 host cache: omitting summary is a different request/cache entry', `${entNoSummary.cache?.hit}|${entNoSummary.total}|${Object.hasOwn(entNoSummary, 'summary')}`, 'false|99|false')
    __test.invalidateDrawingCaches()

    // Host pass-through + render sync in one path.
    const bigMatches = Array.from({ length: 50 }, (_, i) => ({
      index: i, type: 'AcDbMText', text: `合${i}-` + '长'.repeat(230), handle: `H${i}`, position: [i, 0, 0],
    }))
    configure({
      what: 'text', total: 70, truncated: true, nextOffset: 50, done: false,
      matches: bigMatches, count: 50, offset: 0, limit: 50, maxChars: 16000,
      containsMatchesVisibleText: true, textIsRaw: true, dump: { hit: true, rows: 70 },
    }, ['保留这条警告'])
    const e2eArgs = { what: 'text', limit: 50, maxChars: 16000, contains: '长' }
    const e2eValue = await runQuery(e2eArgs)
    const e2e = renderJson(e2eArgs, e2eValue).parsed
    check('C2 host+render: text page trimmed with synced count/nextOffset/truncated/done',
      `${e2e.omitted > 0}|${e2e.count === e2e.matches.length}|${e2e.nextOffset}|${e2e.truncated}|${e2e.done}|${e2e.total}`,
      `true|true|${e2e.matches.length}|true|false|70`)
    check('C2 host+render: host-added metadata and warnings survive truncation', `${e2e.warnings?.[0]}|${typeof e2e.cache?.hit}|${typeof e2e.elapsedMs}`, '保留这条警告|boolean|number')
    __test.invalidateDrawingCaches()

    const bigEntities = Array.from({ length: 40 }, (_, i) => ({
      index: i * 7 + 3, type: 'AcDbMText', handle: `GE${i}`, layer: i % 2 ? '0' : 'B',
      payload: '实'.repeat(240) + i,
    }))
    configure({
      what: 'entities', total: 80, matched: 40, returned: 40, truncated: false, nextOffset: null, done: true,
      entities: bigEntities, offset: 3, limit: 40,
      summary: { byType: { AcDbMText: 40 }, byLayer: { '0': 20, B: 20 } },
    })
    const entE2EArgs = { what: 'entities', limit: 40, summary: true }
    const entE2EValue = await runQuery(entE2EArgs)
    const entE2E = renderJson(entE2EArgs, entE2EValue).parsed
    check('C2 host+render: entities page trimmed to first-omitted index',
      `${entE2E.omitted > 0}|${entE2E.returned === entE2E.entities.length}|${entE2E.nextOffset}|${bigEntities[entE2E.returned]?.index}|${entE2E.truncated}|${entE2E.done}`,
      `true|true|${entE2E.nextOffset}|${entE2E.nextOffset}|true|false`)
    check('C2 host+render: entities total/matched/summary unchanged while trimmed', `${entE2E.total}|${entE2E.matched}|${entE2E.summary.byType.AcDbMText}|${sumValues(entE2E.summary.byLayer)}`, '80|40|40|40')
  } finally {
    try { __test.stopDaemon() } catch { /* best effort */ }
  }
} catch (error) {
  failures += 1
  console.error('C2 offline test crashed:', error?.stack ?? error)
} finally {
  try { __test.stopDaemon() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
}

if (failures > 0) {
  console.error(`${failures} test(s) failed`)
  process.exit(1)
}
console.log('ALL TESTS PASSED')
