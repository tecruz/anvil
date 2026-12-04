/**
 * @anvil/dashboard — the optional local, read-only overview over anvil's CLI JSON.
 *
 * The package owns the HTTP surface and the snapshot reader. It depends on no anvil
 * package and no runtime library, so it can be bundled into the single-file CLI without
 * widening the distribution's dependency surface.
 */

export {
  type ActionResult,
  type ActionStage,
  actionArgv,
  actionResult,
  DASHBOARD_ACTIONS,
  type DashboardAction,
  parseAction,
} from './actions.ts'
export { CSS, HTML, JS } from './assets.ts'
export {
  OFFICE_CSS,
  OFFICE_HTML,
  OFFICE_HTML_TEMPLATE,
  OFFICE_JS,
  OFFICE_PALETTE,
} from './office-assets.ts'
export {
  assignOfficeRooms,
  buildOfficeView,
  buildOfficeViewModel,
  initialOfficeImageState,
  OFFICE_CLIENT_SCRIPT,
  OFFICE_FALLBACK_NOTICE,
  OFFICE_HOSTED_CI_LABEL,
  OFFICE_ROOM_KEYS,
  OFFICE_ROOM_LABELS,
  type OfficeClaimView,
  type OfficeImageState,
  type OfficeImageStatus,
  type OfficeListEntry,
  type OfficeLiveness,
  type OfficePresentation,
  type OfficeRoomAssignment,
  type OfficeRoomKey,
  type OfficeRoomView,
  type OfficeViewItem,
  type OfficeViewModel,
  officeCardsForRoom,
  officeCardsForSlot,
  officeFallbackState,
  officeImageStateAfter,
  officeLiveness,
  officeLivenessSprite,
  officeLivenessText,
  officeSpriteClass,
} from './office-client.ts'
export {
  createOfficeServer,
  OFFICE_CSP,
  type OfficeServerHandle,
  type OfficeServerOptions,
  type OfficeServerTheme,
} from './office-server.ts'
export {
  type LoadOfficeSnapshotOptions,
  loadOfficeSnapshot,
  OFFICE_SLOT_NAMES,
  type OfficeSlotName,
  type OfficeSlotStatus,
  type OfficeSlotValidation,
  type OfficeSnapshot,
  type OfficeSnapshotSlot,
  type OfficeSourceResult,
  type OfficeSourceStatus,
} from './office-snapshot.ts'
export { createDashboardServer, type DashboardServerHandle, type DashboardServerOptions } from './server.ts'
export {
  type DashboardInvoke,
  type DashboardInvokeResult,
  type DashboardSnapshot,
  type DashboardSource,
  type LoadSnapshotOptions,
  loadSnapshot,
  type StagedFileView,
  type StagedView,
} from './snapshot.ts'
export {
  buildTaskBrief,
  buildTaskHandoff,
  buildTaskMap,
  MAX_TASK_TEXT,
  type TaskBlocker,
  type TaskBrief,
  type TaskBriefInput,
  type TaskCheck,
  type TaskGate,
  type TaskHandoff,
  TaskInputError,
  type TaskMap,
  type TaskMapEdge,
  type TaskMapNode,
  type TaskStartItem,
  type TaskWorkflowReference,
} from './task.ts'
export {
  bundledOfficeAtlas,
  OFFICE_ATLAS_CELL_SIZE,
  OFFICE_ATLAS_COLUMNS,
  OFFICE_ATLAS_ROWS,
  OFFICE_ATLAS_SLOTS,
  OFFICE_ATLAS_TILE_HEIGHT,
  OFFICE_ATLAS_TILE_WIDTH,
  OFFICE_DEFAULT_ATLAS_MAX_BYTES,
  OFFICE_THEME_LABEL_KEYS,
  OFFICE_THEME_MAX_JSON_BYTES,
  OFFICE_THEME_MAX_PIXELS,
  OFFICE_THEME_MAX_PNG_BYTES,
  OFFICE_THEME_MAX_SIDE,
  OFFICE_THEME_MAX_TEXT_CODE_POINTS,
  OFFICE_THEME_MIN_ATLAS_SIDE,
  type OfficeAtlasSlot,
  type OfficeAtlasSlotName,
  type OfficePngHeader,
  OfficeThemeError,
  type OfficeThemeErrorCategory,
  type OfficeThemeLabelKey,
  type OfficeThemeManifest,
  parseOfficePngHeader,
  parseOfficeThemeDocument,
} from './theme.ts'
