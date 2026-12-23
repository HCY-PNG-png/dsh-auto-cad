/**
 * v0.52.0-08 零件/组件适配器协议（part-adapter-protocol/1）唯一公开入口。
 *
 * 纯 ESM、零第三方依赖、纯函数：不读盘、不写盘、不联网、不启动 AutoCAD/worker，
 * 不依赖时间/随机数/全局可变状态。范围：适配器注册表、能力声明/协商、参数合同
 * 调用与问题映射、二维贡献校验、drawing-ir/1 确定性构造。
 *
 * 不是工作图引擎：内建适配器只复现 v0.52 基线结构投影能力面（显式局部几何 +
 * 唯一放置变换，不做真实剖切/遮挡/剖面线/工作图合成）；不提供内置零件库。
 * 示例适配器 x-demo.widget 不在默认注册表，也不从此入口重导出。
 *
 * 公开导出（名称冻结，只从此入口公开）：
 * 常量 ADAPTER_PROTOCOL_SCHEMA / ADAPTER_PROTOCOL_VERSION / BUILTIN_ADAPTER_TYPES /
 *      ADAPTER_VIEW_KINDS / ADAPTER_SECTION_KINDS / ADAPTER_MATERIAL_SURFACES /
 *      ADAPTER_DEFINITION_FIELDS / ADAPTER_ERROR_CODES；
 * 函数 createAdapterRegistry / isAdapterRegistry / registerAdapter / hasAdapter /
 *      getAdapter / listAdapters / declaredCapabilitiesOf / requiredAdapterCapabilities /
 *      checkAdapterCapabilities / validateProjectAdapters / invokeAdapter / buildAdapterIR。
 */
export {
  ADAPTER_PROTOCOL_SCHEMA,
  ADAPTER_PROTOCOL_VERSION,
  BUILTIN_ADAPTER_TYPES,
  ADAPTER_VIEW_KINDS,
  ADAPTER_SECTION_KINDS,
  ADAPTER_MATERIAL_SURFACES,
  ADAPTER_DEFINITION_FIELDS,
  ADAPTER_ERROR_CODES,
} from './constants.js'

export {
  createAdapterRegistry,
  isAdapterRegistry,
  registerAdapter,
  hasAdapter,
  getAdapter,
  listAdapters,
} from './registry.js'

export {
  declaredCapabilitiesOf,
  requiredAdapterCapabilities,
  checkAdapterCapabilities,
} from './capabilities.js'

export { validateProjectAdapters } from './protocol.js'
export { invokeAdapter } from './contribution.js'
export { buildAdapterIR } from './ir-builder.js'
