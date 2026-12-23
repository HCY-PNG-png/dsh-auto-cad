/**
 * 示例/测试适配器 x-demo.widget（未内置；不进入 createAdapterRegistry() 默认内容，
 * 也不从 lib/adapters/index.js 重导出）。
 *
 * 仅用于协议与接入验证：只声明 front 视图；参数合同
 *   { outer: [[x,y],…≥3 有限点], mountingHoles: [[x,y],…可为空], finish: 非空字符串 }
 * （未知键拒绝；全部问题一次返回；不抛异常、不补默认值）。
 * 贡献只由 outer 派生一条闭合 polyline；不猜孔半径/不生成孔圆/不用 finish 造几何。
 * 它不是完整内置零件库，也不代表 work-drawing 承诺。
 */

export const DEMO_WIDGET_TYPE = 'x-demo.widget'

const PARAMETER_KEYS = Object.freeze(['outer', 'mountingHoles', 'finish'])
const POINT_COMPONENTS = 2
const MIN_OUTER_POINTS = 3

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function escapePointerSegment(segment) {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1')
}

function isPointTypeOk(value) {
  return Array.isArray(value) && value.length === POINT_COMPONENTS
    && typeof value[0] === 'number' && typeof value[1] === 'number'
}

function isPointFinite(value) {
  return Number.isFinite(value[0]) && Number.isFinite(value[1])
}

/** 每次返回全新描述符；两个函数均为纯函数且不共享可变状态。 */
export function createDemoWidgetAdapter() {
  function validateParameters(parameters) {
    if (!isPlainObject(parameters)) {
      return [{
        code: 'INVALID_FIELD_TYPE',
        path: '',
        message: 'parameters 必须为普通对象（形如 {outer, mountingHoles, finish}）。',
        hint: '为 x-demo.widget 显式给出 outer、mountingHoles、finish 三个参数；适配器不补默认值。',
      }]
    }
    const issues = []
    for (const key of Object.keys(parameters)) {
      if (!PARAMETER_KEYS.includes(key)) {
        issues.push({
          code: 'UNKNOWN_FIELD',
          path: `/${escapePointerSegment(key)}`,
          message: `未知参数键 ${JSON.stringify(key)}：x-demo.widget 的 parameters 是封闭合同。`,
          hint: '删除该键；x-demo.widget 只接受 outer、mountingHoles、finish，未知键不会被当作注释或扩展。',
        })
      }
    }
    if (!hasOwn(parameters, 'outer') || parameters.outer === null) {
      issues.push({
        code: 'DRAWING_DATA_INCOMPLETE',
        path: '/outer',
        message: '缺少必填参数 outer（至少三个有限二元点的外轮廓点列）。',
        hint: '显式给出 outer: [[x,y],…]，至少 3 个有限点；轮廓首尾隐式闭合，不得省略或使用占位值。',
      })
    } else if (!Array.isArray(parameters.outer)) {
      issues.push({
        code: 'INVALID_FIELD_TYPE',
        path: '/outer',
        message: 'outer 必须是点数组 [[x,y],…]。',
        hint: '把 outer 改为至少 3 个有限二元点的数组。',
      })
    } else if (parameters.outer.length < MIN_OUTER_POINTS) {
      issues.push({
        code: 'INVALID_FIELD_VALUE',
        path: '/outer',
        message: `outer 至少需要 ${MIN_OUTER_POINTS} 个点，实际 ${parameters.outer.length} 个。`,
        hint: '为外轮廓显式给出至少 3 个顶点；适配器不猜点、不补点。',
      })
    } else {
      for (let i = 0; i < parameters.outer.length; i += 1) {
        const point = parameters.outer[i]
        if (!isPointTypeOk(point)) {
          issues.push({
            code: 'INVALID_FIELD_TYPE',
            path: `/outer/${i}`,
            message: `outer[${i}] 必须是恰含两个 number 的 [x,y] 点。`,
            hint: '把该元素改为 [x,y]，两个分量均为 number（单位 mm）。',
          })
        } else if (!isPointFinite(point)) {
          issues.push({
            code: 'INVALID_FIELD_VALUE',
            path: `/outer/${i}`,
            message: `outer[${i}] 的坐标必须是有限数（不接受 NaN/Infinity）。`,
            hint: '把该点两个分量改为有限 number；不得用非有限数占位。',
          })
        }
      }
    }
    if (!hasOwn(parameters, 'mountingHoles') || parameters.mountingHoles === null) {
      issues.push({
        code: 'DRAWING_DATA_INCOMPLETE',
        path: '/mountingHoles',
        message: '缺少必填参数 mountingHoles（安装孔中心点数组，可为空数组）。',
        hint: '显式给出 mountingHoles: [] 表示无孔，或 [[x,y],…] 列出全部孔心；缺失不等于无孔。',
      })
    } else if (!Array.isArray(parameters.mountingHoles)) {
      issues.push({
        code: 'INVALID_FIELD_TYPE',
        path: '/mountingHoles',
        message: 'mountingHoles 必须是点数组（每项为有限二元点；可为 []）。',
        hint: '把 mountingHoles 改为 [[x,y],…]；无孔时显式给出 []。',
      })
    } else {
      for (let i = 0; i < parameters.mountingHoles.length; i += 1) {
        const point = parameters.mountingHoles[i]
        if (!isPointTypeOk(point)) {
          issues.push({
            code: 'INVALID_FIELD_TYPE',
            path: `/mountingHoles/${i}`,
            message: `mountingHoles[${i}] 必须是恰含两个 number 的 [x,y] 点。`,
            hint: '把该元素改为 [x,y]，两个分量均为 number（单位 mm）。',
          })
        } else if (!isPointFinite(point)) {
          issues.push({
            code: 'INVALID_FIELD_VALUE',
            path: `/mountingHoles/${i}`,
            message: `mountingHoles[${i}] 的坐标必须是有限数（不接受 NaN/Infinity）。`,
            hint: '把该点两个分量改为有限 number；不得用非有限数占位。',
          })
        }
      }
    }
    if (!hasOwn(parameters, 'finish') || parameters.finish === null) {
      issues.push({
        code: 'DRAWING_DATA_INCOMPLETE',
        path: '/finish',
        message: '缺少必填参数 finish（非空表面处理字符串）。',
        hint: '显式给出 finish 为非空字符串（例如已确认的表面处理代号）；不得省略或留空。',
      })
    } else if (typeof parameters.finish !== 'string') {
      issues.push({
        code: 'INVALID_FIELD_TYPE',
        path: '/finish',
        message: 'finish 必须是字符串。',
        hint: '把 finish 改为非空字符串；不得用 null/数值/对象占位。',
      })
    } else if (parameters.finish.trim().length === 0) {
      issues.push({
        code: 'INVALID_FIELD_VALUE',
        path: '/finish',
        message: 'finish 必须是非空字符串（不能是空串或纯空白）。',
        hint: '给出已确认的非空表面处理字符串；适配器不补默认表面处理。',
      })
    }
    return issues
  }

  function buildContribution(input) {
    const part = input !== null && typeof input === 'object' ? input.part : undefined
    const parameters = part !== null && typeof part === 'object' ? part.parameters : undefined
    if (!isPlainObject(parameters) || !Array.isArray(parameters.outer) || parameters.outer.length < MIN_OUTER_POINTS) {
      throw new Error('x-demo.widget 的 parameters.outer 至少需要 3 个点')
    }
    const points = parameters.outer.map((point, index) => {
      if (!isPointTypeOk(point) || !isPointFinite(point)) {
        throw new Error(`x-demo.widget 的 outer[${index}] 不是有限二元点`)
      }
      return [point[0], point[1]]
    })
    // 仅由 outer 派生一条闭合 polyline：不猜孔半径、不生成孔圆、不使用 finish 造几何。
    return { geometries: [{ kind: 'polyline', points, closed: true }] }
  }

  return {
    type: DEMO_WIDGET_TYPE,
    name: '演示适配器（x-demo.widget）',
    description: '未内置的示例/测试适配器：仅声明 front 视图与三种可见面词，只按 outer 生成闭合 polyline；用于协议与接入验证，不代表完整内置零件库或工作图承诺。',
    compatibleVersions: ['1.0'],
    supportsViews: ['front'],
    supportsSections: [],
    materialSurfaces: ['outer', 'materialFaces', 'hidden'],
    validateParameters,
    buildContribution,
  }
}
