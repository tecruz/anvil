/**
 * The shared Office floor geometry. These tests drive the same pure function the scene
 * renderer and the generated stylesheet use, so a collision, a gap or a clipped box fails
 * here before it can reach the 100%/200% browser view.
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  OFFICE_ATLAS_CELL_SIZE,
  OFFICE_ATLAS_SLOTS,
  OFFICE_ATLAS_TILE_HEIGHT,
  OFFICE_ATLAS_TILE_WIDTH,
  OFFICE_CSS,
  OFFICE_FLOOR_COLUMNS,
  OFFICE_FLOOR_ROWS,
  OFFICE_GEOMETRY,
  OFFICE_MIN_FLOOR_WIDTH,
  OFFICE_ROOM_FLOOR_SLOTS,
  OFFICE_ROOM_KEYS,
  OFFICE_ZONE_BOUNDS,
  type OfficeFloorGeometry,
  type OfficeGeometryBox,
  type OfficeGeometryProp,
  type OfficeGeometryTile,
  officeFloorGeometry,
  officeFloorSurface,
  officeKebab,
  officePropClass,
  officeTileClass,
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
  return [...geometry.tiles, ...geometry.props, ...geometry.agents]
}

/** The browser check's isometric diamond hit test: |dx| / halfWidth + |dy| / halfHeight <= 1. */
function tileContainsPoint(tile: OfficeGeometryTile, x: number, y: number): boolean {
  const centerX = tile.x + tile.width / 2
  const centerY = tile.y + tile.height / 2
  return Math.abs(x - centerX) / (tile.width / 2) + Math.abs(y - centerY) / (tile.height / 2) <= 1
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

/**
 * The same sampling rule as the dev-only browser checker: walk the plane in 8px steps and
 * count sample points whose isometric diamond test lands on any floor tile.
 */
function floorFillPct(geometry: OfficeFloorGeometry): number {
  const { bounds } = geometry
  let samples = 0
  let floorHits = 0
  for (let y = bounds.y + 4; y < bounds.y + Math.min(bounds.height, 1400); y += 8) {
    for (let x = bounds.x + 4; x < bounds.x + bounds.width; x += 8) {
      samples += 1
      if (geometry.tiles.some((tile) => tileContainsPoint(tile, x, y))) floorHits += 1
    }
  }
  return (100 * floorHits) / samples
}

function assertNoIntersection(
  left: { room?: string | null; index?: number; cell?: { row: number; col: number }; slot?: string },
  right: { room?: string | null; index?: number; cell?: { row: number; col: number }; slot?: string },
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

function assertFullRows(geometry: OfficeFloorGeometry, title: string): void {
  assert.equal(geometry.firstRow, 0, `${title}: growth starts at the base rectangle`)
  for (let row = geometry.firstRow; row <= geometry.lastRow; row += 1) {
    const rowTiles = geometry.tiles.filter((tile) => tile.row === row)
    assert.equal(rowTiles.length, OFFICE_FLOOR_COLUMNS, `${title}: row ${String(row)} is full width`)
    assert.deepEqual(
      rowTiles.map((tile) => tile.col).sort((left, right) => left - right),
      Array.from({ length: OFFICE_FLOOR_COLUMNS }, (_, col) => col),
      `${title}: row ${String(row)} covers every column exactly once`,
    )
  }
  assert.equal(geometry.tiles.length, OFFICE_FLOOR_COLUMNS * geometry.rows, `${title}: full rectangle`)
}

function assertGeometry(geometry: OfficeFloorGeometry, title: string): void {
  assert.equal(
    geometry.agents.length,
    Object.values(geometry.counts).reduce((total, count) => total + count, 0),
    title,
  )
  assertFullRows(geometry, title)

  for (const box of boxes(geometry)) {
    assert.ok(box.width > 0 && box.height > 0, `${title}: empty box`)
    assert.ok(box.x >= geometry.bounds.x, `${title}: box clips the left gutter`)
    assert.ok(box.y >= geometry.bounds.y, `${title}: box clips the top edge`)
    assert.ok(box.x + box.width <= geometry.bounds.x + geometry.bounds.width, `${title}: box clips the right edge`)
    assert.ok(box.y + box.height <= geometry.bounds.y + geometry.bounds.height, `${title}: box clips the bottom edge`)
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
  test('the base is a full twelve-column by ten-row rectangle with R1 zone ownership', () => {
    const geometry = officeFloorGeometry()
    assert.equal(OFFICE_FLOOR_COLUMNS, 12)
    assert.equal(OFFICE_FLOOR_ROWS, 10)
    assert.deepEqual(OFFICE_ZONE_BOUNDS, {
      presidency: { rowStart: 0, rowEnd: 6, colStart: 3, colEnd: 8 },
      dressingRoom: { rowStart: 0, rowEnd: 9, colStart: 0, colEnd: 2 },
      medical: { rowStart: 0, rowEnd: 9, colStart: 9, colEnd: 11 },
      youthAcademy: { rowStart: 7, rowEnd: 9, colStart: 3, colEnd: 8 },
    })
    const occupied = new Set<string>()
    const counts: Record<string, number> = {}
    for (let row = 0; row < OFFICE_FLOOR_ROWS; row += 1) {
      for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
        const zone = officeZoneOfTile(row, col)
        assert.notEqual(zone, null, `${row}:${col} must be tiled`)
        assert.equal(occupied.has(`${row}:${col}`), false, `two zones claim ${row}:${col}`)
        occupied.add(`${row}:${col}`)
        if (zone !== null) counts[zone] = (counts[zone] ?? 0) + 1
      }
    }
    assert.equal(occupied.size, 120)
    assert.deepEqual(counts, {
      presidency: 42,
      dressingRoom: 30,
      medical: 30,
      youthAcademy: 18,
    })
    assert.equal(geometry.tiles.length, 120)
    assert.equal(geometry.tiles.filter((tile) => tile.surface === 'walkway').length, 0)
    assertGeometry(geometry, 'base')
  })

  test('0, 8, 13, 40 and 100 claims stay rectangular with complete rows', () => {
    for (const count of [0, 8, 13, 40, 100]) {
      const geometry = officeFloorGeometry({ dressingRoom: count })
      assertGeometry(geometry, `Dressing room ${String(count)}`)
      assert.equal(geometry.counts.dressingRoom, count)
      assert.equal(geometry.agents.length, count)
      assert.equal(geometry.firstRow, 0)
      assert.equal(geometry.lastRow, OFFICE_FLOOR_ROWS - 1 + geometry.extraRows.dressingRoom)
    }
  })

  test('floor fill meets the browser-check thresholds', () => {
    const base = officeFloorGeometry()
    assert.ok(floorFillPct(base) >= 68, `base fill ${floorFillPct(base).toFixed(1)}% must be at least 68%`)
    const eight = officeFloorGeometry({ dressingRoom: 8 })
    assert.ok(floorFillPct(eight) >= 68, `8 claims fill ${floorFillPct(eight).toFixed(1)}% must be at least 68%`)
    const thirteen = officeFloorGeometry({ dressingRoom: 13 })
    assert.ok(floorFillPct(thirteen) >= 75, `13 claims fill ${floorFillPct(thirteen).toFixed(1)}% must be at least 75%`)
    const forty = officeFloorGeometry({ dressingRoom: 40 })
    assert.ok(floorFillPct(forty) >= 80, `40 claims fill ${floorFillPct(forty).toFixed(1)}% must be at least 80%`)
    const hundred = officeFloorGeometry({ dressingRoom: 100 })
    assert.ok(floorFillPct(hundred) >= 85, `100 claims fill ${floorFillPct(hundred).toFixed(1)}% must be at least 85%`)
  })

  test('growth rows keep Dressing in its west band and fill the rest with the CSS walkway', () => {
    for (const count of [40, 100]) {
      const geometry = officeFloorGeometry({ dressingRoom: count })
      assert.ok(geometry.extraRows.dressingRoom > 0, `${count} claims grow the floor`)
      for (let extraIndex = 0; extraIndex < geometry.extraRows.dressingRoom; extraIndex += 1) {
        const row = OFFICE_FLOOR_ROWS + extraIndex
        for (let col = 0; col < OFFICE_FLOOR_COLUMNS; col += 1) {
          const surface = officeFloorSurface(row, col, geometry.extraRows)
          if (col <= 2) {
            assert.equal(surface, 'dressingRoom', `${count} claims: Dressing band at ${row}:${col}`)
          } else {
            assert.equal(surface, 'walkway', `${count} claims: walkway at ${row}:${col}`)
          }
        }
      }
      assert.equal(
        geometry.tiles.filter((tile) => tile.surface === 'walkway').length,
        9 * geometry.extraRows.dressingRoom,
      )
    }
  })

  test('a crowded zone places every sprite past any fixed cutoff', () => {
    const count = 1000
    const geometry = officeFloorGeometry({ dressingRoom: count })
    assertGeometry(geometry, `Dressing room ${String(count)}`)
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

  test('the base floor fits the 1260px floor viewport at 1280 and CSS uses the shared geometry', () => {
    const base = officeFloorGeometry()
    assert.equal(OFFICE_GEOMETRY.scale, 1.5)
    assert.equal(OFFICE_GEOMETRY.tileWidth, 96)
    assert.equal(OFFICE_GEOMETRY.tileHeight, 48)
    assert.equal(OFFICE_GEOMETRY.spriteSize, 96)
    assert.ok(base.width >= OFFICE_MIN_FLOOR_WIDTH, `width ${String(base.width)}`)
    assert.ok(base.width <= 1260, `base floor ${String(base.width)} must fit the 1260px floor viewport`)
    assert.ok(
      base.width + OFFICE_GEOMETRY.pageGutter * 2 + 4 <= 1280,
      `base floor ${String(base.width)} plus page padding and viewport border must fit 1280`,
    )
    for (const count of [0, 8]) {
      const geometry = officeFloorGeometry({ dressingRoom: count })
      assert.ok(geometry.width <= 1260, `${count} claims floor width ${String(geometry.width)}`)
    }
    assert.match(OFFICE_CSS, /--office-scale: 1\.5/)
    assert.match(OFFICE_CSS, /--office-tile-width: 96px/)
    assert.match(OFFICE_CSS, /--office-tile-height: 48px/)
    assert.match(OFFICE_CSS, /--office-sprite-size: 96px/)
    assert.match(OFFICE_CSS, /image-rendering: pixelated/)
    const cssWidth = Number(/--office-floor-width: (\d+)px/.exec(OFFICE_CSS)?.[1])
    assert.equal(cssWidth, base.width)
    assert.match(OFFICE_CSS, /background-size: var\(--office-atlas-width\) var\(--office-atlas-height\)/)
  })

  test('the walkway is CSS-only and has no atlas slot, data URL or inline style', () => {
    const rule = cssRule('.office-walkway')
    assert.match(rule, /background-image:\s*none/)
    assert.match(rule, /background-color:\s*#b7afa1/)
    assert.doesNotMatch(rule, /url\(|data:/)
    const grout = cssRule('.office-walkway::before')
    assert.match(grout, /position:\s*absolute/)
    assert.match(grout, /inset:\s*1px/)
    assert.match(grout, /background:\s*linear-gradient\(/)
    assert.match(grout, /clip-path:\s*polygon\(50% 0%,\s*100% 50%,\s*50% 100%,\s*0% 50%\)/)
    assert.doesNotMatch(grout, /url\(|data:/)
    assert.deepEqual(
      [
        ...new Set(
          officeFloorGeometry({ dressingRoom: 100 })
            .tiles.filter((tile) => tile.row >= OFFICE_FLOOR_ROWS)
            .map((tile) => tile.surface),
        ),
      ].sort(),
      ['dressingRoom', 'walkway'],
    )
  })

  test('tiles are emitted back-to-front and CSS keeps tiles behind props and sprites', () => {
    const geometry = officeFloorGeometry({ presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 })
    for (let index = 1; index < geometry.tiles.length; index += 1) {
      assert.ok(
        geometry.tiles[index - 1]!.row <= geometry.tiles[index]!.row,
        `tile ${String(index)} must not move behind an earlier row`,
      )
    }
    assert.match(OFFICE_CSS, /\.office-tile\s*{[^}]*z-index:\s*0;/s)
    assert.match(OFFICE_CSS, /\.office-prop\s*{[^}]*z-index:\s*2;/s)
    assert.match(OFFICE_CSS, /\.office-agent\s*{[^}]*z-index:\s*3;/s)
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

  test('generated CSS places every tile and prop at the geometry box', () => {
    const base = officeFloorGeometry({ dressingRoom: 8 })
    const crowded = officeFloorGeometry({
      presidency: 100,
      dressingRoom: 100,
      medical: 100,
      youthAcademy: 100,
    })
    const { rowStep } = OFFICE_GEOMETRY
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

    const agentRule = cssRule('.office-agent')
    assert.equal(cssPx(agentRule, 'top'), -OFFICE_GEOMETRY.spriteSize / 2)
    for (const agent of [...base.agents, ...crowded.agents]) {
      const expected =
        agent.cell.col * OFFICE_GEOMETRY.tileWidth + (Math.abs(agent.cell.row % 2) === 1 ? OFFICE_GEOMETRY.stagger : 0)
      assert.equal(cssPx(cssRule(extraRowSelector(agent.cell.row, agent.cell.col)), 'left'), expected)
      assert.equal(agent.y - agent.cell.row * rowStep, -OFFICE_GEOMETRY.spriteSize / 2)
    }
  })

  test('every box stays inside the plane and every row has full-width cells', () => {
    for (const counts of [
      {},
      { dressingRoom: 8 },
      { dressingRoom: 40 },
      { dressingRoom: 100 },
      { presidency: 100, dressingRoom: 100, medical: 100, youthAcademy: 100 },
    ]) {
      const geometry = officeFloorGeometry(counts)
      for (const box of boxes(geometry)) {
        assert.ok(box.x >= geometry.bounds.x, `${JSON.stringify(counts)} box inside plane left`)
        assert.ok(box.y >= geometry.bounds.y, `${JSON.stringify(counts)} box inside plane top`)
        assert.ok(
          box.x + box.width <= geometry.bounds.x + geometry.bounds.width,
          `${JSON.stringify(counts)} box inside plane right`,
        )
        assert.ok(
          box.y + box.height <= geometry.bounds.y + geometry.bounds.height,
          `${JSON.stringify(counts)} box inside plane bottom`,
        )
      }
    }
  })

  test('the shared desk and chair form one allowed pair, stay in Presidency, and keep clear of the board', () => {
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
      }
    }
  })

  test('rows never create a stacking context, so props and agents paint above every tile', () => {
    for (const match of OFFICE_CSS.matchAll(/\.office-floor-row[^,{]*\{([^}]*)\}/g)) {
      assert.doesNotMatch(match[1]!, /transform|filter|opacity|perspective|will-change|z-index/, match[0])
    }
    assert.match(OFFICE_CSS, /\.office-tile\s*{[^}]*z-index:\s*0;/s)
    assert.match(OFFICE_CSS, /\.office-prop\s*{[^}]*z-index:\s*2;/s)
    assert.match(OFFICE_CSS, /\.office-agent\s*{[^}]*z-index:\s*3;/s)
  })

  test('zone keys stay canonical and every generated floor surface has a crop', () => {
    for (const room of OFFICE_ROOM_KEYS) {
      const rule = cssRule(`.office-tile-floor-${officeKebab(room)}`)
      assert.match(rule, /background-position/)
    }
  })

  test('each legend swatch crops the same floor slot as its zone tile', () => {
    const swatchRule = cssRule('.office-legend-swatch')
    assert.match(swatchRule, /width:\s*12px/)
    assert.match(swatchRule, /height:\s*12px/)
    assert.match(swatchRule, /background-image:\s*url\("\/assets\/office\.png"\)/)
    assert.match(swatchRule, /background-size:\s*var\(--office-atlas-width\) var\(--office-atlas-height\)/)
    assert.match(swatchRule, /image-rendering:\s*pixelated/)
    const tileOffset = Math.round((OFFICE_ATLAS_CELL_SIZE - OFFICE_ATLAS_TILE_HEIGHT) / 2)
    for (const room of OFFICE_ROOM_KEYS) {
      const slot = OFFICE_ATLAS_SLOTS[OFFICE_ROOM_FLOOR_SLOTS[room]]
      const expectedX =
        slot.col * OFFICE_ATLAS_CELL_SIZE * OFFICE_GEOMETRY.scale +
        Math.round((OFFICE_ATLAS_TILE_WIDTH * OFFICE_GEOMETRY.scale - 12) / 2)
      const expectedY =
        (slot.row * OFFICE_ATLAS_CELL_SIZE + tileOffset) * OFFICE_GEOMETRY.scale +
        Math.round((OFFICE_ATLAS_TILE_HEIGHT * OFFICE_GEOMETRY.scale - 12) / 2)
      const rule = cssRule(`.office-legend-swatch.${officeTileClass(room)}`)
      const match = /background-position:\s*-(\d+)px\s+-(\d+)px/.exec(rule)
      assert.ok(match, `${room} swatch must have a two-axis crop position`)
      assert.equal(Number(match[1]), expectedX, `${room} swatch x crops its floor slot`)
      assert.equal(Number(match[2]), expectedY, `${room} swatch y crops its floor slot`)
    }
  })
})
