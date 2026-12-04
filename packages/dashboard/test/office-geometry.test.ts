/**
 * The shared Office floor geometry. These tests drive the same pure function the scene
 * renderer and the generated stylesheet use, so a collision or a clipped box fails here
 * before it can reach the 100%/200% browser view.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  OFFICE_CSS,
  OFFICE_FLOOR_GUTTER,
  OFFICE_FLOOR_ROWS,
  OFFICE_GEOMETRY,
  OFFICE_MIN_FLOOR_WIDTH,
  OFFICE_ROOM_KEYS,
  OFFICE_ZONE_BOUNDS,
  OFFICE_ZONE_LABEL_CELLS,
  type OfficeFloorGeometry,
  type OfficeGeometryBox,
  type OfficeGeometryLabel,
  type OfficeGeometryProp,
  type OfficeGeometryTile,
  officeFloorGeometry,
  officeKebab,
  officePropClass,
  officeZoneOfTile,
} from '@anvil/dashboard'

function intersects(left: OfficeGeometryBox, right: OfficeGeometryBox): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  )
}

function boxes(geometry: OfficeFloorGeometry): OfficeGeometryBox[] {
  return [...geometry.tiles, ...geometry.props, ...geometry.agents, ...geometry.labels]
}

/** The browser check's isometric diamond hit test: |dx| / halfWidth + |dy| / halfHeight <= 1. */
function tileContainsPoint(tile: OfficeGeometryTile, x: number, y: number): boolean {
  const centerX = tile.x + tile.width / 2
  const centerY = tile.y + tile.height / 2
  return Math.abs(x - centerX) / (tile.width / 2) + Math.abs(y - centerY) / (tile.height / 2) <= 1
}

/** The same 5 by 3 sample grid the browser checker uses under a label box. */
function labelSamples(label: OfficeGeometryLabel): Array<[number, number]> {
  const samples: Array<[number, number]> = []
  for (let column = 0; column < 5; column += 1) {
    for (let row = 0; row < 3; row += 1) {
      samples.push([label.x + label.width * (0.1 + 0.2 * column), label.y + label.height * (0.17 + 0.33 * row)])
    }
  }
  return samples
}

/** The single composed furniture group whose transparent sprite boxes may touch. */
function isDeskChairPair(left: OfficeGeometryProp, right: OfficeGeometryProp): boolean {
  return (
    (left.slot === 'sharedDesk' && right.slot === 'sharedChair') ||
    (left.slot === 'sharedChair' && right.slot === 'sharedDesk')
  )
}

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...OFFICE_CSS.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))]
  assert.ok(matches.length > 0, `missing generated CSS rule for ${selector}`)
  // Later declarations win in the cascade, so read the final rule for this selector.
  return matches[matches.length - 1]![1]!
}

function cssPx(rule: string, property: string): number {
  const match = new RegExp(`${property}:\\s*(-?\\d+(?:\\.\\d+)?)px`).exec(rule)
  assert.ok(match, `missing ${property} in CSS rule`)
  return Number(match[1])
}

function zoneExtent(room: keyof typeof OFFICE_ZONE_BOUNDS): OfficeGeometryBox {
  const bounds = OFFICE_ZONE_BOUNDS[room]
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  for (let row = bounds.rowStart; row <= bounds.rowEnd; row += 1) {
    for (let col = bounds.colStart; col <= bounds.colEnd; col += 1) {
      const x = col * OFFICE_GEOMETRY.tileWidth + (Math.abs(row % 2) === 1 ? OFFICE_GEOMETRY.stagger : 0)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x + OFFICE_GEOMETRY.tileWidth)
    }
  }
  const y = bounds.rowStart * OFFICE_GEOMETRY.rowStep
  return {
    x: minX,
    y,
    width: maxX - minX,
    height: bounds.rowEnd * OFFICE_GEOMETRY.rowStep + OFFICE_GEOMETRY.tileHeight - y,
  }
}

function assertNoIntersection(
  left: { room?: string; index?: number; cell?: { row: number; col: number }; slot?: string },
  right: { room?: string; index?: number; cell?: { row: number; col: number }; slot?: string },
  leftBox: OfficeGeometryBox,
  rightBox: OfficeGeometryBox,
  label: string,
): void {
  if (intersects(leftBox, rightBox)) {
    assert.fail(
      `${label}: ${JSON.stringify(left)} overlaps ${JSON.stringify(right)} (${JSON.stringify(leftBox)} vs ${JSON.stringify(rightBox)})`,
    )
  }
}

function assertGeometry(geometry: OfficeFloorGeometry, title: string): void {
  assert.equal(
    geometry.agents.length,
    Object.values(geometry.counts).reduce((total, count) => total + count, 0),
    title,
  )

  for (const box of boxes(geometry)) {
    assert.ok(box.width > 0 && box.height > 0, `${title}: empty box`)
    assert.ok(box.x >= geometry.bounds.x, `${title}: box clips the left/top gutter`)
    assert.ok(box.y >= geometry.bounds.y, `${title}: box clips the top gutter`)
    assert.ok(box.x + box.width <= geometry.bounds.x + geometry.bounds.width, `${title}: box clips the right edge`)
    assert.ok(box.y + box.height <= geometry.bounds.y + geometry.bounds.height, `${title}: box clips the bottom edge`)
  }

  for (const label of geometry.labels) {
    assert.equal(
      officeZoneOfTile(label.anchor.row, label.anchor.col),
      label.room,
      `${title}: ${label.room} label anchor must be inside its own R1 zone`,
    )
    const zone = OFFICE_ZONE_BOUNDS[label.room]
    assert.ok(label.anchor.row >= zone.rowStart && label.anchor.row <= zone.rowEnd, `${title}: label row in zone`)
    assert.ok(label.anchor.col >= zone.colStart && label.anchor.col <= zone.colEnd, `${title}: label column in zone`)
    assert.ok(label.width > 0 && label.height > 0, `${title}: label reserves space`)
  }
  assert.equal(
    geometry.labels.find((label) => label.room === 'youthAcademy')?.anchor.row,
    OFFICE_ZONE_BOUNDS.youthAcademy.rowEnd,
    `${title}: the Academy label sits on its front strip`,
  )

  for (const label of geometry.labels) {
    for (const prop of geometry.props) {
      assertNoIntersection(label, prop, label, prop, `${title}: label vs prop`)
    }
    for (const agent of geometry.agents) {
      assertNoIntersection(label, agent, label, agent, `${title}: label vs agent`)
    }
    for (const other of geometry.labels) {
      if (label !== other) assertNoIntersection(label, other, label, other, `${title}: label vs label`)
    }
  }
  for (const agent of geometry.agents) {
    for (const prop of geometry.props) {
      assertNoIntersection(agent, prop, agent, prop, `${title}: agent vs prop`)
    }
  }
  for (let left = 0; left < geometry.props.length; left += 1) {
    for (let right = left + 1; right < geometry.props.length; right += 1) {
      const a = geometry.props[left]!
      const b = geometry.props[right]!
      // The shared desk and chair are one intentional composed group; every other prop
      // pair must stay apart.
      if (isDeskChairPair(a, b)) continue
      assertNoIntersection(a, b, a, b, `${title}: prop vs prop`)
    }
  }
  for (let left = 0; left < geometry.agents.length; left += 1) {
    for (let right = left + 1; right < geometry.agents.length; right += 1) {
      const a = geometry.agents[left]!
      const b = geometry.agents[right]!
      assertNoIntersection(a, b, a, b, `${title}: agent vs agent`)
    }
  }
}

describe('Office floor geometry', () => {
  test('Dressing-room labels stay clear of every sprite and prop at 1, 10, 40 and 100 claims', () => {
    for (const count of [1, 10, 40, 100]) {
      const geometry = officeFloorGeometry({ dressingRoom: count })
      assertGeometry(geometry, `Dressing room ${count}`)
      assert.equal(geometry.agents.length, count)
      assert.equal(geometry.counts.dressingRoom, count)
    }
  })

  test('a crowded zone places every sprite past the old 640-extra-row cutoff', () => {
    const count = 1000
    const geometry = officeFloorGeometry({ dressingRoom: count })
    assertGeometry(geometry, `Dressing room ${count}`)
    assert.equal(geometry.counts.dressingRoom, count)
    assert.equal(geometry.agents.length, count)
    assert.equal(geometry.agents.filter((agent) => agent.room === 'dressingRoom').length, count)
    assert.ok(geometry.extraRows.dressingRoom > 0)
    assert.ok(geometry.lastRow > OFFICE_FLOOR_ROWS - 1)
  })

  test('crowded Presidency, Medical, Academy and a fully crowded office stay collision-free', () => {
    for (const room of ['presidency', 'medical', 'youthAcademy'] as const) {
      const geometry = officeFloorGeometry({ [room]: 100 })
      assertGeometry(geometry, `${room} 100`)
      assert.equal(geometry.agents.length, 100)
    }
    const crowded = officeFloorGeometry({
      presidency: 100,
      dressingRoom: 100,
      medical: 100,
      youthAcademy: 100,
    })
    assertGeometry(crowded, 'all zones 100')
    assert.equal(crowded.agents.length, 400)
  })

  test('floor bounds contain every box, include the gutter, and normalize rear/top overhang', () => {
    const base = officeFloorGeometry()
    const all = boxes(base)
    const minX = Math.min(...all.map((box) => box.x))
    const minY = Math.min(...all.map((box) => box.y))
    const maxX = Math.max(...all.map((box) => box.x + box.width))
    const maxY = Math.max(...all.map((box) => box.y + box.height))
    assert.equal(base.bounds.x, minX - OFFICE_FLOOR_GUTTER)
    assert.equal(base.bounds.y, minY - OFFICE_FLOOR_GUTTER)
    assert.ok(base.bounds.x + base.bounds.width >= maxX + OFFICE_FLOOR_GUTTER)
    assert.ok(base.bounds.y + base.bounds.height >= maxY + OFFICE_FLOOR_GUTTER)
    assert.ok(base.bounds.y < 0, 'row-zero sprite heads overhang above the tile origin')

    const rear = officeFloorGeometry({ presidency: 100 })
    assert.ok(rear.firstRow < 0, 'crowded Presidency grows toward the rear')
    assert.ok(
      rear.tiles.some((tile) => tile.row < 0),
      'rear rows carry tiles',
    )
    assertGeometry(rear, 'rear rows')

    for (const room of ['dressingRoom', 'medical', 'youthAcademy'] as const) {
      const front = officeFloorGeometry({ [room]: 100 })
      assert.ok(front.lastRow > 9, `${room} grows toward the viewer`)
      assert.ok(
        front.tiles.some((tile) => tile.row > 9),
        `${room} front rows carry tiles`,
      )
      assertGeometry(front, `${room} front rows`)
    }
  })

  test('labels are anchored inside their own R1 ranges and the Academy uses its front strip', () => {
    const geometry = officeFloorGeometry()
    assert.deepEqual(
      geometry.labels.map((label) => label.room),
      [...OFFICE_ROOM_KEYS],
    )
    for (const label of geometry.labels) {
      const bounds = OFFICE_ZONE_BOUNDS[label.room]
      assert.ok(label.anchor.row >= bounds.rowStart && label.anchor.row <= bounds.rowEnd)
      assert.ok(label.anchor.col >= bounds.colStart && label.anchor.col <= bounds.colEnd)
      assert.equal(officeZoneOfTile(label.anchor.row, label.anchor.col), label.room)
    }
    for (const label of geometry.labels) {
      assert.deepEqual(label.anchor, OFFICE_ZONE_LABEL_CELLS[label.room], `${label.room} exported anchor`)
    }
    assert.equal(geometry.labels.find((label) => label.room === 'youthAcademy')?.anchor.row, 9)
    const presidency = geometry.labels.find((label) => label.room === 'presidency')
    const board = geometry.props.find((prop) => prop.slot === 'presidencyTaskBoard')
    assert.ok(presidency && board)
    assert.equal(intersects(presidency, board), false, 'the Presidency label must not cover the task board')
  })

  test('the 100%-scale base floor is at least 1150 CSS px and fits a 1280px window', () => {
    assert.ok(OFFICE_GEOMETRY.scale === 1.25)
    assert.equal(OFFICE_GEOMETRY.tileWidth, 80)
    assert.equal(OFFICE_GEOMETRY.tileHeight, 40)
    assert.equal(OFFICE_GEOMETRY.spriteSize, 80)
    for (const counts of [
      {},
      { dressingRoom: 1 },
      { dressingRoom: 100 },
      { presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 },
    ]) {
      const geometry = officeFloorGeometry(counts)
      assert.ok(geometry.width >= OFFICE_MIN_FLOOR_WIDTH, `width ${geometry.width}`)
    }
    const base = officeFloorGeometry()
    const contentWidth = base.width - OFFICE_GEOMETRY.gutter * 2
    assert.ok(contentWidth >= 1150, `base floor content width ${contentWidth} must be at least 1150`)
    assert.ok(
      base.width + OFFICE_GEOMETRY.pageGutter * 2 + 4 <= 1280,
      `base floor ${base.width} plus page padding and viewport border must fit 1280`,
    )
    assert.match(OFFICE_CSS, /--office-scale: 1\.25/)
    assert.match(OFFICE_CSS, /--office-tile-width: 80px/)
    assert.match(OFFICE_CSS, /--office-tile-height: 40px/)
    assert.match(OFFICE_CSS, /--office-sprite-size: 80px/)
    assert.match(OFFICE_CSS, /image-rendering: pixelated/)
    const cssWidth = Number(/--office-floor-width: (\d+)px/.exec(OFFICE_CSS)?.[1])
    assert.ok(cssWidth >= OFFICE_MIN_FLOOR_WIDTH)
    assert.match(OFFICE_CSS, /background-size: var\(--office-atlas-width\) var\(--office-atlas-height\)/)
  })

  test('tiles are emitted back-to-front and CSS keeps tiles behind props, sprites and labels', () => {
    const geometry = officeFloorGeometry({ presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 })
    for (let index = 1; index < geometry.tiles.length; index += 1) {
      assert.ok(
        geometry.tiles[index - 1]!.row <= geometry.tiles[index]!.row,
        `tile ${index} must not move behind an earlier row`,
      )
    }
    assert.match(OFFICE_CSS, /\.office-tile\s*{[^}]*z-index:\s*0;/s)
    assert.match(OFFICE_CSS, /\.office-prop\s*{[^}]*z-index:\s*2;/s)
    assert.match(OFFICE_CSS, /\.office-agent\s*{[^}]*z-index:\s*3;/s)
    assert.match(OFFICE_CSS, /\.office-zone-label\s*{[^}]*z-index:\s*4;/s)
  })

  test('counts are sanitized and placement is deterministic', () => {
    const first = officeFloorGeometry({ dressingRoom: 10, medical: -4, presidency: Number.NaN })
    const second = officeFloorGeometry({ dressingRoom: 10, medical: -4, presidency: Number.NaN })
    assert.deepEqual(first, second)
    assert.deepEqual(first.counts, {
      presidency: 0,
      dressingRoom: 10,
      medical: 0,
      youthAcademy: 0,
    })
  })

  test('generated CSS places every tile, prop, agent and label at the geometry box', () => {
    const base = officeFloorGeometry({ dressingRoom: 8 })
    const crowded = officeFloorGeometry({
      presidency: 100,
      dressingRoom: 100,
      medical: 100,
      youthAcademy: 100,
    })
    const { tileWidth, rowStep, stagger, spriteSize } = OFFICE_GEOMETRY
    const extraRowSelector = (row: number, col: number): string =>
      Math.abs(row % 2) === 1 ? `.office-floor-row-odd .office-col-${col}` : `.office-col-${col}`

    for (const tile of [...base.tiles, ...crowded.tiles]) {
      const selector =
        tile.row >= 0 && tile.row < OFFICE_FLOOR_ROWS
          ? `.office-cell-r${tile.row}-c${tile.col}`
          : extraRowSelector(tile.row, tile.col)
      assert.equal(cssPx(cssRule(selector), 'left'), tile.x, `tile ${tile.row}:${tile.col}`)
    }
    const tileRule = cssRule('.office-tile')
    assert.equal(cssPx(tileRule, 'top'), 0)

    for (const prop of base.props) {
      const rule = cssRule(`.${officePropClass(prop.room, prop.slot)}`)
      assert.equal(cssPx(rule, 'left'), prop.x, prop.slot)
      assert.equal(cssPx(rule, 'top'), prop.y - prop.anchor.row * rowStep, prop.slot)
    }

    for (const label of base.labels) {
      const rule = cssRule(`.office-zone-label-${officeKebab(label.room)}`)
      assert.equal(cssPx(rule, 'left'), label.x, label.room)
      assert.equal(cssPx(rule, 'top'), label.y - label.anchor.row * rowStep, label.room)
      assert.equal(cssPx(rule, 'width'), label.width, label.room)
      assert.equal(cssPx(rule, 'height'), label.height, label.room)
    }

    const agentRule = cssRule('.office-agent')
    assert.equal(cssPx(agentRule, 'top'), -spriteSize / 2)
    for (const agent of [...base.agents, ...crowded.agents]) {
      const expected = agent.cell.col * tileWidth + (Math.abs(agent.cell.row % 2) === 1 ? stagger : 0)
      assert.equal(cssPx(cssRule(extraRowSelector(agent.cell.row, agent.cell.col)), 'left'), expected)
      assert.equal(agent.y - agent.cell.row * rowStep, -spriteSize / 2)
    }
  })

  test('label boxes stay inside the plane and their own zone at every supported count', () => {
    for (const counts of [
      {},
      { dressingRoom: 8 },
      { dressingRoom: 40 },
      { dressingRoom: 100 },
      { presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 },
    ]) {
      const geometry = officeFloorGeometry(counts)
      for (const label of geometry.labels) {
        const zone = zoneExtent(label.room)
        assert.ok(label.x >= zone.x, `${label.room} label left inside zone`)
        assert.ok(label.y >= zone.y, `${label.room} label top inside zone`)
        assert.ok(label.x + label.width <= zone.x + zone.width, `${label.room} label right inside zone`)
        assert.ok(label.y + label.height <= zone.y + zone.height, `${label.room} label bottom inside zone`)
        assert.ok(label.x >= geometry.bounds.x, `${label.room} label inside plane left`)
        assert.ok(label.y >= geometry.bounds.y, `${label.room} label inside plane top`)
        assert.ok(
          label.x + label.width <= geometry.bounds.x + geometry.bounds.width,
          `${label.room} label inside plane right`,
        )
        assert.ok(
          label.y + label.height <= geometry.bounds.y + geometry.bounds.height,
          `${label.room} label inside plane bottom`,
        )
      }
    }
  })

  test('every label sample lands on its own zone or empty floor edge at 0, 8, 40, 100 and crowded zones', () => {
    for (const counts of [
      {},
      { dressingRoom: 8 },
      { dressingRoom: 40 },
      { dressingRoom: 100 },
      { presidency: 100 },
      { medical: 100 },
      { youthAcademy: 100 },
      { presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 },
    ]) {
      const geometry = officeFloorGeometry(counts)
      const title = JSON.stringify(counts)
      for (const label of geometry.labels) {
        for (const [x, y] of labelSamples(label)) {
          const under = geometry.tiles.filter((tile) => tileContainsPoint(tile, x, y))
          if (under.length === 0) continue
          assert.ok(
            under.every((tile) => tile.room === label.room),
            `${title}: ${label.room} label sample ${x},${y} lies over ${under
              .filter((tile) => tile.room !== label.room)
              .map((tile) => `${tile.room} ${tile.row}:${tile.col}`)
              .join(', ')}`,
          )
        }
      }
    }
  })

  test('the shared desk and chair form one allowed pair, stay in Presidency, and keep clear of the board and labels', () => {
    for (const counts of [
      {},
      { dressingRoom: 100 },
      { presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 },
    ]) {
      const geometry = officeFloorGeometry(counts)
      const desk = geometry.props.find((prop) => prop.slot === 'sharedDesk')
      const chair = geometry.props.find((prop) => prop.slot === 'sharedChair')
      const board = geometry.props.find((prop) => prop.slot === 'presidencyTaskBoard')
      assert.ok(desk && chair && board)
      // The chair is one isometric step from the desk; this pair is the only allowed overlap.
      assert.equal(Math.abs(desk.anchor.row - chair.anchor.row), 1, 'chair is one row from the desk')
      assert.equal(Math.abs(desk.anchor.col - chair.anchor.col), 1, 'chair is one column from the desk')
      assert.equal(
        Math.abs(desk.x + desk.width / 2 - (chair.x + chair.width / 2)),
        OFFICE_GEOMETRY.tileWidth / 2,
        'chair sprite centre is half a tile across from the desk',
      )
      assert.equal(
        Math.abs(desk.y + desk.height / 2 - (chair.y + chair.height / 2)),
        OFFICE_GEOMETRY.tileHeight / 2,
        'chair sprite centre is half a tile down from the desk',
      )
      for (const prop of [desk, chair]) {
        assert.equal(officeZoneOfTile(prop.anchor.row, prop.anchor.col), 'presidency')
        assert.equal(intersects(prop, board), false, `${prop.slot} must not cover the task board`)
        for (const label of geometry.labels) {
          assert.equal(intersects(prop, label), false, `${prop.slot} must not cover the ${label.room} label`)
        }
      }
    }
  })

  test('rows never create a stacking context, so labels paint above every row', () => {
    for (const match of OFFICE_CSS.matchAll(/\.office-floor-row[^,{]*\{([^}]*)\}/g)) {
      assert.doesNotMatch(match[1]!, /transform|filter|opacity|perspective|will-change|z-index/, match[0])
    }
    assert.match(OFFICE_CSS, /\.office-zone-label\s*\{[^}]*z-index:\s*4;/s)
    const propLabels = OFFICE_ROOM_KEYS.map((room) => cssRule(`.office-zone-label-${officeKebab(room)}`))
    for (const rule of propLabels) {
      assert.match(rule, /height:\s*\d+px/)
      assert.doesNotMatch(rule, /min-height/)
    }
  })
})
