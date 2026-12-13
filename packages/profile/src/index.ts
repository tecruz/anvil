/**
 * @anvil/profile -- stack detection producing a ProjectProfile.
 *
 * Signature-based and non-executing: reads files, never runs a build. Safe on a repo you
 * have never seen and cannot modify.
 */

export {
  type BuildProfileOptions,
  type BuildProfileResult,
  buildProfile,
} from './build.ts'
export {
  addCommand,
  addLanguage,
  addModule,
  addRisk,
  addStack,
  addTool,
  type Detector,
  type DetectorContext,
  filesUnder,
  hasAnyFile,
  hasFile,
  hasFileUnder,
  type ProfileDraft,
  priorityOf,
  setFlag,
  setMonorepo,
} from './detector.ts'
export { androidDetector, kotlinMultiplatformDetector } from './detectors/android.ts'
export { ecosystemDetectors } from './detectors/ecosystems.ts'
export {
  additionalDetectors,
  elixirDetector,
  frontendDetector,
  phpDetector,
  rubyDetector,
  swiftDetector,
  terraformDetector,
} from './detectors/more.ts'
export { nodeDetector } from './detectors/node.ts'
export { pythonDetector } from './detectors/python.ts'
export { profileWarnings } from './diagnostics.ts'
export {
  addRiskHeuristics,
  COMMAND_RUNNERS,
  type DocumentedCommand,
  detectDocs,
  detectDocumentedCommands,
  detectGenericTooling,
  detectInstructionFiles,
  detectWorkflowEnvironment,
  detectWorkflowReferences,
  globToRegExp,
  makefileTargets,
  matchesAny,
  matchesGlob,
  mentionsRunner,
  runnerAlternation,
} from './general.ts'
export {
  asObject,
  asString,
  asStringArray,
  evidence,
  findLine,
  looseVersion,
  parseJsonc,
  readJson,
  readJsonc,
} from './manifest.ts'
export {
  detectTrackerCandidates,
  TRACKER_LIMITS,
  type TrackerCandidate,
  type TrackerConfidence,
  type TrackerDetection,
  type TrackerEvidence,
  type TrackerKind,
  type TrackerState,
} from './trackers.ts'
export {
  type CommandEntry,
  type CommandKind,
  type CommandSource,
  type Commands,
  type Docs,
  emptyProfile,
  type InstructionFile,
  type Language,
  type Module,
  type Monorepo,
  type MonorepoTool,
  normalizeRelPath,
  type ProfileDiagnostics,
  type ProfileReadFailure,
  type ProjectProfile,
  type RiskLevel,
  type RiskPath,
  type SchemaVersion,
  type Stack,
  type Tooling,
  toPosix,
  type Vcs,
  type VcsHost,
  type WorkflowEnvironmentReference,
  type WorkflowReference,
} from './types.ts'
export {
  type VerificationCommand,
  type VerificationPlan,
  type VerificationSource,
  verificationPlan,
} from './verify-plan.ts'
export {
  createProfileReadBoundary,
  DEFAULT_MAX_FILES,
  extensionOf,
  firstExisting,
  HIDDEN_DIR_ALLOW,
  type ProfileLstatKind,
  type ProfileReadBoundary,
  readText,
  SKIP_DIRS,
  SKIP_TEST_DATA_DIRS,
  walkFiles,
} from './walk.ts'
