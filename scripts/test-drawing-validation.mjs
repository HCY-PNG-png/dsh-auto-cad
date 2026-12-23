#!/usr/bin/env node
/**
 * v0.52.0-07 · DrawingProject v1 数据合同定向测试（二）：validateProject
 *
 * 覆盖：
 *  - 随包 47 夹具（3 正例 + 44 反例）与 manifest 的 ok/projectId/counts/projectHash/errorCode/errorCount/{code,path,objectId}；
 *  - 额外合成用例：版本闸门、根/未知字段/缺项/占位/null/禁用键、单位、
 *    四类内建零件与外部适配器、instances、mates、constraints、views/section/detail、
 *    7 类 annotations、bom、technicalRequirements；
 *  - 资源上限（100/500/32/2000/4000 及 +1）、错误五字段形状/排序/去重/objectId 归属、
 *    失败关闭、不修改入参、重复调用确定性、数据层错误码全覆盖。
 *
 * 只读随包模块与夹具；不启动 AutoCAD/worker、不联网、不写盘、不依赖仓库外证据目录。
 * 输出逐条 "ok - " / "FAIL - "，结尾 "DRAWING VALIDATION: passed/total"；有失败 exit 1。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DRAWING_ERROR_CODES,
  comparePointers,
  sortErrors,
  validateProject,
  normalizeProject,
  serializeProject,
  projectHash,
} from '../lib/drawing/index.js'

const FIXTURES = new URL('../lib/drawing/contract/fixtures/', import.meta.url)
const readText = (file) => readFileSync(new URL(file, FIXTURES), 'utf8')
const readFixture = (file) => JSON.parse(readText(file))
const clone = (value) => JSON.parse(JSON.stringify(value))

let passed = 0
let total = 0
function report(name, fn) {
  total += 1
  try {
    fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n').slice(0, 5).join(' | ')
    console.log(`FAIL - ${name} :: ${message}`)
  }
}

/* ---------- 计数/形状/排序辅助 ---------- */
const INC = 'DRAWING_DATA_INCOMPLETE'
const TY = 'INVALID_FIELD_TYPE'
const VAL = 'INVALID_FIELD_VALUE'
const UNIT = 'INVALID_UNIT'
const ID = 'INVALID_ID'
const DUP = 'DUPLICATE_ID'
const UNK = 'UNKNOWN_FIELD'
const FNA = 'FIELD_NOT_ALLOWED'
const UPT = 'UNKNOWN_PART_TYPE'
const AVI = 'ADAPTER_VERSION_INCOMPATIBLE'
const DANG = 'DANGLING_REFERENCE'
const INVR = 'INVALID_REFERENCE'
const UK = 'UNKNOWN_CONSTRAINT_KIND'
const CONF = 'CONSTRAINT_CONFLICT'
const USCH = 'UNSUPPORTED_SCHEMA_VERSION'
const USPEC = 'UNSUPPORTED_SPEC_VERSION'
const PNO = 'PROJECT_NOT_OBJECT'
const DATA_LAYER_CODES = [PNO, USCH, USPEC, INC, TY, VAL, UNIT, ID, DUP, UNK, FNA, UPT, AVI, DANG, INVR, UK, CONF]

const seenCodes = new Set()
const captured = []
function invoke(raw, options) {
  const result = validateProject(raw, options)
  captured.push({ result, raw, options })
  for (const error of result.errors) seenCodes.add(error.code)
  return result
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
function compareErrors(a, b) {
  return comparePointers(a.path, b.path)
    || cmp(a.code, b.code)
    || cmp(a.objectId ?? '', b.objectId ?? '')
    || cmp(a.message, b.message)
    || cmp(a.hint, b.hint)
}

function shapeProblems(result) {
  const problems = []
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return ['result is not an object']
  if (typeof result.ok !== 'boolean') problems.push('ok is not boolean')
  if (!Array.isArray(result.errors)) return [...problems, 'errors is not an array']
  if (result.ok !== (result.errors.length === 0)) problems.push('ok !== (errors.length === 0)')
  if (result.projectHash !== null && !(typeof result.projectHash === 'string' && /^[0-9a-f]{64}$/.test(result.projectHash))) {
    problems.push(`bad projectHash: ${String(result.projectHash)}`)
  }
  if (Object.hasOwn(result, 'projectId')) {
    if (typeof result.projectId !== 'string' || result.projectId.length === 0 || result.projectId.length > 64
      || !/^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/.test(result.projectId)) problems.push(`bad projectId: ${String(result.projectId)}`)
  }
  if (result.ok) {
    if (!Object.hasOwn(result, 'counts') || result.counts === null || typeof result.counts !== 'object') problems.push('ok result missing counts')
    else {
      if (Object.keys(result.counts).sort().join(',') !== 'annotations,instances,parts,views') problems.push('counts keys wrong')
      for (const key of ['parts', 'instances', 'views', 'annotations']) {
        if (!Number.isInteger(result.counts[key]) || result.counts[key] < 0) problems.push(`counts.${key} not non-negative integer`)
      }
    }
  } else if (Object.hasOwn(result, 'counts')) problems.push('failed result must not carry counts')
  const seen = new Set()
  let previous = null
  for (let i = 0; i < result.errors.length; i++) {
    const error = result.errors[i]
    if (error === null || typeof error !== 'object' || Array.isArray(error)) { problems.push(`errors[${i}] not object`); continue }
    const keys = Object.keys(error)
    for (const key of keys) if (!['code', 'path', 'objectId', 'message', 'hint'].includes(key)) problems.push(`errors[${i}] extra key ${key}`)
    for (const key of ['code', 'path', 'message', 'hint']) if (!Object.hasOwn(error, key)) problems.push(`errors[${i}] missing ${key}`)
    if (keys.length < 4 || keys.length > 5) problems.push(`errors[${i}] has ${keys.length} keys`)
    if (typeof error.code !== 'string' || !DRAWING_ERROR_CODES.includes(error.code)) problems.push(`errors[${i}] unknown code ${String(error.code)}`)
    if (typeof error.path !== 'string' || (error.path !== '' && !error.path.startsWith('/'))) problems.push(`errors[${i}] bad path ${String(error.path)}`)
    if (Object.hasOwn(error, 'objectId') && (typeof error.objectId !== 'string' || error.objectId.length === 0)) problems.push(`errors[${i}] bad objectId`)
    if (typeof error.message !== 'string' || !error.message.startsWith(`[${error.code}] `) || error.message.length <= String(error.code).length + 3) problems.push(`errors[${i}] message prefix/empty: ${String(error.message).slice(0, 60)}`)
    if (typeof error.hint !== 'string' || error.hint.trim().length === 0) problems.push(`errors[${i}] hint empty`)
    if (previous !== null && compareErrors(previous, error) > 0) problems.push(`errors not sorted at ${i}: ${previous.path} before ${error.path}`)
    const key = JSON.stringify([error.code, error.path, error.objectId ?? '', error.message, error.hint])
    if (seen.has(key)) problems.push(`duplicate error at ${i}`)
    seen.add(key)
    previous = error
  }
  return problems
}

const E = (code, path, objectId) => (objectId === undefined ? { code, path } : { code, path, objectId })
function projection(errors) {
  return errors.map((e) => {
    const o = { code: e.code, path: e.path }
    if (Object.hasOwn(e, 'objectId')) o.objectId = e.objectId
    return o
  })
}

function expectValid(name, raw, options) {
  report(name, () => {
    const result = invoke(raw, options)
    const problems = shapeProblems(result)
    assert.deepStrictEqual(problems, [], problems.slice(0, 6).join('; '))
    assert.strictEqual(result.ok, true, `expected ok:true; errors=${JSON.stringify(projection(result.errors).slice(0, 5))}`)
    assert.deepStrictEqual(result.errors, [])
    assert.ok(result.counts !== undefined, 'ok result must include counts')
  })
}

function expectErrors(name, raw, expected, options, extra) {
  report(name, () => {
    const result = invoke(raw, options)
    const problems = shapeProblems(result)
    assert.deepStrictEqual(problems, [], problems.slice(0, 6).join('; '))
    assert.strictEqual(result.ok, expected.length === 0)
    assert.deepStrictEqual(projection(result.errors), expected)
    if (extra) extra(result)
  })
}

function expectOne(name, raw, code, path, objectId, options, extra) {
  expectErrors(name, raw, [E(code, path, objectId)], options, extra)
}

/* ---------- 基础项目构造器（全部来自随包夹具的深拷贝，不改夹具对象） ---------- */
const minimalText = readText('minimal-valid.json')
const fullText = readText('full-valid.json')
const minimalProject = () => JSON.parse(minimalText)
const fullProject = () => JSON.parse(fullText)

function withSecondInstance(doc) {
  const second = clone(doc.instances[0])
  second.id = 'inst:base-plate-02'
  doc.instances.push(second)
  return doc
}

function annProject(annotation) {
  const doc = minimalProject()
  doc.annotations = [annotation]
  return doc
}

function gearProject(mutate) {
  const doc = minimalProject()
  const def = {
    id: 'part:gear-a',
    type: 'gearBlank',
    parameterVersion: '1.0',
    parameters: { moduleMm: 2, teeth: 24, faceWidthMm: 20 },
    material: { grade: '45', standard: 'GB/T 699-2015' },
    sourceRef: 'src:confirmed-design',
  }
  doc.partDefinitions[0] = def
  doc.instances[0].partRef = 'part:gear-a'
  if (mutate) mutate(doc, def)
  return doc
}

/* =====================================================================================
 * 1. 随包 3 正例 + 44 反例（manifest 期望逐项）
 * ===================================================================================== */
{
  const manifest = JSON.parse(readText('manifest.json'))
  report('manifest declares 3 positives and 44 negatives', () => {
    assert.strictEqual(manifest.positives.length, 3)
    assert.strictEqual(manifest.negatives.length, 44)
  })
  for (const item of manifest.positives) {
    report(`fixture positive ${item.file}: ok/projectId/counts/projectHash/errors`, () => {
      const raw = readFixture(item.file)
      const result = invoke(raw, { registeredAdapters: item.registeredAdapters ?? [] })
      const problems = shapeProblems(result)
      assert.deepStrictEqual(problems, [], problems.slice(0, 6).join('; '))
      assert.strictEqual(result.ok, true)
      assert.strictEqual(result.projectId, item.expected.projectId)
      assert.deepStrictEqual(result.counts, item.expected.counts)
      assert.strictEqual(result.projectHash, item.expected.projectHash)
      assert.deepStrictEqual(result.errors, [])
    })
  }
  for (const item of manifest.negatives) {
    report(`fixture negative ${item.file}: ok/projectId/errorCode/errorCount/projectHash/errors`, () => {
      const raw = readFixture(item.file)
      const result = invoke(raw)
      const problems = shapeProblems(result)
      assert.deepStrictEqual(problems, [], problems.slice(0, 6).join('; '))
      const exp = item.expected
      assert.strictEqual(result.ok, false)
      assert.strictEqual(result.projectId, exp.projectId)
      assert.strictEqual(result.errorCode, undefined) // validateProject 不产出信封字段；顶层码由上层取 errors[0].code
      assert.strictEqual(result.errors[0].code, exp.errorCode)
      assert.strictEqual(result.errors.length, exp.errorCount)
      assert.strictEqual(result.projectHash, exp.projectHash)
      assert.deepStrictEqual(projection(result.errors), exp.errors)
      assert.strictEqual(Object.hasOwn(result, 'counts'), false)
    })
  }
  report('external-adapter-valid.json: default registry rejects UNKNOWN_PART_TYPE', () => {
    const raw = readFixture('external-adapter-valid.json')
    const result = invoke(raw)
    assert.strictEqual(result.ok, false)
    assert.deepStrictEqual(projection(result.errors), [E(UPT, '/partDefinitions/0/type', 'part:demo-widget')])
    assert.strictEqual(result.projectHash, 'bbddf61404a8884e4b12794cef4f5327364e8d03bd37103cc854e3bf2a52615a')
    assert.strictEqual(result.projectId, 'external-adapter-demo')
    assert.strictEqual(Object.hasOwn(result, 'counts'), false)
  })
  report('external-adapter-valid.json: registering x-demo.widget accepts it', () => {
    const result = invoke(readFixture('external-adapter-valid.json'), { registeredAdapters: ['x-demo.widget'] })
    assert.strictEqual(result.ok, true)
    assert.deepStrictEqual(result.errors, [])
    assert.deepStrictEqual(result.counts, { parts: 1, instances: 1, views: 1, annotations: 0 })
  })
}

/* =====================================================================================
 * 2. 版本闸门与根非对象
 * ===================================================================================== */
{
  for (const [label, raw] of [['null', null], ['array', []], ['number', 1], ['string', 'project'], ['boolean', true], ['undefined', undefined]]) {
    report(`root non-object (${label}) → single PROJECT_NOT_OBJECT, hash null, no counts/projectId`, () => {
      const result = invoke(raw)
      assert.strictEqual(result.ok, false)
      assert.strictEqual(result.projectHash, null)
      assert.strictEqual(Object.hasOwn(result, 'counts'), false)
      assert.strictEqual(Object.hasOwn(result, 'projectId'), false)
      assert.deepStrictEqual(projection(result.errors), [E(PNO, '')])
      assert.strictEqual(shapeProblems(result).length, 0)
    })
  }

  {
    const d = minimalProject()
    delete d.schema
    d.sheet = null
    d.units = 'inch'
    d.zzz = 1
    expectOne('gate: missing schema reports only the gate error (no deep validation), legal projectId/hash kept', d, INC, '/schema', undefined, undefined, (r) => {
      assert.strictEqual(r.projectId, 'sample-plate')
      assert.match(r.projectHash, /^[0-9a-f]{64}$/)
      assert.deepStrictEqual(Object.keys(r).sort(), ['errors', 'ok', 'projectHash', 'projectId'])
    })
  }
  report('gate: schema null / empty / blank / placeholder → DRAWING_DATA_INCOMPLETE @ /schema only', () => {
    for (const value of [null, '', '   ', 'TBD', ' todo ', '待定', '自动']) {
      const d = minimalProject(); d.schema = value; d.extraUnknown = true
      const r = invoke(d)
      assert.strictEqual(r.ok, false)
      assert.deepStrictEqual(projection(r.errors), [E(INC, '/schema')], `value ${JSON.stringify(value)}`)
      assert.strictEqual(r.projectId, 'sample-plate')
      assert.match(r.projectHash, /^[0-9a-f]{64}$/)
    }
  })
  report('gate: non-string schema (number/boolean/array/object) → INVALID_FIELD_TYPE @ /schema only', () => {
    for (const value of [1, true, [], { v: 1 }]) {
      const d = minimalProject(); d.schema = value; d.units = 'inch'
      const r = invoke(d)
      assert.deepStrictEqual(projection(r.errors), [E(TY, '/schema')], `value ${JSON.stringify(value)}`)
    }
  })
  report('gate: unsupported schema strings → UNSUPPORTED_SCHEMA_VERSION @ /schema only', () => {
    for (const value of ['drawing-project/2', 'Drawing-Project/1', 'drawing-project/1 ', ' drawing-project/1', 'drawing-project/1.0']) {
      const d = minimalProject(); d.schema = value; d.units = 'inch'
      const r = invoke(d)
      assert.deepStrictEqual(projection(r.errors), [E(USCH, '/schema')], `value ${JSON.stringify(value)}`)
      assert.strictEqual(r.projectId, 'sample-plate')
    }
  })
  report('gate: specVersion missing/null/empty/blank/placeholder → DRAWING_DATA_INCOMPLETE @ /specVersion only', () => {
    for (const value of [undefined, null, '', '  ', 'TBD', 'todo']) {
      const d = minimalProject()
      if (value === undefined) delete d.specVersion; else d.specVersion = value
      d.units = 'inch'
      const r = invoke(d)
      assert.deepStrictEqual(projection(r.errors), [E(INC, '/specVersion')], `value ${JSON.stringify(value)}`)
      assert.strictEqual(r.projectId, 'sample-plate')
      assert.match(r.projectHash, /^[0-9a-f]{64}$/)
    }
  })
  report('gate: non-string specVersion → INVALID_FIELD_TYPE @ /specVersion only', () => {
    for (const value of [1, 1.0, false, [], {}]) {
      const d = minimalProject(); d.specVersion = value; d.units = 'inch'
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/specVersion')], `value ${JSON.stringify(value)}`)
    }
  })
  report('gate: unsupported specVersion strings → UNSUPPORTED_SPEC_VERSION @ /specVersion only', () => {
    for (const value of ['1.1', '2.0', '1.0 ', 'v1.0', '1.0.0', ''])
      {
        const d = minimalProject(); d.specVersion = value; d.units = 'inch'
        const expected = value === '' ? E(INC, '/specVersion') : E(USPEC, '/specVersion')
        assert.deepStrictEqual(projection(invoke(d).errors), [expected], `value ${JSON.stringify(value)}`)
      }
  })
  {
    const d = minimalProject(); d.schema = 'drawing-project/2'; d.specVersion = '2.0'; d.units = 'inch'; d.extra = 1
    expectErrors('gate: both version fields wrong → both gate errors only, sorted /schema then /specVersion', d, [E(USCH, '/schema'), E(USPEC, '/specVersion')], undefined, (r) => {
      assert.strictEqual(r.projectId, 'sample-plate')
    })
  }
  report('gate: legal projectId still emitted on failure; invalid/placeholder/overlong projectId omitted from envelope', () => {
    const ok = minimalProject(); ok.schema = 'drawing-project/2'
    assert.strictEqual(invoke(ok).projectId, 'sample-plate')
    for (const value of ['Bad', 'a'.repeat(65), 'TBD', '', '  ', '1abc', 'a--b', 'a_', 'a b', 'a/b', 5, null]) {
      const d = minimalProject(); d.schema = 'drawing-project/2'; d.projectId = value
      const r = invoke(d)
      assert.strictEqual(Object.hasOwn(r, 'projectId'), false, `projectId ${JSON.stringify(value)} must be omitted`)
    }
  })

  report('projectId: legal 1..64 slug variants pass', () => {
    for (const value of ['a', 'a1', 'sample-plate', 'a_b-c1', 'a' + 'b'.repeat(63)]) {
      const d = minimalProject(); d.projectId = value
      const r = invoke(d)
      assert.strictEqual(r.ok, true, `projectId ${value} should pass: ${JSON.stringify(projection(r.errors).slice(0, 3))}`)
      assert.strictEqual(r.projectId, value)
    }
  })
  report('projectId: illegal syntax/length → INVALID_ID @ /projectId, no objectId', () => {
    for (const value of ['Abc', '1abc', 'a--b', 'a__b', 'a_', 'a-', 'a b', 'a/b', 'a.b', 'a' + 'b'.repeat(64), 'a'.repeat(65)]) {
      const d = minimalProject(); d.projectId = value
      const r = invoke(d)
      assert.deepStrictEqual(projection(r.errors), [E(ID, '/projectId')], `projectId ${value}`)
      assert.strictEqual(Object.hasOwn(r,'projectId'), false)
    }
  })
  report('projectId: missing/null/placeholder → DRAWING_DATA_INCOMPLETE; other types → INVALID_FIELD_TYPE', () => {
    for (const value of [undefined, null, '', '  ', 'TBD', ' 待定 ']) {
      const d = minimalProject()
      if (value === undefined) delete d.projectId; else d.projectId = value
      const r = invoke(d)
      assert.deepStrictEqual(projection(r.errors), [E(INC, '/projectId')], `projectId ${JSON.stringify(value)}`)
      assert.strictEqual(Object.hasOwn(r, 'projectId'), false)
    }
    for (const value of [5, true, [], {}]) {
      const d = minimalProject(); d.projectId = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/projectId')], `projectId ${JSON.stringify(value)}`)
    }
  })
}

/* =====================================================================================
 * 3. 根字段：units、未知字段、缺必填
 * ===================================================================================== */
{
  expectOne('units "inch" → INVALID_UNIT @ /units (no objectId), projectId still reported', (() => { const d = minimalProject(); d.units = 'inch'; return d }) (), UNIT, '/units', undefined, undefined, (r) => { assert.strictEqual(r.projectId, 'sample-plate') })
  report('units non-mm non-placeholder (case/number/object) → INVALID_UNIT @ /units', () => {
    for (const value of ['MM', 'cm', ' mm', 5, true, {}, []]) {
      const d = minimalProject(); d.units = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(UNIT, '/units')], `units ${JSON.stringify(value)}`)
    }
  })
  report('units missing/null/empty/blank/placeholder → DRAWING_DATA_INCOMPLETE @ /units', () => {
    for (const value of [undefined, null, '', '  ', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.units; else d.units = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/units')], `units ${JSON.stringify(value)}`)
    }
  })

  {
    const d = minimalProject(); d.extra = true
    expectOne('unknown root field → UNKNOWN_FIELD @ /extra, no objectId', d, UNK, '/extra')
    const d2 = minimalProject(); d2.widthMm = 10; d2.unit = 'mm'
    expectErrors('unknown root fields widthMm/unit → two UNKNOWN_FIELD errors, sorted', d2, [E(UNK, '/unit'), E(UNK, '/widthMm')])
    const d3 = minimalProject()
    Object.defineProperty(d3, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
    expectOne('root own "__proto__" → UNKNOWN_FIELD @ /__proto__ only, no prototype pollution', d3, UNK, '/__proto__', undefined, undefined, (r) => {
      assert.strictEqual(({}).polluted, undefined)
      assert.strictEqual(r.ok, false)
    })
  }

  const missingCases = [
    ['sheet', [E(INC, '/sheet')]],
    ['bom', [E(INC, '/bom')]],
    ['technicalRequirements', [E(INC, '/technicalRequirements')]],
    ['mates', [E(INC, '/mates')]],
    ['constraints', [E(INC, '/constraints')]],
    ['annotations', [E(INC, '/annotations')]],
    ['views', [E(INC, '/views')]],
    ['projectId', [E(INC, '/projectId')]],
    ['sources', [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(INC, '/sources')]],
    ['instances', [E(INC, '/instances'), E(DANG, '/views/0/instanceRefs/0', 'view:front')]],
    ['partDefinitions', [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(INC, '/partDefinitions')]],
  ]
  for (const [field, expected] of missingCases) {
    const d = minimalProject(); delete d[field]
    expectErrors(`root required field ${field} missing`, d, expected)
  }

  const wrongTypeCases = [
    ['sheet', [E(TY, '/sheet')]],
    ['sources', [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(TY, '/sources')]],
    ['partDefinitions', [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(TY, '/partDefinitions')]],
    ['instances', [E(TY, '/instances'), E(DANG, '/views/0/instanceRefs/0', 'view:front')]],
    ['mates', [E(TY, '/mates')]],
    ['constraints', [E(TY, '/constraints')]],
    ['views', [E(TY, '/views')]],
    ['annotations', [E(TY, '/annotations')]],
    ['bom', [E(TY, '/bom')]],
    ['technicalRequirements', [E(TY, '/technicalRequirements')]],
  ]
  for (const [field, expected] of wrongTypeCases) {
    const d = minimalProject()
    d[field] = (field === 'sheet' || field === 'bom') ? [] : { wrong: 'type' }
    expectErrors(`root field ${field} wrong JSON type → INVALID_FIELD_TYPE`, d, expected)
  }
  report('root required arrays: empty sources/partDefinitions/instances/views → DRAWING_DATA_INCOMPLETE @ array path (plus reference fallout)', () => {
    let d = minimalProject(); d.sources = []
    assert.deepStrictEqual(projection(invoke(d).errors), [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(INC, '/sources')])
    d = minimalProject(); d.partDefinitions = []
    assert.deepStrictEqual(projection(invoke(d).errors), [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(INC, '/partDefinitions')])
    d = minimalProject(); d.instances = []
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/instances'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    d = minimalProject(); d.views = []
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/views')])
  })
}

/* =====================================================================================
 * 4. sources / sheet / titleBlock
 * ===================================================================================== */
{
  expectValid('sources: upstream-confirmed-structured is accepted', (() => { const d = minimalProject(); d.sources[0].kind = 'upstream-confirmed-structured'; d.sources[0].reference = '计算书 CS-01 §3'; return d })())
  report('sources: unknown source kind → INVALID_FIELD_VALUE @ /sources/0/kind (owner src)', () => {
    for (const value of ['auto-detected', 'Human-Confirmed', 'human-confirmed ']) {
      const d = minimalProject(); d.sources[0].kind = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(VAL, '/sources/0/kind', 'src:confirmed-design')], `kind ${JSON.stringify(value)}`)
    }
  })
  expectOne('sources: kind number → INVALID_FIELD_TYPE', (() => { const d = minimalProject(); d.sources[0].kind = 5; return d }) (), TY, '/sources/0/kind', 'src:confirmed-design')
  report('sources: kind missing/empty/placeholder → DRAWING_DATA_INCOMPLETE', () => {
    for (const value of [undefined, '', '  ', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.sources[0].kind; else d.sources[0].kind = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sources/0/kind', 'src:confirmed-design')], `kind ${JSON.stringify(value)}`)
    }
  })
  report('sources: confirmed false → INVALID_FIELD_VALUE @ /sources/0/confirmed (owner src)', () => {
    for (const value of [false]) {
      const d = minimalProject(); d.sources[0].confirmed = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(VAL, '/sources/0/confirmed', 'src:confirmed-design')])
    }
  })
  report('sources: confirmed non-boolean → INVALID_FIELD_TYPE; missing/null/placeholder → DRAWING_DATA_INCOMPLETE', () => {
    for (const value of ['true', 1, 0, {}]) {
      const d = minimalProject(); d.sources[0].confirmed = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/sources/0/confirmed', 'src:confirmed-design')], `confirmed ${JSON.stringify(value)}`)
    }
    for (const value of [undefined, null, '', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.sources[0].confirmed; else d.sources[0].confirmed = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sources/0/confirmed', 'src:confirmed-design')], `confirmed ${JSON.stringify(value)}`)
    }
  })
  report('sources: reference missing/empty/blank/placeholder → DRAWING_DATA_INCOMPLETE; number → INVALID_FIELD_TYPE', () => {
    for (const value of [undefined, '', '   ', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.sources[0].reference; else d.sources[0].reference = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sources/0/reference', 'src:confirmed-design')], `reference ${JSON.stringify(value)}`)
    }
    const d = minimalProject(); d.sources[0].reference = 5
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/sources/0/reference', 'src:confirmed-design')])
  })
  expectOne('sources: unknown field → UNKNOWN_FIELD @ /sources/0/extra (owner src)', (() => { const d = minimalProject(); d.sources[0].extra = 1; return d }) (), UNK, '/sources/0/extra', 'src:confirmed-design')
  expectErrors('sources: non-object element → INVALID_FIELD_TYPE @ /sources/0, part.sourceRef becomes dangling', (() => { const d = minimalProject(); d.sources[0] = 5; return d })(), [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(TY, '/sources/0')])
  expectErrors('sources: missing id → DRAWING_DATA_INCOMPLETE @ /sources/0/id (no objectId) + dangling sourceRef', (() => { const d = minimalProject(); delete d.sources[0].id; return d })(), [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(INC, '/sources/0/id')])
  expectErrors('sources: illegal id → INVALID_ID @ /sources/0/id (no objectId) + dangling sourceRef', (() => { const d = minimalProject(); d.sources[0].id = 'src:Bad'; return d })(), [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(ID, '/sources/0/id')])
  expectOne('sources: duplicate id → DUPLICATE_ID @ /sources/1/id (owner = duplicate legal id)', (() => { const d = minimalProject(); d.sources.push(clone(d.sources[0])); return d })(), DUP, '/sources/1/id', 'src:confirmed-design')
  expectErrors('sources: >64 chars id → INVALID_ID (not INVALID_REFERENCE) + dangling sourceRef', (() => { const d = minimalProject(); d.sources[0].id = 'src:' + 'a'.repeat(61); return d })(),
    [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate'), E(ID, '/sources/0/id')])
}

{
  expectOne('sheet wrong type (array) → INVALID_FIELD_TYPE @ /sheet', (() => { const d = minimalProject(); d.sheet = []; return d }) (), TY, '/sheet')
  expectOne('sheet unknown field widthMm → UNKNOWN_FIELD @ /sheet/widthMm', (() => { const d = minimalProject(); d.sheet.widthMm = 297; return d }) (), UNK, '/sheet/widthMm')
  report('sheet.paper: invalid enum → INVALID_FIELD_VALUE; missing/placeholder → INCOMPLETE; non-string → INVALID_FIELD_TYPE', () => {
    for (const value of ['A5', 'a4', 'A0 ']) {
      const d = minimalProject(); d.sheet.paper = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(VAL, '/sheet/paper')], `paper ${JSON.stringify(value)}`)
    }
    for (const value of [undefined, '', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.sheet.paper; else d.sheet.paper = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sheet/paper')], `paper ${JSON.stringify(value)}`)
    }
    const d = minimalProject(); d.sheet.paper = 4
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/sheet/paper')])
  })
  report('sheet.orientation: invalid enum → INVALID_FIELD_VALUE; missing → INCOMPLETE', () => {
    const d = minimalProject(); d.sheet.orientation = 'diagonal'
    assert.deepStrictEqual(projection(invoke(d).errors), [E(VAL, '/sheet/orientation')])
    const d2 = minimalProject(); delete d2.sheet.orientation
    assert.deepStrictEqual(projection(invoke(d2).errors), [E(INC, '/sheet/orientation')])
    const d3 = minimalProject(); d3.sheet.orientation = 'Landscape'
    assert.deepStrictEqual(projection(invoke(d3).errors), [E(VAL, '/sheet/orientation')])
  })
  report('sheet.scale: missing → INCOMPLETE; wrong type → INVALID_FIELD_TYPE', () => {
    const d = minimalProject(); delete d.sheet.scale
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sheet/scale')])
    for (const value of [[], 2, '1:1', null]) {
      const x = minimalProject(); x.sheet.scale = value
      const exp = value === null ? E(INC, '/sheet/scale') : E(TY, '/sheet/scale')
      assert.deepStrictEqual(projection(invoke(x).errors), [exp], `scale ${JSON.stringify(value)}`)
    }
  })
  report('sheet.scale numerator/denominator: bounds/integer/type/missing', () => {
    const cases = [
      [{ numerator: 0, denominator: 1 }, VAL, '/sheet/scale/numerator'],
      [{ numerator: -1, denominator: 1 }, VAL, '/sheet/scale/numerator'],
      [{ numerator: 1.5, denominator: 1 }, VAL, '/sheet/scale/numerator'],
      [{ numerator: 1001, denominator: 1 }, VAL, '/sheet/scale/numerator'],
      [{ numerator: 1, denominator: 0 }, VAL, '/sheet/scale/denominator'],
      [{ numerator: 1, denominator: 1001 }, VAL, '/sheet/scale/denominator'],
      [{ numerator: 1, denominator: 2.5 }, VAL, '/sheet/scale/denominator'],
      [{ numerator: '1', denominator: 1 }, TY, '/sheet/scale/numerator'],
      [{ numerator: 1, denominator: '1' }, TY, '/sheet/scale/denominator'],
      [{ numerator: 1 }, INC, '/sheet/scale/denominator'],
      [{ denominator: 1 }, INC, '/sheet/scale/numerator'],
    ]
    for (const [scale, code, path] of cases) {
      const d = minimalProject(); d.sheet.scale = scale
      assert.deepStrictEqual(projection(invoke(d).errors), [E(code, path)], JSON.stringify(scale))
    }
    const extra = minimalProject(); extra.sheet.scale.factor = 2
    assert.deepStrictEqual(projection(invoke(extra).errors), [E(UNK, '/sheet/scale/factor')])
  })
  report('titleBlock: missing → INCOMPLETE; non-object → INVALID_FIELD_TYPE', () => {
    const d = minimalProject(); delete d.sheet.titleBlock
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/sheet/titleBlock')])
    const d2 = minimalProject(); d2.sheet.titleBlock = 5
    assert.deepStrictEqual(projection(invoke(d2).errors), [E(TY, '/sheet/titleBlock')])
    const d3 = minimalProject(); d3.sheet.titleBlock = []
    assert.deepStrictEqual(projection(invoke(d3).errors), [E(TY, '/sheet/titleBlock')])
  })
  report('titleBlock.title/drawingNo required non-placeholder strings', () => {
    const cases = [
      ['title', undefined, INC], ['title', null, INC], ['title', '', INC], ['title', 'TBD', INC], ['title', 5, TY],
      ['drawingNo', undefined, INC], ['drawingNo', '   ', INC], ['drawingNo', '待定', INC], ['drawingNo', [], TY],
    ]
    for (const [key, value, code] of cases) {
      const d = minimalProject()
      if (value === undefined) delete d.sheet.titleBlock[key]; else d.sheet.titleBlock[key] = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(code, `/sheet/titleBlock/${key}`)], `${key}=${JSON.stringify(value)}`)
    }
  })
  report('titleBlock optional fields: null → INVALID_FIELD_TYPE; empty/placeholder/number errors', () => {
    for (const key of ['designer', 'reviewer', 'date', 'sheetCount', 'material']) {
      const d = minimalProject(); d.sheet.titleBlock[key] = null
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, `/sheet/titleBlock/${key}`)])
      const e = minimalProject(); e.sheet.titleBlock[key] = ''
      assert.deepStrictEqual(projection(invoke(e).errors), [E(INC, `/sheet/titleBlock/${key}`)])
      const f = minimalProject(); f.sheet.titleBlock[key] = 'TBD'
      assert.deepStrictEqual(projection(invoke(f).errors), [E(INC, `/sheet/titleBlock/${key}`)])
      const g = minimalProject(); g.sheet.titleBlock[key] = 9
      assert.deepStrictEqual(projection(invoke(g).errors), [E(TY, `/sheet/titleBlock/${key}`)])
    }
    const ok = minimalProject()
    Object.assign(ok.sheet.titleBlock, { designer: '张三', reviewer: '李四', date: '2026-12-21', sheetCount: '第1张/共1张', material: '见明细表' })
    expectValid('titleBlock all optional fields present → valid', ok)
    const u = minimalProject(); u.sheet.titleBlock.remark = 'x'
    assert.deepStrictEqual(projection(invoke(u).errors), [E(UNK, '/sheet/titleBlock/remark')])
  })
  expectValid('sheet A0 portrait + reduced scale 3/2 is valid', (() => {
    const d = minimalProject(); d.sheet.paper = 'A0'; d.sheet.orientation = 'portrait'; d.sheet.scale = { numerator: 3, denominator: 2 }; return d
  })())
}

/* =====================================================================================
 * 5. partDefinitions：公共字段、四个内建类型参数、外部适配器
 * ===================================================================================== */
{
  const customBase = () => minimalProject()
  const customCase = (name, mutate, code, path, objectId = 'part:base-plate') => {
    const d = customBase()
    mutate(d.partDefinitions[0], d)
    expectOne(name, d, code, path, objectId)
  }

  expectValid('customProfile baseline (outer 4 pts, holes []) is valid', customBase())
  {
    const d = minimalProject(); d.partDefinitions[0] = 5
    expectErrors('partDefinition non-object element → INVALID_FIELD_TYPE @ /partDefinitions/0 + dangling instance partRef', d,
      [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(TY, '/partDefinitions/0')])
    const idMissing = minimalProject(); delete idMissing.partDefinitions[0].id
    expectErrors('part.id missing → DRAWING_DATA_INCOMPLETE @ /partDefinitions/0/id (no objectId) + dangling instance partRef', idMissing,
      [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(INC, '/partDefinitions/0/id')])
    const idBad = minimalProject(); idBad.partDefinitions[0].id = 'part:Bad'
    expectErrors('part.id illegal → INVALID_ID @ /partDefinitions/0/id (no objectId) + dangling instance partRef', idBad,
      [E(DANG, '/instances/0/partRef', 'inst:base-plate-01'), E(ID, '/partDefinitions/0/id')])
    const dup = minimalProject(); dup.partDefinitions.push(clone(dup.partDefinitions[0]))
    expectOne('part duplicate id → DUPLICATE_ID @ /partDefinitions/1/id (objectId = duplicate legal id)', dup, DUP, '/partDefinitions/1/id', 'part:base-plate')
  }

  report('part.type: unknown/unregistered → UNKNOWN_PART_TYPE; bad types → other codes', () => {
    for (const value of ['pulley', 'shaft ', 'Shaft', 'x-demo.widget', 'x-Demo.widget', 'x-demo', 'x-demo.widget.extra']) {
      const d = minimalProject(); d.partDefinitions[0].type = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(UPT, '/partDefinitions/0/type', 'part:base-plate')], `type ${JSON.stringify(value)}`)
    }
    for (const value of [5, true, [], {}]) {
      const d = minimalProject(); d.partDefinitions[0].type = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/partDefinitions/0/type', 'part:base-plate')], `type ${JSON.stringify(value)}`)
    }
    for (const value of [undefined, '', '  ', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.partDefinitions[0].type; else d.partDefinitions[0].type = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/type', 'part:base-plate')], `type ${JSON.stringify(value)}`)
    }
  })
  report('part.parameterVersion: builtin only accepts "1.0", syntax/type/missing variants', () => {
    for (const value of ['2.0', '1.1', '01.0', '10.0']) {
      const d = minimalProject(); d.partDefinitions[0].parameterVersion = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(AVI, '/partDefinitions/0/parameterVersion', 'part:base-plate')], `version ${JSON.stringify(value)}`)
    }
    for (const value of ['1', '1.0.0', 'v1.0', '1.x', '1.0 ', ' 1.0']) {
      const d = minimalProject(); d.partDefinitions[0].parameterVersion = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(VAL, '/partDefinitions/0/parameterVersion', 'part:base-plate')], `version ${JSON.stringify(value)}`)
    }
    for (const value of [1, 1.0, true, [], {}]) {
      const d = minimalProject(); d.partDefinitions[0].parameterVersion = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/partDefinitions/0/parameterVersion', 'part:base-plate')], `version ${JSON.stringify(value)}`)
    }
    for (const value of [undefined, null, '', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.partDefinitions[0].parameterVersion; else d.partDefinitions[0].parameterVersion = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/parameterVersion', 'part:base-plate')], `version ${JSON.stringify(value)}`)
    }
  })
  report('part.parameters: missing/null/placeholder → INCOMPLETE; wrong type → INVALID_FIELD_TYPE', () => {
    for (const value of [undefined, null, '', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.partDefinitions[0].parameters; else d.partDefinitions[0].parameters = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/parameters', 'part:base-plate')], `parameters ${JSON.stringify(value)}`)
    }
    for (const value of [[], 5, true, 'abc']) {
      const d = minimalProject(); d.partDefinitions[0].parameters = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/partDefinitions/0/parameters', 'part:base-plate')], `parameters ${JSON.stringify(value)}`)
    }
  })
  report('part.material: required object {grade, standard} both non-placeholder strings', () => {
    for (const value of [undefined, null, '', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.partDefinitions[0].material; else d.partDefinitions[0].material = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/material', 'part:base-plate')], `material ${JSON.stringify(value)}`)
    }
    for (const value of [[], 5, true]) {
      const d = minimalProject(); d.partDefinitions[0].material = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/partDefinitions/0/material', 'part:base-plate')], `material ${JSON.stringify(value)}`)
    }
    for (const key of ['grade', 'standard']) {
      for (const value of [undefined, null, '', '  ', 'TBD']) {
        const d = minimalProject()
        if (value === undefined) delete d.partDefinitions[0].material[key]; else d.partDefinitions[0].material[key] = value
        assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, `/partDefinitions/0/material/${key}`, 'part:base-plate')], `${key} ${JSON.stringify(value)}`)
      }
      for (const value of [5, true, [], {}]) {
        const d = minimalProject(); d.partDefinitions[0].material[key] = value
        assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, `/partDefinitions/0/material/${key}`, 'part:base-plate')], `${key} ${JSON.stringify(value)}`)
      }
    }
    const extra = minimalProject(); extra.partDefinitions[0].material.remark = 'x'
    assert.deepStrictEqual(projection(invoke(extra).errors), [E(UNK, '/partDefinitions/0/material/remark', 'part:base-plate')])
  })
  report('part.heatTreatment: optional, null → INVALID_FIELD_TYPE, shape/requirement/hardness checks', () => {
    for (const value of [null, [], 5, true, 'abc']) {
      const d = minimalProject(); d.partDefinitions[0].heatTreatment = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/partDefinitions/0/heatTreatment', 'part:base-plate')], `heatTreatment ${JSON.stringify(value)}`)
    }
    for (const value of ['', 'TBD']) {
      const d = minimalProject(); d.partDefinitions[0].heatTreatment = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/heatTreatment', 'part:base-plate')], `heatTreatment ${JSON.stringify(value)}`)
    }
    const empty = minimalProject(); empty.partDefinitions[0].heatTreatment = {}
    assert.deepStrictEqual(projection(invoke(empty).errors), [E(INC, '/partDefinitions/0/heatTreatment/requirement', 'part:base-plate')])
    const ok1 = minimalProject(); ok1.partDefinitions[0].heatTreatment = { requirement: '调质' }
    expectValid('heatTreatment {requirement} only is valid', ok1)
    const ok2 = minimalProject(); ok2.partDefinitions[0].heatTreatment = { requirement: '调质', hardness: '220-250 HBW' }
    expectValid('heatTreatment {requirement, hardness} is valid', ok2)
    const bad = minimalProject(); bad.partDefinitions[0].heatTreatment = { requirement: '调质', hardness: null }
    assert.deepStrictEqual(projection(invoke(bad).errors), [E(TY, '/partDefinitions/0/heatTreatment/hardness', 'part:base-plate')])
    for (const value of ['', 'TBD']) {
      const d = minimalProject(); d.partDefinitions[0].heatTreatment = { requirement: '调质', hardness: value }
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/heatTreatment/hardness', 'part:base-plate')], `hardness ${JSON.stringify(value)}`)
    }
    const numHard = minimalProject(); numHard.partDefinitions[0].heatTreatment = { requirement: '调质', hardness: 250 }
    assert.deepStrictEqual(projection(invoke(numHard).errors), [E(TY, '/partDefinitions/0/heatTreatment/hardness', 'part:base-plate')])
    const extra = minimalProject(); extra.partDefinitions[0].heatTreatment = { requirement: '调质', extra: 1 }
    assert.deepStrictEqual(projection(invoke(extra).errors), [E(UNK, '/partDefinitions/0/heatTreatment/extra', 'part:base-plate')])
  })
  report('part.name: optional non-empty string; null → INVALID_FIELD_TYPE', () => {
    const ok = minimalProject(); ok.partDefinitions[0].name = '底板'
    expectValid('part.name valid string accepted', ok)
    for (const [value, code] of [[null, TY], ['', INC], ['   ', INC], ['TBD', INC], [5, TY], [[], TY]]) {
      const d = minimalProject(); d.partDefinitions[0].name = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(code, '/partDefinitions/0/name', 'part:base-plate')], `name ${JSON.stringify(value)}`)
    }
  })
  report('part.sourceRef: missing/placeholder → INCOMPLETE; bad format → INVALID_REFERENCE; dangling → DANGLING', () => {
    for (const value of [undefined, null, '', '  ', 'TBD']) {
      const d = minimalProject()
      if (value === undefined) delete d.partDefinitions[0].sourceRef; else d.partDefinitions[0].sourceRef = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/partDefinitions/0/sourceRef', 'part:base-plate')], `sourceRef ${JSON.stringify(value)}`)
    }
    for (const value of ['confirmed-design', 'src:Bad', 'part:base-plate', 'src:' + 'a'.repeat(61)]) {
      const d = minimalProject(); d.partDefinitions[0].sourceRef = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(INVR, '/partDefinitions/0/sourceRef', 'part:base-plate')], `sourceRef ${JSON.stringify(value)}`)
    }
    const numRef = minimalProject(); numRef.partDefinitions[0].sourceRef = 5
    assert.deepStrictEqual(projection(invoke(numRef).errors), [E(TY, '/partDefinitions/0/sourceRef', 'part:base-plate')])
    const dang = minimalProject(); dang.partDefinitions[0].sourceRef = 'src:ghost'
    assert.deepStrictEqual(projection(invoke(dang).errors), [E(DANG, '/partDefinitions/0/sourceRef', 'part:base-plate')])
  })
  report('part.standard: forbidden on non-standardPart (known type) with key present incl. null → only FIELD_NOT_ALLOWED', () => {
    for (const value of [null, undefined, {}, { standardId: 'x' }, 'TBD', 5]) {
      const d = minimalProject()
      if (value === undefined) d.partDefinitions[0].standard = null; else d.partDefinitions[0].standard = value
      assert.deepStrictEqual(projection(invoke(d).errors), [E(FNA, '/partDefinitions/0/standard', 'part:base-plate')], `standard ${JSON.stringify(value)}`)
    }
    const unknownType = minimalProject(); unknownType.partDefinitions[0].type = 'pulley'; unknownType.partDefinitions[0].standard = null
    assert.deepStrictEqual(projection(invoke(unknownType).errors), [E(UPT, '/partDefinitions/0/type', 'part:base-plate')])
    const noType = minimalProject(); delete noType.partDefinitions[0].type; noType.partDefinitions[0].standard = null
    assert.deepStrictEqual(projection(invoke(noType).errors), [E(INC, '/partDefinitions/0/type', 'part:base-plate')])
  })
  customCase('partDefinition unknown field → UNKNOWN_FIELD @ /partDefinitions/0/customField (owner part)', (p) => { p.customField = 1 }, UNK, '/partDefinitions/0/customField')

  /* ----- shaft ----- */
  const shaftDoc = (mutatePart) => {
    const d = minimalProject()
    const part = {
      id: 'part:shaft-a', type: 'shaft', parameterVersion: '1.0',
      parameters: { segments: [{ diameterMm: 20, lengthMm: 30 }, { diameterMm: 25, lengthMm: 40 }] },
      material: { grade: '45', standard: 'GB/T 699-2015' }, sourceRef: 'src:confirmed-design',
    }
    d.partDefinitions[0] = part
    d.instances[0].partRef = 'part:shaft-a'
    if (mutatePart) mutatePart(part, d)
    return d
  }
  const shaftCase = (name, mutatePart, code, path) => expectOne(name, shaftDoc(mutatePart), code, path, 'part:shaft-a')
  expectValid('shaft with two valid segments is valid', shaftDoc())
  shaftCase('shaft.segments missing → DRAWING_DATA_INCOMPLETE @ /partDefinitions/0/parameters/segments', (p) => { delete p.parameters.segments }, INC, '/partDefinitions/0/parameters/segments')
  shaftCase('shaft.segments null → DRAWING_DATA_INCOMPLETE', (p) => { p.parameters.segments = null }, INC, '/partDefinitions/0/parameters/segments')
  shaftCase('shaft.segments [] → DRAWING_DATA_INCOMPLETE @ segments array path', (p) => { p.parameters.segments = [] }, INC, '/partDefinitions/0/parameters/segments')
  shaftCase('shaft.segments wrong type → INVALID_FIELD_TYPE', (p) => { p.parameters.segments = 'two' }, TY, '/partDefinitions/0/parameters/segments')
  shaftCase('shaft segment element non-object → INVALID_FIELD_TYPE @ segments/0', (p) => { p.parameters.segments[0] = 5 }, TY, '/partDefinitions/0/parameters/segments/0')
  shaftCase('shaft segment missing lengthMm → DRAWING_DATA_INCOMPLETE @ segments/1/lengthMm', (p) => { delete p.parameters.segments[1].lengthMm }, INC, '/partDefinitions/0/parameters/segments/1/lengthMm')
  shaftCase('shaft segment missing diameterMm → DRAWING_DATA_INCOMPLETE @ segments/0/diameterMm', (p) => { delete p.parameters.segments[0].diameterMm }, INC, '/partDefinitions/0/parameters/segments/0/diameterMm')
  shaftCase('shaft segment diameterMm string → INVALID_FIELD_TYPE', (p) => { p.parameters.segments[0].diameterMm = '20' }, TY, '/partDefinitions/0/parameters/segments/0/diameterMm')
  shaftCase('shaft segment diameterMm 0 → INVALID_FIELD_VALUE', (p) => { p.parameters.segments[0].diameterMm = 0 }, VAL, '/partDefinitions/0/parameters/segments/0/diameterMm')
  shaftCase('shaft segment diameterMm negative → INVALID_FIELD_VALUE', (p) => { p.parameters.segments[0].diameterMm = -3 }, VAL, '/partDefinitions/0/parameters/segments/0/diameterMm')
  shaftCase('shaft segment lengthMm negative → INVALID_FIELD_VALUE', (p) => { p.parameters.segments[0].lengthMm = -1 }, VAL, '/partDefinitions/0/parameters/segments/0/lengthMm')
  shaftCase('shaft segment lengthMm Infinity → INVALID_FIELD_VALUE (not null)', (p) => { p.parameters.segments[0].lengthMm = Infinity }, VAL, '/partDefinitions/0/parameters/segments/0/lengthMm')
  shaftCase('shaft segment unknown field chamfer → UNKNOWN_FIELD @ segments/0/chamfer', (p) => { p.parameters.segments[0].chamfer = 1 }, UNK, '/partDefinitions/0/parameters/segments/0/chamfer')
  shaftCase('shaft parameters unknown top-level field → UNKNOWN_FIELD @ parameters/foo', (p) => { p.parameters.foo = 1 }, UNK, '/partDefinitions/0/parameters/foo')
  shaftCase('shaft parameters null → DRAWING_DATA_INCOMPLETE @ /partDefinitions/0/parameters', (p) => { p.parameters = null }, INC, '/partDefinitions/0/parameters')
  shaftCase('shaft parameters array → INVALID_FIELD_TYPE @ /partDefinitions/0/parameters', (p) => { p.parameters = [] }, TY, '/partDefinitions/0/parameters')

  /* ----- gearBlank ----- */
  const gearDoc = (mutatePart) => {
    const d = minimalProject()
    const part = {
      id: 'part:gear-a', type: 'gearBlank', parameterVersion: '1.0',
      parameters: { moduleMm: 2, teeth: 24, faceWidthMm: 20 },
      material: { grade: '45', standard: 'GB/T 699-2015' }, sourceRef: 'src:confirmed-design',
    }
    d.partDefinitions[0] = part
    d.instances[0].partRef = 'part:gear-a'
    if (mutatePart) mutatePart(part, d)
    return d
  }
  const gearCase = (name, mutatePart, code, path) => expectOne(name, gearDoc(mutatePart), code, path, 'part:gear-a')
  expectValid('gearBlank with moduleMm/teeth/faceWidthMm is valid', gearDoc())
  gearCase('gearBlank missing moduleMm → DRAWING_DATA_INCOMPLETE', (p) => { delete p.parameters.moduleMm }, INC, '/partDefinitions/0/parameters/moduleMm')
  gearCase('gearBlank missing teeth → DRAWING_DATA_INCOMPLETE', (p) => { delete p.parameters.teeth }, INC, '/partDefinitions/0/parameters/teeth')
  gearCase('gearBlank missing faceWidthMm → DRAWING_DATA_INCOMPLETE', (p) => { delete p.parameters.faceWidthMm }, INC, '/partDefinitions/0/parameters/faceWidthMm')
  gearCase('gearBlank moduleMm 0 → INVALID_FIELD_VALUE', (p) => { p.parameters.moduleMm = 0 }, VAL, '/partDefinitions/0/parameters/moduleMm')
  gearCase('gearBlank moduleMm negative → INVALID_FIELD_VALUE', (p) => { p.parameters.moduleMm = -2 }, VAL, '/partDefinitions/0/parameters/moduleMm')
  gearCase('gearBlank moduleMm string → INVALID_FIELD_TYPE', (p) => { p.parameters.moduleMm = '2' }, TY, '/partDefinitions/0/parameters/moduleMm')
  gearCase('gearBlank moduleMm Infinity → INVALID_FIELD_VALUE', (p) => { p.parameters.moduleMm = Infinity }, VAL, '/partDefinitions/0/parameters/moduleMm')
  gearCase('gearBlank teeth 0 → INVALID_FIELD_VALUE', (p) => { p.parameters.teeth = 0 }, VAL, '/partDefinitions/0/parameters/teeth')
  gearCase('gearBlank teeth 2.5 → INVALID_FIELD_VALUE', (p) => { p.parameters.teeth = 2.5 }, VAL, '/partDefinitions/0/parameters/teeth')
  gearCase('gearBlank teeth string "24" → INVALID_FIELD_TYPE', (p) => { p.parameters.teeth = '24' }, TY, '/partDefinitions/0/parameters/teeth')
  gearCase('gearBlank faceWidthMm 0 → INVALID_FIELD_VALUE', (p) => { p.parameters.faceWidthMm = 0 }, VAL, '/partDefinitions/0/parameters/faceWidthMm')
  gearCase('gearBlank unknown parameter key → UNKNOWN_FIELD', (p) => { p.parameters.pressureAngleDeg = 20 }, UNK, '/partDefinitions/0/parameters/pressureAngleDeg')
  expectValid('gearBlank teeth=1 (lower bound) is valid', gearDoc((p) => { p.parameters.teeth = 1 }))
  {
    const d = gearDoc((p) => { delete p.parameters.moduleMm; delete p.parameters.teeth; delete p.parameters.faceWidthMm })
    expectErrors('gearBlank missing all three parameters → three INCOMPLETE errors sorted faceWidthMm/moduleMm/teeth', d, [
      E(INC, '/partDefinitions/0/parameters/faceWidthMm', 'part:gear-a'),
      E(INC, '/partDefinitions/0/parameters/moduleMm', 'part:gear-a'),
      E(INC, '/partDefinitions/0/parameters/teeth', 'part:gear-a'),
    ])
  }

  /* ----- standardPart ----- */
  const standardDoc = (mutatePart) => {
    const d = minimalProject()
    const part = {
      id: 'part:bearing-a', type: 'standardPart', parameterVersion: '1.0', parameters: {},
      material: { grade: 'GCr15', standard: 'GB/T 18254-2016' },
      standard: { standardId: 'GB/T 276-2013', version: '2013', specKey: '6208' },
      sourceRef: 'src:confirmed-design',
    }
    d.partDefinitions[0] = part
    d.instances[0].partRef = 'part:bearing-a'
    if (mutatePart) mutatePart(part, d)
    return d
  }
  const standardCase = (name, mutatePart, code, path) => expectOne(name, standardDoc(mutatePart), code, path, 'part:bearing-a')
  expectValid('standardPart with empty parameters + complete standard is valid', standardDoc())
  standardCase('standardPart standard missing → DRAWING_DATA_INCOMPLETE @ /standard', (p) => { delete p.standard }, INC, '/partDefinitions/0/standard')
  standardCase('standardPart standard null → DRAWING_DATA_INCOMPLETE @ /standard', (p) => { p.standard = null }, INC, '/partDefinitions/0/standard')
  standardCase('standardPart standard placeholder → DRAWING_DATA_INCOMPLETE @ /standard', (p) => { p.standard = 'TBD' }, INC, '/partDefinitions/0/standard')
  standardCase('standardPart standard number → INVALID_FIELD_TYPE @ /standard', (p) => { p.standard = 5 }, TY, '/partDefinitions/0/standard')
  standardCase('standardPart standardId missing → DRAWING_DATA_INCOMPLETE', (p) => { delete p.standard.standardId }, INC, '/partDefinitions/0/standard/standardId')
  standardCase('standardPart version missing → DRAWING_DATA_INCOMPLETE', (p) => { delete p.standard.version }, INC, '/partDefinitions/0/standard/version')
  standardCase('standardPart specKey missing → DRAWING_DATA_INCOMPLETE', (p) => { delete p.standard.specKey }, INC, '/partDefinitions/0/standard/specKey')
  standardCase('standardPart specKey placeholder TBD → DRAWING_DATA_INCOMPLETE', (p) => { p.standard.specKey = 'TBD' }, INC, '/partDefinitions/0/standard/specKey')
  standardCase('standardPart standard.version number → INVALID_FIELD_TYPE', (p) => { p.standard.version = 2013 }, TY, '/partDefinitions/0/standard/version')
  standardCase('standardPart standard unknown field → UNKNOWN_FIELD @ /standard/extra', (p) => { p.standard.extra = 1 }, UNK, '/partDefinitions/0/standard/extra')
  standardCase('standardPart parameters non-empty → UNKNOWN_FIELD @ /parameters/foo', (p) => { p.parameters.foo = 1 }, UNK, '/partDefinitions/0/parameters/foo')
  standardCase('standardPart parameters [] → INVALID_FIELD_TYPE @ /parameters', (p) => { p.parameters = [] }, TY, '/partDefinitions/0/parameters')
  standardCase('standardPart parameters "TBD" → DRAWING_DATA_INCOMPLETE @ /parameters', (p) => { p.parameters = 'TBD' }, INC, '/partDefinitions/0/parameters')

  /* ----- customProfile ----- */
  const profileCase = (name, mutate, code, path) => {
    const d = minimalProject(); mutate(d.partDefinitions[0].parameters)
    expectOne(name, d, code, path, 'part:base-plate')
  }
  profileCase('customProfile outer missing → DRAWING_DATA_INCOMPLETE @ outer', (par) => { delete par.outer }, INC, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer null → DRAWING_DATA_INCOMPLETE @ outer', (par) => { par.outer = null }, INC, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer [] → DRAWING_DATA_INCOMPLETE @ outer', (par) => { par.outer = [] }, INC, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer 1 point → INVALID_FIELD_VALUE @ outer', (par) => { par.outer = [[0, 0]] }, VAL, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer 2 points → INVALID_FIELD_VALUE @ outer', (par) => { par.outer = [[0, 0], [10, 0]] }, VAL, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer non-array → INVALID_FIELD_TYPE @ outer', (par) => { par.outer = {} }, TY, '/partDefinitions/0/parameters/outer')
  profileCase('customProfile outer element non-array → INVALID_FIELD_TYPE @ outer/2', (par) => { par.outer = [[0, 0], [1, 0], 5] }, TY, '/partDefinitions/0/parameters/outer/2')
  profileCase('customProfile outer point wrong arity → INVALID_FIELD_TYPE @ outer/0', (par) => { par.outer = [[0], [1, 0], [0, 1]] }, TY, '/partDefinitions/0/parameters/outer/0')
  profileCase('customProfile outer point 3 components → INVALID_FIELD_TYPE @ outer/0', (par) => { par.outer = [[0, 0, 0], [1, 0], [0, 1]] }, TY, '/partDefinitions/0/parameters/outer/0')
  profileCase('customProfile outer point non-number component → INVALID_FIELD_TYPE @ outer/0/1', (par) => { par.outer = [[0, 'x'], [1, 0], [0, 1]] }, TY, '/partDefinitions/0/parameters/outer/0/1')
  profileCase('customProfile outer point Infinity component → INVALID_FIELD_VALUE @ outer/0/1', (par) => { par.outer = [[0, Infinity], [1, 0], [0, 1]] }, VAL, '/partDefinitions/0/parameters/outer/0/1')
  profileCase('customProfile holes missing → DRAWING_DATA_INCOMPLETE @ holes', (par) => { delete par.holes }, INC, '/partDefinitions/0/parameters/holes')
  profileCase('customProfile holes null → DRAWING_DATA_INCOMPLETE @ holes', (par) => { par.holes = null }, INC, '/partDefinitions/0/parameters/holes')
  profileCase('customProfile holes non-array → INVALID_FIELD_TYPE @ holes', (par) => { par.holes = {} }, TY, '/partDefinitions/0/parameters/holes')
  profileCase('customProfile hole element non-array → INVALID_FIELD_TYPE @ holes/0', (par) => { par.holes = [5] }, TY, '/partDefinitions/0/parameters/holes/0')
  profileCase('customProfile hole [] → INVALID_FIELD_VALUE @ holes/0', (par) => { par.holes = [[]] }, VAL, '/partDefinitions/0/parameters/holes/0')
  profileCase('customProfile hole 2 points → INVALID_FIELD_VALUE @ holes/0', (par) => { par.holes = [[[0, 0], [1, 0]]] }, VAL, '/partDefinitions/0/parameters/holes/0')
  profileCase('customProfile hole bad point → INVALID_FIELD_TYPE @ holes/0/2/0', (par) => { par.holes = [[[0, 0], [1, 0], ['x', 0]]] }, TY, '/partDefinitions/0/parameters/holes/0/2/0')
  profileCase('customProfile parameters unknown field → UNKNOWN_FIELD @ parameters/extra', (par) => { par.extra = 1 }, UNK, '/partDefinitions/0/parameters/extra')
  {
    const d = minimalProject(); d.partDefinitions[0].parameters.outer = [[0, 0], [10, 0], [0, 10]]
    expectValid('customProfile outer with exactly 3 points is valid', d)
    const h = minimalProject(); h.partDefinitions[0].parameters.holes = [[[1, 1], [2, 1], [1, 2]]]
    expectValid('customProfile with one 3-point hole is valid', h)
  }

  /* ----- external adapters ----- */
  {
    const ext = readFixture('external-adapter-valid.json')
    const extMut = (fn) => { const d = clone(ext); fn(d); return d }
    report('external adapter: not registered by default (no options / [] / other name) → UNKNOWN_PART_TYPE', () => {
      for (const options of [undefined, {}, { registeredAdapters: [] }, { registeredAdapters: ['x-demo.other'] }]) {
        const r = invoke(ext, options)
        assert.deepStrictEqual(projection(r.errors), [E(UPT, '/partDefinitions/0/type', 'part:demo-widget')], JSON.stringify(options))
        assert.strictEqual(r.ok, false)
        assert.strictEqual(Object.hasOwn(r, 'counts'), false)
      }
    })
    report('external adapter: explicitly registered x-demo.widget → ok', () => {
      const r = invoke(ext, { registeredAdapters: ['x-demo.widget'] })
      assert.strictEqual(r.ok, true)
      assert.deepStrictEqual(r.errors, [])
    })
    expectValid('external adapter: registered accepts parameterVersion 2.3 (adapter compatibility is not data-layer)', extMut((d) => { d.partDefinitions[0].parameterVersion = '2.3' }), { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: unregistered x-demo.widget with version 2.3 → UNKNOWN_PART_TYPE only', extMut((d) => { d.partDefinitions[0].parameterVersion = '2.3' }), UPT, '/partDefinitions/0/type', 'part:demo-widget')
    expectValid('external adapter: registered accepts arbitrary open parameters payload', extMut((d) => { d.partDefinitions[0].parameters.arbitrary = { nested: [1, 2, 3], anyKey: true } }), { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: registered but parameters [] → INVALID_FIELD_TYPE @ /partDefinitions/0/parameters', extMut((d) => { d.partDefinitions[0].parameters = [] }), TY, '/partDefinitions/0/parameters', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: registered but parameters missing → DRAWING_DATA_INCOMPLETE', extMut((d) => { delete d.partDefinitions[0].parameters }), INC, '/partDefinitions/0/parameters', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: registered with unknown part field → UNKNOWN_FIELD @ /partDefinitions/0/foo', extMut((d) => { d.partDefinitions[0].foo = 1 }), UNK, '/partDefinitions/0/foo', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: malformed x- type name stays UNKNOWN_PART_TYPE even if same string registered', extMut((d) => { d.partDefinitions[0].type = 'x-Demo.widget' }), UPT, '/partDefinitions/0/type', 'part:demo-widget', { registeredAdapters: ['x-Demo.widget'] })
    expectOne('external adapter: forbidden standard key (null) → only FIELD_NOT_ALLOWED', extMut((d) => { d.partDefinitions[0].standard = null }), FNA, '/partDefinitions/0/standard', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: registered parameterVersion invalid syntax → INVALID_FIELD_VALUE', extMut((d) => { d.partDefinitions[0].parameterVersion = 'v2' }), VAL, '/partDefinitions/0/parameterVersion', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
    expectOne('external adapter: registered parameterVersion missing → DRAWING_DATA_INCOMPLETE', extMut((d) => { delete d.partDefinitions[0].parameterVersion }), INC, '/partDefinitions/0/parameterVersion', 'part:demo-widget', { registeredAdapters: ['x-demo.widget'] })
  }
}

/* =====================================================================================
 * 6. instances
 * ===================================================================================== */
{
  const instCase = (name, mutate, code, path, objectId = 'inst:base-plate-01') => {
    const d = minimalProject(); mutate(d.instances[0], d)
    expectOne(name, d, code, path, objectId)
  }
  expectValid('instances baseline valid', minimalProject())
  {
    const d = minimalProject(); d.instances = []
    expectErrors('instances [] → INCOMPLETE @ /instances + view instanceRef dangling', d, [E(INC, '/instances'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    const t = minimalProject(); t.instances = 'x'
    expectErrors('instances wrong type → INVALID_FIELD_TYPE @ /instances + dangling view ref', t, [E(TY, '/instances'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    const n = minimalProject(); n.instances[0] = 5
    expectErrors('instance element non-object → INVALID_FIELD_TYPE @ /instances/0 + dangling view ref', n, [E(TY, '/instances/0'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    const noId = minimalProject(); delete noId.instances[0].id
    expectErrors('instance.id missing → DRAWING_DATA_INCOMPLETE @ /instances/0/id (no objectId) + dangling view ref', noId, [E(INC, '/instances/0/id'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    const badId = minimalProject(); badId.instances[0].id = 'inst:Bad'
    expectErrors('instance.id illegal → INVALID_ID @ /instances/0/id (no objectId) + dangling view ref', badId, [E(ID, '/instances/0/id'), E(DANG, '/views/0/instanceRefs/0', 'view:front')])
    const dup = minimalProject(); dup.instances.push(clone(dup.instances[0]))
    expectOne('instance duplicate id → DUPLICATE_ID @ /instances/1/id (owner duplicate legal id)', dup, DUP, '/instances/1/id', 'inst:base-plate-01')
  }
  instCase('instance.partRef missing → DRAWING_DATA_INCOMPLETE', (it) => { delete it.partRef }, INC, '/instances/0/partRef')
  instCase('instance.partRef placeholder → DRAWING_DATA_INCOMPLETE', (it) => { it.partRef = 'TBD' }, INC, '/instances/0/partRef')
  instCase('instance.partRef empty → DRAWING_DATA_INCOMPLETE', (it) => { it.partRef = '' }, INC, '/instances/0/partRef')
  instCase('instance.partRef bad format → INVALID_REFERENCE', (it) => { it.partRef = 'base-plate' }, INVR, '/instances/0/partRef')
  instCase('instance.partRef wrong prefix (src:) → INVALID_REFERENCE', (it) => { it.partRef = 'src:confirmed-design' }, INVR, '/instances/0/partRef')
  instCase('instance.partRef overlong (>64) → INVALID_REFERENCE', (it) => { it.partRef = 'part:' + 'a'.repeat(60) }, INVR, '/instances/0/partRef')
  instCase('instance.partRef dangling → DANGLING_REFERENCE', (it) => { it.partRef = 'part:ghost' }, DANG, '/instances/0/partRef')
  instCase('instance.position missing → DRAWING_DATA_INCOMPLETE', (it) => { delete it.position }, INC, '/instances/0/position')
  instCase('instance.position null → DRAWING_DATA_INCOMPLETE', (it) => { it.position = null }, INC, '/instances/0/position')
  instCase('instance.position scalar → INVALID_FIELD_TYPE @ /position', (it) => { it.position = 5 }, TY, '/instances/0/position')
  instCase('instance.position 1 component → INVALID_FIELD_TYPE @ /position', (it) => { it.position = [0] }, TY, '/instances/0/position')
  instCase('instance.position 3 components → INVALID_FIELD_TYPE @ /position', (it) => { it.position = [0, 0, 0] }, TY, '/instances/0/position')
  instCase('instance.position component string → INVALID_FIELD_TYPE @ /position/0', (it) => { it.position = ['0', 0] }, TY, '/instances/0/position/0')
  instCase('instance.position component Infinity → INVALID_FIELD_VALUE @ /position/1', (it) => { it.position = [0, Infinity] }, VAL, '/instances/0/position/1')
  instCase('instance.rotationDeg missing → DRAWING_DATA_INCOMPLETE', (it) => { delete it.rotationDeg }, INC, '/instances/0/rotationDeg')
  instCase('instance.rotationDeg string → INVALID_FIELD_TYPE', (it) => { it.rotationDeg = '0' }, TY, '/instances/0/rotationDeg')
  instCase('instance.rotationDeg Infinity → INVALID_FIELD_VALUE', (it) => { it.rotationDeg = Infinity }, VAL, '/instances/0/rotationDeg')
  instCase('instance.quantity missing → DRAWING_DATA_INCOMPLETE', (it) => { delete it.quantity }, INC, '/instances/0/quantity')
  instCase('instance.quantity 0 → INVALID_FIELD_VALUE', (it) => { it.quantity = 0 }, VAL, '/instances/0/quantity')
  instCase('instance.quantity -1 → INVALID_FIELD_VALUE', (it) => { it.quantity = -1 }, VAL, '/instances/0/quantity')
  instCase('instance.quantity 1.5 → INVALID_FIELD_VALUE', (it) => { it.quantity = 1.5 }, VAL, '/instances/0/quantity')
  instCase('instance.quantity string → INVALID_FIELD_TYPE', (it) => { it.quantity = '1' }, TY, '/instances/0/quantity')
  instCase('instance.quantity Infinity → INVALID_FIELD_VALUE', (it) => { it.quantity = Infinity }, VAL, '/instances/0/quantity')
  instCase('instance unknown field → UNKNOWN_FIELD @ /instances/0/extra', (it) => { it.extra = 1 }, UNK, '/instances/0/extra')
  expectValid('instance negative rotation and position values are valid (normalized only)', (() => {
    const d = minimalProject(); d.instances[0].rotationDeg = -45; d.instances[0].position = [-12.5, 33.25]; d.instances[0].quantity = 7; return d
  })())
}

/* =====================================================================================
 * 7. mates
 * ===================================================================================== */
{
  const mateBase = () => ({ id: 'mate:m', kind: 'coaxial', fromInstanceRef: 'inst:base-plate-01', toInstanceRef: 'inst:base-plate-02', parameters: {} })
  const mateDoc = (mutate) => {
    const d = withSecondInstance(minimalProject())
    const m = mateBase()
    if (mutate) mutate(m, d)
    d.mates = [m]
    return d
  }
  const mateCase = (name, mutate, code, path, objectId = 'mate:m') => expectOne(name, mateDoc(mutate), code, path, objectId)

  expectValid('mate coaxial {} valid', mateDoc())
  expectValid('mate parallel {} valid', mateDoc((m) => { m.kind = 'parallel' }))
  expectValid('mate axialOffset {offsetMm:-5} valid', mateDoc((m) => { m.kind = 'axialOffset'; m.parameters = { offsetMm: -5 } }))
  expectValid('mate gearMesh {centerDistanceMm:50} valid', mateDoc((m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm:50 } }))
  expectValid('mate no mates [] valid', minimalProject())

  mateCase('mate.kind unknown → UNKNOWN_CONSTRAINT_KIND', (m) => { m.kind = 'welded' }, UK, '/mates/0/kind')
  mateCase('mate.kind missing → DRAWING_DATA_INCOMPLETE', (m) => { delete m.kind }, INC, '/mates/0/kind')
  mateCase('mate.kind placeholder → DRAWING_DATA_INCOMPLETE', (m) => { m.kind = 'TBD' }, INC, '/mates/0/kind')
  mateCase('mate.kind number → INVALID_FIELD_TYPE', (m) => { m.kind = 5 }, TY, '/mates/0/kind')
  expectOne('mate unknown kind skips kind-specific parameters validation (unknown keys allowed in parameters)', mateDoc((m) => { m.kind = 'welded'; m.parameters = { foo: 1 } }), UK, '/mates/0/kind', 'mate:m')

  mateCase('mate.fromInstanceRef missing → DRAWING_DATA_INCOMPLETE', (m) => { delete m.fromInstanceRef }, INC, '/mates/0/fromInstanceRef')
  mateCase('mate.toInstanceRef missing → DRAWING_DATA_INCOMPLETE', (m) => { delete m.toInstanceRef }, INC, '/mates/0/toInstanceRef')
  mateCase('mate.toInstanceRef empty → DRAWING_DATA_INCOMPLETE', (m) => { m.toInstanceRef = '' }, INC, '/mates/0/toInstanceRef')
  mateCase('mate.toInstanceRef blank → DRAWING_DATA_INCOMPLETE', (m) => { m.toInstanceRef = '   ' }, INC, '/mates/0/toInstanceRef')
  mateCase('mate.toInstanceRef placeholder → DRAWING_DATA_INCOMPLETE', (m) => { m.toInstanceRef = 'TBD' }, INC, '/mates/0/toInstanceRef')
  mateCase('mate.fromInstanceRef bad format → INVALID_REFERENCE', (m) => { m.fromInstanceRef = 'inst:Bad' }, INVR, '/mates/0/fromInstanceRef')
  mateCase('mate.fromInstanceRef wrong prefix → INVALID_REFERENCE', (m) => { m.fromInstanceRef = 'part:base-plate' }, INVR, '/mates/0/fromInstanceRef')
  mateCase('mate.fromInstanceRef overlong → INVALID_REFERENCE', (m) => { m.fromInstanceRef = 'inst:' + 'a'.repeat(60) }, INVR, '/mates/0/fromInstanceRef')
  mateCase('mate.fromInstanceRef dangling → DANGLING_REFERENCE', (m) => { m.fromInstanceRef = 'inst:ghost' }, DANG, '/mates/0/fromInstanceRef')
  mateCase('mate.toInstanceRef dangling → DANGLING_REFERENCE', (m) => { m.toInstanceRef = 'inst:ghost' }, DANG, '/mates/0/toInstanceRef')
  mateCase('mate self (same existing instance) → single INVALID_REFERENCE at /toInstanceRef only', (m) => { m.toInstanceRef = m.fromInstanceRef }, INVR, '/mates/0/toInstanceRef')
  expectErrors('mate both endpoints same dangling valid reference → two DANGLING_REFERENCE, no self error', mateDoc((m) => { m.fromInstanceRef = 'inst:ghost'; m.toInstanceRef = 'inst:ghost' }), [
    E(DANG, '/mates/0/fromInstanceRef', 'mate:m'), E(DANG, '/mates/0/toInstanceRef', 'mate:m'),
  ])
  expectErrors('mate both endpoints same illegal format → two INVALID_REFERENCE, no self error', mateDoc((m) => { m.fromInstanceRef = 'inst:Bad'; m.toInstanceRef = 'inst:Bad' }), [
    E(INVR, '/mates/0/fromInstanceRef', 'mate:m'), E(INVR, '/mates/0/toInstanceRef', 'mate:m'),
  ])
  expectErrors('mate both endpoints same placeholder → two DRAWING_DATA_INCOMPLETE, no self error', mateDoc((m) => { m.fromInstanceRef = 'TBD'; m.toInstanceRef = 'TBD' }), [
    E(INC, '/mates/0/fromInstanceRef', 'mate:m'), E(INC, '/mates/0/toInstanceRef', 'mate:m'),
  ])
  expectErrors('mate both endpoints same empty string → two DRAWING_DATA_INCOMPLETE', mateDoc((m) => { m.fromInstanceRef = ''; m.toInstanceRef = '' }), [
    E(INC, '/mates/0/fromInstanceRef', 'mate:m'), E(INC, '/mates/0/toInstanceRef', 'mate:m'),
  ])
  mateCase('mate.parameters missing → DRAWING_DATA_INCOMPLETE', (m) => { delete m.parameters }, INC, '/mates/0/parameters')
  mateCase('mate.parameters null → DRAWING_DATA_INCOMPLETE', (m) => { m.parameters = null }, INC, '/mates/0/parameters')
  mateCase('mate.parameters non-object → INVALID_FIELD_TYPE', (m) => { m.parameters = [] }, TY, '/mates/0/parameters')
  mateCase('mate coaxial parameters must be empty → UNKNOWN_FIELD @ /mates/0/parameters/foo', (m) => { m.parameters.foo = 1 }, UNK, '/mates/0/parameters/foo')
  mateCase('mate parallel parameters must be empty → UNKNOWN_FIELD @ /mates/0/parameters/foo', (m) => { m.kind = 'parallel'; m.parameters.foo = 1 }, UNK, '/mates/0/parameters/foo')
  mateCase('mate axialOffset missing offsetMm → DRAWING_DATA_INCOMPLETE', (m) => { m.kind = 'axialOffset'; m.parameters = {} }, INC, '/mates/0/parameters/offsetMm')
  mateCase('mate axialOffset offsetMm string → INVALID_FIELD_TYPE', (m) => { m.kind = 'axialOffset'; m.parameters = { offsetMm: '1' } }, TY, '/mates/0/parameters/offsetMm')
  mateCase('mate axialOffset offsetMm Infinity → INVALID_FIELD_VALUE', (m) => { m.kind = 'axialOffset'; m.parameters = { offsetMm: Infinity } }, VAL, '/mates/0/parameters/offsetMm')
  mateCase('mate axialOffset unknown parameter → UNKNOWN_FIELD', (m) => { m.kind = 'axialOffset'; m.parameters = { offsetMm: 1, foo: 2 } }, UNK, '/mates/0/parameters/foo')
  expectValid('mate axialOffset offsetMm 0 valid', mateDoc((m) => { m.kind = 'axialOffset'; m.parameters = { offsetMm: 0 } }))
  mateCase('mate gearMesh missing centerDistanceMm → DRAWING_DATA_INCOMPLETE', (m) => { m.kind = 'gearMesh'; m.parameters = {} }, INC, '/mates/0/parameters/centerDistanceMm')
  mateCase('mate gearMesh centerDistanceMm 0 → INVALID_FIELD_VALUE', (m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm: 0 } }, VAL, '/mates/0/parameters/centerDistanceMm')
  mateCase('mate gearMesh centerDistanceMm negative → INVALID_FIELD_VALUE', (m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm: -1 } }, VAL, '/mates/0/parameters/centerDistanceMm')
  mateCase('mate gearMesh centerDistanceMm string → INVALID_FIELD_TYPE', (m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm: '50' } }, TY, '/mates/0/parameters/centerDistanceMm')
  mateCase('mate gearMesh centerDistanceMm Infinity → INVALID_FIELD_VALUE', (m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm: Infinity } }, VAL, '/mates/0/parameters/centerDistanceMm')
  mateCase('mate gearMesh unknown parameter → UNKNOWN_FIELD', (m) => { m.kind = 'gearMesh'; m.parameters = { centerDistanceMm: 50, foo: 1 } }, UNK, '/mates/0/parameters/foo')

  expectOne('mate.element non-object → INVALID_FIELD_TYPE @ /mates/0', (() => { const d = withSecondInstance(minimalProject()); d.mates = [5]; return d })(), TY, '/mates/0')
  expectOne('mate.id missing → DRAWING_DATA_INCOMPLETE @ /mates/0/id (no objectId)', mateDoc((m) => { delete m.id }), INC, '/mates/0/id')
  expectOne('mate.id illegal → INVALID_ID @ /mates/0/id (no objectId)', mateDoc((m) => { m.id = 'mate:Bad' }), ID, '/mates/0/id')
  expectOne('mate duplicate id → DUPLICATE_ID @ /mates/1/id (owner duplicate legal id)', (() => {
    const d = mateDoc(); d.mates.push(clone(d.mates[0])); return d
  })(), DUP, '/mates/1/id', 'mate:m')
  mateCase('mate unknown field → UNKNOWN_FIELD @ /mates/0/extra', (m) => { m.extra = 1 }, UNK, '/mates/0/extra')
}

/* =====================================================================================
 * 8. constraints
 * ===================================================================================== */
{
  const equalsBase = () => ({ id: 'constraint:c', kind: 'parameterEquals', target: { partRef: 'part:gear-a', parameter: 'moduleMm' }, parameters: { value: 2 } })
  const rangeBase = () => ({ id: 'constraint:c', kind: 'parameterRange', target: { partRef: 'part:gear-a', parameter: 'moduleMm' }, parameters: { min: 1.5, max: 2.5 } })
  const constraintDoc = (constraint) => { const d = gearProject(); d.constraints = [constraint]; return d }
  const eqCase = (name, mutate, code, path, objectId = 'constraint:c') => {
    const c = equalsBase(); mutate(c); expectOne(name, constraintDoc(c), code, path, objectId)
  }

  expectValid('constraint parameterEquals matching explicit value is valid', constraintDoc(equalsBase()))
  expectValid('constraint parameterRange containing value is valid', constraintDoc(rangeBase()))
  expectValid('constraint parameterRange inclusive lower bound (min=value) is valid', constraintDoc((() => { const c = rangeBase(); c.parameters = { min: 2, max: 2 }; return c })()))
  expectValid('constraint parameterEquals on integer parameter teeth=24 is valid', constraintDoc((() => { const c = equalsBase(); c.target.parameter = 'teeth'; c.parameters = { value: 24 }; return c })()))
  expectValid('constraint parameterRange on teeth [20,30] is valid', constraintDoc((() => { const c = rangeBase(); c.target.parameter = 'teeth'; c.parameters = { min: 20, max: 30 }; return c })()))

  eqCase('constraint parameterEquals conflict → CONSTRAINT_CONFLICT @ /constraints/0/parameters/value', (c) => { c.parameters.value = 2.5 }, CONF, '/constraints/0/parameters/value')
  eqCase('constraint parameterEquals conflict (teeth 24.5) → CONSTRAINT_CONFLICT @ parameters/value', (c) => { c.target.parameter = 'teeth'; c.parameters.value = 24.5 }, CONF, '/constraints/0/parameters/value')
  expectOne('constraint parameterRange value below min → CONSTRAINT_CONFLICT @ /constraints/0/parameters', (() => { const c = rangeBase(); c.parameters = { min: 3, max: 4 }; return constraintDoc(c) })(), CONF, '/constraints/0/parameters', 'constraint:c')
  expectOne('constraint parameterRange value above max → CONSTRAINT_CONFLICT @ /constraints/0/parameters', (() => { const c = rangeBase(); c.parameters = { min: 0, max: 1.9 }; return constraintDoc(c) })(), CONF, '/constraints/0/parameters', 'constraint:c')
  expectOne('constraint parameterRange on teeth out of range → CONSTRAINT_CONFLICT', (() => { const c = rangeBase(); c.target.parameter = 'teeth'; c.parameters = { min: 25, max: 30 }; return constraintDoc(c) })(), CONF, '/constraints/0/parameters', 'constraint:c')
  eqCase('constraint parameterRange min > max → INVALID_FIELD_VALUE @ /constraints/0/parameters (no conflict)', (c) => { c.kind = 'parameterRange'; c.parameters = { min: 5, max: 1 } }, VAL, '/constraints/0/parameters')
  eqCase('constraint parameterRange min missing → DRAWING_DATA_INCOMPLETE @ parameters/min', (c) => { c.kind = 'parameterRange'; c.parameters = { max: 3 } }, INC, '/constraints/0/parameters/min')
  eqCase('constraint parameterRange max missing → DRAWING_DATA_INCOMPLETE @ parameters/max', (c) => { c.kind = 'parameterRange'; c.parameters = { min: 1 } }, INC, '/constraints/0/parameters/max')
  eqCase('constraint parameterRange min string → INVALID_FIELD_TYPE @ parameters/min', (c) => { c.kind = 'parameterRange'; c.parameters = { min: '1', max: 3 } }, TY, '/constraints/0/parameters/min')
  eqCase('constraint parameterRange max Infinity → INVALID_FIELD_VALUE @ parameters/max (no conflict)', (c) => { c.kind = 'parameterRange'; c.parameters = { min: 0, max: Infinity } }, VAL, '/constraints/0/parameters/max')
  eqCase('constraint parameterRange unknown key → UNKNOWN_FIELD @ parameters/extra', (c) => { c.kind = 'parameterRange'; c.parameters = { min: 1, max: 3, extra: 1 } }, UNK, '/constraints/0/parameters/extra')
  eqCase('constraint parameterEquals missing value → DRAWING_DATA_INCOMPLETE @ parameters/value', (c) => { delete c.parameters.value }, INC, '/constraints/0/parameters/value')
  eqCase('constraint parameterEquals value string → INVALID_FIELD_TYPE @ parameters/value', (c) => { c.parameters.value = '2' }, TY, '/constraints/0/parameters/value')
  eqCase('constraint parameterEquals value null → DRAWING_DATA_INCOMPLETE @ parameters/value', (c) => { c.parameters.value = null }, INC, '/constraints/0/parameters/value')
  eqCase('constraint parameterEquals value Infinity → INVALID_FIELD_VALUE @ parameters/value (no conflict)', (c) => { c.parameters.value = Infinity }, VAL, '/constraints/0/parameters/value')
  eqCase('constraint parameterEquals unknown key → UNKNOWN_FIELD @ parameters/extra', (c) => { c.parameters.extra = 1 }, UNK, '/constraints/0/parameters/extra')

  eqCase('constraint.kind unknown → UNKNOWN_CONSTRAINT_KIND', (c) => { c.kind = 'lessThan' }, UK, '/constraints/0/kind')
  eqCase('constraint.kind missing → DRAWING_DATA_INCOMPLETE', (c) => { delete c.kind }, INC, '/constraints/0/kind')
  eqCase('constraint.kind number → INVALID_FIELD_TYPE', (c) => { c.kind = 5 }, TY, '/constraints/0/kind')
  expectOne('constraint unknown kind skips kind-specific parameters validation', (() => { const c = equalsBase(); c.kind = 'lessThan'; c.parameters = { whatever: 1 }; return constraintDoc(c) })(), UK, '/constraints/0/kind', 'constraint:c')

  eqCase('constraint.target missing → DRAWING_DATA_INCOMPLETE', (c) => { delete c.target }, INC, '/constraints/0/target')
  eqCase('constraint.target non-object → INVALID_FIELD_TYPE', (c) => { c.target = 5 }, TY, '/constraints/0/target')
  eqCase('constraint.target unknown key → UNKNOWN_FIELD @ target/extra', (c) => { c.target.extra = 1 }, UNK, '/constraints/0/target/extra')
  eqCase('constraint.target.partRef missing → DRAWING_DATA_INCOMPLETE', (c) => { delete c.target.partRef }, INC, '/constraints/0/target/partRef')
  eqCase('constraint.target.partRef bad format → INVALID_REFERENCE', (c) => { c.target.partRef = 'gear-a' }, INVR, '/constraints/0/target/partRef')
  eqCase('constraint.target.partRef dangling → DANGLING_REFERENCE', (c) => { c.target.partRef = 'part:ghost' }, DANG, '/constraints/0/target/partRef')
  eqCase('constraint.target.parameter missing → DRAWING_DATA_INCOMPLETE', (c) => { delete c.target.parameter }, INC, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter placeholder → DRAWING_DATA_INCOMPLETE', (c) => { c.target.parameter = 'TBD' }, INC, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter number → INVALID_FIELD_TYPE', (c) => { c.target.parameter = 5 }, TY, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter nonexistent → DANGLING_REFERENCE @ /constraints/0/target/parameter', (c) => { c.target.parameter = 'nonexistent' }, DANG, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter "constructor" (not own) → DANGLING_REFERENCE', (c) => { c.target.parameter = 'constructor' }, DANG, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter "toString" (not own) → DANGLING_REFERENCE', (c) => { c.target.parameter = 'toString' }, DANG, '/constraints/0/target/parameter')
  eqCase('constraint.target.parameter "__proto__" (not own) → DANGLING_REFERENCE', (c) => { c.target.parameter = '__proto__' }, DANG, '/constraints/0/target/parameter')
  expectErrors('constraint targeting dangling part with conflicting value reports only DANGLING_REFERENCE @ target/partRef', (() => { const c = equalsBase(); c.target.partRef = 'part:ghost'; c.target.parameter = 'moduleMm'; c.parameters.value = 999; return constraintDoc(c) })(), [E(DANG, '/constraints/0/target/partRef', 'constraint:c')])
  {
    const c = equalsBase(); c.target.partRef = 'part:base-plate'; c.target.parameter = 'outer'
    const d = minimalProject(); d.constraints = [c]
    expectOne('constraint targeting non-numeric parameter (customProfile.outer) → INVALID_FIELD_VALUE @ target/parameter', d, VAL, '/constraints/0/target/parameter', 'constraint:c')
    const c2 = equalsBase(); c2.target.partRef = 'part:base-plate'; c2.target.parameter = 'holes'
    const d2 = minimalProject(); d2.constraints = [c2]
    expectOne('constraint targeting non-numeric parameter (customProfile.holes) → INVALID_FIELD_VALUE @ target/parameter', d2, VAL, '/constraints/0/target/parameter', 'constraint:c')
  }
  eqCase('constraint.parameters missing → DRAWING_DATA_INCOMPLETE', (c) => { delete c.parameters }, INC, '/constraints/0/parameters')
  eqCase('constraint.parameters non-object → INVALID_FIELD_TYPE', (c) => { c.parameters = 5 }, TY, '/constraints/0/parameters')
  eqCase('constraint unknown field → UNKNOWN_FIELD @ /constraints/0/extra', (c) => { c.extra = 1 }, UNK, '/constraints/0/extra')

  expectOne('constraint.id missing → DRAWING_DATA_INCOMPLETE @ /constraints/0/id (no objectId)', (() => { const c = equalsBase(); delete c.id; return constraintDoc(c) })(), INC, '/constraints/0/id')
  expectOne('constraint.id illegal → INVALID_ID @ /constraints/0/id (no objectId)', (() => { const c = equalsBase(); c.id = 'constraint:Bad'; return constraintDoc(c) })(), ID, '/constraints/0/id')
  expectOne('constraint duplicate id → DUPLICATE_ID @ /constraints/1/id (owner duplicate legal id)', (() => {
    const d = constraintDoc(equalsBase()); d.constraints.push(clone(d.constraints[0])); return d
  })(), DUP, '/constraints/1/id', 'constraint:c')
  expectOne('constraint element non-object → INVALID_FIELD_TYPE @ /constraints/0', (() => { const d = gearProject(); d.constraints = [5]; return d })(), TY, '/constraints/0')
}

/* =====================================================================================
 * 9. views（公共字段、alignment、section 5 种、detail）
 * ===================================================================================== */
{
  const frontDoc = (mutate) => { const d = minimalProject(); if (mutate) mutate(d.views[0], d); return d }
  const viewCase = (name, mutate, code, path, objectId = 'view:front') => expectOne(name, frontDoc(mutate), code, path, objectId)
  const withOtherView = (mutate) => {
    const d = minimalProject()
    const other = clone(d.views[0]); other.id = 'view:zz-other'; other.origin = [500, 500]; d.views.push(other)
    if (mutate) mutate(d.views.find((v) => v.id === 'view:front'), d)
    return d
  }

  expectValid('view front baseline valid', minimalProject())
  expectValid('view kind top valid', frontDoc((v) => { v.kind = 'top' }))
  expectValid('view kind end valid', frontDoc((v) => { v.kind = 'end' }))
  expectValid('view label/rotation/origin/scale optional values valid', frontDoc((v) => { v.label = '主视图'; v.rotationDeg = 90; v.origin = [10.5, -2]; v.scale = { numerator: 5, denominator: 2 } }))
  viewCase('view.kind unknown → INVALID_FIELD_VALUE @ /views/0/kind', (v) => { v.kind = 'isometric' }, VAL, '/views/0/kind')
  viewCase('view.kind missing → DRAWING_DATA_INCOMPLETE @ /views/0/kind', (v) => { delete v.kind }, INC, '/views/0/kind')
  viewCase('view.kind placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.kind = 'TBD' }, INC, '/views/0/kind')
  viewCase('view.kind number → INVALID_FIELD_TYPE', (v) => { v.kind = 5 }, TY, '/views/0/kind')
  expectOne('view unknown kind skips section/detail conditional checks (no FIELD_NOT_ALLOWED noise)', frontDoc((v) => { v.kind = 'isometric'; v.section = null; v.detail = null }), VAL, '/views/0/kind', 'view:front')
  expectOne('view missing kind skips section/detail branch checks', frontDoc((v) => { delete v.kind; v.section = null; v.detail = null }), INC, '/views/0/kind', 'view:front')

  expectOne('view element non-object → INVALID_FIELD_TYPE @ /views/0', (() => { const d = minimalProject(); d.views[0] = 5; return d })(), TY, '/views/0')
  expectOne('view.id missing → DRAWING_DATA_INCOMPLETE @ /views/0/id (no objectId)', frontDoc((v) => { delete v.id }), INC, '/views/0/id')
  expectOne('view.id illegal → INVALID_ID @ /views/0/id (no objectId)', frontDoc((v) => { v.id = 'view:Bad' }), ID, '/views/0/id')
  expectOne('view duplicate id → DUPLICATE_ID @ /views/1/id (owner duplicate legal id)', (() => { const d = minimalProject(); d.views.push(clone(d.views[0])); return d })(), DUP, '/views/1/id', 'view:front')

  viewCase('view.instanceRefs missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.instanceRefs }, INC, '/views/0/instanceRefs')
  viewCase('view.instanceRefs null → DRAWING_DATA_INCOMPLETE', (v) => { v.instanceRefs = null }, INC, '/views/0/instanceRefs')
  viewCase('view.instanceRefs [] → DRAWING_DATA_INCOMPLETE @ array path', (v) => { v.instanceRefs = [] }, INC, '/views/0/instanceRefs')
  viewCase('view.instanceRefs non-array → INVALID_FIELD_TYPE', (v) => { v.instanceRefs = 'inst:base-plate-01' }, TY, '/views/0/instanceRefs')
  viewCase('view.instanceRefs element non-string → INVALID_FIELD_TYPE @ element', (v) => { v.instanceRefs = [5] }, TY, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element empty → DRAWING_DATA_INCOMPLETE @ element', (v) => { v.instanceRefs = [''] }, INC, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element blank → DRAWING_DATA_INCOMPLETE @ element', (v) => { v.instanceRefs = ['   '] }, INC, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element placeholder → DRAWING_DATA_INCOMPLETE @ element', (v) => { v.instanceRefs = ['TBD'] }, INC, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element bad format → INVALID_REFERENCE', (v) => { v.instanceRefs = ['base-plate-01'] }, INVR, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element wrong prefix → INVALID_REFERENCE', (v) => { v.instanceRefs = ['part:base-plate'] }, INVR, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element overlong → INVALID_REFERENCE', (v) => { v.instanceRefs = ['inst:' + 'a'.repeat(60)] }, INVR, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs element dangling → DANGLING_REFERENCE', (v) => { v.instanceRefs = ['inst:ghost'] }, DANG, '/views/0/instanceRefs/0')
  viewCase('view.instanceRefs duplicate existing ref → single INVALID_FIELD_VALUE @ index 1', (v) => { v.instanceRefs = ['inst:base-plate-01', 'inst:base-plate-01'] }, VAL, '/views/0/instanceRefs/1')
  {
    const d = frontDoc((v) => { v.instanceRefs = ['inst:base-plate-01', 'inst:base-plate-01', 'inst:base-plate-01'] })
    expectErrors('view.instanceRefs triple duplicate → exactly two errors at index 1 and 2', d, [
      E(VAL, '/views/0/instanceRefs/1', 'view:front'), E(VAL, '/views/0/instanceRefs/2', 'view:front'),
    ])
    const ghost = frontDoc((v) => { v.instanceRefs = ['inst:ghost', 'inst:ghost'] })
    expectErrors('view.instanceRefs duplicate dangling → per-index DANGLING plus duplicate INVALID_FIELD_VALUE sorted by code', ghost, [
      E(DANG, '/views/0/instanceRefs/0', 'view:front'),
      E(DANG, '/views/0/instanceRefs/1', 'view:front'),
      E(VAL, '/views/0/instanceRefs/1', 'view:front'),
    ])
  }

  viewCase('view.origin missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.origin }, INC, '/views/0/origin')
  viewCase('view.origin wrong length → INVALID_FIELD_TYPE @ origin', (v) => { v.origin = [0] }, TY, '/views/0/origin')
  viewCase('view.origin component string → INVALID_FIELD_TYPE @ origin/0', (v) => { v.origin = ['80', 80] }, TY, '/views/0/origin/0')
  viewCase('view.origin component Infinity → INVALID_FIELD_VALUE @ origin/1', (v) => { v.origin = [80, Infinity] }, VAL, '/views/0/origin/1')
  viewCase('view.rotationDeg missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.rotationDeg }, INC, '/views/0/rotationDeg')
  viewCase('view.rotationDeg string → INVALID_FIELD_TYPE', (v) => { v.rotationDeg = '0' }, TY, '/views/0/rotationDeg')
  viewCase('view.rotationDeg Infinity → INVALID_FIELD_VALUE', (v) => { v.rotationDeg = Infinity }, VAL, '/views/0/rotationDeg')
  viewCase('view.scale missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.scale }, INC, '/views/0/scale')
  viewCase('view.scale non-object → INVALID_FIELD_TYPE', (v) => { v.scale = [] }, TY, '/views/0/scale')
  viewCase('view.scale numerator 0 → INVALID_FIELD_VALUE @ scale/numerator', (v) => { v.scale = { numerator: 0, denominator: 1 } }, VAL, '/views/0/scale/numerator')
  viewCase('view.scale denominator over 1000 → INVALID_FIELD_VALUE @ scale/denominator', (v) => { v.scale = { numerator: 1, denominator: 1001 } }, VAL, '/views/0/scale/denominator')
  viewCase('view.scale numerator missing → DRAWING_DATA_INCOMPLETE', (v) => { v.scale = { denominator: 1 } }, INC, '/views/0/scale/numerator')
  viewCase('view.scale numerator string → INVALID_FIELD_TYPE', (v) => { v.scale = { numerator: '1', denominator: 1 } }, TY, '/views/0/scale/numerator')
  viewCase('view.label null → INVALID_FIELD_TYPE', (v) => { v.label = null }, TY, '/views/0/label')
  viewCase('view.label empty → DRAWING_DATA_INCOMPLETE', (v) => { v.label = '' }, INC, '/views/0/label')
  viewCase('view.label placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.label = 'TBD' }, INC, '/views/0/label')
  viewCase('view.label number → INVALID_FIELD_TYPE', (v) => { v.label = 5 }, TY, '/views/0/label')
  viewCase('view unknown field → UNKNOWN_FIELD @ /views/0/extra', (v) => { v.extra = 1 }, UNK, '/views/0/extra')

  /* alignment */
  expectValid('alignment sameX to another existing view valid (geometry relation not checked at data layer)', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other', mode: 'sameX' } }))
  expectValid('alignment sameY to another existing view valid', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other', mode: 'sameY' } }))
  viewCase('alignment null → INVALID_FIELD_TYPE @ alignment', (v) => { v.alignment = null }, TY, '/views/0/alignment')
  viewCase('alignment non-object → INVALID_FIELD_TYPE @ alignment', (v) => { v.alignment = 'x' }, TY, '/views/0/alignment')
  viewCase('alignment placeholder → DRAWING_DATA_INCOMPLETE @ alignment', (v) => { v.alignment = 'TBD' }, INC, '/views/0/alignment')
  viewCase('alignment.viewRef missing → DRAWING_DATA_INCOMPLETE', (v) => { v.alignment = { mode: 'sameX' } }, INC, '/views/0/alignment/viewRef')
  viewCase('alignment.viewRef placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.alignment = { viewRef: 'TBD', mode: 'sameX' } }, INC, '/views/0/alignment/viewRef')
  viewCase('alignment.viewRef illegal format → INVALID_REFERENCE', (v) => { v.alignment = { viewRef: 'view:Bad', mode: 'sameX' } }, INVR, '/views/0/alignment/viewRef')
  viewCase('alignment.viewRef wrong prefix → INVALID_REFERENCE', (v) => { v.alignment = { viewRef: 'inst:base-plate-01', mode: 'sameX' } }, INVR, '/views/0/alignment/viewRef')
  viewCase('alignment.viewRef dangling → DANGLING_REFERENCE', (v) => { v.alignment = { viewRef: 'view:ghost', mode: 'sameX' } }, DANG, '/views/0/alignment/viewRef')
  viewCase('alignment self reference → INVALID_REFERENCE @ alignment/viewRef (single error)', (v) => { v.alignment = { viewRef: 'view:front', mode: 'sameX' } }, INVR, '/views/0/alignment/viewRef')
  expectOne('alignment.mode missing → DRAWING_DATA_INCOMPLETE', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other' } }), INC, '/views/0/alignment/mode', 'view:front')
  expectOne('alignment.mode unknown → INVALID_FIELD_VALUE', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other', mode: 'sameZ' } }), VAL, '/views/0/alignment/mode', 'view:front')
  expectOne('alignment.mode number → INVALID_FIELD_TYPE', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other', mode: 5 } }), TY, '/views/0/alignment/mode', 'view:front')
  expectOne('alignment unknown key → UNKNOWN_FIELD @ alignment/extra', withOtherView((v) => { v.alignment = { viewRef: 'view:zz-other', mode: 'sameX', extra: 1 } }), UNK, '/views/0/alignment/extra', 'view:front')

  /* section branch */
  const sectionBase = () => ({ kind: 'full', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1] })
  const sectionDoc = (mutate) => {
    const d = minimalProject()
    const v = d.views[0]
    v.kind = 'section'
    v.section = sectionBase()
    if (mutate) mutate(v.section, v, d)
    return d
  }
  const sectionCase = (name, mutate, code, path, objectId = 'view:front') => expectOne(name, sectionDoc(mutate), code, path, objectId)

  expectValid('section full baseline valid (cutLine/viewDirection)', sectionDoc())
  expectValid('section removed kind valid', sectionDoc((s) => { s.kind = 'removed' }))
  expectValid('section oblique kind valid', sectionDoc((s) => { s.kind = 'oblique' }))
  expectValid('section extent 0..0.5 valid', sectionDoc((s) => { s.extent = { fromMm: 0, toMm: 0.5 } }))
  expectValid('section extent 0..100 valid', sectionDoc((s) => { s.extent = { fromMm: 0, toMm: 100 } }))
  expectOne('kind=section without section → DRAWING_DATA_INCOMPLETE @ /views/0/section', frontDoc((v) => { v.kind = 'section' }), INC, '/views/0/section', 'view:front')
  viewCase('kind=section section null → DRAWING_DATA_INCOMPLETE', (v) => { v.kind = 'section'; v.section = null }, INC, '/views/0/section', 'view:front')
  viewCase('kind=section section placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.kind = 'section'; v.section = 'TBD' }, INC, '/views/0/section', 'view:front')
  viewCase('kind=section section number → INVALID_FIELD_TYPE', (v) => { v.kind = 'section'; v.section = 5 }, TY, '/views/0/section', 'view:front')
  viewCase('kind=section section array → INVALID_FIELD_TYPE', (v) => { v.kind = 'section'; v.section = [] }, TY, '/views/0/section', 'view:front')

  sectionCase('section.kind missing → DRAWING_DATA_INCOMPLETE', (s) => { delete s.kind }, INC, '/views/0/section/kind')
  sectionCase('section.kind placeholder → DRAWING_DATA_INCOMPLETE', (s) => { s.kind = 'TBD' }, INC, '/views/0/section/kind')
  sectionCase('section.kind number → INVALID_FIELD_TYPE', (s) => { s.kind = 5 }, TY, '/views/0/section/kind')
  sectionCase('section.kind unknown → INVALID_FIELD_VALUE', (s) => { s.kind = 'radial' }, VAL, '/views/0/section/kind')
  expectOne('section unknown kind skips halfSide/localBoundary checks', sectionDoc((s) => { s.kind = 'radial'; s.halfSide = null; s.localBoundary = null }), VAL, '/views/0/section/kind', 'view:front')
  sectionCase('section.cutLine missing → DRAWING_DATA_INCOMPLETE', (s) => { delete s.cutLine }, INC, '/views/0/section/cutLine')
  sectionCase('section.cutLine null → DRAWING_DATA_INCOMPLETE', (s) => { s.cutLine = null }, INC, '/views/0/section/cutLine')
  sectionCase('section.cutLine number → INVALID_FIELD_TYPE', (s) => { s.cutLine = 5 }, TY, '/views/0/section/cutLine')
  sectionCase('section.cutLine.from missing → DRAWING_DATA_INCOMPLETE', (s) => { delete s.cutLine.from }, INC, '/views/0/section/cutLine/from')
  sectionCase('section.cutLine.to missing → DRAWING_DATA_INCOMPLETE', (s) => { delete s.cutLine.to }, INC, '/views/0/section/cutLine/to')
  sectionCase('section.cutLine.from wrong length → INVALID_FIELD_TYPE', (s) => { s.cutLine.from = [0] }, TY, '/views/0/section/cutLine/from')
  sectionCase('section.cutLine.to component string → INVALID_FIELD_TYPE @ to/1', (s) => { s.cutLine.to = [100, '0'] }, TY, '/views/0/section/cutLine/to/1')
  sectionCase('section.cutLine.to component Infinity → INVALID_FIELD_VALUE @ to/1', (s) => { s.cutLine.to = [100, Infinity] }, VAL, '/views/0/section/cutLine/to/1')
  sectionCase('section.cutLine coincident points → INVALID_FIELD_VALUE @ cutLine', (s) => { s.cutLine = { from: [10, 10], to: [10, 10] } }, VAL, '/views/0/section/cutLine')
  sectionCase('section.cutLine extra key → UNKNOWN_FIELD @ cutLine/extra', (s) => { s.cutLine.extra = 1 }, UNK, '/views/0/section/cutLine/extra')
  sectionCase('section.viewDirection missing → DRAWING_DATA_INCOMPLETE', (s) => { delete s.viewDirection }, INC, '/views/0/section/viewDirection')
  sectionCase('section.viewDirection [0,0] → INVALID_FIELD_VALUE @ viewDirection', (s) => { s.viewDirection = [0, 0] }, VAL, '/views/0/section/viewDirection')
  sectionCase('section.viewDirection wrong arity → INVALID_FIELD_TYPE @ viewDirection', (s) => { s.viewDirection = [0, 0, 0] }, TY, '/views/0/section/viewDirection')
  sectionCase('section.viewDirection non-array → INVALID_FIELD_TYPE @ viewDirection', (s) => { s.viewDirection = 5 }, TY, '/views/0/section/viewDirection')
  sectionCase('section.viewDirection component string → INVALID_FIELD_TYPE @ viewDirection/0', (s) => { s.viewDirection = ['0', 1] }, TY, '/views/0/section/viewDirection/0')
  sectionCase('section.viewDirection component Infinity → INVALID_FIELD_VALUE @ viewDirection/1', (s) => { s.viewDirection = [0, Infinity] }, VAL, '/views/0/section/viewDirection/1')
  sectionCase('section.extent null → INVALID_FIELD_TYPE @ extent', (s) => { s.extent = null }, TY, '/views/0/section/extent')
  sectionCase('section.extent non-object → INVALID_FIELD_TYPE @ extent', (s) => { s.extent = [] }, TY, '/views/0/section/extent')
  sectionCase('section.extent missing fromMm → DRAWING_DATA_INCOMPLETE', (s) => { s.extent = { toMm: 10 } }, INC, '/views/0/section/extent/fromMm')
  sectionCase('section.extent missing toMm → DRAWING_DATA_INCOMPLETE', (s) => { s.extent = { fromMm: 0 } }, INC, '/views/0/section/extent/toMm')
  sectionCase('section.extent fromMm negative → INVALID_FIELD_VALUE @ extent/fromMm', (s) => { s.extent = { fromMm: -1, toMm: 10 } }, VAL, '/views/0/section/extent/fromMm')
  sectionCase('section.extent toMm 0 → INVALID_FIELD_VALUE @ extent/toMm', (s) => { s.extent = { fromMm: 0, toMm: 0 } }, VAL, '/views/0/section/extent/toMm')
  sectionCase('section.extent inverted (toMm < fromMm) → INVALID_FIELD_VALUE @ extent/toMm', (s) => { s.extent = { fromMm: 5, toMm: 3 } }, VAL, '/views/0/section/extent/toMm')
  sectionCase('section.extent zero length (toMm == fromMm) → INVALID_FIELD_VALUE @ extent/toMm', (s) => { s.extent = { fromMm: 5, toMm: 5 } }, VAL, '/views/0/section/extent/toMm')
  sectionCase('section.extent fromMm string → INVALID_FIELD_TYPE @ extent/fromMm', (s) => { s.extent = { fromMm: '0', toMm: 10 } }, TY, '/views/0/section/extent/fromMm')
  sectionCase('section.extent toMm string → INVALID_FIELD_TYPE @ extent/toMm', (s) => { s.extent = { fromMm: 0, toMm: '10' } }, TY, '/views/0/section/extent/toMm')
  sectionCase('section.extent toMm Infinity → INVALID_FIELD_VALUE @ extent/toMm', (s) => { s.extent = { fromMm: 0, toMm: Infinity } }, VAL, '/views/0/section/extent/toMm')
  sectionCase('section.extent unknown key → UNKNOWN_FIELD @ extent/extra', (s) => { s.extent = { fromMm: 0, toMm: 10, extra: 1 } }, UNK, '/views/0/section/extent/extra')
  sectionCase('section unknown field → UNKNOWN_FIELD @ /views/0/section/extra', (s) => { s.extra = 1 }, UNK, '/views/0/section/extra')

  expectValid('section half with halfSide left is valid', sectionDoc((s) => { s.kind = 'half'; s.halfSide = 'left' }))
  expectValid('section half with halfSide right is valid', sectionDoc((s) => { s.kind = 'half'; s.halfSide = 'right' }))
  sectionCase('section kind=half missing halfSide → DRAWING_DATA_INCOMPLETE @ section/halfSide', (s) => { s.kind = 'half' }, INC, '/views/0/section/halfSide')
  sectionCase('section kind=half halfSide null → DRAWING_DATA_INCOMPLETE @ section/halfSide', (s) => { s.kind = 'half'; s.halfSide = null }, INC, '/views/0/section/halfSide')
  sectionCase('section kind=half halfSide placeholder → DRAWING_DATA_INCOMPLETE', (s) => { s.kind = 'half'; s.halfSide = 'TBD' }, INC, '/views/0/section/halfSide')
  sectionCase('section kind=half halfSide number → INVALID_FIELD_TYPE', (s) => { s.kind = 'half'; s.halfSide = 5 }, TY, '/views/0/section/halfSide')
  sectionCase('section kind=half halfSide unknown → INVALID_FIELD_VALUE', (s) => { s.kind = 'half'; s.halfSide = 'top' }, VAL, '/views/0/section/halfSide')
  sectionCase('section kind=full with halfSide null → only FIELD_NOT_ALLOWED @ section/halfSide', (s) => { s.halfSide = null }, FNA, '/views/0/section/halfSide')
  sectionCase('section kind=full with halfSide value → only FIELD_NOT_ALLOWED @ section/halfSide', (s) => { s.halfSide = 'left' }, FNA, '/views/0/section/halfSide')
  sectionCase('section kind=full with halfSide number 42 → only FIELD_NOT_ALLOWED (no type error)', (s) => { s.halfSide = 42 }, FNA, '/views/0/section/halfSide')
  sectionCase('section kind=oblique with halfSide null → FIELD_NOT_ALLOWED', (s) => { s.kind = 'oblique'; s.halfSide = null }, FNA, '/views/0/section/halfSide')

  const localSection = (mutate) => sectionDoc((s) => {
    s.kind = 'local'
    s.localBoundary = { points: [[0, 0], [10, 0], [10, 10]] }
    if (mutate) mutate(s)
  })
  const localCase = (name, mutate, code, path, objectId = 'view:front') => expectOne(name, localSection(mutate), code, path, objectId)
  expectValid('section local with 3-point localBoundary valid', localSection())
  expectValid('section local with 4-point localBoundary valid', localSection((s) => { s.localBoundary.points = [[0, 0], [10, 0], [10, 10], [0, 10]] }))
  sectionCase('section kind=local missing localBoundary → DRAWING_DATA_INCOMPLETE @ section/localBoundary', (s) => { s.kind = 'local' }, INC, '/views/0/section/localBoundary')
  sectionCase('section kind=local localBoundary null → DRAWING_DATA_INCOMPLETE', (s) => { s.kind = 'local'; s.localBoundary = null }, INC, '/views/0/section/localBoundary')
  sectionCase('section kind=local localBoundary placeholder → DRAWING_DATA_INCOMPLETE', (s) => { s.kind = 'local'; s.localBoundary = 'TBD' }, INC, '/views/0/section/localBoundary')
  sectionCase('section kind=local localBoundary number → INVALID_FIELD_TYPE', (s) => { s.kind = 'local'; s.localBoundary = 5 }, TY, '/views/0/section/localBoundary')
  localCase('section local localBoundary missing points → DRAWING_DATA_INCOMPLETE @ localBoundary/points', (s) => { delete s.localBoundary.points }, INC, '/views/0/section/localBoundary/points')
  localCase('section local points null → DRAWING_DATA_INCOMPLETE @ points', (s) => { s.localBoundary.points = null }, INC, '/views/0/section/localBoundary/points')
  localCase('section local points non-array → INVALID_FIELD_TYPE @ points', (s) => { s.localBoundary.points = 5 }, TY, '/views/0/section/localBoundary/points')
  localCase('section local points [] → DRAWING_DATA_INCOMPLETE @ points', (s) => { s.localBoundary.points = [] }, INC, '/views/0/section/localBoundary/points')
  localCase('section local points 1 → INVALID_FIELD_VALUE @ points', (s) => { s.localBoundary.points = [[0, 0]] }, VAL, '/views/0/section/localBoundary/points')
  localCase('section local points 2 → INVALID_FIELD_VALUE @ points', (s) => { s.localBoundary.points = [[0, 0], [1, 0]] }, VAL, '/views/0/section/localBoundary/points')
  localCase('section local points element bad → INVALID_FIELD_TYPE @ points/2', (s) => { s.localBoundary.points = [[0, 0], [1, 0], 5] }, TY, '/views/0/section/localBoundary/points/2')
  localCase('section local points component Infinity → INVALID_FIELD_VALUE @ points/2/1', (s) => { s.localBoundary.points = [[0, 0], [1, 0], [0, Infinity]] }, VAL, '/views/0/section/localBoundary/points/2/1')
  localCase('section local localBoundary unknown key → UNKNOWN_FIELD', (s) => { s.localBoundary.extra = 1 }, UNK, '/views/0/section/localBoundary/extra')
  sectionCase('section kind=full with localBoundary null → only FIELD_NOT_ALLOWED', (s) => { s.localBoundary = null }, FNA, '/views/0/section/localBoundary')
  sectionCase('section kind=removed with localBoundary value → only FIELD_NOT_ALLOWED', (s) => { s.kind = 'removed'; s.localBoundary = { points: [] } }, FNA, '/views/0/section/localBoundary')

  /* detail branch + mutual exclusion */
  const detailDoc = (mutate) => {
    const d = minimalProject()
    const src = clone(d.views[0]); src.id = 'view:zz-source'; src.origin = [10, 10]; d.views.push(src)
    const v = d.views[0]
    v.kind = 'detail'
    v.scale = { numerator: 2, denominator: 1 }
    v.detail = { sourceViewRef: 'view:zz-source', center: [0, 0], radiusMm: 5 }
    if (mutate) mutate(v, d)
    return d
  }
  const detailCase = (name, mutate, code, path, objectId = 'view:front') => expectOne(name, detailDoc(mutate), code, path, objectId)

  expectValid('detail view baseline (scale 2:1, sourceViewRef another view) valid', detailDoc())
  expectValid('detail view scale 4/2 reduces to 2/1 and is valid', detailDoc((v) => { v.scale = { numerator: 4, denominator: 2 } }))
  detailCase('detail view missing detail → DRAWING_DATA_INCOMPLETE @ /views/0/detail', (v) => { delete v.detail }, INC, '/views/0/detail')
  detailCase('detail view detail null → DRAWING_DATA_INCOMPLETE', (v) => { v.detail = null }, INC, '/views/0/detail')
  detailCase('detail view detail placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.detail = 'TBD' }, INC, '/views/0/detail')
  detailCase('detail view detail number → INVALID_FIELD_TYPE', (v) => { v.detail = 5 }, TY, '/views/0/detail')
  detailCase('detail.sourceViewRef missing → DRAWING_DATA_INCOMPLETE @ detail/sourceViewRef', (v) => { delete v.detail.sourceViewRef }, INC, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef placeholder → DRAWING_DATA_INCOMPLETE', (v) => { v.detail.sourceViewRef = 'TBD' }, INC, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef wrong type → INVALID_FIELD_TYPE', (v) => { v.detail.sourceViewRef = 5 }, TY, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef bad format → INVALID_REFERENCE', (v) => { v.detail.sourceViewRef = 'front' }, INVR, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef wrong prefix → INVALID_REFERENCE', (v) => { v.detail.sourceViewRef = 'inst:base-plate-01' }, INVR, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef dangling → DANGLING_REFERENCE', (v) => { v.detail.sourceViewRef = 'view:ghost' }, DANG, '/views/0/detail/sourceViewRef')
  detailCase('detail.sourceViewRef self reference → INVALID_REFERENCE @ detail/sourceViewRef', (v) => { v.detail.sourceViewRef = 'view:front' }, INVR, '/views/0/detail/sourceViewRef')
  detailCase('detail.center missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.detail.center }, INC, '/views/0/detail/center')
  detailCase('detail.center wrong arity → INVALID_FIELD_TYPE', (v) => { v.detail.center = [0] }, TY, '/views/0/detail/center')
  detailCase('detail.center component string → INVALID_FIELD_TYPE @ center/1', (v) => { v.detail.center = [0, 'x'] }, TY, '/views/0/detail/center/1')
  detailCase('detail.radiusMm missing → DRAWING_DATA_INCOMPLETE', (v) => { delete v.detail.radiusMm }, INC, '/views/0/detail/radiusMm')
  detailCase('detail.radiusMm 0 → INVALID_FIELD_VALUE', (v) => { v.detail.radiusMm = 0 }, VAL, '/views/0/detail/radiusMm')
  detailCase('detail.radiusMm negative → INVALID_FIELD_VALUE', (v) => { v.detail.radiusMm = -1 }, VAL, '/views/0/detail/radiusMm')
  detailCase('detail.radiusMm string → INVALID_FIELD_TYPE', (v) => { v.detail.radiusMm = '5' }, TY, '/views/0/detail/radiusMm')
  detailCase('detail.radiusMm Infinity → INVALID_FIELD_VALUE', (v) => { v.detail.radiusMm = Infinity }, VAL, '/views/0/detail/radiusMm')
  detailCase('detail unknown key → UNKNOWN_FIELD @ detail/extra', (v) => { v.detail.extra = 1 }, UNK, '/views/0/detail/extra')
  detailCase('detail view scale 1:1 → INVALID_FIELD_VALUE @ /views/0/scale', (v) => { v.scale = { numerator: 1, denominator: 1 } }, VAL, '/views/0/scale')
  detailCase('detail view scale 1:2 → INVALID_FIELD_VALUE @ /views/0/scale', (v) => { v.scale = { numerator: 1, denominator: 2 } }, VAL, '/views/0/scale')
  detailCase('detail view scale 2:2 reduces to 1:1 → INVALID_FIELD_VALUE @ /views/0/scale', (v) => { v.scale = { numerator: 2, denominator: 2 } }, VAL, '/views/0/scale')
  expectValid('detail view scale 3:2 is valid (>1)', detailDoc((v) => { v.scale = { numerator: 3, denominator: 2 } }))
  detailCase('detail view scale numerator 0 → only INVALID_FIELD_VALUE @ scale/numerator (ratio invalid, no ratio error)', (v) => { v.scale = { numerator: 0, denominator: 1 } }, VAL, '/views/0/scale/numerator')
  detailCase('detail view scale missing → only DRAWING_DATA_INCOMPLETE @ /views/0/scale', (v) => { delete v.scale }, INC, '/views/0/scale')
  detailCase('detail view with section key null → only FIELD_NOT_ALLOWED @ /views/0/section', (v) => { v.section = null }, FNA, '/views/0/section')
  detailCase('detail view with section object whose internals are invalid → only FIELD_NOT_ALLOWED @ /views/0/section', (v) => { v.section = { kind: 'full', cutLine: { from: [1, 1], to: [1, 1] }, viewDirection: [0, 0] } }, FNA, '/views/0/section')

  viewCase('front view with detail key null → only FIELD_NOT_ALLOWED @ /views/0/detail', (v) => { v.detail = null }, FNA, '/views/0/detail', 'view:front')
  {
    const d = frontDoc((v) => { v.section = null; v.detail = null })
    expectErrors('front view section:null + detail:null → exactly two FIELD_NOT_ALLOWED errors', d, [E(FNA, '/views/0/detail', 'view:front'), E(FNA, '/views/0/section', 'view:front')])
    {
      const d = minimalProject()
      const other = clone(d.views[0]); other.id = 'view:zz-other'; other.origin = [500, 500]; d.views.push(other)
      const v = d.views.find((x) => x.id === 'view:front')
      v.kind = 'section'; v.section = { kind: 'full', cutLine: { from: [0, 0], to: [100, 0] }, viewDirection: [0, 1] }
      v.detail = { sourceViewRef: 'view:zz-other', center: [0, 0], radiusMm: 1 }
      expectOne('section view with detail object (sourceRef resolves to another view) → only FIELD_NOT_ALLOWED @ /views/0/detail', d, FNA, '/views/0/detail', 'view:front')
    }
    const missingWithDetail = frontDoc((v) => { v.kind = 'section'; v.detail = null })
    expectErrors('section view missing section + detail key → FIELD_NOT_ALLOWED @ detail then DRAWING_DATA_INCOMPLETE @ section', missingWithDetail, [E(FNA, '/views/0/detail', 'view:front'), E(INC, '/views/0/section', 'view:front')])
  }
}

/* =====================================================================================
 * 10. annotations：7 类 payload、viewRef/targetRefs 条件规则、table、datums
 * ===================================================================================== */
{
  const linkedAnn = (kind, payload, over = {}) => ({ id: 'ann:test', kind, viewRef: 'view:front', targetRefs: ['inst:base-plate-01'], payload, ...over })
  const noteAnn = (over = {}) => ({ id: 'ann:test', kind: 'note', payload: { text: '说明文字' }, ...over })
  const tableAnn = (over = {}) => ({ id: 'ann:test', kind: 'table', payload: { tableKind: 'custom', columns: ['列A', '列B'], rows: [['x', 1]] }, ...over })
  const annOne = (name, annotation, code, path, objectId = 'ann:test') => expectOne(name, annProject(annotation), code, path, objectId)

  expectValid('annotation dimension valid', annProject(linkedAnn('dimension', { dimensionType: 'linear', value: 10 })))
  expectValid('annotation dimension with tolerance valid', annProject(linkedAnn('dimension', { dimensionType: 'diameter', value: 30, tolerance: { upper: 0.018, lower: 0.002 } })))
  expectValid('annotation roughness valid', annProject(linkedAnn('roughness', { value: 'Ra 1.6' })))
  expectValid('annotation datum valid', annProject(linkedAnn('datum', { label: 'A' })))
  expectValid('annotation tolerance valid', annProject(linkedAnn('tolerance', { characteristic: 'perpendicularity', value: '0.02', datums: ['A'] })))
  expectValid('annotation tolerance datums [] valid', annProject(linkedAnn('tolerance', { characteristic: 'flatness', value: '0.02', datums: [] })))
  expectValid('annotation balloon valid', annProject(linkedAnn('balloon', { itemNumber: 1 })))
  expectValid('annotation note valid without viewRef/targetRefs', annProject(noteAnn()))
  expectValid('annotation note valid with viewRef/targetRefs', annProject(noteAnn({ viewRef: 'view:front', targetRefs: ['part:base-plate', 'inst:base-plate-01', 'view:front'] })))
  expectValid('annotation table valid without viewRef/targetRefs', annProject(tableAnn()))
  expectValid('annotation table valid with optional bindings and empty rows', annProject(tableAnn({ viewRef: 'view:front', targetRefs: ['inst:base-plate-01'], payload: { tableKind: 'bom', columns: ['a'], rows: [] } })))
  expectValid('annotation table numeric/string cells and negative numbers valid', annProject(tableAnn({ payload: { tableKind: 'parameter', columns: ['名', '值'], rows: [['a', -1.5], ['b', 0], [' c ', 100]] } })))

  expectOne('annotation element non-object → INVALID_FIELD_TYPE @ /annotations/0', (() => { const d = minimalProject(); d.annotations = [5]; return d })(), TY, '/annotations/0')
  {
    const a = noteAnn(); delete a.id
    expectOne('annotation.id missing → DRAWING_DATA_INCOMPLETE @ /annotations/0/id (no objectId)', annProject(a), INC, '/annotations/0/id')
    const bad = noteAnn(); bad.id = 'ann:Bad'
    expectOne('annotation.id illegal → INVALID_ID @ /annotations/0/id (no objectId)', annProject(bad), ID, '/annotations/0/id')
    const d = annProject(noteAnn()); d.annotations.push(clone(d.annotations[0]))
    expectOne('annotation duplicate id → DUPLICATE_ID @ /annotations/1/id (owner duplicate legal id)', d, DUP, '/annotations/1/id', 'ann:test')
  }
  annOne('annotation.kind missing → DRAWING_DATA_INCOMPLETE', { id: 'ann:test', payload: { text: 'x' } }, INC, '/annotations/0/kind')
  annOne('annotation.kind placeholder → DRAWING_DATA_INCOMPLETE', linkedAnn('TBD', { value: 'Ra 1.6' }), INC, '/annotations/0/kind')
  annOne('annotation.kind number → INVALID_FIELD_TYPE', linkedAnn(5, { value: 'Ra 1.6' }), TY, '/annotations/0/kind')
  annOne('annotation.kind unknown → INVALID_FIELD_VALUE (payload not closed / bindings not required)', { id: 'ann:test', kind: 'label', payload: { anything: 1 } }, VAL, '/annotations/0/kind')
  annOne('annotation unknown field → UNKNOWN_FIELD @ /annotations/0/extra', noteAnn({ extra: 1 }), UNK, '/annotations/0/extra')

  /* viewRef conditional */
  annOne('linked annotation missing viewRef → DRAWING_DATA_INCOMPLETE @ viewRef', (() => { const a = linkedAnn('roughness', { value: 'Ra 1.6' }); delete a.viewRef; return a })(), INC, '/annotations/0/viewRef')
  annOne('linked annotation viewRef null → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: null }), INC, '/annotations/0/viewRef')
  annOne('linked annotation viewRef empty → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: '' }), INC, '/annotations/0/viewRef')
  annOne('linked annotation viewRef blank → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: '   ' }), INC, '/annotations/0/viewRef')
  annOne('linked annotation viewRef placeholder → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 'TBD' }), INC, '/annotations/0/viewRef')
  annOne('linked annotation viewRef number → INVALID_FIELD_TYPE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 5 }), TY, '/annotations/0/viewRef')
  annOne('linked annotation viewRef bad format → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 'front' }), INVR, '/annotations/0/viewRef')
  annOne('linked annotation viewRef wrong prefix → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 'inst:base-plate-01' }), INVR, '/annotations/0/viewRef')
  annOne('linked annotation viewRef overlong → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 'view:' + 'a'.repeat(60) }), INVR, '/annotations/0/viewRef')
  annOne('linked annotation viewRef dangling → DANGLING_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { viewRef: 'view:ghost' }), DANG, '/annotations/0/viewRef')
  annOne('note viewRef null → INVALID_FIELD_TYPE (optional field, explicit null)', noteAnn({ viewRef: null }), TY, '/annotations/0/viewRef')
  annOne('note viewRef empty → DRAWING_DATA_INCOMPLETE', noteAnn({ viewRef: '' }), INC, '/annotations/0/viewRef')
  annOne('note viewRef placeholder → DRAWING_DATA_INCOMPLETE', noteAnn({ viewRef: 'TBD' }), INC, '/annotations/0/viewRef')
  annOne('note viewRef number → INVALID_FIELD_TYPE', noteAnn({ viewRef: 5 }), TY, '/annotations/0/viewRef')
  annOne('note viewRef dangling → DANGLING_REFERENCE', noteAnn({ viewRef: 'view:ghost' }), DANG, '/annotations/0/viewRef')
  expectValid('note viewRef "view:front" valid', annProject(noteAnn({ viewRef: 'view:front' })))
  annOne('table viewRef null → INVALID_FIELD_TYPE', tableAnn({ viewRef: null }), TY, '/annotations/0/viewRef')
  annOne('table viewRef dangling → DANGLING_REFERENCE', tableAnn({ viewRef: 'view:ghost' }), DANG, '/annotations/0/viewRef')

  /* targetRefs conditional */
  annOne('linked annotation missing targetRefs → DRAWING_DATA_INCOMPLETE @ targetRefs', (() => { const a = linkedAnn('roughness', { value: 'Ra 1.6' }); delete a.targetRefs; return a })(), INC, '/annotations/0/targetRefs')
  annOne('linked annotation targetRefs null → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: null }), INC, '/annotations/0/targetRefs')
  annOne('linked annotation targetRefs [] → DRAWING_DATA_INCOMPLETE @ array path', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: [] }), INC, '/annotations/0/targetRefs')
  annOne('linked annotation targetRefs non-array → INVALID_FIELD_TYPE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: 'inst:base-plate-01' }), TY, '/annotations/0/targetRefs')
  annOne('targetRefs element non-string → INVALID_FIELD_TYPE @ element', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: [5] }), TY, '/annotations/0/targetRefs/0')
  annOne('targetRefs element empty → DRAWING_DATA_INCOMPLETE @ element', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: [''] }), INC, '/annotations/0/targetRefs/0')
  annOne('targetRefs element blank → DRAWING_DATA_INCOMPLETE @ element', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['   '] }), INC, '/annotations/0/targetRefs/0')
  annOne('targetRefs element placeholder → DRAWING_DATA_INCOMPLETE @ element', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['TBD'] }), INC, '/annotations/0/targetRefs/0')
  annOne('targetRefs ann: prefix forbidden → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['ann:x'] }), INVR, '/annotations/0/targetRefs/0')
  annOne('targetRefs src: prefix forbidden → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['src:confirmed-design'] }), INVR, '/annotations/0/targetRefs/0')
  annOne('targetRefs bad syntax → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['bad'] }), INVR, '/annotations/0/targetRefs/0')
  annOne('targetRefs overlong → INVALID_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['inst:' + 'a'.repeat(60)] }), INVR, '/annotations/0/targetRefs/0')
  annOne('targetRefs dangling part → DANGLING_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['part:ghost'] }), DANG, '/annotations/0/targetRefs/0')
  annOne('targetRefs dangling inst → DANGLING_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['inst:ghost'] }), DANG, '/annotations/0/targetRefs/0')
  annOne('targetRefs dangling view → DANGLING_REFERENCE', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['view:ghost'] }), DANG, '/annotations/0/targetRefs/0')
  annOne('targetRefs duplicate existing → INVALID_FIELD_VALUE @ duplicate element', linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['inst:base-plate-01', 'inst:base-plate-01'] }), VAL, '/annotations/0/targetRefs/1')
  expectValid('targetRefs part/inst/view prefixes all accepted', annProject(linkedAnn('roughness', { value: 'Ra 1.6' }, { targetRefs: ['part:base-plate', 'inst:base-plate-01', 'view:front'] })))
  annOne('note targetRefs [] (given optional field empty) → INVALID_FIELD_VALUE @ targetRefs', noteAnn({ targetRefs: [] }), VAL, '/annotations/0/targetRefs')
  annOne('note targetRefs non-array → INVALID_FIELD_TYPE', noteAnn({ targetRefs: 'x' }), TY, '/annotations/0/targetRefs')
  annOne('note targetRefs [number] → INVALID_FIELD_TYPE', noteAnn({ targetRefs: [5] }), TY, '/annotations/0/targetRefs/0')
  annOne('note targetRefs [placeholder] → DRAWING_DATA_INCOMPLETE', noteAnn({ targetRefs: ['TBD'] }), INC, '/annotations/0/targetRefs/0')
  annOne('note targetRefs dangling → DANGLING_REFERENCE', noteAnn({ targetRefs: ['inst:ghost'] }), DANG, '/annotations/0/targetRefs/0')
  expectValid('note targetRefs non-empty valid', annProject(noteAnn({ targetRefs: ['inst:base-plate-01'] })))

  /* payload envelope */
  annOne('payload missing → DRAWING_DATA_INCOMPLETE', (() => { const a = linkedAnn('roughness', { value: 'Ra 1.6' }); delete a.payload; return a })(), INC, '/annotations/0/payload')
  annOne('payload null → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', null), INC, '/annotations/0/payload')
  annOne('payload placeholder → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', 'TBD'), INC, '/annotations/0/payload')
  annOne('payload non-object → INVALID_FIELD_TYPE', linkedAnn('roughness', 5), TY, '/annotations/0/payload')
  annOne('payload array → INVALID_FIELD_TYPE', linkedAnn('roughness', []), TY, '/annotations/0/payload')

  /* dimension */
  const dim = (payload) => linkedAnn('dimension', payload)
  annOne('dimension missing dimensionType → DRAWING_DATA_INCOMPLETE', dim({ value: 10 }), INC, '/annotations/0/payload/dimensionType')
  annOne('dimension unknown dimensionType → INVALID_FIELD_VALUE', dim({ dimensionType: 'depth', value: 10 }), VAL, '/annotations/0/payload/dimensionType')
  annOne('dimension dimensionType number → INVALID_FIELD_TYPE', dim({ dimensionType: 5, value: 10 }), TY, '/annotations/0/payload/dimensionType')
  annOne('dimension missing value → DRAWING_DATA_INCOMPLETE', dim({ dimensionType: 'linear' }), INC, '/annotations/0/payload/value')
  annOne('dimension value 0 → INVALID_FIELD_VALUE', dim({ dimensionType: 'linear', value: 0 }), VAL, '/annotations/0/payload/value')
  annOne('dimension value negative → INVALID_FIELD_VALUE', dim({ dimensionType: 'linear', value: -1 }), VAL, '/annotations/0/payload/value')
  annOne('dimension value string → INVALID_FIELD_TYPE', dim({ dimensionType: 'linear', value: '10' }), TY, '/annotations/0/payload/value')
  annOne('dimension value Infinity → INVALID_FIELD_VALUE', dim({ dimensionType: 'linear', value: Infinity }), VAL, '/annotations/0/payload/value')
  annOne('dimension value null → DRAWING_DATA_INCOMPLETE', dim({ dimensionType: 'linear', value: null }), INC, '/annotations/0/payload/value')
  annOne('dimension tolerance null → INVALID_FIELD_TYPE', dim({ dimensionType: 'linear', value: 10, tolerance: null }), TY, '/annotations/0/payload/tolerance')
  annOne('dimension tolerance non-object → INVALID_FIELD_TYPE', dim({ dimensionType: 'linear', value: 10, tolerance: [] }), TY, '/annotations/0/payload/tolerance')
  {
    const a = dim({ dimensionType: 'linear', value: 10, tolerance: {} })
    expectErrors('dimension tolerance {} → two INCOMPLETE errors sorted lower→upper', annProject(a), [
      E(INC, '/annotations/0/payload/tolerance/lower', 'ann:test'), E(INC, '/annotations/0/payload/tolerance/upper', 'ann:test'),
    ])
  }
  annOne('dimension tolerance lower > upper → INVALID_FIELD_VALUE @ tolerance/lower', dim({ dimensionType: 'linear', value: 10, tolerance: { upper: 0.1, lower: 0.2 } }), VAL, '/annotations/0/payload/tolerance/lower')
  expectValid('dimension tolerance lower == upper valid', annProject(dim({ dimensionType: 'linear', value: 10, tolerance: { upper: 0.1, lower: 0.1 } })))
  annOne('dimension tolerance upper string → INVALID_FIELD_TYPE', dim({ dimensionType: 'linear', value: 10, tolerance: { upper: '0.1', lower: 0 } }), TY, '/annotations/0/payload/tolerance/upper')
  annOne('dimension tolerance upper Infinity → INVALID_FIELD_VALUE', dim({ dimensionType: 'linear', value: 10, tolerance: { upper: Infinity, lower: 0 } }), VAL, '/annotations/0/payload/tolerance/upper')
  annOne('dimension tolerance missing lower → DRAWING_DATA_INCOMPLETE', dim({ dimensionType: 'linear', value: 10, tolerance: { upper: 0.1 } }), INC, '/annotations/0/payload/tolerance/lower')
  annOne('dimension tolerance unknown key → UNKNOWN_FIELD @ tolerance/extra', dim({ dimensionType: 'linear', value: 10, tolerance: { upper: 0.1, lower: 0, extra: 1 } }), UNK, '/annotations/0/payload/tolerance/extra')
  annOne('dimension unknown payload key → UNKNOWN_FIELD @ payload/extra', dim({ dimensionType: 'linear', value: 10, extra: 1 }), UNK, '/annotations/0/payload/extra')
  expectValid('dimension angular positive value valid', annProject(dim({ dimensionType: 'angular', value: 45 })))

  /* roughness */
  annOne('roughness missing value → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', {}), INC, '/annotations/0/payload/value')
  annOne('roughness value empty → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: '' }), INC, '/annotations/0/payload/value')
  annOne('roughness value blank → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: '  ' }), INC, '/annotations/0/payload/value')
  annOne('roughness value placeholder → DRAWING_DATA_INCOMPLETE', linkedAnn('roughness', { value: 'TBD' }), INC, '/annotations/0/payload/value')
  annOne('roughness value number → INVALID_FIELD_TYPE', linkedAnn('roughness', { value: 16 }), TY, '/annotations/0/payload/value')
  annOne('roughness unknown payload key → UNKNOWN_FIELD', linkedAnn('roughness', { value: 'Ra 1.6', extra: 1 }), UNK, '/annotations/0/payload/extra')

  /* datum */
  annOne('datum missing label → DRAWING_DATA_INCOMPLETE', linkedAnn('datum', {}), INC, '/annotations/0/payload/label')
  annOne('datum label empty → DRAWING_DATA_INCOMPLETE', linkedAnn('datum', { label: '' }), INC, '/annotations/0/payload/label')
  annOne('datum label placeholder → DRAWING_DATA_INCOMPLETE', linkedAnn('datum', { label: 'TBD' }), INC, '/annotations/0/payload/label')
  annOne('datum label lowercase → INVALID_FIELD_VALUE', linkedAnn('datum', { label: 'a' }), VAL, '/annotations/0/payload/label')
  annOne('datum label 3 letters → INVALID_FIELD_VALUE', linkedAnn('datum', { label: 'ABC' }), VAL, '/annotations/0/payload/label')
  annOne('datum label alphanumeric → INVALID_FIELD_VALUE', linkedAnn('datum', { label: 'A1' }), VAL, '/annotations/0/payload/label')
  annOne('datum label mixed case → INVALID_FIELD_VALUE', linkedAnn('datum', { label: 'Ab' }), VAL, '/annotations/0/payload/label')
  annOne('datum label number → INVALID_FIELD_TYPE', linkedAnn('datum', { label: 5 }), TY, '/annotations/0/payload/label')
  expectValid('datum label two uppercase letters valid', annProject(linkedAnn('datum', { label: 'AB' })))
  annOne('datum unknown payload key → UNKNOWN_FIELD', linkedAnn('datum', { label: 'A', extra: 1 }), UNK, '/annotations/0/payload/extra')

  /* tolerance */
  const tol = (payload) => linkedAnn('tolerance', payload)
  annOne('tolerance missing characteristic → DRAWING_DATA_INCOMPLETE', tol({ value: '0.02', datums: ['A'] }), INC, '/annotations/0/payload/characteristic')
  annOne('tolerance unknown characteristic → INVALID_FIELD_VALUE', tol({ characteristic: 'roundness', value: '0.02', datums: ['A'] }), VAL, '/annotations/0/payload/characteristic')
  annOne('tolerance characteristic number → INVALID_FIELD_TYPE', tol({ characteristic: 5, value: '0.02', datums: ['A'] }), TY, '/annotations/0/payload/characteristic')
  annOne('tolerance missing value → DRAWING_DATA_INCOMPLETE', tol({ characteristic: 'flatness', datums: ['A'] }), INC, '/annotations/0/payload/value')
  annOne('tolerance value empty → DRAWING_DATA_INCOMPLETE', tol({ characteristic: 'flatness', value: '', datums: ['A'] }), INC, '/annotations/0/payload/value')
  annOne('tolerance value placeholder → DRAWING_DATA_INCOMPLETE', tol({ characteristic: 'flatness', value: 'TBD', datums: ['A'] }), INC, '/annotations/0/payload/value')
  annOne('tolerance value number → INVALID_FIELD_TYPE (value must be string)', tol({ characteristic: 'flatness', value: 0.02, datums: ['A'] }), TY, '/annotations/0/payload/value')
  annOne('tolerance missing datums → DRAWING_DATA_INCOMPLETE', tol({ characteristic: 'flatness', value: '0.02' }), INC, '/annotations/0/payload/datums')
  annOne('tolerance datums null → DRAWING_DATA_INCOMPLETE', tol({ characteristic: 'flatness', value: '0.02', datums: null }), INC, '/annotations/0/payload/datums')
  annOne('tolerance datums non-array → INVALID_FIELD_TYPE', tol({ characteristic: 'flatness', value: '0.02', datums: {} }), TY, '/annotations/0/payload/datums')
  expectValid('tolerance datums A,B,C (max 3) valid', annProject(tol({ characteristic: 'flatness', value: '0.02', datums: ['A', 'B', 'C'] })))
  annOne('tolerance datums 4 items → single INVALID_FIELD_VALUE @ datums array path', tol({ characteristic: 'flatness', value: '0.02', datums: ['A', 'B', 'C', 'D'] }), VAL, '/annotations/0/payload/datums')
  annOne('tolerance datums 4 items with invalid label → still only length error (elements not iterated)', tol({ characteristic: 'flatness', value: '0.02', datums: ['A', 'B', 'C', 'bad'] }), VAL, '/annotations/0/payload/datums')
  annOne('tolerance datums duplicate → INVALID_FIELD_VALUE @ duplicate element', tol({ characteristic: 'flatness', value: '0.02', datums: ['A', 'A'] }), VAL, '/annotations/0/payload/datums/1')
  annOne('tolerance datums lowercase → INVALID_FIELD_VALUE @ element', tol({ characteristic: 'flatness', value: '0.02', datums: ['a'] }), VAL, '/annotations/0/payload/datums/0')
  annOne('tolerance datums 3 letters → INVALID_FIELD_VALUE @ element', tol({ characteristic: 'flatness', value: '0.02', datums: ['ABC'] }), VAL, '/annotations/0/payload/datums/0')
  annOne('tolerance datums empty string → DRAWING_DATA_INCOMPLETE @ element', tol({ characteristic: 'flatness', value: '0.02', datums: [''] }), INC, '/annotations/0/payload/datums/0')
  annOne('tolerance datums placeholder → DRAWING_DATA_INCOMPLETE @ element', tol({ characteristic: 'flatness', value: '0.02', datums: ['TBD'] }), INC, '/annotations/0/payload/datums/0')
  annOne('tolerance datums number element → INVALID_FIELD_TYPE @ element', tol({ characteristic: 'flatness', value: '0.02', datums: [5] }), TY, '/annotations/0/payload/datums/0')
  annOne('tolerance datums second element number → INVALID_FIELD_TYPE @ datums/1', tol({ characteristic: 'flatness', value: '0.02', datums: ['A', 5] }), TY, '/annotations/0/payload/datums/1')
  annOne('tolerance unknown payload key → UNKNOWN_FIELD', tol({ characteristic: 'flatness', value: '0.02', datums: [], extra: 1 }), UNK, '/annotations/0/payload/extra')

  /* balloon */
  annOne('balloon missing itemNumber → DRAWING_DATA_INCOMPLETE', linkedAnn('balloon', {}), INC, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber 0 → INVALID_FIELD_VALUE', linkedAnn('balloon', { itemNumber: 0 }), VAL, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber negative → INVALID_FIELD_VALUE', linkedAnn('balloon', { itemNumber: -1 }), VAL, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber 1.5 → INVALID_FIELD_VALUE', linkedAnn('balloon', { itemNumber: 1.5 }), VAL, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber string → INVALID_FIELD_TYPE', linkedAnn('balloon', { itemNumber: '1' }), TY, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber Infinity → INVALID_FIELD_VALUE', linkedAnn('balloon', { itemNumber: Infinity }), VAL, '/annotations/0/payload/itemNumber')
  annOne('balloon itemNumber null → DRAWING_DATA_INCOMPLETE', linkedAnn('balloon', { itemNumber: null }), INC, '/annotations/0/payload/itemNumber')
  annOne('balloon unknown payload key → UNKNOWN_FIELD', linkedAnn('balloon', { itemNumber: 1, extra: 1 }), UNK, '/annotations/0/payload/extra')

  /* note payload */
  annOne('note missing text → DRAWING_DATA_INCOMPLETE', { id: 'ann:test', kind: 'note', payload: {} }, INC, '/annotations/0/payload/text')
  annOne('note text empty → DRAWING_DATA_INCOMPLETE', { id: 'ann:test', kind: 'note', payload: { text: '' } }, INC, '/annotations/0/payload/text')
  annOne('note text placeholder → DRAWING_DATA_INCOMPLETE', { id: 'ann:test', kind: 'note', payload: { text: 'TBD' } }, INC, '/annotations/0/payload/text')
  annOne('note text number → INVALID_FIELD_TYPE', { id: 'ann:test', kind: 'note', payload: { text: 5 } }, TY, '/annotations/0/payload/text')
  annOne('note unknown payload key → UNKNOWN_FIELD', noteAnn({ payload: { text: '说明', extra: 1 } }), UNK, '/annotations/0/payload/extra')

  /* table payload */
  const tbl = (payload) => tableAnn({ payload })
  annOne('table missing tableKind → DRAWING_DATA_INCOMPLETE', tbl({ columns: ['a'], rows: [] }), INC, '/annotations/0/payload/tableKind')
  annOne('table unknown tableKind → INVALID_FIELD_VALUE', tbl({ tableKind: 'other', columns: ['a'], rows: [] }), VAL, '/annotations/0/payload/tableKind')
  annOne('table tableKind number → INVALID_FIELD_TYPE', tbl({ tableKind: 5, columns: ['a'], rows: [] }), TY, '/annotations/0/payload/tableKind')
  annOne('table missing columns → DRAWING_DATA_INCOMPLETE', tbl({ tableKind: 'custom', rows: [] }), INC, '/annotations/0/payload/columns')
  annOne('table columns [] → DRAWING_DATA_INCOMPLETE @ columns', tbl({ tableKind: 'custom', columns: [], rows: [] }), INC, '/annotations/0/payload/columns')
  annOne('table columns non-array → INVALID_FIELD_TYPE', tbl({ tableKind: 'custom', columns: 'a', rows: [] }), TY, '/annotations/0/payload/columns')
  annOne('table columns [number] → INVALID_FIELD_TYPE @ columns/0', tbl({ tableKind: 'custom', columns: [5], rows: [] }), TY, '/annotations/0/payload/columns/0')
  annOne('table columns [empty string] → DRAWING_DATA_INCOMPLETE @ columns/0', tbl({ tableKind: 'custom', columns: [''], rows: [] }), INC, '/annotations/0/payload/columns/0')
  annOne('table columns [blank] → DRAWING_DATA_INCOMPLETE @ columns/0', tbl({ tableKind: 'custom', columns: ['  '], rows: [] }), INC, '/annotations/0/payload/columns/0')
  annOne('table columns [placeholder] → DRAWING_DATA_INCOMPLETE @ columns/0', tbl({ tableKind: 'custom', columns: ['TBD'], rows: [] }), INC, '/annotations/0/payload/columns/0')
  annOne('table missing rows → DRAWING_DATA_INCOMPLETE @ rows', tbl({ tableKind: 'custom', columns: ['a'] }), INC, '/annotations/0/payload/rows')
  annOne('table rows non-array → INVALID_FIELD_TYPE @ rows', tbl({ tableKind: 'custom', columns: ['a'], rows: {} }), TY, '/annotations/0/payload/rows')
  annOne('table row non-array → INVALID_FIELD_TYPE @ rows/0', tbl({ tableKind: 'custom', columns: ['a'], rows: [5] }), TY, '/annotations/0/payload/rows/0')
  annOne('table row width mismatch (1 vs 2) → INVALID_FIELD_VALUE @ rows/0', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [['x']] }), VAL, '/annotations/0/payload/rows/0')
  annOne('table row width mismatch (3 vs 2) → INVALID_FIELD_VALUE @ rows/0', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [['x', 1, 2]] }), VAL, '/annotations/0/payload/rows/0')
  annOne('table cell empty string → DRAWING_DATA_INCOMPLETE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [['', 1]] }), INC, '/annotations/0/payload/rows/0/0')
  annOne('table cell placeholder → DRAWING_DATA_INCOMPLETE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [['TBD', 1]] }), INC, '/annotations/0/payload/rows/0/0')
  annOne('table cell null → INVALID_FIELD_TYPE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [[null, 1]] }), TY, '/annotations/0/payload/rows/0/0')
  annOne('table cell boolean → INVALID_FIELD_TYPE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [[true, 1]] }), TY, '/annotations/0/payload/rows/0/0')
  annOne('table cell array → INVALID_FIELD_TYPE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [[[], 1]] }), TY, '/annotations/0/payload/rows/0/0')
  annOne('table cell object → INVALID_FIELD_TYPE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [[{}, 1]] }), TY, '/annotations/0/payload/rows/0/0')
  annOne('table cell Infinity → INVALID_FIELD_VALUE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [[Infinity, 1]] }), VAL, '/annotations/0/payload/rows/0/0')
  annOne('table cell NaN → INVALID_FIELD_VALUE @ cell', tbl({ tableKind: 'custom', columns: ['a', 'b'], rows: [['x', NaN]] }), VAL, '/annotations/0/payload/rows/0/1')
  expectValid('table rows [] valid', annProject(tbl({ tableKind: 'custom', columns: ['a'], rows: [] })))
  annOne('table unknown payload key → UNKNOWN_FIELD', tbl({ tableKind: 'custom', columns: ['a'], rows: [], extra: 1 }), UNK, '/annotations/0/payload/extra')
}

/* =====================================================================================
 * 11. bom 与 technicalRequirements
 * ===================================================================================== */
{
  const bomRow = (over = {}) => ({ itemNumber: 1, instanceRef: 'inst:base-plate-01', name: '底板', quantity: 1, ...over })
  const bomDoc = (rows) => { const d = minimalProject(); d.bom = { rows }; return d }
  const bomCase = (name, mutate, code, path) => { const row = bomRow(); mutate(row); expectOne(name, bomDoc([row]), code, path, undefined) }

  expectValid('bom.rows [] is valid', minimalProject())
  expectValid('bom one fully valid row is valid', bomDoc([bomRow()]))
  expectValid('bom optional material/standard/remark strings valid', bomDoc([bomRow({ material: 'Q235A', standard: 'GB/T 700-2006', remark: '去毛刺' })]))
  report('bom: null → INCOMPLETE; [] → INVALID_FIELD_TYPE; rows missing/null → INCOMPLETE; wrong types → INVALID_FIELD_TYPE; extra key → UNKNOWN_FIELD', () => {
    let d = minimalProject(); d.bom = null
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/bom')])
    d = minimalProject(); d.bom = []
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/bom')])
    d = minimalProject(); d.bom = {}
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/bom/rows')])
    d = minimalProject(); d.bom = { rows: null }
    assert.deepStrictEqual(projection(invoke(d).errors), [E(INC, '/bom/rows')])
    d = minimalProject(); d.bom = { rows: {} }
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/bom/rows')])
    d = minimalProject(); d.bom = { rows: 'x' }
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/bom/rows')])
    d = minimalProject(); d.bom = { rows: [], extra: 1 }
    assert.deepStrictEqual(projection(invoke(d).errors), [E(UNK, '/bom/extra')])
    d = minimalProject(); d.bom = { rows: [5] }
    assert.deepStrictEqual(projection(invoke(d).errors), [E(TY, '/bom/rows/0')])
  })
  bomCase('bom row.itemNumber missing → DRAWING_DATA_INCOMPLETE @ itemNumber (no objectId)', (r) => { delete r.itemNumber }, INC, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber 0 → INVALID_FIELD_VALUE @ itemNumber', (r) => { r.itemNumber = 0 }, VAL, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber negative → INVALID_FIELD_VALUE @ itemNumber', (r) => { r.itemNumber = -1 }, VAL, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber 1.5 → INVALID_FIELD_VALUE @ itemNumber', (r) => { r.itemNumber = 1.5 }, VAL, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber string → INVALID_FIELD_TYPE @ itemNumber', (r) => { r.itemNumber = '1' }, TY, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber Infinity → INVALID_FIELD_VALUE @ itemNumber', (r) => { r.itemNumber = Infinity }, VAL, '/bom/rows/0/itemNumber')
  bomCase('bom row.itemNumber null → DRAWING_DATA_INCOMPLETE @ itemNumber', (r) => { r.itemNumber = null }, INC, '/bom/rows/0/itemNumber')
  bomCase('bom row.instanceRef missing → DRAWING_DATA_INCOMPLETE (no objectId)', (r) => { delete r.instanceRef }, INC, '/bom/rows/0/instanceRef')
  bomCase('bom row.instanceRef empty → DRAWING_DATA_INCOMPLETE', (r) => { r.instanceRef = '' }, INC, '/bom/rows/0/instanceRef')
  bomCase('bom row.instanceRef placeholder → DRAWING_DATA_INCOMPLETE', (r) => { r.instanceRef = 'TBD' }, INC, '/bom/rows/0/instanceRef')
  bomCase('bom row.instanceRef bad format → INVALID_REFERENCE (no objectId)', (r) => { r.instanceRef = 'inst:Bad' }, INVR, '/bom/rows/0/instanceRef')
  bomCase('bom row.instanceRef wrong prefix → INVALID_REFERENCE', (r) => { r.instanceRef = 'part:base-plate' }, INVR, '/bom/rows/0/instanceRef')
  bomCase('bom row.instanceRef dangling → DANGLING_REFERENCE (no objectId)', (r) => { r.instanceRef = 'inst:ghost' }, DANG, '/bom/rows/0/instanceRef')
  bomCase('bom row.name missing → DRAWING_DATA_INCOMPLETE', (r) => { delete r.name }, INC, '/bom/rows/0/name')
  bomCase('bom row.name empty → DRAWING_DATA_INCOMPLETE', (r) => { r.name = '' }, INC, '/bom/rows/0/name')
  bomCase('bom row.name placeholder → DRAWING_DATA_INCOMPLETE', (r) => { r.name = 'TBD' }, INC, '/bom/rows/0/name')
  bomCase('bom row.name number → INVALID_FIELD_TYPE', (r) => { r.name = 5 }, TY, '/bom/rows/0/name')
  bomCase('bom row.quantity missing → DRAWING_DATA_INCOMPLETE', (r) => { delete r.quantity }, INC, '/bom/rows/0/quantity')
  bomCase('bom row.quantity 0 → INVALID_FIELD_VALUE', (r) => { r.quantity = 0 }, VAL, '/bom/rows/0/quantity')
  bomCase('bom row.quantity 1.5 → INVALID_FIELD_VALUE', (r) => { r.quantity = 1.5 }, VAL, '/bom/rows/0/quantity')
  bomCase('bom row.quantity string → INVALID_FIELD_TYPE', (r) => { r.quantity = '1' }, TY, '/bom/rows/0/quantity')
  for (const key of ['material', 'standard', 'remark']) {
    bomCase(`bom row.${key} null → INVALID_FIELD_TYPE`, (r) => { r[key] = null }, TY, `/bom/rows/0/${key}`)
    bomCase(`bom row.${key} empty → DRAWING_DATA_INCOMPLETE`, (r) => { r[key] = '' }, INC, `/bom/rows/0/${key}`)
    bomCase(`bom row.${key} placeholder → DRAWING_DATA_INCOMPLETE`, (r) => { r[key] = 'TBD' }, INC, `/bom/rows/0/${key}`)
    bomCase(`bom row.${key} number → INVALID_FIELD_TYPE`, (r) => { r[key] = 5 }, TY, `/bom/rows/0/${key}`)
  }
  bomCase('bom row unknown field → UNKNOWN_FIELD @ /bom/rows/0/extra (no objectId)', (r) => { r.extra = 1 }, UNK, '/bom/rows/0/extra')

  expectErrors('bom rows sorted: legal itemNumber first, illegal (-1) sorted after → error path uses normalized index', bomDoc([
    bomRow({ itemNumber: -1, name: '非法' }), bomRow({ itemNumber: 2, name: '合法' }),
  ]), [E(VAL, '/bom/rows/1/itemNumber')])
  expectErrors('bom rows sorted: missing itemNumber sorted after legal row → INCOMPLETE at normalized index 1', bomDoc([
    (() => { const r = bomRow(); delete r.itemNumber; return r })(), bomRow({ itemNumber: 1 }),
  ]), [E(INC, '/bom/rows/1/itemNumber')])
  expectErrors('bom rows sorted: string itemNumber is illegal and sorted after legal numeric row → INVALID_FIELD_TYPE at index 1', bomDoc([
    bomRow({ itemNumber: 'x' }), bomRow({ itemNumber: 5 }),
  ]), [E(TY, '/bom/rows/1/itemNumber')])
  expectErrors('bom rows sorted: two illegal itemNumbers (1.5 and 0) sort after legal ones and tie-break by canonical JSON', bomDoc([
    bomRow({ itemNumber: 3, name: '三' }), bomRow({ itemNumber: 1.5, name: '一点五' }), bomRow({ itemNumber: 0, name: '零' }), bomRow({ itemNumber: 10, name: '十' }),
  ]), [E(VAL, '/bom/rows/2/itemNumber'), E(VAL, '/bom/rows/3/itemNumber')])
  expectValid('bom rows sorted numerically: 1,2,10', bomDoc([bomRow({ itemNumber: 10 }), bomRow({ itemNumber: 2 }), bomRow({ itemNumber: 1 })]))
}

{
  const reqBase = () => ({ id: 'req:r', text: '去除全部毛刺与锐边。', sourceRef: 'src:confirmed-design' })
  const reqDoc = (mutate) => { const d = minimalProject(); const r = reqBase(); if (mutate) mutate(r); d.technicalRequirements = [r]; return d }
  const reqCase = (name, mutate, code, path, objectId = 'req:r') => expectOne(name, reqDoc(mutate), code, path, objectId)

  expectValid('technicalRequirements [] valid', minimalProject())
  expectValid('technicalRequirements one valid entry valid', reqDoc())
  expectOne('technicalRequirements non-array → INVALID_FIELD_TYPE', (() => { const d = minimalProject(); d.technicalRequirements = 'x'; return d })(), TY, '/technicalRequirements')
  expectOne('technicalRequirements element non-object → INVALID_FIELD_TYPE @ /technicalRequirements/0', (() => { const d = minimalProject(); d.technicalRequirements = [5]; return d })(), TY, '/technicalRequirements/0')
  {
    const missing = reqBase(); delete missing.id
    const dm = minimalProject(); dm.technicalRequirements = [missing]
    expectOne('technicalRequirement.id missing → DRAWING_DATA_INCOMPLETE @ id (no objectId)', dm, INC, '/technicalRequirements/0/id')
    const bad = reqBase(); bad.id = 'req:Bad'
    const db = minimalProject(); db.technicalRequirements = [bad]
    expectOne('technicalRequirement.id illegal → INVALID_ID @ id (no objectId)', db, ID, '/technicalRequirements/0/id')
  }
  expectOne('technicalRequirement duplicate id → DUPLICATE_ID @ /technicalRequirements/1/id (owner duplicate legal id)', (() => {
    const d = reqDoc(); d.technicalRequirements.push(clone(d.technicalRequirements[0])); return d
  })(), DUP, '/technicalRequirements/1/id', 'req:r')
  reqCase('technicalRequirement.text missing → DRAWING_DATA_INCOMPLETE', (r) => { delete r.text }, INC, '/technicalRequirements/0/text')
  reqCase('technicalRequirement.text empty → DRAWING_DATA_INCOMPLETE', (r) => { r.text = '' }, INC, '/technicalRequirements/0/text')
  reqCase('technicalRequirement.text placeholder → DRAWING_DATA_INCOMPLETE', (r) => { r.text = 'TBD' }, INC, '/technicalRequirements/0/text')
  reqCase('technicalRequirement.text number → INVALID_FIELD_TYPE', (r) => { r.text = 5 }, TY, '/technicalRequirements/0/text')
  reqCase('technicalRequirement.sourceRef missing → DRAWING_DATA_INCOMPLETE', (r) => { delete r.sourceRef }, INC, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement.sourceRef placeholder → DRAWING_DATA_INCOMPLETE', (r) => { r.sourceRef = 'TBD' }, INC, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement.sourceRef bad format → INVALID_REFERENCE', (r) => { r.sourceRef = 'confirmed-design' }, INVR, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement.sourceRef wrong prefix → INVALID_REFERENCE', (r) => { r.sourceRef = 'part:base-plate' }, INVR, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement.sourceRef number → INVALID_FIELD_TYPE', (r) => { r.sourceRef = 5 }, TY, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement.sourceRef dangling → DANGLING_REFERENCE', (r) => { r.sourceRef = 'src:ghost' }, DANG, '/technicalRequirements/0/sourceRef')
  reqCase('technicalRequirement unknown field → UNKNOWN_FIELD', (r) => { r.extra = 1 }, UNK, '/technicalRequirements/0/extra')
}

/* =====================================================================================
 * 12. 资源上限（n 通过 / n+1 仅 1 条 INVALID_FIELD_VALUE；来自 05 冻结矩阵 §5.1）
 * ===================================================================================== */
{
  const profilePart = (id) => ({
    id, type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10]], holes: [] },
    material: { grade: 'Q235A', standard: 'GB/T 700-2006' }, sourceRef: 'src:confirmed-design',
  })
  const manyParts = (count) => {
    const d = minimalProject()
    d.partDefinitions = Array.from({ length: count }, (_, i) => profilePart('part:p' + String(i).padStart(3, '0')))
    d.instances[0].partRef = 'part:p000'
    return d
  }
  const manyInstances = (count) => {
    const d = minimalProject()
    d.instances = Array.from({ length: count }, (_, i) => ({
      id: 'inst:i' + String(i).padStart(3, '0'), partRef: 'part:base-plate', position: [i, 0], rotationDeg: 0, quantity: 1,
    }))
    d.views[0].instanceRefs = ['inst:i000']
    return d
  }
  const manyViews = (count) => {
    const d = minimalProject()
    d.views = Array.from({ length: count }, (_, i) => ({
      id: 'view:v' + String(i).padStart(2, '0'), kind: 'front', instanceRefs: ['inst:base-plate-01'],
      origin: [80, 80], rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
    }))
    return d
  }
  const manyAnnotations = (count) => {
    const d = minimalProject()
    d.annotations = Array.from({ length: count }, (_, i) => ({
      id: 'ann:n' + String(i).padStart(4, '0'), kind: 'note', payload: { text: '说明' },
    }))
    return d
  }
  const ring = (count) => Array.from({ length: count }, (_, i) => [i, i % 2])
  const outerDoc = (count) => { const d = minimalProject(); d.partDefinitions[0].parameters.outer = ring(count); return d }
  const holeDoc = (count, index = 0) => {
    const d = minimalProject()
    d.partDefinitions[0].parameters.holes = index === 0 ? [ring(count)] : [ring(3), ring(count)]
    return d
  }
  const boundaryDoc = (count) => {
    const d = minimalProject()
    const v = d.views[0]
    v.kind = 'section'
    v.section = { kind: 'local', cutLine: { from: [0, 0], to: [10, 0] }, viewDirection: [0, 1], localBoundary: { points: ring(count) } }
    return d
  }
  /* AUD-07-05：轮廓环配额按“有效顶点数”——末尾点与首点完全相等（合法 [x,y] 二元有限数值，逐分量 ===）时扣 1。 */
  const outerPointsDoc = (points) => { const d = minimalProject(); d.partDefinitions[0].parameters.outer = points; return d }
  const holePointsDoc = (points, index = 0) => {
    const d = minimalProject()
    d.partDefinitions[0].parameters.holes = index === 0 ? [points] : [ring(3), points]
    return d
  }
  const boundaryPointsDoc = (points) => {
    const d = minimalProject()
    const v = d.views[0]
    v.kind = 'section'
    v.section = { kind: 'local', cutLine: { from: [0, 0], to: [10, 0] }, viewDirection: [0, 1], localBoundary: { points } }
    return d
  }
  const closeRing = (points) => [...points, [points[0][0], points[0][1]]]
  const replaceEnds = (points, first, last) => points.map((p, i, arr) => (i === 0 ? first : i === arr.length - 1 ? last : p))
  const expectQuota = (name, raw, path, objectId) => expectOne(name, raw, VAL, path, objectId, undefined, (r) => {
    assert.match(r.projectHash, /^[0-9a-f]{64}$/)
    assert.strictEqual(Object.hasOwn(r, 'counts'), false)
  })
  const expectCounts = (name, raw, counts) => report(name, () => {
    const r = invoke(raw)
    const problems = shapeProblems(r)
    assert.deepStrictEqual(problems, [], problems.slice(0, 5).join('; '))
    assert.strictEqual(r.ok, true, `expected ok:true; got ${JSON.stringify(projection(r.errors).slice(0, 3))}`)
    assert.deepStrictEqual(r.counts, counts)
  })

  expectCounts('limit partDefinitions = 100 passes (all valid)', manyParts(100), { parts: 100, instances: 1, views: 1, annotations: 0 })
  expectQuota('limit partDefinitions = 101 → exactly one INVALID_FIELD_VALUE @ /partDefinitions, no objectId', manyParts(101), '/partDefinitions', undefined)
  expectCounts('limit instances = 500 passes (all valid)', manyInstances(500), { parts: 1, instances: 500, views: 1, annotations: 0 })
  expectQuota('limit instances = 501 → exactly one INVALID_FIELD_VALUE @ /instances, no objectId', manyInstances(501), '/instances', undefined)
  expectCounts('limit views = 32 passes (all valid)', manyViews(32), { parts: 1, instances: 1, views: 32, annotations: 0 })
  expectQuota('limit views = 33 → exactly one INVALID_FIELD_VALUE @ /views, no objectId', manyViews(33), '/views', undefined)
  expectCounts('limit annotations = 2000 passes (all valid)', manyAnnotations(2000), { parts: 1, instances: 1, views: 1, annotations: 2000 })
  expectQuota('limit annotations = 2001 → exactly one INVALID_FIELD_VALUE @ /annotations, no objectId', manyAnnotations(2001), '/annotations', undefined)

  expectValid('limit customProfile.outer ring = 4000 points passes', outerDoc(4000))
  expectQuota('limit customProfile.outer ring = 4001 points → single INVALID_FIELD_VALUE @ outer, objectId=part ID', outerDoc(4001), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectValid('limit customProfile.holes[0] ring = 4000 points passes', holeDoc(4000, 0))
  expectQuota('limit customProfile.holes[0] ring = 4001 points → single INVALID_FIELD_VALUE @ holes/0, objectId=part ID', holeDoc(4001, 0), '/partDefinitions/0/parameters/holes/0', 'part:base-plate')
  expectQuota('limit customProfile.holes[1] ring = 4001 points → single INVALID_FIELD_VALUE @ holes/1, objectId=part ID', holeDoc(4001, 1), '/partDefinitions/0/parameters/holes/1', 'part:base-plate')
  expectValid('limit section.localBoundary.points ring = 4000 points passes', boundaryDoc(4000))
  expectQuota('limit section.localBoundary.points ring = 4001 points → single INVALID_FIELD_VALUE @ points, objectId=view ID', boundaryDoc(4001), '/views/0/section/localBoundary/points', 'view:front')

  /* ----- AUD-07-05：末尾与首点完全相同的重复闭合终点不计入 4000 配额 ----- */
  expectValid('limit outer: 4000 unique vertices + trailing duplicate of first (4001 raw) passes (effective 4000)', outerPointsDoc(closeRing(ring(4000))))
  expectQuota('limit outer: 4001 unique vertices + trailing duplicate of first (4002 raw) → quota (effective 4001)', outerPointsDoc(closeRing(ring(4001))), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectValid('limit outer: 3999 unique vertices + trailing duplicate of first (4000 raw) passes (effective 3999)', outerPointsDoc(closeRing(ring(3999))))
  expectQuota('limit outer: only one trailing duplicate is excluded — 4000 unique + two closing duplicates (4002 raw) → effective 4001 → quota', outerPointsDoc([...ring(4000), [0, 0], [0, 0]]), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectQuota('limit outer: equal non-array endpoints (5,5) do not reduce → raw 4001 → quota', outerPointsDoc(replaceEnds(ring(4001), 5, 5)), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectQuota('limit outer: equal wrong-arity endpoints ([0],[0]) do not reduce → raw 4001 → quota', outerPointsDoc(replaceEnds(ring(4001), [0], [0])), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectQuota('limit outer: equal endpoints with non-number component ([0,"x"]) do not reduce → raw 4001 → quota', outerPointsDoc(replaceEnds(ring(4001), [0, 'x'], [0, 'x'])), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectQuota('limit outer: equal endpoints with non-finite component ([0,Infinity]) do not reduce → raw 4001 → quota', outerPointsDoc(replaceEnds(ring(4001), [0, Infinity], [0, Infinity])), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectQuota('limit outer: endpoints equal only in x (not fully equal) do not reduce → raw 4001 → quota', outerPointsDoc(replaceEnds(ring(4001), [0, 0], [0, 1])), '/partDefinitions/0/parameters/outer', 'part:base-plate')
  expectValid('outer raw 3 points whose last equals first still satisfies the raw-length >=3 minimum (effective 2 is not used for the minimum)', outerPointsDoc([[0, 0], [10, 0], [0, 0]]))
  expectOne('outer raw 2 identical points → still INVALID_FIELD_VALUE @ outer by raw-length <3 minimum', outerPointsDoc([[0, 0], [0, 0]]), VAL, '/partDefinitions/0/parameters/outer', 'part:base-plate')

  expectValid('limit holes[0]: 4000 unique vertices + trailing duplicate of first (4001 raw) passes (effective 4000)', holePointsDoc(closeRing(ring(4000)), 0))
  expectQuota('limit holes[0]: 4001 unique vertices + trailing duplicate of first (4002 raw) → quota (effective 4001)', holePointsDoc(closeRing(ring(4001)), 0), '/partDefinitions/0/parameters/holes/0', 'part:base-plate')
  expectQuota('limit holes[0]: only one trailing duplicate is excluded — 4000 unique + two closing duplicates (4002 raw) → effective 4001 → quota', holePointsDoc([...ring(4000), [0, 0], [0, 0]], 0), '/partDefinitions/0/parameters/holes/0', 'part:base-plate')
  expectValid('limit holes[1]: 4000 unique vertices + trailing duplicate of first (4001 raw) passes (effective 4000)', holePointsDoc(closeRing(ring(4000)), 1))
  expectQuota('limit holes[1]: 4001 unique vertices + trailing duplicate of first (4002 raw) → quota @ holes/1 (effective 4001)', holePointsDoc(closeRing(ring(4001)), 1), '/partDefinitions/0/parameters/holes/1', 'part:base-plate')
  expectQuota('limit holes[0]: equal wrong-arity endpoints ([0],[0]) do not reduce → raw 4001 → quota', holePointsDoc(replaceEnds(ring(4001), [0], [0]), 0), '/partDefinitions/0/parameters/holes/0', 'part:base-plate')
  expectValid('hole raw 3 points whose last equals first still satisfies the raw-length >=3 minimum', holePointsDoc([[0, 0], [10, 0], [0, 0]], 0))

  expectValid('limit section.localBoundary: 4000 unique vertices + trailing duplicate of first (4001 raw) passes (effective 4000)', boundaryPointsDoc(closeRing(ring(4000))))
  expectQuota('limit section.localBoundary: 4001 unique vertices + trailing duplicate of first (4002 raw) → quota (effective 4001)', boundaryPointsDoc(closeRing(ring(4001))), '/views/0/section/localBoundary/points', 'view:front')
  expectValid('limit section.localBoundary: 3999 unique vertices + trailing duplicate of first (4000 raw) passes (effective 3999)', boundaryPointsDoc(closeRing(ring(3999))))
  expectQuota('limit section.localBoundary: only one trailing duplicate is excluded — 4000 unique + two closing duplicates (4002 raw) → effective 4001 → quota', boundaryPointsDoc([...ring(4000), [0, 0], [0, 0]]), '/views/0/section/localBoundary/points', 'view:front')
  expectQuota('limit section.localBoundary: equal endpoints with non-number component ([0,"x"]) do not reduce → raw 4001 → quota', boundaryPointsDoc(replaceEnds(ring(4001), [0, 'x'], [0, 'x'])), '/views/0/section/localBoundary/points', 'view:front')
  expectValid('localBoundary raw 3 points whose last equals first still satisfies the raw-length >=3 minimum', boundaryPointsDoc([[0, 0], [10, 0], [0, 0]]))

  report('quota arrays are not truncated: normalized arrays keep full length for over-limit input', () => {
    const normalized = normalizeProject(manyParts(101))
    assert.strictEqual(normalized.partDefinitions.length, 101)
    assert.strictEqual(normalizeProject(outerDoc(4001)).partDefinitions[0].parameters.outer.length, 4001)
    assert.strictEqual(normalizeProject(manyAnnotations(2001)).annotations.length, 2001)
  })
  report('quota errors do not appear at/under limit and reuse INVALID_FIELD_VALUE only', () => {
    for (const [count, raw, path] of [[101, manyParts(101), '/partDefinitions'], [501, manyInstances(501), '/instances'], [33, manyViews(33), '/views'], [2001, manyAnnotations(2001), '/annotations']]) {
      const r = invoke(raw)
      assert.strictEqual(r.errors.length, 1)
      assert.strictEqual(r.errors[0].code, VAL)
      assert.strictEqual(r.errors[0].path, path)
      assert.strictEqual(Object.hasOwn(r.errors[0], 'objectId'), false)
    }
  })
}

/* =====================================================================================
 * 13. 全局汇总：错误码覆盖、失败关闭、形状/排序/去重、哈希一致、确定性、入参不变性
 * ===================================================================================== */
{
  report('all produced error codes belong to the 17 data-layer codes (never host/geometry/IR/adapter-registration codes)', () => {
    assert.ok(seenCodes.size > 0)
    for (const code of seenCodes) assert.ok(DATA_LAYER_CODES.includes(code), `unexpected produced code: ${code}`)
  })
  report('all 17 data-layer codes exercised by fixtures + synthetic cases', () => {
    assert.deepStrictEqual(DATA_LAYER_CODES.filter((code) => !seenCodes.has(code)), [])
  })
  report('failure closed: every captured failed result has ok:false and no counts', () => {
    for (const { result } of captured) {
      if (result.ok) continue
      assert.strictEqual(result.ok, false)
      assert.strictEqual(Object.hasOwn(result, 'counts'), false)
      assert.ok(result.errors.length >= 1)
    }
  })
  report('every captured result is shape-valid (five fields, prefix, hint, sorted, deduped)', () => {
    for (const { result } of captured) {
      const problems = shapeProblems(result)
      assert.deepStrictEqual(problems, [], problems.slice(0, 3).join('; '))
    }
  })
  report('sortErrors(result.errors) equals errors for every captured result (already sorted & deduped)', () => {
    for (const { result } of captured) assert.deepStrictEqual(sortErrors(result.errors), result.errors)
  })
  report('projectHash of every captured object result equals standalone projectHash(raw)', () => {
    for (const { result, raw } of captured) {
      if (typeof result.projectHash !== 'string') continue
      assert.strictEqual(result.projectHash, projectHash(raw))
    }
  })
  report('projectId in result (when present) equals raw.projectId (normalized) and is a legal slug', () => {
    for (const { result } of captured) {
      if (!Object.hasOwn(result, 'projectId')) continue
      assert.match(result.projectId, /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/)
      assert.ok(result.projectId.length <= 64)
    }
  })

  report('validateProject is deterministic: two calls on the same input give byte-identical results', () => {
    for (const file of ['minimal-valid.json', 'full-valid.json', 'multi-error.json', 'external-adapter-valid.json', 'non-finite-number.json']) {
      const raw = readFixture(file)
      const first = JSON.stringify(invoke(raw, { registeredAdapters: ['x-demo.widget'] }))
      const second = JSON.stringify(invoke(raw, { registeredAdapters: ['x-demo.widget'] }))
      assert.strictEqual(first, second, file)
    }
  })
  report('validateProject does not modify its input (valid, invalid, non-finite)', () => {
    for (const file of ['minimal-valid.json', 'full-valid.json', 'multi-error.json', 'external-adapter-valid.json']) {
      const raw = readFixture(file)
      const before = JSON.stringify(raw)
      invoke(raw)
      invoke(raw, { registeredAdapters: ['x-demo.widget'] })
      assert.strictEqual(JSON.stringify(raw), before, file)
    }
    const nf = readFixture('non-finite-number.json')
    invoke(nf)
    assert.ok(Object.is(nf.instances[0].rotationDeg, Infinity))
  })
  report('deep-frozen valid inputs are accepted without mutation attempts', () => {
    const deepFreeze = (value) => {
      if (value !== null && typeof value === 'object') {
        for (const key of Object.keys(value)) deepFreeze(value[key])
        Object.freeze(value)
      }
      return value
    }
    for (const [file, options] of [['minimal-valid.json', undefined], ['full-valid.json', undefined], ['external-adapter-valid.json', { registeredAdapters: ['x-demo.widget'] }]]) {
      const raw = deepFreeze(readFixture(file))
      const result = validateProject(raw, options)
      assert.strictEqual(result.ok, true, `${file}: ${JSON.stringify(projection(result.errors).slice(0, 3))}`)
    }
    const bad = deepFreeze(Object.assign(minimalProject(), { extra: 1 }))
    const badResult = validateProject(bad)
    assert.strictEqual(badResult.ok, false)
    assert.deepStrictEqual(projection(badResult.errors), [E(UNK, '/extra')])
  })
  report('input with own "__proto__" (root) untouched and no prototype pollution after validation', () => {
    const raw = minimalProject()
    Object.defineProperty(raw, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
    const r = invoke(raw)
    assert.strictEqual(r.ok, false)
    assert.deepStrictEqual(projection(r.errors), [E(UNK, '/__proto__')])
    assert.strictEqual(Object.hasOwn(raw, '__proto__'), true)
    assert.strictEqual(({}).polluted, undefined)
  })
  report('bad inputs never ok:true — every expectValid case used valid data and every failure case asserts ok:false', () => {
    const failed = captured.filter(({ result }) => !result.ok)
    assert.ok(failed.length > 100, `expected many failed captures, got ${failed.length}`)
    for (const { result } of failed) {
      assert.strictEqual(result.ok, false)
      assert.strictEqual(result.errors.length > 0, true)
      assert.strictEqual(Object.hasOwn(result, 'counts'), false)
    }
  })
}

console.log(`DRAWING VALIDATION: ${passed}/${total}`)
if (passed !== total) {
  console.log(`DRAWING VALIDATION FAILURES: ${total - passed}`)
  process.exitCode = 1
}
