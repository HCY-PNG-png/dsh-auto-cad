/**
 * 随包冻结的 DrawingProject v1 JSON Schema（逐字节副本）。
 * 模块加载时读取随包 JSON，深冻结后导出；不依赖任何外部路径。
 */
import { readFileSync } from 'node:fs'

const SCHEMA_URL = new URL('./schema/drawing-project-v1.schema.json', import.meta.url)

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** 冻结 schema 的对象形态（与随包 drawing-project-v1.schema.json 深等、只读）。 */
export const DRAWING_PROJECT_SCHEMA = deepFreeze(JSON.parse(readFileSync(SCHEMA_URL, 'utf8')))

/** 随包 schema 文本的 SHA-256（小写 64 位 hex），供使用方核对。 */
export const DRAWING_SCHEMA_SHA256 = '947c62760d51b6f75c3d7e6c5002b6dbcf4c23104cdee150f998efe3277a4cb9'
