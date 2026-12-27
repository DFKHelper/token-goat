/** What the post-shell hook asks of the worker after a command that may have written files. PROVENANCE: the Copilot `powershell` envelope and the tool_response wording are FORMAT-DERIVED from tests/fixtures/copilot_cli_1_0_88/C6-006-postToolUse-powershell.json (CAPTURE); every command value is HAND-DERIVED and synthetic. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

// dataDir() points at a per-file temp dir so the queue and the reconcile-request file the hook writes never touch a real one.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-shell-write-config-test.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-shell-write-data-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue, getDirtyPaths } from '../src/hooks_index.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'
import { extractPowerShellWriteTargets, gitMayRewriteWorktree, reflogDiffMisses, segmentMayWriteFiles } from '../src/shell_writes.js'

/** The raw lines of the reconcile-request file, which the worker's parser would collapse but the file itself still holds. */
function pendingRequestLines(): string[] {
  try {
    return readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8').split('\n').filter((l) => l.trim() !== '')
  } catch {
    return []
  }
}

function reconcileRequests(): string[] {
  try {
    return parseReconcileRequests(readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8')).map((d) => foldPath(normalizePath(d)))
  } catch {
    return []
  }
}

/** A successful shell post hook for `command`, as Claude Code's Bash tool (`tool_response` carrying the output) or as Copilot CLI's powershell tool after the shim's remap onto Bash. */
function shellCall(command: string, cwd: string, shape: 'claude' | 'copilot'): HookEvent {
  const toolInput = shape === 'copilot' ? { command, description: 'run', initial_wait: 30, mode: 'sync', shellId: 'synthetic-shell' } : { command }
  const toolResponse = shape === 'copilot' ? { resultType: 'success', textResultForLlm: 'done\n<shellId: 0 completed with exit code 0>' } : { stdout: 'done', stderr: '', exit_code: 0 }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: 'shell-write-session', raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: toolResponse, cwd } })
}

/** A shell post hook for `command` that exited with `exitCode` (1 by default). */
function failedShellCall(command: string, cwd: string, exitCode = 1): HookEvent {
  const toolInput = { command }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: 'shell-write-session', raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: { stdout: '', stderr: 'boom', exit_code: exitCode }, cwd } })
}

/** Gives the fixture repository a second commit, so `HEAD@{1}` names a real earlier tip and a head-moving diff can answer. */
function secondCommit(dir: string): void {
  writeFileSync(join(dir, 'b.txt'), 'two\n')
  const hermetic = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false']
  execFileSync('git', [...hermetic, 'add', 'b.txt'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', [...hermetic, '-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-qm', 'second'], { cwd: dir, stdio: 'ignore' })
}

const dirs: string[] = []
function repo(): string {
  const dir = gitRepoWithCommit()
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  rmSync(reconcileRequestPathFor(_testDataDir), { force: true })
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  rmSync(PROBE_ROOT, { recursive: true, force: true })
})

describe('a PowerShell write cmdlet names its file to the dirty queue', () => {
  it.each([
    ['Set-Content', "Set-Content -Path a.txt -Value 'two'"],
    ['Add-Content positional', "Add-Content a.txt 'two'"],
    ['Out-File', "'two' | Out-File -FilePath a.txt"],
    ['New-Item', 'New-Item -ItemType File -Path a.txt -Force'],
    ['the .NET writer', "[IO.File]::WriteAllText('a.txt', 'two')"],
    ['a wrapped powershell -Command', 'powershell -NoProfile -Command "Set-Content -Path a.txt -Value two"'],
  ])('%s', async (_name, command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })

  it('names both the removed source and the written destination of a Move-Item', async () => {
    const dir = repo()
    await postBashHandler(shellCall('Move-Item -Path a.txt -Destination b.txt', dir, 'copilot'))
    // b.txt does not exist here (the command did not really run), so only the gone source is queued: its rows must be dropped.
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })

  it('reads a Windows path with backslashes whole', () => {
    expect(extractPowerShellWriteTargets("Set-Content -Path src\\a.ts -Value x").written).toEqual(['src\\a.ts'])
  })

  // HAND-DERIVED: PowerShell groups a quoted word holding a space as one argument, so `-Command` followed by a cmdlet and a quoted path is the same write as the string form.
  it.each([
    ['an unquoted -Command with a single-quoted path', "pwsh -Command Set-Content 'my file.txt' -Value two"],
    ['an unquoted -Command with a double-quoted path', 'powershell -NoProfile -Command Set-Content "my file.txt" -Value two'],
  ])('keeps the spaces of a path in %s', async (_name, command) => {
    const dir = repo()
    writeFileSync(join(dir, 'my file.txt'), 'two\n')
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('my file.txt', dir)))
  })

  it('does not name a path only the shell could resolve', () => {
    expect(extractPowerShellWriteTargets('Set-Content -Path $target -Value x')).toEqual({ written: [], removed: [] })
    expect(extractPowerShellWriteTargets('Remove-Item *.log')).toEqual({ written: [], removed: [] })
  })
})

describe('a shell command that writes through a program the hook cannot read', () => {
  it.each([
    ['claude', 'Bash python -c', "python -c \"open('a.txt','w').write('two')\""],
    ['claude', 'Bash node script', 'node scripts/generate.js'],
    ['copilot', 'powershell python -c', "python -c \"open('a.txt','w').write('two')\""],
    ['copilot', 'powershell variable path', '$f = "a.txt"; Set-Content -Path $f -Value two'],
  ] as const)('%s: %s asks the worker to reconcile the project', async (shape, _name, command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, shape))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([
    ['git status'],
    ['git diff --stat'],
    ['Get-Content a.txt'],
    ['rg one a.txt'],
    ['Get-ChildItem -Recurse | Select-String one'],
    ['cd sub && ls'],
    ['token-goat symbol foo'],
  ])('%s asks for nothing', async (command) => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'), { recursive: true })
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths()).toEqual([])
  })

  it('still asks to reconcile when the command failed, since it may have written before it did', async () => {
    const dir = repo()
    await postBashHandler(failedShellCall('node scripts/generate.js', dir))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it('still queues the file a failed redirect named', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'x')
    await postBashHandler(failedShellCall('echo hi > a.txt', dir))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })

  it('asks for nothing when a read-only command failed', async () => {
    const dir = repo()
    await postBashHandler(failedShellCall('git status', dir))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths()).toEqual([])
  })

  it('asks for nothing more when a sed -i already named its file', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'two\n')
    await postBashHandler(shellCall("sed -i 's/one/two/' a.txt", dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })
})

describe('a redirect does not make the program behind it innocent', () => {
  it.each([
    ['python gen.py > out.log'],
    ['npm run build > b.log'],
    ['python w.py 2>/dev/null'],
    ['node gen.js >> out.log 2> err.log'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it('still queues the redirect target itself', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'out.log'), 'x')
    await postBashHandler(shellCall('python gen.py > out.log', dir, 'claude'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('out.log', dir)))
  })

  it.each([['echo hi > a.txt'], ['printf x >> a.txt'], ['cat b.txt > a.txt']])('%s, a bare writer, asks for nothing more', async (command) => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'x')
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })

  it.each([['git status > /dev/null'], ['ls > NUL'], ['rg x 2>/dev/null']])('%s queues and asks for nothing', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths()).toEqual([])
  })
})

describe('a remove that may have taken a directory', () => {
  it.each([['rm -rf build'], ['Remove-Item -Recurse build'], ['Remove-Item -Recurse -Force build'], ['Remove-Item build']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([['Remove-Item old.txt'], ['Remove-Item -Force old.txt'], ['rm src/old.ts']])('%s, a file, only drops that path', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a wrapped command and a script block are judged by their own segments', () => {
  it('names the cmdlet target and still asks for a reconcile for the python segment of one -Command string', async () => {
    const dir = repo()
    await postBashHandler(shellCall('powershell -NoProfile -Command "Set-Content -Path a.txt -Value 1; python w.py"', dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([
    ['pwsh -c "powershell -Command \'python w.py\'"'],
    ['Get-ChildItem *.ts | Where-Object { python w.py }'],
    ['Get-ChildItem *.ts | ForEach-Object { python w.py }'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it('treats a -Command nested past the depth it reads as a possible writer', async () => {
    const dir = repo()
    await postBashHandler(shellCall('powershell -c "powershell -c \'powershell -c \\"powershell -c x\\"\'"', dir, 'copilot'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([
    ['powershell -Command "Get-Content a.txt; git status"'],
    ['Get-ChildItem | Where-Object { $_.Length -gt 1 }'],
    ["rg '{x}' a.txt"],
    ['Get-Content a.txt | ForEach-Object { $_ }'],
  ])('%s asks for nothing', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a read-only program with a flag that writes, or one that is not the one on the path', () => {
  it.each([
    ['tree -o out.txt'],
    ['fd -x rm'],
    ['fd -X rm'],
    ['fd --exec rm'],
    ['fd --exec-batch rm'],
    ['rg --pre ./p x'],
    ['./cat x'],
    ['C:/tools/cat.exe x'],
    ['./ls'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([['tree -a'], ['fd -e ts'], ['fd x'], ['rg -o x a.txt'], ['ls -x'], ['cat x'], ['cat.exe x']])('%s asks for nothing', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a burst of shell writes', () => {
  it('leaves one pending reconcile request for the project, not one per call', async () => {
    const dir = repo()
    for (let i = 0; i < 50; i++) await postBashHandler(shellCall(`node scripts/step${i}.js`, dir, 'copilot'))
    expect(pendingRequestLines()).toEqual([JSON.stringify(dir)])
  })

  it('records a new request once the worker has claimed the earlier one', async () => {
    const dir = repo()
    await postBashHandler(shellCall('node scripts/one.js', dir, 'copilot'))
    rmSync(reconcileRequestPathFor(_testDataDir), { force: true })
    await postBashHandler(shellCall('node scripts/two.js', dir, 'copilot'))
    expect(pendingRequestLines()).toEqual([JSON.stringify(dir)])
  })

  it('keeps a different project as its own request', async () => {
    const one = repo()
    const two = repo()
    await postBashHandler(shellCall('node scripts/a.js', one, 'copilot'))
    await postBashHandler(shellCall('node scripts/b.js', two, 'copilot'))
    await postBashHandler(shellCall('node scripts/c.js', one, 'copilot'))
    expect(pendingRequestLines()).toEqual([JSON.stringify(one), JSON.stringify(two)])
  })
})

describe('segmentMayWriteFiles', () => {
  it.each([
    ['git status', false],
    ['git -C sub log --oneline', false],
    ['git commit -m x', true],
    ['git diff --output=out.txt', true],
    ['ls -la', false],
    ['find . -name x', false],
    ['find . -name x -delete', true],
    ['npm run build', true],
    ['FOO=1 python x.py', true],
    ['Get-ChildItem | Where-Object { Set-Content $_ x }', true],
    ['echo hi > out.txt', false],
    ['echo hi>out.txt', false],
    ['echo hi &> out.txt', false],
    ['echo hi > "$f"', true],
    ['echo hi > $OUT', true],
    ['echo "$(python gen.py)"', true],
    ['cat `npm run gen`', true],
    ['diff <(make x) y', true],
    ['find . -fls out.txt', true],
    ['echo hi >', true],
    ['echo "unterminated', true],
    ['echo $(echo hi > f)', true],
    ['echo $(echo $(echo $(echo $(pwd))))', true],
    ['echo $(pwd)', false],
    ['diff <(ls a) <(ls b)', false],
    ['rg ">" src', false],
    ['rg foo 2>&1', false],
    ['ls 2>/dev/null', false],
    ['echo $((1 + 2))', false],
    ['find . \\( -name a -o -name b \\)', false],
    ['git -c diff.external=touch diff', true],
    ['git -c Core.Pager=touch log', true],
    ['git -c diff.wd.textconv=touch diff', true],
    ['git -c filter.lfs.clean=touch status', true],
    ['git --config-env=core.pager=PAGER_CMD log', true],
    ['GIT_EXTERNAL_DIFF=touch git diff', true],
    ['GIT_SSH_COMMAND=touch git status', true],
    ['git -c user.name=x status', false],
    ['git -c alias.zz=log status', false],
    ["git -c alias.st='!touch x' st", true],
    ['git -c color.ui=always diff', false],
    ['GIT_TRACE=1 git status', false],
    ['git -c user.name=x commit -m x', true],
  ])('%s -> %s', (segment, expected) => {
    expect(segmentMayWriteFiles(segment)).toBe(expected)
  })
})

describe('a git -c key or env prefix that makes git run a program asks for a reconcile, since the program can write any file', () => {
  it.each([['git -c diff.external=touch diff'], ['git -c core.pager=touch log'], ['git -c Core.FsMonitor=touch status'], ['git --config-env=core.pager=PAGER_CMD log'], ['GIT_EXTERNAL_DIFF=touch git diff'], ['GIT_SSH_COMMAND=touch git status'], ['GIT_PAGER="touch x" git log'], ['PAGER="touch x" git log'], ['git rebase --exec "touch x" main'], ['git rebase -x "touch x" main']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })

  it.each([['git -c user.name=x status'], ['git -c color.ui=always diff'], ['GIT_TRACE=1 git status'], ['git -c alias.zz=log status']])('%s is read-only and asks for no reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

describe('a read-only head does not excuse a write the segment makes itself', () => {
  it.each([
    ['echo hi > "$f"'],
    ['echo hi > $OUT'],
    ['echo "$(python gen.py)"'],
    ['cat `npm run gen`'],
    ['diff <(make x) y'],
    ['Get-ChildItem | ForEach-Object { $o = npm run gen }'],
    ['find . -fls out.txt'],
    ['echo hi >| out.txt'],
    ['echo $(echo hi > f)'],
    ['echo $(cat a | tee b)'],
    ['Write-Output (npm run gen)'],
    ['echo $((1 + $(npm run gen)))'],
    ['echo "unterminated'],
    ['rm --recursive dist.old'],
    ['rm dist.old --recursive'],
    ['Remove-Item -Path dist.old -Rec'],
    ['docker cp c:/app/out.txt ./out.txt'],
    ['Set-Content out.txt (npm run gen)'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each([
    ['echo hi > a.txt', 'a.txt'],
    ['echo hi>out.txt', 'out.txt'],
    ['cat a>b', 'b'],
    ['echo hi &> out.txt', 'out.txt'],
    ['Write-Output hi *> out.txt', 'out.txt'],
    ['echo hi >> a.txt', 'a.txt'],
    ['echo hi >out.txt 2>&1', 'out.txt'],
    ['echo "C:\\dir\\" > out.txt', 'out.txt'],
  ])('%s queues %s and asks for nothing more', async (command, file) => {
    const dir = repo()
    writeFileSync(join(dir, file), 'x')
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath(file, dir)))
  })

  it.each([
    ['git status'],
    ['rg foo'],
    ['ls -la'],
    ['Get-ChildItem'],
    ['rg ">" src'],
    ['rg foo 2>&1'],
    ['ls 2>/dev/null'],
    ['cat a.txt >&2'],
    ['echo $(pwd)'],
    ['ls $(git rev-parse --show-toplevel)'],
    ['echo "$(date)"'],
    ['diff <(ls a) <(ls b)'],
    ['echo $((1 + 2))'],
    ['Get-ChildItem | ForEach-Object { $o = Get-Date }'],
    ['Get-ChildItem | ForEach-Object { $_.Name }'],
  ])('%s asks for nothing', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests()).toEqual([])
    expect(getDirtyPaths()).toEqual([])
  })
})

describe('a failed head-moving git command asks for a reconcile, since it may have written files', () => {
  it.each([['git merge feature'], ['git pull'], ['git rebase main'], ['git cherry-pick abc1234'], ['git checkout feature']])('%s, failed, asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(failedShellCall(command, dir))
    expect(reconcileRequests(), `reconcile requests after failed ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('git checkout, switch, reset or restore that can rewrite the worktree asks for a reconcile, whatever its exit', () => {
  it.each([['git checkout a.txt'], ['git checkout .'], ['git checkout -f'], ['git reset --hard'], ['git reset a.txt'], ['git switch -f feature'], ['git reset --har'], ['git switch --discard master'], ['git checkout --forc master'], ['FOO="a b" git restore a.txt'], ["FOO='a b' BAR=1 git restore a.txt"], ['FOO="a b" git reset --hard']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    secondCommit(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })

  it('git checkout of a tracked file deleted from disk asks the worker to reconcile, since only the index names that file', async () => {
    const dir = repo()
    secondCommit(dir)
    rmSync(join(dir, 'a.txt'))
    await postBashHandler(shellCall('git checkout a.txt', dir, 'claude'))
    expect(reconcileRequests(), 'reconcile requests after git checkout a.txt with a.txt deleted from disk').toContain(foldPath(normalizePath(dir)))
  })
})

// Provenance: HAND-DERIVED from the shell's NAME=value word grammar (a quoted value may hold spaces) and git(1) subcommand semantics.
describe('a git command behind quoted env assignments is still git, so its worktree rewrite is seen', () => {
  it.each([
    ['FOO="a b" git restore x', true],
    ["FOO='a b' BAR=1 git restore x", true],
    ['FOO=1 git restore x', true],
    ['FOO="a b" git restore --staged x', false],
    ['FOO="a b" git status', false],
    ['FOO="a b" echo git restore x', false],
    ['FOO="a b" git reset --hard', true],
  ])('gitMayRewriteWorktree(%s) -> %s', (segment, expected) => {
    expect(gitMayRewriteWorktree(segment, tmpdir())).toBe(expected)
  })

  it.each([
    ['FOO="a b" git merge --no-commit topic', true],
    ['FOO=1 git merge --no-commit topic', true],
    ['FOO="a b" git status', false],
  ])('reflogDiffMisses(%s) -> %s', (segment, expected) => {
    expect(reflogDiffMisses(segment)).toBe(expected)
  })
})

describe('a git checkout, reset or stash in patch mode asksfor a reconcile, since the hunks it picks rewrite the worktree', () => {
  it.each([['echo y | git checkout -p'], ['git checkout -p other'], ['git checkout other -p'], ['git reset -p'], ['git restore -p'], ['git stash -p']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    secondCommit(dir)
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'branch', 'other'], { cwd: dir, stdio: 'ignore' })
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('a git stash whose -h or --help follows an option, a -m value or -- is not a help request', () => {
  it.each([
    ['git stash push -m -h', '.'],
    ['git stash push -m --help', '.'],
    ['git stash -k -m -h', '.'],
    ['git stash push -- -h', '.'],
    ['git -C sub stash push -m -h', 'sub'],
    ['git stash -m list', '.'],
    ['git stash push --message=--help', '.'],
  ])('%s asks the worker to reconcile %s', async (command, where) => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'))
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(join(dir, where))))
  })

  it('a PowerShell-tool-shaped git stash push -m -h asks the worker to reconcile', async () => {
    const dir = repo()
    await postBashHandler(shellCall('git stash push -m -h', dir, 'copilot'))
    expect(reconcileRequests(), 'reconcile requests after the copilot-shaped git stash push -m -h').toContain(foldPath(normalizePath(dir)))
  })

  it.each([['git stash -h'], ['git stash --help'], ['git stash push -h'], ['git stash list'], ['git stash show -p']])('%s is read-only and asks for no reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

describe('a writing command that fails part-way still queues the files it named', () => {
  it.each([
    ['sed -i s/one/two/ a.txt missing.txt', 2, 'a.txt'],
    // GNU sed 4.9 `sed --help` (captured this run): -e, -f, -l take a value; -i takes an attached suffix only.
    ['sed -i -es/one/two/ a.txt missing.txt', 2, 'a.txt'],
    ['sed -i -nes/one/two/ a.txt missing.txt', 2, 'a.txt'],
    ['sed -i -fscript.sed a.txt missing.txt', 2, 'a.txt'],
    ['sed -ie.bak s/one/two/ a.txt missing.txt', 2, 'a.txt'],
    ['sed -i -l5 s/one/two/ a.txt missing.txt', 2, 'a.txt'],
    ['sed -i -e s/one/two/ a.txt missing.txt', 2, 'a.txt'],
    ['tee out.txt /nonexistent/t2.txt', 1, 'out.txt'],
  ])('%s, exit %i, queues %s', async (command, exitCode, file) => {
    const dir = repo()
    writeFileSync(join(dir, 'out.txt'), 'x')
    await postBashHandler(failedShellCall(command, dir, exitCode))
    expect(getDirtyPaths().map(foldPath), `dirty queue after ${command}`).toContain(foldPath(resolveIndexPath(file, dir)))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe.each(['claude', 'copilot'] as const)('sed -i queues exactly the files it names, on the %s shape', (shape) => {
  it.each([
    ['sed -i -es/one/two/ a.txt b.txt', ['a.txt', 'b.txt']],
    ['sed -i -l 5 s/one/two/ a.txt b.txt', ['a.txt', 'b.txt']],
    ['sed -i -e s/one/two/ a.txt b.txt', ['a.txt', 'b.txt']],
    ['sed --expr=s/one/two/ -i a.txt b.txt', ['a.txt', 'b.txt']],
    // HAND-DERIVED from GNU sed 4.9 --help: -f takes script.sed as its value, and no -i means no edit.
    ['sed -fscript.sed a.txt b.txt', []],
  ])('%s', async (command, files) => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'x')
    writeFileSync(join(dir, 'b.txt'), 'x')
    await postBashHandler(shellCall(command, dir, shape))
    expect(getDirtyPaths().map(foldPath).sort(), `dirty queue after ${command}`).toEqual(files.map((f) => foldPath(resolveIndexPath(f, dir))).sort())
  })
})

describe('a git restore is staged-only only without a worktree flag', () => {
  it.each([['git restore --staged --worktree a.txt'], ['git restore -S -W a.txt'], ['git restore --worktree --staged a.txt']])('%s queues the file it puts back', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(getDirtyPaths().map(foldPath), `dirty queue after ${command}`).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })

  it('git restore --staged a.txt rewrites only the index, so it queues nothing and asks for nothing', async () => {
    const dir = repo()
    await postBashHandler(shellCall('git restore --staged a.txt', dir, 'claude'))
    expect(getDirtyPaths()).toEqual([])
    expect(reconcileRequests()).toEqual([])
  })

  it.each([['git restore --st a.txt'], ['git restore --stag a.txt']])('%s is an abbreviation of --staged, so it queues nothing and asks for nothing', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(getDirtyPaths(), `dirty queue after ${command}`).toEqual([])
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })

  it('git restore --staged --work a.txt puts the worktree back too, so it queues the file', async () => {
    const dir = repo()
    await postBashHandler(shellCall('git restore --staged --work a.txt', dir, 'claude'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.txt', dir)))
  })
})

describe('git reset --soft and --mixed discard nothing, so they ask for nothing', () => {
  it.each([['git reset --soft'], ['git reset --mixed']])('%s asks for no reconcile', async (command) => {
    const dir = repo()
    secondCommit(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

/** Branch `other` adds b.txt, then HEAD returns to its branch and gains c.txt, so `git merge other` is a real three-way merge. */
function divergedOther(dir: string): void {
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' })
  }
  git('checkout', '-q', '-b', 'other')
  writeFileSync(join(dir, 'b.txt'), 'other\n')
  git('add', 'b.txt')
  git('commit', '-qm', 'other')
  git('checkout', '-q', '-')
  writeFileSync(join(dir, 'c.txt'), 'mine\n')
  git('add', 'c.txt')
  git('commit', '-qm', 'mine')
}

describe('git merge --no-commit or --squash and cherry-pick -n rewrite the worktree without moving HEAD, so they ask for a reconcile', () => {
  it.each([['git merge --no-commit other'], ['git merge --squash other'], ['git merge --no-ff --no-commit other'], ['git merge --no-com other'], ['git cherry-pick -n other'], ['git cherry-pick --no-commit other'], ['git cherry-pick -xn other']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })

  it.each([['git merge --no-ff other'], ['git cherry-pick abc1234']])('%s, which commits, asks for no reconcile', async (command) => {
    const dir = repo()
    secondCommit(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

describe('git pull --no-commit or --squash rewrites the worktree without moving HEAD, so it asks for a reconcile', () => {
  it.each([['git pull --no-rebase --squash . other'], ['git pull --no-commit . other'], ['git pull --squash . other']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('a sequencer abort, skip or quit rewrites the worktree without a queue entry, so it asks for a reconcile', () => {
  it.each([['git merge --abort'], ['git merge --quit'], ['git cherry-pick --abort'], ['git cherry-pick --skip'], ['git cherry-pick --quit'], ['git revert --abort'], ['git revert --skip'], ['git rebase --abort'], ['git rebase --skip'], ['git am --abort'], ['git am --skip'], ['true && git cherry-pick --skip']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('two or more head-moving git segments in one command ask for a reconcile, since the reflog diff sees only the last move', () => {
  it.each([['git checkout other && git checkout -'], ['git switch other && git switch -'], ['git merge other && git merge other'], ['git checkout other; git checkout -'], ['git pull --ff-only; git pull --ff-only'], ['git checkout other && git pull --ff-only'], ['git cherry-pick HEAD~1 && git cherry-pick HEAD']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('git rebase, cherry-pick or revert with --continue asks for a reconcile, since the replayed step is all HEAD@{1} covers', () => {
  it.each([['git rebase --continue'], ['git rebase --cont'], ['git cherry-pick --continue'], ['git revert --continue'], ['true && git rebase --continue']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('git am in any form asks for a reconcile, since no reflog diff covers the patch it applies or its --continue', () => {
  it.each([['git am patch.mbox'], ['git am --continue'], ['git am --cont'], ['git am --resolved'], ['git am -r'], ['true && git am --continue']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('git revert in any form asks for a reconcile, since it is in no reflog diff the hook takes', () => {
  it.each([['git revert HEAD'], ['git revert --no-edit HEAD'], ['git revert --no-commit HEAD'], ['git revert -n HEAD'], ['true && git revert HEAD']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('a cherry-pick or revert naming several revisions or a range replays several commits, so it asks for a reconcile', () => {
  it.each([['git cherry-pick HEAD~1 HEAD'], ['git cherry-pick HEAD~1..HEAD'], ['git cherry-pick HEAD~2...HEAD'], ['git cherry-pick ^HEAD~1 HEAD'], ['git cherry-pick --stdin'], ['git revert HEAD HEAD~1'], ['true && git cherry-pick HEAD~1 HEAD']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })
})

describe('a single head-moving git command, or a status, asks for no reconcile', () => {
  it.each([['git checkout other'], ['git status && git checkout other'], ['git status'], ['git cherry-pick -x HEAD']])('%s asks for no reconcile', async (command) => {
    const dir = repo()
    divergedOther(dir)
    await postBashHandler(shellCall(command, dir, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

describe('a PowerShell comma list is not one file name, so it asks for a reconcile', () => {
  it.each([['Set-Content a.ts,b.ts -Value x'], ['New-Item a.ts,b.ts'], ['Out-File -FilePath a.ts,b.ts'], ['Copy-Item a.ts,b.ts sub'], ['Remove-Item a.ts,b.ts'], ['Remove-Item -Path a.ts, b.ts']])(
    '%s asks the worker to reconcile',
    async (command) => {
      const dir = repo()
      await postBashHandler(shellCall(command, dir, 'copilot'))
      expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
    },
  )

  it('keeps a comma in a -Value out of the path, so the file is named and nothing is requested', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.ts'), 'x')
    await postBashHandler(shellCall('Set-Content -Path a.ts -Value 1,2,3', dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.ts', dir)))
    expect(reconcileRequests()).toEqual([])
  })

  it('keeps a quoted comma inside one file name', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a,b.ts'), 'x')
    await postBashHandler(shellCall("Set-Content -Path 'a,b.ts' -Value x", dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a,b.ts', dir)))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a home-relative write target is not a concrete path, so it asks for a reconcile', () => {
  it.each([['echo hi > ~/p/a.ts'], ['echo hi >> ~/p/a.ts'], ['Set-Content ~/p/a.ts -Value hi']])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
    expect(getDirtyPaths().map(foldPath)).not.toContain(foldPath(resolveIndexPath('~/p/a.ts', dir)))
  })
})

describe('a directory change other than a leading cd asks for a reconcile, since later writes resolve against the wrong directory', () => {
  it.each([
    ['ls; cd sub; echo hi > c.ts'],
    ['ls && cd sub && tee c.ts'],
    ['pushd sub && sed -i s/x/y/ c.ts'],
    ['ls; cd sub; Set-Content c.ts hi'],
    ['cd $X && echo hi > c.ts'],
    ['cd -; echo hi > c.ts'],
    ['cd ~ && echo hi > c.ts'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
    expect(getDirtyPaths().map(foldPath)).not.toContain(foldPath(resolveIndexPath('c.ts', dir)))
  })

  it('keeps the names a write queues before a later cd, and asks for nothing more', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.ts'), 'x')
    await postBashHandler(shellCall('echo hi > a.ts; cd sub', dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('a.ts', dir)))
    expect(reconcileRequests()).toEqual([])
  })

  it('keeps a leading cd to a concrete directory, so its writes queue under that directory', async () => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'c.ts'), 'x')
    await postBashHandler(shellCall('cd sub && echo hi > c.ts', dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('c.ts', join(dir, 'sub'))))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a leading cd to a directory that does not exist asks for a reconcile, since the write lands where the shell stayed', () => {
  it.each([
    ['cd nonexist; echo hi > c.ts'],
    ['cd nonexist\necho hi > c.ts'],
    ['cd nonexist; cd sub; echo hi > c.ts'],
    ['cd nonexist 2>/dev/null; echo hi > c.ts'],
    ['cd nonexist || echo hi > c.ts'],
  ])('%s asks the worker to reconcile', async (command) => {
    const dir = repo()
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
    expect(getDirtyPaths().map(foldPath)).not.toContain(foldPath(resolveIndexPath('c.ts', dir)))
  })

  it('keeps a leading cd to an existing directory separated by a semicolon', async () => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'c.ts'), 'x')
    await postBashHandler(shellCall('cd sub; echo hi > c.ts', dir, 'copilot'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('c.ts', join(dir, 'sub'))))
    expect(reconcileRequests()).toEqual([])
  })
})

describe('a redirect on a directory change is still a write, so it asks for a reconcile', () => {
  it.each([
    ['cd sub 2> a.txt', '.'],
    ['cd sub; cd .. > a.txt', 'sub'],
    ['pushd sub >/dev/null; popd > a.txt', '.'],
    ['Set-Location sub > a.txt', '.'],
  ])('%s asks the worker to reconcile %s', async (command, where) => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'))
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(join(dir, where))))
  })

  it.each([['cd sub 2>/dev/null'], ['cd sub >/dev/null 2>&1'], ['pushd sub >/dev/null; popd >/dev/null'], ['Set-Location sub > $null']])('%s writes no file and asks for nothing', async (command) => {
    const dir = repo()
    mkdirSync(join(dir, 'sub'))
    await postBashHandler(shellCall(command, dir, 'copilot'))
    expect(getDirtyPaths()).toEqual([])
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })
})

describe('a doubled single quote and a GNU long option are read as the shell reads them', () => {
  it("reads a doubled single quote as one quote inside the name", () => {
    expect(extractPowerShellWriteTargets("Set-Content 'it''s.ts' -Value x").written).toEqual(["it's.ts"])
  })

  it('reads a doubled double quote inside a double-quoted name as one quote', () => {
    expect(extractPowerShellWriteTargets('Set-Content "say ""hi"".ts" -Value x').written).toEqual(['say "hi".ts'])
  })

  it('reads rm --recursive sub as a remove of sub alone', () => {
    expect(extractPowerShellWriteTargets('rm --recursive sub')).toEqual({ written: [], removed: ['sub'] })
  })
})

// Two real repositories side by side (`a` and `b`) under the probe root, so `../b` and `-C ../b` name a real second repository. The probe repos live under this repo's gitignored .tmp/, not the OS temp dir (enqueueDirtyPathSafe drops temp paths) and not a host drive path (relative on Linux).
const PROBE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '.tmp', 'probe-repos')
function probePair(): { a: string; b: string } {
  mkdirSync(PROBE_ROOT, { recursive: true })
  const root = mkdtempSync(join(PROBE_ROOT, 'pair-'))
  dirs.push(root)
  const a = join(root, 'a')
  const b = join(root, 'b')
  for (const dir of [a, b]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    const hermetic = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false']
    execFileSync('git', [...hermetic, 'init', '-q'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', [...hermetic, 'add', '.'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', [...hermetic, '-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir, stdio: 'ignore' })
  }
  return { a, b }
}

describe('a git command option that makes git run a program asks for a reconcile of the repository it ran in and of its -C target', () => {
  it.each([
    ['fetch --upload-pack', 'git fetch --upload-pack="touch M" ../b', 'a'],
    ['-C ../b fetch --upload-pack', 'git -C ../b fetch --upload-pack="touch M" ../a', 'b'],
    ['push --receive-pack', 'git push --receive-pack="touch M" ../b', 'a'],
    ['-C ../b push --receive-pack', 'git -C ../b push --receive-pack="touch M" ../a', 'b'],
    ['pull --upload-pack', 'git pull --upload-pack="touch M" ../b', 'a'],
    ['-C ../b pull --upload-pack', 'git -C ../b pull --upload-pack="touch M" ../a', 'b'],
    ['clone -u', 'git clone -u "touch M" ../b c', 'a'],
    ['ls-remote --upload-pack', 'git ls-remote --upload-pack="touch M" ../b', 'a'],
    ['-C ../b ls-remote --upload-pack', 'git -C ../b ls-remote --upload-pack="touch M" ../a', 'b'],
    ['--exec on a long option abbreviation', 'git fetch --exe="touch M" ../b', 'a'],
    ['-c submodule key set to a command', "git -c submodule.s.update='!touch M' log", 'a'],
    ['-c unknown key whose value is a command', "git -c x.y='!touch M' status", 'a'],
    ['-c core.pager on a -C target', 'git -C ../b -c core.pager=touch log', 'b'],
    ['-c remote helper key', 'git -c remote.origin.vcs=touch log', 'a'],
  ])('%s', async (_name, command, where) => {
    const { a, b } = probePair()
    const expected = where === 'a' ? a : b
    await postBashHandler(shellCall(command, a, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(expected)))
  })
})

describe('a git command with no program option queues no file of its own', () => {
  it.each([['git log'], ['git status'], ['git -c color.ui=never status']])('%s asks for no reconcile', async (command) => {
    const { a } = probePair()
    await postBashHandler(shellCall(command, a, 'claude'))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
  })

  it('git fetch ../b queues no dirty path, and asks for the reconcile it always asked for', async () => {
    const { a } = probePair()
    await postBashHandler(shellCall('git fetch ../b', a, 'claude'))
    expect(getDirtyPaths()).toEqual([])
    expect(reconcileRequests()).toContain(foldPath(normalizePath(a)))
  })
})

/** Claude Code's PowerShell tool: the same hook, tool_name PowerShell (shape from tests/shell_write_powershell_tool.test.ts, FORMAT-DERIVED from https://code.claude.com/docs/en/hooks.md). */
function powerShellToolCall(command: string, cwd: string): HookEvent {
  const toolInput = { command, description: 'run' }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'PowerShell', toolInput, sessionId: 'shell-write-session', raw: { tool_name: 'PowerShell', tool_input: toolInput, tool_response: { stdout: 'done', stderr: '', exit_code: 0 }, cwd } })
}

describe('a copy, move or remove that took only some of its files or a folder asks for a reconcile', () => {
  const several = ['mv a.ts b.ts dir/', 'cp a.ts b.ts dir/', 'rm a.ts b.ts', 'Move-Item a.ts b.ts dir', 'Copy-Item a.ts b.ts dir', 'Remove-Item a.ts b.ts']
  const folders = ['cp -a lib src/lib', 'cp -r lib src/lib', 'Copy-Item lib src\\lib -Recurse', 'Copy-Item -Path lib -Destination src\\lib -Recurse']
  const calls: Array<[string, (command: string, cwd: string) => HookEvent]> = [
    ['Claude Code Bash', (c, d) => shellCall(c, d, 'claude')],
    ['Copilot CLI shell', (c, d) => shellCall(c, d, 'copilot')],
    ['Claude Code PowerShell', powerShellToolCall],
  ]
  for (const [label, make] of calls) {
    it.each([...several, ...folders])(`${label}: %s asks the worker to reconcile and names no file`, async (command) => {
      const dir = repo()
      await postBashHandler(make(command, dir))
      expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
      expect(getDirtyPaths(), `files queued by ${command}`).toEqual([])
    })

    it.each([['cp a.ts b.ts', 'b.ts'], ['mv a.ts b.ts', 'b.ts'], ['Copy-Item a.ts b.ts', 'b.ts']])(`${label}: %s still queues just the one named file`, async (command, target) => {
      const dir = repo()
      writeFileSync(join(dir, 'a.ts'), 'x')
      writeFileSync(join(dir, 'b.ts'), 'x')
      await postBashHandler(make(command, dir))
      expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath(target, dir)))
      expect(reconcileRequests(), `reconcile requests after ${command}`).toEqual([])
    })
  }
})
