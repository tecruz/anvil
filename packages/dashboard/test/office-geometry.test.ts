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
  OFFICE_GEOMETRY,
  OFFICE_MIN_FLOOR_WIDTH,
  OFFICE_ROOM_KEYS,
  OFFICE_ZONE_BOUNDS,
  OFFICE_ZONE_LABEL_CELLS,
  type OfficeFloorGeometry,
  type OfficeGeometryBox,
  officeFloorGeometry,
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

  test('the 100%-scale floor is at least 1200 CSS px and the stylesheet uses the scaled geometry', () => {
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
      assert.ok(geometry.width >= 1200)
    }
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
})
