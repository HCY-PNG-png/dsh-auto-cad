/**
 * v0.52.0-11 视图与剖切描述（view-description/1）公开入口。
 *
 * 纯 ESM、零第三方依赖、纯函数：不读盘、不写盘、不联网、不启动任何外部进程，
 * 不依赖时间/随机数/全局可变状态。只从此入口公开；内部文件可自由重组但导出名冻结。
 * 范围：坐标变换/比例、视图组合校验、可见件声明校验、确定性描述与序列化、
 * 通用合成适配器能力词汇与协商；不实现 v0.54 的投影/遮挡/剖面线合成。
 */
export {
  VIEW_DESCRIPTION_SCHEMA_ID,
  VIEW_DESCRIPTION_SPEC_VERSION,
  VIEW_DESCRIPTION_UNITS,
  VIEW_KINDS,
  SECTION_KINDS,
  ALIGNMENT_MODES,
  HALF_SIDES,
  VISIBLE_PART_FIELDS,
  VIEW_LIMITS,
  COMPOSITION_CAPABILITY_TOKENS,
  VIEW_ERROR_CODES,
} from './constants.js'

export { ViewError } from './errors.js'

export {
  modelToView,
  viewToModel,
  localToModel,
  modelToLocal,
  localToView,
  viewToLocal,
  toIRPlacement,
} from './transforms.js'

export { validateViewCombinations } from './combinations.js'
export { validateVisibleDeclarations } from './declarations.js'
export { buildViewDescription } from './description.js'
export { serializeViewDescription } from './serialize.js'

export {
  compositionCapabilitiesFor,
  checkCompositionCapabilities,
  requireCompositionCapabilities,
} from './adapters.js'
