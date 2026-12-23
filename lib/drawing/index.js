/**
 * DrawingProject v1 数据合同（ADR-0520-04）公开入口。
 *
 * 纯 ESM、零第三方依赖、纯函数：不启动 AutoCAD/worker、不联网、不写盘。
 * 只负责数据层的规范化、稳定序列化/哈希、合同校验与错误排序；
 * 同时重导出 v0.52.0-09 的二维 Drawing IR 纯函数子模块（./ir/index.js）：
 * 其公开 API、冻结字段与输出计划契约见 ./ir/README.md。
 * 并重导出 v0.52.0-12 的 cad_project 宿主纯函数子模块（./project/index.js）：
 * 其公开 API（projectToIR/compileProject/executeProjectTool/renderProjectEnvelope 与常量）、
 * 宿主信封/报告/截断/预算/基线投影口径见 ./project/README.md；该子模块本身不注册工具，
 * 由根 index.js 的 W0 薄接线调用（工具目录 40、core 18）。
 * 数据层本身仍不包含几何、工作图、自动标注/BOM 生成、UI 或旧 cad_part 默认值逻辑。
 *
 * 稳定导出见 README.md 与工作包合同。
 */
export {
  DRAWING_SCHEMA_ID,
  DRAWING_SPEC_VERSION,
  DRAWING_UNITS,
  DRAWING_ERROR_CODES,
  DRAWING_LIMITS,
  DRAWING_ROOT_FIELDS,
  DRAWING_BUILTIN_PART_TYPES,
  DRAWING_PLACEHOLDER_TOKENS,
} from './constants.js'

export { DRAWING_PROJECT_SCHEMA, DRAWING_SCHEMA_SHA256 } from './schema.js'

export {
  normalizeProject,
  normalizeSemantics,
  normalizeRotationDegrees,
  cloneRawValue,
  canonicalStringify,
  serializeProject,
  parseProject,
  projectHash,
} from './normalize.js'

export { sortErrors } from './errors.js'
export { comparePointers, pointerTokens, escapePointerSegment } from './pointer.js'

export { validateProject } from './validate.js'

// v0.52.0-09：二维 Drawing IR v1 校验 / 确定性 draw-plan / 规范序列化。
// 只重导出纯函数子模块；不启动 AutoCAD/worker、不写盘，数据层既有导出保持不变。
export * from './ir/index.js'

// v0.52.0-12：cad_project 宿主侧纯函数实现（基线投影/编译/信封/报告/截断/预算）。
// 这是库导出，不是工具注册；根 index.js 的 W0 薄接线已调用 executeProjectTool 并注册 cad_project。
export * from './project/index.js'
