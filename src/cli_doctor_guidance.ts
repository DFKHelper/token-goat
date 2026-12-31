import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DoctorResult } from './doctor_result.js'
import { recordCreatedBy } from './bridges/created_configs.js'
import { buildGuidanceBlock } from './bridges/guidance_block.js'
import { assertProjectScopeTarget, withInstallScope } from './bridges/project_scope_guard.js'
import { stripDelimitedBlock, upsertDelimitedBlock } from './util_config.js'
import { loadConfig } from './config.js'
import { claudeMdPath, claudeMdSharesAgentsFile, isInstalled } from './install.js'
import { codexAgentsPath, isCodexInstalled } from './bridges/codex_install.js'
import { copilotCliInstructionsPath, isCopilotCliInstalled } from './bridges/copilot_cli_install.js'
import { SIBLING_GATE_MARKERS, VISUALSTUDIO_ADDENDUM_HEADING, VISUALSTUDIO_GUIDANCE_BEGIN, VISUALSTUDIO_GUIDANCE_END } from './bridges/visualstudio_install.js'
import { KIMI_GUIDANCE_BEGIN, KIMI_GUIDANCE_END } from './bridges/kimi_install.js'
import { AIDER_CONVENTIONS_BEGIN, AIDER_CONVENTIONS_END } from './bridges/aider_install.js'
import { commandForEntry } from './entry_command.js'

export const INSTRUCTION_GATE_BEGIN = '<!-- token-goat-begin -->'
export const INSTRUCTION_GATE_END = '<!-- token-goat-end -->'

export const CODEX_GATE_BEGIN = '<!-- token-goat-codex-begin -->'
export const CODEX_GATE_END = '<!-- token-goat-codex-end -->'

/** Every begin and end pair an installer of ours writes a routing gate between, in any file: a gate by any host's block is the gate, so doctor neither reports it missing nor adds a second one beside it. A guard test requires each marker literal in src to be listed here. */
const GATE_MARKER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  [INSTRUCTION_GATE_BEGIN, INSTRUCTION_GATE_END],
  [CODEX_GATE_BEGIN, CODEX_GATE_END],
  ...SIBLING_GATE_MARKERS,
  [VISUALSTUDIO_GUIDANCE_BEGIN, VISUALSTUDIO_GUIDANCE_END],
  [KIMI_GUIDANCE_BEGIN, KIMI_GUIDANCE_END],
  [AIDER_CONVENTIONS_BEGIN, AIDER_CONVENTIONS_END],
]

export const ALL_GATE_MARKERS: ReadonlyArray<readonly [string, string]> = GATE_MARKER_PAIRS.filter((pair, i) => GATE_MARKER_PAIRS.findIndex((q) => q[0] === pair[0]) === i)

/** Whether `content` holds a complete block under any marker pair; a begin marker without its end is a truncated or hand-damaged block, not a gate. */
function textHasGate(content: string, markers: readonly (readonly [string, string])[] = ALL_GATE_MARKERS): boolean {
  return markers.some(([begin, end]) => {
    const at = content.indexOf(begin)
    if (at < 0) return false
    const endAt = content.indexOf(end, at)
    if (endAt < 0) return false
    return !(begin === VISUALSTUDIO_GUIDANCE_BEGIN && content.slice(at, endAt).includes(VISUALSTUDIO_ADDENDUM_HEADING))
  })
}

export interface InstructionGateCandidate {
  readonly filename: string
  readonly relativePath: string
  readonly fullPath: string
  readonly harnessName: string
  readonly exists: boolean
  readonly hasGate: boolean
  readonly beginMarker: string
  readonly endMarker: string
  readonly fallbackToolClause: string
  /** See {@link GuidanceOptions.hostBoundsFirstRead}; true only for a host whose pre-read hook bounds a first whole read. */
  readonly hostBoundsFirstRead?: boolean
}

/** Identify possible instruction files in the workspace or home that should carry the token-goat gate. */
export function findInstructionGateCandidates(rootDir: string = process.cwd()): InstructionGateCandidate[] {
  const candidates: InstructionGateCandidate[] = []

  // 1. CLAUDE.md in project root
  const claudeMdPath = path.join(rootDir, 'CLAUDE.md')
  const claudeMdExists = fs.existsSync(claudeMdPath)
  let claudeMdHasGate = false
  if (claudeMdExists) {
    try {
      const content = fs.readFileSync(claudeMdPath, 'utf8')
      claudeMdHasGate = textHasGate(content)
    } catch {
      // ignore
    }
  }
  candidates.push({
    filename: 'CLAUDE.md',
    relativePath: 'CLAUDE.md',
    fullPath: claudeMdPath,
    harnessName: 'Claude Code',
    exists: claudeMdExists,
    hasGate: claudeMdHasGate,
    beginMarker: INSTRUCTION_GATE_BEGIN,
    endMarker: INSTRUCTION_GATE_END,
    fallbackToolClause: "Claude Code's own Read, Grep, and Glob preference rules",
    hostBoundsFirstRead: !claudeMdSharesAgentsFile(rootDir),
  })

  // 2. AGENTS.md in project root (Codex / cross-agent standard)
  const agentsMdPath = path.join(rootDir, 'AGENTS.md')
  const agentsMdExists = fs.existsSync(agentsMdPath)
  let agentsMdHasGate = false
  if (agentsMdExists) {
    try {
      const content = fs.readFileSync(agentsMdPath, 'utf8')
      agentsMdHasGate = textHasGate(content)
    } catch {
      // ignore
    }
  }
  candidates.push({
    filename: 'AGENTS.md',
    relativePath: 'AGENTS.md',
    fullPath: agentsMdPath,
    harnessName: 'Codex / AGENTS.md',
    exists: agentsMdExists,
    hasGate: agentsMdHasGate,
    beginMarker: CODEX_GATE_BEGIN,
    endMarker: CODEX_GATE_END,
    fallbackToolClause: "Codex's native `exec`, `apply_patch`, and `view_image` tools (shell commands like `cat`/`type` run inside `exec`)",
  })

  // 3. .github/copilot-instructions.md
  const copilotInstructionsPath = path.join(rootDir, '.github', 'copilot-instructions.md')
  const copilotInstructionsExists = fs.existsSync(copilotInstructionsPath)
  let copilotInstructionsHasGate = false
  if (copilotInstructionsExists) {
    try {
      const content = fs.readFileSync(copilotInstructionsPath, 'utf8')
      copilotInstructionsHasGate = textHasGate(content)
    } catch {
      // ignore
    }
  }
  candidates.push({
    filename: 'copilot-instructions.md',
    relativePath: path.join('.github', 'copilot-instructions.md'),
    fullPath: copilotInstructionsPath,
    harnessName: 'GitHub Copilot CLI',
    exists: copilotInstructionsExists,
    hasGate: copilotInstructionsHasGate,
    beginMarker: INSTRUCTION_GATE_BEGIN,
    endMarker: INSTRUCTION_GATE_END,
    fallbackToolClause: "Copilot CLI's native `view`, `grep`, and `glob` tools (with PowerShell commands `Get-Content`/`Select-String` as search fallbacks)",
  })

  return candidates
}

/** Whether `fullPath` holds a complete token-goat block under any marker pair. */
function fileHasGate(fullPath: string): boolean {
  let content: string
  try {
    content = fs.readFileSync(fullPath, 'utf8')
  } catch {
    return false
  }
  return textHasGate(content)
}

/** The user-level instruction files `token-goat install` writes its gate into, which each harness loads in every project: `~/.claude/CLAUDE.md` (or under CLAUDE_CONFIG_DIR), `~/.codex/AGENTS.md` (or under CODEX_HOME), and Copilot CLI's `~/.copilot/copilot-instructions.md` (or under COPILOT_HOME). Returns the ones that carry a complete gate. */
export function findActiveGlobalGates(): string[] {
  return [claudeMdPath(), codexAgentsPath(), copilotCliInstructionsPath()].filter((p) => fileHasGate(p))
}

/** Check whether project instructions files contain the token-goat routing gate. */
export function checkInstructionGates(rootDir: string = process.cwd()): DoctorResult {
  const candidates = findInstructionGateCandidates(rootDir)
  const existingFiles = candidates.filter((c) => c.exists)
  const gatedFiles = existingFiles.filter((c) => c.hasGate)
  const activeGlobal = findActiveGlobalGates()

  if (gatedFiles.length > 0 || activeGlobal.length > 0) {
    const names = [...activeGlobal, ...gatedFiles.map((c) => c.relativePath)].join(', ')
    return {
      name: 'Instruction gate',
      status: 'ok',
      message: `active in ${names}`,
    }
  }

  // No gate anywhere, but the project has instruction files to carry one:
  if (existingFiles.length > 0) {
    const unGated = existingFiles.map((c) => c.relativePath).join(', ')
    return {
      name: 'Instruction gate',
      status: 'warn',
      message: `missing in ${unGated} and in the user-level instruction files \`${commandForEntry('token-goat install')}\` writes (agents will bypass token-goat and read whole files). Run \`${commandForEntry('token-goat doctor --fix')}\` to inject automatically.`,
    }
  }

  return {
    name: 'Instruction gate',
    status: 'warn',
    message: `missing: no user-level instruction file carries it and no project instruction file was found (CLAUDE.md, AGENTS.md, or .github/copilot-instructions.md). Run \`${commandForEntry('token-goat install')}\`, or \`${commandForEntry('token-goat doctor --fix')}\` to create CLAUDE.md with the routing gate.`,
  }
}

/** Injects the routing gate into the project's instruction files, only when no gate is active anywhere: a user-level gate written by `token-goat install` already reaches every project, and copying it into a project file the user commits would duplicate guidance loaded every session, in a block nothing refreshes or uninstalls. */
export function repairInstructionGates(rootDir: string = process.cwd()): { repairs: string[]; errors: string[] } {
  // Confined to the project: a clone can check an instruction file in as a link to a private file, and the repair would back that file up into the tree and append to it.
  return withInstallScope(rootDir, () => repairInstructionGatesScoped(rootDir))
}

/** The real path of an existing file (so CLAUDE.md linked to AGENTS.md is one file), or the path itself when it is not there. */
function realPathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

/** The routing gate block `doctor --fix` writes for a candidate, byte for byte. */
function doctorGateBlock(c: InstructionGateCandidate, gdrive: boolean): string {
  return buildGuidanceBlock({
    beginMarker: c.beginMarker,
    endMarker: c.endMarker,
    fallbackToolClause: c.fallbackToolClause,
    gdrive,
    ...(c.hostBoundsFirstRead === undefined ? {} : { hostBoundsFirstRead: c.hostBoundsFirstRead }),
  })
}

/** Strips the block `doctor --fix` wrote into a file that also holds another host's gate. Only a block identical to what doctor writes goes: a hand-edited one, or one an installer of ours wrote with different text, stays. Returns whether it removed one. */
function removeOwnDuplicateGate(c: InstructionGateCandidate, gdrive: boolean, rootDir: string): boolean {
  const content = fs.readFileSync(c.fullPath, 'utf8').replace(/\r\n/g, '\n')
  const begin = content.indexOf(c.beginMarker)
  if (begin < 0) return false
  const endAt = content.indexOf(c.endMarker, begin)
  if (endAt < 0 || content.slice(begin, endAt + c.endMarker.length) !== doctorGateBlock(c, gdrive).replace(/\r\n/g, '\n')) return false
  if (!textHasGate(content, ALL_GATE_MARKERS.filter(([b]) => b !== c.beginMarker && b !== VISUALSTUDIO_GUIDANCE_BEGIN))) return false
  assertProjectScopeTarget(c.fullPath, rootDir)
  return stripDelimitedBlock(c.fullPath, c.beginMarker, c.endMarker)
}

function repairInstructionGatesScoped(rootDir: string): { repairs: string[]; errors: string[] } {
  const repairs: string[] = []
  const errors: string[] = []
  const candidates = findInstructionGateCandidates(rootDir)
  const gdrive = loadConfig(rootDir).gdrive?.enabled ?? true
  for (const c of candidates) {
    try {
      if (c.exists && removeOwnDuplicateGate(c, gdrive, rootDir)) repairs.push(`Removed the duplicate token-goat routing gate doctor added to ${c.relativePath}, which already carries another host's gate`)
    } catch (e) {
      errors.push(`Failed to remove the duplicate routing gate from ${c.relativePath}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (candidates.some((c) => c.hasGate) || findActiveGlobalGates().length > 0) return { repairs, errors }
  const existingUngated = candidates.filter((c) => c.exists)

  const fallback = candidates[0]
  if (!fallback) return { repairs, errors }
  const targets = existingUngated.length > 0 ? existingUngated : [fallback]

  const done = new Set<string>()
  for (const target of targets) {
    try {
      assertProjectScopeTarget(target.fullPath, rootDir)
      const real = realPathOrSelf(target.fullPath)
      if (done.has(real)) continue
      done.add(real)
      const block = buildGuidanceBlock({
        beginMarker: target.beginMarker,
        endMarker: target.endMarker,
        fallbackToolClause: target.fallbackToolClause,
        gdrive,
        ...(target.hostBoundsFirstRead === undefined ? {} : { hostBoundsFirstRead: target.hostBoundsFirstRead }),
      })
      // Recorded as created when it was not there before, so `uninstall -p` removes the file once stripping the block leaves it empty, as it does for the CLAUDE.md install writes.
      recordCreatedBy([target.fullPath], () => {
        fs.mkdirSync(path.dirname(target.fullPath), { recursive: true })
        upsertDelimitedBlock(target.fullPath, target.beginMarker, target.endMarker, block)
      })
      repairs.push(`Injected token-goat routing gate into ${target.relativePath}`)
    } catch (e) {
      errors.push(`Failed to inject routing gate into ${target.relativePath}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return { repairs, errors }
}

/** Warns if only IDE workspace folders are present: the project has a .vscode, .idea, .cursor or .vs folder and no CLI harness is configured, either in the project or at user level by `token-goat install`. */
export function checkHarnessCacheEfficiency(rootDir: string = process.cwd()): DoctorResult | null {
  const hasVscode = fs.existsSync(path.join(rootDir, '.vscode'))
  const hasIdea = fs.existsSync(path.join(rootDir, '.idea'))
  const hasCursor = fs.existsSync(path.join(rootDir, '.cursor')) || fs.existsSync(path.join(rootDir, '.cursorrules'))
  const hasVs = fs.existsSync(path.join(rootDir, '.vs'))

  const ideDetected = [
    hasVscode && 'VS Code',
    hasIdea && 'JetBrains',
    hasCursor && 'Cursor',
    hasVs && 'Visual Studio',
  ].filter(Boolean) as string[]

  const hasClaude = fs.existsSync(path.join(rootDir, '.claude')) || fs.existsSync(path.join(rootDir, 'CLAUDE.md'))
  const hasCopilot =
    fs.existsSync(path.join(rootDir, '.github', 'hooks')) ||
    fs.existsSync(path.join(rootDir, '.github', 'copilot-instructions.md'))
  const hasCodex = fs.existsSync(path.join(rootDir, '.codex')) || fs.existsSync(path.join(rootDir, 'AGENTS.md'))

  // `token-goat install` wires the CLI harnesses at user level by default, so a project with no harness files of its own is still covered.
  const cliDetected = [
    (hasClaude || isInstalled('user')) && 'Claude Code',
    (hasCopilot || isCopilotCliInstalled()) && 'Copilot CLI',
    (hasCodex || isCodexInstalled()) && 'Codex',
  ].filter(Boolean) as string[]

  if (ideDetected.length > 0 && cliDetected.length === 0) {
    return {
      name: 'Harness efficiency',
      status: 'warn',
      message: `${ideDetected.join(', ')} workspace detected without CLI harness config. IDE hooks cannot fold/trim built-in reads. If you also use a CLI agent, run \`${commandForEntry('token-goat install')}\` for Claude Code, or \`${commandForEntry('token-goat install --codex')}\` or '--copilot' for those.`,
    }
  }

  if (cliDetected.length > 0) {
    return {
      name: 'Harness efficiency',
      status: 'ok',
      message: `CLI harness configured (${cliDetected.join(', ')})`,
    }
  }

  return null
}
