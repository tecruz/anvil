/**
 * The CLI-owned OpenCode invocation for a dispatched agent (ADR-0030, ADR-0033 slice 3).
 *
 * The browser and the repository choose nothing here: the agent, the model and the
 * permissions are fixed in this module, and the configuration is passed inline so no
 * project file, plugin or MCP server is read. The environment is an allowlist, not the
 * inherited one, and the only network route is the in-sandbox forwarder port.
 *
 * The permission set is a second layer, never the containment: the OS sandbox is what
 * restricts what a tool can reach.
 */

import { isAbsolute, join } from 'node:path'

/** The one agent the launch runs, defined only by the CLI-owned config. */
export const DISPATCH_AGENT_ID = 'anvil-dispatch'
/** The fixed model. Changing it is a reviewed change to ADR-0033. */
export const DISPATCH_MODEL = 'openrouter/anthropic/claude-sonnet-5.5'
/** The model provider's host, the only host the dispatch proxy may reach. */
export const DISPATCH_MODEL_HOST = 'openrouter.ai'
/** The credential's name. Only its value is passed, never any other provider credential. */
export const DISPATCH_MODEL_CREDENTIAL = 'OPENROUTER_API_KEY'

/**
 * The CLI-owned OpenCode config, as inline JSON (`OPENCODE_CONFIG_CONTENT`).
 *
 * Deny by default, then allow only reading and editing the claim worktree and running its
 * verify commands; fetching the web or driving a browser is denied. No plugin, MCP server
 * or project instruction file is named here.
 */
export function dispatchAgentConfig(model: string = DISPATCH_MODEL): string {
  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    model,
    agent: {
      [DISPATCH_AGENT_ID]: {
        model,
        permission: {
          '*': 'deny',
          read: 'allow',
          edit: 'allow',
          bash: 'allow',
          webfetch: 'deny',
          browser: 'deny',
        },
      },
    },
  }
  if (model !== DISPATCH_MODEL) {
    // The smoke test's free model is not in OpenCode's model registry, so the CLI-owned
    // config declares it under the provider it is reached through. The provider is the
    // first segment of `provider/model`; the registry key is the rest.
    const separator = model.indexOf('/')
    if (separator > 0) {
      const providerID = model.slice(0, separator)
      const modelID = model.slice(separator + 1)
      config.provider = { [providerID]: { models: { [modelID]: { name: `smoke ${modelID}` } } } }
    }
  }
  return JSON.stringify(config)
}

export interface DispatchAgentCommandOptions {
  /** The resolved absolute OpenCode executable. */
  opencodeBinary: string
  /** The loopback port the in-sandbox forwarder listens on. */
  proxyPort: number
  /** The claim worktree, the child's working directory. */
  worktree: string
  /**
   * The order-specific prompt as the child will read it: an absolute path inside the
   * sandbox, not a mutable host pathname. The launch binds the approved artifact there
   * read-only by descriptor.
   */
  promptPath: string
  /** The private HOME the child gets; inside the sandbox it is an empty tmpfs path. */
  homeDir: string
  /** The OpenCode config directory the child gets. */
  configDir: string
  /** The model credential's value. It is passed under its fixed name only. */
  modelCredential: string
  /** Host values the child still needs, such as PATH and SystemRoot. */
  base: Readonly<Record<string, string>>
  /**
   * Test seam only: the opt-in smoke test names a free model. Production never passes
   * this, so the fixed {@link DISPATCH_MODEL} is what a real launch runs.
   */
  model?: string
}

export interface DispatchAgentCommand {
  file: string
  args: string[]
  env: Record<string, string>
}

/**
 * Build the exact invocation. It is `opencode run` with no `--auto`, `--dir` or
 * `--worktree`, and the message only points at the prompt artifact.
 */
export function dispatchAgentCommand(options: DispatchAgentCommandOptions): DispatchAgentCommand {
  if (!isAbsolute(options.opencodeBinary)) {
    throw new Error(`The OpenCode binary must be an absolute path: ${options.opencodeBinary}`)
  }
  if (!isAbsolute(options.worktree) || !isAbsolute(options.promptPath)) {
    throw new Error('The worktree and the prompt path must be absolute paths')
  }
  if (options.promptPath === options.worktree) {
    throw new Error('The prompt path must name an artifact, not the worktree')
  }
  if (!Number.isInteger(options.proxyPort) || options.proxyPort < 1 || options.proxyPort > 65_535) {
    throw new Error(`The proxy port must be an integer from 1 to 65535: ${String(options.proxyPort)}`)
  }
  if (options.modelCredential === '') {
    throw new Error(`The model credential (${DISPATCH_MODEL_CREDENTIAL}) is empty`)
  }

  const model = options.model ?? DISPATCH_MODEL
  const env: Record<string, string> = {
    ...options.base,
    HOME: options.homeDir,
    // The private dirs are inside the sandbox's empty tmpfs HOME, so nothing written here
    // reaches the host.
    XDG_CONFIG_HOME: join(options.homeDir, '.config'),
    XDG_DATA_HOME: join(options.homeDir, '.local', 'share'),
    XDG_CACHE_HOME: join(options.homeDir, '.cache'),
    XDG_STATE_HOME: join(options.homeDir, '.local', 'state'),
    // The config is the inline content; no project file, plugin or MCP server is read.
    OPENCODE_CONFIG_CONTENT: dispatchAgentConfig(model),
    OPENCODE_CONFIG_DIR: options.configDir,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    // No self-update or model-list fetch: the network route is the proxy, and the run
    // is not allowed to widen what it does.
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    // The only route out of the sandbox is the forwarder on loopback.
    HTTPS_PROXY: `http://127.0.0.1:${String(options.proxyPort)}`,
    [DISPATCH_MODEL_CREDENTIAL]: options.modelCredential,
  }

  return {
    file: options.opencodeBinary,
    args: [
      'run',
      '--agent',
      DISPATCH_AGENT_ID,
      '--model',
      model,
      // The structured stream the launch observes. Its permission-event contract is
      // documented in dispatch-events.ts, including the still-unverified pinned version.
      '--format',
      'json',
      `Read ${options.promptPath} for the task, acceptance criteria and verify commands.`,
    ],
    env,
  }
}
