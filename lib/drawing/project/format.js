/**
 * 模型面信封渲染：与宿主既有 renderResult 同口径的 2 空格 pretty JSON。
 * 不做 12,000 裁剪；预算由本目录的信封构造负责。
 */

/**
 * @param {unknown} envelope
 * @returns {string}
 */
export function renderProjectEnvelope(envelope) {
  return JSON.stringify(envelope, null, 2)
}
