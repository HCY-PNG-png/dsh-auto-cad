/**
 * `validateIR(ir)`：纯函数校验 Drawing IR v1 文档。
 *
 * 返回 `{ ok, errorCount, errors }`：`ok === (errors.length === 0)`；
 * `errors` 全量、已按 ADR-0520-04 §8.2（JSON Pointer 段序 → code → objectId → message → hint）
 * 排序并按五字段去重；每条错误五字段 `{code, path, objectId?, message, hint}`。
 *
 * 不抛业务错误（根不是对象也返回 INVALID_FIELD_TYPE @ "" 的结果），不修改入参，
 * 不写盘、不联网、不启动 AutoCAD/worker。
 */
import {
  IR_DOCUMENT_FIELDS,
  IR_SCHEMA_ID,
  IR_SPEC_VERSION,
  IR_UNITS,
  IR_LIMITS,
} from './constants.js'
import { isRecord, isValidEntityId } from '../util.js'
import { pointerChild } from '../pointer.js'
import { sortErrors } from '../errors.js'
import { makeError } from './errors.js'
import { validateElements } from './validate-elements.js'
import { validateAnnotations } from './validate-annotations.js'

const ROOT_FIELDS = new Set(IR_DOCUMENT_FIELDS)
const hasOwn = (obj, key) => Object.hasOwn(obj, key)

const INCOMPLETE_HINT = 'IR 文档必须显式给出 schema/specVersion/units/elements/annotations；不得留空或依赖默认值。'

/**
 * 校验整份 Drawing IR v1。
 * @param {unknown} ir 任意可解析的 IR 形状输入
 * @returns {{ ok: boolean, errorCount: number, errors: object[] }}
 */
export function validateIR(ir) {
  const errors = []
  const add = (code, path, objectId, reason, hint) => {
    errors.push(makeError(code, path, objectId, reason, hint))
  }
  const finish = () => {
    const sorted = sortErrors(errors)
    return { ok: sorted.length === 0, errorCount: sorted.length, errors: sorted }
  }

  if (!isRecord(ir)) {
    add('INVALID_FIELD_TYPE', '', undefined, 'IR 文档根必须是 JSON 对象', 'drawing-ir/1 的顶层必须是对象；null、数组与标量都不是合法 IR 文档。')
    return finish()
  }

  /* ---------- 根对象封闭 ---------- */
  for (const key of Object.keys(ir)) {
    if (!ROOT_FIELDS.has(key)) {
      add('UNKNOWN_FIELD', pointerChild('', key), undefined, `未知字段 ${key}：IR 文档根是封闭的`, 'drawing-ir/1 根只接受 schema、specVersion、units、elements、annotations 五个字段；请删除未知字段。')
    }
  }

  /* ---------- 版本/单位 ---------- */
  {
    const checks = [
      ['schema', IR_SCHEMA_ID, 'UNSUPPORTED_SCHEMA_VERSION'],
      ['specVersion', IR_SPEC_VERSION, 'UNSUPPORTED_SPEC_VERSION'],
      ['units', IR_UNITS, 'INVALID_UNIT'],
    ]
    for (const [key, expected, wrongCode] of checks) {
      const path = pointerChild('', key)
      if (!hasOwn(ir, key) || ir[key] === undefined || ir[key] === null) {
        add('DRAWING_DATA_INCOMPLETE', path, undefined, `缺少必填字段：${key}`, INCOMPLETE_HINT)
      } else if (typeof ir[key] !== 'string') {
        add('INVALID_FIELD_TYPE', path, undefined, `${key} 需要字符串`, `应为 "${expected}"。`)
      } else if (ir[key] !== expected) {
        add(wrongCode, path, undefined, `不支持的 ${key}：${JSON.stringify(ir[key])}`, `本实现只接受 ${key}="${expected}"；不得静默按其它版本或单位解释。`)
      }
    }
  }

  /* ---------- annotations：先收集合法 ann ID 供 owner 回溯，再在下方逐项校验 ---------- */
  const annotationIds = new Set()
  if (Array.isArray(ir.annotations)) {
    for (const annotation of ir.annotations) {
      if (isRecord(annotation) && isValidEntityId(annotation.id, 'ann')) annotationIds.add(annotation.id)
    }
  }

  /* ---------- elements ---------- */
  if (!hasOwn(ir, 'elements') || ir.elements === undefined || ir.elements === null) {
    add('DRAWING_DATA_INCOMPLETE', '/elements', undefined, '缺少必填字段：elements', INCOMPLETE_HINT)
  } else if (!Array.isArray(ir.elements)) {
    add('INVALID_FIELD_TYPE', '/elements', undefined, 'elements 需要数组', 'elements 必须为元素数组；未请求任何元素时显式给出 []。')
  } else if (ir.elements.length > IR_LIMITS.elements) {
    // 配额越界：只报这 1 条，不继续元素检查（也不产生任何部分结果）。
    add('INVALID_FIELD_VALUE', '/elements', undefined,
      `elements 数量 ${ir.elements.length} 超过元素上限 ${IR_LIMITS.elements}`,
      `请把单张图纸的 IR 元素缩减到不超过 ${IR_LIMITS.elements} 个；不得截断、取整或静默丢弃元素。`)
  } else {
    validateElements(ir.elements, annotationIds, add)
  }

  /* ---------- annotations ---------- */
  if (!hasOwn(ir, 'annotations') || ir.annotations === undefined || ir.annotations === null) {
    add('DRAWING_DATA_INCOMPLETE', '/annotations', undefined, '缺少必填字段：annotations', INCOMPLETE_HINT)
  } else if (!Array.isArray(ir.annotations)) {
    add('INVALID_FIELD_TYPE', '/annotations', undefined, 'annotations 需要数组', 'annotations 必须为标注数组；未请求任何标注时显式给出 []。')
  } else {
    validateAnnotations(ir.annotations, add)
  }

  return finish()
}
