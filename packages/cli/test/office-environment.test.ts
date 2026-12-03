import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { clearGitRepositoryOverrides } from '@anvil/git'
import { officeGitEnvironment } from '../src/office/environment.ts'

describe('office Git environment', () => {
  test('office Git environment clears repository selectors and config injectors case-insensitively', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/bin',
      HOME: '/home/test',
      ANVIL_CONFIG_HOME: '/config',
      ANVIL_TEST_SENTINEL: 'kept',
      GIT_DIR: '/decoy/.git',
      git_work_tree: '/decoy',
      GIT_COMMON_DIR: '/decoy/.git',
      GIT_INDEX_FILE: '/decoy/index',
      GIT_OBJECT_DIRECTORY: '/decoy/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/decoy/alternates',
      GIT_NAMESPACE: 'decoy',
      GIT_PREFIX: 'decoy',
      GIT_CEILING_DIRECTORIES: '/decoy',
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: '/decoy',
      git_config_count: '1',
      git_config_key_12: 'core.worktree',
      git_config_value_12: '/decoy',
      GIT_CONFIG_PARAMETERS: "'core.worktree'='/decoy'",
      GIT_CONFIG_GLOBAL: '/home/test/.gitconfig',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_SYSTEM: '/etc/gitconfig',
    }

    const cleared = officeGitEnvironment(env)

    assert.equal(cleared.PATH, '/bin')
    assert.equal(cleared.HOME, '/home/test')
    assert.equal(cleared.ANVIL_CONFIG_HOME, '/config')
    assert.equal(cleared.ANVIL_TEST_SENTINEL, 'kept')
    assert.equal(cleared.GIT_CONFIG_GLOBAL, '/home/test/.gitconfig')
    assert.equal(cleared.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(cleared.GIT_CONFIG_SYSTEM, '/etc/gitconfig')

    for (const key of Object.keys(cleared)) {
      assert.doesNotMatch(
        key,
        /^(?:git_dir|git_work_tree|git_common_dir|git_index_file|git_object_directory|git_alternate_object_directories|git_namespace|git_prefix|git_ceiling_directories|git_discovery_across_filesystem|git_config_count|git_config_key_\d+|git_config_value_\d+|git_config_parameters)$/i,
        key,
      )
    }

    // The input is not mutated for a later caller that still needs the original values.
    assert.equal(env.GIT_DIR, '/decoy/.git')
    assert.equal(env.GIT_CONFIG_COUNT, '1')
  })

  test('an inherited marker in any case is replaced by the canonical marker', () => {
    const cleared = officeGitEnvironment({
      PATH: '/bin',
      anvil_internal_portfolio_read: '0',
      ANVIL_Internal_Portfolio_Read: '0',
    })

    assert.equal(cleared.ANVIL_INTERNAL_PORTFOLIO_READ, '1')
    const markerKeys = Object.keys(cleared).filter((key) => key.toLowerCase() === 'anvil_internal_portfolio_read')
    assert.deepEqual(markerKeys, ['ANVIL_INTERNAL_PORTFOLIO_READ'])
  })

  test('the PR 1 repository override helper keeps ordinary config injectors intact', () => {
    // officeGitEnvironment is additive: it must not change the single-repo helper's contract.
    const env = {
      GIT_DIR: '/decoy/.git',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: '/decoy',
      GIT_CONFIG_PARAMETERS: "'core.worktree'='/decoy'",
    }
    const cleared = clearGitRepositoryOverrides(env)
    assert.equal(cleared.GIT_DIR, undefined)
    assert.equal(cleared.GIT_CONFIG_COUNT, '1')
    assert.equal(cleared.GIT_CONFIG_KEY_0, 'core.worktree')
    assert.equal(cleared.GIT_CONFIG_VALUE_0, '/decoy')
    assert.equal(cleared.GIT_CONFIG_PARAMETERS, "'core.worktree'='/decoy'")
  })
})
