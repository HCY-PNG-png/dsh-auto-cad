/**
 * v0.52.0-09 · 二维 Drawing IR v1 与确定性输出适配（公开入口）。
 *
 * 纯 ESM、零第三方依赖、纯函数：不启动 AutoCAD/worker、不联网、不写盘、不读证据目录。
 * 公开 API 与冻结字段见同目录 README.md 与任务卡；名称稳定，不得改名。
 *
 * - 构造：createIRElement / createIR（不校验、不补默认值，只深拷贝）
 * - 校验：validateIR（全量错误、-04 §8.2 排序去重、五字段）
 * - 转换：convertToDrawPlan（cad-draw-plan/1，批次/步骤/$ref，fail-closed）
 * - 序列化：serializeIR / serializeDrawPlan（-07 canonicalStringify 口径，16 MiB 配额）
 */
export {
  IR_SCHEMA_ID,
  IR_SPEC_VERSION,
  IR_UNITS,
  IR_ELEMENT_TYPES,
  IR_SYMBOL_KINDS,
  IR_LIMITS,
} from './constants.js'

export { createIRElement, createIR } from './construct.js'
export { validateIR } from './validate.js'
export { convertToDrawPlan } from './plan.js'
export { serializeIR, serializeDrawPlan } from './serialize.js'
