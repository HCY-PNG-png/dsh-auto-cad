#!/usr/bin/env node
/**
 * v0.52.0-12 · cad_project 宿主纯函数实现（lib/drawing/project/**）定向测试。
 *
 * 自包含、纯 Node ESM、零第三方依赖：
 * - 不启动 AutoCAD/worker、不联网、不读 `中间/` 证据或夹具、不读真实工作区项目；
 * - 只在 os.tmpdir() 下 mkdtemp 的隔离目录里读写，结束清理；
 * - 打印 `ok - ` / `FAIL - `，末尾 `DRAWING PROJECT TOOL: passed/total`（另印断言数与耗时）。
 *
 * 覆盖：API/常量/纯投影、正例 validate/compile（隔离临时工作区）、宿主输入（N-HOST 类）、
 * 资源上限经公开执行器、结构错误/组合冲突、摘要截断与字符预算、IR 配额映射（元素/IR 字节/
 * 计划字节）、ARTIFACT_WRITE_FAILED/EISDIR、报告/确定性/只读边界、fuzz/畸形输入。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROJECT_ACTIONS,
  PROJECT_LIMITS,
  PROJECT_REPORT_SCHEMA,
  PROJECT_TOOL_NAME,
  compileProject,
  executeProjectTool,
  projectToIR,
  renderProjectEnvelope,
} from '../lib/drawing/project/index.js'
import {
  canonicalStringify,
  comparePointers,
  convertToDrawPlan,
  normalizeProject,
  projectHash,
  serializeIR,
  validateIR,
  validateProject,
} from '../lib/drawing/index.js'

/* ============================================================================
 * 测试骨架
 * ========================================================================== */
const groups = []
function group(name, fn) {
  groups.push({ name, fn })
}

let assertionCount = 0
function ok(condition, message) {
  assertionCount += 1
  if (!condition) throw new Error(message || '断言失败')
}
function strictEq(actual, expected, message) {
  assertionCount += 1
  if (!Object.is(actual, expected)) {
    throw new Error(`${message || 'strictEq'}：期望 ${String(expected)}，实际 ${String(actual)}`)
  }
}
function eq(actual, expected, message) {
  assertionCount += 1
  try {
    assert.deepStrictEqual(actual, expected)
  } catch (error) {
    const suffix = error && error.message ? error.message.split('\n').slice(0, 24).join('\n') : String(error)
    throw new Error(`${message || 'deepEqual'}：${suffix}`)
  }
}
function close(actual, expected, tolerance, message) {
  assertionCount += 1
  if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
    throw new Error(`${message || 'close'}：期望 ${expected} ± ${tolerance}，实际 ${actual}`)
  }
}
function throwsTypeError(fn, message) {
  assertionCount += 1
  let error = null
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  if (!(error instanceof TypeError)) {
    throw new Error(`${message || 'throwsTypeError'}：期望抛 TypeError，实际 ${error ? error.name : '未抛错'}`)
  }
}
const clone = (value) => JSON.parse(JSON.stringify(value))
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex')
const pad = (value, width = 3) => String(value).padStart(width, '0')
const utf8 = (text) => Buffer.byteLength(text, 'utf8')
const ISO_TIME_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/

function isRelativePosix(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.includes('\\') || value.includes('\0')) return false
  if (path.isAbsolute(value) || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function absFromRel(workspace, relativePath) {
  return path.join(workspace, ...relativePath.split('/'))
}

function listFilesRecursive(root, relative = '') {
  const out = []
  if (!existsSync(root)) return out
  for (const name of readdirSync(root).sort()) {
    const absolute = path.join(root, name)
    const rel = relative ? `${relative}/${name}` : name
    const stats = lstatSync(absolute)
    if (stats.isDirectory()) out.push(...listFilesRecursive(absolute, rel))
    else out.push(rel)
  }
  return out
}

function treeDigest(root) {
  const map = {}
  for (const rel of listFilesRecursive(root)) map[rel] = sha256(readFileSync(path.join(root, ...rel.split('/'))))
  return map
}

/** 五字段错误形状（摘要或报告均可）。 */
function checkErrorShape(error, label) {
  ok(error !== null && typeof error === 'object' && !Array.isArray(error), `${label}: 错误必须是对象`)
  ok(typeof error.code === 'string' && error.code.length > 0, `${label}: code 非空字符串`)
  ok(typeof error.path === 'string', `${label}: path 字符串`)
  ok(typeof error.message === 'string' && error.message.startsWith(`[${error.code}] `), `${label}: message 以 [code] 开头`)
  ok(typeof error.hint === 'string' && error.hint.length > 0, `${label}: hint 非空`)
  if (Object.hasOwn(error, 'objectId')) {
    ok(typeof error.objectId === 'string' && error.objectId.length > 0, `${label}: objectId 非空且不为 null`)
  }
  for (const key of Object.keys(error)) {
    ok(['code', 'path', 'objectId', 'message', 'hint'].includes(key), `${label}: 错误只含五字段（多出 ${key}）`)
  }
}

function checkFailureEnvelope(envelope, label) {
  ok(envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope), `${label}: 信封是对象`)
  strictEq(envelope.ok, false, `${label}: ok=false`)
  ok(typeof envelope.errorCode === 'string' && envelope.errorCode.length > 0, `${label}: errorCode`)
  ok(Number.isInteger(envelope.errorCount) && envelope.errorCount >= 1, `${label}: errorCount ≥1`)
  ok(Array.isArray(envelope.errors), `${label}: errors 数组`)
  strictEq(envelope.errors.length, Math.min(PROJECT_LIMITS.errorPreview, envelope.errorCount), `${label}: errors.length=min(5,errorCount)`)
  ok(envelope.errorsOmitted === envelope.errorCount - envelope.errors.length, `${label}: errorsOmitted 守恒`)
  ok(envelope.errorCode === envelope.errors[0].code, `${label}: errorCode=errors[0].code`)
  for (const error of envelope.errors) {
    checkErrorShape(error, label)
    ok(JSON.stringify(error).length <= PROJECT_LIMITS.errorItemChars, `${label}: 单条摘要紧凑 ≤400`)
  }
  if (Object.hasOwn(envelope, 'action')) ok(envelope.action === 'validate' || envelope.action === 'compile', `${label}: action 回显合法`)
  if (Object.hasOwn(envelope, 'projectId')) ok(typeof envelope.projectId === 'string' && envelope.projectId.length > 0, `${label}: projectId 非空`)
  if (Object.hasOwn(envelope, 'projectHash')) ok(/^[0-9a-f]{64}$/.test(envelope.projectHash), `${label}: projectHash 64 hex`)
  if (Object.hasOwn(envelope, 'reportPath')) ok(isRelativePosix(envelope.reportPath), `${label}: reportPath 工作区相对 POSIX`)
  ok(!Object.hasOwn(envelope, 'irPath'), `${label}: 失败无 irPath`)
  ok(!Object.hasOwn(envelope, 'drawPlanPath'), `${label}: 失败无 drawPlanPath`)
  ok(renderProjectEnvelope(envelope).length <= PROJECT_LIMITS.failureHardChars, `${label}: 失败信封 ≤4000`)
}

function checkSuccessEnvelope(envelope, label) {
  ok(envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope), `${label}: 信封是对象`)
  strictEq(envelope.ok, true, `${label}: ok=true`)
  ok(envelope.action === 'validate' || envelope.action === 'compile', `${label}: action`)
  ok(/^[0-9a-f]{64}$/.test(envelope.projectHash), `${label}: projectHash 64 hex`)
  ok(typeof envelope.projectId === 'string' && envelope.projectId.length > 0, `${label}: projectId`)
  ok(envelope.counts !== null && typeof envelope.counts === 'object', `${label}: counts`)
  ok(isRelativePosix(envelope.reportPath), `${label}: reportPath 相对 POSIX`)
  ok(renderProjectEnvelope(envelope).length <= PROJECT_LIMITS.successHardChars, `${label}: 成功信封 ≤2000`)
}

/** 摘要条是报告全量错误的「截断前缀投影」。 */
function checkSummaryProjection(summary, full, label) {
  strictEq(summary.code, full.code, `${label}: code`)
  strictEq(summary.hint !== undefined, true, `${label}: hint`)
  for (const field of ['message', 'hint', 'path', 'objectId']) {
    if (!Object.hasOwn(full, field)) {
      ok(!Object.hasOwn(summary, field), `${label}: 摘要不多出 ${field}`)
      continue
    }
    ok(typeof summary[field] === 'string' && summary[field].length > 0, `${label}: 摘要保留 ${field}（非空）`)
    if (summary[field] === full[field]) continue
    ok(typeof summary[field] === 'string' && summary[field].endsWith('\u2026'), `${label}: 被截字段 ${field} 以 … 结尾`)
    const prefix = summary[field].slice(0, -1)
    ok(full[field].startsWith(prefix), `${label}: 被截字段 ${field} 保留原文前缀`)
    ok(prefix.length < full[field].length, `${label}: 被截字段 ${field} 确实被削短`)
  }
}

/* ============================================================================
 * 测试夹具（全部在测试内构造；不读证据/夹具目录）
 * ========================================================================== */
function makeMinimalProject() {
  return {
    schema: 'drawing-project/1',
    specVersion: '1.0',
    projectId: 'demo-plate',
    units: 'mm',
    sources: [{ id: 'src:design', kind: 'human-confirmed', confirmed: true, reference: '人工确认的设计输入单-001' }],
    sheet: {
      paper: 'A3',
      orientation: 'landscape',
      scale: { numerator: 1, denominator: 1 },
      titleBlock: { title: '示例底座板', drawingNo: 'DEMO-001', designer: '测试', date: '2026-01-01' },
    },
    partDefinitions: [{
      id: 'part:plate',
      type: 'customProfile',
      parameterVersion: '1.0',
      parameters: { outer: [[0, 0], [80, 0], [80, 50], [0, 50]], holes: [] },
      material: { grade: 'Q235', standard: 'GB/T 700' },
      sourceRef: 'src:design',
    }],
    instances: [{ id: 'inst:plate-01', partRef: 'part:plate', position: [0, 0], rotationDeg: 0, quantity: 1 }],
    mates: [],
    constraints: [],
    views: [{
      id: 'view:front', kind: 'front', instanceRefs: ['inst:plate-01'], origin: [50, 50], rotationDeg: 0,
      scale: { numerator: 1, denominator: 1 },
    }],
    annotations: [],
    bom: { rows: [] },
    technicalRequirements: [],
  }
}

function customPart(id = 'part:base-plate') {
  return {
    id,
    type: 'customProfile',
    parameterVersion: '1.0',
    parameters: {
      outer: [[0, 0], [120, 0], [120, 80], [0, 80]],
      holes: [
        [[10, 10], [20, 10], [20, 20], [10, 20]],
        [[90, 50], [110, 50], [110, 70], [90, 70]],
      ],
    },
    material: { grade: 'Q235', standard: 'GB/T 700' },
    sourceRef: 'src:design',
    name: '底座板',
  }
}

function shaftPart(id = 'part:shaft-01') {
  return {
    id,
    type: 'shaft',
    parameterVersion: '1.0',
    parameters: {
      segments: [
        { diameterMm: 30, lengthMm: 40 },
        { diameterMm: 20, lengthMm: 30 },
        { diameterMm: 25, lengthMm: 25 },
      ],
    },
    material: { grade: '45', standard: 'GB/T 699' },
    sourceRef: 'src:design',
    heatTreatment: { requirement: '调质处理', hardness: 'HB 217-255' },
  }
}

function gearPart(id = 'part:gear-01') {
  return {
    id,
    type: 'gearBlank',
    parameterVersion: '1.0',
    parameters: { moduleMm: 2, teeth: 20, faceWidthMm: 10 },
    material: { grade: '40Cr', standard: 'GB/T 3077' },
    sourceRef: 'src:design',
  }
}

function standardPart(id = 'part:bearing-01') {
  return {
    id,
    type: 'standardPart',
    parameterVersion: '1.0',
    parameters: {},
    material: { grade: 'GCr15', standard: 'GB/T 18254' },
    standard: { standardId: 'GB/T 276', version: '2013', specKey: '6205' },
    sourceRef: 'src:design',
  }
}

/** 完整合法项目：4 类内建零件、7 类标注、全部 view/section 种类、BOM、技术要求、配合、约束。 */
function makeFullProject() {
  return {
    schema: 'drawing-project/1',
    specVersion: '1.0',
    projectId: 'full-demo-01',
    units: 'mm',
    sources: [
      { id: 'src:design', kind: 'human-confirmed', confirmed: true, reference: '人工确认的结构化设计输入单-001' },
      { id: 'src:calc', kind: 'upstream-confirmed-structured', confirmed: true, reference: '上游计算书导出记录-002' },
    ],
    sheet: {
      paper: 'A2',
      orientation: 'landscape',
      scale: { numerator: 1, denominator: 2 },
      titleBlock: {
        title: '示例装配底座', drawingNo: 'FULL-001', designer: '张工', reviewer: '李工', date: '2026-01-05',
        sheetCount: '1', material: '见明细表',
      },
    },
    partDefinitions: [customPart(), shaftPart(), gearPart(), standardPart()],
    instances: [
      { id: 'inst:base-plate-01', partRef: 'part:base-plate', position: [0, 0], rotationDeg: 0, quantity: 1 },
      { id: 'inst:shaft-01', partRef: 'part:shaft-01', position: [10, 20], rotationDeg: 90, quantity: 1 },
      { id: 'inst:gear-01', partRef: 'part:gear-01', position: [-15, 30], rotationDeg: 270, quantity: 1 },
      { id: 'inst:bearing-01', partRef: 'part:bearing-01', position: [5, -5], rotationDeg: 15, quantity: 2 },
    ],
    mates: [
      { id: 'mate:coaxial-01', kind: 'coaxial', fromInstanceRef: 'inst:shaft-01', toInstanceRef: 'inst:gear-01', parameters: {} },
      { id: 'mate:parallel-01', kind: 'parallel', fromInstanceRef: 'inst:base-plate-01', toInstanceRef: 'inst:bearing-01', parameters: {} },
      { id: 'mate:offset-01', kind: 'axialOffset', fromInstanceRef: 'inst:shaft-01', toInstanceRef: 'inst:bearing-01', parameters: { offsetMm: 12.5 } },
      { id: 'mate:mesh-01', kind: 'gearMesh', fromInstanceRef: 'inst:shaft-01', toInstanceRef: 'inst:gear-01', parameters: { centerDistanceMm: 42 } },
    ],
    constraints: [
      { id: 'constraint:gear-module-equals', kind: 'parameterEquals', target: { partRef: 'part:gear-01', parameter: 'moduleMm' }, parameters: { value: 2 } },
      { id: 'constraint:gear-teeth-range', kind: 'parameterRange', target: { partRef: 'part:gear-01', parameter: 'teeth' }, parameters: { min: 10, max: 30 } },
    ],
    views: [
      {
        id: 'view:front', kind: 'front', instanceRefs: ['inst:base-plate-01', 'inst:shaft-01', 'inst:gear-01'],
        origin: [100, 80], rotationDeg: 0, scale: { numerator: 1, denominator: 1 }, label: '主视图',
      },
      {
        id: 'view:top', kind: 'top', instanceRefs: ['inst:base-plate-01', 'inst:bearing-01'],
        origin: [100, 220], rotationDeg: 0, scale: { numerator: 1, denominator: 2 },
        alignment: { viewRef: 'view:front', mode: 'sameX' },
      },
      {
        id: 'view:end', kind: 'end', instanceRefs: ['inst:base-plate-01'], origin: [420, 80], rotationDeg: 90,
        scale: { numerator: 2, denominator: 1 }, label: '左视图',
      },
      {
        id: 'view:section-full', kind: 'section', instanceRefs: ['inst:shaft-01', 'inst:gear-01'], origin: [100, 400],
        rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
        section: { kind: 'full', cutLine: { from: [0, 20], to: [80, 20] }, viewDirection: [0, 1], extent: { fromMm: 0, toMm: 60 } },
      },
      {
        id: 'view:section-half', kind: 'section', instanceRefs: ['inst:shaft-01'], origin: [250, 400], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 },
        section: { kind: 'half', cutLine: { from: [10, 0], to: [10, 40] }, viewDirection: [1, 0], halfSide: 'left' },
      },
      {
        id: 'view:section-local', kind: 'section', instanceRefs: ['inst:gear-01'], origin: [400, 400], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 },
        section: { kind: 'local', cutLine: { from: [0, 0], to: [30, 0] }, viewDirection: [0, -1], localBoundary: { points: [[0, 0], [20, 0], [20, 20], [0, 20]] } },
      },
      {
        id: 'view:section-oblique', kind: 'section', instanceRefs: ['inst:gear-01'], origin: [550, 400], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 },
        section: { kind: 'oblique', cutLine: { from: [0, 0], to: [30, 30] }, viewDirection: [1, -1] },
      },
      {
        id: 'view:section-removed', kind: 'section', instanceRefs: ['inst:shaft-01'], origin: [700, 400], rotationDeg: 0,
        scale: { numerator: 1, denominator: 1 },
        section: { kind: 'removed', cutLine: { from: [-10, 10], to: [10, -10] }, viewDirection: [1, 1] },
      },
      {
        id: 'view:detail-a', kind: 'detail', instanceRefs: ['inst:gear-01'], origin: [520, 80], rotationDeg: 0,
        scale: { numerator: 5, denominator: 2 },
        detail: { sourceViewRef: 'view:front', center: [10, 20], radiusMm: 15 },
      },
    ],
    annotations: [
      { id: 'ann:dim-01', kind: 'dimension', viewRef: 'view:front', targetRefs: ['part:base-plate'], payload: { dimensionType: 'linear', value: 120, tolerance: { upper: 0.05, lower: -0.05 } } },
      { id: 'ann:rough-01', kind: 'roughness', viewRef: 'view:top', targetRefs: ['inst:base-plate-01'], payload: { value: 'Ra 3.2' } },
      { id: 'ann:datum-01', kind: 'datum', viewRef: 'view:front', targetRefs: ['part:base-plate'], payload: { label: 'A' } },
      { id: 'ann:tol-01', kind: 'tolerance', viewRef: 'view:end', targetRefs: ['inst:shaft-01'], payload: { characteristic: 'cylindricity', value: '0.01', datums: ['A', 'B'] } },
      { id: 'ann:balloon-01', kind: 'balloon', viewRef: 'view:front', targetRefs: ['inst:bearing-01'], payload: { itemNumber: 1 } },
      { id: 'ann:note-01', kind: 'note', payload: { text: '锐边倒钝，未注倒角按 1×45°。' } },
      { id: 'ann:table-01', kind: 'table', payload: { tableKind: 'parameter', columns: ['参数', '数值'], rows: [['模数', '2'], ['齿数', 20]] } },
    ],
    bom: {
      rows: [
        { itemNumber: 1, instanceRef: 'inst:base-plate-01', name: '底座板', quantity: 1, material: 'Q235', standard: 'GB/T 700', remark: '机加工' },
        { itemNumber: 2, instanceRef: 'inst:bearing-01', name: '滚动轴承', quantity: 2 },
      ],
    },
    technicalRequirements: [{ id: 'req:general-01', text: '未注尺寸公差按 GB/T 1804-m。', sourceRef: 'src:design' }],
  }
}

function makeShaftProject(segments, id = 'shaft-demo') {
  const project = makeMinimalProject()
  project.projectId = id
  project.partDefinitions = [{
    id: 'part:shaft-01',
    type: 'shaft',
    parameterVersion: '1.0',
    parameters: { segments: segments.map((segment) => ({ ...segment })) },
    material: { grade: '45', standard: 'GB/T 699' },
    sourceRef: 'src:design',
  }]
  project.instances = [{ id: 'inst:shaft-01', partRef: 'part:shaft-01', position: [0, 0], rotationDeg: 0, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:shaft-01'], origin: [0, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  return project
}

function makeGearProject({ moduleMm = 2, teeth = 20, faceWidthMm = 10, id = 'gear-demo' } = {}) {
  const project = makeMinimalProject()
  project.projectId = id
  project.partDefinitions = [{
    id: 'part:gear-01',
    type: 'gearBlank',
    parameterVersion: '1.0',
    parameters: { moduleMm, teeth, faceWidthMm },
    material: { grade: '40Cr', standard: 'GB/T 3077' },
    sourceRef: 'src:design',
  }]
  project.instances = [{ id: 'inst:gear-01', partRef: 'part:gear-01', position: [0, 0], rotationDeg: 0, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:gear-01'], origin: [10, 20], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  return project
}

function makeExternalProject(type = 'x-demo.widget', parameters = {}, id = 'external-demo') {
  const project = makeMinimalProject()
  project.projectId = id
  project.partDefinitions = [{
    id: 'part:widget',
    type,
    parameterVersion: '1.0',
    parameters,
    material: { grade: 'Q235', standard: 'GB/T 700' },
    sourceRef: 'src:design',
  }]
  project.instances = [{ id: 'inst:widget-01', partRef: 'part:widget', position: [0, 0], rotationDeg: 0, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:widget-01'], origin: [0, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  return project
}

/** 参考变换 p' = origin + s·R(vrot)·(position + R(irot)·p)（测试内独立复算）。 */
function referencePoint(view, instance, point) {
  const scale = view.scale.numerator / view.scale.denominator
  const viewRad = (view.rotationDeg * Math.PI) / 180
  const instanceRad = (instance.rotationDeg * Math.PI) / 180
  const [px, py] = instance.position
  const tx = view.origin[0] + scale * (Math.cos(viewRad) * px - Math.sin(viewRad) * py)
  const ty = view.origin[1] + scale * (Math.sin(viewRad) * px + Math.cos(viewRad) * py)
  const total = viewRad + instanceRad
  return [
    tx + scale * (Math.cos(total) * point[0] - Math.sin(total) * point[1]),
    ty + scale * (Math.sin(total) * point[0] + Math.cos(total) * point[1]),
  ]
}

/** 给定 n 个零件的合法项目（三角形 customProfile）。 */
function makeManyPartsProject(count) {
  const project = makeMinimalProject()
  project.projectId = 'many-parts'
  project.partDefinitions = Array.from({ length: count }, (_, i) => ({
    id: `part:item-${pad(i)}`,
    type: 'customProfile',
    parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10]], holes: [] },
    material: { grade: 'Q235', standard: 'GB/T 700' },
    sourceRef: 'src:design',
  }))
  project.instances = [{ id: 'inst:main', partRef: project.partDefinitions[0].id, position: [0, 0], rotationDeg: 0, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:main'], origin: [0, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  return project
}

function makeManyInstancesProject(count) {
  const project = makeMinimalProject()
  project.projectId = 'many-instances'
  project.partDefinitions = [{
    id: 'part:block', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10]], holes: [] },
    material: { grade: 'Q235', standard: 'GB/T 700' }, sourceRef: 'src:design',
  }]
  project.instances = Array.from({ length: count }, (_, i) => ({
    id: `inst:unit-${pad(i)}`, partRef: 'part:block', position: [i, 0], rotationDeg: 0, quantity: 1,
  }))
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:unit-000'], origin: [0, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  return project
}

function makeManyViewsProject(count, instances = 1) {
  const project = makeMinimalProject()
  project.projectId = 'many-views'
  project.partDefinitions = [{
    id: 'part:block', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10]], holes: [] },
    material: { grade: '235', standard: 'GB/T 700' }, sourceRef: 'src:design',
  }]
  project.instances = Array.from({ length: instances }, (_, i) => ({
    id: `inst:unit-${pad(i, 4)}`, partRef: 'part:block', position: [i, 0], rotationDeg: 0, quantity: 1,
  }))
  project.views = Array.from({ length: count }, (_, i) => ({
    id: `view:v-${pad(i, 2)}`, kind: 'front', instanceRefs: project.instances.map((item) => item.id),
    origin: [i * 10, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
  }))
  return project
}

function makeManyAnnotationsProject(count) {
  const project = makeMinimalProject()
  project.projectId = 'many-notes'
  project.annotations = Array.from({ length: count }, (_, i) => ({
    id: `ann:n-${pad(i, 4)}`, kind: 'note', payload: { text: `说明文字-${pad(i, 4)}` },
  }))
  return project
}

function makeContourProject(pointCount) {
  const project = makeMinimalProject()
  project.projectId = 'contour-demo'
  project.partDefinitions[0].parameters = {
    outer: Array.from({ length: pointCount }, (_, i) => [i, (i % 7) * 3]),
    holes: [],
  }
  return project
}

/** N-IR-06 生成器：1 个矩形 customProfile 零件 + 500 实例 + 32 视图（每视图引用全部 500 实例）+ 0 标注。 */
function makeQuotaGridProject() {
  const project = makeMinimalProject()
  project.projectId = 'quota-grid-demo'
  project.partDefinitions = [{
    id: 'part:plate', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10], [0, 10]], holes: [] },
    material: { grade: 'Q235', standard: 'GB/T 700' }, sourceRef: 'src:design',
  }]
  project.instances = Array.from({ length: 500 }, (_, i) => ({
    id: `inst:unit-${pad(i, 4)}`, partRef: 'part:plate', position: [i, 0], rotationDeg: 0, quantity: 1,
  }))
  const all = project.instances.map((item) => item.id)
  project.views = Array.from({ length: 32 }, (_, i) => ({
    id: `view:grid-${pad(i, 2)}`, kind: 'front', instanceRefs: all, origin: [i * 10, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }))
  return project
}

/** 32 视图 × 100 实例 × P 点轮廓（1 零件）的大项目。 */
function makeDenseProject(points, projectId = 'dense-demo') {
  const project = makeMinimalProject()
  project.projectId = projectId
  project.partDefinitions = [{
    id: 'part:plate', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: points, holes: [] },
    material: { grade: 'Q235', standard: 'GB/T 700' }, sourceRef: 'src:design',
  }]
  project.instances = Array.from({ length: 100 }, (_, i) => ({
    id: `inst:unit-${pad(i, 4)}`, partRef: 'part:plate', position: [i, 0], rotationDeg: 0, quantity: 1,
  }))
  const all = project.instances.map((item) => item.id)
  project.views = Array.from({ length: 32 }, (_, i) => ({
    id: `view:grid-${pad(i, 2)}`, kind: 'front', instanceRefs: all, origin: [i * 10, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }))
  return project
}

function makeBoundaryGridProject(viewCount) {
  const project = makeMinimalProject()
  project.projectId = 'boundary-grid-demo'
  project.partDefinitions = [{
    id: 'part:plate', type: 'customProfile', parameterVersion: '1.0',
    parameters: { outer: [[0, 0], [10, 0], [10, 10]], holes: [] },
    material: { grade: 'Q235', standard: 'GB/T 700' }, sourceRef: 'src:design',
  }]
  project.instances = Array.from({ length: 500 }, (_, i) => ({
    id: `inst:unit-${pad(i, 4)}`, partRef: 'part:plate', position: [i, 0], rotationDeg: 0, quantity: 1,
  }))
  const all = project.instances.map((item) => item.id)
  project.views = Array.from({ length: viewCount }, (_, i) => ({
    id: `view:sheet-${pad(i, 2)}`, kind: 'front',
    instanceRefs: i === viewCount - 1 && viewCount === 11 ? [all[0]] : all,
    origin: [i * 10, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 },
  }))
  return project
}

function newWorkspace(ctx, label = 'ws') {
  ctx.counter += 1
  const dir = path.join(ctx.root, `${label}-${pad(ctx.counter, 3)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 在 draw-plan 中按全局 entityIndex 取 raw polyline 的 points（测试断言用）。 */
function planEntityPoints(plan, entityIndex) {
  for (const batch of plan.batches) {
    for (const step of batch.steps) {
      if (step.kind !== 'cad_draw') continue
      const local = step.entityIndices.indexOf(entityIndex)
      if (local >= 0) return step.args.entities[local].points
    }
  }
  return undefined
}

/* ============================================================================
 * 1. API / 常量 / 纯投影
 * ========================================================================== */
group('api/常量导出、深冻结与 renderProjectEnvelope', () => {
  strictEq(PROJECT_TOOL_NAME, 'cad_project', 'PROJECT_TOOL_NAME')
  eq([...PROJECT_ACTIONS], ['validate', 'compile'], 'PROJECT_ACTIONS 值')
  ok(Object.isFrozen(PROJECT_ACTIONS), 'PROJECT_ACTIONS 冻结')
  let threw = false
  try { PROJECT_ACTIONS.push('build') } catch { threw = true }
  ok(threw, 'PROJECT_ACTIONS 不可改')
  strictEq(PROJECT_REPORT_SCHEMA, 'cad-project-report/1', 'PROJECT_REPORT_SCHEMA')
  eq(PROJECT_LIMITS, {
    inlineProjectChars: 8000,
    overridesChars: 4000,
    projectFileBytes: 4194304,
    reportBytes: 16777216,
    irBytes: 16777216,
    drawPlanBytes: 16777216,
    errorPreview: 5,
    errorItemChars: 400,
    successTypicalChars: 900,
    successHardChars: 2000,
    failureTypicalChars: 1800,
    failureHardChars: 4000,
  }, 'PROJECT_LIMITS 键值')
  ok(Object.isFrozen(PROJECT_LIMITS), 'PROJECT_LIMITS 冻结')
  let froze = false
  try { PROJECT_LIMITS.errorPreview = 99 } catch { froze = true }
  ok(froze, 'PROJECT_LIMITS 不可改')
  strictEq(renderProjectEnvelope({ b: 1, a: [1, 2] }), JSON.stringify({ b: 1, a: [1, 2] }, null, 2), 'renderProjectEnvelope 同口径')
  strictEq(renderProjectEnvelope([1]), '[\n  1\n]', 'renderProjectEnvelope 数组')
  strictEq(renderProjectEnvelope('x'), '"x"', 'renderProjectEnvelope 标量')
})

group('projection/最小项目：完整信封、样式、id、owner、validateIR', () => {
  const project = makeMinimalProject()
  const ir = projectToIR(project)
  eq(Object.keys(ir), ['schema', 'specVersion', 'units', 'elements', 'annotations'], 'IR 顶层字段')
  strictEq(ir.schema, 'drawing-ir/1')
  strictEq(ir.specVersion, '1.0')
  strictEq(ir.units, 'mm')
  eq(ir.annotations, [])
  strictEq(ir.elements.length, 1)
  eq(ir.elements[0], {
    id: 'ir:el-0',
    type: 'polyline',
    owner: 'view:front',
    transform: { translate: [50, 50], rotationDeg: 0, scale: 1 },
    layout: 'Model',
    layer: 'OUTLINE',
    linetype: 'Continuous',
    lineweight: 50,
    color: 256,
    points: [[0, 0], [80, 0], [80, 50], [0, 50]],
    closed: true,
  }, '最小项目 IR 元素（几何字段保持元素局部坐标，仅 transform 承担放置）')
  ok(!Object.hasOwn(ir.elements[0], 'width'), 'polyline 不写 width')
  ok(validateIR(ir).ok, 'projectToIR 结果可直接通过 validateIR')
  const converted = convertToDrawPlan(ir)
  ok(converted.ok, 'convertToDrawPlan 对投影结果成功')
  eq(converted.plan.batches[0].steps[0].args.entities[0].points, [[50, 50], [130, 50], [130, 100], [50, 100]], 'raw 坐标 = translate + scale·R·local（只变换一次）')
  strictEq(converted.plan.batches[0].steps[0].args.entities[0].type, 'polyline')
  eq(projectToIR(normalizeProject(project)), ir, 'raw 与已规范化输入结果一致')
  eq(project.partDefinitions[0].parameters.outer, [[0, 0], [80, 0], [80, 50], [0, 50]], '纯投影不改入参')
  strictEq(projectToIR(project).elements[0].owner, 'view:front', 'owner=view.id')
  ok(ir.elements[0].id.length <= 128 && /^ir:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/.test(ir.elements[0].id), 'id 符合 IR 正则')
})

group('projection/customProfile 多孔、多实例、多视图与全局 id 顺序', () => {
  const project = makeFullProject()
  const normalized = normalizeProject(project)
  const ir = projectToIR(project)
  const partById = new Map(normalized.partDefinitions.map((part) => [part.id, part]))
  const instanceById = new Map(normalized.instances.map((instance) => [instance.id, instance]))
  const expected = []
  for (const view of normalized.views) {
    for (const reference of view.instanceRefs) {
      const instance = instanceById.get(reference)
      const part = partById.get(instance.partRef)
      if (part.type === 'customProfile') {
        expected.push({ owner: view.id, type: 'polyline' })
        for (let hole = 0; hole < part.parameters.holes.length; hole += 1) expected.push({ owner: view.id, type: 'polyline' })
      } else if (part.type === 'shaft') {
        for (let segment = 0; segment < part.parameters.segments.length; segment += 1) expected.push({ owner: view.id, type: 'polyline' })
      } else if (part.type === 'gearBlank') expected.push({ owner: view.id, type: 'circle' })
    }
  }
  strictEq(ir.elements.length, 26, '完整项目元素数 26')
  eq(ir.elements.map((item) => ({ owner: item.owner, type: item.type })), expected, '元素顺序与逐实例逐图元一致')
  eq(ir.elements.map((item) => item.id), expected.map((_, i) => `ir:el-${i}`), '全局 id ir:el-0.. 连续')
  strictEq(new Set(ir.elements.map((item) => item.id)).size, ir.elements.length, 'id 全局唯一')
  // 首个视图 view:end（规范化顺序）引用 base-plate（outer+2 holes）→ 3 个元素来自同一零件按 outer、holes[0]、holes[1] 顺序
  const endViewIndex = normalized.views.findIndex((view) => view.id === 'view:end')
  ok(endViewIndex >= 0, '存在 view:end')
  const firstEnd = ir.elements.findIndex((item) => item.owner === 'view:end')
  const basePart = normalized.partDefinitions.find((part) => part.id === 'part:base-plate')
  const endView = normalized.views[endViewIndex]
  const baseInstance = normalized.instances.find((instance) => instance.id === 'inst:base-plate-01')
  const expectedLocal = [basePart.parameters.outer, ...basePart.parameters.holes]
  const converted = convertToDrawPlan(ir)
  ok(converted.ok, '完整型 IR 可转计划（一次变换）')
  const rawEntities = converted.plan.batches[0].steps[0].args.entities
  for (let k = 0; k < expectedLocal.length; k += 1) {
    const element = ir.elements[firstEnd + k]
    eq(element.points, expectedLocal[k], `view:end 第 ${k} 个环：IR points 为局部坐标原样`)
    // view:end：origin [420,80]、rotationDeg 90、scale 2、instance 在原点 → raw = [420-2y, 80+2x]（精确）
    eq(rawEntities[firstEnd + k].points, expectedLocal[k].map(([x, y]) => [420 - 2 * y, 80 + 2 * x]), `view:end 第 ${k} 个环：raw 坐标=一次变换`)
    strictEq(element.closed, true)
    eq(Object.keys(element.transform).sort(), ['rotationDeg', 'scale', 'translate'])
  }
  // standardPart（view:top 引用 inst:bearing-01）不产生任何元素
  const topElementsBefore = ir.elements.filter((item) => item.owner === 'view:top')
  eq(topElementsBefore.length, 3, 'view:top 仅 base-plate 的 3 图元 + bearing 的 0 图元')
  ok(validateIR(ir).ok, '完整项目 IR 通过 validateIR')
})

group('projection/shaft：1 段与 12 段的逐段坐标、计数、id', () => {
  const one = makeShaftProject([{ diameterMm: 30, lengthMm: 40 }], 'shaft-one')
  const irOne = projectToIR(one)
  strictEq(irOne.elements.length, 1, '1 段轴 → 1 元素')
  eq(irOne.elements[0].points, [[0, -15], [40, -15], [40, 15], [0, 15]], '单段顶点 [[x0,-r],[x1,-r],[x1,r],[x0,r]]')
  strictEq(irOne.elements[0].closed, true, 'closed')
  ok(!Object.hasOwn(irOne.elements[0], 'width'), '不写 width')

  const segments = Array.from({ length: 12 }, (_, i) => ({ diameterMm: 10 + i * 2, lengthMm: 5 + i }))
  const twelve = makeShaftProject(segments, 'shaft-twelve')
  const irTwelve = projectToIR(twelve)
  strictEq(irTwelve.elements.length, 12, '12 段轴 → 12 元素')
  let x0 = 0
  for (let i = 0; i < segments.length; i += 1) {
    const radius = segments[i].diameterMm / 2
    const x1 = x0 + segments[i].lengthMm
    eq(irTwelve.elements[i].points, [[x0, -radius], [x1, -radius], [x1, radius], [x0, radius]], `第 ${i} 段坐标`)
    strictEq(irTwelve.elements[i].id, `ir:el-${i}`)
    strictEq(irTwelve.elements[i].type, 'polyline')
    strictEq(irTwelve.elements[i].owner, 'view:front')
    strictEq(irTwelve.elements[i].closed, true)
    x0 = x1
  }
  eq(irTwelve.elements[11].transform, irTwelve.elements[0].transform, '同视图同实例 transform 相同')
  ok(validateIR(irTwelve).ok, '12 段 IR 合法')
  const compiled = compileProject(twelve)
  ok(compiled.ok, '12 段编译成功')
  eq(compiled.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 12, cadDrawEntities: 12, drawBatches: 1 }, '12 段计数')
  strictEq(compiled.plan.batches[0].steps[0].args.entities.length, 12, 'draw-plan 实体数 12')
})

group('projection/gearBlank：分度圆 radius = m·z/2 与样式', () => {
  const first = makeGearProject({ moduleMm: 2, teeth: 20 })
  const ir = projectToIR(first)
  strictEq(ir.elements.length, 1, 'gearBlank → 1 元素')
  const element = ir.elements[0]
  strictEq(element.type, 'circle')
  eq(element.center, [0, 0], 'IR center 是局部 [0,0]')
  strictEq(element.radius, 20, '局部 radius = 2×20/2 = 20')
  eq(element.transform, { translate: [10, 20], rotationDeg: 0, scale: 1 })
  const rawOne = convertToDrawPlan(ir)
  ok(rawOne.ok)
  eq(rawOne.plan.batches[0].steps[0].args.entities[0].center, [10, 20], 'raw center = translate (scale 1)')
  strictEq(rawOne.plan.batches[0].steps[0].args.entities[0].radius, 20, 'raw radius = local radius × scale')
  const scaled = makeGearProject({ moduleMm: 2, teeth: 20 })
  scaled.views[0].scale = { numerator: 2, denominator: 1 }
  const scaledIr = projectToIR(scaled)
  strictEq(scaledIr.elements[0].radius, 20, 'IR radius 不预先乘 scale')
  strictEq(scaledIr.elements[0].transform.scale, 2)
  const scaledRaw = convertToDrawPlan(scaledIr)
  ok(scaledRaw.ok)
  strictEq(scaledRaw.plan.batches[0].steps[0].args.entities[0].radius, 40, 'raw radius = 20 × 2（只乘一次）')
  eq(scaledRaw.plan.batches[0].steps[0].args.entities[0].center, [10, 20])
  ok(!Object.hasOwn(element, 'points') && !Object.hasOwn(element, 'closed'), 'circle 不带 polyline 字段')
  strictEq(element.layer, 'OUTLINE')
  strictEq(element.linetype, 'Continuous')
  strictEq(element.lineweight, 50)
  strictEq(element.color, 256)
  strictEq(element.layout, 'Model')
  const second = makeGearProject({ moduleMm: 1.25, teeth: 41 })
  strictEq(projectToIR(second).elements[0].radius, 1.25 * 41 / 2, '不同 m/z 半径随显式值变化')
})

group('projection/standardPart：0 图元、合法空 IR、0 批', () => {
  const project = makeMinimalProject()
  project.projectId = 'standard-demo'
  project.partDefinitions = [standardPart()]
  project.instances = [{ id: 'inst:bearing-01', partRef: 'part:bearing-01', position: [0, 0], rotationDeg: 0, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:bearing-01'], origin: [0, 0], rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
  }]
  ok(validateProject(project).ok, 'standardPart 项目结构合法')
  const ir = projectToIR(project)
  strictEq(ir.elements.length, 0, 'standardPart 不造占位几何')
  ok(validateIR(ir).ok, '空 elements 合法')
  const compiled = compileProject(project)
  ok(compiled.ok, '空 IR 编译成功')
  eq(compiled.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 0, cadDrawEntities: 0, drawBatches: 0 }, '0 元素 0 实体 0 批')
  eq(compiled.plan.batches, [], '不生成空批')
  eq(JSON.parse(compiled.drawPlanJson).batches, [])
  strictEq(JSON.parse(compiled.irJson).elements.length, 0)
})

group('projection/x-* 外部适配器：通用显式轮廓桥接（outer/holes 合法、缺失、非法）', () => {
  const outer = [[0, 0], [20, 0], [20, 10], [0, 10]]
  const holeA = [[2, 2], [5, 2], [5, 5], [2, 5]]
  const holeB = [[10, 2], [15, 2], [15, 8], [10, 8]]
  const parameters = {
    outer,
    holes: [holeA, [[0, 0], [1, 0]], holeB, 'x', [[0, 0], [1, 1], [Infinity, 1]]],
    thickness: 3,
  }
  const first = makeExternalProject('x-demo.widget', parameters)
  const ir = projectToIR(first)
  strictEq(ir.elements.length, 3, '合法 outer + 2 个合法 hole（非法环忽略）')
  eq(ir.elements.map((item) => item.type), ['polyline', 'polyline', 'polyline'])
  eq(ir.elements[0].points, outer, 'outer 点列原样（恒等变换）')
  eq(ir.elements[1].points, holeA, 'holes[0] 原样')
  eq(ir.elements[2].points, holeB, 'holes[2] 原样（保序，非法项不占位）')
  for (const item of ir.elements) {
    strictEq(item.closed, true)
    strictEq(item.owner, 'view:front')
  }
  // 不按类型名分支：另一个 x-* 名称同样桥接
  const other = makeExternalProject('x-acme.part', parameters)
  eq(projectToIR(other).elements, ir.elements, '不同 x-* 类型名结果一致（通用桥接）')
  // 无合法 outer → 0（即使 holes 合法）
  eq(projectToIR(makeExternalProject('x-demo.widget', { holes: [holeA], thickness: 3 })).elements.length, 0, '缺 outer → 0')
  eq(projectToIR(makeExternalProject('x-demo.widget', { outer: [[0, 0], [1, 0]], holes: [holeA] })).elements.length, 0, '不足 3 点 outer → 0')
  eq(projectToIR(makeExternalProject('x-demo.widget', { outer: [[0, 0], [1, 0], [Infinity, 1]], holes: [holeA] })).elements.length, 0, '非有限 outer → 0')
  eq(projectToIR(makeExternalProject('x-demo.widget', { outer: 'bad', holes: [holeA] })).elements.length, 0, '非数组 outer → 0')
  eq(projectToIR(makeExternalProject('x-demo.widget', null)).elements.length, 0, 'parameters 非对象 → 0')
  // 默认注册表下外部类型被拒绝；显式注册后 valid / compile ok
  const denied = validateProject(first)
  ok(!denied.ok, '未注册 x-* 校验失败')
  strictEq(denied.errors[0].code, 'UNKNOWN_PART_TYPE')
  strictEq(denied.errors[0].path, '/partDefinitions/0/type')
  strictEq(denied.errors[0].objectId, 'part:widget')
  ok(validateProject(first, { registeredAdapters: ['x-demo.widget'] }).ok, '注册后校验成功')
  const compiled = compileProject(first, { registeredAdapters: ['x-demo.widget'] })
  ok(compiled.ok, '注册后编译成功')
  strictEq(compiled.counts.irElements, 3)
  strictEq(compiled.counts.cadDrawEntities, 3)
  ok(!('thickness' in compiled.ir.elements[0]) && !("thickness" in compiled.ir.elements[0]), '开放参数不渗入 IR')
})

group('projection/transform：精确 90° 倍数、360 回绕、-0 与 normalizeDegrees', () => {
  // view.rotationDeg=270, instance.rotationDeg=90 → 360 → 0；scale 2；origin [100,50]；position [10,20]
  const project = makeMinimalProject()
  project.projectId = 'transform-demo'
  project.partDefinitions[0].parameters = {
    outer: [[1, 2], [11, 2], [11, 7], [1, 7]],
    holes: [[[2, 3], [4, 3], [4, 5], [2, 5]]],
  }
  project.instances = [{ id: 'inst:plate-01', partRef: 'part:plate', position: [10, 20], rotationDeg: 90, quantity: 1 }]
  project.views = [{
    id: 'view:main', kind: 'front', instanceRefs: ['inst:plate-01'], origin: [100, 50], rotationDeg: 270,
    scale: { numerator: 2, denominator: 1 },
  }]
  const ir = projectToIR(project)
  strictEq(ir.elements.length, 2)
  eq(ir.elements[0].transform, { translate: [140, 30], rotationDeg: 0, scale: 2 }, 'translate=origin+s·R(270°)·position；rotationDeg=(270+90)%360=0')
  eq(ir.elements[0].points, [[1, 2], [11, 2], [11, 7], [1, 7]], 'outer 局部坐标原样')
  eq(ir.elements[1].points, [[2, 3], [4, 3], [4, 5], [2, 5]], 'hole 局部坐标原样')
  ok(validateIR(ir).ok, '精确 IR 合法')
  const raw = convertToDrawPlan(ir)
  ok(raw.ok, '精确 IR 可转计划')
  eq(raw.plan.batches[0].steps[0].args.entities[0].points, [[142, 34], [162, 34], [162, 44], [142, 44]], 'raw outer 精确坐标（90° 精确三角函数，一次变换、无 1e-16 噪声）')
  eq(raw.plan.batches[0].steps[0].args.entities[1].points, [[144, 36], [148, 36], [148, 40], [144, 40]], 'raw hole 精确坐标')

  // 350 + 20 = 370 → 10；-90 → 270（规范化）；720 → 0
  const wrapProject = makeMinimalProject()
  wrapProject.instances = [{ id: 'inst:plate-01', partRef: 'part:plate', position: [5, -5], rotationDeg: 20, quantity: 1 }]
  wrapProject.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:plate-01'], origin: [0, 0], rotationDeg: 350,
    scale: { numerator: 3, denominator: 2 },
  }]
  const wrapElement = projectToIR(wrapProject).elements[0]
  strictEq(wrapElement.transform.rotationDeg, 10, '350+20 → 10')
  strictEq(wrapElement.transform.scale, 1.5, 'scale=3/2')
  eq(wrapElement.points, [[0, 0], [80, 0], [80, 50], [0, 50]], '局部 points 不随 transform 变化')
  ok(!Object.is(wrapElement.transform.rotationDeg, -0), 'rotationDeg 不为 -0')
  ok(wrapElement.points.flat().every((value) => !Object.is(value, -0)), '坐标不含 -0')
  const wrapRaw = convertToDrawPlan(projectToIR(wrapProject))
  ok(wrapRaw.ok)
  const wrapNorm = normalizeProject(wrapProject)
  const wrapExpected = wrapNorm.partDefinitions[0].parameters.outer.map((point) => referencePoint(wrapNorm.views[0], wrapNorm.instances[0], point))
  for (let i = 0; i < wrapExpected.length; i += 1) {
    close(wrapRaw.plan.batches[0].steps[0].args.entities[0].points[i][0], wrapExpected[i][0], 1e-9, `wrap raw[${i}].x`)
    close(wrapRaw.plan.batches[0].steps[0].args.entities[0].points[i][1], wrapExpected[i][1], 1e-9, `wrap raw[${i}].y`)
  }

  const negProject = makeMinimalProject()
  negProject.instances = [{ id: 'inst:plate-01', partRef: 'part:plate', position: [0, 0], rotationDeg: -90, quantity: 1 }]
  strictEq(projectToIR(negProject).elements[0].transform.rotationDeg, 270, '-90 → 270')
  const fullTurn = makeMinimalProject()
  fullTurn.views[0].rotationDeg = 720
  strictEq(projectToIR(fullTurn).elements[0].transform.rotationDeg, 0, '720 → 0')
  const both = makeMinimalProject()
  both.views[0].rotationDeg = 720
  both.instances[0].rotationDeg = 360
  strictEq(projectToIR(both).elements[0].transform.rotationDeg, 0, '720+360 → 0')
})

group('projection/transform：一般角度的变换公式复算（rotate+scale+translate 合成）', () => {
  const project = makeMinimalProject()
  project.projectId = 'transform-general'
  project.instances = [{ id: 'inst:plate-01', partRef: 'part:plate', position: [10, 20], rotationDeg: 90, quantity: 1 }]
  project.views = [{
    id: 'view:front', kind: 'front', instanceRefs: ['inst:plate-01'], origin: [10, 20], rotationDeg: 30,
    scale: { numerator: 3, denominator: 2 },
  }]
  const normalized = normalizeProject(project)
  const ir = projectToIR(project)
  const view = normalized.views[0]
  const instance = normalized.instances[0]
  strictEq(ir.elements[0].transform.rotationDeg, 120, '30+90=120')
  strictEq(ir.elements[0].transform.scale, 1.5, '3/2')
  const local = normalized.partDefinitions[0].parameters.outer
  eq(ir.elements[0].points, local, 'IR points 是零件局部坐标原样')
  const refTranslate = referencePoint(view, instance, [0, 0])
  close(ir.elements[0].transform.translate[0], refTranslate[0], 1e-9, 'translate.x')
  close(ir.elements[0].transform.translate[1], refTranslate[1], 1e-9, 'translate.y')
  const raw = convertToDrawPlan(ir)
  ok(raw.ok)
  const rawPoints = raw.plan.batches[0].steps[0].args.entities[0].points
  for (let i = 0; i < local.length; i += 1) {
    const expected = referencePoint(view, instance, local[i])
    close(rawPoints[i][0], expected[0], 1e-9, `raw 点 ${i} x`)
    close(rawPoints[i][1], expected[1], 1e-9, `raw 点 ${i} y`)
  }
  // 负角/大角和：300 + 30 = 330（不是 30）
  const second = makeMinimalProject()
  second.instances[0].rotationDeg = 30
  second.views[0].rotationDeg = 300
  const normalizedSecond = normalizeProject(second)
  const element = projectToIR(second).elements[0]
  strictEq(element.transform.rotationDeg, 330, '300+30=330')
  const expected0 = referencePoint(normalizedSecond.views[0], normalizedSecond.instances[0], normalizedSecond.partDefinitions[0].parameters.outer[0])
  eq(element.points, normalizedSecond.partDefinitions[0].parameters.outer, '330°：局部 points 原样')
  const secondRaw = convertToDrawPlan(projectToIR(second))
  ok(secondRaw.ok)
  close(secondRaw.plan.batches[0].steps[0].args.entities[0].points[0][0], expected0[0], 1e-9, '330° raw 点 x')
  close(secondRaw.plan.batches[0].steps[0].args.entities[0].points[0][1], expected0[1], 1e-9, '330° raw 点 y')
})

group('projection/annotations：深拷贝保序、7 类原样、不物化为 IR 元素', () => {
  const project = makeFullProject()
  const normalized = normalizeProject(project)
  const ir = projectToIR(project)
  strictEq(ir.annotations.length, 7)
  eq(ir.annotations, normalized.annotations, 'annotations=规范化项目 annotations 的深拷贝')
  eq(ir.annotations.map((item) => item.id), ['ann:balloon-01', 'ann:datum-01', 'ann:dim-01', 'ann:note-01', 'ann:rough-01', 'ann:table-01', 'ann:tol-01'], '按规范化 id 顺序')
  eq([...new Set(ir.annotations.map((item) => item.kind))].sort(), ['balloon', 'datum', 'dimension', 'note', 'roughness', 'table', 'tolerance'], '7 类标注都在')
  const snapshot = JSON.stringify(normalized.annotations)
  ir.annotations[0].payload.itemNumber = 999
  ir.annotations.push({ id: 'ann:fake-01', kind: 'note', payload: { text: '被污染的副本' } })
  strictEq(JSON.stringify(normalized.annotations), snapshot, '修改返回 annotations 不污染规范化项目')
  eq(projectToIR(project).annotations, normalized.annotations, '再次调用仍是原始内容')
  strictEq(ir.annotations.length, 8, '副本可改')
  const withoutAnnotations = clone(project)
  withoutAnnotations.annotations = []
  eq(projectToIR(withoutAnnotations).elements, ir.elements, '标注不产生 IR 元素')
  ok(ir.elements.every((item) => item.type !== 'table'), 'table 标注不物化为 IR table')
  ok(ir.elements.every((item) => item.type === 'polyline' || item.type === 'circle'), '只产出 polyline/circle')
  ok(validateIR(projectToIR(project)).ok, '完整 annotations 通过 validateIR')
})

/* ============================================================================
 * 2. 正例 validate / compile（隔离临时工作区）
 * ========================================================================== */
group('validate/最小项目：成功信封精确字段、report.json、只写 report', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const hash = projectHash(project)
  const env = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
  eq(Object.keys(env), ['ok', 'action', 'projectId', 'projectHash', 'counts', 'reportPath'], 'validate 成功信封字段/顺序')
  checkSuccessEnvelope(env, 'validate minimal')
  strictEq(env.action, 'validate')
  strictEq(env.projectId, 'demo-plate')
  strictEq(env.projectHash, hash)
  eq(env.counts, { parts: 1, instances: 1, views: 1, annotations: 0 })
  strictEq(env.reportPath, `CAD输出/项目/中间/项目/${hash.slice(0, 12)}/report.json`)
  ok(renderProjectEnvelope(env).length <= PROJECT_LIMITS.successTypicalChars, '典型 validate 成功 ≤900')
  const absReport = absFromRel(workspace, env.reportPath)
  ok(existsSync(absReport), 'report.json 存在')
  const text = readFileSync(absReport, 'utf8')
  const report = JSON.parse(text)
  eq(Object.keys(report), ['schema', 'action', 'ok', 'projectHash', 'projectId', 'counts', 'errors', 'warnings'], '成功 validate 报告键序')
  strictEq(report.schema, PROJECT_REPORT_SCHEMA)
  strictEq(report.action, 'validate')
  strictEq(report.ok, true)
  strictEq(report.projectHash, hash)
  strictEq(report.projectId, 'demo-plate')
  eq(report.counts, { parts: 1, instances: 1, views: 1, annotations: 0 })
  eq(report.errors, [])
  eq(report.warnings, [])
  strictEq(text, `${JSON.stringify(report, null, 2)}\n`, '报告=UTF-8 pretty JSON + 换行')
  eq(readdirSync(path.dirname(absReport)).sort(), ['report.json'], 'validate 不创建 ir.json/draw-plan.json')
  eq(listFilesRecursive(workspace), [`CAD输出/项目/中间/项目/${hash.slice(0, 12)}/report.json`], '只写 report')
})

group('compile/最小项目：成功信封、三件文件、IR/计划/报告内容对齐', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const hash = projectHash(project)
  const dirRel = `CAD输出/项目/中间/项目/${hash.slice(0, 12)}`
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  eq(Object.keys(env), ['ok', 'action', 'projectId', 'projectHash', 'counts', 'reportPath', 'irPath', 'drawPlanPath'], 'compile 成功信封字段/顺序')
  checkSuccessEnvelope(env, 'compile minimal')
  strictEq(env.action, 'compile')
  eq(env.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, drawBatches: 1 }, 'compile counts（无 cadDrawEntities）')
  ok(!Object.hasOwn(env.counts, 'cadDrawEntities'), '信封 counts 不额外放 cadDrawEntities')
  strictEq(env.reportPath, `${dirRel}/report.json`)
  strictEq(env.irPath, `${dirRel}/ir.json`)
  strictEq(env.drawPlanPath, `${dirRel}/draw-plan.json`)
  ok(renderProjectEnvelope(env).length <= PROJECT_LIMITS.successTypicalChars, '典型 compile 成功 ≤900')
  const direct = compileProject(project)
  ok(direct.ok, 'compileProject 直接调用成功')
  const irText = readFileSync(absFromRel(workspace, env.irPath), 'utf8')
  const planText = readFileSync(absFromRel(workspace, env.drawPlanPath), 'utf8')
  strictEq(irText, direct.irJson, 'ir.json = compileProject(...).irJson 原样')
  strictEq(planText, direct.drawPlanJson, 'draw-plan.json = compileProject(...).drawPlanJson 原样')
  const ir = JSON.parse(irText)
  eq(ir, projectToIR(normalizeProject(project)), 'ir.json 内容=投影结果')
  eq(Object.keys(ir), ['annotations', 'elements', 'schema', 'specVersion', 'units'], 'ir.json 规范键序（UTF-16 升序）')
  strictEq(ir.elements.length, 1)
  strictEq(ir.elements[0].owner, 'view:front')
  const plan = JSON.parse(planText)
  eq(planEntityPoints(plan, 0), [[50, 50], [130, 50], [130, 100], [50, 100]], 'draw-plan raw polyline 只施加一次 transform')
  eq(plan.counts, { irElements: 1, cadDrawEntities: 1, drawBatches: 1 })
  strictEq(plan.batches.length, 1)
  strictEq(plan.batches[0].entityCount, 1)
  strictEq(plan.batches[0].steps.length, 1)
  strictEq(plan.batches[0].steps[0].kind, 'cad_draw')
  strictEq(plan.batches[0].steps[0].args.entities.length, 1)
  eq(plan.mapping[0], { elementId: 'ir:el-0', type: 'polyline', owner: 'view:front', entityCount: 1, entityIndices: [0] })
  eq(plan.entities[0], { entityIndex: 0, elementId: 'ir:el-0', owner: 'view:front', native: 'polyline' })
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(Object.keys(report), ['schema', 'action', 'ok', 'projectHash', 'projectId', 'counts', 'errors', 'warnings', 'artifacts'], 'compile 报告键序')
  strictEq(report.action, 'compile')
  strictEq(report.ok, true)
  strictEq(report.projectHash, hash)
  strictEq(report.projectId, 'demo-plate')
  eq(report.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, drawBatches: 1 })
  eq(report.errors, [])
  eq(report.warnings, [])
  eq(report.artifacts, { ir: 'ir.json', drawPlan: 'draw-plan.json' })
  eq(readdirSync(absFromRel(workspace, dirRel)).sort(), ['draw-plan.json', 'ir.json', 'report.json'], '恰好三件、无临时文件')
})

group('compile/完整型项目：4 类零件、7 类标注、全部视图/剖切、BOM、技术要求', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeFullProject()
  ok(validateProject(project).ok, '完整型项目结构合法')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkSuccessEnvelope(env, 'compile full')
  eq(env.counts, { parts: 4, instances: 4, views: 9, annotations: 7, irElements: 26, drawBatches: 1 }, '完整型 counts')
  ok(renderProjectEnvelope(env).length <= PROJECT_LIMITS.successTypicalChars, '完整型 compile 成功 ≤900')
  const ir = JSON.parse(readFileSync(absFromRel(workspace, env.irPath), 'utf8'))
  eq(ir, projectToIR(project), '完整型 ir.json = 投影')
  strictEq(ir.elements.length, 26)
  eq(ir.annotations.length, 7)
  ok(ir.annotations.every((annotation) => ['dimension', 'roughness', 'datum', 'tolerance', 'balloon', 'note', 'table'].includes(annotation.kind)), '7 类标注均为兼容面 kind')
  strictEq(new Set(ir.elements.map((item) => item.id)).size, 26)
  const viewIds = new Set(normalizeProject(project).views.map((view) => view.id))
  ok(ir.elements.every((item) => viewIds.has(item.owner) && item.owner.startsWith('view:')), '所有 owner 是项目 view 稳定 ID')
  strictEq(new Set(ir.elements.map((item) => item.owner)).size, 9, '9 个视图均至少有一个可投影图元（view:top 含 base-plate）')
  ok(validateIR(ir).ok, '完整型 IR 通过 validateIR')
  const plan = JSON.parse(readFileSync(absFromRel(workspace, env.drawPlanPath), 'utf8'))
  eq(plan.counts, { irElements: 26, cadDrawEntities: 26, drawBatches: 1 })
  strictEq(plan.batches[0].entityCount, 26)
  strictEq(plan.mapping.length, 26)
  strictEq(plan.entities.length, 26)
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.counts, { parts: 4, instances: 4, views: 9, annotations: 7, irElements: 26, drawBatches: 1 })
  strictEq(report.action, 'compile')
  strictEq(report.ok, true)
  eq(report.errors, [])
  eq(report.warnings, [])
  eq(Object.keys(report.counts), ['parts', 'instances', 'views', 'annotations', 'irElements', 'drawBatches'])
  const direct = compileProject(project)
  ok(direct.ok)
  eq(direct.counts, { parts: 4, instances: 4, views: 9, annotations: 7, irElements: 26, cadDrawEntities: 26, drawBatches: 1 }, 'compileProject.counts 含 cadDrawEntities')
})

group('compile/外部适配器：默认注册表 UNKNOWN_PART_TYPE（写失败报告），显式注册后成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const outer = [[0, 0], [20, 0], [20, 10], [0,10]]
  const hole = [[2, 2], [5, 2], [5, 5], [2, 5]]
  const project = makeExternalProject('x-demo.widget', { outer, holes: [hole] })
  const denied = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(denied, 'external denied')
  strictEq(denied.ok, false)
  strictEq(denied.errorCode, 'UNKNOWN_PART_TYPE')
  strictEq(denied.errorCount, 1)
  strictEq(denied.errors[0].path, '/partDefinitions/0/type')
  strictEq(denied.errors[0].objectId, 'part:widget')
  ok(Object.hasOwn(denied, 'reportPath'), '项目级失败写失败报告')
  ok(Object.hasOwn(denied, 'projectHash'), '项目级失败带 hash')
  const dirRel = path.posix.dirname(denied.reportPath)
  eq(readdirSync(absFromRel(workspace, dirRel)).sort(), ['report.json'], '无 IR/计划残留')
  const report = JSON.parse(readFileSync(absFromRel(workspace, denied.reportPath), 'utf8'))
  strictEq(report.ok, false)
  strictEq(report.errorCount, 1)
  strictEq(report.errors[0].code, 'UNKNOWN_PART_TYPE')
  eq(report.warnings, [])
  ok(!Object.hasOwn(report, 'counts') && !Object.hasOwn(report, 'artifacts'), '失败报告无 counts/artifacts')
  const directDenied = compileProject(project)
  ok(!directDenied.ok)
  eq(directDenied.errorCount, 1)
  strictEq(directDenied.errors[0].code, 'UNKNOWN_PART_TYPE')
  ok(!Object.hasOwn(directDenied, 'ir') && !Object.hasOwn(directDenied, 'plan') && !Object.hasOwn(directDenied, 'irJson') && !Object.hasOwn(directDenied, 'drawPlanJson') && !Object.hasOwn(directDenied, 'counts'), '失败无 IR/计划/计数')
  // 显式注册（host 选项）
  const compiled = compileProject(project, { registeredAdapters: ['x-demo.widget'] })
  ok(compiled.ok, '注册后 compileProject 成功')
  eq(compiled.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 2, cadDrawEntities: 2, drawBatches: 1 }, 'outer+hole → 2 元素')
  eq(compiled.ir.elements.map((item) => item.points), [outer, hole])
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace, registeredAdapters: ['x-demo.widget'] })
  checkSuccessEnvelope(env, 'external registered compile')
  strictEq(env.ok, true)
  strictEq(env.counts.irElements, 2)
  strictEq(env.counts.drawBatches, 1)
  const ir = JSON.parse(readFileSync(absFromRel(workspace, env.irPath), 'utf8'))
  strictEq(ir.elements.length, 2)
  const validated = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace, registeredAdapters: ['x-demo.widget'] })
  checkSuccessEnvelope(validated, 'external registered validate')
  strictEq(validated.ok, true)
})

group('compile/确定性：重复三文件字节全等、文件路径与内联同结果、源文件不变', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const first = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  ok(first.ok)
  const files = [first.reportPath, first.irPath, first.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  const second = executeProjectTool({ action: 'compile', project: clone(project) }, { workspaceDir: workspace })
  eq(second, first, '重复 compile 信封相同')
  const filesAgain = [first.reportPath, first.irPath, first.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  for (let i = 0; i < files.length; i += 1) ok(files[i].equals(filesAgain[i]), `重复 compile 第 ${i} 个文件字节一致`)
  strictEq(files[0].toString('utf8'), `${JSON.stringify(JSON.parse(files[0].toString('utf8')), null, 2)}\n`)
  // 文件项目（相对路径 + 绝对路径）与内联结果一致
  const sourceDir = path.join(workspace, 'projects')
  mkdirSync(sourceDir, { recursive: true })
  const sourcePath = path.join(sourceDir, 'minimal.json')
  const sourceText = `${JSON.stringify(project, null, 2)}\n`
  writeFileSync(sourcePath, sourceText, 'utf8')
  const sourceBefore = sha256(readFileSync(sourcePath))
  const viaRelative = executeProjectTool({ action: 'compile', project: 'projects/minimal.json' }, { workspaceDir: workspace })
  eq(viaRelative, first, '文件（相对路径）compile 信封 = 内联')
  const viaAbsolute = executeProjectTool({ action: 'compile', project: sourcePath }, { workspaceDir: workspace })
  eq(viaAbsolute, first, '文件（绝对路径）compile 信封 = 内联')
  strictEq(sha256(readFileSync(sourcePath)), sourceBefore, '源项目文件字节不变')
  const viaFileValidate = executeProjectTool({ action: 'validate', project: 'projects/minimal.json' }, { workspaceDir: workspace })
  checkSuccessEnvelope(viaFileValidate, 'file validate')
  strictEq(viaFileValidate.projectHash, first.projectHash)
  strictEq(viaFileValidate.reportPath, first.reportPath)
  // validate 成功只写 report：不改 ir/draw-plan 字节
  const irAfterValidate = readFileSync(absFromRel(workspace, first.irPath))
  ok(irAfterValidate.equals(files[1]), 'validate 成功不动 ir.json')
  // 再 compile → 三文件回到与初次一致
  executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  const filesFinal = [first.reportPath, first.irPath, first.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  for (let i = 0; i < files.length; i += 1) ok(files[i].equals(filesFinal[i]), `validate 后再 compile 第 ${i} 个文件字节一致`)
})

group('compile/参数与结构变化 → 输出变化（m/z、段数、实例、孔、overrides）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const gearA = compileProject(makeGearProject({ moduleMm: 2, teeth: 20, id: 'gear-a' }))
  const gearB = compileProject(makeGearProject({ moduleMm: 2, teeth: 21, id: 'gear-b' }))
  const gearC = compileProject(makeGearProject({ moduleMm: 3, teeth: 20, id: 'gear-c' }))
  ok(gearA.ok && gearB.ok && gearC.ok)
  strictEq(gearA.ir.elements[0].radius, 20)
  strictEq(gearB.ir.elements[0].radius, 21)
  strictEq(gearC.ir.elements[0].radius, 30)
  ok(gearA.projectHash !== gearB.projectHash && gearA.irJson !== gearB.irJson, 'm/z 变 → hash/IR 变')
  ok(gearB.irJson !== gearC.irJson)
  const shaftOne = compileProject(makeShaftProject([{ diameterMm: 10, lengthMm: 5 }]))
  const shaftTwelve = compileProject(makeShaftProject(Array.from({ length: 12 }, (_, i) => ({ diameterMm: 10, lengthMm: 5 + i }))))
  ok(shaftOne.ok && shaftTwelve.ok)
  strictEq(shaftOne.counts.irElements, 1)
  strictEq(shaftTwelve.counts.irElements, 12)
  ok(shaftOne.irJson !== shaftTwelve.irJson)
  // 多孔/多实例/多视图 → 元素数变
  const one = compileProject(makeMinimalProject())
  const twoHoles = makeMinimalProject()
  twoHoles.partDefinitions[0].parameters.holes = [[[1, 1], [2, 1], [2, 2], [1, 2]], [[5, 5], [6, 5], [6, 6], [5, 6]]]
  const withHoles = compileProject(twoHoles)
  strictEq(one.counts.irElements, 1)
  strictEq(withHoles.counts.irElements, 3)
  const twoInstances = makeMinimalProject()
  twoInstances.instances.push({ id: 'inst:plate-02', partRef: 'part:plate', position: [100, 0], rotationDeg: 0, quantity: 1 })
  twoInstances.views[0].instanceRefs = ['inst:plate-01', 'inst:plate-02']
  const withInstances = compileProject(twoInstances)
  strictEq(withInstances.counts.irElements, 2)
  ok(withInstances.projectHash !== one.projectHash)
  // overrides 改齿轮 m → 结果按覆盖后计算
  const full = makeFullProject()
  const overrideParts = clone(full.partDefinitions)
  overrideParts.find((part) => part.id === 'part:gear-01').parameters.moduleMm = 4
  const overrideConstraints = clone(full.constraints)
  overrideConstraints.find((item) => item.id === 'constraint:gear-module-equals').parameters.value = 4
  const merged = { ...clone(full), partDefinitions: overrideParts, constraints: overrideConstraints }
  const mergedHash = projectHash(merged)
  const expected = compileProject(merged)
  ok(expected.ok)
  const env = executeProjectTool({ action: 'compile', project: full, overrides: { partDefinitions: overrideParts, constraints: overrideConstraints } }, { workspaceDir: workspace })
  checkSuccessEnvelope(env, 'override compile')
  strictEq(env.projectHash, mergedHash, 'hash=覆盖后的规范化项目')
  strictEq(env.projectHash, expected.projectHash)
  const ir = JSON.parse(readFileSync(absFromRel(workspace, env.irPath), 'utf8'))
  eq(ir, expected.ir)
  const radius = ir.elements.find((item) => item.type === 'circle' && item.owner === 'view:front').radius
  strictEq(radius, 4 * 20 / 2, 'overrides 改 m=4 → 半径 40')
})

group('compileProject/纯函数成功与失败的精确形状（无部分 IR/计划/JSON/计数）', () => {
  const project = makeMinimalProject()
  const compiled = compileProject(project)
  eq(Object.keys(compiled), ['ok', 'errorCount', 'errors', 'projectHash', 'projectId', 'counts', 'ir', 'plan', 'irJson', 'drawPlanJson'], '成功对象字段')
  strictEq(compiled.ok, true)
  strictEq(compiled.errorCount, 0)
  eq(compiled.errors, [])
  strictEq(compiled.projectHash, projectHash(project))
  strictEq(compiled.projectId, 'demo-plate')
  eq(compiled.counts, { parts: 1, instances: 1, views: 1, annotations: 0, irElements: 1, cadDrawEntities: 1, drawBatches: 1 })
  eq(compiled.ir, projectToIR(project))
  eq(JSON.parse(compiled.irJson), compiled.ir)
  eq(JSON.parse(compiled.drawPlanJson), compiled.plan)
  const bad = compileProject({ ...project, units: 'inch' })
  eq(Object.keys(bad), ['ok', 'errorCount', 'errors'], '失败对象只三字段')
  strictEq(bad.ok, false)
  strictEq(bad.errorCount, bad.errors.length)
  strictEq(bad.errors[0].code, 'INVALID_UNIT')
  for (const key of ['ir', 'plan', 'irJson', 'drawPlanJson', 'counts', 'projectHash', 'projectId']) {
    ok(!Object.hasOwn(bad, key), `失败不带 ${key}`)
  }
  const notObject = compileProject(null)
  strictEq(notObject.ok, false)
  strictEq(notObject.errors[0].code, 'PROJECT_NOT_OBJECT')
  const arr = compileProject([])
  strictEq(arr.ok, false)
  strictEq(arr.errors[0].code, 'PROJECT_NOT_OBJECT')
})

/* === GROUPS-INSERT-POINT === */

/* ============================================================================
 * 3. 宿主输入（N-HOST 类）与边界
 * ========================================================================== */
group('host/args 非普通对象 → 单条 INVALID_ARGUMENT @ ""（不抛）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const cases = [null, undefined, [], 'text', 42, true, Symbol('s'), () => {}]
  for (const value of cases) {
    let env
    try {
      env = executeProjectTool(value, { workspaceDir: workspace })
    } catch (error) {
      throw new Error(`args=${String(value)} 抛了异常：${error && error.message}`)
    }
    checkFailureEnvelope(env, 'args shape')
    strictEq(env.errorCode, 'INVALID_ARGUMENT')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '')
    eq(Object.keys(env), ['ok', 'errorCode', 'errorCount', 'errors', 'errorsOmitted'], '无 action/projectHash/reportPath')
  }
  eq(listFilesRecursive(workspace), [], '参数类失败不写任何文件')
})

group('host/action 非法：INVALID_ARGUMENT @ /action、不回显、不写报告；合法 action 才回显', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  const argsCases = [
    { project: base },
    { action: 'export', project: base },
    { action: 'build', project: base },
    { action: 'check', project: base },
    { action: 'redraw', project: base },
    { action: 42, project: base },
    { action: null, project: base },
    { action: 'Validate', project: base },
    { action: 'validate ', project: base },
    { action: ['validate'], project: base },
    { action: {}, project: base },
  ]
  for (const args of argsCases) {
    const env = executeProjectTool(args, { workspaceDir: workspace })
    checkFailureEnvelope(env, 'action invalid')
    strictEq(env.errorCode, 'INVALID_ARGUMENT')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/action')
    ok(!Object.hasOwn(env, 'action'), '非法 action 不回显')
    ok(!Object.hasOwn(env, 'projectHash') && !Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'projectId'), '无 hash/id/reportPath')
  }
  eq(listFilesRecursive(workspace), [], 'action 类失败不写文件')
  // 合法 action + 非法 project → action 回显
  const echo = executeProjectTool({ action: 'validate', project: 123 }, { workspaceDir: workspace })
  checkFailureEnvelope(echo, 'echo validate')
  strictEq(echo.action, 'validate')
  strictEq(echo.errorCode, 'INVALID_ARGUMENT')
  strictEq(echo.errorCount, 1)
  strictEq(echo.errors[0].path, '/project')
  ok(!Object.hasOwn(echo, 'reportPath'))
  const echo2 = executeProjectTool({ action: 'compile', project: 123, extraKey: 1 }, { workspaceDir: workspace })
  checkFailureEnvelope(echo2, 'echo compile')
  strictEq(echo2.action, 'compile')
  strictEq(echo2.errorCount, 2)
  eq(echo2.errors.map((item) => item.path), ['', '/project'], '全部 INVALID_ARGUMENT 收集并排序')
  ok(!Object.hasOwn(echo2, 'projectHash') && !Object.hasOwn(echo2, 'reportPath'))
  eq(listFilesRecursive(workspace), [], '仍无文件')
})

group('host/未知额外键：逐键 1 条 INVALID_ARGUMENT @ ""，与其它参数错一起收集排序', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  const env = executeProjectTool(
    { action: 'bogus', project: undefined, foo: 1, bar: 2, overrides: null },
    { workspaceDir: workspace },
  )
  checkFailureEnvelope(env, 'extra keys')
  strictEq(env.errorCode, 'INVALID_ARGUMENT')
  strictEq(env.errorCount, 5)
  strictEq(env.errorsOmitted, 0)
  eq(env.errors.map((item) => item.path), ['', '', '/action', '/overrides', '/project'], '按 pointer 段序排序（"" 最前）')
  ok(env.errors[0].message.includes('"bar"') && env.errors[1].message.includes('"foo"'), '路径相同按 message UTF-16 排序且点出键名')
  ok(!Object.hasOwn(env, 'action'), '非法 action 不回显')
  ok(!Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'projectHash'))
  eq(listFilesRecursive(workspace), [], '不写文件')
  const single = executeProjectTool({ action: 'validate', project: base, 'bad key': 1 }, { workspaceDir: workspace })
  checkFailureEnvelope(single, 'single extra key')
  strictEq(single.errorCount, 1)
  strictEq(single.errors[0].path, '')
  ok(single.errors[0].message.includes('bad key'), 'message 点出键名')
  strictEq(single.action, 'validate')
  ok(!Object.hasOwn(single, 'reportPath'))
})

group('host/project 形状与内联大小：8000 通过 / 8001 拒绝、抛错对象、循环引用', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  const badCases = [
    { action: 'validate' },
    { action: 'validate', project: null },
    { action: 'validate', project: 123 },
    { action: 'validate', project: true },
    { action: 'validate', project: () => {} },
  ]
  for (const args of badCases) {
    const env = executeProjectTool(args, { workspaceDir: workspace })
    checkFailureEnvelope(env, 'project shape')
    strictEq(env.errorCode, 'INVALID_ARGUMENT')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/project')
    strictEq(env.action, 'validate')
    ok(!Object.hasOwn(env, 'projectHash') && !Object.hasOwn(env, 'reportPath'))
  }
  eq(listFilesRecursive(workspace), [], '形状类失败无文件')
  const baseLength = JSON.stringify(base).length
  const padded = clone(base)
  padded.sources[0].reference = base.sources[0].reference + 'x'.repeat(8000 - baseLength)
  strictEq(JSON.stringify(padded).length, 8000, '构造恰 8000 字符内联对象')
  const accepted = executeProjectTool({ action: 'validate', project: padded }, { workspaceDir: workspace })
  checkSuccessEnvelope(accepted, 'inline 8000')
  strictEq(accepted.ok, true)
  strictEq(accepted.projectHash, projectHash(padded))
  const tooBig = clone(padded)
  tooBig.sources[0].reference += 'y'
  strictEq(JSON.stringify(tooBig).length, 8001)
  const before = listFilesRecursive(workspace)
  const rejected = executeProjectTool({ action: 'validate', project: tooBig }, { workspaceDir: workspace })
  checkFailureEnvelope(rejected, 'inline 8001')
  strictEq(rejected.errorCode, 'INVALID_ARGUMENT')
  strictEq(rejected.errorCount, 1)
  strictEq(rejected.errors[0].path, '/project')
  strictEq(rejected.action, 'validate')
  ok(!Object.hasOwn(rejected, 'projectHash') && !Object.hasOwn(rejected, 'reportPath'), '超限无 hash/报告')
  ok(rejected.errors[0].message.includes('8000'), 'message 说明 8000 上限')
  eq(listFilesRecursive(workspace), before, '8001 不写文件')
  const circular = makeMinimalProject()
  circular.self = circular
  const circularEnv = executeProjectTool({ action: 'validate', project: circular }, { workspaceDir: workspace })
  checkFailureEnvelope(circularEnv, 'circular')
  strictEq(circularEnv.errorCode, 'INVALID_ARGUMENT')
  strictEq(circularEnv.errors[0].path, '/project')
  const withBigInt = makeMinimalProject()
  withBigInt.quantity = 1n
  const bigintEnv = executeProjectTool({ action: 'validate', project: withBigInt }, { workspaceDir: workspace })
  checkFailureEnvelope(bigintEnv, 'bigint')
  strictEq(bigintEnv.errorCode, 'INVALID_ARGUMENT')
  strictEq(bigintEnv.errors[0].path, '/project')
})

group('host/overrides 形状与大小：4000 通过 / 4001 拒绝、省略=不覆盖', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  for (const bad of [null, [], 'x', 7, true]) {
    const env = executeProjectTool({ action: 'validate', project: base, overrides: bad }, { workspaceDir: workspace })
    checkFailureEnvelope(env, 'overrides shape')
    strictEq(env.errorCode, 'INVALID_ARGUMENT')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/overrides')
    strictEq(env.action, 'validate')
    ok(!Object.hasOwn(env, 'projectHash') && !Object.hasOwn(env, 'reportPath'))
  }
  eq(listFilesRecursive(workspace), [], '形状类失败无文件')
  const shell = JSON.stringify({ pad: '' }).length
  const over4001 = { pad: 'x'.repeat(4001 - shell) }
  strictEq(JSON.stringify(over4001).length, 4001)
  const rejected = executeProjectTool({ action: 'validate', project: base, overrides: over4001 }, { workspaceDir: workspace })
  checkFailureEnvelope(rejected, 'overrides 4001')
  strictEq(rejected.errorCode, 'INVALID_ARGUMENT')
  strictEq(rejected.errorCount, 1)
  strictEq(rejected.errors[0].path, '/overrides')
  eq(listFilesRecursive(workspace), [], '4001 不写文件')
  const over4000 = { pad: 'x'.repeat(4000 - shell) }
  strictEq(JSON.stringify(over4000).length, 4000)
  const accepted = executeProjectTool({ action: 'validate', project: base, overrides: over4000 }, { workspaceDir: workspace })
  checkFailureEnvelope(accepted, 'overrides 4000')
  strictEq(accepted.errorCode, 'UNKNOWN_FIELD')
  strictEq(accepted.errors[0].path, '/pad')
  ok(Object.hasOwn(accepted, 'reportPath'), '4000 通过形状检查后按项目级失败写报告')
  strictEq(accepted.projectHash, projectHash({ ...clone(base), pad: over4000.pad }))
  const omitted = executeProjectTool({ action: 'validate', project: base, overrides: undefined }, { workspaceDir: workspace })
  checkSuccessEnvelope(omitted, 'overrides undefined')
  strictEq(omitted.ok, true)
  strictEq(omitted.projectHash, projectHash(base))
})

group('host/读路径失败：不存在、目录、父路径为文件、空串、绝对路径缺失 → PROJECT_FILE_UNREADABLE', (ctx) => {
  const workspace = newWorkspace(ctx)
  mkdirSync(path.join(workspace, 'a-dir'))
  writeFileSync(path.join(workspace, 'plain.txt'), 'x')
  const cases = [
    { action: 'validate', project: 'no-such-file.json' },
    { action: 'compile', project: 'a-dir' },
    { action: 'validate', project: 'plain.txt/child.json' },
    { action: 'validate', project: '' },
    { action: 'validate', project: path.join(workspace, 'missing-abs.json') },
  ]
  for (const args of cases) {
    const env = executeProjectTool(args, { workspaceDir: workspace })
    checkFailureEnvelope(env, 'file unreadable')
    strictEq(env.errorCode, 'PROJECT_FILE_UNREADABLE')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/project')
    strictEq(env.action, args.action)
    ok(!Object.hasOwn(env.errors[0], 'objectId'))
    ok(!Object.hasOwn(env, 'projectHash') && !Object.hasOwn(env, 'projectId') && !Object.hasOwn(env, 'reportPath'), '无 hash/id/reportPath')
  }
  eq(listFilesRecursive(workspace), ['plain.txt'], '不产生任何报告/产物')
})

group('host/JSON 语法错、非法 UTF-8、根非对象（null/数组/标量/1e999）', (ctx) => {
  const workspace = newWorkspace(ctx)
  writeFileSync(path.join(workspace, 'bad.json'), '{not json')
  const invalid = executeProjectTool({ action: 'validate', project: 'bad.json' }, { workspaceDir: workspace })
  checkFailureEnvelope(invalid, 'json invalid')
  strictEq(invalid.errorCode, 'PROJECT_JSON_INVALID')
  strictEq(invalid.errorCount, 1)
  strictEq(invalid.errors[0].path, '/project')
  strictEq(invalid.action, 'validate')
  ok(!Object.hasOwn(invalid, 'projectHash') && !Object.hasOwn(invalid, 'reportPath') && !Object.hasOwn(invalid, 'projectId'))
  ok(!Object.hasOwn(invalid.errors[0], 'objectId'))
  writeFileSync(path.join(workspace, 'invalid-utf8.json'), Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]))
  const undecodable = executeProjectTool({ action: 'validate', project: 'invalid-utf8.json' }, { workspaceDir: workspace })
  checkFailureEnvelope(undecodable, 'utf8 invalid')
  strictEq(undecodable.errorCode, 'PROJECT_FILE_UNREADABLE')
  strictEq(undecodable.errorCount, 1)
  strictEq(undecodable.errors[0].path, '/project')
  ok(!Object.hasOwn(undecodable, 'projectHash') && !Object.hasOwn(undecodable, 'reportPath'))
  const roots = ['[]', 'null', '123', '"text"', 'true', '1e999']
  for (let i = 0; i < roots.length; i += 1) {
    const name = `not-object-${i}.json`
    writeFileSync(path.join(workspace, name), roots[i])
    const env = executeProjectTool({ action: 'compile', project: name }, { workspaceDir: workspace })
    checkFailureEnvelope(env, `not object ${roots[i]}`)
    strictEq(env.errorCode, 'PROJECT_NOT_OBJECT')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/project')
    strictEq(env.action, 'compile')
    ok(!Object.hasOwn(env, 'projectHash') && !Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'projectId'))
    ok(!Object.hasOwn(env.errors[0], 'objectId'))
  }
  strictEq(listFilesRecursive(workspace).length, 8, '只有 8 个项目输入文件，无任何报告/目录产物')
})

group('host/项目文件 4,194,304 B 通过 / 4,194,305 B → INVALID_ARGUMENT（不读入解析、不写报告）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  const compact = JSON.stringify(base)
  const padding = PROJECT_LIMITS.projectFileBytes - utf8(compact)
  ok(padding > 0)
  writeFileSync(path.join(workspace, 'exact.json'), Buffer.from(compact + ' '.repeat(padding), 'utf8'))
  strictEq(statSync(path.join(workspace, 'exact.json')).size, 4194304)
  const accepted = executeProjectTool({ action: 'validate', project: 'exact.json' }, { workspaceDir: workspace })
  checkSuccessEnvelope(accepted, 'exact 4MiB')
  strictEq(accepted.ok, true)
  strictEq(accepted.projectHash, projectHash(base), '尾部空白不进入哈希')
  eq(accepted.counts, { parts: 1, instances: 1, views: 1, annotations: 0 })
  writeFileSync(path.join(workspace, 'over.json'), Buffer.alloc(4194305, 0x78)) // 全为 'x'：若被读入解析会成 JSON_INVALID
  strictEq(statSync(path.join(workspace, 'over.json')).size, 4194305)
  const before = listFilesRecursive(workspace)
  const rejected = executeProjectTool({ action: 'compile', project: 'over.json' }, { workspaceDir: workspace })
  checkFailureEnvelope(rejected, 'over 4MiB')
  strictEq(rejected.errorCode, 'INVALID_ARGUMENT', '超限属参数大小类，不是 JSON_INVALID/UNREADABLE')
  strictEq(rejected.errorCount, 1)
  strictEq(rejected.errors[0].path, '/project')
  strictEq(rejected.action, 'compile')
  ok(!Object.hasOwn(rejected, 'projectHash') && !Object.hasOwn(rejected, 'reportPath'))
  strictEq(statSync(path.join(workspace, 'over.json')).size, 4194305, '源文件未被改写')
  eq(listFilesRecursive(workspace), before, '超限文件不读入、不写任何报告/产物')
})

group('host/overrides 顶层浅覆盖：整值替换、不深合并、新键→UNKNOWN_FIELD、自有 __proto__ 保留、源文件不变', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeMinimalProject()
  const sourceDir = path.join(workspace, 'projects')
  mkdirSync(sourceDir, { recursive: true })
  const sourcePath = path.join(sourceDir, 'base.json')
  writeFileSync(sourcePath, `${JSON.stringify(base, null, 2)}\n`, 'utf8')
  const sourceBytesBefore = readFileSync(sourcePath)
  const sourceMtimeBefore = statSync(sourcePath).mtimeMs
  const baseline = executeProjectTool({ action: 'compile', project: 'projects/base.json' }, { workspaceDir: workspace })
  checkSuccessEnvelope(baseline, 'source baseline compile')
  strictEq(baseline.ok, true)
  // 整值替换 sheet
  const overrideSheet = {
    paper: 'A4', orientation: 'portrait', scale: { numerator: 1, denominator: 2 },
    titleBlock: { title: '替换标题栏', drawingNo: 'NEW-002' },
  }
  const mergedSheet = { ...clone(base), sheet: overrideSheet }
  const envSheet = executeProjectTool({ action: 'compile', project: 'projects/base.json', overrides: { sheet: overrideSheet } }, { workspaceDir: workspace })
  checkSuccessEnvelope(envSheet, 'override sheet')
  strictEq(envSheet.projectHash, projectHash(mergedSheet), 'hash=覆盖后的规范化项目')
  strictEq(JSON.parse(readFileSync(absFromRel(workspace, envSheet.reportPath), 'utf8')).projectHash, projectHash(mergedSheet))
  strictEq(readFileSync(absFromRel(workspace, envSheet.irPath), 'utf8'), compileProject(mergedSheet).irJson, 'IR 按覆盖后计算')
  // 不深合并：只给 sheet.paper → 缺 orientation/scale/titleBlock
  const partial = { sheet: { paper: 'A3' } }
  const mergedPartial = { ...clone(base), sheet: { paper: 'A3' } }
  const envPartial = executeProjectTool({ action: 'compile', project: 'projects/base.json', overrides: partial }, { workspaceDir: workspace })
  checkFailureEnvelope(envPartial, 'override no deep merge')
  strictEq(envPartial.errorCode, 'DRAWING_DATA_INCOMPLETE')
  strictEq(envPartial.projectHash, projectHash(mergedPartial))
  const partialPaths = envPartial.errors.map((item) => item.path)
  ok(partialPaths.includes('/sheet/orientation') && partialPaths.includes('/sheet/scale') && partialPaths.includes('/sheet/titleBlock'), '不深合并：被替换的 sheet 不再保留原字段')
  ok(Object.hasOwn(envPartial, 'reportPath'))
  const partialReport = JSON.parse(readFileSync(absFromRel(workspace, envPartial.reportPath), 'utf8'))
  eq(partialReport.errors, validateProject(mergedPartial).errors, '失败报告=覆盖后校验的全量错误')
  ok(!existsSync(path.join(path.dirname(absFromRel(workspace, envPartial.reportPath)), 'ir.json')), '失败无 IR')
  // 新键直接添加 → UNKNOWN_FIELD
  const envUnknown = executeProjectTool({ action: 'validate', project: 'projects/base.json', overrides: { mystery: 1 } }, { workspaceDir: workspace })
  checkFailureEnvelope(envUnknown, 'override new key')
  strictEq(envUnknown.errorCode, 'UNKNOWN_FIELD')
  strictEq(envUnknown.errors[0].path, '/mystery')
  strictEq(envUnknown.projectHash, projectHash({ ...clone(base), mystery: 1 }))
  // 自有 "__proto__" 保留为自有数据键并作为未知字段拒绝（不经原型 setter 丢键）
  const protoOverrides = JSON.parse('{"__proto__":{"polluted":true}}')
  ok(Object.hasOwn(protoOverrides, '__proto__'), 'overrides 自有 __proto__')
  const expectedProto = clone(base)
  Object.defineProperty(expectedProto, '__proto__', { value: { polluted: true }, enumerable: true, writable: true, configurable: true })
  const envProto = executeProjectTool({ action: 'validate', project: 'projects/base.json', overrides: protoOverrides }, { workspaceDir: workspace })
  checkFailureEnvelope(envProto, 'override __proto__')
  strictEq(envProto.errorCode, 'UNKNOWN_FIELD')
  strictEq(envProto.errorCount, 1)
  strictEq(envProto.errors[0].path, '/__proto__')
  strictEq(envProto.projectHash, projectHash(expectedProto), '自有 __proto__ 参与规范化与哈希')
  strictEq(({}).polluted, undefined, '未污染 Object.prototype')
  strictEq(Object.getPrototypeOf(expectedProto), Object.prototype)
  // 源文件字节/mtime 不变
  ok(readFileSync(sourcePath).equals(sourceBytesBefore), '源项目文件字节不变')
  strictEq(statSync(sourcePath).mtimeMs, sourceMtimeBefore, '源项目文件 mtime 不变')
})

group('host/registeredAdapters 只作宿主选项：args 里出现即未知参数；选项非法值安全、合法值生效', (ctx) => {
  const workspace = newWorkspace(ctx)
  const ext = makeExternalProject('x-demo.widget', { outer: [[0, 0], [3, 0], [3, 3], [0, 3]] })
  const viaArgs = executeProjectTool({ action: 'validate', project: ext, registeredAdapters: ['x-demo.widget'] }, { workspaceDir: workspace })
  checkFailureEnvelope(viaArgs, 'registeredAdapters in args')
  strictEq(viaArgs.errorCode, 'INVALID_ARGUMENT')
  strictEq(viaArgs.errorCount, 1)
  strictEq(viaArgs.errors[0].path, '')
  ok(viaArgs.errors[0].message.includes('registeredAdapters'), '点出未知参数名')
  strictEq(viaArgs.action, 'validate')
  eq(listFilesRecursive(workspace), [], '未知参数不写文件')
  for (const bad of ['x-demo.widget', { 0: 'x-demo.widget' }, null, [1, 2, null], 5, () => {}]) {
    const env = executeProjectTool({ action: 'validate', project: ext }, { workspaceDir: workspace, registeredAdapters: bad })
    checkFailureEnvelope(env, 'invalid registeredAdapters option')
    strictEq(env.errorCode, 'UNKNOWN_PART_TYPE', '非法 registeredAdapters 视同缺省 []')
    strictEq(env.errorCount, 1)
    strictEq(env.action, 'validate')
    ok(Object.hasOwn(env, 'reportPath'))
  }
  const valid = executeProjectTool({ action: 'validate', project: ext }, { workspaceDir: workspace, registeredAdapters: [1, 'x-demo.widget', null] })
  checkSuccessEnvelope(valid, 'valid registeredAdapters')
  strictEq(valid.ok, true)
})

/* ============================================================================
 * 4. N-LIM-02..06：资源上限经公开执行器
 * ========================================================================== */
function writeProjectFile(workspace, name, project) {
  writeFileSync(path.join(workspace, name), JSON.stringify(project), 'utf8')
  return name
}

group('limits/partDefinitions：101 → INVALID_FIELD_VALUE @ /partDefinitions（写失败报告），100 边界成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const over = makeManyPartsProject(101)
  const overName = writeProjectFile(workspace, 'parts-101.json', over)
  const env = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'parts 101')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/partDefinitions')
  ok(!Object.hasOwn(env.errors[0], 'objectId'))
  ok(Object.hasOwn(env, 'reportPath') && Object.hasOwn(env, 'projectHash'))
  const dirRel = path.posix.dirname(env.reportPath)
  eq(readdirSync(absFromRel(workspace, dirRel)).sort(), ['report.json'], '只写失败报告，无 IR/计划')
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.ok, false)
  strictEq(report.schema, PROJECT_REPORT_SCHEMA)
  strictEq(report.errorCount, 1)
  strictEq(report.errors[0].code, 'INVALID_FIELD_VALUE')
  strictEq(report.errors[0].path, '/partDefinitions')
  eq(report.warnings, [])
  ok(!Object.hasOwn(report, 'counts') && !Object.hasOwn(report, 'artifacts'))
  const boundary = makeManyPartsProject(100)
  const boundaryName = writeProjectFile(workspace, 'parts-100.json', boundary)
  const validated = executeProjectTool({ action: 'validate', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(validated, 'parts 100 validate')
  eq(validated.counts, { parts: 100, instances: 1, views: 1, annotations: 0 })
  const compiled = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(compiled, 'parts 100 compile')
  strictEq(compiled.ok, true)
  strictEq(compiled.counts.parts, 100)
  strictEq(compiled.counts.irElements, 1)
  strictEq(compiled.counts.drawBatches, 1)
})

group('limits/instances：501 → INVALID_FIELD_VALUE @ /instances（写失败报告），500 边界成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const over = makeManyInstancesProject(501)
  const overName = writeProjectFile(workspace, 'instances-501.json', over)
  const env = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'instances 501')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/instances')
  ok(!Object.hasOwn(env.errors[0], 'objectId'))
  ok(Object.hasOwn(env, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const boundary = makeManyInstancesProject(500)
  const boundaryName = writeProjectFile(workspace, 'instances-500.json', boundary)
  const validated = executeProjectTool({ action: 'validate', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(validated, 'instances 500 validate')
  eq(validated.counts, { parts: 1, instances: 500, views: 1, annotations: 0 })
  const compiled = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(compiled, 'instances 500 compile')
  strictEq(compiled.ok, true)
  strictEq(compiled.counts.instances, 500)
  strictEq(compiled.counts.irElements, 1)
})

group('limits/views：33 → INVALID_FIELD_VALUE @ /views（写失败报告），32 边界成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const over = makeManyViewsProject(33, 1)
  const overName = writeProjectFile(workspace, 'views-33.json', over)
  const env = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'views 33')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/views')
  ok(!Object.hasOwn(env.errors[0], 'objectId'))
  ok(Object.hasOwn(env, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const boundary = makeManyViewsProject(32, 1)
  const boundaryName = writeProjectFile(workspace, 'views-32.json', boundary)
  const validated = executeProjectTool({ action: 'validate', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(validated, 'views 32 validate')
  eq(validated.counts, { parts: 1, instances: 1, views: 32, annotations: 0 })
  const compiled = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(compiled, 'views 32 compile')
  strictEq(compiled.ok, true)
  strictEq(compiled.counts.views, 32)
  strictEq(compiled.counts.irElements, 32)
  strictEq(compiled.counts.drawBatches, 1)
})

group('limits/annotations：2001 → INVALID_FIELD_VALUE @ /annotations（写失败报告），2000 边界成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const over = makeManyAnnotationsProject(2001)
  const overName = writeProjectFile(workspace, 'annotations-2001.json', over)
  const env = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'annotations 2001')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/annotations')
  ok(!Object.hasOwn(env.errors[0], 'objectId'))
  ok(Object.hasOwn(env, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const boundary = makeManyAnnotationsProject(2000)
  const boundaryName = writeProjectFile(workspace, 'annotations-2000.json', boundary)
  const validated = executeProjectTool({ action: 'validate', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(validated, 'annotations 2000 validate')
  eq(validated.counts, { parts: 1, instances: 1, views: 1, annotations: 2000 })
  const compiled = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(compiled, 'annotations 2000 compile')
  strictEq(compiled.ok, true)
  strictEq(compiled.counts.annotations, 2000)
  strictEq(compiled.counts.irElements, 1)
  const ir = JSON.parse(readFileSync(absFromRel(workspace, compiled.irPath), 'utf8'))
  strictEq(ir.annotations.length, 2000)
  strictEq(ir.elements.length, 1)
})

group('limits/单轮廓 4,001 边 → INVALID_FIELD_VALUE @ outer（objectId=part），4,000 边界成功', (ctx) => {
  const workspace = newWorkspace(ctx)
  const overName = writeProjectFile(workspace, 'contour-4001.json', makeContourProject(4001))
  const env = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'contour 4001')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/partDefinitions/0/parameters/outer')
  strictEq(env.errors[0].objectId, 'part:plate')
  ok(Object.hasOwn(env, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const boundary = makeContourProject(4000)
  const boundaryName = writeProjectFile(workspace, 'contour-4000.json', boundary)
  const validated = executeProjectTool({ action: 'validate', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(validated, 'contour 4000 validate')
  strictEq(validated.ok, true)
  const compiled = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(compiled, 'contour 4000 compile')
  strictEq(compiled.ok, true)
  strictEq(compiled.counts.irElements, 1)
  const ir = JSON.parse(readFileSync(absFromRel(workspace, compiled.irPath), 'utf8'))
  eq(ir.elements[0].points, boundary.partDefinitions[0].parameters.outer, '4000 点局部坐标原样进入 IR')
  strictEq(ir.elements[0].points.length, 4000)
})

/* === GROUPS-INSERT-POINT-2 === */

/* ============================================================================
 * 5. 结构错误清单（精确 code/path/objectId + 失败报告 + 无 IR/计划）
 * ========================================================================== */
function normalizedIndexOf(project, field, id) {
  return normalizeProject(project)[field].findIndex((item) => item && item.id === id)
}

group('errors/悬空引用：实例→不存在零件、标注→不存在视图 → DANGLING_REFERENCE + 失败报告', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  project.instances[0].partRef = 'part:missing'
  const expected = validateProject(project)
  ok(!expected.ok)
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'dangling part')
  strictEq(env.errorCode, 'DANGLING_REFERENCE')
  strictEq(env.errorCount, 1)
  eq({ code: env.errors[0].code, path: env.errors[0].path, objectId: env.errors[0].objectId }, { code: 'DANGLING_REFERENCE', path: '/instances/0/partRef', objectId: 'inst:plate-01' })
  ok(Object.hasOwn(env, 'reportPath') && Object.hasOwn(env, 'projectHash') && Object.hasOwn(env, 'projectId'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors, expected.errors, '失败报告=全量错误（同 validateProject）')
  strictEq(report.ok, false)
  eq(report.warnings, [])
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'], '无 IR/计划')
  const annotationProject = makeMinimalProject()
  annotationProject.annotations = [{ id: 'ann:note-01', kind: 'note', viewRef: 'view:ghost', payload: { text: '说明文字' } }]
  const annotationEnv = executeProjectTool({ action: 'validate', project: annotationProject }, { workspaceDir: workspace })
  checkFailureEnvelope(annotationEnv, 'dangling annotation view')
  strictEq(annotationEnv.errorCode, 'DANGLING_REFERENCE')
  strictEq(annotationEnv.errorCount, 1)
  strictEq(annotationEnv.errors[0].path, '/annotations/0/viewRef')
  strictEq(annotationEnv.errors[0].objectId, 'ann:note-01')
})

group('errors/缺必填（不静默补值）：缺 sheet、轴段 lengthMm、齿轮 teeth、约束 value → DRAWING_DATA_INCOMPLETE', (ctx) => {
  const workspace = newWorkspace(ctx)
  const cases = []
  {
    const project = makeMinimalProject()
    delete project.sheet
    cases.push({ label: 'sheet', project, path: '/sheet', objectId: undefined })
  }
  {
    const project = makeShaftProject([{ diameterMm: 30, lengthMm: 40 }, { diameterMm: 20, lengthMm: 30 }])
    delete project.partDefinitions[0].parameters.segments[1].lengthMm
    cases.push({ label: 'shaft lengthMm', project, path: '/partDefinitions/0/parameters/segments/1/lengthMm', objectId: 'part:shaft-01' })
  }
  {
    const project = makeGearProject({ moduleMm: 2, teeth: 20 })
    delete project.partDefinitions[0].parameters.teeth
    cases.push({ label: 'gear teeth', project, path: '/partDefinitions/0/parameters/teeth', objectId: 'part:gear-01' })
  }
  {
    const project = makeFullProject()
    const index = normalizedIndexOf(project, 'constraints', 'constraint:gear-module-equals')
    project.constraints.find((item) => item.id === 'constraint:gear-module-equals').parameters = {}
    cases.push({ label: 'constraint value', project, path: `/constraints/${index}/parameters/value`, objectId: 'constraint:gear-module-equals' })
  }
  for (const entry of cases) {
    const env = executeProjectTool({ action: 'compile', project: entry.project }, { workspaceDir: workspace })
    checkFailureEnvelope(env, entry.label)
    strictEq(env.errorCode, 'DRAWING_DATA_INCOMPLETE', `${entry.label}: errorCode`)
    strictEq(env.errorCount, 1, `${entry.label}: errorCount`)
    strictEq(env.errors[0].path, entry.path, `${entry.label}: path`)
    strictEq(env.errors[0].objectId, entry.objectId, `${entry.label}: objectId`)
    ok(Object.hasOwn(env, 'reportPath'), `${entry.label}: 写失败报告`)
    const dirRel = path.posix.dirname(env.reportPath)
    eq(readdirSync(absFromRel(workspace, dirRel)).sort(), ['report.json'], `${entry.label}: 无 IR/计划/占位几何`)
    const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
    eq(report.errors, validateProject(entry.project).errors, `${entry.label}: 报告全量错误`)
    const direct = compileProject(entry.project)
    ok(!direct.ok)
    for (const key of ['ir', 'plan', 'irJson', 'drawPlanJson', 'counts']) ok(!Object.hasOwn(direct, key), `${entry.label}: 失败无 ${key}`)
  }
})

group('errors/重复 ID → DUPLICATE_ID（objectId=重复的合法 ID，路径按规范化后下标）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  project.instances.push({ ...clone(project.instances[0]), position: [5, 5] })
  const normalized = normalizeProject(project)
  strictEq(normalized.instances.length, 2)
  strictEq(normalized.instances[0].id, 'inst:plate-01')
  strictEq(normalized.instances[1].id, 'inst:plate-01')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'duplicate id')
  strictEq(env.errorCode, 'DUPLICATE_ID')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/instances/1/id')
  strictEq(env.errors[0].objectId, 'inst:plate-01')
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors, validateProject(project).errors)
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
})

group('errors/单位与未知组件类型：INVALID_UNIT @ /units、UNKNOWN_PART_TYPE（pulley / 未注册 x-*）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const unitProject = makeMinimalProject()
  unitProject.units = 'inch'
  const unitEnv = executeProjectTool({ action: 'compile', project: unitProject }, { workspaceDir: workspace })
  checkFailureEnvelope(unitEnv, 'unit')
  strictEq(unitEnv.errorCode, 'INVALID_UNIT')
  strictEq(unitEnv.errorCount, 1)
  strictEq(unitEnv.errors[0].path, '/units')
  ok(!Object.hasOwn(unitEnv.errors[0], 'objectId'))
  ok(Object.hasOwn(unitEnv, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(unitEnv.reportPath))).sort(), ['report.json'])
  for (const type of ['pulley', 'x-demo.widget']) {
    const project = makeMinimalProject()
    project.partDefinitions[0].type = type
    const env = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
    checkFailureEnvelope(env, `part type ${type}`)
    strictEq(env.errorCode, 'UNKNOWN_PART_TYPE')
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].path, '/partDefinitions/0/type')
    strictEq(env.errors[0].objectId, 'part:plate')
    ok(Object.hasOwn(env, 'reportPath'))
  }
})

group('errors/非有限数据（文件字面量 1e999 → JSON.parse 得 Infinity）→ INVALID_FIELD_VALUE 精确路径', (ctx) => {
  const workspace = newWorkspace(ctx)
  const shaft = makeShaftProject([{ diameterMm: 30, lengthMm: 40 }])
  let text = JSON.stringify(shaft)
  ok(text.includes('"diameterMm":30'))
  text = text.replace('"diameterMm":30', '"diameterMm":1e999')
  writeFileSync(path.join(workspace, 'nonfinite-shaft.json'), text)
  const env = executeProjectTool({ action: 'compile', project: 'nonfinite-shaft.json' }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'nonfinite diameter')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/partDefinitions/0/parameters/segments/0/diameterMm')
  strictEq(env.errors[0].objectId, 'part:shaft-01')
  ok(Object.hasOwn(env, 'projectHash') && /^[0-9a-f]{64}$/.test(env.projectHash), '非有限项目仍有可复现 hash')
  ok(Object.hasOwn(env, 'reportPath'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.ok, false)
  strictEq(report.errors[0].code, 'INVALID_FIELD_VALUE')
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const minimalText = JSON.stringify(makeMinimalProject()).replace('"position":[0,0]', '"position":[0,1e999]')
  writeFileSync(path.join(workspace, 'nonfinite-position.json'), minimalText)
  const positionEnv = executeProjectTool({ action: 'compile', project: 'nonfinite-position.json' }, { workspaceDir: workspace })
  checkFailureEnvelope(positionEnv, 'nonfinite position')
  strictEq(positionEnv.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(positionEnv.errorCount, 1)
  strictEq(positionEnv.errors[0].path, '/instances/0/position/1')
  strictEq(positionEnv.errors[0].objectId, 'inst:plate-01')
})

group('errors/版本闸门：UNSUPPORTED_SCHEMA_VERSION / UNSUPPORTED_SPEC_VERSION（仍写报告/hash，合法 projectId 仍出现）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const schemaBad = makeMinimalProject()
  schemaBad.schema = 'drawing-project/2'
  const schemaEnv = executeProjectTool({ action: 'compile', project: schemaBad }, { workspaceDir: workspace })
  checkFailureEnvelope(schemaEnv, 'schema gate')
  strictEq(schemaEnv.errorCode, 'UNSUPPORTED_SCHEMA_VERSION')
  strictEq(schemaEnv.errorCount, 1)
  strictEq(schemaEnv.errors[0].path, '/schema')
  strictEq(schemaEnv.projectId, 'demo-plate', '闸门失败但合法 projectId 仍出现')
  ok(Object.hasOwn(schemaEnv, 'projectHash') && Object.hasOwn(schemaEnv, 'reportPath'))
  const schemaReport = JSON.parse(readFileSync(absFromRel(workspace, schemaEnv.reportPath), 'utf8'))
  strictEq(schemaReport.projectId, 'demo-plate')
  strictEq(schemaReport.errorCount, 1)
  strictEq(schemaReport.errors[0].code, 'UNSUPPORTED_SCHEMA_VERSION')
  strictEq(schemaReport.ok, false)
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(schemaEnv.reportPath))).sort(), ['report.json'], '闸门失败无 IR/计划')
  const specBad = makeMinimalProject()
  specBad.specVersion = '1.1'
  const specEnv = executeProjectTool({ action: 'validate', project: specBad }, { workspaceDir: workspace })
  checkFailureEnvelope(specEnv, 'spec gate')
  strictEq(specEnv.errorCode, 'UNSUPPORTED_SPEC_VERSION')
  strictEq(specEnv.errorCount, 1)
  strictEq(specEnv.errors[0].path, '/specVersion')
  ok(Object.hasOwn(specEnv, 'reportPath'))
  const bothBad = makeMinimalProject()
  bothBad.schema = 'drawing-project/9'
  bothBad.projectId = 'Bad-ID'
  const bothEnv = executeProjectTool({ action: 'validate', project: bothBad }, { workspaceDir: workspace })
  checkFailureEnvelope(bothEnv, 'gate invalid projectId')
  strictEq(bothEnv.errorCount, 1, '仅闸门错误（不继续深层校验）')
  strictEq(bothEnv.errorCode, 'UNSUPPORTED_SCHEMA_VERSION')
  ok(!Object.hasOwn(bothEnv, 'projectId'), 'projectId 非法→省略')
  ok(Object.hasOwn(bothEnv, 'projectHash'))
  const bothReport = JSON.parse(readFileSync(absFromRel(workspace, bothEnv.reportPath), 'utf8'))
  ok(!Object.hasOwn(bothReport, 'projectId'))
})

group('errors/未知字段（含自有 __proto__ 保留）→ UNKNOWN_FIELD；objectId 归属正确', (ctx) => {
  const workspace = newWorkspace(ctx)
  const raw = JSON.stringify(makeMinimalProject())
  const withProto = JSON.parse(raw.slice(0, -1) + ',"__proto__":{"polluted":true},"extraField":1}')
  ok(Object.hasOwn(withProto, '__proto__'), 'JSON.parse 产生自有 __proto__ 键')
  const env = executeProjectTool({ action: 'compile', project: withProto }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'unknown fields proto')
  strictEq(env.errorCode, 'UNKNOWN_FIELD')
  strictEq(env.errorCount, 2)
  eq(env.errors.map((item) => item.path), ['/__proto__', '/extraField'], '按 UTF-16 段序（_ 在 e 前）')
  ok(env.errors.every((item) => !Object.hasOwn(item, 'objectId')), '根未知字段无 objectId')
  strictEq(({}).polluted, undefined, 'Object.prototype 未污染')
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors, validateProject(withProto).errors)
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  const nested = makeMinimalProject()
  nested.partDefinitions[0].customField = 1
  const nestedEnv = executeProjectTool({ action: 'validate', project: nested }, { workspaceDir: workspace })
  checkFailureEnvelope(nestedEnv, 'nested unknown')
  strictEq(nestedEnv.errorCode, 'UNKNOWN_FIELD')
  strictEq(nestedEnv.errorCount, 1)
  strictEq(nestedEnv.errors[0].path, '/partDefinitions/0/customField')
  strictEq(nestedEnv.errors[0].objectId, 'part:plate')
})

group('errors/非法轮廓：空 outer → DRAWING_DATA_INCOMPLETE；不足 3 点 outer/hole → INVALID_FIELD_VALUE', (ctx) => {
  const workspace = newWorkspace(ctx)
  const cases = []
  {
    const project = makeMinimalProject()
    project.partDefinitions[0].parameters.outer = []
    cases.push({ label: 'empty outer', project, code: 'DRAWING_DATA_INCOMPLETE', path: '/partDefinitions/0/parameters/outer', objectId: 'part:plate' })
  }
  {
    const project = makeMinimalProject()
    project.partDefinitions[0].parameters.outer = [[0, 0], [1, 0]]
    cases.push({ label: 'outer 2 pts', project, code: 'INVALID_FIELD_VALUE', path: '/partDefinitions/0/parameters/outer', objectId: 'part:plate' })
  }
  {
    const project = makeMinimalProject()
    project.partDefinitions[0].parameters.holes = [[[0, 0], [1, 0]]]
    cases.push({ label: 'hole 2 pts', project, code: 'INVALID_FIELD_VALUE', path: '/partDefinitions/0/parameters/holes/0', objectId: 'part:plate' })
  }
  for (const entry of cases) {
    const env = executeProjectTool({ action: 'compile', project: entry.project }, { workspaceDir: workspace })
    checkFailureEnvelope(env, entry.label)
    strictEq(env.errorCode, entry.code, entry.label)
    strictEq(env.errorCount, 1, entry.label)
    strictEq(env.errors[0].path, entry.path, entry.label)
    strictEq(env.errors[0].objectId, entry.objectId, entry.label)
    ok(Object.hasOwn(env, 'reportPath'))
    eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'], `${entry.label}: 无 IR/计划`)
  }
})

group('errors/适配器版本与条件禁用字段：ADAPTER_VERSION_INCOMPATIBLE、FIELD_NOT_ALLOWED（standard/section）', (ctx) => {
  const full = makeFullProject()
  const normalized = normalizeProject(full)
  const shaftIndex = normalized.partDefinitions.findIndex((part) => part.id === 'part:shaft-01')
  const frontIndex = normalized.views.findIndex((view) => view.id === 'view:front')
  {
    const project = clone(full)
    project.partDefinitions.find((part) => part.id === 'part:shaft-01').parameterVersion = '1.1'
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'ADAPTER_VERSION_INCOMPATIBLE')
    strictEq(env.errors[0].path, `/partDefinitions/${shaftIndex}/parameterVersion`)
    strictEq(env.errors[0].objectId, 'part:shaft-01')
  }
  {
    const project = clone(full)
    project.partDefinitions.find((part) => part.id === 'part:shaft-01').standard = { standardId: 'GB/T 276', version: '2013', specKey: '6205' }
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'FIELD_NOT_ALLOWED')
    strictEq(env.errors[0].path, `/partDefinitions/${shaftIndex}/standard`)
    strictEq(env.errors[0].objectId, 'part:shaft-01')
  }
  {
    const project = clone(full)
    project.views.find((view) => view.id === 'view:front').section = null
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'FIELD_NOT_ALLOWED')
    strictEq(env.errors[0].path, `/views/${frontIndex}/section`)
    strictEq(env.errors[0].objectId, 'view:front')
  }
})

group('errors/约束与配合：UNKNOWN_CONSTRAINT_KIND、CONSTRAINT_CONFLICT、目标参数悬空 DANGLING_REFERENCE', (ctx) => {
  const full = makeFullProject()
  const normalized = normalizeProject(full)
  const moduleIndex = normalized.constraints.findIndex((item) => item.id === 'constraint:gear-module-equals')
  const teethIndex = normalized.constraints.findIndex((item) => item.id === 'constraint:gear-teeth-range')
  const coaxialIndex = normalized.mates.findIndex((item) => item.id === 'mate:coaxial-01')
  {
    const project = clone(full)
    project.mates.find((item) => item.id === 'mate:coaxial-01').kind = 'welded'
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'UNKNOWN_CONSTRAINT_KIND')
    strictEq(env.errors[0].path, `/mates/${coaxialIndex}/kind`)
    strictEq(env.errors[0].objectId, 'mate:coaxial-01')
  }
  {
    const project = clone(full)
    project.constraints.find((item) => item.id === 'constraint:gear-module-equals').parameters.value = 3
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'CONSTRAINT_CONFLICT')
    strictEq(env.errors[0].path, `/constraints/${moduleIndex}/parameters/value`)
    strictEq(env.errors[0].objectId, 'constraint:gear-module-equals')
  }
  {
    const project = clone(full)
    project.constraints.find((item) => item.id === 'constraint:gear-teeth-range').target.parameter = 'toothCount'
    const env = compileProject(project)
    ok(!env.ok)
    strictEq(env.errorCount, 1)
    strictEq(env.errors[0].code, 'DANGLING_REFERENCE')
    strictEq(env.errors[0].path, `/constraints/${teethIndex}/target/parameter`)
    strictEq(env.errors[0].objectId, 'constraint:gear-teeth-range')
  }
})

group('errors/编译期投影溢出：每个受影响视图 1 条 INVALID_FIELD_VALUE @ /views/<i>（objectId=view）', (ctx) => {
  const workspace = newWorkspace(ctx)
  const base = makeGearProject({ moduleMm: 1e308, teeth: 10, id: 'overflow-demo' })
  ok(validateProject(base).ok, 'moduleMm=1e308、teeth=10 结构合法（有限数值）')
  const single = compileProject(base)
  ok(!single.ok)
  strictEq(single.errorCount, 1)
  strictEq(single.errors[0].code, 'INVALID_FIELD_VALUE')
  strictEq(single.errors[0].path, '/views/0')
  strictEq(single.errors[0].objectId, 'view:front')
  for (const key of ['ir', 'plan', 'irJson', 'drawPlanJson', 'counts']) ok(!Object.hasOwn(single, key), `溢出失败无 ${key}`)
  const project = makeGearProject({ moduleMm: 1e308, teeth: 10, id: 'overflow-two-views' })
  project.views = [
    { id: 'view:b-end', kind: 'end', instanceRefs: ['inst:gear-01'], origin: [0, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 } },
    { id: 'view:a-front', kind: 'front', instanceRefs: ['inst:gear-01'], origin: [10, 20], rotationDeg: 0, scale: { numerator: 1, denominator: 1 } },
  ]
  ok(validateProject(project).ok)
  const direct = compileProject(project)
  ok(!direct.ok)
  strictEq(direct.errorCount, 2, '两个受影响视图各 1 条')
  eq(direct.errors.map((item) => item.path), ['/views/0', '/views/1'], '规范化 views 下标顺序')
  eq(direct.errors.map((item) => item.objectId), ['view:a-front', 'view:b-end'])
  ok(direct.errors.every((item) => item.code === 'INVALID_FIELD_VALUE'))
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'projection overflow')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 2)
  eq(env.errors.map((item) => item.path), ['/views/0', '/views/1'])
  eq(env.errors.map((item) => item.objectId), ['view:a-front', 'view:b-end'])
  ok(Object.hasOwn(env, 'reportPath') && Object.hasOwn(env, 'projectHash'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors, direct.errors, '失败报告含全量视图溢出错误')
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'], '无 IR/计划')
})

group('errors/转换期溢出（局部有限但 scale·local 溢出）按视图归集：多元素同视图 → 恰 1 条', (ctx) => {
  const workspace = newWorkspace(ctx)
  const gear = makeGearProject({ moduleMm: 1e306, teeth: 2, faceWidthMm: 10, id: 'convert-overflow' })
  gear.views[0].scale = { numerator: 1000, denominator: 1 }
  ok(validateProject(gear).ok, '输入结构合法')
  const gearIr = projectToIR(gear)
  strictEq(gearIr.elements[0].radius, 1e306, 'IR radius 为局部值 1e306（未乘 scale）')
  strictEq(gearIr.elements[0].transform.scale, 1000)
  ok(validateIR(gearIr).ok, 'IR 层合法（几何有限）')
  const converted = convertToDrawPlan(gearIr)
  ok(!converted.ok, 'convertToDrawPlan 在输出变换时发现溢出')
  strictEq(converted.errors[0].code, 'INVALID_FIELD_VALUE')
  strictEq(converted.errors[0].path, '/elements/0')
  strictEq(converted.errors[0].objectId, 'view:front')
  const env = executeProjectTool({ action: 'compile', project: gear }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'convert overflow gear')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors[0].path, '/views/0', '映射回项目来源字段')
  strictEq(env.errors[0].objectId, 'view:front')
  ok(Object.hasOwn(env, 'reportPath'))
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])

  const points = makeMinimalProject()
  points.projectId = 'convert-overflow-points'
  points.partDefinitions[0].parameters = {
    outer: [[0, 0], [1e306, 0], [1e306, 1e306], [0, 1e306]],
    holes: [[[1e306, 0], [1e306, 1e305], [1e306, 5e305]]],
  }
  points.views[0].scale = { numerator: 1000, denominator: 1 }
  ok(validateProject(points).ok, '多点大坐标项目结构合法')
  const pointsIr = projectToIR(points)
  strictEq(pointsIr.elements.length, 2)
  ok(validateIR(pointsIr).ok)
  const pointsConverted = convertToDrawPlan(pointsIr)
  ok(!pointsConverted.ok)
  strictEq(pointsConverted.errors.length, 2, '两个元素各自输出变换溢出')
  const pointsEnv = executeProjectTool({ action: 'compile', project: points }, { workspaceDir: workspace })
  checkFailureEnvelope(pointsEnv, 'convert overflow points')
  strictEq(pointsEnv.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(pointsEnv.errorCount, 1, '同一视图的多个溢出元素归集为 1 条')
  strictEq(pointsEnv.errors[0].path, '/views/0')
  strictEq(pointsEnv.errors[0].objectId, 'view:front')
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(pointsEnv.reportPath))).sort(), ['report.json'])
})

group('errors/组合冲突：同一项目多错 → 全量 errorCount、排序后的前 5 条摘要、报告全量、errorCode=errors[0].code', (ctx) => {
  const workspace = newWorkspace(ctx)
  const full = makeFullProject()
  const normalized = normalizeProject(full)
  const project = clone(full)
  project.units = 'inch'
  delete project.sheet
  project.mysteryField = 1
  project.instances.find((item) => item.id === 'inst:shaft-01').partRef = 'part:ghost'
  project.constraints.find((item) => item.id === 'constraint:gear-module-equals').parameters.value = 3
  const expected = validateProject(project)
  ok(!expected.ok)
  ok(expected.errors.length >= 5, '至少 5 条错误')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'multi conflict')
  strictEq(env.errorCode, expected.errors[0].code)
  strictEq(env.errorCount, expected.errors.length)
  strictEq(env.errors.length, 5)
  strictEq(env.errorsOmitted, expected.errors.length - 5)
  ok(Object.hasOwn(env, 'reportPath') && Object.hasOwn(env, 'projectHash'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors, expected.errors, '报告 errors=全量排序去重后的同一数组')
  strictEq(report.errorCount, expected.errors.length)
  strictEq(report.errorCode, expected.errors[0].code)
  eq(report.warnings, [])
  strictEq(report.ok, false)
  for (let i = 0; i < env.errors.length; i += 1) {
    checkSummaryProjection(env.errors[i], report.errors[i], `组合冲突摘要[${i}]`)
    checkErrorShape(report.errors[i], `组合冲突报告[${i}]`)
  }
  for (let i = 0; i + 1 < report.errors.length; i += 1) {
    ok(comparePointers(report.errors[i].path, report.errors[i + 1].path) <= 0, '报告错误按 pointer 段序不降')
  }
  const codes = new Set(report.errors.map((item) => item.code))
  for (const code of ['CONSTRAINT_CONFLICT', 'DANGLING_REFERENCE', 'UNKNOWN_FIELD', 'DRAWING_DATA_INCOMPLETE', 'INVALID_UNIT']) {
    ok(codes.has(code), `组合错误包含 ${code}`)
  }
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'], '失败无 IR/计划')
  // errorCode 就是排序后第一条（按 pointer 段序：/constraints/... 最前）
  strictEq(env.errorCode, 'CONSTRAINT_CONFLICT')
  strictEq(env.errors[0].path, `/constraints/${normalized.constraints.findIndex((item) => item.id === 'constraint:gear-module-equals')}/parameters/value`)
})

/* === GROUPS-INSERT-POINT-3 === */

/* ============================================================================
 * 6. 摘要截断与字符预算
 * ========================================================================== */
group('summary/单条超长错误：message → hint → path 顺序削到 400、… 结尾、code/前缀保留、报告原文完整', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  project.partDefinitions[0].parameters['K'.repeat(500)] = 1
  const full = validateProject(project).errors[0]
  ok(JSON.stringify(full).length > 400, '原始错误紧凑 >400')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'long error')
  strictEq(env.errorCount, 1)
  strictEq(env.errors.length, 1)
  strictEq(env.errorsOmitted, 0)
  const summary = env.errors[0]
  ok(JSON.stringify(summary).length <= 400, '摘要条目紧凑 ≤400')
  strictEq(summary.code, 'UNKNOWN_FIELD')
  strictEq(summary.message, '[UNKNOWN_FIELD] \u2026', 'message 先被削到最短且保留 [code] 前缀 + …')
  strictEq(summary.hint, 'D\u2026', 'message 削完仍超 → 再削 hint（保留首字符 + …，非空）')
  ok(summary.path.endsWith('\u2026') && summary.path.length > 1, 'hint 削完仍超 → 再削 path（保留前缀 + …）')
  strictEq(summary.objectId, 'part:plate', 'objectId 仍完整（前序字段已足够压到 400）')
  strictEq(full.code, summary.code)
  ok(full.path.startsWith(summary.path.slice(0, -1)), 'path 是原文前缀')
  ok(full.hint.startsWith('D'))
  ok(full.message.startsWith('[UNKNOWN_FIELD] '))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  eq(report.errors[0], full, '报告保留完整原文（未截断）')
  ok(JSON.stringify(report.errors[0]).length > 400)
  eq(report.errors, validateProject(project).errors)
  ok(report.errors[0].message.includes('K'.repeat(500)), '完整 message 在报告')
  ok(report.errors[0].path.includes('K'.repeat(500)), '完整 path 在报告')
})

group('summary/137 条级错误：摘要恰 5 条、errorsOmitted=132、报告全量 137、信封 ≤4000', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  for (let i = 0; i < 137; i += 1) project[`zzPad${pad(i)}`] = 1
  const expected = validateProject(project)
  ok(!expected.ok)
  strictEq(expected.errors.length, 137)
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, '137 errors')
  strictEq(env.errorCode, 'UNKNOWN_FIELD')
  strictEq(env.errorCount, 137)
  strictEq(env.errors.length, 5)
  strictEq(env.errorsOmitted, 132)
  ok(renderProjectEnvelope(env).length <= PROJECT_LIMITS.failureHardChars)
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.errors.length, 137)
  strictEq(report.errorCount, 137)
  eq(report.errors, expected.errors, '报告全量 137 条')
  for (let i = 0; i < 5; i += 1) checkSummaryProjection(env.errors[i], report.errors[i], `137 摘要[${i}]`)
  eq(env.errors.map((item) => item.path), ['/zzPad000', '/zzPad001', '/zzPad002', '/zzPad003', '/zzPad004'], '前 5 条是排序后的最小 5 个路径')
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  ok(renderProjectEnvelope(env).length < 4000, '137 条级信封仍 ≤4000')
})

group('summary/5 条满额超长错误：每条摘要 ≤400、整体 ≤4000、报告保留 5 条原文', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  for (let i = 0; i < 5; i += 1) project[`w${i}-${'Q'.repeat(520)}`] = 1
  const expected = validateProject(project)
  strictEq(expected.errors.length, 5)
  ok(expected.errors.every((item) => JSON.stringify(item).length > 400), '5 条原文都 >400')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'worst five')
  strictEq(env.errorCode, 'UNKNOWN_FIELD')
  strictEq(env.errorCount, 5)
  strictEq(env.errors.length, 5)
  strictEq(env.errorsOmitted, 0)
  for (const item of env.errors) ok(JSON.stringify(item).length <= 400)
  ok(renderProjectEnvelope(env).length <= PROJECT_LIMITS.failureHardChars, '5×满额失败信封 ≤4000')
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.errors.length, 5)
  eq(report.errors, expected.errors)
  for (let i = 0; i < 5; i += 1) {
    checkSummaryProjection(env.errors[i], report.errors[i], `满额摘要[${i}]`)
    ok(env.errors[i].message.endsWith('\u2026') && env.errors[i].path.endsWith('\u2026'), 'message/path 均被削（含 …）')
  }
  ok(Object.hasOwn(env, 'reportPath') && Object.hasOwn(env, 'errorCode') && Object.hasOwn(env, 'errorCount') && Object.hasOwn(env, 'errorsOmitted') && Object.hasOwn(env, 'projectHash') && Object.hasOwn(env, 'action'), '固定字段未删')
})

group('budget/典型成功 ≤900、典型失败 ≤1800；硬上限成功 ≤2000、失败 ≤4000', (ctx) => {
  const workspace = newWorkspace(ctx)
  const minimal = makeMinimalProject()
  const full = makeFullProject()
  const lengths = {}
  for (const [name, project] of [['minimal', minimal], ['full', full]]) {
    const validateEnv = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
    checkSuccessEnvelope(validateEnv, `${name} validate budget`)
    strictEq(validateEnv.ok, true)
    lengths[`${name}Validate`] = renderProjectEnvelope(validateEnv).length
    const compileEnv = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
    checkSuccessEnvelope(compileEnv, `${name} compile budget`)
    strictEq(compileEnv.ok, true)
    lengths[`${name}Compile`] = renderProjectEnvelope(compileEnv).length
    ok(lengths[`${name}Validate`] <= PROJECT_LIMITS.successTypicalChars, `${name} validate 典型 ≤900`)
    ok(lengths[`${name}Compile`] <= PROJECT_LIMITS.successTypicalChars, `${name} compile 典型 ≤900`)
    ok(lengths[`${name}Validate`] <= PROJECT_LIMITS.successHardChars)
    ok(lengths[`${name}Compile`] <= PROJECT_LIMITS.successHardChars)
  }
  const typical = makeMinimalProject()
  delete typical.sheet
  typical.units = 'inch'
  typical.instances[0].partRef = 'part:ghost'
  for (const action of ['validate', 'compile']) {
    const env = executeProjectTool({ action, project: typical }, { workspaceDir: workspace })
    checkFailureEnvelope(env, `typical failure ${action}`)
    strictEq(env.errorCount, 3)
    const length = renderProjectEnvelope(env).length
    lengths[`typicalFailure-${action}`] = length
    ok(length <= PROJECT_LIMITS.failureTypicalChars, `典型失败 ${action} ≤1800（实际 ${length}）`)
    ok(length <= PROJECT_LIMITS.failureHardChars)
  }
  console.log(`perf - budget success-lengths ${JSON.stringify(lengths)}`)
})

/* ============================================================================
 * 7. IR 配额映射（N-IR-06 / 字节 / 边界）
 * ========================================================================== */
function irPrefix(ir, count) {
  return { schema: ir.schema, specVersion: ir.specVersion, units: ir.units, elements: ir.elements.slice(0, count), annotations: ir.annotations }
}

function firstIrByteOverflowElement(ir) {
  // 规范 JSON 的键序固定（annotations < elements < schema < specVersion < units）：
  // 逐元素规范 JSON 字节相加定位最小超限前缀，并在边界用一次完整前缀序列化复核。
  const head = `{"annotations":${canonicalStringify(ir.annotations)},"elements":[`
  const tail = `],"schema":${JSON.stringify(ir.schema)},"specVersion":${JSON.stringify(ir.specVersion)},"units":${JSON.stringify(ir.units)}}`
  let bytes = utf8(head) + utf8(tail)
  for (let i = 0; i < ir.elements.length; i += 1) {
    bytes += utf8(canonicalStringify(ir.elements[i])) + (i > 0 ? 1 : 0)
    if (bytes > PROJECT_LIMITS.irBytes) {
      ok(utf8(canonicalStringify(irPrefix(ir, i + 1))) > PROJECT_LIMITS.irBytes, 'oracle：边界前缀复核 >16 MiB')
      if (i > 0) ok(utf8(canonicalStringify(irPrefix(ir, i))) <= PROJECT_LIMITS.irBytes, 'oracle：前一个前缀仍在界内')
      return ir.elements[i]
    }
  }
  throw new Error('oracle：未找到 IR 字节超限元素')
}

/** 最大「计划仍在配额内」的前缀长度（= 首个超限元素的 0 起下标）。 */
function firstPlanOverflowIndex(ir) {
  const count = ir.elements.length
  const fits = (k) => convertToDrawPlan(irPrefix(ir, k)).ok
  // 从末尾向下倍增试探（超限通常只在最后少数元素），再在夹出的区间内二分。
  let fail = count
  let low = -1
  let step = 1
  while (true) {
    const k = Math.max(0, count - step)
    const ok = k === 0 ? true : fits(k)
    if (ok) {
      low = k
      break
    }
    fail = k
    if (k === 0) break
    step *= 2
  }
  ok(low >= 0, 'oracle：空 IR 前缀必在配额内')
  while (low + 1 < fail) {
    const mid = Math.floor((low + fail) / 2)
    if (fits(mid)) low = mid
    else fail = mid
  }
  return low
}

group('quota/N-IR-06：1 零件+500 实例+32 视图全引用 → 元素数 >5000，映射到 /views/10 + objectId，写失败报告无产物', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeQuotaGridProject()
  ok(validateProject(project).ok, '配额生成器项目本身结构合法')
  const normalized = normalizeProject(project)
  const oracleIr = projectToIR(normalized)
  strictEq(oracleIr.elements.length, 16000, '32 视图 × 500 实例 = 16000 元素')
  const overLimit = oracleIr.elements[5000]
  strictEq(overLimit.owner, 'view:grid-10')
  const viewIndex = normalized.views.findIndex((view) => view.id === overLimit.owner)
  strictEq(viewIndex, 10, '按实际 IR 元素顺序反推规范化下标')
  strictEq(normalized.views[viewIndex].id, 'view:grid-10')
  const name = writeProjectFile(workspace, 'quota-grid.json', project)
  ok(statSync(path.join(workspace, name)).size < PROJECT_LIMITS.projectFileBytes, '文件 <4 MiB')
  const started = Date.now()
  const env = executeProjectTool({ action: 'compile', project: name }, { workspaceDir: workspace })
  const elapsed = Date.now() - started
  checkFailureEnvelope(env, 'N-IR-06')
  strictEq(env.ok, false)
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors.length, 1)
  strictEq(env.errorsOmitted, 0)
  strictEq(env.errors[0].path, `/views/${viewIndex}`)
  strictEq(env.errors[0].path, '/views/10')
  strictEq(env.errors[0].objectId, overLimit.owner)
  strictEq(env.errors[0].objectId, 'view:grid-10')
  ok(!Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'), '无可用 irPath/drawPlanPath')
  ok(Object.hasOwn(env, 'reportPath'), '写失败报告')
  strictEq(env.projectId, 'quota-grid-demo')
  strictEq(env.projectHash, projectHash(project))
  const reportText = readFileSync(absFromRel(workspace, env.reportPath), 'utf8')
  const report = JSON.parse(reportText)
  strictEq(report.ok, false)
  strictEq(report.action, 'compile')
  strictEq(report.errorCount, 1)
  strictEq(report.errors.length, 1)
  eq(report.errors[0], env.errors[0], '报告含该错误全量（1 条）')
  eq(report.warnings, [])
  ok(!Object.hasOwn(report, 'counts') && !Object.hasOwn(report, 'artifacts'))
  const dirAbs = absFromRel(workspace, path.posix.dirname(env.reportPath))
  eq(readdirSync(dirAbs).sort(), ['report.json'], '目录内不存在 ir.json/draw-plan.json')
  const second = executeProjectTool({ action: 'compile', project: name }, { workspaceDir: workspace })
  eq(second, env, '再次运行信封一致')
  strictEq(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'), reportText, '再次运行报告字节一致')
  console.log(`perf - N-IR-06 elements=16000 elapsedMs=${elapsed}`)
})

group('quota/IR 字节超 16 MiB（32 视图×100 实例×400 点）：INVALID_FIELD_VALUE 映射到首个超限元素 owner 的来源字段', (ctx) => {
  const points = Array.from({ length: 400 }, (_, i) => [100 + ((i * 37) % 800) + 0.1, 100 + ((i * 53) % 800) + 0.2])
  const project = makeDenseProject(points, 'dense-ir-demo')
  ok(validateProject(project).ok, '密集项目结构合法')
  const normalized = normalizeProject(project)
  const ir = projectToIR(normalized)
  strictEq(ir.elements.length, 3200)
  ok(utf8(canonicalStringify(ir)) > PROJECT_LIMITS.irBytes, '完整 IR 规范 JSON > 16 MiB')
  const irLayer = serializeIR(ir)
  ok(!irLayer.ok)
  strictEq(irLayer.errors[0].code, 'INVALID_FIELD_VALUE')
  strictEq(irLayer.errors[0].path, '/elements')
  const expectedElement = firstIrByteOverflowElement(ir)
  const expectedIndex = normalized.views.findIndex((view) => view.id === expectedElement.owner)
  ok(expectedIndex >= 0)
  const expectedPath = `/views/${expectedIndex}`
  const workspace = newWorkspace(ctx)
  const name = writeProjectFile(workspace, 'dense-ir.json', project)
  const started = Date.now()
  const env = executeProjectTool({ action: 'compile', project: name }, { workspaceDir: workspace })
  const elapsed = Date.now() - started
  checkFailureEnvelope(env, 'IR byte quota')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors.length, 1)
  strictEq(env.errors[0].path, expectedPath, 'path=首个使 IR 前缀字节首次 >16 MiB 的元素 owner 来源字段')
  strictEq(env.errors[0].objectId, expectedElement.owner)
  ok(!Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'))
  ok(Object.hasOwn(env, 'reportPath'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.ok, false)
  strictEq(report.errorCount, 1)
  strictEq(report.errors[0].path, expectedPath)
  eq(report.warnings, [])
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'], '无 IR/计划产物')
  ok(!env.errors[0].path.startsWith('/elements'), '不把 IR 相对路径 /elements 当项目 path')
  console.log(`perf - quota-ir-bytes elements=3200 overElementIndex=${ir.elements.indexOf(expectedElement)} elapsedMs=${elapsed}`)
})

group('quota/draw-plan 字节超 16 MiB（32 视图×100 实例×411 点）：按计划前缀映射到首个超限元素 owner 的来源字段', (ctx) => {
  const points = Array.from({ length: 411 }, (_, i) => [1000 + ((i * 37) % 8000), 1000 + ((i * 53) % 8000)])
  const project = makeDenseProject(points, 'dense-plan-demo')
  ok(validateProject(project).ok, '计划字节案例结构合法')
  const normalized = normalizeProject(project)
  const ir = projectToIR(normalized)
  strictEq(ir.elements.length, 3200)
  const irLayer = serializeIR(ir)
  ok(irLayer.ok, 'IR 自身在 16 MiB 内（计划先超限）')
  ok(irLayer.byteLength <= PROJECT_LIMITS.irBytes)
  const converted = convertToDrawPlan(ir)
  ok(!converted.ok)
  strictEq(converted.errors[0].code, 'INVALID_FIELD_VALUE')
  strictEq(converted.errors[0].path, '/elements')
  ok(!Object.hasOwn(converted.errors[0], 'objectId'))
  const expectedIndex = firstPlanOverflowIndex(ir)
  ok(expectedIndex < ir.elements.length)
  const expectedElement = ir.elements[expectedIndex]
  const viewIndex = normalized.views.findIndex((view) => view.id === expectedElement.owner)
  ok(viewIndex >= 0)
  const expectedPath = `/views/${viewIndex}`
  const workspace = newWorkspace(ctx)
  const name = writeProjectFile(workspace, 'dense-plan.json', project)
  const started = Date.now()
  const env = executeProjectTool({ action: 'compile', project: name }, { workspaceDir: workspace })
  const elapsed = Date.now() - started
  checkFailureEnvelope(env, 'plan byte quota')
  strictEq(env.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(env.errorCount, 1)
  strictEq(env.errors.length, 1)
  strictEq(env.errors[0].path, expectedPath, 'path=首个使计划前缀字节首次 >16 MiB 的元素 owner 来源字段')
  strictEq(env.errors[0].objectId, expectedElement.owner)
  strictEq(env.errors[0].objectId, 'view:grid-31')
  ok(env.errors[0].message.includes('draw-plan'), '错误消息说明 draw-plan 超限')
  ok(!Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'))
  const report = JSON.parse(readFileSync(absFromRel(workspace, env.reportPath), 'utf8'))
  strictEq(report.ok, false)
  strictEq(report.errorCount, 1)
  strictEq(report.errors[0].path, expectedPath)
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(env.reportPath))).sort(), ['report.json'])
  console.log(`perf - quota-plan-bytes elements=3200 overElementIndex=${expectedIndex} elapsedMs=${elapsed}`)
})

group('quota/5000 元素边界成功（5 批）与 5001 → 元素配额映射（owner 规范化下标）', (ctx) => {
  const boundary = makeBoundaryGridProject(10)
  ok(validateProject(boundary).ok)
  const compiled = compileProject(boundary)
  ok(compiled.ok, '5000 元素编译成功')
  eq(compiled.counts, { parts: 1, instances: 500, views: 10, annotations: 0, irElements: 5000, cadDrawEntities: 5000, drawBatches: 5 })
  eq(compiled.plan.batches.map((batch) => batch.entityCount), [1000, 1000, 1000, 1000, 1000], '5 批各 1000')
  strictEq(compiled.plan.mapping.length, 5000)
  strictEq(compiled.plan.entities.length, 5000)
  ok(utf8(compiled.irJson) <= PROJECT_LIMITS.irBytes)
  ok(utf8(compiled.drawPlanJson) <= PROJECT_LIMITS.drawPlanBytes)
  strictEq(compiled.plan.batches[4].steps[0].entityIndices[999], 4999)
  const workspace = newWorkspace(ctx)
  const boundaryName = writeProjectFile(workspace, 'boundary-5000.json', boundary)
  const env = executeProjectTool({ action: 'compile', project: boundaryName }, { workspaceDir: workspace })
  checkSuccessEnvelope(env, '5000 boundary')
  strictEq(env.ok, true)
  eq(env.counts, { parts: 1, instances: 500, views: 10, annotations: 0, irElements: 5000, drawBatches: 5 })
  for (const rel of [env.irPath, env.drawPlanPath, env.reportPath]) ok(existsSync(absFromRel(workspace, rel)))
  ok(statSync(absFromRel(workspace, env.irPath)).size <= PROJECT_LIMITS.irBytes)
  ok(statSync(absFromRel(workspace, env.drawPlanPath)).size <= PROJECT_LIMITS.drawPlanBytes)

  const over = makeBoundaryGridProject(11)
  ok(validateProject(over).ok, '5001 元素项目结构合法（500 实例/11 视图）')
  const normalizedOver = normalizeProject(over)
  const overIr = projectToIR(normalizedOver)
  strictEq(overIr.elements.length, 5001)
  const overElement = overIr.elements[5000]
  strictEq(overElement.owner, 'view:sheet-10')
  const overIndex = normalizedOver.views.findIndex((view) => view.id === overElement.owner)
  strictEq(overIndex, 10)
  const overName = writeProjectFile(workspace, 'boundary-5001.json', over)
  const overEnv = executeProjectTool({ action: 'compile', project: overName }, { workspaceDir: workspace })
  checkFailureEnvelope(overEnv, '5001 elements')
  strictEq(overEnv.errorCode, 'INVALID_FIELD_VALUE')
  strictEq(overEnv.errorCount, 1)
  strictEq(overEnv.errors[0].path, `/views/${overIndex}`)
  strictEq(overEnv.errors[0].path, '/views/10')
  strictEq(overEnv.errors[0].objectId, 'view:sheet-10')
  strictEq(overEnv.errors[0].objectId, normalizedOver.views[overIndex].id)
  eq(readdirSync(absFromRel(workspace, path.posix.dirname(overEnv.reportPath))).sort(), ['report.json'])
})

/* ============================================================================
 * 8. ARTIFACT_WRITE_FAILED（EISDIR）与失败清理
 * ========================================================================== */
group('artifact/EISDIR validate：report.json 为目录 → ARTIFACT_WRITE_FAILED @ ""，目录保留、清理旧 IR/计划、恢复后字节稳定', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const hash = projectHash(project)
  const first = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  ok(first.ok)
  const reportAbs = absFromRel(workspace, first.reportPath)
  unlinkSync(reportAbs)
  mkdirSync(reportAbs)
  writeFileSync(path.join(reportAbs, 'marker.txt'), 'keep')
  const env = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'EISDIR validate')
  strictEq(env.errorCode, 'ARTIFACT_WRITE_FAILED')
  strictEq(env.errorCount, 1)
  strictEq(env.errorsOmitted, 0)
  strictEq(env.errors.length, 1)
  strictEq(env.errors[0].path, '')
  ok(!Object.hasOwn(env.errors[0], 'objectId'))
  ok(env.errors[0].message.startsWith('[ARTIFACT_WRITE_FAILED] '))
  ok(env.errors[0].hint.length > 0)
  strictEq(env.action, 'validate')
  strictEq(env.projectId, 'demo-plate')
  strictEq(env.projectHash, hash)
  ok(!Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'), '无任何 *Path')
  ok(lstatSync(reportAbs).isDirectory(), '原 report.json 目录未被删除/替换')
  eq(readdirSync(reportAbs), ['marker.txt'], '目录内容未被破坏')
  const dirAbs = absFromRel(workspace, path.posix.dirname(first.reportPath))
  eq(readdirSync(dirAbs).sort(), ['report.json'], '旧 ir.json/draw-plan.json 已清理')
  ok(!readdirSync(dirAbs).some((name) => name.includes('.tmp')), '无临时文件残留')
  rmSync(reportAbs, { recursive: true, force: true })
  const second = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
  checkSuccessEnvelope(second, 'after EISDIR fix validate')
  strictEq(second.ok, true)
  const bytes = readFileSync(absFromRel(workspace, second.reportPath))
  const third = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace })
  ok(bytes.equals(readFileSync(absFromRel(workspace, third.reportPath))), '修复后重复 validate 报告字节一致')
})

group('artifact/EISDIR compile：ir/draw-plan 已写但 report 失败 → 删除这两个本次产物，目录保留；修复后字节与初次一致', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const first = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  ok(first.ok)
  const initial = [first.reportPath, first.irPath, first.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  const reportAbs = absFromRel(workspace, first.reportPath)
  unlinkSync(reportAbs)
  mkdirSync(reportAbs)
  writeFileSync(path.join(reportAbs, 'marker.txt'), 'keep')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'EISDIR compile')
  strictEq(env.errorCode, 'ARTIFACT_WRITE_FAILED')
  strictEq(env.errorCount, 1)
  strictEq(env.action, 'compile')
  strictEq(env.projectId, 'demo-plate')
  strictEq(env.projectHash, projectHash(project))
  ok(!Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'))
  ok(lstatSync(reportAbs).isDirectory(), 'report 目录未被删')
  eq(readdirSync(reportAbs), ['marker.txt'])
  const dirAbs = absFromRel(workspace, path.posix.dirname(first.reportPath))
  eq(readdirSync(dirAbs).sort(), ['report.json'], 'ir.json/draw-plan.json 已清理')
  ok(!existsSync(absFromRel(workspace, first.irPath)) && !existsSync(absFromRel(workspace, first.drawPlanPath)))
  rmSync(reportAbs, { recursive: true, force: true })
  const recovered = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkSuccessEnvelope(recovered, 'after EISDIR compile fix')
  const recoveredBytes = [recovered.reportPath, recovered.irPath, recovered.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  for (let i = 0; i < 3; i += 1) ok(initial[i].equals(recoveredBytes[i]), `修复后第 ${i} 个文件字节=初次成功`)
  eq(readdirSync(dirAbs).sort(), ['draw-plan.json', 'ir.json', 'report.json'])
})

group('artifact/EISDIR ir.json 目标：写 IR 失败 → AWF、目录保留、旧 draw-plan 清理、旧 report 不重写；修复后可恢复', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeMinimalProject()
  const first = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  ok(first.ok)
  const initialReport = readFileSync(absFromRel(workspace, first.reportPath))
  const irAbs = absFromRel(workspace, first.irPath)
  unlinkSync(irAbs)
  mkdirSync(irAbs)
  writeFileSync(path.join(irAbs, 'marker.txt'), 'keep')
  const env = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'EISDIR ir target')
  strictEq(env.errorCode, 'ARTIFACT_WRITE_FAILED')
  strictEq(env.errorCount, 1)
  strictEq(env.action, 'compile')
  strictEq(env.projectHash, projectHash(project))
  ok(!Object.hasOwn(env, 'reportPath') && !Object.hasOwn(env, 'irPath') && !Object.hasOwn(env, 'drawPlanPath'))
  ok(lstatSync(irAbs).isDirectory(), 'ir.json 目录未被删')
  eq(readdirSync(irAbs), ['marker.txt'])
  ok(!existsSync(absFromRel(workspace, first.drawPlanPath)), '旧 draw-plan.json 被清理')
  ok(readFileSync(absFromRel(workspace, first.reportPath)).equals(initialReport), '旧 report.json 未被重写（AWF 不写报告）')
  const dirAbs = absFromRel(workspace, path.posix.dirname(first.reportPath))
  eq(readdirSync(dirAbs).sort(), ['ir.json', 'report.json'])
  rmSync(irAbs, { recursive: true, force: true })
  const recovered = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkSuccessEnvelope(recovered, 'after EISDIR ir fix')
  strictEq(recovered.ok, true)
  eq(readdirSync(dirAbs).sort(), ['draw-plan.json', 'ir.json', 'report.json'])
  ok(lstatSync(irAbs).isFile())
})

group('cleanup/同哈希目录：validate 成功不删旧 IR/计划；失败调用清掉先前成功 compile 的 ir/draw-plan；恢复后字节一致', (ctx) => {
  const workspace = newWorkspace(ctx)
  const project = makeExternalProject('x-demo.widget', { outer: [[0, 0], [10, 0], [10, 5], [0, 5]] })
  const adapters = ['x-demo.widget']
  const first = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace, registeredAdapters: adapters })
  checkSuccessEnvelope(first, 'cleanup baseline compile')
  strictEq(first.ok, true)
  const initial = [first.reportPath, first.irPath, first.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  const validateOk = executeProjectTool({ action: 'validate', project }, { workspaceDir: workspace, registeredAdapters: adapters })
  checkSuccessEnvelope(validateOk, 'cleanup validate success')
  strictEq(validateOk.ok, true)
  ok(existsSync(absFromRel(workspace, first.irPath)) && existsSync(absFromRel(workspace, first.drawPlanPath)), 'validate 成功不删除 ir/draw-plan')
  ok(readFileSync(absFromRel(workspace, first.irPath)).equals(initial[1]), 'validate 成功不改 ir 字节')
  strictEq(JSON.parse(readFileSync(absFromRel(workspace, first.reportPath), 'utf8')).action, 'validate')
  // 同哈希目录：去掉注册 → 版本/校验阶段失败 UNKNOWN_PART_TYPE → 清旧 IR/计划 + 写失败报告
  const failed = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace })
  checkFailureEnvelope(failed, 'cleanup failure')
  strictEq(failed.errorCode, 'UNKNOWN_PART_TYPE')
  strictEq(failed.errorCount, 1)
  strictEq(failed.projectHash, first.projectHash, '同一 hash 目录')
  strictEq(failed.reportPath, first.reportPath)
  strictEq(failed.projectId, first.projectId)
  ok(!existsSync(absFromRel(workspace, first.irPath)), '旧 ir.json 已清')
  ok(!existsSync(absFromRel(workspace, first.drawPlanPath)), '旧 draw-plan.json 已清')
  const dirAbs = absFromRel(workspace, path.posix.dirname(first.reportPath))
  eq(readdirSync(dirAbs).sort(), ['report.json'], '只留失败报告')
  const failedReport = JSON.parse(readFileSync(absFromRel(workspace, failed.reportPath), 'utf8'))
  strictEq(failedReport.ok, false)
  strictEq(failedReport.errors[0].code, 'UNKNOWN_PART_TYPE')
  // 恢复：带注册 compile → 三文件字节与初次一致
  const recovered = executeProjectTool({ action: 'compile', project }, { workspaceDir: workspace, registeredAdapters: adapters })
  checkSuccessEnvelope(recovered, 'cleanup recovered')
  const recoveredBytes = [recovered.reportPath, recovered.irPath, recovered.drawPlanPath].map((rel) => readFileSync(absFromRel(workspace, rel)))
  for (let i = 0; i < 3; i += 1) ok(initial[i].equals(recoveredBytes[i]), `恢复后第 ${i} 个文件字节=初次成功`)
})

/* === GROUPS-INSERT-POINT-4 === */

/* ============================================================================
 * 9. 报告 / taskSlug / outputRoot / 确定性 / 只读边界
 * ========================================================================== */
group('report/taskSlug：无状态→项目、私有状态 current→清洗后的 slug、options.taskSlug 优先；状态文件只读', (ctx) => {
  const minimal = makeMinimalProject()
  const run = (workspace, extra = {}) => executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: workspace, ...extra })
  const slugOf = (env) => env.reportPath.split('/')[1]
  const stateDir = (workspace) => path.join(workspace, 'CAD输出')
  // 无状态 → 项目
  const fresh = newWorkspace(ctx)
  let env = run(fresh)
  checkSuccessEnvelope(env, 'no state')
  strictEq(slugOf(env), '项目')
  ok(env.reportPath.startsWith('CAD输出/项目/中间/项目/'), '默认 taskSlug=项目')
  // 私有状态 current → 该 slug；状态文件只读、不创建其它任务目录
  const withState = newWorkspace(ctx)
  mkdirSync(stateDir(withState), { recursive: true })
  const statePath = path.join(stateDir(withState), '.dsh-cad-workspace.json')
  writeFileSync(statePath, `${JSON.stringify({ version: 1, current: '减速器', tasks: {} }, null, 2)}\n`)
  const stateBefore = readFileSync(statePath)
  env = run(withState)
  checkSuccessEnvelope(env, 'state current')
  strictEq(slugOf(env), '减速器')
  ok(readFileSync(statePath).equals(stateBefore), '状态文件未被写入')
  eq(readdirSync(stateDir(withState)).sort(), ['.dsh-cad-workspace.json', '减速器'].sort(), '不创建其它任务目录/不启 worker')
  ok(existsSync(absFromRel(withState, env.reportPath)))
  // 非法 current 字符 → 清洗
  const dirty = newWorkspace(ctx)
  mkdirSync(stateDir(dirty), { recursive: true })
  writeFileSync(path.join(stateDir(dirty), '.dsh-cad-workspace.json'), JSON.stringify({ version: 1, current: 'A/B:C*D?E', tasks: {} }))
  strictEq(slugOf(run(dirty)), 'A_B_C_D_E')
  // Windows 保留名加前缀
  const reserved = newWorkspace(ctx)
  mkdirSync(stateDir(reserved), { recursive: true })
  writeFileSync(path.join(stateDir(reserved), '.dsh-cad-workspace.json'), JSON.stringify({ version: 1, current: 'CON', tasks: {} }))
  const reservedEnv = run(reserved)
  strictEq(slugOf(reservedEnv), '_CON')
  ok(existsSync(absFromRel(reserved, reservedEnv.reportPath)))
  // 损坏状态 → 项目
  const corrupt = newWorkspace(ctx)
  mkdirSync(stateDir(corrupt), { recursive: true })
  const corruptPath = path.join(stateDir(corrupt), '.dsh-cad-workspace.json')
  writeFileSync(corruptPath, 'not-json')
  strictEq(slugOf(run(corrupt)), '项目')
  strictEq(readFileSync(corruptPath, 'utf8'), 'not-json', '损坏状态不被修复/覆盖')
  // options.taskSlug 优先于状态
  const priority = newWorkspace(ctx)
  mkdirSync(stateDir(priority), { recursive: true })
  writeFileSync(path.join(stateDir(priority), '.dsh-cad-workspace.json'), JSON.stringify({ version: 1, current: '减速器', tasks: {} }))
  strictEq(slugOf(run(priority, { taskSlug: '自定义任务' })), '自定义任务')
  // 清洗表
  const table = [
    ['CON', '_CON'],
    ['con.txt', '_con.txt'],
    ['x'.repeat(80), 'x'.repeat(60)],
    ['name...', 'name'],
    ['   ', '任务'],
    ['a\\b/c:d*e?f"g<h>i|j', 'a_b_c_d_e_f_g_h_i_j'],
  ]
  for (const [raw, expected] of table) {
    const workspace = newWorkspace(ctx)
    const result = run(workspace, { taskSlug: raw })
    checkSuccessEnvelope(result, `taskSlug ${raw.slice(0, 12)}`)
    strictEq(slugOf(result), expected, `taskSlug(${JSON.stringify(raw.slice(0, 20))})`)
    ok(existsSync(absFromRel(workspace, result.reportPath)))
  }
})

group('report/outputRoot：options.outputRoot → env DSH_AUTO_CAD_OUTPUT_DIR → "CAD输出"，非法值回首默认', (ctx) => {
  const minimal = makeMinimalProject()
  const saved = process.env.DSH_AUTO_CAD_OUTPUT_DIR
  const rootOf = (env) => env.reportPath.split('/')[0]
  try {
    delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
    const fresh = newWorkspace(ctx)
    let env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: fresh })
    checkSuccessEnvelope(env, 'default output root')
    strictEq(rootOf(env), 'CAD输出')
    ok(existsSync(absFromRel(fresh, env.reportPath)))
    const custom = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: custom, outputRoot: 'MyOut' })
    strictEq(rootOf(env), 'MyOut')
    ok(existsSync(absFromRel(custom, env.reportPath)))
    const both = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: both, outputRoot: 'MyOut', env: { DSH_AUTO_CAD_OUTPUT_DIR: 'EnvOut' } })
    strictEq(rootOf(env), 'MyOut', '合法 outputRoot 优先于 env')
    const fromEnv = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: fromEnv, env: { DSH_AUTO_CAD_OUTPUT_DIR: 'EnvOut' } })
    strictEq(rootOf(env), 'EnvOut')
    ok(existsSync(absFromRel(fromEnv, env.reportPath)))
    for (const bad of ['bad/name', 'bad\\name', '..', '.', 'trail.', 'trail ', 'C:\\abs', 'a<b', 'names*', 'q?']) {
      const workspace = newWorkspace(ctx)
      const result = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: workspace, outputRoot: bad, env: { DSH_AUTO_CAD_OUTPUT_DIR: 'EnvOut' } })
      checkSuccessEnvelope(result, `bad outputRoot ${bad}`)
      strictEq(rootOf(result), 'EnvOut', `非法 outputRoot=${JSON.stringify(bad)} 回落 env`)
      ok(existsSync(absFromRel(workspace, result.reportPath)))
    }
    const badEnv = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: badEnv, env: { DSH_AUTO_CAD_OUTPUT_DIR: 'bad/name' } })
    strictEq(rootOf(env), 'CAD输出', '非法 env 回落默认')
    const badEnv2 = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: badEnv2, env: { DSH_AUTO_CAD_OUTPUT_DIR: 'bad/name' }, outputRoot: '..' })
    strictEq(rootOf(env), 'CAD输出', 'outputRoot 与 env 都非法 → 默认')
    const trimmed = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: trimmed, env: { DSH_AUTO_CAD_OUTPUT_DIR: '  EnvTrim  ' } })
    strictEq(rootOf(env), 'EnvTrim', 'env 按 index.js 先 trim')
    process.env.DSH_AUTO_CAD_OUTPUT_DIR = 'ProcOut'
    const fromProcess = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: fromProcess })
    strictEq(rootOf(env), 'ProcOut', '默认 env=process.env')
    const optOverProcess = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: optOverProcess, env: { DSH_AUTO_CAD_OUTPUT_DIR: 'OptOut' } })
    strictEq(rootOf(env), 'OptOut', 'options.env 覆盖 process.env')
    const emptyEnv = newWorkspace(ctx)
    env = executeProjectTool({ action: 'validate', project: minimal }, { workspaceDir: emptyEnv, env: { DSH_AUTO_CAD_OUTPUT_DIR: '' } })
    strictEq(rootOf(env), 'CAD输出', '空 env 值回落默认')
  } finally {
    if (saved === undefined) delete process.env.DSH_AUTO_CAD_OUTPUT_DIR
    else process.env.DSH_AUTO_CAD_OUTPUT_DIR = saved
  }
})

group('report/确定性、POSIX 相对路径、只读边界：无绝对路径/时间戳、无交付/图纸、无其它目录写入', (ctx) => {
  const workspace = newWorkspace(ctx)
  mkdirSync(path.join(workspace, '交付'))
  writeFileSync(path.join(workspace, '交付', 'keep.txt'), '交付保留')
  mkdirSync(path.join(workspace, 'CAD输出', '其他任务', '交付'), { recursive: true })
  writeFileSync(path.join(workspace, 'CAD输出', '其他任务', '交付', 'other.txt'), '其它任务保留')
  mkdirSync(path.join(workspace, 'src'), { recursive: true })
  const projectText = `${JSON.stringify(makeMinimalProject(), null, 2)}\n`
  writeFileSync(path.join(workspace, 'src', 'project.json'), projectText, 'utf8')
  const before = treeDigest(workspace)
  const env1 = executeProjectTool({ action: 'compile', project: 'src/project.json' }, { workspaceDir: workspace })
  checkSuccessEnvelope(env1, 'paths compile')
  strictEq(env1.ok, true)
  const env2 = executeProjectTool({ action: 'compile', project: 'src/project.json' }, { workspaceDir: workspace })
  eq(env2, env1, '重复运行信封一致')
  const hash12 = env1.projectHash.slice(0, 12)
  const expectedDir = `CAD输出/项目/中间/项目/${hash12}`
  strictEq(env1.reportPath, `${expectedDir}/report.json`)
  strictEq(env1.irPath, `${expectedDir}/ir.json`)
  strictEq(env1.drawPlanPath, `${expectedDir}/draw-plan.json`)
  const texts = []
  for (const rel of [env1.reportPath, env1.irPath, env1.drawPlanPath]) {
    ok(isRelativePosix(rel), `${rel}: 相对 POSIX`)
    ok(!rel.includes('\\') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel), `${rel}: 无盘符/反斜杠/前导斜杠`)
    ok(rel.includes(`/${hash12}/`))
    ok(existsSync(absFromRel(workspace, rel)))
    const text = readFileSync(absFromRel(workspace, rel), 'utf8')
    texts.push(text)
    ok(!text.includes(workspace), `${rel}: 不含工作区绝对路径`)
    ok(!text.includes(workspace.replace(/\\/g, '/')), `${rel}: 不含 POSIX 绝对路径`)
    ok(!text.includes(ctx.root) && !text.includes(os.tmpdir()), `${rel}: 不含临时根路径`)
    ok(!ISO_TIME_RE.test(text), `${rel}: 不含 wall-clock 时间戳`)
    ok(!text.includes('generatedAt') && !text.includes('mtime') && !text.includes('Date.now'), `${rel}: 无时间派生字段`)
  }
  const after = treeDigest(workspace)
  const beforeKeys = Object.keys(before).sort()
  const afterKeys = Object.keys(after).sort()
  const added = afterKeys.filter((key) => !(key in before)).sort()
  eq(added, [`${expectedDir}/draw-plan.json`, `${expectedDir}/ir.json`, `${expectedDir}/report.json`].sort(), '只新增该哈希目录三件')
  for (const key of beforeKeys) strictEq(after[key], before[key], `既有文件未改：${key}`)
  ok(afterKeys.every((key) => !key.toLowerCase().endsWith('.dwg') && !key.toLowerCase().endsWith('.pdf')), '不写图纸/PDF')
  ok(afterKeys.filter((key) => key.startsWith('交付/')).length === beforeKeys.filter((key) => key.startsWith('交付/')).length)
  // validate 成功：只写 report（action=validate），不动 IR/计划；再 compile 字节恢复
  const validateEnv = executeProjectTool({ action: 'validate', project: 'src/project.json' }, { workspaceDir: workspace })
  checkSuccessEnvelope(validateEnv, 'paths validate')
  strictEq(validateEnv.ok, true)
  strictEq(validateEnv.reportPath, env1.reportPath)
  const validateReport = JSON.parse(readFileSync(absFromRel(workspace, validateEnv.reportPath), 'utf8'))
  strictEq(validateReport.action, 'validate')
  ok(!Object.hasOwn(validateReport, 'artifacts'))
  eq(Object.keys(validateReport.counts), ['parts', 'instances', 'views', 'annotations'])
  strictEq(readFileSync(absFromRel(workspace, env1.irPath), 'utf8'), texts[1], 'validate 不改 ir.json')
  strictEq(readFileSync(absFromRel(workspace, env1.drawPlanPath), 'utf8'), texts[2], 'validate 不改 draw-plan.json')
  const env3 = executeProjectTool({ action: 'compile', project: 'src/project.json' }, { workspaceDir: workspace })
  eq(env3, env1)
  strictEq(readFileSync(absFromRel(workspace, env1.reportPath), 'utf8'), texts[0], '再 compile 报告字节恢复')
  strictEq(readFileSync(absFromRel(workspace, env1.irPath), 'utf8'), texts[1])
  strictEq(readFileSync(absFromRel(workspace, env1.drawPlanPath), 'utf8'), texts[2])
  strictEq(readFileSync(path.join(workspace, 'src', 'project.json'), 'utf8'), projectText, '源项目未改')
})

/* ============================================================================
 * 10. fuzz / 畸形输入 / options 编程错误
 * ========================================================================== */
group('fuzz/args：随机+定向畸形输入不抛异常，总返回合法失败/成功信封且预算内', (ctx) => {
  const workspace = newWorkspace(ctx, 'fuzz-args')
  const minimal = makeMinimalProject()
  const full = makeFullProject()
  function makeRng(seed) {
    let state = seed >>> 0
    return () => {
      state ^= state << 13
      state >>>= 0
      state ^= state >>> 17
      state ^= state << 5
      state >>>= 0
      return state / 4294967296
    }
  }
  const rng = makeRng(0x5eed1234)
  const pool = () => {
    const r = rng()
    if (r < 0.1) return undefined
    if (r < 0.16) return null
    if (r < 0.22) return true
    if (r < 0.28) return false
    if (r < 0.34) return 0
    if (r < 0.4) return 42
    if (r < 0.46) return 'validate'
    if (r < 0.52) return 'compile'
    if (r < 0.58) return 'export'
    if (r < 0.64) return 'no/such/file.json'
    if (r < 0.72) return clone(minimal)
    if (r < 0.78) return clone(full)
    if (r < 0.84) return []
    if (r < 0.9) return {}
    if (r < 0.95) return Symbol('v')
    return [1, 'x', { a: 1 }]
  }
  let successes = 0
  const total = 260
  for (let i = 0; i < total; i += 1) {
    let args
    if (rng() < 0.08) {
      args = pool()
    } else {
      args = {}
      if (rng() < 0.9) args.action = pool()
      if (rng() < 0.86) args.project = pool()
      if (rng() < 0.3) args.overrides = rng() < 0.5 ? pool() : { units: rng() < 0.5 ? 'inch' : 'mm' }
      if (rng() < 0.12) args[`extraKey${Math.floor(rng() * 5)}`] = 1
      if (rng() < 0.08) args[Symbol('sym')] = 1
    }
    let env
    try {
      env = executeProjectTool(args, { workspaceDir: workspace })
    } catch (error) {
      throw new Error(`fuzz args 第 ${i} 例抛异常：${error && error.stack}`)
    }
    if (env && env.ok === true) {
      checkSuccessEnvelope(env, `fuzz args ok #${i}`)
      successes += 1
    } else {
      checkFailureEnvelope(env, `fuzz args fail #${i}`)
    }
  }
  ok(successes > 0, '随机池中确有成功样例（并非全部拒绝）')
  const throwingAction = { project: minimal }
  Object.defineProperty(throwingAction, 'action', { get() { throw new Error('boom') }, enumerable: true })
  let env = executeProjectTool(throwingAction, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'throwing action getter')
  strictEq(env.errorCode, 'INVALID_ARGUMENT')
  strictEq(env.errors[0].path, '/action')
  const throwingProject = { action: 'validate' }
  Object.defineProperty(throwingProject, 'project', { get() { throw new Error('boom') }, enumerable: true })
  env = executeProjectTool(throwingProject, { workspaceDir: workspace })
  checkFailureEnvelope(env, 'throwing project getter')
  strictEq(env.errorCode, 'INVALID_ARGUMENT')
  strictEq(env.errors[0].path, '/project')
  const nullProto = Object.create(null)
  nullProto.action = 'validate'
  nullProto.project = minimal
  env = executeProjectTool(nullProto, { workspaceDir: workspace })
  checkSuccessEnvelope(env, 'null-proto args')
  strictEq(env.ok, true)
  const symbolKeyed = { action: 'validate', project: minimal }
  symbolKeyed[Symbol('ignored')] = 1
  env = executeProjectTool(symbolKeyed, { workspaceDir: workspace })
  checkSuccessEnvelope(env, 'symbol key ignored')
  strictEq(env.ok, true)
  const getterArgs = {}
  Object.defineProperty(getterArgs, 'action', { get() { return 'validate' }, enumerable: true })
  Object.defineProperty(getterArgs, 'project', { get() { return minimal }, enumerable: true })
  env = executeProjectTool(getterArgs, { workspaceDir: workspace })
  checkSuccessEnvelope(env, 'getter args')
  strictEq(env.ok, true)
})

group('fuzz/畸形项目：projectToIR/compileProject 不抛普通异常；失败只回三字段；非法 registeredAdapters 安全', () => {
  const circular = makeMinimalProject()
  circular.self = circular
  const values = [
    null, undefined, 0, 1, '', 'text', true, false, [], {}, [1, 2], { schema: 1 }, { schema: 'drawing-project/1' },
    { views: {} }, { views: [null, 1, 'x'] },
    {
      views: [{ id: 'view:a', instanceRefs: ['x', null] }],
      partDefinitions: [{ id: 'part:p', type: 'customProfile', parameters: { outer: 'bad', holes: 7 } }],
      instances: [{ id: 'inst:i', partRef: 'part:p', position: 'bad' }],
    },
    JSON.parse('{"__proto__":{"x":1}}'),
    { annotations: 'bad' }, { annotations: [null, 1, 'x', {}] },
    {
      partDefinitions: [{ id: 'part:p', type: 'shaft', parameters: { segments: [null, { diameterMm: 1e999, lengthMm: 1 }] } }],
      instances: [{ id: 'inst:i', partRef: 'part:p', position: [0, 0], rotationDeg: 0, quantity: 1 }],
      views: [{ id: 'view:a', kind: 'front', instanceRefs: ['inst:i'], origin: [0, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 } }],
    },
    circular,
    {
      views: Array.from({ length: 3 }, (_, i) => ({ id: `view:v-${i}`, instanceRefs: ['inst:i'], origin: [NaN, 0], rotationDeg: 0, scale: { numerator: 1, denominator: 1 } })),
      instances: [{ id: 'inst:i', partRef: 'part:p', position: [0, 0], rotationDeg: 0, quantity: 1 }],
      partDefinitions: [{ id: 'part:p', type: 'customProfile', parameters: { outer: [[0, 0], [1, 0], [1, 1]], holes: [] } }],
    },
  ]
  for (let i = 0; i < values.length; i += 1) {
    let ir
    try {
      ir = projectToIR(values[i])
    } catch (error) {
      throw new Error(`projectToIR 畸形 #${i} 抛异常：${error && error.stack}`)
    }
    ok(ir !== null && typeof ir === 'object' && !Array.isArray(ir), `projectToIR #${i} 返回对象`)
    strictEq(ir.schema, 'drawing-ir/1')
    strictEq(ir.specVersion, '1.0')
    strictEq(ir.units, 'mm')
    ok(Array.isArray(ir.elements) && Array.isArray(ir.annotations), `projectToIR #${i} elements/annotations 数组`)
    let compiled
    try {
      compiled = compileProject(values[i])
    } catch (error) {
      throw new Error(`compileProject 畸形 #${i} 抛异常：${error && error.stack}`)
    }
    ok(compiled !== null && typeof compiled === 'object' && !Array.isArray(compiled))
    if (compiled.ok === true) {
      for (const key of ['ir', 'plan', 'irJson', 'drawPlanJson']) ok(Object.hasOwn(compiled, key))
    } else {
      ok(compiled.ok === false, `畸形 #${i}: ok=false`)
      ok(Number.isInteger(compiled.errorCount) && compiled.errorCount >= 1, `畸形 #${i}: errorCount`)
      ok(Array.isArray(compiled.errors) && compiled.errors.length === compiled.errorCount, `畸形 #${i}: errors 全量`)
      for (const error of compiled.errors) checkErrorShape(error, `malformed #${i}`)
      eq(Object.keys(compiled).sort(), ['errorCount', 'errors', 'ok'], `畸形 #${i}: 失败只三字段`)
    }
  }
  const ext = makeExternalProject('x-demo.widget', { outer: [[0, 0], [3, 0], [3, 3], [0, 3]] })
  for (const options of [undefined, null, 'x', 123, {}, { registeredAdapters: 'x-demo.widget' }, { registeredAdapters: [1, 2] }, { registeredAdapters: {} }, { registeredAdapters: () => {} }]) {
    let result
    try {
      result = compileProject(ext, options)
    } catch (error) {
      throw new Error(`compileProject options=${String(options)} 抛异常：${error && error.message}`)
    }
    ok(result.ok === false && result.errors[0].code === 'UNKNOWN_PART_TYPE', `非法/缺省 registeredAdapters 视同 []（${String(options)}）`)
  }
  ok(compileProject(ext, { registeredAdapters: [null, 'x-demo.widget', 3] }).ok === true, '数组内字符串项被保留、非字符串被忽略')
})

group('options/workspaceDir 缺失或非法 → TypeError（唯一允许的抛错）；合法 options 下畸形 args 仍返回失败信封', () => {
  throwsTypeError(() => executeProjectTool({}, undefined), 'undefined options')
  throwsTypeError(() => executeProjectTool({}, null), 'null options')
  throwsTypeError(() => executeProjectTool({}, {}), 'missing workspaceDir')
  throwsTypeError(() => executeProjectTool({}, { workspaceDir: '' }), 'empty workspaceDir')
  throwsTypeError(() => executeProjectTool({}, { workspaceDir: 'relative/dir' }), 'relative workspaceDir')
  throwsTypeError(() => executeProjectTool({}, { workspaceDir: 123 }), 'number workspaceDir')
  throwsTypeError(() => executeProjectTool({}, { workspaceDir: new URL('file:///C:/') }), 'URL workspaceDir')
  throwsTypeError(() => executeProjectTool({}, { workspaceDir: ['C:\\tmp'] }), 'array workspaceDir')
  throwsTypeError(() => executeProjectTool({}, []), 'array options')
  const env = executeProjectTool(null, { workspaceDir: path.resolve(os.tmpdir()) })
  checkFailureEnvelope(env, 'bad args with valid options')
  strictEq(env.errorCode, 'INVALID_ARGUMENT')
})

/* ============================================================================
 * 运行器
 * ========================================================================== */
async function main() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-cad-project-tool-'))
  const ctx = { root, counter: 0 }
  const startedAt = Date.now()
  const failures = []
  let passed = 0
  try {
    for (const entry of groups) {
      const groupStart = Date.now()
      try {
        await entry.fn(ctx)
        passed += 1
        console.log(`ok - ${entry.name} (${Date.now() - groupStart} ms)`)
      } catch (error) {
        failures.push(entry.name)
        const detail = error && error.stack ? error.stack : String(error)
        console.log(`FAIL - ${entry.name}: ${detail}`)
      }
    }
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* temp cleanup best effort */ }
  }
  console.log(`DRAWING PROJECT TOOL ELAPSED_MS: ${Date.now() - startedAt}`)
  console.log(`DRAWING PROJECT TOOL ASSERTIONS: ${assertionCount}`)
  if (failures.length > 0) console.log(`DRAWING PROJECT TOOL FAILED GROUPS: ${JSON.stringify(failures)}`)
  console.log(`DRAWING PROJECT TOOL: ${passed}/${groups.length}`)
  process.exitCode = passed === groups.length && failures.length === 0 ? 0 : 1
}

await main()
