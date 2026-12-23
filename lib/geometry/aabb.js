/**
 * 静态 AABB 树（内部工具）：给边/点的包围盒范围查询用，避免 20,000 边两两暴力比较。
 * 扁平节点 + 递归查询（无每查询的临时数组/闭包分配，降低 20k 规模下的 GC/RSS 压力）。
 * 纯函数式构建，查询不会修改树或回调入参；排序规则确定（确定性输出）。
 */

const LEAF_SIZE = 8

/**
 * @param {Array<any>} items
 * @param {(item:any)=>[number,number,number,number]} getBox [minX,minY,maxX,maxY]
 * @returns {{entries:Array, root:object|null}}
 */
export function buildAabbTree(items, getBox) {
  const entries = new Array(items.length)
  for (let i = 0; i < items.length; i += 1) {
    const box = getBox(items[i])
    entries[i] = {
      item: items[i],
      minX: box[0],
      minY: box[1],
      maxX: box[2],
      maxY: box[3],
      idx: i,
    }
  }
  const root = entries.length > 0 ? buildNode(entries, 0, entries.length) : null
  return { entries, root }
}

function buildNode(entries, start, end) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = start; i < end; i += 1) {
    const e = entries[i]
    if (e.minX < minX) minX = e.minX
    if (e.minY < minY) minY = e.minY
    if (e.maxX > maxX) maxX = e.maxX
    if (e.maxY > maxY) maxY = e.maxY
  }
  const count = end - start
  if (count <= LEAF_SIZE) {
    return { minX, minY, maxX, maxY, start, end, left: null, right: null }
  }
  const spanX = maxX - minX
  const spanY = maxY - minY
  const axisX = spanX >= spanY
  // 仅对该子范围排序（复制引用再写回），保持确定性。
  const slice = entries.slice(start, end)
  slice.sort((a, b) => {
    const ca = axisX ? a.minX + a.maxX : a.minY + a.maxY
    const cb = axisX ? b.minX + b.maxX : b.minY + b.maxY
    if (ca !== cb) return ca - cb
    if (a.minX !== b.minX) return a.minX - b.minX
    if (a.minY !== b.minY) return a.minY - b.minY
    return a.idx - b.idx
  })
  for (let i = 0; i < count; i += 1) entries[start + i] = slice[i]
  const mid = start + (count >> 1)
  const left = buildNode(entries, start, mid)
  const right = buildNode(entries, mid, end)
  return { minX, minY, maxX, maxY, start: -1, end: -1, left, right }
}

function walkNode(node, entries, minX, minY, maxX, maxY, visit) {
  if (node.maxX < minX || node.minX > maxX || node.maxY < minY || node.minY > maxY) return false
  if (node.left === null) {
    for (let i = node.start; i < node.end; i += 1) {
      const e = entries[i]
      if (e.maxX < minX || e.minX > maxX || e.maxY < minY || e.minY > maxY) continue
      if (visit(e.item, e) === true) return true
    }
    return false
  }
  if (walkNode(node.left, entries, minX, minY, maxX, maxY, visit)) return true
  return walkNode(node.right, entries, minX, minY, maxX, maxY, visit)
}

/**
 * 查询与 [minX,minY,maxX,maxY] 相交的条目；visit(item, entry) 返回 true 可提前结束查询。
 * 返回 true 表示被回调提前终止。
 */
export function queryAabb(tree, minX, minY, maxX, maxY, visit) {
  if (!tree || !tree.root) return false
  return walkNode(tree.root, tree.entries, minX, minY, maxX, maxY, visit)
}
