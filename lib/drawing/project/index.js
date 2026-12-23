/**
 * v0.52.0-12 · cad_project 的宿主侧纯函数实现（稳定公开入口）。
 *
 * 纯 ESM、零第三方依赖、无新依赖：不启动 AutoCAD/worker、不调 COM/LLM、不联网。
 * 本目录只提供纯函数与本地报告读写；**不注册工具**（工具注册与 `lib/drawing/index.js`
 * 重导出由 W0 薄接线 / lead 集成完成）。
 *
 * 公开 API（名称固定，见同目录 README.md 与工作包合同）：
 * - PROJECT_TOOL_NAME / PROJECT_ACTIONS / PROJECT_REPORT_SCHEMA / PROJECT_LIMITS
 * - projectToIR(project)
 * - compileProject(project, options?)
 * - executeProjectTool(args, options?)
 * - renderProjectEnvelope(envelope)
 */
export {
  PROJECT_TOOL_NAME,
  PROJECT_ACTIONS,
  PROJECT_REPORT_SCHEMA,
  PROJECT_LIMITS,
} from './constants.js'

export { projectToIR } from './projection.js'
export { compileProject } from './compile.js'
export { executeProjectTool } from './host.js'
export { renderProjectEnvelope } from './format.js'
