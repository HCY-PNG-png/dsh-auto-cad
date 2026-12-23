/**
 * cad_project 宿主纯函数入口（v0.52.0-12）的冻结常量。
 *
 * 纯数据模块：不读盘、不联网、不启动 AutoCAD/worker。
 * 公开常量（PROJECT_TOOL_NAME / PROJECT_ACTIONS / PROJECT_REPORT_SCHEMA / PROJECT_LIMITS）
 * 的名称与值由工作包合同冻结，不得改名或改值。
 */

/** 工具名（仅导出；工具注册由宿主 W0 薄接线完成，本目录不注册任何工具）。 */
export const PROJECT_TOOL_NAME = 'cad_project'

/** v0.52.0 的动作枚举（深冻结；build/check/redraw 只是保留名，不属于本版本）。 */
export const PROJECT_ACTIONS = Object.freeze(['validate', 'compile'])

/** 报告文件的 schema 标识。 */
export const PROJECT_REPORT_SCHEMA = 'cad-project-report/1'

/** 预算/上限（键名固定；数值与冻结合同一致）。 */
export const PROJECT_LIMITS = Object.freeze({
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
})

/** 报告目录的固定段（位于 <outputRoot>/<taskSlug>/ 之下）。 */
export const PROJECT_DIR_SEGMENTS = Object.freeze(['中间', '项目'])

/** 报告/IR/计划文件名（工件名，不随参数变化）。 */
export const PROJECT_ARTIFACT_FILES = Object.freeze({
  report: 'report.json',
  ir: 'ir.json',
  drawPlan: 'draw-plan.json',
})

/** 摘要截断使用的单字符省略号（U+2026）。 */
export const ERROR_ELLIPSIS = '\u2026'
