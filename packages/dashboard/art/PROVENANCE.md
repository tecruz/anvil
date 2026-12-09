# Default Office atlas provenance

- **Author:** `tecruz`
- **Source:** [`scripts/generate-office-atlas.mjs`](../../../scripts/generate-office-atlas.mjs) in this repository
- **License:** MIT, the same license as this repository (see [`LICENSE`](../../../LICENSE))
- **Modifications:** none. This is original work created for anvil; the committed
  `office.png` is the script's deterministic output.
- **Third-party art:** none. No real club name, crest, kit or look-alike palette is used.
  The fictional club, its colours and every prop are invented for this project.

Regenerate the committed file with:

```bash
node scripts/generate-office-atlas.mjs
```

The script uses only Node built-ins (`node:zlib` for the PNG stream and CRC). Running it
again gives pixel-for-pixel (decoded image) reproducibility; the compressed bytes may differ
by zlib build. The build and tests reject a stale atlas by comparing the decoded image.

## Atlas layout

The default PNG is exactly **512 by 512** pixels, RGBA, with an 8 by 8 grid of **64 by
64** sprite cells. Floor diamonds are **64 by 32** pixels inside their cell. Private
themes must be at least 512 by 512 pixels and use the same fixed slot table; extra pixels
are ignored. Coordinates live in
[`packages/dashboard/src/theme.ts`](../src/theme.ts), never in `theme.json`.

The four floor cells use broad, low-contrast surfaces rather than repeated motifs: a navy
Presidency, teal Dressing room, cream Medical department and maroon Youth academy. The
palettes stay distinct, while the room's prop and the legend carry the identity.

| Slot                  | Column | Row | Content                                             |
| --------------------- | -----: | --: | --------------------------------------------------- |
| `floorPresidency`     |      0 |   0 | Navy floor tile with a soft blue inset              |
| `floorDressingRoom`   |      1 |   0 | Teal floor tile with a soft sea-green inset         |
| `floorMedical`        |      2 |   0 | Cream floor tile with a soft stone inset            |
| `floorYouthAcademy`   |      3 |   0 | Maroon floor tile with a soft rose inset            |
| `presidencyTaskBoard` |      0 |   1 | Presidency task board covered in notes              |
| `dressingRoomLockers` |      1 |   1 | Dressing room lockers                               |
| `medicalCot`          |      2 |   1 | Medical cot with a red cross                        |
| `youthAcademyCones`   |      3 |   1 | Youth academy training cones                        |
| `sharedDesk`          |      4 |   1 | Shared desk with paper and a cup                    |
| `sharedChair`         |      5 |   1 | Shared chair                                        |
| `agentAlive`          |      0 |   2 | Agent alive: standing figure with an upward mark    |
| `agentNotRunning`     |      1 |   2 | Agent not running: seated figure under a pause mark |
| `agentUnknown`        |      2 |   2 | Agent liveness unknown: question-mark silhouette    |
| `agentOrphanOverlay`  |      3 |   2 | Independent orphan overlay: broken chain ring       |

The three liveness slots and the orphan overlay differ in shape and glyph, not only in
colour. The rooms keep their ADR-0028 meanings; the artwork never changes repository
facts, room membership or status text.

## Accessibility note

UI contrast is not inferred from atlas pixels. Theme text and controls sit on
application-controlled opaque panels, and WCAG AA contrast (4.5:1 for normal text, 3:1
for large text/icons/focus) is verified with the Office UI in PR 4. Atlas art is
decorative; the semantic list remains complete without it.
