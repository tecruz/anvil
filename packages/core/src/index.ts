/**
 * @anvil/core -- shared types, config resolution, output contract, git discovery.
 *
 * Runtime dependencies: none. Everything here is Node built-ins.
 */

export {
  type FlagSpec,
  type FlagSpecs,
  getBool,
  getList,
  getString,
  type ParsedArgs,
  parseCliArgs,
  tokenizeCommand,
} from './args.ts'
export {
  type AnvilConfig,
  CONFIG_DIR_NAME,
  CONFIG_FILE_NAME,
  type ConfigSource,
  type ConfigSourceKind,
  type DeclaredAccess,
  type DeclaredAccessKind,
  type DeclaredArch,
  type DeclaredCommand,
  type DeclaredCommandKind,
  type DeclaredCredential,
  type DeclaredEnvVar,
  type DeclaredGpuVendor,
  type DeclaredHardware,
  type DeclaredPlatform,
  type DeclaredReference,
  type DeclaredReferenceScope,
  type DeclaredService,
  type DeclaredTool,
  defaultConfig,
  ensureParentDir,
  globalConfigPath,
  isSafeDevicePath,
  type LoadConfigOptions,
  loadConfig,
  mergeConfig,
  type ProjectConfig,
  type ResolvedConfig,
  repoConfigPath,
  SCHEMA_URL,
  starterConfigJson,
  stateDir,
} from './config.ts'
export { SHIP_GUARD_ENV } from './constants.ts'
export {
  AnvilError,
  type AnvilErrorOptions,
  ErrorCode,
  type ErrorCodeValue,
  ExitCode,
  type ExitCodeValue,
  isAnvilError,
  toAnvilError,
} from './errors.ts'
export {
  isExecutableFile,
  isUnsafeArgument,
  markProcessTermination,
  needsVerbatimArguments,
  type ProcessResult,
  type ProcessTerminationFacts,
  probeCommandVersion,
  processTerminationEstablished,
  processTerminationFacts,
  quoteForCmd,
  type ResolvedCommand,
  type RunProcessOptions,
  resolveCommand,
  runProcess,
  spawnArgv,
  systemTaskkillPath,
  TEARDOWN_UNCERTAIN_CODE,
  type TeardownResult,
  WINDOWS_EXECUTABLE_EXTENSIONS,
  windowsTreeKillMode,
} from './exec.ts'
export {
  type Envelope,
  emitFailure,
  emitJson,
  type FailureEnvelope,
  failure,
  makeStyle,
  renderKeyValues,
  renderTable,
  type Style,
  type SuccessEnvelope,
  shouldUseColor,
  success,
  type WriteOptions,
} from './output.ts'
export { pathWithin } from './paths.ts'
export {
  SCHEMA_VERSION,
  type SchemaVersion,
  VERSION,
} from './version.ts'
export {
  compareVersions,
  isValidVersionRange,
  parseVersion,
  satisfiesVersionRange,
  type Version,
} from './version-range.ts'
