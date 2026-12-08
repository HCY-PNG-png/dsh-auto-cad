/**
 * Compression spring (simplified side view) for the parametric `cad_part` tool.
 *
 * Axis horizontal, origin at the left end centre, free length along +x.
 * The two closed end coils are drawn as rectangles at the outer diameter and
 * the active coils as two phase-shifted zigzag polylines (front/back coil
 * sides) whose envelope is the outer diameter. The drawing stays simple on
 * purpose: entity count = 11 regardless of the number of turns.
 */

import { line, polyline, LAYERS, optionalPositive, requirePositive } from './helpers.js'

const CENTER_OVERRUN = 0.1

/** Restrict a string option to a whitelist, with a Chinese error. */
const option = (value, name, choices, fallback) => {
  const raw = value === undefined || value === null || value === '' ? fallback : String(value).trim().toLowerCase()
  if (!choices.includes(raw)) throw new Error(`${name} 只能是 ${choices.join(' / ')}，收到 ${JSON.stringify(value)}`)
  return raw
}

const overrun = (size) => Math.max(2, Number(size) * CENTER_OVERRUN)

/**
 * Compression spring side view.
 * @param {object} params wire / meanDiameter / turns / freeLength / endTurns / view
 */
export function buildSpring(params = {}) {
  const wire = requirePositive(params.wire, 'wire（簧丝直径）', 2)
  const meanDiameter = requirePositive(params.meanDiameter, 'meanDiameter（中径）', 20)
  // 物理可行性（审计 #104）：簧丝直径不小于中径时内径为负、簧丝穿过轴线。
  if (!(wire < meanDiameter)) {
    throw new Error(
      `簧丝直径 wire（${wire} mm）必须小于中径 meanDiameter（${meanDiameter} mm）：`
      + '否则弹簧内径为负、簧丝会穿过轴线',
    )
  }
  const turns = requirePositive(params.turns, 'turns（有效圈数）', 6)
  if (!Number.isInteger(turns) || turns < 2 || turns > 30) {
    throw new Error(`turns（有效圈数）必须是 2–30 的整数，收到 ${JSON.stringify(params.turns)}`)
  }
  const freeLength = requirePositive(params.freeLength, 'freeLength（自由高度）', 60)
  const endTurns = optionalPositive(params.endTurns, 'endTurns（端部并紧圈数）', 1)
  if (endTurns > 3) throw new Error(`endTurns（端部并紧圈数）不能大于 3，收到 ${endTurns}`)
  const view = option(params.view, 'view', ['side'], 'side')

  // 自由高度必须大于并紧高度（所有圈并紧时的长度），否则端部矩形之外的
  // 有效圈长度会被挤成负值、图形自交（审计 #104）。
  const solidLength = wire * (turns + 2 * endTurns)
  if (!(freeLength > solidLength)) {
    throw new Error(
      `freeLength（自由高度 ${freeLength} mm）必须大于并紧高度 ${solidLength} mm`
      + `（wire×(turns+2×endTurns) = ${wire}×(${turns}+2×${endTurns})）；请增大 freeLength 或减少圈数`,
    )
  }

  const endLength = endTurns * wire
  const activeLength = freeLength - 2 * endLength
  if (activeLength < wire * 2) {
    throw new Error(`freeLength 太小：两端并紧圈占用 ${2 * endLength} mm，有效圈至少还需要 ${wire * 2} mm`)
  }

  const outerDiameter = meanDiameter + wire
  const outerRadius = outerDiameter / 2
  const margin = overrun(freeLength)
  const halfStep = activeLength / (2 * turns)
  const entities = []

  // 左端并紧圈（矩形示意）
  entities.push(line([0, outerRadius], [endLength, outerRadius]))
  entities.push(line([0, -outerRadius], [endLength, -outerRadius]))
  entities.push(line([0, -outerRadius], [0, outerRadius]))
  entities.push(line([endLength, -outerRadius], [endLength, outerRadius]))

  // 右端并紧圈
  entities.push(line([freeLength - endLength, outerRadius], [freeLength, outerRadius]))
  entities.push(line([freeLength - endLength, -outerRadius], [freeLength, -outerRadius]))
  entities.push(line([freeLength, -outerRadius], [freeLength, outerRadius]))
  entities.push(line([freeLength - endLength, -outerRadius], [freeLength - endLength, outerRadius]))

  // 有效圈：簧丝上、下轮廓各一条锯齿折线，相位相同、垂直相距 wire
  const meanRadius = meanDiameter / 2
  const upper = []
  const lower = []
  for (let index = 0; index <= 2 * turns; index += 1) {
    const x = endLength + index * halfStep
    const centre = index % 2 === 0 ? meanRadius : -meanRadius
    upper.push([x, centre + wire / 2])
    lower.push([x, centre - wire / 2])
  }
  entities.push(polyline(upper))
  entities.push(polyline(lower))
  entities.push(line([-margin, 0], [freeLength + margin, 0], LAYERS.center))

  return {
    entities,
    meta: {
      designation: `压缩弹簧 Ø${meanDiameter}×${freeLength}`,
      wire,
      meanDiameter,
      outerDiameter,
      innerDiameter: meanDiameter - wire,
      turns,
      freeLength,
      endTurns,
      solidLength,
      view,
      entityCount: entities.length,
    },
  }
}
