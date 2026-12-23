/**
 * v0.52.0-10 通用二维几何内核（纯 ESM、零第三方依赖、纯函数）。
 *
 * 公开导出（任务卡 §4 冻结表面）：
 *   常量/类      GEOMETRY_LIMITS、GEOMETRY_ERROR_CODES、GeometryError
 *   轮廓/区域    normalizeContour、normalizeRegion、classifyLoops
 *   布尔/裁剪    unionPolygons、intersectPolygons、differencePolygons、clipPolygons
 *   偏移         offsetPolygon
 *   曲线/提取    intersectCurves、extractContours
 *   复用桥接     transformContour、gearContour
 * 详细范围/错误码/路径/容差/算法/性能见同目录 README.md。
 * 本模块不启动 AutoCAD/worker、不联网、不写盘，也不依赖 lib/drawing。
 */
export {
  GEOMETRY_LIMITS,
  GEOMETRY_ERROR_CODES,
} from './constants.js'
export { GeometryError } from './errors.js'

export { normalizeContour } from './ring.js'
export { normalizeRegion, classifyLoops } from './region.js'
export {
  unionPolygons,
  intersectPolygons,
  differencePolygons,
  clipPolygons,
} from './boolean.js'
export { offsetPolygon } from './offset.js'
export { intersectCurves } from './curves.js'
export { extractContours } from './extract.js'
export { transformContour, gearContour } from './bridge.js'
