import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync, spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const entrypoint = path.join(root, 'bin', 'clean-merged-branches.sh')
const cronEntrypoint = path.join(root, 'bin', 'clean-merged-branches-cron.sh')
const defaultGhBin = path.join(os.tmpdir(), `clean-merged-branches-gh-${process.pid}`)
const defaultGh = path.join(defaultGhBin, 'gh')
mkdirSync(defaultGhBin, { recursive: true })
writeFileSync(defaultGh, "#!/bin/sh\nprintf '%s\\n' '[]'\n")
chmodSync(defaultGh, 0o755)

function run(command, args, options = {}) {
  const { env, clearEnv = [], prependPath = [], ...spawnOptions } = options
  const childEnv = { ...process.env, ...env }
  for (const name of clearEnv) delete childEnv[name]
  if (!clearEnv.includes('PATH')) {
    const inheritedPath = process.env.PATH || ''
    const hasConfiguredPath = env && Object.hasOwn(env, 'PATH')
    const configuredPath = hasConfiguredPath ? env.PATH || '' : inheritedPath
    if (!hasConfiguredPath || configuredPath === inheritedPath) {
      childEnv.PATH = [defaultGhBin, inheritedPath].filter(Boolean).join(path.delimiter)
    } else if (inheritedPath && configuredPath.endsWith(`${path.delimiter}${inheritedPath}`)) {
      const customPath = configuredPath.slice(0, -(inheritedPath.length + path.delimiter.length))
      childEnv.PATH = [customPath, defaultGhBin, inheritedPath].filter(Boolean).join(path.delimiter)
    } else {
      childEnv.PATH = [configuredPath, defaultGhBin].filter(Boolean).join(path.delimiter)
    }
  }
  if (!clearEnv.includes('PATH') && prependPath.length > 0) {
    childEnv.PATH = [...prependPath, childEnv.PATH || ''].filter(Boolean).join(path.delimiter)
  }
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...spawnOptions,
    env: childEnv,
  })
}

function must(result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout || result.error || 'process did not start'}`)
  return result
}

function git(repo, args) {
  return must(run('git', ['-C', repo, ...args]), `git ${args.join(' ')}`)
}

async function makeCommittedRepo(parent, name = 'repo') {
  const repo = path.join(parent, name)
  await mkdir(repo, { recursive: true })
  must(run('git', ['init', '-q', repo]), 'git init')
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'user.name', 'cleanup-test'])
  await writeFile(path.join(repo, 'README'), 'fixture\n')
  git(repo, ['add', 'README'])
  git(repo, ['commit', '-qm', 'fixture'])
  return repo
}

async function addPrunableWorktree(repo) {
  const worktree = path.join(repo, '.worktree', 'stale')
  await mkdir(path.dirname(worktree), { recursive: true })
  git(repo, ['worktree', 'add', '-q', '-b', 'stale', worktree, 'HEAD'])
  await rm(worktree, { recursive: true, force: true })
  return worktree
}

async function makeRemoteCandidateRepo(parent, host = 'github.com') {
  const repo = await makeCommittedRepo(parent)
  const remote = path.join(parent, 'origin.git')
  const remoteUrl = `https://${host}/owner/repo.git`
  await mkdir(path.dirname(remote), { recursive: true })
  must(run('git', ['init', '-q', '--bare', remote]), 'git init bare remote')
  git(repo, ['branch', '-M', 'main'])
  git(repo, ['remote', 'add', 'origin', remoteUrl])
  git(repo, ['config', `url.${remote}.insteadOf`, remoteUrl])
  git(repo, ['push', '-q', '-u', 'origin', 'main'])
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  const worktree = path.join(repo, '.worktree', 'feature')
  await mkdir(path.dirname(worktree), { recursive: true })
  git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree, 'main'])
  await writeFile(path.join(worktree, 'feature.txt'), 'feature\n')
  git(worktree, ['add', 'feature.txt'])
  git(worktree, ['commit', '-qm', 'feature'])
  return { repo, worktree }
}

function mergeCandidateIntoMain(repo) {
  git(repo, ['merge', '--no-ff', '-qm', 'merge feature', 'feature'])
  git(repo, ['push', '-q', 'origin', 'main'])
  git(repo, ['fetch', '-q', 'origin', 'main'])
}

function squashMergeCandidateIntoMain(repo) {
  git(repo, ['merge', '--squash', 'feature'])
  git(repo, ['commit', '-qm', 'squash merge feature'])
  git(repo, ['push', '-q', 'origin', 'main'])
  git(repo, ['fetch', '-q', 'origin', 'main'])
}

function mergeRemoteWithoutRefreshingLocalDefault(repo) {
  const base = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
  git(repo, ['merge', '--no-ff', '-qm', 'merge feature remotely', 'feature'])
  git(repo, ['push', '-q', 'origin', 'main'])
  git(repo, ['reset', '--hard', '-q', base])
  git(repo, ['update-ref', 'refs/remotes/origin/main', base])
  return { base }
}

async function installProcessInjectionTools(fixtureRoot, candidate, stage, failRestore = false, recoveryRef = '') {
  const fakeBin = path.join(fixtureRoot, 'bin')
  const pidFile = path.join(fixtureRoot, 'injected-process.pid')
  const fakeDocker = path.join(fakeBin, 'docker')
  const fakeGit = path.join(fakeBin, 'git')
  const realGit = run('which', ['git']).stdout.trim()
  const processExecutable = process.execPath
  await mkdir(fakeBin, { recursive: true })
  await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
  await writeFile(fakeGit, `#!/bin/sh
if [ "$CLEANUP_TEST_FAIL_RESTORE" = "1" ] && [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "move" ] && [ "$8" = "$CLEANUP_TEST_CANDIDATE" ]; then
  case "$7" in "$CLEANUP_TEST_ROOT"/.cleanup-repo-feature-*) exit 0 ;; esac
fi
start_process() {
  [ -e "$CLEANUP_TEST_PID_FILE" ] && return
  target=$1
  ( cd "$target" || exit 99; exec "$CLEANUP_TEST_PROCESS_EXECUTABLE" -e 'setInterval(() => {}, 1000)' ) >/dev/null 2>&1 &
  process_pid=$!
  printf '%s\\n' "$process_pid" > "$CLEANUP_TEST_PID_FILE"
  attempt=0
  while [ ! -r "/proc/$process_pid/status" ] && [ "$attempt" -lt 100 ]; do
    sleep 0.01
    attempt=$((attempt + 1))
  done
}
if [ "$CLEANUP_TEST_STAGE" = "status-failure" ] && [ "$1" = "-C" ] && [ "$3" = "-c" ] && [ "$5" = "status" ]; then
  case "$2" in "$CLEANUP_TEST_ROOT"/.cleanup-repo-feature-*) printf "%s\\n" "injected status failure" >&2; exit 42 ;; esac
fi
if [ "$CLEANUP_TEST_STAGE" = "before-remove" ] && [ "$1" = "-C" ] && [ "$3" = "update-ref" ] && [ "$4" = "--stdin" ]; then
  for quarantine in "$CLEANUP_TEST_ROOT"/.cleanup-repo-feature-*; do
    [ -d "$quarantine" ] || continue
    start_process "$quarantine"
    break
  done
fi
if [ "$CLEANUP_TEST_STAGE" = "before-recovery-ref-prepare" ] && [ "$1" = "-C" ] && [ "$3" = "update-ref" ] && [ "$4" = "--stdin" ]; then
  "$CLEANUP_TEST_REAL_GIT" -C "$2" update-ref -d "$CLEANUP_TEST_RECOVERY_REF" || exit 98
fi
"$CLEANUP_TEST_REAL_GIT" "$@"
result=$?
if [ "$result" -ne 0 ]; then exit "$result"; fi
if [ "$CLEANUP_TEST_STAGE" = "after-quarantine-drop-recovery-ref" ] && [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "move" ] && [ "$7" = "$CLEANUP_TEST_CANDIDATE" ]; then
  "$CLEANUP_TEST_REAL_GIT" -C "$2" update-ref -d "$CLEANUP_TEST_RECOVERY_REF" || exit 98
fi
if [ "$CLEANUP_TEST_STAGE" = "after-quarantine" ] && [ "$1" = "-C" ] && [ "$3" = "worktree" ] && [ "$4" = "move" ] && [ "$7" = "$CLEANUP_TEST_CANDIDATE" ]; then
  case "$8" in "$CLEANUP_TEST_ROOT"/.cleanup-repo-feature-*) start_process "$8" ;; esac
fi
if [ "$CLEANUP_TEST_STAGE" = "before-clean" ] && [ "$1" = "-C" ] && [ "$3" = "ls-files" ]; then
  case "$2" in "$CLEANUP_TEST_ROOT"/.cleanup-repo-feature-*) start_process "$2" ;; esac
fi
exit "$result"
`)
  await chmod(fakeDocker, 0o755)
  await chmod(fakeGit, 0o755)
  return {
    pidFile,
    options: {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
        CLEANUP_TEST_CANDIDATE: candidate,
        CLEANUP_TEST_FAIL_RESTORE: failRestore ? '1' : '0',
        CLEANUP_TEST_PID_FILE: pidFile,
        CLEANUP_TEST_REAL_GIT: realGit,
        CLEANUP_TEST_ROOT: fixtureRoot,
        CLEANUP_TEST_RECOVERY_REF: recoveryRef,
        CLEANUP_TEST_PROCESS_EXECUTABLE: processExecutable,
        CLEANUP_TEST_STAGE: stage,
      },
    },
  }
}

async function stopInjectedProcess(pidFile) {
  const pidText = await readFile(pidFile, 'utf8').catch(() => '')
  const pid = Number(pidText.trim())
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

function noOpenPullRequestFixture(head, overrides = {}) {
  return {
    number: 17,
    url: 'https://github.com/owner/repo/pull/17',
    state: 'OPEN',
    mergedAt: null,
    headRefName: 'feature',
    headRefOid: head,
    baseRefName: 'main',
    headRepository: { nameWithOwner: 'owner/repo' },
    mergeCommit: null,
    ...overrides,
  }
}

test('requires exactly one explicit --root occurrence for no-open-PR mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-duplicate-root-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, ghLog, [])

    for (const rootArgs of [
      ['--root', fixtureRoot, '--root', fixtureRoot],
      [`--root=${fixtureRoot}`, '--root', path.join(fixtureRoot, 'other')],
    ]) {
      const result = run(entrypoint, ['--repo', repo, ...rootArgs, '--prune-no-open-pr-worktrees', '--json'], {
        env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
      })
      assert.equal(result.status, 2, result.stderr || result.stdout || result.error || 'duplicate --root must be rejected')
      assert.match(result.stderr, /requires exactly one explicit --root/)
      assert.equal(existsSync(worktree), true)
    }
    assert.equal((await ghCalls(ghLog)).length, 0)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports no-open-PR dry-run safety policy in human-readable output', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-text-output-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, ghLog, [])
    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error)
    assert.match(result.stdout, /local branches are preserved/i)
    assert.match(result.stdout, /process-use checks are not run during dry-run/i)
    assert.match(result.stdout, /ignored node_modules paths are removed.*other ignored content is retained and causes a skip/i)
    assert.equal(existsSync(worktree), true)
    assert.equal((await ghCalls(ghLog)).length, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps unmerged worktrees by default and prunes explicit non-PR worktrees without deleting their branch', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-non-pr-worktrees-dry-run-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    git(repo, ['branch', 'already-merged', 'main'])
    const mainHead = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/origin/stale-no-open-pr', mainHead])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const defaultLog = path.join(fixtureRoot, 'gh-default.log')
    await writeLoggingGh(fakeBin, defaultLog, [])
    const options = {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    }

    const defaultRun = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--json'], options)
    assert.equal(defaultRun.status, 0, defaultRun.stderr || defaultRun.stdout || defaultRun.error || 'process did not start')
    const defaultSummary = JSON.parse(defaultRun.stdout)
    const defaultResult = defaultSummary.results.find((item) => item.path === worktree)
    assert.equal(Object.hasOwn(defaultSummary, 'prune_no_open_pr_worktrees'), false)
    assert.equal(defaultResult?.action, 'skip')
    assert.equal(defaultResult?.reason, 'merge-evidence-not-found')
    assert.equal(defaultSummary.results.some((item) => item.target === 'remote-tracking-ref' && item.branch === 'origin/stale-no-open-pr' && item.action === 'would-prune'), true)
    assert.equal(defaultSummary.results.some((item) => item.target === 'branch' && item.branch === 'already-merged' && item.action === 'would-delete'), true)
    assert.ok((await ghCalls(defaultLog)).every((call) => /--author @me(?: |$)/.test(call)))

    const enabledLog = path.join(fixtureRoot, 'gh-enabled.log')
    await writeLoggingGh(fakeBin, enabledLog, [])
    const enabledRun = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], options)
    assert.equal(enabledRun.status, 0, enabledRun.stderr || enabledRun.stdout || enabledRun.error || 'process did not start')
    const enabledSummary = JSON.parse(enabledRun.stdout)
    const enabledResult = enabledSummary.results.find((item) => item.path === worktree)
    assert.equal(enabledSummary.prune_no_open_pr_worktrees, true)
    assert.equal(enabledSummary.no_open_pr_policy?.local_branches, 'preserved')
    assert.equal(enabledSummary.no_open_pr_policy?.process_usage_check, 'not-run-dry-run')
    assert.match(enabledSummary.no_open_pr_policy?.ignored_content || '', /node_modules/)
    assert.equal(enabledSummary.would_delete, 1)
    assert.equal(enabledResult?.action, 'would-delete')
    assert.equal(enabledResult?.reason, 'no-open-pr')
    assert.equal(enabledResult?.evidence?.method, 'no-open-pr')
    assert.equal(enabledResult?.branch_will_be_deleted, false)
    assert.equal(enabledResult?.branch_will_be_preserved, true)
    assert.equal(enabledResult?.process_usage_check, 'not-run-dry-run')
    assert.equal(enabledSummary.results.some((item) => item.target === 'branch'), false)
    assert.equal(enabledSummary.results.some((item) => item.target === 'remote-tracking-ref'), false)
    const enabledCalls = await ghCalls(enabledLog)
    assert.ok(enabledCalls.length > 0)
    assert.ok(enabledCalls.every((call) => !/--author/.test(call) && /--head feature(?: |$)/.test(call)), JSON.stringify(enabledCalls))
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/stale-no-open-pr'])
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/already-merged'])
    assert.equal(existsSync(worktree), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a no-open-PR cleanup candidate when any author has an open PR, including forks', async () => {
  for (const [label, headRepository] of [['fork', { nameWithOwner: 'contributor/repo' }], ['deleted-fork', null], ['same-repository', { nameWithOwner: 'owner/repo' }]]) {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), `clean-no-open-pr-${label}-protection-`))
    try {
      const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
      const head = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
      const fakeBin = path.join(fixtureRoot, 'bin')
      await mkdir(fakeBin, { recursive: true })
      const ghLog = path.join(fixtureRoot, 'gh.log')
      await writeLoggingGh(fakeBin, ghLog, [noOpenPullRequestFixture(head, { headRepository })])
      for (const args of [['--json'], ['--apply', '--json']]) {
        const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', ...args], {
          env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
        })

        assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout || result.error || 'process did not start'}`)
        const summary = JSON.parse(result.stdout)
        const candidate = summary.results.find((item) => item.path === worktree)
        assert.equal(candidate?.action, 'skip', label)
        assert.equal(candidate?.reason, 'open-pull-request', label)
        assert.match(candidate?.detail || '', /open PR #17 protects feature/)
        assert.equal(existsSync(worktree), true)
        assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
      }
      const calls = await ghCalls(ghLog)
      assert.ok(calls.length > 0)
      assert.ok(calls.every((call) => !/--author/.test(call) && /--head feature(?: |$)/.test(call)), JSON.stringify(calls))
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('fails closed when the no-open-PR query fails, is invalid, or reaches its limit', async () => {
  const cases = [
    ['query-failure', 'github-query-failed', async (fakeBin) => {
      await writeLoggingGh(fakeBin, path.join(fakeBin, '..', 'gh.log'), [])
      await writeFile(path.join(fakeBin, 'gh'), '#!/bin/sh\nprintf "%s\\n" "simulated gh failure" >&2\nexit 42\n')
    }],
    ['invalid-response', 'github-invalid-response', async (fakeBin) => {
      await writeLoggingGh(fakeBin, path.join(fakeBin, '..', 'gh.log'), [])
      await writeFile(path.join(fakeBin, 'gh'), '#!/bin/sh\nprintf "%s\\n" "{}"\n')
    }],
    ['truncated', 'github-query-truncated', async (fakeBin, head) => {
      const pulls = Array.from({ length: 100 }, (_, index) => noOpenPullRequestFixture(head, {
        number: index + 1,
        url: `https://github.com/owner/repo/pull/${index + 1}`,
        state: 'CLOSED',
      }))
      await writeLoggingGh(fakeBin, path.join(fakeBin, '..', 'gh.log'), pulls)
    }],
  ]
  for (const [label, reason, installGh] of cases) {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), `clean-no-open-pr-${label}-`))
    try {
      const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
      const head = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
      const fakeBin = path.join(fixtureRoot, 'bin')
      await mkdir(fakeBin, { recursive: true })
      await installGh(fakeBin, head)
      await chmod(path.join(fakeBin, 'gh'), 0o755)
      for (const args of [['--json'], ['--apply', '--json']]) {
        const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', ...args], {
          env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
        })

        assert.equal(result.status, 1, `${label}: ${result.stderr || result.stdout || result.error || 'process did not start'}`)
        const summary = JSON.parse(result.stdout)
        const candidate = summary.results.find((item) => item.path === worktree)
        assert.equal(candidate?.action, 'error', label)
        assert.equal(candidate?.reason, reason, label)
        assert.equal(summary.would_delete, 0)
        assert.equal(summary.deleted, 0)
        assert.equal(existsSync(worktree), true)
        assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
      }
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('recovers from a transient GitHub 504 and preserves open-PR protection', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-github-504-retry-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeHttp504SequenceGh(fakeBin, ghLog, [noOpenPullRequestFixture(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim())], 1)

    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
      prependPath: [fakeBin],
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => {
      return item.path === worktree
    })
    assert.equal(candidate?.action, 'skip')
    assert.equal(candidate?.reason, 'open-pull-request')
    assert.equal(summary.errors, 0)
    assert.equal(summary.deleted, 0)
    assert.equal(existsSync(worktree), true)
    assert.equal((await ghCalls(ghLog)).length, 2)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fails closed after GitHub 504 retries are exhausted', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-github-504-exhausted-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeHttp504SequenceGh(fakeBin, ghLog, [noOpenPullRequestFixture(head)], 3)

    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--apply', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
      prependPath: [fakeBin],
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => {
      return item.path === worktree
    })
    assert.equal(candidate?.action, 'error')
    assert.equal(candidate?.reason, 'github-query-failed')
    assert.match(candidate?.detail || '', /HTTP 504/)
    assert.equal(summary.deleted, 0)
    assert.equal(existsSync(worktree), true)
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal((await ghCalls(ghLog)).length, 2)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('allows install-generated node_modules in no-open-PR mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-node-modules-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'node_modules/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore install-generated dependencies'])
    const installedFile = path.join(worktree, 'node_modules', 'example-package', 'index.js')
    await mkdir(path.dirname(installedFile), { recursive: true })
    await writeFile(installedFile, 'module.exports = true\n')
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.path === worktree)
    assert.equal(candidate?.action, 'would-delete')
    assert.equal(candidate?.reason, 'no-open-pr')
    assert.equal(candidate?.branch_will_be_deleted, false)
    assert.equal(candidate?.branch_will_be_preserved, true)
    assert.equal(candidate?.ignored_files, '1 ignored path')
    assert.equal(candidate?.ignored_files_will_be_removed, '1 ignored path')
    assert.equal(existsSync(installedFile), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('retains non-install-generated ignored content on a no-open-PR cleanup candidate', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-ignored-files-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'node_modules/\nignored-cache/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'add ignored cache rule'])
    const installedFile = path.join(worktree, 'node_modules', 'example-package', 'index.js')
    await mkdir(path.dirname(installedFile), { recursive: true })
    await writeFile(installedFile, 'module.exports = true\n')
    const ignoredPath = path.join(worktree, 'ignored-cache', 'keep.txt')
    await mkdir(path.dirname(ignoredPath), { recursive: true })
    await writeFile(ignoredPath, 'keep me\n')
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    for (const args of [['--json'], ['--apply', '--json']]) {
      const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', ...args], {
        env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
      })

      assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
      const summary = JSON.parse(result.stdout)
      const candidate = summary.results.find((item) => item.path === worktree)
      assert.equal(candidate?.action, 'skip')
      assert.equal(candidate?.reason, 'ignored-files-present')
      assert.equal(existsSync(ignoredPath), true)
      assert.equal(existsSync(installedFile), true)
      assert.equal(existsSync(worktree), true)
      assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores and retains non-install-generated ignored content that appears before final removal in no-open-PR mode', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-late-ignored-content-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'ignored-cache/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore local generated cache'])
    const ignoredPathResult = run('git', ['-C', worktree, 'check-ignore', '--quiet', '--no-index', 'ignored-cache/late.txt'])
    assert.equal(ignoredPathResult.status, 0, 'late ignored-content fixture must ignore ignored-cache/late.txt')
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, ghLog, [])
    // 4回目のPR照会は削除直前の全author再検証で、その後の最終ignored content検査だけが検出できる。
    await writeFile(path.join(fakeBin, 'gh'), `#!/bin/sh
count=0
if [ -f '${ghLog}' ]; then
  count=$(wc -l < '${ghLog}')
fi
count=$((count + 1))
printf '%s\\n' "$*" >> '${ghLog}'
if [ "$count" -eq 4 ]; then
  for quarantine in '${repo}/.worktree/.cleanup-'*; do
    [ -d "$quarantine" ] || continue
    mkdir -p "$quarantine/ignored-cache"
    printf '%s\\n' 'late ignored content' > "$quarantine/ignored-cache/late.txt"
  done
fi
printf '%s\\n' '[]'
`)
    await chmod(path.join(fakeBin, 'gh'), 0o755)
    const result = run(entrypoint, ['--apply', '--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should preserve late ignored content')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.path === worktree)
    if (candidate?.reason === 'worktree-process-check-unavailable') {
      assert.equal(existsSync(worktree), true)
      assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
      t.skip('host process-use inspection is unavailable before the late-content race can be exercised')
      return
    }
    assert.equal(candidate?.action, 'skip', JSON.stringify(summary, null, 2))
    assert.equal(candidate?.reason, 'ignored-files-present')
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 4, JSON.stringify(calls))
    assert.ok(calls.every((call) => !/--author/.test(call)), JSON.stringify(calls))
    assert.equal(existsSync(path.join(worktree, 'ignored-cache', 'late.txt')), true)
    assert.equal(existsSync(worktree), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).some((line) => line === `worktree ${worktree}`), true)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores a no-open-PR candidate when a fork PR appears during final revalidation', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-late-fork-pr-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const branchHead = head
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const fakeGh = path.join(fakeBin, 'gh')
    const openForkPr = JSON.stringify([noOpenPullRequestFixture(head, { headRepository: { nameWithOwner: 'contributor/repo' } })])
    await mkdir(fakeBin, { recursive: true })
    await writeFile(fakeGh, `#!/bin/sh
count=0
if [ -f '${ghLog}' ]; then
  count=$(wc -l < '${ghLog}')
fi
count=$((count + 1))
printf '%s\\n' "$*" >> '${ghLog}'
if [ "$count" -eq 4 ]; then
  printf '%s\\n' '${openForkPr}'
else
  printf '%s\\n' '[]'
fi
`)
    await chmod(fakeGh, 0o755)

    const result = run(entrypoint, ['--apply', '--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })
    assert.ok(result.stdout, result.stderr || result.error || 'cleanup returned no JSON summary')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.path === worktree)
    if (candidate?.reason === 'worktree-process-check-unavailable' || candidate?.reason === 'worktree-in-use') {
      assert.equal(result.status, 0, result.stderr || JSON.stringify(summary, null, 2))
      assert.equal(candidate.action, 'skip')
      assert.equal(existsSync(worktree), true)
      assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
      t.skip(`host process-use inspection stopped before final PR revalidation (${candidate.reason})`)
      return
    }

    assert.equal(result.status, 1, JSON.stringify(summary, null, 2))
    assert.equal(summary.errors, 1)
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 4, JSON.stringify(calls))
    assert.ok(calls.every((call) => {
      return !/--author/.test(call) && /--head feature(?: |$)/.test(call)
    }), JSON.stringify(calls))
    assert.equal(candidate?.action, 'error', JSON.stringify(summary, null, 2))
    assert.equal(candidate?.reason, 'merge-evidence-changed-before-remove')
    assert.match(candidate?.detail || '', /open PR #17 now protects feature/)
    assert.equal(existsSync(worktree), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).some((line) => {
      return line === `worktree ${worktree}`
    }), true)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('uses root only for repository discovery and includes outside registered worktrees in no-open-PR mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-discovery-root-'))
  const externalWorktree = path.join(path.dirname(fixtureRoot), `${path.basename(fixtureRoot)}-repo-feature`)
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    git(repo, ['worktree', 'move', worktree, externalWorktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const options = { env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` } }

    const help = run(entrypoint, ['--help'], options)
    assert.equal(help.status, 0, help.stderr || help.stdout || help.error || 'process did not start')
    assert.match(help.stdout, /--root and GIT_REPOSITORIES_ROOT only control repository discovery/)
    assert.match(help.stdout, /--prune-no-open-pr-worktrees/)

    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.repositories_checked, 1)
    assert.equal(summary.root, fixtureRoot)
    const included = summary.results.find((item) => item.path === externalWorktree)
    assert.equal(included?.action, 'would-delete', JSON.stringify(summary, null, 2))
    assert.equal(included?.reason, 'no-open-pr')
    assert.equal(included?.branch_will_be_preserved, true)
    assert.equal(summary.results.some((item) => item.reason === 'outside-managed-worktree-root'), false)
    assert.equal(existsSync(externalWorktree), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
  } finally {
    await rm(externalWorktree, { recursive: true, force: true })
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('apply removes a no-open-PR worktree without deleting its branch when process checks permit it', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-worktrees-apply-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'node_modules/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore install-generated dependencies'])
    const installedFile = path.join(worktree, 'node_modules', 'example-package', 'index.js')
    await mkdir(path.dirname(installedFile), { recursive: true })
    await writeFile(installedFile, 'module.exports = true\n')
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/origin/stale-no-open-pr', branchHead])
    git(repo, ['branch', 'unattached-merged', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])
    const result = run(entrypoint, ['--apply', '--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.no_open_pr_policy?.process_usage_check, 'confirmed-use-blocks; inspection-gaps-warn')
    const candidate = summary.results.find((item) => item.path === worktree)
    if (candidate?.action === 'deleted') {
      assert.equal(candidate.reason, 'no-open-pr')
      assert.equal(candidate.branch_deleted, false)
      assert.equal(candidate.branch_preserved, true)
      assert.equal(candidate.branch_delete_method, 'git-update-ref-transaction-cas-verify-preserve-local-branch')
      assert.ok(['checked-unused', 'checked-no-confirmed-use-incomplete'].includes(candidate.process_usage_check))
      if (candidate.process_usage_check === 'checked-no-confirmed-use-incomplete') assert.ok(candidate.process_usage_warnings.length > 0)
      assert.equal(candidate.ignored_files_removed?.before_quarantine, '1 ignored path')
      assert.equal(existsSync(worktree), false)
      assert.equal(existsSync(installedFile), false)
      assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).some((line) => line === `worktree ${worktree}`), false)
      const calls = await ghCalls(ghLog)
      assert.ok(calls.length >= 2, JSON.stringify(calls))
      assert.ok(calls.every((call) => !/--author/.test(call) && /--head feature(?: |$)/.test(call)), JSON.stringify(calls))
    } else {
      assert.equal(candidate?.action, 'skip')
      assert.equal(candidate?.reason, 'worktree-in-use')
      assert.equal(existsSync(worktree), true)
    }
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/unattached-merged'])
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/stale-no-open-pr'])
    assert.equal(summary.results.some((item) => item.target === 'branch' || item.target === 'remote-tracking-ref'), false)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps locked and dirty worktrees in no-open-PR mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-locked-dirty-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const dirtyWorktree = path.join(repo, '.worktree', 'dirty')
    git(repo, ['worktree', 'add', '-q', '-b', 'dirty', dirtyWorktree, 'main'])
    await writeFile(path.join(dirtyWorktree, 'untracked.txt'), 'keep\n')
    git(repo, ['worktree', 'lock', '--reason', 'operator hold', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    for (const args of [['--json'], ['--apply', '--json']]) {
      const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', ...args], {
        env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
      })

      assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
      const summary = JSON.parse(result.stdout)
      assert.equal(summary.results.find((item) => item.path === worktree)?.reason, 'locked')
      assert.equal(summary.results.find((item) => item.path === dirtyWorktree)?.reason, 'dirty')
      assert.equal(existsSync(worktree), true)
      assert.equal(existsSync(path.join(dirtyWorktree, 'untracked.txt')), true)
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('leaves stale worktree registrations untouched in no-open-PR apply mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-stale-registration-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    const stale = await addPrunableWorktree(repo)
    const result = run(entrypoint, ['--apply', '--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const registration = summary.results.find((item) => item.path === stale)
    assert.equal(registration?.action, 'skip')
    assert.equal(registration?.reason, 'prunable')
    assert.match(registration?.detail || '', /retained in no-open-PR mode/)
    assert.equal(summary.pruned, 0)
    const staleEntry = git(repo, ['worktree', 'list', '--porcelain']).stdout
      .split(/\r?\n\r?\n/)
      .find((entry) => entry.split(/\r?\n/).includes(`worktree ${stale}`))
    assert.match(staleEntry || '', /prunable/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('retains stale worktree registrations while processing other no-open-PR candidates', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-no-open-pr-stale-with-candidate-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const stale = await addPrunableWorktree(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const branchHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    const staleHead = git(repo, ['rev-parse', 'refs/heads/stale']).stdout.trim()
    const result = run(entrypoint, ['--apply', '--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.path === worktree)
    const staleResult = summary.results.find((item) => item.path === stale)
    assert.equal(summary.errors, 0, JSON.stringify(summary, null, 2))
    assert.equal(staleResult?.action, 'skip')
    assert.equal(staleResult?.reason, 'prunable')
    assert.match(staleResult?.detail || '', /retained in no-open-PR mode/)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).some((line) => line === `worktree ${stale}`), true)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/stale']).stdout.trim(), staleHead)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), branchHead)
    if (candidate?.reason === 'worktree-process-check-unavailable') {
      assert.equal(existsSync(worktree), true)
      t.skip('host process-use inspection is unavailable before worktree removal can be exercised')
      return
    }
    assert.equal(candidate?.action, 'deleted')
    assert.equal(candidate.reason, 'no-open-pr')
    assert.equal(candidate.branch_preserved, true)
    assert.equal(existsSync(worktree), false)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('requires a single explicit repository and root and rejects cron for no-open-PR worktree cleanup', () => {
  const missingRepo = run(entrypoint, ['--root', os.tmpdir(), '--prune-no-open-pr-worktrees', '--json'])
  assert.equal(missingRepo.status, 2)
  assert.match(missingRepo.stderr, /requires exactly one explicit --repo/)

  const multipleRepos = run(entrypoint, ['--repo', path.join(os.tmpdir(), 'a'), '--repo', path.join(os.tmpdir(), 'b'), '--root', os.tmpdir(), '--prune-no-open-pr-worktrees', '--json'])
  assert.equal(multipleRepos.status, 2)
  assert.match(multipleRepos.stderr, /requires exactly one explicit --repo/)

  const missingRoot = run(entrypoint, ['--repo', path.join(os.tmpdir(), 'not-a-repository'), '--prune-no-open-pr-worktrees', '--json'])
  assert.equal(missingRoot.status, 2)
  assert.match(missingRoot.stderr, /requires an explicit --root/)

  const cron = run(entrypoint, ['--repo', path.join(os.tmpdir(), 'not-a-repository'), '--root', os.tmpdir(), '--prune-no-open-pr-worktrees', '--cron'])
  assert.equal(cron.status, 2)
  assert.match(cron.stderr, /--prune-no-open-pr-worktrees cannot be combined with --cron/)
})

test('removes a clean merged worktree and its local branch in apply mode', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-merged-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].action, 'deleted')
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, new RegExp(worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    const lockExists = await access(path.join(repo, '.git', 'clean-merged-branches.lock')).then(() => true).catch(() => false)
    assert.equal(lockExists, false)
    const headPath = path.resolve(repo, git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'HEAD']).stdout.trim())
    await assert.rejects(access(`${headPath}.lock`))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cleans a clean merged linked worktree outside the discovery root', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-discovery-root-'))
  const externalWorktree = path.join(path.dirname(fixtureRoot), `${path.basename(fixtureRoot)}-repo-feature`)
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    git(repo, ['worktree', 'move', worktree, externalWorktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 31,
      url: 'https://github.com/owner/repo/pull/31',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const options = {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    }

    const dryRun = run(entrypoint, ['--root', fixtureRoot, '--json'], options)
    assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout || dryRun.error || 'process did not start')
    const drySummary = JSON.parse(dryRun.stdout)
    assert.equal(drySummary.repositories_checked, 1)
    assert.equal(drySummary.would_delete, 1, JSON.stringify(drySummary, null, 2))
    assert.equal(drySummary.results[0].action, 'would-delete')
    assert.equal(drySummary.results[0].path, externalWorktree)
    assert.equal(existsSync(externalWorktree), true)

    const applied = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], options)
    assert.equal(applied.status, 0, applied.stderr || applied.stdout || applied.error || 'process did not start')
    const applySummary = JSON.parse(applied.stdout)
    assert.equal(applySummary.deleted, 1)
    assert.equal(applySummary.errors, 0)
    assert.equal(existsSync(externalWorktree), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /repo-feature/)
  } finally {
    await rm(externalWorktree, { recursive: true, force: true })
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a clean merged managed worktree while a process is using it', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-in-use-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const managedWorktree = path.join(fixtureRoot, 'repo-feature')
    git(repo, ['worktree', 'move', worktree, managedWorktree])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: managedWorktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.results.some((item) => item.action === 'skip' && item.reason === 'worktree-in-use'), true)
    assert.equal(summary.results.find((item) => item.action === 'skip')?.next_action, '対象worktreeを使用中のprocessがあるため削除をskipしました。process終了後に再実行してください')
    assert.equal(existsSync(managedWorktree), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('applies confirmed process-use protection to a clean merged-PR worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-merged-pr-in-use-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(repo, ['-C', worktree, 'rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const managedWorktree = path.join(fixtureRoot, 'repo-feature')
    git(repo, ['worktree', 'move', worktree, managedWorktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 31,
      url: 'https://github.com/owner/repo/pull/31',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: managedWorktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should check process use even with merged PR evidence')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.path === managedWorktree)
    assert.ok(candidate)
    if (candidate.action === 'skip') {
      assert.equal(candidate.reason, 'worktree-in-use')
      assert.equal(candidate.process_usage_check, 'checked-in-use')
      assert.equal(existsSync(managedWorktree), true)
      assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    } else {
      assert.equal(candidate.action, 'deleted')
      assert.equal(candidate.process_usage_check, 'checked-no-confirmed-use-incomplete')
      assert.ok(candidate.process_usage_warnings.length > 0)
      assert.equal(existsSync(managedWorktree), false)
      assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    }
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

async function installDockerWithoutContainers(fixtureRoot) {
  const fakeBin = path.join(fixtureRoot, 'bin')
  await mkdir(fakeBin, { recursive: true })
  const fakeDocker = path.join(fakeBin, 'docker')
  await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
  await chmod(fakeDocker, 0o755)
  return { fakeBin, options: { env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` } } }
}

test('removes a clean detached worktree whose HEAD is an ancestor of the default branch', async () => {
  const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clean-detached-ancestor-')))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const detached = path.join(repo, '.worktree', 'detached')
    git(repo, ['worktree', 'add', '-q', '--detach', detached, 'main'])
    await writeFile(path.join(repo, '.git', 'info', 'exclude'), 'ignored.log\n.worktree/\n')
    await writeFile(path.join(detached, 'ignored.log'), 'ignored\n')
    const { options } = await installDockerWithoutContainers(fixtureRoot)

    const dryRun = run(entrypoint, ['--json'], options)
    assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout)
    const planned = JSON.parse(dryRun.stdout).results.find((item) => item.path === detached)
    assert.equal(planned?.action, 'would-delete', dryRun.stdout)
    assert.equal(planned?.evidence?.method, 'ancestry')
    assert.equal(existsSync(detached), true)

    const applied = run(entrypoint, ['--apply', '--json'], options)
    assert.equal(applied.status, 0, applied.stderr || applied.stdout)
    const summary = JSON.parse(applied.stdout)
    const removed = summary.results.find((item) => item.path === detached)
    assert.equal(removed?.action, 'deleted', applied.stdout)
    assert.equal(removed?.branch, null)
    assert.equal(removed?.branch_deleted, false)
    assert.equal(summary.deleted, 1)
    assert.equal(existsSync(detached), false)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /\.worktree\/detached$/m)
    assert.equal(existsSync(worktree), true)
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature'])
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/main'])
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps detached worktrees that are unmerged, dirty, locked, or in the middle of a git operation', async () => {
  const cases = [
    ['unmerged', 'detached-head', async (repo, detached) => { git(detached, ['checkout', '-q', '--detach', 'feature']) }],
    ['dirty', 'dirty', async (repo, detached) => { await writeFile(path.join(detached, 'untracked.txt'), 'keep\n') }],
    ['locked', 'locked', async (repo, detached) => { git(repo, ['worktree', 'lock', '--reason', 'keep', detached]) }],
    ['bisect', 'git-operation-in-progress', async (repo, detached) => { git(detached, ['bisect', 'start']) }],
  ]
  for (const [label, reason, arrange] of cases) {
    const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), `clean-detached-${label}-`)))
    try {
      const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
      const detached = path.join(repo, '.worktree', 'detached')
      git(repo, ['worktree', 'add', '-q', '--detach', detached, 'main'])
      await writeFile(path.join(repo, '.git', 'info', 'exclude'), '.worktree/\n')
      await arrange(repo, detached)
      const { options } = await installDockerWithoutContainers(fixtureRoot)

      const result = run(entrypoint, ['--apply', '--json'], options)
      assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout}`)
      const summary = JSON.parse(result.stdout)
      const kept = summary.results.find((item) => item.path === detached)
      assert.equal(kept?.action, 'skip', `${label}: ${result.stdout}`)
      assert.equal(kept?.reason, reason, label)
      assert.equal(summary.deleted, 0, label)
      assert.equal(existsSync(detached), true, label)
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('keeps an ancestor detached worktree in no-open-PR mode', async () => {
  const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'clean-detached-no-open-pr-')))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const detached = path.join(repo, '.worktree', 'detached')
    git(repo, ['worktree', 'add', '-q', '--detach', detached, 'main'])
    const { options } = await installDockerWithoutContainers(fixtureRoot)
    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--prune-no-open-pr-worktrees', '--json'], options)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const kept = JSON.parse(result.stdout).results.find((item) => item.path === detached)
    assert.equal(kept?.action, 'skip')
    assert.equal(kept?.reason, 'detached-head')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores a detached worktree whose state changes after quarantine', async () => {
  const cases = [
    ['commit', '"$REAL_GIT" -C "$8" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m late', 'worktree-head-or-branch-changed-after-quarantine'],
    ['attach', '"$REAL_GIT" -C "$8" switch -q -c late', 'worktree-head-or-branch-changed-after-quarantine'],
    ['bisect', '"$REAL_GIT" -C "$8" bisect start >/dev/null', 'worktree-identity-changed-before-remove'],
  ]
  for (const [label, mutation, reason] of cases) {
    const fixtureRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), `clean-detached-race-${label}-`)))
    try {
      const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
      const detached = path.join(repo, '.worktree', 'detached')
      git(repo, ['worktree', 'add', '-q', '--detach', detached, 'main'])
      await writeFile(path.join(repo, '.git', 'info', 'exclude'), '.worktree/\n')
      const { fakeBin, options } = await installDockerWithoutContainers(fixtureRoot)
      const fakeGit = path.join(fakeBin, 'git')
      await writeFile(fakeGit, `#!/bin/sh
"$REAL_GIT" "$@" || exit $?
if [ "$3" = "worktree" ] && [ "$4" = "move" ] && [ "$7" = "$CANDIDATE" ]; then
  ${mutation} || exit 98
fi
`)
      await chmod(fakeGit, 0o755)
      options.env.REAL_GIT = run('which', ['git']).stdout.trim()
      options.env.CANDIDATE = detached

      const result = run(entrypoint, ['--apply', '--json'], options)
      assert.equal(result.status, 1, `${label}: ${result.stderr || result.stdout}`)
      const summary = JSON.parse(result.stdout)
      const kept = summary.results.find((item) => item.path === detached)
      assert.equal(kept?.action, 'error', `${label}: ${result.stdout}`)
      assert.equal(kept?.reason, reason, `${label}: ${result.stdout}`)
      assert.equal(summary.deleted, 0, label)
      const remaining = git(repo, ['worktree', 'list', '--porcelain']).stdout
      assert.match(remaining, /\.worktree\/detached$/m, label)
      assert.equal(existsSync(detached), true, `${label}: ${result.stdout}`)
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('cron reports a clean worktree kept without merge evidence', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-unmerged-skip-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const result = run(cronEntrypoint, [], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cron cleanup should keep a worktree without merge evidence')
    assert.ok(result.stdout.includes(`- skip: ${worktree} — merge-evidence-not-found`), result.stdout)
    assert.equal(existsSync(worktree), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps process-use checking when the matching merged PR head is ahead of the worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-pr-head-ahead-in-use-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const worktreeHead = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const prWorktree = path.join(fixtureRoot, 'repo-pr-head')
    git(repo, ['worktree', 'add', '-q', '-b', 'pr-head', prWorktree, 'feature'])
    await writeFile(path.join(prWorktree, 'feature-2.txt'), 'feature 2\\n')
    git(prWorktree, ['add', 'feature-2.txt'])
    git(prWorktree, ['commit', '-qm', 'feature 2'])
    const prHead = git(prWorktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(prWorktree, ['push', '-q', 'origin', `HEAD:refs/heads/feature`])
    git(prWorktree, ['push', '-q', 'origin', `HEAD:refs/pull/51/head`])
    git(repo, ['merge', '--no-ff', '-qm', 'merge PR head', 'pr-head'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    git(repo, ['worktree', 'remove', prWorktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 51,
      url: 'https://github.com/owner/repo/pull/51',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: prHead,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: worktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process-use check should remain active')
    const summary = JSON.parse(result.stdout)
    const featureResult = summary.results.find((item) => item.branch === 'feature')
    assert.ok(featureResult, JSON.stringify(summary.results, null, 2))
    assert.equal(featureResult.action, 'skip')
    assert.equal(featureResult.reason, 'worktree-in-use')
    assert.equal(existsSync(worktree), true)
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), worktreeHead)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('allows cleanup when process inspection has gaps for a merged worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-pr-identity-change-in-use-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const mergedPull = {
      number: 52,
      url: 'https://github.com/owner/repo/pull/52',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }
    const changedPull = { ...mergedPull, headRepository: { nameWithOwner: 'fork/repo' } }
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeSequencedLoggingGh(fakeBin, ghLog, [[mergedPull], [changedPull]])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: worktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process-use check should be restored when PR evidence changes')
    const summary = JSON.parse(result.stdout)
    const featureResult = summary.results.find((item) => item.branch === 'feature')
    assert.ok(featureResult)
    if (featureResult.action === 'skip') {
      assert.equal(featureResult.reason, 'worktree-in-use')
      assert.equal(featureResult.process_usage_check, 'checked-in-use')
      assert.equal(existsSync(worktree), true)
      assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    } else {
      assert.equal(featureResult.action, 'deleted')
      assert.equal(featureResult.process_usage_check, 'checked-no-confirmed-use-incomplete')
      assert.ok(featureResult.process_usage_warnings.length > 0)
      assert.equal(existsSync(worktree), false)
      assert.equal(run('git', ['show-ref', '--verify', '--quiet', 'refs/heads/feature'], { cwd: repo }).status, 1)
    }
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps ancestry cleanup independent of a changed merged-PR identity when no process use is confirmed', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-pr-final-identity-recheck-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const mergedPull = {
      number: 53,
      url: 'https://github.com/owner/repo/pull/53',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }
    const changedPull = { ...mergedPull, headRepository: { nameWithOwner: 'fork/repo' } }
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeSequencedLoggingGh(fakeBin, ghLog, [[mergedPull], [mergedPull], [mergedPull], [changedPull]])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should proceed when no process is confirmed and ancestry proves merge')
    const summary = JSON.parse(result.stdout)
    const featureResult = summary.results.find((item) => item.branch === 'feature')
    assert.ok(featureResult, JSON.stringify(summary.results, null, 2))
    assert.equal(featureResult.action, 'deleted')
    assert.equal(featureResult.reason, 'merged')
    assert.equal(existsSync(worktree), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal((await ghCalls(ghLog)).filter((call) => call.startsWith('pr list ')).length, 3)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('checks process use for a merged PR whose head repository is a fork', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-fork-pr-in-use-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 32,
      url: 'https://github.com/owner/repo/pull/32',
      state: 'MERGED',
      mergedAt: '2026-10-20T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'fork/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: worktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should keep a fork PR worktree in use')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'worktree-in-use')
    assert.equal(summary.results[0].process_usage_check, 'checked-in-use')
    assert.equal(existsSync(worktree), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes a merged worktree when process inspection has gaps and no user is confirmed', { skip: process.platform !== 'linux' || !run('which', ['ssh-agent']).stdout.trim() }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-uninspectable-daemon-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const socketPath = path.join(fixtureRoot, 'ssh-agent.sock')
    activeProcess = spawn(run('which', ['ssh-agent']).stdout.trim(), ['-D', '-a', socketPath], {
      cwd: worktree,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.once('spawn', resolve)
      activeProcess.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(activeProcess.exitCode, null, 'ssh-agent should remain alive during the cleanup check')

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const options = {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    }
    const cron = run(entrypoint, ['--apply', '--cron'], options)
    assert.equal(cron.status, 0, cron.stderr || cron.stdout || cron.error || 'cron cleanup should report a skipped worktree')
    assert.match(cron.stdout, /deleted:/)
    assert.match(cron.stdout, /process確認に未読箇所があり、使用確認なしとして続行/)
    assert.match(cron.stdout, /process確認警告:/)
    assert.equal(existsSync(worktree), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not scan process use for a worktree without merge evidence', {
  skip: process.platform !== 'linux' || !run('which', ['ssh-agent']).stdout.trim(),
}, async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-unmerged-process-check-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const socketPath = path.join(fixtureRoot, 'ssh-agent.sock')
    activeProcess = spawn(run('which', ['ssh-agent']).stdout.trim(), ['-D', '-a', socketPath], {
      cwd: worktree,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.once('spawn', resolve)
      activeProcess.once('error', reject)
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(activeProcess.exitCode, null, 'ssh-agent should remain alive during the cleanup check')
    let cwdReadError
    try {
      await readlink(`/proc/${activeProcess.pid}/cwd`)
    } catch (error) {
      cwdReadError = error
    }
    if (cwdReadError?.code !== 'EACCES') {
      t.skip('ssh-agent cwd is inspectable here; cannot exercise the unreadable-process path')
      return
    }

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, '#!/bin/sh\nif [ "$1" = "pr" ] && [ "$2" = "list" ]; then printf "[]\\n"; exit 0; fi\nexit 1\n')
    await chmod(fakeGh, 0o755)
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const result = run(entrypoint, ['--root', fixtureRoot, '--default-branch', 'main', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot, PATH: `${fakeBin}:${process.env.PATH}` },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'dry-run should report a skipped unmerged worktree')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results.find((item) => item.branch === 'feature')
    assert.equal(candidate?.reason, 'merge-evidence-not-found')
    assert.equal(summary.would_delete, 0)
    assert.equal(existsSync(worktree), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores and skips a worktree if a process starts using it after quarantine', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-process-after-quarantine-'))
  const candidate = path.join(fixtureRoot, 'repo-feature')
  let pidFile
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'move', worktree, candidate])
    const injection = await installProcessInjectionTools(fixtureRoot, candidate, 'after-quarantine')
    pidFile = injection.pidFile
    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], injection.options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should skip a worktree used after quarantine')
    assert.equal(existsSync(pidFile), true)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.results[0].reason, 'worktree-in-use')
    assert.equal(summary.results[0].next_action, '対象worktreeを使用中のprocessがあるため削除をskipしました。process終了後に再実行してください')
    assert.equal(existsSync(candidate), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /\.cleanup-repo-feature-/)
  } finally {
    if (pidFile) await stopInjectedProcess(pidFile)
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports restore failure when Git claims success without moving a process-using quarantine', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-process-restore-failed-'))
  const candidate = path.join(fixtureRoot, 'repo-feature')
  let pidFile
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'move', worktree, candidate])
    const injection = await installProcessInjectionTools(fixtureRoot, candidate, 'after-quarantine', true)
    pidFile = injection.pidFile
    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], injection.options)
    assert.equal(existsSync(pidFile), true)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.results[0].reason, 'worktree-process-check-failed')
    assert.match(summary.results[0].detail, /restore failed:.*(registration|quarantine|path)/i)
    assert.equal(summary.results[0].next_action, 'quarantine pathとworktree registrationを確認し、安全な復旧手順を判断してください')
    assert.equal(existsSync(candidate), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    const quarantineListing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(quarantineListing, /\.cleanup-repo-feature-/)
    assert.match(quarantineListing, /locked clean-merged-branches initial identity fence/)
  } finally {
    if (pidFile) await stopInjectedProcess(pidFile)
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('retains the registration fence when a non-process rollback cannot be verified', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-status-restore-failed-'))
  const candidate = path.join(fixtureRoot, 'repo-feature')
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'move', worktree, candidate])
    const injection = await installProcessInjectionTools(fixtureRoot, candidate, 'status-failure', true)
    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], injection.options)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'status-recheck-failed-before-remove')
    assert.match(summary.results[0].detail, /restore failed:.*(registration|quarantine|path)/i)
    assert.equal(existsSync(candidate), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    const quarantineListing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(quarantineListing, /\.cleanup-repo-feature-/)
    assert.match(quarantineListing, /locked clean-merged-branches initial identity fence/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('checks for new process use before cleaning ignored files', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-process-before-clean-'))
  const candidate = path.join(fixtureRoot, 'repo-feature')
  let pidFile
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'cache/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore generated cache'])
    await mkdir(path.join(worktree, 'cache'))
    await writeFile(path.join(worktree, 'cache', 'generated.txt'), 'keep while process is active\n')
    mergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'move', worktree, candidate])
    const injection = await installProcessInjectionTools(fixtureRoot, candidate, 'before-clean')
    pidFile = injection.pidFile
    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], injection.options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should skip a newly used worktree')
    assert.equal(existsSync(pidFile), true)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.results[0].reason, 'worktree-in-use')
    assert.equal(summary.results[0].next_action, '対象worktreeを使用中のprocessがあるため削除をskipしました。process終了後に再実行してください')
    assert.equal(existsSync(path.join(candidate, 'cache', 'generated.txt')), true)
    assert.equal(existsSync(candidate), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    if (pidFile) await stopInjectedProcess(pidFile)
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('checks for new process use immediately before final worktree removal', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-process-before-remove-'))
  const candidate = path.join(fixtureRoot, 'repo-feature')
  let pidFile
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'move', worktree, candidate])
    const injection = await installProcessInjectionTools(fixtureRoot, candidate, 'before-remove')
    pidFile = injection.pidFile
    const result = run(entrypoint, ['--root', fixtureRoot, '--apply', '--json'], injection.options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'cleanup should skip a worktree used before final removal')
    assert.equal(existsSync(pidFile), true)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.results[0].reason, 'worktree-in-use')
    assert.equal(summary.results[0].next_action, '対象worktreeを使用中のprocessがあるため削除をskipしました。process終了後に再実行してください')
    assert.equal(existsSync(candidate), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    if (pidFile) await stopInjectedProcess(pidFile)
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron reports a clean linked worktree outside the discovery root when merge evidence is missing', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-outside-discovery-root-'))
  const fixtureRoot = path.join(parent, 'discovery-root')
  try {
    await mkdir(fixtureRoot)
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const externalWorktree = path.join(parent, 'outside-worktree')
    git(repo, ['worktree', 'move', worktree, externalWorktree])

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.ok(result.stdout.includes(`- skip: ${externalWorktree} — merge-evidence-not-found`), result.stdout)
    assert.equal(existsSync(externalWorktree), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('prunes stale origin tracking refs without deleting remote branches or unconfigured PR refs', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-origin-prune-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['push', '-q', '-u', 'origin', 'feature'])
    git(repo, ['fetch', '-q', 'origin', 'feature'])
    const featureHead = git(repo, ['rev-parse', 'refs/remotes/origin/feature']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/pr/999', featureHead])
    git(repo, ['push', '-q', 'origin', '--delete', 'feature'])
    // push --deleteでtracking refも更新される環境に備え、remote側だけで削除された状態を再現する。
    git(repo, ['update-ref', 'refs/remotes/origin/feature', featureHead])

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const options = {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    }

    const dryRun = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--json'], options)
    assert.equal(dryRun.status, 0, dryRun.stderr || dryRun.stdout || dryRun.error || 'process did not start')
    const drySummary = JSON.parse(dryRun.stdout)
    assert.equal(drySummary.would_prune_remote_refs, 1, JSON.stringify(drySummary, null, 2))
    assert.equal(drySummary.results.some((item) => item.target === 'remote-tracking-ref' && item.action === 'would-prune' && item.head === featureHead), true)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/feature']).status, 0)

    const applied = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--apply', '--json'], options)
    assert.equal(applied.status, 0, applied.stderr || applied.stdout || applied.error || 'process did not start')
    const applySummary = JSON.parse(applied.stdout)
    assert.equal(applySummary.pruned_remote_refs, 1)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/feature']).status, 1)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/pr/999']).status, 0)
    assert.equal(git(repo, ['ls-remote', '--heads', 'origin', 'refs/heads/feature']).stdout.trim(), '')
    assert.notEqual(git(repo, ['ls-remote', '--heads', 'origin', 'refs/heads/main']).stdout.trim(), '')
    assert.equal(existsSync(worktree), false)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('uses compare-and-delete so a concurrent origin tracking ref update is preserved', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-origin-prune-cas-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    git(repo, ['push', '-q', '-u', 'origin', 'feature'])
    git(repo, ['fetch', '-q', 'origin', 'feature'])
    const featureHead = git(repo, ['rev-parse', 'refs/remotes/origin/feature']).stdout.trim()
    const replacementHead = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    git(repo, ['push', '-q', 'origin', '--delete', 'feature'])
    git(repo, ['update-ref', 'refs/remotes/origin/feature', featureHead])

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh\nif [ "$1" = "-C" ] && [ "$2" = "${repo}" ] && [ "$3" = "update-ref" ] && [ "$4" = "-d" ] && [ "$5" = "refs/remotes/origin/feature" ]; then\n  "${realGit}" -C "${repo}" update-ref refs/remotes/origin/feature "${replacementHead}"\nfi\nexec "${realGit}" "$@"\n`)
    await chmod(fakeGit, 0o755)
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--root', fixtureRoot, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'expected compare-and-delete failure')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1, JSON.stringify(summary, null, 2))
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/feature']).stdout.trim(), replacementHead)
    assert.equal(summary.results.some((item) => item.target === 'remote-tracking-ref' && item.action === 'error'), true)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes a clean squash-merged worktree without PR evidence', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-patch-equivalence-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].evidence.method, 'patch-equivalence')
    assert.equal(summary.results[0].evidence.commit_count, 1)
    assert.equal(summary.results[0].branch_delete_method, 'git-update-ref-transaction-cas-with-patch-equivalence-evidence')
    assert.equal((await ghCalls(ghLog)).length, 5)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes a clean multi-commit squash-merged worktree using aggregate patch evidence', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-aggregate-patch-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
    git(worktree, ['add', 'feature-2.txt'])
    git(worktree, ['commit', '-qm', 'feature 2'])
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    if (summary.results.some((item) => item.reason === 'worktree-process-check-unavailable')) {
      t.skip('Host /proc permissions prevent the cleanup process-use safety check')
      return
    }
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].evidence.method, 'aggregate-patch-equivalence')
    assert.equal(summary.results[0].evidence.commit_count, 2)
    assert.equal(summary.results[0].evidence.changed_path_count, 2)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a multi-commit branch when only part of its squash delta is in the default branch', async (t) => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-partial-aggregate-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const firstCommit = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
    git(worktree, ['add', 'feature-2.txt'])
    git(worktree, ['commit', '-qm', 'feature 2'])
    git(repo, ['cherry-pick', '--no-commit', firstCommit])
    git(repo, ['commit', '-qm', 'partial backport'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    if (summary.results.some((item) => item.reason === 'worktree-process-check-unavailable')) {
      t.skip('Host /proc permissions prevent the cleanup process-use safety check')
      return
    }
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].action, 'skip')
    assert.equal(summary.results[0].reason, 'merge-evidence-not-found')
    git(repo, ['rev-parse', '--verify', 'refs/heads/feature'])
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, /branch refs\/heads\/feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects malformed git cherry output before deleting a worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-malformed-cherry-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
if [ "$1" != "-C" ]; then exit 99; fi
repo="$2"
shift 2
if [ "$1" = "cherry" ]; then
  printf '%s\\n\\n' '- ${head}'
  exit 0
fi
exec "$real_git" -C "$repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'patch-equivalence-query-failed')
    assert.equal(summary.results[0].action, 'error')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fences the default ref while deleting a patch-equivalent branch', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-default-fence-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const preMergeHead = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    const mergeHead = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const transactionMarker = path.join(fixtureRoot, 'transaction-started')
    const resetStatus = path.join(fixtureRoot, 'default-reset-status')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -u
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
marker=${JSON.stringify(transactionMarker)}
reset_status=${JSON.stringify(resetStatus)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]; then
  touch "$marker"
  exec "$real_git" -C "$invoked_repo" "$@"
fi
if [ "$1" = "cherry" ] && [ -f "$marker" ]; then
  "$real_git" -C "$invoked_repo" "$@"
  cherry_status=$?
  "$real_git" -C "$repo" update-ref refs/remotes/origin/main ${JSON.stringify(preMergeHead)} >/dev/null 2>&1
  printf '%s\\n' "$?" > "$reset_status"
  exit "$cherry_status"
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.notEqual((await readFile(resetStatus, 'utf8')).trim(), '0')
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), mergeHead)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects a replacement worktree at the quarantine path before removal', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-quarantine-race-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const transactionMarker = path.join(fixtureRoot, 'transaction-started')
    const replacementMarker = path.join(fixtureRoot, 'replacement-created')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
transaction_marker=${JSON.stringify(transactionMarker)}
replacement_marker=${JSON.stringify(replacementMarker)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]; then
  touch "$transaction_marker"
  exec "$real_git" -C "$invoked_repo" "$@"
fi
if [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ -f "$transaction_marker" ] && [ ! -f "$replacement_marker" ]; then
  touch "$replacement_marker"
  quarantine=''
  for candidate in "$repo"/.worktree/.cleanup-*; do
    if [ -d "$candidate" ]; then quarantine="$candidate"; break; fi
  done
  test -n "$quarantine"
  "$real_git" -C "$repo" worktree remove -f -f "$quarantine"
  "$real_git" -C "$repo" branch unrelated main
  "$real_git" -C "$repo" worktree add -q "$quarantine" unrelated
  printf '%s\\n' 'unrelated worktree content' > "$quarantine/unrelated.txt"
  "$real_git" -C "$quarantine" add unrelated.txt
  "$real_git" -C "$quarantine" commit -qm 'unrelated worktree'
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'worktree-identity-changed-before-remove')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/unrelated']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, /branch refs\/heads\/unrelated/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects a same-head replacement registration before final cleanup', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-registration-race-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    git(repo, ['branch', 'unattached', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const transactionMarker = path.join(fixtureRoot, 'transaction-started')
    const replacementMarker = path.join(fixtureRoot, 'same-registration-replacement-created')
    const composeMarker = path.join(fixtureRoot, 'compose-invoked')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
list_count_file=${JSON.stringify(path.join(fixtureRoot, 'worktree-list-count'))}
replacement_marker=${JSON.stringify(replacementMarker)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then
  count=0
  if [ -f "$list_count_file" ]; then count=$(cat "$list_count_file"); fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "$list_count_file"
  if [ "$count" -eq 3 ] && [ ! -f "$replacement_marker" ]; then
    touch "$replacement_marker"
    "$real_git" -C "$repo" worktree remove -f -f "$repo/.worktree/feature"
    "$real_git" -C "$repo" worktree add -q "$repo/.worktree/feature" feature
  fi
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, `#!/bin/sh
set -eu
touch ${JSON.stringify(composeMarker)}
[ "$1" = "ps" ] && exit 0
printf '%s\\n' "unexpected docker command" >&2
exit 99
`)
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.ok(summary.errors >= 1)
    assert.equal(summary.results[0].reason, 'worktree-registration-identity-failed')
    assert.match(summary.results[0].detail, /registration (path|realpath|filesystem identity|lock) changed/)
    assert.equal(existsSync(composeMarker), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/unattached']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, /branch refs\/heads\/feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fences a replacement registration before the initial worktree listing', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-pre-lock-registration-race-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const replacementMarker = path.join(fixtureRoot, 'pre-list-replacement-attempted')
    const replacementStatus = path.join(fixtureRoot, 'pre-list-replacement-status')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
replacement_marker=${JSON.stringify(replacementMarker)}
replacement_status=${JSON.stringify(replacementStatus)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ "$3" = "--porcelain" ] && [ "$4" = "-z" ] && [ ! -f "$replacement_marker" ]; then
  touch "$replacement_marker"
  candidate=''
  for path in "$repo"/.worktree/*; do
    if [ -d "$path" ]; then candidate="$path"; break; fi
  done
  test -n "$candidate"
  set +e
  "$real_git" -C "$repo" worktree remove --force "$candidate"
  status=$?
  set -e
  printf '%s\\n' "$status" > "$replacement_status"
  if [ "$status" -eq 0 ]; then
    "$real_git" -C "$repo" worktree add -q "$candidate" feature
  fi
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal((await readFile(replacementMarker, 'utf8')).length, 0)
    assert.notEqual((await readFile(replacementStatus, 'utf8')).trim(), '0')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /branch refs\/heads\/feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fences the initial registration identity before branch snapshot', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-initial-registration-fence-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const attemptMarker = path.join(fixtureRoot, 'initial-replacement-attempted')
    const attemptStatus = path.join(fixtureRoot, 'initial-replacement-status')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
attempt_marker=${JSON.stringify(attemptMarker)}
attempt_status=${JSON.stringify(attemptStatus)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "for-each-ref" ] && [ ! -f "$attempt_marker" ]; then
  touch "$attempt_marker"
  candidate=''
  for path in "$repo"/.worktree/*; do
    if [ -d "$path" ]; then candidate="$path"; break; fi
  done
  test -n "$candidate"
  set +e
  "$real_git" -C "$repo" worktree remove --force "$candidate" >/dev/null 2>&1
  status=$?
  set -e
  printf '%s\\n' "$status" > "$attempt_status"
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.notEqual((await readFile(attemptStatus, 'utf8')).trim(), '0')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /branch refs\/heads\/feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('holds a quarantine registration lock through worktree removal', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-quarantine-lock-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const attemptMarker = path.join(fixtureRoot, 'replacement-attempted')
    const attemptStatus = path.join(fixtureRoot, 'replacement-status')
    const writerSwitchStatus = path.join(fixtureRoot, 'writer-switch-status')
    const writerAddStatus = path.join(fixtureRoot, 'writer-add-status')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
attempt_marker=${JSON.stringify(attemptMarker)}
attempt_status=${JSON.stringify(attemptStatus)}
writer_switch_status=${JSON.stringify(writerSwitchStatus)}
writer_add_status=${JSON.stringify(writerAddStatus)}
if [ "$1" != "-C" ]; then exit 99; fi
invoked_repo="$2"
shift 2
if [ "$1" = "worktree" ] && [ "$2" = "remove" ] && [ ! -f "$attempt_marker" ]; then
  touch "$attempt_marker"
  quarantine=''
  for candidate in "$repo"/.worktree/.cleanup-*; do
    if [ -d "$candidate" ]; then quarantine="$candidate"; break; fi
  done
  test -n "$quarantine"
  set +e
  "$real_git" -C "$quarantine" switch -c writer >/dev/null 2>&1
  printf '%s\\n' "$?" > "$writer_switch_status"
  printf '%s\\n' 'late writer content' > "$quarantine/late-writer.txt"
  "$real_git" -C "$quarantine" add late-writer.txt >/dev/null 2>&1
  printf '%s\\n' "$?" > "$writer_add_status"
  "$real_git" -C "$repo" worktree remove --force "$quarantine" >/dev/null 2>&1
  status=$?
  set -e
  printf '%s\\n' "$status" > "$attempt_status"
  if [ "$status" -eq 0 ]; then
    "$real_git" -C "$repo" branch unrelated main
    "$real_git" -C "$repo" worktree add -q "$quarantine" unrelated
    printf '%s\\n' 'unrelated worktree content' > "$quarantine/unrelated.txt"
    "$real_git" -C "$quarantine" add unrelated.txt
    "$real_git" -C "$quarantine" commit -qm 'unrelated worktree'
  fi
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.notEqual((await readFile(attemptStatus, 'utf8')).trim(), '0')
    assert.notEqual((await readFile(writerSwitchStatus, 'utf8')).trim(), '0')
    assert.notEqual((await readFile(writerAddStatus, 'utf8')).trim(), '0')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/unrelated']).status, 1)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/writer']).status, 0)
    assert.equal(summary.results.at(-1).reason, 'branch-created-during-cleanup')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('retains the registration lock when final worktree removal fails', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-remove-failure-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
if [ "$1" != "-C" ]; then exit 99; fi
repo="$2"
shift 2
if [ "$1" = "worktree" ] && [ "$2" = "remove" ] && [ "$3" = "-f" ] && [ "$4" = "-f" ]; then
  printf '%s\\n' 'simulated final remove failure' >&2
  exit 73
fi
exec "$real_git" -C "$repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'worktree-remove-failed')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim().length, 40)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(listing, /locked clean-merged-branches initial identity fence/)
    assert.match(listing, /\.cleanup-feature-/)
    assert.doesNotMatch(listing, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('refreshes a stale clean default branch before applying cleanup', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-refresh-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const { base } = mergeRemoteWithoutRefreshingLocalDefault(repo)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), base)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'merged')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), git(repo, ['ls-remote', 'origin', 'refs/heads/main']).stdout.split('\t', 1)[0])
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim(), base)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fetches a default branch when it is not checked out in a worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-refresh-fetch-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    git(repo, ['switch', '-q', '-c', 'other'])
    git(repo, ['push', '-q', 'origin', 'feature:main'])
    git(repo, ['update-ref', '-d', 'refs/remotes/origin/main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--apply', '--json', '--default-branch', 'main'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].branch_delete_method, 'git-update-ref-transaction-cas-with-ancestry-evidence')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/main']).status, 0)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('warns and skips when unregistered content dirties the default branch', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-refresh-unregistered-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const unrelatedPath = path.join(repo, '.worktree', 'unregistered-note')
    await writeFile(unrelatedPath, 'do not ignore this\n')

    const result = run(entrypoint, ['--apply', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.warnings, 1)
    assert.equal(summary.results[0].action, 'skip')
    assert.equal(summary.results[0].severity, 'warn')
    assert.equal(summary.results[0].reason, 'default-branch-dirty')
    assert.match(summary.results[0].detail, /default branch worktree is dirty/)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('warns and skips when the default branch worktree is dirty', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-refresh-dirty-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    await writeFile(path.join(repo, 'default-branch-dirty.txt'), 'do not overwrite\n')

    const result = run(entrypoint, ['--apply', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.warnings, 1)
    assert.equal(summary.results[0].action, 'skip')
    assert.equal(summary.results[0].severity, 'warn')
    assert.equal(summary.results[0].reason, 'default-branch-dirty')
    assert.match(summary.results[0].detail, /default branch worktree is dirty/)
    assert.match(summary.results[0].dirty_status, /未追跡 1件/)
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron warns and skips a dirty default branch when its tracking ref is stale', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-stale-ref-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const { base } = mergeRemoteWithoutRefreshingLocalDefault(repo)
    await writeFile(path.join(repo, 'default-branch-dirty.txt'), 'do not overwrite\\n')

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- warn: .* — default-branch-dirty/)
    assert.doesNotMatch(result.stdout, /- error: .*local-default-stale/)
    assert.match(result.stdout, /エラー: 0/)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), base)
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output explains which default-branch paths caused the dirty warning', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    await mkdir(path.join(repo, '.gocache', 'build'), { recursive: true })
    await writeFile(path.join(repo, '.gocache', 'build', 'cache-entry'), 'cache\n')

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- warn: .* — default-branch-dirty/)
    assert.match(result.stdout, /検出: 未追跡 1件/)
    assert.match(result.stdout, /\.gocache\//)
    assert.match(result.stdout, /対応: .*変更内容を確認/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output counts tracked and deleted default-branch entries', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-tracked-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(repo, 'tracked.txt'), 'tracked\n')
    git(repo, ['add', 'tracked.txt'])
    git(repo, ['commit', '-qm', 'add tracked fixture'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    await writeFile(path.join(repo, 'README'), 'changed\n')
    git(repo, ['rm', '-q', 'tracked.txt'])

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /検出: .*変更 1件.*削除 1件/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output classifies both-added conflicts as conflicts', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-conflict-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const conflictPath = path.join(repo, 'both-added.txt')
    git(repo, ['switch', '-q', '-c', 'conflict-side'])
    await writeFile(conflictPath, 'side\n')
    git(repo, ['add', 'both-added.txt'])
    git(repo, ['commit', '-qm', 'add conflict file on side'])
    git(repo, ['switch', '-q', 'main'])
    await writeFile(conflictPath, 'main\n')
    git(repo, ['add', 'both-added.txt'])
    git(repo, ['commit', '-qm', 'add conflict file on main'])
    const merge = run('git', ['-C', repo, 'merge', 'conflict-side'])
    assert.notEqual(merge.status, 0, merge.stdout || merge.stderr || 'merge unexpectedly succeeded')

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /検出: 競合 1件/)
    assert.doesNotMatch(result.stdout, /検出: 追加 1件/)
    assert.match(result.stdout, /対応: 競合を解消するか/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output does not misclassify a failed status diagnostic as dirty state', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-status-error-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "status" ]; then
    printf '%s\\n' 'fatal: status diagnostic mentions worktree is dirty but status failed' >&2
    exit 97
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const result = run(cronEntrypoint, [], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /status diagnostic mentions worktree is dirty but status failed/)
    assert.doesNotMatch(result.stdout, /原因: default branchのworktreeに未コミットの変更または未追跡ファイルがあります/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports a rejected default-branch fetch ref update as a warned cron skip', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-default-fetch-rejected-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const base = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    await writeFile(path.join(repo, 'local-main.txt'), 'local main\n')
    git(repo, ['add', 'local-main.txt'])
    git(repo, ['commit', '-qm', 'local main side'])
    const localHead = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])
    const baseTree = git(repo, ['rev-parse', `${base}^{tree}`]).stdout.trim()
    const remoteHead = git(repo, ['commit-tree', baseTree, '-p', base, '-m', 'remote main side']).stdout.trim()
    assert.equal(git(repo, ['rev-parse', `${remoteHead}^{tree}`]).stdout.trim(), baseTree)
    git(repo, ['push', '-q', '--force', 'origin', `${remoteHead}:refs/heads/main`])
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- warn: .* — default-branch-ref-update-rejected/)
    assert.match(result.stdout, new RegExp(`stdout=! ${localHead} ${remoteHead} refs/remotes/origin/main`))
    assert.match(result.stdout, /警告: 1 \/ エラー: 0/)
    assert.doesNotMatch(result.stdout, /- error:/)
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim(), localHead)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), localHead)
    assert.ok(existsSync(worktree))
    assert.ok(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes(`worktree ${worktree}`))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps whitespace-only fetch stderr fatal when porcelain reports a rejected ref update', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-default-fetch-whitespace-stderr-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const base = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    await writeFile(path.join(repo, 'local-main.txt'), 'local main\n')
    git(repo, ['add', 'local-main.txt'])
    git(repo, ['commit', '-qm', 'local main side'])
    const localHead = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])
    const baseTree = git(repo, ['rev-parse', `${base}^{tree}`]).stdout.trim()
    const remoteHead = git(repo, ['commit-tree', baseTree, '-p', base, '-m', 'remote main side']).stdout.trim()
    assert.equal(git(repo, ['rev-parse', `${remoteHead}^{tree}`]).stdout.trim(), baseTree)
    git(repo, ['push', '-q', '--force', 'origin', `${remoteHead}:refs/heads/main`])
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "fetch" ]; then
    "$CLEANUP_TEST_REAL_GIT" "$@"
    result=$?
    if [ "$result" -eq 1 ]; then printf ' \\n' >&2; fi
    exit "$result"
  fi
done
exec "$CLEANUP_TEST_REAL_GIT" "$@"
`)
    await chmod(fakeGit, 0o755)

    assert.ok(path.isAbsolute(realGit))
    const result = run(cronEntrypoint, [], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        CLEANUP_TEST_REAL_GIT: realGit,
        PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/local/bin'].join(path.delimiter),
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- error: .* — default-branch-refresh-failed/)
    assert.doesNotMatch(result.stdout, /default-branch-ref-update-rejected/)
    assert.ok(existsSync(worktree))
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim(), localHead)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), localHead)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('preserves registration-fence release failures when default-branch fetch is rejected', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-default-fetch-fence-release-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const base = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    await writeFile(path.join(repo, 'local-main.txt'), 'local main\n')
    git(repo, ['add', 'local-main.txt'])
    git(repo, ['commit', '-qm', 'local main side'])
    const localHead = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])
    const baseTree = git(repo, ['rev-parse', `${base}^{tree}`]).stdout.trim()
    const remoteHead = git(repo, ['commit-tree', baseTree, '-p', base, '-m', 'remote main side']).stdout.trim()
    assert.equal(git(repo, ['rev-parse', `${remoteHead}^{tree}`]).stdout.trim(), baseTree)
    git(repo, ['push', '-q', '--force', 'origin', `${remoteHead}:refs/heads/main`])
    git(repo, ['update-ref', 'refs/remotes/origin/main', localHead])

    const worktreeGitdir = (await readFile(path.join(worktree, '.git'), 'utf8')).trim().replace(/^gitdir: /, '')
    assert.ok(path.isAbsolute(worktreeGitdir))
    const initialFenceLock = path.join(path.resolve(worktree, worktreeGitdir), 'locked')
    assert.equal(existsSync(initialFenceLock), false)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "fetch" ]; then
    "$CLEANUP_TEST_REAL_GIT" "$@"
    result=$?
    if [ "$result" -eq 1 ]; then
      [ -f "$CLEANUP_TEST_INITIAL_FENCE_LOCK" ] || exit 92
      rm -f "$CLEANUP_TEST_INITIAL_FENCE_LOCK" || exit 93
      printf '%s\\n' 'replacement lock from test' > "$CLEANUP_TEST_INITIAL_FENCE_LOCK" || exit 94
    fi
    exit "$result"
  fi
done
exec "$CLEANUP_TEST_REAL_GIT" "$@"
`)
    await chmod(fakeGit, 0o755)

    assert.ok(path.isAbsolute(realGit))
    const result = run(cronEntrypoint, [], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        CLEANUP_TEST_REAL_GIT: realGit,
        CLEANUP_TEST_INITIAL_FENCE_LOCK: initialFenceLock,
        PATH: [fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/local/bin'].join(path.delimiter),
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- warn: .* — default-branch-ref-update-rejected/)
    assert.match(result.stdout, /- error: .* — worktree-registration-fence-release-failed/)
    assert.match(result.stdout, /initial registration lock identity changed before release/)
    assert.ok(existsSync(worktree))
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim(), localHead)
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), localHead)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps non-rejected default-branch fetch failures fatal', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-default-fetch-failed-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    git(repo, ['remote', 'set-url', 'origin', path.join(fixtureRoot, 'missing-origin.git')])

    const result = run(entrypoint, ['--apply', '--cron', '--default-branch', 'main'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- error: .* — default-branch-refresh-failed/)
    assert.match(result.stdout, /does not appear to be a git repository/)
    assert.doesNotMatch(result.stdout, /default-branch-ref-update-rejected/)
    assert.ok(existsSync(worktree))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a dirty default-branch preflight error when remote metadata fails', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-remote-error-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    await writeFile(path.join(repo, 'remote-metadata-dirty.txt'), 'do not overwrite\n')
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
ls_remote_count='${fixtureRoot}/ls-remote-count'
if [ -f "$ls_remote_count" ]; then
  read ls_remote_calls <"$ls_remote_count"
else
  ls_remote_calls=0
fi
for argument in "$@"; do
  if [ "$argument" = "ls-remote" ]; then
    ls_remote_calls=$((ls_remote_calls + 1))
    printf '%s\\n' "$ls_remote_calls" >"$ls_remote_count"
    if [ "$ls_remote_calls" -ge 3 ]; then
      printf '%s\\n' 'simulated remote metadata failure' >&2
      exit 91
    fi
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.warnings, 0)
    assert.equal(summary.results[0].reason, 'remote-default-query-failed')
    assert.doesNotMatch(result.stdout, /default-branch-dirty/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps malformed successful status output on the error path', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-malformed-status-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "status" ]; then
    printf '%s\\n' 'not porcelain status output'
    exit 0
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.warnings, 0)
    assert.equal(summary.results[0].reason, 'default-branch-refresh-failed')
    assert.match(summary.results[0].detail, /unterminated|invalid porcelain record/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects semantically invalid, unterminated, and clean porcelain records', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-status-records-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "status" ]; then
    case "$STATUS_MODE" in
      invalid-code) printf '%s\\0' '?! bad' ;;
      missing-nul) printf '%s' '?? bad' ;;
      clean-record) printf '%s\\0' '   clean' ;;
    esac
    exit 0
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const cases = [
      ['invalid-code', /invalid status code/],
      ['missing-nul', /unterminated porcelain stream/],
      ['clean-record', /invalid status code/],
    ]
    for (const [mode, detailPattern] of cases) {
      const result = run(entrypoint, ['--apply', '--json'], {
        env: {
          GIT_REPOSITORIES_ROOT: fixtureRoot,
          PATH: `${fakeBin}:${process.env.PATH}`,
          STATUS_MODE: mode,
        },
      })
      assert.equal(result.status, 1, result.stderr || result.stdout || result.error || `process did not start for ${mode}`)
      const summary = JSON.parse(result.stdout)
      assert.equal(summary.errors, 1)
      assert.equal(summary.warnings, 0)
      assert.equal(summary.results[0].reason, 'default-branch-refresh-failed')
      assert.match(summary.results[0].detail, detailPattern)
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a malformed default-worktree HEAD identity on the error path', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-missing-head-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    const listCount = path.join(fixtureRoot, 'worktree-list-count')
    await writeFile(fakeGit, `#!/bin/sh
count_file='${listCount}'
for argument in "$@"; do
  if [ "$argument" = "list" ]; then
    count=0
    [ -f "$count_file" ] && count=$(cat "$count_file")
    count=$((count + 1))
    printf '%s\\n' "$count" >"$count_file"
    if [ "$count" -ge 3 ]; then
      printf 'worktree ${repo}\\0branch refs/heads/main\\0\\0'
      exit 0
    fi
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.warnings, 0)
    assert.equal(summary.results[0].reason, 'default-branch-refresh-failed')
    assert.match(summary.results[0].detail, /identity is malformed/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a default-worktree branch switch race on the error path', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-dirty-race-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    mergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = must(run('which', ['git']), 'which git').stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "status" ]; then
    '${realGit}' -C '${repo}' switch -q -c other
    printf '%s\\n' 'race' >'${repo}/race.txt'
  fi
done
exec '${realGit}' \"$@\"
`)
    await chmod(fakeGit, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.warnings, 0)
    assert.equal(summary.results[0].reason, 'default-branch-refresh-failed')
    assert.match(summary.results[0].detail, /identity changed/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output counts a rename once in the default-branch dirty summary', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-rename-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(repo, 'aa old'), 'fixture\n')
    git(repo, ['add', 'aa old'])
    git(repo, ['commit', '-qm', 'add rename fixture'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    git(repo, ['mv', 'aa old', 'renamed'])

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /検出: 名前変更 1件/)
    assert.doesNotMatch(result.stdout, /検出: 名前変更 1件、変更 1件/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output counts a copy once in the default-branch dirty summary', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-copy-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(repo, 'aa old'), 'fixture\n')
    git(repo, ['add', 'aa old'])
    git(repo, ['commit', '-qm', 'add copy fixture'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    git(repo, ['config', 'status.renames', 'copies'])
    await writeFile(path.join(repo, 'aa old'), 'changed\n')
    git(repo, ['add', 'aa old'])
    await writeFile(path.join(repo, 'copy'), 'fixture\n')
    git(repo, ['add', 'copy'])

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /検出: (?:コピー 1件、変更 1件|変更 1件、コピー 1件)/)
    assert.match(result.stdout, /(?:主な場所: |、)aa old \(1件\)/)
    assert.doesNotMatch(result.stdout, /(?:主な場所: |、)old \(1件\)/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron output escapes and bounds dirty path locations', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-path-detail-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const dirtyName = `odd\nname${'x'.repeat(200)}`
    await writeFile(path.join(repo, dirtyName), 'untracked\n')

    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /検出: 未追跡 1件/)
    assert.match(result.stdout, /odd\\nname/)
    assert.match(result.stdout, /…/)
    assert.doesNotMatch(result.stdout, new RegExp(dirtyName.replace('\n', '\\n')))
    assert.equal(result.stdout.split('\n').filter((line) => line.startsWith('  検出:')).length, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not refresh a stale default branch during dry-run', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-refresh-dry-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const { base } = mergeRemoteWithoutRefreshingLocalDefault(repo)

    const result = run(entrypoint, ['--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'local-default-stale')
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim(), base)
    assert.equal(git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim(), base)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('removes the local branch after a GitHub-confirmed squash merge', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-squash-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, `#!/bin/sh
set -eu
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '[{"number":1,"url":"https://github.com/owner/repo/pull/1","state":"MERGED","baseRefName":"main","headRepository":{"nameWithOwner":"owner/repo"},"mergedAt":"2026-01-01T00:00:00Z","headRefName":"feature","headRefOid":"${head}","mergeCommit":{"oid":"${mergeCommit}"}}]'
  exit 0
fi
exit 1
`)
    await chmod(fakeGh, 0o755)
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'merged')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('holds the branch ref transaction while fencing concurrent branch checkout', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-branch-race-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const racePath = path.join(repo, '.worktree', 'race')
    const raceStatus = path.join(fixtureRoot, 'race-status')
    const raceOutput = path.join(fixtureRoot, 'race-output')
    const transactionMarker = path.join(fixtureRoot, 'transaction-started')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -u
real_git=${JSON.stringify(realGit)}
repo=${JSON.stringify(repo)}
race_path=${JSON.stringify(racePath)}
race_status=${JSON.stringify(raceStatus)}
race_output=${JSON.stringify(raceOutput)}
transaction_marker=${JSON.stringify(transactionMarker)}
if [ "$1" = "-C" ]; then
  invoked_repo="$2"
  shift 2
else
  printf '%s\\n' 'unexpected git invocation' >&2
  exit 99
fi
if [ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]; then
  touch "$transaction_marker"
  exec "$real_git" -C "$invoked_repo" "$@"
fi
if [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ -e "$transaction_marker" ]; then
  "$real_git" -C "$repo" worktree add --force "$race_path" feature >"$race_output" 2>&1
  printf '%s' "$?" >"$race_status"
fi
exec "$real_git" -C "$invoked_repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, `#!/bin/sh
set -eu
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '[{"number":1,"url":"https://github.com/owner/repo/pull/1","state":"MERGED","baseRefName":"main","headRepository":{"nameWithOwner":"owner/repo"},"mergedAt":"2026-01-01T00:00:00Z","headRefName":"feature","headRefOid":"${head}","mergeCommit":{"oid":"${mergeCommit}"}}]'
  exit 0
fi
exit 1
`)
    await chmod(fakeGh, 0o755)
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    let raceStatusValue = null
    for (let attempt = 0; attempt < 100 && raceStatusValue === null; attempt += 1) {
      try {
        raceStatusValue = (await readFile(raceStatus, 'utf8')).trim()
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert.notEqual(raceStatusValue, null)
    assert.notEqual(raceStatusValue, '0')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).stdout.includes(`${path.sep}race\n`), false)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not remove quarantine before update-ref prepare acknowledgement', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-prepare-race-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
repo=''
if [ "$1" != "-C" ]; then exit 99; fi
repo="$2"
shift 2
if [ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]; then
  mkdir -p "$repo/.git/refs/heads" "$repo/.git/refs/remotes/origin"
  : > "$repo/.git/refs/heads/feature.lock"
  : > "$repo/.git/refs/remotes/origin/main.lock"
  IFS= read -r line
  printf '%s\\n' 'start: ok'
  sleep 2
  exit 0
fi
exec "$real_git" -C "$repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.match(summary.results[0].detail, /prepare acknowledgement/)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.equal(existsSync(worktree), true)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, /\.cleanup-feature-/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores the branch when post-delete ref verification is indeterminate', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-branch-verify-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const verificationMarker = path.join(fixtureRoot, 'branch-delete-committed')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
marker=${JSON.stringify(verificationMarker)}
if [ "$1" = "-C" ]; then
  repo="$2"
  shift 2
else
  printf '%s\\n' 'unexpected git invocation' >&2
  exit 99
fi
if [ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]; then
  "$real_git" -C "$repo" "$@"
  status=$?
  if [ "$status" -eq 0 ]; then touch "$marker"; fi
  exit "$status"
fi
if [ -f "$marker" ] && [ "$1" = "show-ref" ] && [ "$2" = "--verify" ] && [ "$3" = "--quiet" ] && [ "$4" = "refs/heads/feature" ]; then
  printf '%s\\n' 'injected post-delete verification failure' >&2
  exit 2
fi
exec "$real_git" -C "$repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, `#!/bin/sh
set -eu
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '[{"number":1,"url":"https://github.com/owner/repo/pull/1","state":"MERGED","baseRefName":"main","headRepository":{"nameWithOwner":"owner/repo"},"mergedAt":"2026-01-01T00:00:00Z","headRefName":"feature","headRefOid":"${head}","mergeCommit":{"oid":"${mergeCommit}"}}]'
  exit 0
fi
exit 1
`)
    await chmod(fakeGh, 0o755)
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'branch-delete-unverified')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.doesNotMatch(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports ignored-file cleanup failure after restoring the worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-clean-failure-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'build/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore build output'])
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/42/head'])
    const ignoredPath = path.join(worktree, 'build', 'output.bin')
    await mkdir(path.dirname(ignoredPath), { recursive: true })
    await writeFile(ignoredPath, 'local build output\n')

    const fakeBin = path.join(fixtureRoot, 'bin')
    const tools = await installProcessInjectionTools(fixtureRoot, worktree, 'no-injection')
    await writeLoggingGh(
      fakeBin,
      path.join(fixtureRoot, 'gh.log'),
      [
        {
          number: 42,
          url: 'https://github.com/owner/repo/pull/42',
          state: 'CLOSED',
          mergedAt: null,
          headRefName: 'feature',
          headRefOid: head,
          baseRefName: 'main',
          headRepository: { nameWithOwner: 'owner/repo' },
          mergeCommit: null,
        },
      ],
    )
    const fakeGit = path.join(fakeBin, 'git')
    const cleanLog = path.join(fixtureRoot, 'clean.log')
    await writeFile(
      fakeGit,
      `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "clean" ] && [ "$4" = "-ffdX" ]; then
  printf '%s\\n' "$*" >> "$CLEANUP_TEST_CLEAN_LOG"
  printf '%s\\n' 'simulated git clean failure' >&2
  exit 42
fi
exec "$CLEANUP_TEST_REAL_GIT" "$@"
`,
    )
    await chmod(fakeGit, 0o755)
    tools.options.env.CLEANUP_TEST_CLEAN_LOG = cleanLog

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], tools.options)

    assert.match(await readFile(cleanLog, 'utf8'), /clean -ffdX/)
    assert.equal(
      result.status,
      1,
      result.stderr || result.stdout || result.error || 'process did not start',
    )
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    const candidate = summary.results.find((item) => {
      return item.reason === 'ignored-files-clean-failed'
    })
    assert.ok(candidate, JSON.stringify(summary.results, null, 2))
    assert.match(candidate.detail, /simulated git clean failure/)
    assert.match(candidate.detail, /restore=ok/)
    assert.doesNotMatch(result.stderr, /Cannot read properties of undefined.*trim/)
    assert.equal(existsSync(worktree), true)
    assert.equal(existsSync(ignoredPath), true)
    assert.match(
      git(repo, ['worktree', 'list', '--porcelain']).stdout,
      new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')),
    )
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('removes ignored files from a disposable merged worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-ignored-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'build/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore build output'])
    mergeCandidateIntoMain(repo)
    const ignoredPath = path.join(worktree, 'build', 'output.bin')
    await mkdir(path.dirname(ignoredPath), { recursive: true })
    await writeFile(ignoredPath, 'local build output\n')
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].action, 'deleted')
    assert.equal(summary.results[0].reason, 'merged')
    assert.deepEqual(summary.results[0].ignored_files_removed, {
      before_quarantine: '1 ignored path',
      after_quarantine: '1 ignored path',
    })
    assert.equal(await access(ignoredPath).then(() => true).catch(() => false), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron wrapper removes ignored files from a disposable merged worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-ignored-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), 'node_modules/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore dependencies'])
    mergeCandidateIntoMain(repo)
    const ignoredPath = path.join(worktree, 'node_modules', 'fixture.txt')
    await mkdir(path.dirname(ignoredPath), { recursive: true })
    await writeFile(ignoredPath, 'rebuildable dependency\n')
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const result = run(cronEntrypoint, [], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- deleted: .* — merged/)
    assert.match(result.stdout, /ignored removed: 1 ignored path before quarantine, 1 ignored path after quarantine/)
    assert.doesNotMatch(result.stdout, /ignored-files-present/)
    assert.equal(await access(ignoredPath).then(() => true).catch(() => false), false)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fails closed when another cleanup process holds the repository lock', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-lock-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    const lockPath = path.join(repo, '.git', 'clean-merged-branches.lock')
    await writeFile(lockPath, 'held by fixture\n')
    const result = run(entrypoint, ['--apply', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'cleanup-lock-unavailable')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('accepts explicit paths and help when HOME-based defaults are unavailable', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-no-home-'))
  try {
    const options = {
      clearEnv: ['HOME', 'GIT_REPOSITORIES_ROOT', 'HERMES_DEV_ROOT'],
    }
    const help = run(entrypoint, ['--help'], options)
    assert.equal(help.status, 0, help.stderr || help.stdout || help.error || 'process did not start')
    const result = run(entrypoint, ['--root', fixtureRoot, '--json'], options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.equal(JSON.parse(result.stdout).root, fixtureRoot)
    const repo = await makeCommittedRepo(fixtureRoot, 'explicit-repo')
    const explicitRepo = run(entrypoint, ['--repo', repo, '--json'], options)
    assert.equal(explicitRepo.status, 0, explicitRepo.stderr || explicitRepo.stdout || explicitRepo.error || 'process did not start')
    assert.equal(JSON.parse(explicitRepo.stdout).repositories_checked, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports GitHub query failure as an error instead of a successful skip', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-gh-failure-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, '#!/bin/sh\nprintf "%s\\n" "simulated gh failure" >&2\nexit 42\n')
    await chmod(fakeGh, 0o755)
    const result = run(entrypoint, ['--repo', repo, '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].action, 'error')
    assert.equal(summary.results[0].reason, 'github-query-failed')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports schema-invalid GitHub JSON as a structured error', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-gh-invalid-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot)
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, '#!/bin/sh\nprintf "%s\\n" "{}"\n')
    await chmod(fakeGh, 0o755)
    const result = run(entrypoint, ['--repo', repo, '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].action, 'error')
    assert.equal(summary.results[0].reason, 'github-invalid-response')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects remote hostnames that only contain github.com as a substring', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-hostname-'))
  try {
    const { repo } = await makeRemoteCandidateRepo(fixtureRoot, 'evilgithub.com')
    const result = run(entrypoint, ['--repo', repo, '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'non-github-origin')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects a GitHub mergeCommit ref instead of treating it as an object ID', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-oid-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, `#!/bin/sh
set -eu
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '[{"number":1,"url":"https://github.com/owner/repo/pull/1","state":"MERGED","baseRefName":"main","headRepository":{"nameWithOwner":"owner/repo"},"mergedAt":"2026-01-01T00:00:00Z","headRefName":"feature","headRefOid":"${head}","mergeCommit":{"oid":"refs/heads/main"}}]'
  exit 0
fi
exit 1
`)
    await chmod(fakeGh, 0o755)
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'github-invalid-response')
    assert.match(summary.results[0].detail, /mergeCommit is invalid/)
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fails closed when Docker CLI startup fails during apply', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-docker-missing-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    const minimalBin = path.join(fixtureRoot, 'minimal-bin')
    await mkdir(minimalBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(minimalBin, ghLog, [{
      number: 17,
      url: 'https://github.com/owner/repo/pull/17',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    await rm(path.join(minimalBin, 'docker'), { force: true })
    const gitPath = run('sh', ['-c', 'command -v git']).stdout.trim()
    const dirnamePath = run('sh', ['-c', 'command -v dirname']).stdout.trim()
    await symlink(process.execPath, path.join(minimalBin, 'node'))
    await symlink(gitPath, path.join(minimalBin, 'git'))
    await symlink(dirnamePath, path.join(minimalBin, 'dirname'))
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: minimalBin,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'compose-query-failed')
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects a Compose project shared with another worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-compose-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    const foreignWorktree = path.join(fixtureRoot, 'foreign', '.worktree', 'feature')
    const composeFile = path.join(worktree, 'compose.yml')
    const foreignComposeFile = path.join(foreignWorktree, 'compose.yml')
    const candidateInspect = JSON.stringify([{
      Config: {
        Labels: {
          'com.docker.compose.project': 'shared-project',
          'com.docker.compose.project.working_dir': worktree,
          'com.docker.compose.project.config_files': composeFile,
        },
      },
      Mounts: [],
    }])
    const foreignInspect = JSON.stringify([{
      Config: {
        Labels: {
          'com.docker.compose.project': 'shared-project',
          'com.docker.compose.project.working_dir': foreignWorktree,
          'com.docker.compose.project.config_files': foreignComposeFile,
        },
      },
      Mounts: [],
    }])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 17,
      url: 'https://github.com/owner/repo/pull/17',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, `#!/bin/sh
set -eu
if [ "$1" = "ps" ]; then
  printf '%s\\n' candidate-container foreign-container
  exit 0
fi
if [ "$1" = "inspect" ]; then
  case "$2" in
    candidate-container) printf '%s\\n' '${candidateInspect}' ;;
    foreign-container) printf '%s\\n' '${foreignInspect}' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
printf '%s\\n' 'unexpected compose teardown' >&2
exit 99
`)
    await chmod(fakeDocker, 0o755)
    const result = run(entrypoint, ['--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'compose-identity-mismatch')
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('skips cleanup when ignored content is not writable', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-ignored-permission-'))
  let protectedDirectory
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    await writeFile(path.join(worktree, '.gitignore'), '.next/\n')
    git(worktree, ['add', '.gitignore'])
    git(worktree, ['commit', '-qm', 'ignore protected cache'])
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    protectedDirectory = path.join(worktree, '.next', 'server', 'route-cache')
    await mkdir(protectedDirectory, { recursive: true })
    await writeFile(path.join(protectedDirectory, 'cache.bin'), 'protected\n')
    await chmod(protectedDirectory, 0o555)

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 17,
      url: 'https://github.com/owner/repo/pull/17',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.results[0].action, 'skip')
    assert.equal(summary.results[0].reason, 'ignored-files-not-removable')
    assert.match(summary.results[0].detail, /\.next\/server\/route-cache/)
    assert.match(summary.results[0].next_action, /will not chown or delete them/)
    const cron = run(entrypoint, ['--repo', repo, '--apply', '--cron'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(cron.status, 0, cron.stderr || cron.stdout || cron.error || 'process did not start')
    assert.match(cron.stdout, /ignored-files-not-removable/)
    assert.match(cron.stdout, /will not chown or delete them/)
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.equal(existsSync(worktree), true)
  } finally {
    if (protectedDirectory) await chmod(protectedDirectory, 0o755).catch(() => {})
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('skips cleanup while a matching Compose project still has containers', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-compose-present-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    mergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    const composeFile = path.join(worktree, 'compose.yml')
    const candidateInspect = JSON.stringify([{
      Config: {
        Labels: {
          'com.docker.compose.project': 'candidate-project',
          'com.docker.compose.project.working_dir': worktree,
          'com.docker.compose.project.config_files': composeFile,
        },
      },
      Mounts: [],
    }])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 17,
      url: 'https://github.com/owner/repo/pull/17',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }])
    const dockerLog = path.join(fixtureRoot, 'docker.log')
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}
if [ "$1" = "ps" ]; then
  printf '%s\\n' candidate-container
  exit 0
fi
if [ "$1" = "inspect" ] && [ "$2" = "candidate-container" ]; then
  printf '%s\\n' '${candidateInspect}'
  exit 0
fi
printf '%s\\n' 'unexpected docker command' >&2
exit 99
`)
    await chmod(fakeDocker, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.would_delete, 0)
    assert.equal(summary.results[0].action, 'skip')
    assert.equal(summary.results[0].reason, 'compose-containers-present')
    assert.equal(summary.results[0].compose.status, 'present')
    assert.deepEqual(summary.results[0].compose.projects[0].containerIds, ['candidate-container'])

    const cron = run(entrypoint, ['--repo', repo, '--apply', '--cron'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(cron.status, 0, cron.stderr || cron.stdout || cron.error || 'process did not start')
    assert.match(cron.stdout, /- skip: .*compose-containers-present/)
    assert.match(cron.stdout, /対象Compose project.*手動で停止/)
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
    assert.equal((await readFile(dockerLog, 'utf8')).split(/\r?\n/).some((line) => line.startsWith('compose ')), false)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('prunes stale registrations through the portable apply entrypoint', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-apply-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    const stalePath = await addPrunableWorktree(repo)
    const result = run(entrypoint, ['--apply', '--cron'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- pruned: .* — prunable/)
    assert.match(result.stdout, /prune済み: 1/)
    assert.doesNotMatch(result.stdout, /skip: .*prunable/)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, new RegExp(stalePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/stale']).status, 0)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('dry-run reports stale registrations without mutating them', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-dry-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    const stalePath = await addPrunableWorktree(repo)
    const result = run(entrypoint, ['--cron'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- would-prune: .* — prunable/)
    assert.match(result.stdout, /prune予定: 1/)
    assert.doesNotMatch(result.stdout, /error:/)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(listing, /prunable/)
    assert.match(listing, new RegExp(stalePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps an empty repository as a visible successful skip', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-empty-'))
  try {
    const repo = path.join(fixtureRoot, 'empty')
    const remote = path.join(fixtureRoot, 'origin.git')
    must(run('git', ['init', '-q', '--bare', remote]), 'git init bare remote')
    must(run('git', ['init', '-q', repo]), 'git init empty repo')
    git(repo, ['remote', 'add', 'origin', remote])
    await mkdir(path.join(repo, '.worktree'), { recursive: true })
    git(repo, ['worktree', 'add', '--orphan', '-b', 'orphan', '-q', path.join(repo, '.worktree', 'orphan')])

    const result = run(entrypoint, ['--cron'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /skip: .* — empty-repository/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps an unborn repository with remote refs on the error path', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-uncertain-'))
  try {
    const seed = await makeCommittedRepo(fixtureRoot, 'seed')
    const remote = path.join(fixtureRoot, 'origin.git')
    must(run('git', ['init', '-q', '--bare', remote]), 'git init bare remote')
    git(seed, ['branch', '-M', 'main'])
    git(seed, ['remote', 'add', 'origin', remote])
    git(seed, ['push', '-q', 'origin', 'main'])
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main'])

    const repo = path.join(fixtureRoot, 'empty-root')
    must(run('git', ['init', '-q', repo]), 'git init unborn repo')
    git(repo, ['remote', 'add', 'origin', remote])
    await mkdir(path.join(repo, '.worktree'), { recursive: true })
    git(repo, ['worktree', 'add', '--orphan', '-b', 'orphan', '-q', path.join(repo, '.worktree', 'orphan')])

    const result = run(entrypoint, ['--cron'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /error: .* — default-branch-not-found/)
    assert.match(result.stdout, /merge判定を安全に行えませんでした/)
    assert.match(result.stdout, /branchを確認できるまでは削除しません/)
    assert.doesNotMatch(result.stdout, /empty-repository/)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, /\.worktree\/orphan/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('excludes an exact primary checkout and leaves its worktrees untouched', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-exclude-repo-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot, 'career')
    const siblingRepo = await makeCommittedRepo(fixtureRoot, 'career-tools')
    const worktree = path.join(repo, '.worktree', 'feature')
    await mkdir(path.dirname(worktree), { recursive: true })
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree, 'HEAD'])
    const options = { env: { GIT_REPOSITORIES_ROOT: fixtureRoot } }

    const result = run(entrypoint, ['--root', fixtureRoot, '--exclude-repo', repo, '--json'], options)
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.repositories_checked, 1)
    assert.deepEqual(summary.excluded_repositories, [repo])
    assert.equal(summary.errors, 0)
    assert.equal(summary.results.length, 0)
    assert.ok(existsSync(siblingRepo))
    assert.ok(existsSync(worktree))

    const cron = run(cronEntrypoint, ['--exclude-repo', repo], options)
    assert.equal(cron.status, 0, cron.stderr || cron.stdout || cron.error || 'process did not start')
    assert.ok(cron.stdout.includes(`- exclude: ${repo} — explicit --exclude-repo`))
    assert.match(cron.stdout, /除外repository: 1/)
    assert.ok(existsSync(worktree))

    const invalid = run(entrypoint, ['--root', fixtureRoot, '--exclude-repo', path.join(fixtureRoot, 'missing'), '--json'], options)
    assert.equal(invalid.status, 2)
    assert.match(`${invalid.stderr}\n${invalid.stdout}`, /could not resolve the primary checkout for --exclude-repo/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cron wrapper applies the same prune-first contract without arguments', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-cron-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    const stalePath = await addPrunableWorktree(repo)
    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.match(result.stdout, /- pruned: .* — prunable/)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, new RegExp(stalePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('cleanup help clarifies that root only controls repository discovery', () => {
  const help = run(entrypoint, ['--help'])
  assert.equal(help.status, 0, help.stderr || help.stdout || help.error || 'process did not start')
  assert.match(help.stdout, /--root and GIT_REPOSITORIES_ROOT only control repository discovery/)
  assert.match(help.stdout, /--exclude-repo resolves to an exact primary checkout/)
})

test('cron wrapper documents repository exclusions and rejects unrelated arguments', () => {
  const help = run(cronEntrypoint, ['--help'])
  assert.equal(help.status, 0, help.stderr || help.stdout || help.error || 'process did not start')
  assert.match(help.stdout, /Usage: clean-merged-branches-cron\.sh/)
  assert.match(help.stdout, /--exclude-repo DIR/)

  const invalid = run(cronEntrypoint, ['--unexpected'])
  assert.equal(invalid.status, 2, invalid.stderr || invalid.stdout || invalid.error || 'process did not start')
  const missing = run(cronEntrypoint, ['--exclude-repo'])
  assert.equal(missing.status, 2, missing.stderr || missing.stdout || missing.error || 'process did not start')
})

async function writeLoggingGh(fakeBin, logPath, pulls, headPulls = null) {
  const fakeGh = path.join(fakeBin, 'gh')
  const normalizedPulls = pulls.map((pull) => ({
    state: pull.state || (pull.mergedAt ? 'MERGED' : 'CLOSED'),
    baseRefName: pull.baseRefName || 'main',
    headRepository: pull.headRepository || { nameWithOwner: 'owner/repo' },
    ...pull,
  }))
  const normalizedHeadPulls = (headPulls || pulls).map((pull) => ({
    state: pull.state || (pull.mergedAt ? 'MERGED' : 'CLOSED'),
    baseRefName: pull.baseRefName || 'main',
    headRepository: pull.headRepository || { nameWithOwner: 'owner/repo' },
    ...pull,
  }))
  const pullViews = normalizedPulls.map((pull) => `${pull.number}) printf '%s\\n' ${JSON.stringify(JSON.stringify(pull))} ;;`).join('\n')
  await writeFile(fakeGh, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  previous=
  for argument in "$@"; do
    if [ "$previous" = "--head" ]; then
      printf '%s\\n' ${JSON.stringify(JSON.stringify(normalizedHeadPulls))}
      exit 0
    fi
    previous=$argument
  done
  printf '%s\\n' ${JSON.stringify(JSON.stringify(normalizedPulls))}
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  case "$3" in
${pullViews}
    *) exit 1 ;;
  esac
fi
exit 1
`)
  await chmod(fakeGh, 0o755)
  const fakeDocker = path.join(fakeBin, 'docker')
  await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
  await chmod(fakeDocker, 0o755)
}

async function writeHttp504SequenceGh(fakeBin, logPath, pulls, failureCount) {
  await writeLoggingGh(fakeBin, logPath, pulls)
  const fakeGh = path.join(fakeBin, 'gh')
  const counterPath = `${logPath}.count`
  await writeFile(fakeGh, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ -f ${JSON.stringify(counterPath)} ]; then IFS= read -r count < ${JSON.stringify(counterPath)}; else count=0; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > ${JSON.stringify(counterPath)}
  if [ "$count" -le ${failureCount} ]; then
    printf '%s\\n' 'HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)' >&2
    exit 1
  fi
  printf '%s\\n' ${JSON.stringify(JSON.stringify(pulls))}
  exit 0
fi
exit 99
`)
  await chmod(fakeGh, 0o755)
}

async function writeSequencedLoggingGh(fakeBin, logPath, pullSnapshots, eventLogPath = null) {
  const normalizedSnapshots = pullSnapshots.map((pulls) => pulls.map((pull) => ({
    state: pull.state || (pull.mergedAt ? 'MERGED' : 'CLOSED'),
    baseRefName: pull.baseRefName || 'main',
    headRepository: pull.headRepository || { nameWithOwner: 'owner/repo' },
    ...pull,
  })))
  await writeLoggingGh(fakeBin, logPath, normalizedSnapshots[0] || [])
  const fakeGh = path.join(fakeBin, 'gh')
  const counterPath = `${logPath}.list-count`
  const responseCases = normalizedSnapshots.map((pulls, index) => `${index + 1}) printf '%s\\n' ${JSON.stringify(JSON.stringify(pulls))} ;;`).join('\n')
  const finalResponse = JSON.stringify(JSON.stringify(normalizedSnapshots.at(-1) || []))
  const eventLogWrite = eventLogPath ? `printf 'gh %s\\n' "$*" >> ${JSON.stringify(eventLogPath)}` : ''
  await writeFile(fakeGh, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
${eventLogWrite}
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ -f ${JSON.stringify(counterPath)} ]; then IFS= read -r count < ${JSON.stringify(counterPath)}; else count=0; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > ${JSON.stringify(counterPath)}
  case "$count" in
${responseCases}
    *) printf '%s\\n' ${finalResponse} ;;
  esac
  exit 0
fi
exit 1
`)
  await chmod(fakeGh, 0o755)
}

async function ghCalls(logPath) {
  return (await readFile(logPath, 'utf8').catch(() => '')).split('\n').filter(Boolean)
}

test('deletes merged local branches that have no worktree and skips unmerged ones', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-unattached-'))
  const outsideRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-outside-discovery-root-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    // The upstream lags behind the merged local branch, which `git branch -d` would refuse.
    git(worktree, ['push', '-q', '-u', 'origin', 'feature'])
    await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
    git(worktree, ['add', 'feature-2.txt'])
    git(worktree, ['commit', '-qm', 'feature 2'])
    git(repo, ['worktree', 'remove', worktree])
    mergeCandidateIntoMain(repo)
    git(repo, ['branch', 'wip', 'main'])
    git(repo, ['switch', '-q', 'wip'])
    await writeFile(path.join(repo, 'wip.txt'), 'wip\n')
    git(repo, ['add', 'wip.txt'])
    git(repo, ['commit', '-qm', 'wip'])
    git(repo, ['switch', '-q', 'main'])
    git(repo, ['branch', 'checked-out', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [])
    const other = path.join(outsideRoot, 'other')
    git(repo, ['worktree', 'add', '-q', other, 'checked-out'])
    // Keep this registered worktree alive as a dirty candidate so its checked-out
    // branch stays exercised as "branch in use". An inspection gap alone no longer
    // deletes a clean merged worktree; only confirmed process use blocks removal.
    await writeFile(path.join(other, 'uncommitted.txt'), 'uncommitted\n')

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    const byBranch = Object.fromEntries(summary.results.filter((item) => item.target === 'branch').map((item) => [item.branch, item]))
    assert.equal(byBranch.feature.action, 'deleted')
    assert.equal(byBranch.feature.evidence.method, 'ancestry')
    assert.equal(byBranch.feature.branch_delete_method, 'git-update-ref-transaction-cas-with-ancestry-evidence')
    assert.equal(byBranch.wip.action, 'skip')
    assert.equal(byBranch.wip.reason, 'merge-evidence-not-found')
    assert.equal(byBranch['checked-out'], undefined)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/wip'])
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/checked-out'])
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 2)
    assert.ok(calls.every((call) => /--author @me(?: |$)/.test(call)), JSON.stringify(calls))
    assert.match(calls[1], /--head feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
    await rm(outsideRoot, { recursive: true, force: true })
  }
})

test('deletes multi-commit squash-merged unattached branches using aggregate patch evidence without PR evidence', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-unattached-patch-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot, 'git.example.invalid')
    await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
    git(worktree, ['add', 'feature-2.txt'])
    git(worktree, ['commit', '-qm', 'feature 2'])
    squashMergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'remove', worktree])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].target, 'branch')
    assert.equal(summary.results[0].evidence.method, 'aggregate-patch-equivalence')
    assert.equal(summary.results[0].evidence.commit_count, 2)
    assert.equal(summary.results[0].evidence.changed_path_count, 2)
    assert.equal(summary.results[0].branch_delete_method, 'git-update-ref-transaction-cas-with-aggregate-patch-equivalence-evidence')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('reports patch-equivalence failures for unattached branches', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-unattached-malformed-cherry-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    squashMergeCandidateIntoMain(repo)
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const realGit = run('which', ['git']).stdout.trim()
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
real_git=${JSON.stringify(realGit)}
if [ "$1" != "-C" ]; then exit 99; fi
repo="$2"
shift 2
if [ "$1" = "cherry" ]; then
  printf '%s\\n\\n' '- ${head}'
  exit 0
fi
exec "$real_git" -C "$repo" "$@"
`)
    await chmod(fakeGit, 0o755)
    await writeLoggingGh(fakeBin, path.join(fixtureRoot, 'gh.log'), [])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].action, 'error')
    assert.equal(summary.results[0].reason, 'patch-equivalence-query-failed')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps unattached branches without reporting errors when merge evidence is unavailable', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-unattached-no-origin-'))
  try {
    const repo = await makeCommittedRepo(fixtureRoot)
    git(repo, ['branch', 'topic'])
    const result = run(cronEntrypoint, [], {
      env: { GIT_REPOSITORIES_ROOT: fixtureRoot },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    assert.equal(result.stdout, '[SILENT]\n')
    git(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/topic'])
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('uses merged PR evidence when the local branch head is an ancestor of the PR head', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-pr-head-ancestor-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const localHead = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
    git(worktree, ['add', 'feature-2.txt'])
    git(worktree, ['commit', '-qm', 'feature 2'])
    const prHead = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['merge', '--squash', 'feature'])
    git(repo, ['commit', '-qm', 'squash merge feature'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    git(worktree, ['reset', '--hard', '-q', localHead])

    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 1,
      url: 'https://github.com/owner/repo/pull/1',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: prHead,
      mergeCommit: { oid: mergeCommit },
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].evidence.method, 'github-merge-commit')
    assert.equal(summary.results[0].evidence.head_relation, 'ancestor')
    assert.equal(summary.results[0].evidence.pr_head, prHead)
    assert.equal((await ghCalls(ghLog)).length, 4)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('uses one repository PR batch and branch-specific rechecks for each deletion', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-gh-batch-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const featureHead = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['worktree', 'remove', worktree])
    git(repo, ['branch', 'other', 'main'])
    const otherWorktree = path.join(fixtureRoot, 'other-work')
    git(repo, ['worktree', 'add', '-q', otherWorktree, 'other'])
    await writeFile(path.join(otherWorktree, 'other.txt'), 'other\n')
    git(otherWorktree, ['add', 'other.txt'])
    git(otherWorktree, ['commit', '-qm', 'other'])
    const otherHead = git(otherWorktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['worktree', 'remove', otherWorktree])
    squashMergeCandidateIntoMain(repo)
    const featureMerge = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    git(repo, ['merge', '--squash', 'other'])
    git(repo, ['commit', '-qm', 'squash merge other'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const otherMerge = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = (number, headRefName, headRefOid, mergeCommit) => ({ number, url: `https://github.com/owner/repo/pull/${number}`, mergedAt: '2026-01-01T00:00:00Z', headRefName, headRefOid, mergeCommit: { oid: mergeCommit } })
    await writeLoggingGh(fakeBin, ghLog, [pull(1, 'feature', featureHead, featureMerge), pull(2, 'other', otherHead, otherMerge)])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.errors, 0)
    assert.equal(summary.deleted, 2, JSON.stringify(summary.results, null, 2))
    assert.deepEqual(summary.results.map((item) => [item.branch, item.action, item.evidence?.number]), [['feature', 'deleted', 1], ['other', 'deleted', 2]])
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/other']).status, 1)
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 5)
    assert.doesNotMatch(calls[0], /--head/)
    assert.equal(calls.slice(1).filter((call) => call.includes('--head feature')).length, 2)
    assert.equal(calls.slice(1).filter((call) => call.includes('--head other')).length, 2)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('fails closed when a branch-specific PR listing is truncated', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-worktrees-gh-truncated-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['worktree', 'remove', worktree])
    squashMergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    const mergedPull = {
      number: 1,
      url: 'https://github.com/owner/repo/pull/1',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }
    const fillerHead = 'f'.repeat(40)
    const batchPulls = [mergedPull, ...Array.from({ length: 999 }, (_, index) => ({
      number: 1000 + index,
      url: `https://github.com/owner/repo/pull/${1000 + index}`,
      state: 'CLOSED',
      mergedAt: null,
      headRefName: `other-${index}`,
      headRefOid: fillerHead,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }))]
    const branchPulls = [mergedPull, ...Array.from({ length: 99 }, (_, index) => ({
      number: 2000 + index,
      url: `https://github.com/owner/repo/pull/${2000 + index}`,
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: fillerHead,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }))]
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, batchPulls, branchPulls)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'github-query-truncated')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 2)
    assert.match(calls[1], /--head feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes an unattached closed-PR branch when another ref preserves its unmerged commit', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-branch-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/3/head'])
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 3,
      url: 'https://github.com/owner/repo/pull/3',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'closed-pr')
    assert.equal(summary.results[0].evidence.method, 'closed-pr')
    assert.equal(summary.results[0].evidence.number, 3)
    assert.equal(summary.results[0].branch_delete_method, 'git-update-ref-transaction-cas-with-closed-pr-evidence')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/remotes/origin/feature']).stdout.trim(), head)
    assert.ok((await ghCalls(ghLog)).some((call) => call.includes('--head feature')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects an unmerged closed PR response that contains a merge commit', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-unmerged-merge-commit-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/4/head'])
    git(repo, ['fetch', '-q', 'origin'])
    const pull = {
      number: 4,
      url: 'https://github.com/owner/repo/pull/4',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim() },
    }
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'github-invalid-response')
    assert.match(summary.results[0].detail, /closed-unmerged.*mergeCommit/i)
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('restores and rejects a closed-PR identity change after quarantine', { skip: process.platform !== 'linux' }, async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-merge-identity-change-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/3/head'])
    git(repo, ['fetch', '-q', 'origin'])
    const pull = {
      number: 3,
      url: 'https://github.com/owner/repo/pull/3',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    const changedPull = {
      ...pull,
      mergeCommit: { oid: git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim() },
    }
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeSequencedLoggingGh(fakeBin, ghLog, [[pull], [pull], [changedPull]])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'changed closed-PR identity should reject deletion')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.results[0].action, 'error')
    assert.equal(summary.results[0].reason, 'merge-evidence-changed-after-quarantine')
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(listing, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
    assert.doesNotMatch(listing, /\.cleanup-feature-/)
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 3, JSON.stringify(calls))
    assert.doesNotMatch(calls[0], /--head/)
    assert.match(calls[1], /--head feature/)
    assert.match(calls[2], /--head feature/)
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rejects a closed-PR merge identity change immediately before worktree removal', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-final-merge-identity-change-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/5/head'])
    git(repo, ['fetch', '-q', 'origin'])
    const pull = {
      number: 5,
      url: 'https://github.com/owner/repo/pull/5',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    const changedPull = {
      ...pull,
      mergeCommit: { oid: git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim() },
    }
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeSequencedLoggingGh(fakeBin, ghLog, [[pull], [pull], [pull], [pull], [pull], [changedPull]])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'closed-pr-evidence-changed-before-remove', JSON.stringify(await ghCalls(ghLog)))
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.match(listing, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
    assert.doesNotMatch(listing, /\.cleanup-feature-/)
    const calls = await ghCalls(ghLog)
    assert.equal(calls.length, 6, JSON.stringify(calls))
    assert.doesNotMatch(calls[0], /--head/)
    for (const call of calls.slice(1)) assert.match(call, /--head feature/)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('matches a closed PR to a local branch with a diverged head and deletes it', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-diverged-head-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    // PR headをlocal branch headと無関係なcommitにする: mainから別branchを作りcommitを追加する。
    git(repo, ['checkout', '-q', '-b', 'pr-source', 'main'])
    await writeFile(path.join(repo, 'pr-source.txt'), 'pr source\n')
    git(repo, ['add', 'pr-source.txt'])
    git(repo, ['commit', '-qm', 'pr source'])
    const prHead = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/pull/5/head'])
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['branch', '-D', 'pr-source'])
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 5,
      url: 'https://github.com/owner/repo/pull/5',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: prHead,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1, JSON.stringify(summary.results, null, 2))
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'closed-pr')
    assert.equal(summary.results[0].evidence.method, 'closed-pr')
    assert.equal(summary.results[0].evidence.head_relation, 'diverged')
    assert.equal(summary.results[0].evidence.pr_head, prHead)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/remotes/origin/feature']).stdout.trim(), head)
    assert.ok((await ghCalls(ghLog)).some((call) => call.includes('--head feature')))
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes a worktree with a merged PR whose local head has diverged from the PR head', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-pr-diverged-head-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    squashMergeCandidateIntoMain(repo)
    const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
    // PR headにはlocal headと無関係な実commitを使う: mainから分岐して1commit追加する。
    // local head(feature)はPR headの祖先でも子孫でもなく、真のdiverged経路（negative-ancestry）を通す。
    git(repo, ['checkout', '-q', '-b', 'pr-source', 'main'])
    await writeFile(path.join(repo, 'pr-source.txt'), 'pr source\n')
    git(repo, ['add', 'pr-source.txt'])
    git(repo, ['commit', '-qm', 'pr source'])
    const prHead = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['branch', '-D', 'pr-source'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const featureHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    assert.notEqual(featureHead, prHead)
    assert.equal(run('git', ['-C', repo, 'merge-base', '--is-ancestor', featureHead, prHead]).status, 1)
    const pull = {
      number: 7,
      url: 'https://github.com/owner/repo/pull/7',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: prHead,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: mergeCommit },
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1, JSON.stringify(summary.results, null, 2))
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].evidence.method, 'github-merge-commit')
    assert.equal(summary.results[0].evidence.head_relation, 'diverged')
    assert.equal(summary.results[0].evidence.base_ref, 'main')
    assert.equal(summary.results[0].evidence.merge_commit, mergeCommit)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes an unattached branch merged into a non-default base PR whose local head has diverged', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-merged-pr-nondefault-base-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(repo, ['worktree', 'remove', worktree])
    git(repo, ['checkout', '-q', '-b', 'dev', 'main'])
    await writeFile(path.join(repo, 'dev.txt'), 'dev\n')
    git(repo, ['add', 'dev.txt'])
    git(repo, ['commit', '-qm', 'dev work'])
    const devMergeCommit = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['push', '-q', 'origin', 'dev'])
    git(repo, ['checkout', '-q', 'main'])
    // PR headにはlocal headと無関係な実commitを使う: mainから分岐して1commit追加する。
    git(repo, ['checkout', '-q', '-b', 'pr-source', 'main'])
    await writeFile(path.join(repo, 'pr-source.txt'), 'pr source\n')
    git(repo, ['add', 'pr-source.txt'])
    git(repo, ['commit', '-qm', 'pr source'])
    const prHead = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['branch', '-D', 'pr-source'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const featureHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    assert.notEqual(featureHead, prHead)
    assert.equal(run('git', ['-C', repo, 'merge-base', '--is-ancestor', featureHead, prHead]).status, 1)
    // dev branch宛のmerged PR: merge commitはorigin/mainから到達不能だが、PRのMERGED状態が証拠になる。
    const pull = {
      number: 8,
      url: 'https://github.com/owner/repo/pull/8',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: prHead,
      baseRefName: 'dev',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: { oid: devMergeCommit },
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1, JSON.stringify(summary.results, null, 2))
    assert.equal(summary.errors, 0)
    const featureResult = summary.results.find((item) => item.branch === 'feature')
    assert.ok(featureResult, JSON.stringify(summary.results, null, 2))
    assert.equal(featureResult.evidence.method, 'github-merge-commit')
    assert.equal(featureResult.evidence.head_relation, 'diverged')
    assert.equal(featureResult.evidence.base_ref, 'dev')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/dev']).stdout.trim(), devMergeCommit)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not delete a local branch based only on a same-named merged PR from a fork', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-fork-merged-pr-no-evidence-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    // merge commitをdefaultから到達可能にする: mainへ直接commitする（feature headとは無関係）。
    await writeFile(path.join(repo, 'main-only.txt'), 'main only\n')
    git(repo, ['add', 'main-only.txt'])
    git(repo, ['commit', '-qm', 'main only'])
    git(repo, ['push', '-q', 'origin', 'main'])
    const mergeCommit = git(repo, ['rev-parse', 'refs/heads/main']).stdout.trim()
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    // forkの同名merged PR: headRefOidがlocal headと完全一致しても、target repositoryのlocal branchの証拠にしない。
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 21,
      url: 'https://github.com/contributor/repo/pull/21',
      state: 'MERGED',
      mergedAt: '2026-01-01T00:00:00Z',
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'contributor/repo' },
      mergeCommit: { oid: mergeCommit },
    }])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0, JSON.stringify(summary.results, null, 2))
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'merge-evidence-not-found')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal(existsSync(worktree), true)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('considers a closed PR when a non-default-base merged PR is missing its merge commit object', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-nondefault-missing-object-closed-pr-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(repo, ['worktree', 'remove', worktree])
    // closed PRのPR headにはlocal headと無関係な実commitを使う。
    git(repo, ['checkout', '-q', '-b', 'pr-source', 'main'])
    await writeFile(path.join(repo, 'pr-source.txt'), 'pr source\n')
    git(repo, ['add', 'pr-source.txt'])
    git(repo, ['commit', '-qm', 'pr source'])
    const prHead = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['push', '-q', 'origin', 'HEAD:refs/pull/9/head'])
    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['branch', '-D', 'pr-source'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    // 非default branch宛のmerged PRでmerge commit objectがlocalに存在しないケース。
    // unreachableとして記録するとCLOSED証拠や後段のフォールバックを妨げるため、証拠なしとして扱う。
    await writeLoggingGh(fakeBin, ghLog, [
      {
        number: 8,
        url: 'https://github.com/owner/repo/pull/8',
        state: 'MERGED',
        mergedAt: '2026-01-01T00:00:00Z',
        headRefName: 'feature',
        headRefOid: 'b'.repeat(40),
        baseRefName: 'dev',
        headRepository: { nameWithOwner: 'owner/repo' },
        mergeCommit: { oid: 'd'.repeat(40) },
      },
      {
        number: 9,
        url: 'https://github.com/owner/repo/pull/9',
        state: 'CLOSED',
        mergedAt: null,
        headRefName: 'feature',
        headRefOid: prHead,
        baseRefName: 'main',
        headRepository: { nameWithOwner: 'owner/repo' },
        mergeCommit: null,
      },
    ])

    const featureHead = git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim()
    assert.notEqual(featureHead, prHead)
    assert.equal(run('git', ['-C', repo, 'merge-base', '--is-ancestor', featureHead, prHead]).status, 1)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1, JSON.stringify(summary.results, null, 2))
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].reason, 'closed-pr')
    assert.equal(summary.results[0].evidence.method, 'closed-pr')
    assert.equal(summary.results[0].evidence.head_relation, 'diverged')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('preserves an attached ancestry branch with an open same-repository PR', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-open-pr-branch-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['merge', '--ff-only', 'feature'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 6,
      url: 'https://github.com/owner/repo/pull/6',
      state: 'OPEN',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.results[0].reason, 'open-pull-request')
    assert.equal(summary.results[0].detail, 'open PR #6 protects feature')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('preserves an unattached ancestry branch with an open same-repository PR', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-open-pr-unattached-ancestry-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['merge', '--ff-only', 'feature'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 16,
      url: 'https://github.com/owner/repo/pull/16',
      state: 'OPEN',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.skipped, 1)
    assert.equal(summary.results[0].reason, 'open-pull-request')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rechecks for an open PR before deleting a closed-PR branch', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-new-open-pr-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/heads/feature'])
    git(worktree, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head'])
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const closedPull = {
      number: 7,
      url: 'https://github.com/owner/repo/pull/7',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    const openPull = {
      number: 8,
      url: 'https://github.com/owner/repo/pull/8',
      state: 'OPEN',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeSequencedLoggingGh(fakeBin, ghLog, [[closedPull], [closedPull], [closedPull, openPull]])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.match(summary.results[0].detail, /open PR #8 now protects feature/)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/remotes/origin/feature']).stdout.trim(), head)
    assert.equal((await ghCalls(ghLog)).filter((call) => call.startsWith('pr list ')).length, 3)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('prefers patch-equivalence evidence over a closed PR when there is no other local recovery ref', async () => {
  for (const method of ['patch-equivalence', 'aggregate-patch-equivalence']) {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), `clean-closed-pr-merged-evidence-${method}-`))
    try {
      const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
      if (method === 'aggregate-patch-equivalence') {
        await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
        git(worktree, ['add', 'feature-2.txt'])
        git(worktree, ['commit', '-qm', 'feature 2'])
      }
      const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
      squashMergeCandidateIntoMain(repo)
      git(repo, ['worktree', 'remove', worktree])

      const fakeBin = path.join(fixtureRoot, 'bin')
      await mkdir(fakeBin, { recursive: true })
      const ghLog = path.join(fixtureRoot, 'gh.log')
      await writeLoggingGh(fakeBin, ghLog, [{
        number: 7,
        url: 'https://github.com/owner/repo/pull/7',
        state: 'CLOSED',
        mergedAt: null,
        headRefName: 'feature',
        headRefOid: head,
        baseRefName: 'main',
        headRepository: { nameWithOwner: 'owner/repo' },
        mergeCommit: null,
      }])

      const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
        env: {
          GIT_REPOSITORIES_ROOT: fixtureRoot,
          PATH: `${fakeBin}:${process.env.PATH}`,
        },
      })

      assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
      const summary = JSON.parse(result.stdout)
      assert.equal(summary.deleted, 1, JSON.stringify(summary.results, null, 2))
      assert.equal(summary.errors, 0)
      const branchResult = summary.results.find((item) => item.branch === 'feature')
      assert.equal(branchResult.evidence.method, method)
      assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
      assert.equal((await ghCalls(ghLog)).length, 3)
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('rechecks a new open PR before deleting an ancestry branch and restores its worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-ancestry-new-open-pr-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['merge', '--ff-only', 'feature'])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin', 'main'])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeDocker = path.join(fakeBin, 'docker')
    await writeFile(fakeDocker, '#!/bin/sh\n[ "$1" = "ps" ] && exit 0\nprintf "%s\\n" "unexpected docker command" >&2\nexit 99\n')
    await chmod(fakeDocker, 0o755)
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const openPull = {
      number: 17,
      url: 'https://github.com/owner/repo/pull/17',
      state: 'OPEN',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeSequencedLoggingGh(fakeBin, ghLog, [[], [openPull]])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    const branchResult = summary.results.find((item) => item.branch === 'feature')
    assert.ok(branchResult, JSON.stringify(summary.results, null, 2))
    assert.equal(branchResult.reason, 'merge-evidence-changed-after-quarantine')
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal(existsSync(worktree), true)
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
    const calls = await ghCalls(ghLog)
    assert.equal(calls.filter((call) => call.startsWith('pr list ')).length, 2)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rechecks open PR state for every merge evidence method before deleting a worktree branch', async () => {
  for (const method of ['github-merge-commit', 'patch-equivalence', 'aggregate-patch-equivalence']) {
    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), `clean-final-open-pr-${method}-`))
    try {
      const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
      if (method === 'aggregate-patch-equivalence') {
        await writeFile(path.join(worktree, 'feature-2.txt'), 'feature 2\n')
        git(worktree, ['add', 'feature-2.txt'])
        git(worktree, ['commit', '-qm', 'feature 2'])
      }
      const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
      squashMergeCandidateIntoMain(repo)
      const mergeCommit = git(repo, ['rev-parse', 'refs/remotes/origin/main']).stdout.trim()
      const mergedPull = {
        number: 21,
        url: 'https://github.com/owner/repo/pull/21',
        state: 'MERGED',
        mergedAt: '2026-01-01T00:00:00Z',
        headRefName: 'feature',
        headRefOid: head,
        baseRefName: 'main',
        headRepository: { nameWithOwner: 'owner/repo' },
        mergeCommit: { oid: mergeCommit },
      }
      const openPull = {
        number: 22,
        url: 'https://github.com/owner/repo/pull/22',
        state: 'OPEN',
        mergedAt: null,
        headRefName: 'feature',
        headRefOid: head,
        baseRefName: 'main',
        headRepository: { nameWithOwner: 'owner/repo' },
        mergeCommit: null,
      }
      const initialPulls = method === 'github-merge-commit' ? [mergedPull] : []
      const fakeBin = path.join(fixtureRoot, 'bin')
      await mkdir(fakeBin, { recursive: true })
      const ghLog = path.join(fixtureRoot, 'gh.log')
      const eventLog = path.join(fixtureRoot, 'events.log')
      const realGit = run('which', ['git']).stdout.trim()
      const fakeGit = path.join(fakeBin, 'git')
      await writeFile(fakeGit, `#!/bin/sh
printf 'git %s\\n' "$*" >> ${JSON.stringify(eventLog)}
exec ${JSON.stringify(realGit)} "$@"
`)
      await chmod(fakeGit, 0o755)
      const pullSnapshots = method === 'github-merge-commit'
        ? [initialPulls, initialPulls, [...initialPulls, openPull]]
        : [initialPulls, initialPulls, initialPulls, [...initialPulls, openPull]]
      await writeSequencedLoggingGh(fakeBin, ghLog, pullSnapshots, eventLog)

      const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
        env: {
          GIT_REPOSITORIES_ROOT: fixtureRoot,
          PATH: `${fakeBin}:${process.env.PATH}`,
        },
      })

      assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'expected final PR revalidation to reject deletion')
      const summary = JSON.parse(result.stdout)
      const branchResult = summary.results.find((item) => item.branch === 'feature')
      assert.ok(branchResult, JSON.stringify(summary.results, null, 2))
      assert.equal(branchResult.action, 'error')
      assert.equal(branchResult.reason, 'merge-evidence-changed-after-quarantine')
      assert.match(branchResult.detail, /open PR #22 now protects feature/)
      assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
      assert.equal(existsSync(worktree), true)
      assert.match(git(repo, ['worktree', 'list', '--porcelain']).stdout, new RegExp(worktree.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')))
      const expectedCalls = method === 'github-merge-commit' ? 3 : 4
      assert.equal((await ghCalls(ghLog)).filter((call) => call.startsWith('pr list ')).length, expectedCalls)
      const events = (await readFile(eventLog, 'utf8')).split('\n').filter(Boolean)
      const finalPullCheckIndex = events.findLastIndex((event) => event.startsWith('gh pr list '))
      const finalIdentityCheckIndex = events.findLastIndex((event) => event.startsWith('git ') && event.includes('.cleanup-feature-') && event.includes('status --porcelain=v1'))
      const worktreeRemoveIndex = events.findIndex((event) => event.startsWith('git ') && event.includes('worktree remove -f -f') && event.includes('.cleanup-feature-'))
      assert.ok(finalIdentityCheckIndex >= 0, events.join('\n'))
      assert.ok(finalPullCheckIndex > finalIdentityCheckIndex, events.join('\n'))
      assert.equal(worktreeRemoveIndex, -1, events.join('\n'))
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  }
})

test('process-use checking is not bypassed for an attached closed-PR worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-worktree-github-ref-'))
  let activeProcess
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const pullRef = 'refs/pull/9/head'
    git(worktree, ['push', '-q', 'origin', `HEAD:${pullRef}`])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 9,
      url: 'https://github.com/owner/repo/pull/9',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])
    activeProcess = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
      cwd: worktree,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      activeProcess.stdout.once('data', resolve)
      activeProcess.once('error', reject)
    })

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    const candidate = summary.results[0]
    assert.equal(candidate.reason, candidate.action === 'skip' ? 'worktree-in-use' : 'closed-pr')
    if (candidate.action === 'skip') {
      assert.equal(candidate.process_usage_check, 'checked-in-use')
      assert.equal(existsSync(worktree), true)
      assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 0)
    } else {
      assert.equal(candidate.action, 'deleted')
      assert.equal(candidate.evidence.method, 'closed-pr')
      assert.ok(['checked-unused', 'checked-no-confirmed-use-incomplete'].includes(candidate.process_usage_check))
      if (candidate.process_usage_check === 'checked-no-confirmed-use-incomplete') assert.ok(candidate.process_usage_warnings.length > 0)
      assert.equal(existsSync(worktree), false)
      assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
      const fetched = run('git', ['-C', repo, 'fetch', '-q', 'origin', pullRef])
      assert.equal(fetched.status, 0, fetched.stderr || fetched.error || 'GitHub PR head ref should remain fetchable after local deletion')
      assert.equal(git(repo, ['rev-parse', 'FETCH_HEAD']).stdout.trim(), head)
    }
  } finally {
    if (activeProcess && activeProcess.exitCode === null && activeProcess.signalCode === null) {
      activeProcess.kill('SIGKILL')
      await new Promise((resolve) => activeProcess.once('close', resolve))
    }
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not need a local recovery ref when it disappears during quarantine; GitHub pull ref remains available', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-recovery-ref-race-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const pullRef = 'refs/pull/18/head'
    git(worktree, ['push', '-q', 'origin', `HEAD:${pullRef}`])
    git(repo, ['branch', 'recovery', head])
    const tools = await installProcessInjectionTools(fixtureRoot, worktree, 'after-quarantine-drop-recovery-ref', false, 'refs/heads/recovery')
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 18,
      url: 'https://github.com/owner/repo/pull/18',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], tools.options)

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].action, 'deleted')
    assert.equal(summary.results[0].reason, 'closed-pr')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(existsSync(worktree), false)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, /repo-feature/)
    assert.doesNotMatch(listing, /\.cleanup-feature-/)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/recovery']).status, 1)
    const fetched = run('git', ['-C', repo, 'fetch', '-q', 'origin', pullRef])
    assert.equal(fetched.status, 0, fetched.stderr || fetched.error || 'GitHub PR head ref should remain available')
    assert.equal(git(repo, ['rev-parse', 'FETCH_HEAD']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('does not need a local recovery ref removed before transaction prepare when the GitHub pull ref remains available', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-recovery-before-prepare-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const pullRef = 'refs/pull/23/head'
    git(worktree, ['push', '-q', 'origin', `HEAD:${pullRef}`])
    git(repo, ['branch', 'recovery', head])
    const tools = await installProcessInjectionTools(fixtureRoot, worktree, 'before-recovery-ref-prepare', false, 'refs/heads/recovery')
    const fakeBin = path.join(fixtureRoot, 'bin')
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 23,
      url: 'https://github.com/owner/repo/pull/23',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], tools.options)

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'closed-PR cleanup should use the GitHub recovery source')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.errors, 0)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    assert.equal(existsSync(worktree), false)
    const listing = git(repo, ['worktree', 'list', '--porcelain']).stdout
    assert.doesNotMatch(listing, /repo-feature/)
    assert.doesNotMatch(listing, /\.cleanup-feature-/)
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/recovery']).status, 1)
    const fetched = run('git', ['-C', repo, 'fetch', '-q', 'origin', pullRef])
    assert.equal(fetched.status, 0, fetched.stderr || fetched.error || 'GitHub PR head ref should remain available')
    assert.equal(git(repo, ['rev-parse', 'FETCH_HEAD']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('deletes a closed-PR branch using its GitHub pull ref even when no other local ref preserves its commit', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-local-only-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const pullRef = 'refs/pull/4/head'
    git(worktree, ['push', '-q', 'origin', `HEAD:${pullRef}`])
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    const pull = {
      number: 4,
      url: 'https://github.com/owner/repo/pull/4',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }
    await writeLoggingGh(fakeBin, ghLog, [pull])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })

    assert.equal(result.status, 0, result.stderr || result.stdout || result.error || 'process did not start')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 1)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.errors, 0)
    assert.equal(summary.results[0].action, 'deleted')
    assert.equal(summary.results[0].reason, 'closed-pr')
    assert.equal(summary.results[0].evidence.method, 'closed-pr')
    assert.equal(run('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/feature']).status, 1)
    const fetched = run('git', ['-C', repo, 'fetch', '-q', 'origin', pullRef])
    assert.equal(fetched.status, 0, fetched.stderr || fetched.error || 'GitHub PR head ref should remain available')
    assert.equal(git(repo, ['rev-parse', 'FETCH_HEAD']).stdout.trim(), head)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('keeps a closed-PR branch when GitHub no longer exposes its pull ref', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-github-ref-missing-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    git(repo, ['worktree', 'remove', worktree])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 44,
      url: 'https://github.com/owner/repo/pull/44',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }])

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
      },
    })
    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'cleanup should reject an unavailable GitHub recovery ref')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].reason, 'merge-evidence-changed-before-delete')
    assert.match(summary.results[0].detail, /GitHub recovery ref refs\/pull\/44\/head is missing/)
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal(run('git', ['-C', repo, 'ls-remote', 'origin', 'refs/pull/44/head']).stdout.trim(), '')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('rechecks the GitHub pull ref after transaction validation and before removing a closed-PR worktree', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'clean-closed-pr-pull-ref-final-recheck-'))
  try {
    const { repo, worktree } = await makeRemoteCandidateRepo(fixtureRoot)
    const head = git(worktree, ['rev-parse', 'HEAD']).stdout.trim()
    const pullRef = 'refs/pull/54/head'
    const remoteRepo = path.join(fixtureRoot, 'origin.git')
    git(worktree, ['push', '-q', 'origin', `HEAD:${pullRef}`])
    const fakeBin = path.join(fixtureRoot, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const ghLog = path.join(fixtureRoot, 'gh.log')
    await writeLoggingGh(fakeBin, ghLog, [{
      number: 54,
      url: 'https://github.com/owner/repo/pull/54',
      state: 'CLOSED',
      mergedAt: null,
      headRefName: 'feature',
      headRefOid: head,
      baseRefName: 'main',
      headRepository: { nameWithOwner: 'owner/repo' },
      mergeCommit: null,
    }])
    const realGit = run('which', ['git']).stdout.trim()
    const queryCountFile = path.join(fixtureRoot, 'pull-ref-query-count')
    const fakeGit = path.join(fakeBin, 'git')
    await writeFile(fakeGit, `#!/bin/sh
set -eu
if [ "$1" = "-C" ] && [ "$3" = "ls-remote" ] && [ "$5" = "$CLEANUP_TEST_PULL_REF" ]; then
  "$CLEANUP_TEST_REAL_GIT" "$@"
  result=$?
  if [ -f "$CLEANUP_TEST_PULL_REF_QUERY_COUNT" ]; then IFS= read -r count < "$CLEANUP_TEST_PULL_REF_QUERY_COUNT"; else count=0; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "$CLEANUP_TEST_PULL_REF_QUERY_COUNT"
  if [ "$count" -eq 4 ]; then
    "$CLEANUP_TEST_REAL_GIT" -C "$CLEANUP_TEST_REMOTE_REPO" update-ref -d "$CLEANUP_TEST_PULL_REF"
  fi
  exit "$result"
fi
exec "$CLEANUP_TEST_REAL_GIT" "$@"
`)
    await chmod(fakeGit, 0o755)

    const result = run(entrypoint, ['--repo', repo, '--apply', '--json'], {
      env: {
        GIT_REPOSITORIES_ROOT: fixtureRoot,
        PATH: `${fakeBin}:${process.env.PATH}`,
        CLEANUP_TEST_PULL_REF: pullRef,
        CLEANUP_TEST_PULL_REF_QUERY_COUNT: queryCountFile,
        CLEANUP_TEST_REAL_GIT: realGit,
        CLEANUP_TEST_REMOTE_REPO: remoteRepo,
      },
    })
    assert.equal(result.status, 1, result.stderr || result.stdout || result.error || 'final recovery-ref revalidation should reject cleanup')
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.errors, 1)
    assert.equal(summary.results[0].action, 'error')
    assert.equal(summary.results[0].reason, 'closed-pr-evidence-changed-before-remove')
    assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']).stdout.trim(), head)
    assert.equal(existsSync(worktree), true)
    assert.equal(run('git', ['-C', repo, 'ls-remote', 'origin', pullRef]).stdout.trim(), '')
    assert.equal((await readFile(queryCountFile, 'utf8')).trim(), '5')
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
