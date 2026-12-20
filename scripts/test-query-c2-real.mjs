#!/usr/bin/env node
/**
 * v0.51.0 C2 real-AutoCAD gate: cad_query pagination/summary (F-02) + renderResult
 * continuation on real worker pages (F-06.3).
 *
 * Opt-in: set DSH_AUTO_CAD_QUERY_REAL=1. Drives the real PowerShell worker in
 * server mode and creates one temporary drawing under the OS temp folder; it
 * only closes drawings whose path is inside that temp folder. Raw samples are
 * written to 中间/v0.51.0-c2/real-query-evidence.json (override with
 * DSH_AUTO_CAD_C2_EVIDENCE).
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.env.DSH_AUTO_CAD_QUERY_REAL !== '1') {
  console.log('SKIP - set DSH_AUTO_CAD_QUERY_REAL=1 to run the real AutoCAD C2 query gate')
  process.exit(0)
}
if (process.platform !== 'win32') {
  console.error('test-query-c2-real requires Windows and AutoCAD')
  process.exit(1)
}

const root = path.resolve(import.meta.dirname, '..')
const workerScript = path.join(root, 'cad-worker.ps1')
const evidencePath = process.env.DSH_AUTO_CAD_C2_EVIDENCE
  ? path.resolve(process.env.DSH_AUTO_CAD_C2_EVIDENCE)
  : path.join(root, '中间', 'v0.51.0-c2', 'real-query-evidence.json')
const tempDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-c2-real-'))
const tempDwg = path.join(tempDir, 'c2-query-real.dwg')
const SESSION_ID = 'c2-query-real'
const SESSION_TAG = 'c2queryreal'

const { __test } = await import(pathToFileURL(path.join(root, 'index.js')).href)

let failures = 0
let checks = 0
function check(label, actual, expected) {
  checks += 1
  const ok = actual === expected
  if (!ok) failures += 1
  console.log(`${ok ? 'ok' : 'FAIL'} - ${label}${ok ? '' : ` (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`)
}
function checkTrue(label, actual) { check(label, Boolean(actual), true) }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}
function checkSame(label, actual, expected) { check(label, JSON.stringify(canonical(actual)), JSON.stringify(canonical(expected))) }
function assert(condition, message) { if (!condition) throw new Error(message) }
function keysBeforeMatches(object) {
  const keys = Object.keys(object ?? {})
  const matchAt = keys.indexOf('matches')
  return matchAt > 0 && ['total', 'truncated', 'nextOffset', 'done'].every(key => keys.indexOf(key) >= 0 && keys.indexOf(key) < matchAt)
}
function sumValues(object) { return Object.values(object ?? {}).reduce((sum, value) => sum + Number(value), 0) }
function pageSummary(page) {
  return {
    what: page.what, total: page.total, matched: page.matched, count: page.count, returned: page.returned,
    truncated: page.truncated, nextOffset: page.nextOffset, done: page.done,
    offset: page.offset, limit: page.limit, maxChars: page.maxChars,
    handles: (page.matches ?? page.entities ?? []).map(item => item.handle),
    keys: Object.keys(page),
  }
}

const evidence = { generatedAt: new Date().toISOString(), sessionId: SESSION_ID, tempDrawing: tempDwg, samples: {} }
let child = null
let stderr = ''
let buffer = ''
let nextId = 1
const pending = new Map()
let childError = null

function spawnWorker() {
  child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', workerScript, '-Server'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  child.on('error', error => { childError = error })
  child.on('exit', code => {
    childError = childError ?? new Error(`worker exited with code ${code}`)
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(childError)
    }
    pending.clear()
  })
  child.stdout.on('data', chunk => {
    buffer += chunk.toString()
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let payload
      try { payload = JSON.parse(line) } catch { continue }
      if (payload.event === 'progress') continue
      const item = pending.get(payload.id)
      if (!item) continue
      clearTimeout(item.timer)
      pending.delete(payload.id)
      if (payload.ok === true) {
        const data = payload.data ?? {}
        if (Array.isArray(payload.warnings) && payload.warnings.length > 0) data.warnings = payload.warnings
        item.resolve(data)
      } else {
        const where = payload.line ? ` [worker line ${payload.line}: ${String(payload.statement ?? '').trim()}]` : ''
        item.reject(new Error((payload.error || 'worker returned ok=false') + where))
      }
    }
  })
}

function request(op, args = {}, timeoutMs = 180000) {
  if (childError) return Promise.reject(childError)
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`worker op ${op} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ id, op, args, sessionId: SESSION_ID, sessionTag: SESSION_TAG })}\n`)
  })
}

async function query(args, timeoutMs = 180000) {
  return request('query', args, timeoutMs)
}

const layers = ['C2_TXT', 'C2_MTEXT', 'C2_ENT', 'C2_OTHER', 'C2_SPARSE']
const basicTexts = Array.from({ length: 3 }, (_, i) => `C2BASIC-${i}`)
const defaultTexts = Array.from({ length: 60 }, (_, i) => `C2DEF50-${String(i).padStart(2, '0')}`)
const budgetTexts = Array.from({ length: 10 }, (_, i) => {
  const prefix = `C2BUDGET-${i}-`
  return prefix + '甲'.repeat(100 - prefix.length)
})
const utfTexts = [
  'C2UTF-ASCII-' + 'A'.repeat(24),
  'C2UTF-中文-' + '汉'.repeat(24) + 'ＡＢ',
  'C2UTF-混合-' + 'B'.repeat(10) + '字'.repeat(10) + '１２３',
]
const hugeTexts = Array.from({ length: 2 }, (_, i) => `C2HUGE-${i}-` + '长'.repeat(700))
const renderTexts = Array.from({ length: 70 }, (_, i) => `C2RENDER-${String(i).padStart(2, '0')}-` + '长'.repeat(210))

const textEntities = [
  ...basicTexts.map((text, i) => ({ type: 'text', text, position: [0, i * 8], height: 3, layer: 'C2_TXT' })),
  ...defaultTexts.map((text, i) => ({ type: 'text', text, position: [100, i * 8], height: 3, layer: 'C2_TXT' })),
  ...budgetTexts.map((text, i) => ({ type: 'text', text, position: [200, i * 8], height: 3, layer: 'C2_TXT' })),
  ...utfTexts.map((text, i) => ({ type: 'text', text, position: [300, i * 8], height: 3, layer: 'C2_TXT' })),
]
const mtextEntities = [
  ...hugeTexts.map((text, i) => ({ type: 'mtext', text, position: [0, -30 - i * 12], width: 200, layer: 'C2_MTEXT' })),
  ...renderTexts.map((text, i) => ({ type: 'mtext', text, position: [400, -30 - i * 12], width: 200, layer: 'C2_MTEXT' })),
]
const shapeSpecs = [
  [{ type: 'line', start: [0, 0], end: [50, 50], layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'line', start: [0, 10], end: [50, 10], layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'line', start: [0, 20], end: [50, 20], layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'line', start: [0, 30], end: [50, 30], layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'line', start: [100, 100], end: [200, 100], layer: 'C2_OTHER' }, 'C2_OTHER'],
  [{ type: 'circle', center: [20, 20], radius: 5, layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'circle', center: [40, 40], radius: 8, layer: 'C2_ENT' }, 'C2_ENT'],
  [{ type: 'line', start: [0, 10], end: [10, 10], layer: 'C2_SPARSE' }, 'C2_SPARSE'],
  [{ type: 'circle', center: [500, 500], radius: 2, layer: 'C2_OTHER' }, 'C2_OTHER'],
  [{ type: 'line', start: [0, 20], end: [10, 20], layer: 'C2_SPARSE' }, 'C2_SPARSE'],
  [{ type: 'circle', center: [510, 500], radius: 2, layer: 'C2_OTHER' }, 'C2_OTHER'],
  [{ type: 'line', start: [0, 30], end: [10, 30], layer: 'C2_SPARSE' }, 'C2_SPARSE'],
  [{ type: 'circle', center: [520, 500], radius: 2, layer: 'C2_OTHER' }, 'C2_OTHER'],
]
const shapeEntities = shapeSpecs.map(([entity]) => entity)
const allEntities = [...textEntities, ...mtextEntities, ...shapeEntities]

async function closeOwnDrawings() {
  try {
    const listed = await request('file', { action: 'list' }, 60000)
    for (const doc of listed.documents ?? []) {
      if (String(doc.path ?? '').toLowerCase().startsWith(tempDir.toLowerCase())) {
        try { await request('file', { action: 'close', path: doc.path, discard: true }, 60000) } catch { /* best effort */ }
      }
    }
  } catch { /* best effort */ }
}

async function main() {
  spawnWorker()
  console.log('1. connect/start AutoCAD')
  await request('connect', { start: true, visible: true }, 240000)
  const status = await request('status', {}, 60000).catch(() => null)
  if (status) {
    evidence.autoCad = {
      connected: status.connected,
      appVersion: status.appVersion ?? status.version ?? null,
      appName: status.appName ?? status.product ?? null,
    }
  }
  let preRunNames = new Set()
  try {
    const pre = await request('file', { action: 'list' }, 60000)
    preRunNames = new Set((pre.documents ?? []).map(doc => String(doc.name ?? '').toLowerCase()))
  } catch { preRunNames = new Set() }

  console.log('2. create temporary drawing, layers and fixtures')
  const created = await request('file', { action: 'new' }, 120000)
  assert(created && typeof created === 'object', 'file new returned no object')
  await request('file', { action: 'save_as', path: tempDwg }, 120000)
  await request('layer', { action: 'create', layers: layers.map(name => ({ name })), dryRun: false }, 120000)
  const drawn = await request('draw', { entities: allEntities }, 240000)
  assert(Array.isArray(drawn.created) && drawn.created.length === allEntities.length,
    `draw created ${drawn.created?.length ?? 0} of ${allEntities.length}: ${JSON.stringify(drawn.failed ?? drawn).slice(0, 800)}`)
  const handles = drawn.created.map(item => String(item.handle))
  let cursor = 0
  const take = count => { const slice = handles.slice(cursor, cursor + count); cursor += count; return slice }
  const groups = {
    basic: take(basicTexts.length), default: take(defaultTexts.length), budget: take(budgetTexts.length),
    utf: take(utfTexts.length), huge: take(hugeTexts.length), render: take(renderTexts.length), shapes: take(shapeSpecs.length),
  }
  assert(cursor === handles.length, `handle cursor ${cursor} != ${handles.length}`)
  const expectedLines = shapeSpecs.map(([spec, _layer], index) => spec.type === 'line' ? groups.shapes[index] : null).filter(Boolean)
  const expectedSparse = shapeSpecs.map(([spec, layer], index) => spec.type === 'line' && layer === 'C2_SPARSE' ? groups.shapes[index] : null).filter(Boolean)
  const expectedMText = [...groups.huge, ...groups.render]
  evidence.fixture = {
    totalCreated: handles.length,
    groups: Object.fromEntries(Object.entries(groups).map(([key, list]) => [key, key === 'shapes' ? list.length : list.length])),
    expectedLines: expectedLines.length, expectedSparse: expectedSparse.length, expectedMText: expectedMText.length,
  }

  console.log('3. C2-01 text pagination basics/default/clamps')
  const basic1 = await query({ what: 'text', contains: 'C2BASIC', limit: 2 })
  evidence.samples.basic1 = pageSummary(basic1)
  check('C2-01 basic p1: total=3,count=2,truncated,nextOffset=2,done=false',
    `${basic1.total}|${basic1.count}|${basic1.truncated}|${basic1.nextOffset}|${basic1.done}`, '3|2|true|2|false')
  check('C2-01 basic p1: matches are first two in order', basic1.matches.map(item => item.handle).join(','), groups.basic.slice(0, 2).join(','))
  check('C2-01 basic p1: effective offset/limit/maxChars defaults', `${basic1.offset}|${basic1.limit}|${basic1.maxChars}`, '0|2|16000')
  check('C2-01 basic p1: raw flags retained', `${basic1.containsMatchesVisibleText}|${basic1.textIsRaw}`, 'true|true')
  checkTrue('C2-03 basic p1: total/truncated/nextOffset/done precede matches', keysBeforeMatches(basic1))
  checkTrue('C2-03 basic p1: matches precedes count and metadata is ordered as specified',
    Object.keys(basic1).slice(0, 5).join(',') === 'what,total,truncated,nextOffset,done' && Object.keys(basic1).indexOf('matches') < Object.keys(basic1).indexOf('count'))
  const basic2 = await query({ what: 'text', contains: 'C2BASIC', limit: 2, offset: basic1.nextOffset })
  evidence.samples.basic2 = pageSummary(basic2)
  check('C2-01 basic p2: one remaining hit, done=true,nextOffset=null',
    `${basic2.total}|${basic2.count}|${basic2.truncated}|${basic2.nextOffset}|${basic2.done}`, '3|1|false|null|true')
  check('C2-01 basic pages: no duplicate and no missing match', [...basic1.matches, ...basic2.matches].map(item => item.handle).join(','), groups.basic.join(','))
  const basicEmpty = await query({ what: 'text', contains: 'C2BASIC', offset: 3 })
  evidence.samples.basicEmpty = pageSummary(basicEmpty)
  check('C2-01 basic offset==total: empty page with done=true', `${basicEmpty.total}|${basicEmpty.count}|${basicEmpty.truncated}|${basicEmpty.nextOffset}|${basicEmpty.done}`, '3|0|false|null|true')
  const basicBeyond = await query({ what: 'text', contains: 'C2BASIC', offset: 99 })
  check('C2-01 basic offset>total: empty page, total preserved', `${basicBeyond.total}|${basicBeyond.count}|${basicBeyond.truncated}|${basicBeyond.nextOffset}|${basicBeyond.done}`, '3|0|false|null|true')
  checkTrue('C2-03 empty/beyond pages keep metadata before matches', keysBeforeMatches(basicEmpty) && keysBeforeMatches(basicBeyond))
  const basicNone = await query({ what: 'text', contains: 'C2_NO_SUCH_TOKEN' })
  evidence.samples.basicNone = pageSummary(basicNone)
  check('C2-01 contains no match: total=0, empty, done=true', `${basicNone.total}|${basicNone.count}|${basicNone.truncated}|${basicNone.nextOffset}|${basicNone.done}|${basicNone.limit}`, '0|0|false|null|true|50')

  const def1 = await query({ what: 'text', contains: 'C2DEF50' })
  evidence.samples.default1 = pageSummary(def1)
  check('C2-01 text default limit=50: first page count=50,total=60,nextOffset=50',
    `${def1.limit}|${def1.count}|${def1.total}|${def1.truncated}|${def1.nextOffset}|${def1.done}`, '50|50|60|true|50|false')
  const def2 = await query({ what: 'text', contains: 'C2DEF50', offset: def1.nextOffset })
  evidence.samples.default2 = pageSummary(def2)
  check('C2-01 text default second page: count=10,total=60,done',
    `${def2.count}|${def2.total}|${def2.truncated}|${def2.nextOffset}|${def2.done}`, '10|60|false|null|true')
  check('C2-01 default-limit pages collect all 60 exact hits', [...def1.matches, ...def2.matches].map(item => item.handle).join(','), groups.default.join(','))

  const clampLow = await query({ what: 'text', contains: 'C2BASIC', maxChars: 0, limit: 0, offset: -5 })
  evidence.samples.clampLow = pageSummary(clampLow)
  check('C2-02 low clamps: maxChars 0->1, limit 0->1, offset -5->0, first item always kept',
    `${clampLow.maxChars}|${clampLow.limit}|${clampLow.offset}|${clampLow.count}|${clampLow.nextOffset}|${clampLow.truncated}`, '1|1|0|1|1|true')
  const clampHigh = await query({ what: 'text', contains: 'C2BASIC', maxChars: 50000, limit: 5000 })
  evidence.samples.clampHigh = pageSummary(clampHigh)
  check('C2-02 high clamps: maxChars->40000, limit->1000', `${clampHigh.maxChars}|${clampHigh.limit}|${clampHigh.count}|${clampHigh.done}`, '40000|1000|3|true')

  console.log('4. C2-02 maxChars budgets, mixed UTF-16, oversize first item')
  const b350p1 = await query({ what: 'text', contains: 'C2BUDGET', limit: 10, maxChars: 350 })
  evidence.samples.budget350 = [pageSummary(b350p1)]
  check('C2-02 10x100/maxChars350: first page count=3,nextOffset=3,truncated',
    `${b350p1.total}|${b350p1.count}|${b350p1.truncated}|${b350p1.nextOffset}|${b350p1.done}|${b350p1.maxChars}`, '10|3|true|3|false|350')
  check('C2-02 10x100: each returned text is exactly 100 UTF-16 units', b350p1.matches.every(item => item.text.length === 100), true)
  const budgetSeen = [...b350p1.matches.map(item => item.handle)]
  let budgetOffset = b350p1.nextOffset
  for (let pageNo = 2; pageNo <= 10 && budgetOffset !== null; pageNo += 1) {
    const page = await query({ what: 'text', contains: 'C2BUDGET', limit: 10, maxChars: 350, offset: budgetOffset })
    evidence.samples.budget350.push(pageSummary(page))
    const expectedCount = pageNo === 4 ? 1 : 3
    check(`C2-02 maxChars350 page ${pageNo}: count=${expectedCount},total=10,no slice`,
      `${page.count}|${page.total}|${page.matches.every(item => item.text.length === 100)}`, `${expectedCount}|10|true`)
    check(`C2-02 maxChars350 page ${pageNo}: continuation flags`, `${page.done}|${page.nextOffset === null}|${page.truncated}`, pageNo === 4 ? 'true|true|false' : 'false|false|true')
    budgetSeen.push(...page.matches.map(item => item.handle))
    budgetOffset = page.nextOffset
  }
  check('C2-02 maxChars350 complete pages: 4 pages, 10 unique hits, exact order',
    `${evidence.samples.budget350.length}|${new Set(budgetSeen).size}|${budgetSeen.join(',') === groups.budget.join(',')}`, '4|10|true')

  const b400 = await query({ what: 'text', contains: 'C2BUDGET', limit: 10, maxChars: 400 })
  evidence.samples.budget400 = pageSummary(b400)
  check('C2-02 exact budget=400 accepts fourth item (sum==maxChars)', `${b400.count}|${b400.truncated}|${b400.nextOffset}`, '4|true|4')
  const b399 = await query({ what: 'text', contains: 'C2BUDGET', limit: 10, maxChars: 399 })
  evidence.samples.budget399 = pageSummary(b399)
  check('C2-02 budget=399 rejects fourth item (sum=maxChars+1)', `${b399.count}|${b399.truncated}|${b399.nextOffset}`, '3|true|3')

  const utfAll = await query({ what: 'text', contains: 'C2UTF', limit: 10, maxChars: 16000 })
  evidence.samples.utfAll = { ...pageSummary(utfAll), texts: utfAll.matches.map(item => item.text) }
  check('C2-02 mixed fixture: 3 matches on one page', `${utfAll.total}|${utfAll.count}|${utfAll.done}`, '3|3|true')
  check('C2-02 mixed fixture: raw text preserved for ASCII/Chinese/fullwidth', JSON.stringify(utfAll.matches.map(item => item.text)), JSON.stringify(utfTexts))
  const utfLengths = utfAll.matches.map(item => item.text.length)
  const exactUtfBudget = utfLengths[0] + utfLengths[1]
  const utfExact = await query({ what: 'text', contains: 'C2UTF', limit: 10, maxChars: exactUtfBudget })
  evidence.samples.utfExact = { ...pageSummary(utfExact), exactMaxChars: exactUtfBudget, rawLengths: utfLengths }
  check('C2-02 mixed UTF-16: sum of first two lengths fits exactly -> count=2,nextOffset=2',
    `${utfExact.maxChars}|${utfExact.count}|${utfExact.nextOffset}|${utfExact.truncated}|${utfExact.done}`, `${exactUtfBudget}|2|2|true|false`)
  const utfMinus = await query({ what: 'text', contains: 'C2UTF', limit: 10, maxChars: exactUtfBudget - 1 })
  evidence.samples.utfMinus = pageSummary(utfMinus)
  check('C2-02 mixed UTF-16: one char below sum -> longest prefix is only the first item',
    `${utfMinus.maxChars}|${utfMinus.count}|${utfMinus.nextOffset}|${utfMinus.truncated}`, `${exactUtfBudget - 1}|1|1|true`)

  const huge1 = await query({ what: 'text', contains: 'C2HUGE', limit: 50, maxChars: 10 })
  evidence.samples.huge1 = { ...pageSummary(huge1), firstTextLength: huge1.matches[0]?.text.length, expectedLength: hugeTexts[0].length }
  check('C2-02 first item over maxChars: returned whole, single item page advances by 1',
    `${huge1.total}|${huge1.maxChars}|${huge1.count}|${huge1.nextOffset}|${huge1.truncated}|${huge1.done}`, '2|10|1|1|true|false')
  check('C2-02 first item over maxChars: no character lost', `${huge1.matches[0]?.text.length}|${huge1.matches[0]?.text === hugeTexts[0]}`, `${hugeTexts[0].length}|true`)
  const huge2 = await query({ what: 'text', contains: 'C2HUGE', limit: 50, maxChars: 10, offset: huge1.nextOffset })
  evidence.samples.huge2 = { ...pageSummary(huge2), firstTextLength: huge2.matches[0]?.text.length }
  check('C2-02 oversize page 2: second whole item returned, done=true,nextOffset=null',
    `${huge2.count}|${huge2.nextOffset}|${huge2.truncated}|${huge2.done}|${huge2.matches[0]?.text === hugeTexts[1]}`, '1|null|false|true|true')

  console.log('5. C2-05 real worker pages through renderResult continuation')
  let renderOffset = 0
  const renderedTextSeen = []
  const renderedTextPages = []
  let renderedTrimmedPages = 0
  for (let pageNo = 1; pageNo <= 30; pageNo += 1) {
    const args = { what: 'text', contains: 'C2RENDER', limit: 50, maxChars: 16000, offset: renderOffset }
    const workerPage = await query(args)
    const rendered = JSON.parse(__test.renderResult(args, workerPage)[0].text)
    renderedTextPages.push({ ...pageSummary(rendered), omitted: rendered.omitted, textLength: __test.renderResult(args, workerPage)[0].text.length })
    checkTrue(`C2-05 rendered text page ${pageNo}: <= MAX_TEXT and valid keys-before-matches`, __test.renderResult(args, workerPage)[0].text.length <= 12000 && keysBeforeMatches(rendered))
    if ((rendered.omitted ?? 0) > 0) {
      renderedTrimmedPages += 1
      check(`C2-05 rendered text page ${pageNo}: count/nextOffset/truncated/done synced to rendered prefix`,
        `${rendered.count}|${rendered.nextOffset}|${rendered.truncated}|${rendered.done}|${rendered.total}`,
        `${rendered.matches.length}|${renderOffset + rendered.matches.length}|true|false|70`)
    }
    renderedTextSeen.push(...rendered.matches.map(item => item.handle))
    if (rendered.done) break
    renderOffset = rendered.nextOffset
  }
  evidence.samples.renderText = {
    pages: renderedTextPages, trimmedPages: renderedTrimmedPages, seen: renderedTextSeen.length,
    expected: groups.render.length, ordered: renderedTextSeen.join(',') === groups.render.join(','),
  }
  checkTrue('C2-05 real text: at least one worker page was trimmed by host renderer', renderedTrimmedPages > 0)
  check('C2-05 real text: rendered nextOffset continuation recovers all 70 items once in order',
    `${renderedTextSeen.length}|${new Set(renderedTextSeen).size}|${renderedTextSeen.join(',') === groups.render.join(',')}`, '70|70|true')

  console.log('6. C2-06/C2-07 entities counts, summary, paging and X1')
  const baseEntity = await query({ what: 'entities', limit: 1, summary: true })
  evidence.samples.entitiesBase = { ...pageSummary(baseEntity), summary: baseEntity.summary, firstEntityType: baseEntity.entities[0]?.type }
  const totalEntities = baseEntity.total
  check('C2-06 unfiltered: total=161 and matched===total', `${totalEntities}|${baseEntity.matched}|${totalEntities === baseEntity.matched}`, '161|161|true')
  check('C2-06 unfiltered: summary sums equal matched',
    `${sumValues(baseEntity.summary?.byType)}|${sumValues(baseEntity.summary?.byLayer)}|${baseEntity.matched}`, '161|161|161')
  checkSame('C2-06 unfiltered: byType counts match fixture', baseEntity.summary?.byType, { AcDbText: 76, AcDbMText: 72, AcDbLine: 8, AcDbCircle: 5 })
  checkSame('C2-06 unfiltered: byLayer counts match fixture', baseEntity.summary?.byLayer, { C2_TXT: 76, C2_MTEXT: 72, C2_ENT: 6, C2_OTHER: 4, C2_SPARSE: 3 })
  const defaultEntities = await query({ what: 'entities' })
  evidence.samples.entitiesDefault = pageSummary(defaultEntities)
  check('C2-06 entities default limit=100: returned=100,total=161,truncated,nextOffset advances',
    `${defaultEntities.limit}|${defaultEntities.returned}|${defaultEntities.total}|${defaultEntities.matched}|${defaultEntities.truncated}|${defaultEntities.done}|${Number.isInteger(defaultEntities.nextOffset) && defaultEntities.nextOffset > 0}`,
    '100|100|161|161|true|false|true')
  const clampedEntities = await query({ what: 'entities', limit: 5000, offset: -5 })
  evidence.samples.entitiesClamped = pageSummary(clampedEntities)
  check('C2-06 entities clamps: limit 5000->1000, offset -5->0, all 161 returned and done',
    `${clampedEntities.limit}|${clampedEntities.offset}|${clampedEntities.returned}|${clampedEntities.total}|${clampedEntities.matched}|${clampedEntities.truncated}|${clampedEntities.nextOffset}|${clampedEntities.done}`,
    '1000|0|161|161|161|false|null|true')

  const linePages = []
  const lineSeen = []
  let lineOffset = 0
  for (let pageNo = 1; pageNo <= 10; pageNo += 1) {
    const page = await query({ what: 'entities', type: 'line', limit: 2, offset: lineOffset, summary: true })
    linePages.push(page)
    check(`C2-06 line page ${pageNo}: total stays 161,matched stays 8, summary full-layout`,
      `${page.total}|${page.matched}|${sumValues(page.summary?.byType)}|${sumValues(page.summary?.byLayer)}|${JSON.stringify(page.summary?.byType)}`,
      '161|8|8|8|{"AcDbLine":8}')
    check(`C2-07 line page ${pageNo}: done/nextOffset/truncated consistent`, `${page.returned}|${page.truncated}|${page.done}|${page.done === (page.nextOffset === null)}`, `${page.entities.length}|${!page.done}|${page.done}|true`)
    lineSeen.push(...page.entities.map(item => item.handle))
    if (page.done) break
    checkTrue(`C2-07 line page ${pageNo}: nextOffset advances beyond offset`, Number.isInteger(page.nextOffset) && page.nextOffset > lineOffset)
    lineOffset = page.nextOffset
  }
  evidence.samples.lines = { pages: linePages.map(page => ({ ...pageSummary(page), summary: page.summary })), seen: lineSeen }
  check('C2-06/C2-07 line filter: all 8 matches recovered across pages in order without duplicates',
    `${linePages.length}|${lineSeen.length}|${new Set(lineSeen).size}|${lineSeen.join(',') === expectedLines.join(',')}`, '4|8|8|true')

  const circleEnt = await query({ what: 'entities', type: 'circle', layer: 'C2_ENT', limit: 10, offset: 0, summary: true })
  evidence.samples.circlesEnt = { ...pageSummary(circleEnt), summary: circleEnt.summary }
  check('C2-06 type+layer filter: total=161, matched=2, summary={AcDbCircle:2}/{C2_ENT:2}',
    `${circleEnt.total}|${circleEnt.matched}|${JSON.stringify(circleEnt.summary)}`, '161|2|{"byType":{"AcDbCircle":2},"byLayer":{"C2_ENT":2}}')
  const noSummary = await query({ what: 'entities', type: 'circle', limit: 1 })
  check('C2-06 summary omitted: response has no summary key', Object.hasOwn(noSummary, 'summary'), false)
  const falseSummary = await query({ what: 'entities', type: 'circle', limit: 1, summary: false })
  check('C2-06 summary:false: response has no summary key', Object.hasOwn(falseSummary, 'summary'), false)
  const none = await query({ what: 'entities', layer: 'C2_NOT_A_LAYER', limit: 10, summary: true })
  evidence.samples.entitiesNone = { ...pageSummary(none), summary: none.summary }
  check('C2-06 no match: matched=0,total=161,empty summary objects,done=true',
    `${none.total}|${none.matched}|${none.returned}|${none.truncated}|${none.nextOffset}|${none.done}|${JSON.stringify(none.summary)}`,
    '161|0|0|false|null|true|{"byType":{},"byLayer":{}}')

  const sparse = await query({ what: 'entities', layer: 'C2_SPARSE', limit: 10, summary: true })
  evidence.samples.sparseBase = { ...pageSummary(sparse), indexes: sparse.entities.map(item => item.index), summary: sparse.summary }
  check('C2-07 sparse base: 3 matches, indexes separated by interleaved entities',
    `${sparse.total}|${sparse.matched}|${sparse.returned}|${sparse.done}|${sparse.entities.map(item => item.handle).join(',') === expectedSparse.join(',')}`,
    `161|3|3|true|true`)
  const sparseIndexes = sparse.entities.map(item => item.index)
  checkTrue('C2-07 sparse fixture: later sparse rows are far apart', sparseIndexes[1] > sparseIndexes[0] + 1 && sparseIndexes[2] > sparseIndexes[1] + 1)

  const sparsePage1 = await query({ what: 'entities', layer: 'C2_SPARSE', limit: 1, offset: sparseIndexes[0], summary: true })
  evidence.samples.sparsePage1 = { ...pageSummary(sparsePage1), summary: sparsePage1.summary }
  check('C2-07 sparse limit1: page fills at first sparse hit; nextOffset is next sparse index (>offset)',
    `${sparsePage1.returned}|${sparsePage1.offset}|${sparsePage1.nextOffset}|${sparsePage1.truncated}|${sparsePage1.done}|${sparsePage1.nextOffset === sparseIndexes[1]}|${sparsePage1.nextOffset > sparseIndexes[0]}`,
    '1|' + sparseIndexes[0] + '|' + sparseIndexes[1] + '|true|false|true|true')
  const sparsePagingSeen = []
  let sparseOffset = sparseIndexes[0]
  let sparsePages = 0
  for (; sparsePages < 10; sparsePages += 1) {
    const page = await query({ what: 'entities', layer: 'C2_SPARSE', limit: 1, offset: sparseOffset, summary: true })
    check(`C2-07 sparse page ${sparsePages + 1}: summary/matched full-layout, returned=1`,
      `${page.total}|${page.matched}|${page.returned}|${sumValues(page.summary?.byLayer)}|${sumValues(page.summary?.byType)}`, '161|3|1|3|3')
    sparsePagingSeen.push(...page.entities.map(item => item.handle))
    if (page.done) break
    checkTrue(`C2-07 sparse page ${sparsePages + 1}: nextOffset > offset`, Number.isInteger(page.nextOffset) && page.nextOffset > sparseOffset)
    sparseOffset = page.nextOffset
  }
  evidence.samples.sparsePaging = { pages: sparsePages + 1, seen: sparsePagingSeen }
  check('C2-07 sparse limit1 continuation: all 3 matches recovered once, no stall',
    `${sparsePages + 1}|${sparsePagingSeen.length}|${new Set(sparsePagingSeen).size}|${sparsePagingSeen.join(',') === expectedSparse.join(',')}`, '3|3|3|true')
  const sparseAtLast = await query({ what: 'entities', layer: 'C2_SPARSE', limit: 1, offset: sparseIndexes[2], summary: true })
  evidence.samples.sparseAtLast = pageSummary(sparseAtLast)
  check('C2-07 sparse at last match index: returns it and finishes', `${sparseAtLast.returned}|${sparseAtLast.truncated}|${sparseAtLast.nextOffset}|${sparseAtLast.done}`, '1|false|null|true')
  const sparseAfterLast = await query({ what: 'entities', layer: 'C2_SPARSE', limit: 10, offset: sparseIndexes[2] + 1, summary: true })
  evidence.samples.sparseAfterLast = { ...pageSummary(sparseAfterLast), summary: sparseAfterLast.summary }
  check('C2-07 X1: offset after last sparse match -> empty page, truncated:false,nextOffset:null,done:true (no stall)',
    `${sparseAfterLast.returned}|${sparseAfterLast.matched}|${sparseAfterLast.total}|${sparseAfterLast.truncated}|${sparseAfterLast.nextOffset}|${sparseAfterLast.done}|${sumValues(sparseAfterLast.summary?.byLayer)}`,
    '0|3|161|false|null|true|3')

  const beyond = await query({ what: 'entities', limit: 10, offset: totalEntities + 20, summary: true })
  evidence.samples.entitiesBeyond = { ...pageSummary(beyond), summary: beyond.summary }
  check('C2-07 offset>total: empty page, matched/total/summary still full, done=true',
    `${beyond.returned}|${beyond.matched}|${beyond.total}|${beyond.truncated}|${beyond.nextOffset}|${beyond.done}|${sumValues(beyond.summary?.byType)}`,
    '0|161|161|false|null|true|161')

  const firstTwo = await query({ what: 'entities', limit: 2 })
  const limitZero = await query({ what: 'entities', limit: 0, offset: 0 })
  evidence.samples.limitZero = { ...pageSummary(limitZero), firstTwo: firstTwo.entities.map(item => ({ handle: item.handle, index: item.index })) }
  check('C2-07 limit:0 clamps to 1 and advances instead of stalling',
    `${limitZero.limit}|${limitZero.returned}|${limitZero.entities[0]?.handle === firstTwo.entities[0]?.handle}|${limitZero.truncated}|${limitZero.nextOffset === firstTwo.entities[1]?.index}|${limitZero.nextOffset > 0}`,
    '1|1|true|true|true|true')
  const afterLimitZero = await query({ what: 'entities', limit: 0, offset: limitZero.nextOffset })
  check('C2-07 limit:0 continuation returns the next entity', afterLimitZero.entities[0]?.handle, firstTwo.entities[1]?.handle)

  const windowExact = await query({ what: 'entities', type: 'line', layer: 'C2_SPARSE', window: [0, 15, 10, 25], limit: 10, summary: true })
  evidence.samples.windowExact = { ...pageSummary(windowExact), summary: windowExact.summary, windowScan: windowExact.windowScan, bbox: windowExact.entities[0]?.bbox }
  check('C2-06 window exact: only middle sparse line hit; total=161,matched=1',
    `${windowExact.total}|${windowExact.matched}|${windowExact.returned}|${windowExact.done}|${windowExact.nextOffset}|${JSON.stringify(windowExact.summary)}`,
    '161|1|1|true|null|{"byType":{"AcDbLine":1},"byLayer":{"C2_SPARSE":1}}')
  check('C2-06 window exact: windowScan reports all 3 candidates scanned, not truncated',
    `${windowExact.windowScan?.candidates}|${windowExact.windowScan?.scanned}|${windowExact.windowScan?.limit}|${windowExact.windowScan?.candidatesTruncated}`,
    '3|3|12000|false')
  checkTrue('C2-06 window exact: returned entity carries bbox', Array.isArray(windowExact.entities[0]?.bbox) && windowExact.entities[0].bbox.length === 4)

  const windowAll = await query({ what: 'entities', type: 'line', layer: 'C2_SPARSE', window: [-1, -1, 100, 100], limit: 1, summary: true })
  evidence.samples.windowAll = { ...pageSummary(windowAll), summary: windowAll.summary, windowScan: windowAll.windowScan }
  check('C2-06/C2-07 window paging: matched/summary full, nextOffset advances to next window hit',
    `${windowAll.matched}|${windowAll.returned}|${windowAll.truncated}|${windowAll.nextOffset}|${windowAll.done}|${sumValues(windowAll.summary?.byType)}|${windowAll.nextOffset === sparseIndexes[1]}`,
    '3|1|true|' + sparseIndexes[1] + '|false|3|true')
  const windowAll2 = await query({ what: 'entities', type: 'line', layer: 'C2_SPARSE', window: [-1, -1, 100, 100], limit: 1, offset: windowAll.nextOffset, summary: true })
  check('C2-07 window page 2: second hit returned, nextOffset points to third', `${windowAll2.returned}|${windowAll2.entities[0]?.handle === expectedSparse[1]}|${windowAll2.nextOffset}|${windowAll2.done}`, '1|true|' + sparseIndexes[2] + '|false')

  console.log('7. C2-05 real entities pages through renderResult continuation')
  let entRenderOffset = 0
  const renderedEntitiesSeen = []
  const renderedEntitiesPages = []
  let entTrimmedPages = 0
  for (let pageNo = 1; pageNo <= 20; pageNo += 1) {
    const args = { what: 'entities', type: 'mtext', limit: 40, offset: entRenderOffset, summary: true }
    const workerPage = await query(args)
    const block = __test.renderResult(args, workerPage)[0]
    const rendered = JSON.parse(block.text)
    renderedEntitiesPages.push({
      ...pageSummary(rendered), summary: rendered.summary, omitted: rendered.omitted, textLength: block.text.length,
      workerReturned: workerPage.returned, workerNextOffset: workerPage.nextOffset,
    })
    check(`C2-05 rendered entities page ${pageNo}: valid JSON <= MAX_TEXT`, block.text.length <= 12000, true)
    check(`C2-05 rendered entities page ${pageNo}: total=161,matched=72,summary full-layout`,
      `${rendered.total}|${rendered.matched}|${sumValues(rendered.summary?.byType)}|${sumValues(rendered.summary?.byLayer)}`, '161|72|72|72')
    check(`C2-05 rendered entities page ${pageNo}: returned matches entities length and done consistency`,
      `${rendered.returned}|${rendered.returned === rendered.entities.length}|${rendered.done === (rendered.nextOffset === null)}`, `${rendered.entities.length}|true|true`)
    if ((rendered.omitted ?? 0) > 0) {
      entTrimmedPages += 1
      const firstOmitted = workerPage.entities[rendered.returned]
      check(`C2-05 rendered entities page ${pageNo}: nextOffset=first omitted entity index,truncated:true,done:false`,
        `${rendered.nextOffset}|${firstOmitted?.index}|${rendered.truncated}|${rendered.done}|${rendered.omitted}`,
        `${firstOmitted?.index}|${firstOmitted?.index}|true|false|${workerPage.returned - rendered.returned}`)
    }
    renderedEntitiesSeen.push(...rendered.entities.map(item => item.handle))
    if (rendered.done) break
    entRenderOffset = rendered.nextOffset
  }
  evidence.samples.renderEntities = {
    pages: renderedEntitiesPages, trimmedPages: entTrimmedPages, seen: renderedEntitiesSeen.length,
    expected: expectedMText.length, ordered: renderedEntitiesSeen.join(',') === expectedMText.join(','),
  }
  checkTrue('C2-05 real entities: at least one worker page was trimmed by host renderer', entTrimmedPages > 0)
  check('C2-05 real entities: rendered nextOffset continuation recovers all 72 MTEXT once in order',
    `${renderedEntitiesSeen.length}|${new Set(renderedEntitiesSeen).size}|${renderedEntitiesSeen.join(',') === expectedMText.join(',')}`, '72|72|true')

  console.log('8. window 12000 candidate cap: lower-bound matched/summary and deep-page reachability')
  await request('file', { action: 'close', path: tempDwg, discard: true }, 60000)
  const tempCapDwg = path.join(tempDir, 'c2-window-cap.dwg')
  const capCreated = await request('file', { action: 'new' }, 120000)
  assert(capCreated && typeof capCreated === 'object', 'cap fixture file new returned no object')
  await request('file', { action: 'save_as', path: tempCapDwg }, 120000)
  await request('layer', { action: 'create', layers: [{ name: 'C2_CAP' }], dryRun: false }, 120000)
  const capLisp = [
    '(progn (setq c2i 0)',
    '  (repeat 12050',
    '    (entmake (list (cons 0 "LINE") (cons 8 "C2_CAP") (list 10 (float c2i) 0.0 0.0) (list 11 (float c2i) 1.0 0.0)))',
    '    (setq c2i (1+ c2i)))',
    '  "C2CAP-DONE")',
  ].join(' ')
  const capFill = await request('lisp', { code: capLisp, timeoutMs: 120000 }, 300000)
  evidence.samples.windowCapFixture = { result: capFill.result, entityDelta: capFill.entityDelta, count: 12050 }
  check('C2-06 cap fixture: LISP created 12050 lines', `${capFill.result}|${capFill.entityDelta}`, 'C2CAP-DONE|12050')
  const capWindow = [0, 0, 13000, 10]
  const capFirst = await query({ what: 'entities', window: capWindow, limit: 1, summary: true }, 300000)
  evidence.samples.windowCapFirst = {
    ...pageSummary(capFirst), summary: capFirst.summary, windowScan: capFirst.windowScan, warnings: capFirst.warnings ?? [],
  }
  check('C2-06 cap first page: total=12050,matched lower bound 12000,returned=1,nextOffset advances',
    `${capFirst.total}|${capFirst.matched}|${capFirst.returned}|${capFirst.truncated}|${capFirst.done}|${Number.isInteger(capFirst.nextOffset) && capFirst.nextOffset > 0}`,
    '12050|12000|1|true|false|true')
  check('C2-06 cap first page: summary sums equal matched and cover returned type/layer',
    `${sumValues(capFirst.summary?.byType)}|${sumValues(capFirst.summary?.byLayer)}|${capFirst.matched}|${JSON.stringify(capFirst.summary?.byType)}|${JSON.stringify(capFirst.summary?.byLayer)}`,
    '12000|12000|12000|{"AcDbLine":12000}|{"C2_CAP":12000}')
  check('C2-06 cap first page: windowScan marks the count cap honestly',
    `${capFirst.windowScan?.limit}|${capFirst.windowScan?.scanned}|${capFirst.windowScan?.candidatesTruncated}|${capFirst.windowScan?.candidates}`,
    '12000|12000|true|12050')
  checkTrue('C2-06 cap first page: existing warning present and points to nextOffset',
    Array.isArray(capFirst.warnings) && capFirst.warnings.some(text => String(text).includes('window query scanned the first 12000 matching entities only') && String(text).includes('continue with offset=' + capFirst.nextOffset)))

  const capOverlap = await query({ what: 'entities', window: capWindow, limit: 10, offset: 1, summary: true }, 300000)
  evidence.samples.windowCapOverlap = {
    ...pageSummary(capOverlap), summary: capOverlap.summary, windowScan: capOverlap.windowScan, warnings: capOverlap.warnings ?? [],
  }
  check('C2-06 cap overlap page: prefix hits ∪ page-slice hits deduped by handle (12000+12000-11999=12001)',
    `${capOverlap.total}|${capOverlap.matched}|${capOverlap.returned}|${capOverlap.nextOffset}|${capOverlap.truncated}|${capOverlap.done}|${sumValues(capOverlap.summary?.byType)}|${sumValues(capOverlap.summary?.byLayer)}`,
    '12050|12001|10|11|true|false|12001|12001')

  const capDeep = await query({ what: 'entities', window: capWindow, limit: 10, offset: 12025, summary: true }, 300000)
  evidence.samples.windowCapDeep = {
    ...pageSummary(capDeep), summary: capDeep.summary, windowScan: capDeep.windowScan, warnings: capDeep.warnings ?? [],
  }
  check('C2-06 cap deep page: matched is prefix 12000 ∪ deep slice 25 = 12025 (>= returned), summary includes returned hits',
    `${capDeep.total}|${capDeep.matched}|${capDeep.returned}|${sumValues(capDeep.summary?.byType)}|${sumValues(capDeep.summary?.byLayer)}|${capDeep.matched >= capDeep.returned}|${JSON.stringify(capDeep.summary?.byType)}|${JSON.stringify(capDeep.summary?.byLayer)}`,
    '12050|12025|10|12025|12025|true|{"AcDbLine":12025}|{"C2_CAP":12025}')
  check('C2-06 cap deep page: continues at next unreturned hit, not at old page boundary',
    `${capDeep.truncated}|${capDeep.done}|${capDeep.nextOffset}`,
    'true|false|12035')

  const capDone = await query({ what: 'entities', window: capWindow, limit: 10, offset: 12040, summary: true }, 300000)
  evidence.samples.windowCapDone = {
    ...pageSummary(capDone), summary: capDone.summary, windowScan: capDone.windowScan, warnings: capDone.warnings ?? [],
  }
  check('C2-06 cap final page: all 10 remaining hits returned, done=true,truncated=false,nextOffset=null',
    `${capDone.returned}|${capDone.truncated}|${capDone.nextOffset}|${capDone.done}|${capDone.matched}|${sumValues(capDone.summary?.byType)}`,
    '10|false|null|true|12010|12010')
  checkTrue('C2-06 cap final page: lower-bound warning remains but does not say continue with offset=null',
    Array.isArray(capDone.warnings) && capDone.warnings.some(text => String(text).includes('window query scanned the first 12000 matching entities only') && !String(text).includes('continue with offset=')))
  check('C2-06 cap final page: candidatesTruncated stays true because matched is still a lower bound',
    `${capDone.windowScan?.candidatesTruncated}|${capDone.windowScan?.candidates}|${capDone.windowScan?.scanned}`, 'true|10|10')

  const narrowWindow = [12024.5, -1, 12025.5, 2]
  const narrowFirst = await query({ what: 'entities', window: narrowWindow, limit: 1, summary: true }, 300000)
  evidence.samples.windowCapNarrowFirst = {
    ...pageSummary(narrowFirst), summary: narrowFirst.summary, windowScan: narrowFirst.windowScan, warnings: narrowFirst.warnings ?? [],
  }
  check('C2-06 cap narrow first page: no hit in first 12000 -> empty page advances to 12000 with lower bound 0',
    `${narrowFirst.total}|${narrowFirst.matched}|${narrowFirst.returned}|${narrowFirst.truncated}|${narrowFirst.done}|${narrowFirst.nextOffset}|${JSON.stringify(narrowFirst.summary)}`,
    '12050|0|0|true|false|12000|{"byType":{},"byLayer":{}}')
  checkTrue('C2-06 cap narrow first page: warning points to offset=12000',
    Array.isArray(narrowFirst.warnings) && narrowFirst.warnings.some(text => String(text).includes('window query scanned the first 12000 matching entities only') && String(text).includes('continue with offset=12000')))
  const narrowSecond = await query({ what: 'entities', window: narrowWindow, limit: 1, offset: narrowFirst.nextOffset, summary: true }, 300000)
  evidence.samples.windowCapNarrowSecond = {
    ...pageSummary(narrowSecond), summary: narrowSecond.summary, windowScan: narrowSecond.windowScan, warnings: narrowSecond.warnings ?? [],
  }
  check('C2-06/C2-07 cap narrow deep page: returned hit is counted in matched/summary (matched>=returned), done=true',
    `${narrowSecond.total}|${narrowSecond.matched}|${narrowSecond.returned}|${narrowSecond.entities[0]?.index === 12025}|${narrowSecond.truncated}|${narrowSecond.nextOffset}|${narrowSecond.done}|${JSON.stringify(narrowSecond.summary)}`,
    '12050|1|1|true|false|null|true|{"byType":{"AcDbLine":1},"byLayer":{"C2_CAP":1}}')
  checkTrue('C2-06 cap narrow deep page: warning remains without misleading continue hint',
    Array.isArray(narrowSecond.warnings) && narrowSecond.warnings.some(text => String(text).includes('window query scanned the first 12000 matching entities only') && !String(text).includes('continue with offset=')))

  evidence.checks = checks
  evidence.failures = failures
}

try {
  await main()
} catch (error) {
  failures += 1
  console.error('C2 REAL QUERY TEST FAILED:', error?.stack ?? error)
  if (stderr.trim()) console.error(stderr.trim().slice(-4000))
} finally {
  try { await closeOwnDrawings() } catch { /* best effort */ }
  try { child?.stdin?.end() } catch { /* best effort */ }
  try { child?.kill() } catch { /* best effort */ }
  try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ }
  try {
    const lockPath = path.join(os.tmpdir(), 'dsh-cad-acad.lock')
    const lockText = readFileSync(lockPath, 'utf8')
    if (lockText.includes(`"sessionTag":"${SESSION_TAG}"`)) rmSync(lockPath, { force: true })
  } catch { /* no lock or another session's lock */ }
  try {
    mkdirSync(path.dirname(evidencePath), { recursive: true })
    evidence.failures = failures
    evidence.checks = checks
    evidence.writtenAt = new Date().toISOString()
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), 'utf8')
    console.log(`evidence: ${evidencePath}`)
  } catch (error) {
    console.error('could not write evidence:', error?.message ?? error)
    failures += 1
  }
}
console.log(`C2 real query checks: ${checks}, failures: ${failures}`)
if (failures > 0) process.exit(1)
console.log('ALL C2 REAL QUERY TESTS PASSED')
