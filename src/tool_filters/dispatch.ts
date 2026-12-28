// Dispatch layer: command → filter selection, compound-command handling, and the `compressOutput` entry point with compression profiles. Faithful port of the Python `select_filter` / `detect_from_command` / `try_wrap_compound_segments` / `compress_output` / `filter_by_name` surface.
//
// `TOOL_FILTERS` is the ordered registry every per-tool filter joins as the batched port proceeds (test-runners, package-managers, linters, ...). Order matters: more specific filters must precede the generic package-manager handlers they overlap with — each batch documents its placement.

import type { ApplyOptions, CompressedOutput, ToolFilter } from './base.js'
import { resolveMinNetSavingsBytes } from './base.js'
import { parseCompressionProfile, type CompressionProfile } from '../config_types.js'
import { resolveIndexPath } from '../paths.js'
import { GenericFilter, PassthroughFilter } from './generic.js'
import { goTestFilter } from './go_test.js'
import { REDIRECT_TOKEN_RE, combineStreams, hasBareBackgroundOrNewline, hasUnquotedOperator, resolvePackageManagerScript, shlexSplit, stripPrefixes } from './helpers.js'
import { redactSecrets } from '../secret_redact.js'
import { AI_CLI_FILTERS } from './ai_clis.js'
import { BUILD_FILTERS } from './build.js'
import { CI_FILTERS, genericCIFilter } from './ci.js'
import { CLOUD_FILTERS } from './cloud.js'
import { SHELL_FILE_FILTERS } from './shell_file.js'
import { LANGUAGE_FILTERS, bunFilter } from './languages.js'
import { MISC_FILTERS, playwrightFilter, cypressFilter, tailTruncFilter } from './misc.js'
import { CONTAINER_FILTERS } from './containers.js'
import { GIT_FILTERS } from './git.js'
import { LINTER_FILTERS } from './linters.js'
import { PACKAGE_MANAGER_FILTERS } from './package_managers.js'
import { pytestFilter } from './pytest.js'
import { TEST_RUNNER_FILTERS } from './test_runners.js'

/** Ordered per-tool filter registry. Filled batch by batch; `selectFilter` returns null (and the hook leaves the command unwrapped) for anything no entry matches. Order matters: more specific filters must precede the generic package-manager handlers they overlap with — each batch documents its placement. */
export const TOOL_FILTERS: ToolFilter[] = [
  // Batch A — test runners. Node family (jest/mocha/ava/tap, vitest, node --test) first, then the bespoke runners (pytest, go test) that need their own structural logic. No overlap with later batches; safe at the head — except `go-test`, which must precede any future `go build`/`go run` filter (both match `go`), so it is registered here ahead of the build batch.
  ...TEST_RUNNER_FILTERS,
  pytestFilter,
  goTestFilter,
  // PlaywrightFilter and CypressFilter must precede BunFilter: BunFilter also claims 'bunx', so `bunx playwright test` / `bunx cypress run` would route to BunFilter first without this ordering. Both filters have custom matches() that handle npx/pnpx/bunx with playwright/cypress as the next positional.
  playwrightFilter,
  cypressFilter,
  // BunFilter must precede the package-manager batch: NodePackageFilter also claims 'bun', and first-match wins. BunFilter's routing (test/build/run) is richer than the generic npm-family handler.
  bunFilter,
  // Batch B — package managers. NpmInstallFilter / PnpmFilter / YarnFilter must precede the general NodePackageFilter that handles `npm audit` and other subcommands. DepListFilter is last: it matches a subset of binaries already claimed by pip/uv/poetry filters, triggered only on list/freeze/tree/show/ls.
  ...PACKAGE_MANAGER_FILTERS,
  // Batch C — linters. PylintFilter precedes the generic LinterFilter (which also declares 'pylint') to ensure the structured dedup path runs for pylint output. PrettierFilter and BiomeFilter precede any future npm/npx-wrapper handler that might match 'npx prettier'. All other linters are single-binary and order only matters within the group to preserve the Python FILTERS registration precedence.
  ...LINTER_FILTERS,
  // Batch D — vcs. Git-specific filters: specific subcommands first, generic GitFilter last. GitFilter catches every remaining git subcommand not claimed by GitLogFilter, GitDiffFilter, GitStatusVerboseFilter, etc.
  ...GIT_FILTERS,
  // Batch E — build tools. CargoFilter handles all cargo subcommands internally; GoFilter must follow goTestFilter (Batch A) because both match `go`. NxFilter/TurboFilter match npx/pnpx so they must follow the package-manager batch but their own subcommand check prevents false positives.
  ...BUILD_FILTERS,
  // Batch F — containers / kubernetes. KubectlLogsFilter must precede KubectlFilter (both match `kubectl`/`k`); DockerComposeFilter must precede DockerFilter (both match `docker`). See containers.ts ordering comment.
  ...CONTAINER_FILTERS,
  // Batch G — cloud / IaC. AwsCliFilter must precede AwsFilter (both match `aws`/`aws2`; AwsCliFilter owns the CFN/S3 routing; AwsFilter is the simpler JSON-array fallback). See cloud.ts ordering comment.
  ...CLOUD_FILTERS,
  // Batch I — AI-CLI streaming assistants. GhCopilotFilter must precede GhRunLogFilter and GhFilter (all match `gh`; GhCopilotFilter only fires for `gh copilot explain/suggest`). AI_CLI_FILTERS is therefore spread BEFORE CI_FILTERS, not after — despite the general "append" convention.
  ...AI_CLI_FILTERS,
  // Batch H — CI runners, security scanners, and the keyword-based generic CI log filter. GhRunLogFilter precedes GhFilter (both match `gh`); GenericCIFilter is last (keyword-only, not binary-gated).
  ...CI_FILTERS.filter((f) => f !== genericCIFilter),
  ...SHELL_FILE_FILTERS,
  // Batch K1 — language runtimes and compilers.
  ...LANGUAGE_FILTERS,
  // Batch K2 — db clients, runners, CSS-preprocessors, system-package managers, and generic catch-alls (env dump, JSON array, severity-log, tail-trunc). PlaywrightFilter and CypressFilter from this family are registered above (before BunFilter) — they are NOT included in MISC_FILTERS. TailTruncFilter (content-based, matches() always false, applied explicitly rather than auto-dispatched) should remain last in MISC_FILTERS as a matter of convention.
  ...MISC_FILTERS.filter((f) => f !== tailTruncFilter),
  // GenericCIFilter is keyword-only rather than binary-gated, so it is a catch-all for the whole registry and not just for its own family: it claims any command whose text mentions `logs`, `pipeline`, `workflow` or `--log` anywhere, including inside a path or a search pattern. Spread in Batch H's position it therefore sat ahead of SHELL_FILE_FILTERS, LANGUAGE_FILTERS and MISC_FILTERS, and took commands off the binary-gated filter that understood them: `rg -n -C 8 'pipeline\(|from_pretrained' src` and `grep -n 'workflow\|PERSIST_PATHS' ...` both arrived at a CI log compressor rather than at the search filter that groups by `file:line:`. Registered after every filter that can claim a command, for the same reason its own family list keeps it last, one scope up. Everything ahead of it is binary-gated, so nothing that used to reach it stops reaching it unless a filter named for the actual binary claims it first.
  genericCIFilter,
  // TailTruncFilter keeps the final slot it has always held. It is content-based and applied explicitly rather than auto-dispatched, and its matches() always returns false, so no ordering around it can change which command reaches which filter: it is spread out of MISC_FILTERS and re-appended purely so the keyword catch-all above can sit after every filter that does match.
  tailTruncFilter,
]

/** Compression profiles → effective line cap; `minimal` also skips progress collapse. */
const PROFILE_CAPS: Record<CompressionProfile, number> = { aggressive: 50, balanced: 200, minimal: 500 }

/** Peel a leading `cd DIR &&`/`cd DIR ;` off `argv` so the real command lands at argv[0] for matching, and shift `cwd` to DIR so package-manager script resolution (below) resolves against the right `package.json`. Deliberately narrow: only a single `cd` immediately followed by exactly one directory token and a top-level `&&`/`;` separator qualifies. A bare `cd`, a `cd DIR` with nothing following, or a `cd` displaced from argv[0] by an earlier pass-through (e.g. inside a subshell, where shlexSplit tokenizes `(cd` as one token) are left untouched -- this is filter-selection routing, not general shell-grammar parsing. When `cwd` is `undefined` (the caller never had one), the peeled cwd stays `undefined` too: peeling must not conjure a cwd that lets script resolution run somewhere it previously couldn't -- callers that never pass cwd see no behaviour change beyond the peel itself. */
function peelLeadingCd(argv: string[], cwd: string | undefined): { argv: string[]; cwd: string | undefined } | null {
  if (argv.length < 3 || argv[0] !== 'cd') return null
  const sep = argv[2]
  if (sep !== '&&' && sep !== ';') return null
  const remainder = argv.slice(3)
  if (remainder.length === 0) return null
  const dir = argv[1]!
  return { argv: remainder, cwd: cwd === undefined ? undefined : resolveIndexPath(dir, cwd) }
}

/** The argv (and cwd) a command is actually dispatched on: `cd DIR &&` peeled off when {@link peelLeadingCd} applies, otherwise the input unchanged. Single source of truth so a caller that needs the same tokens the filter was CHOSEN from -- notably `bash_runner`, which hands argv to `compressOutput` for flag/pattern extraction -- cannot drift from `selectFilter`. Deriving argv independently left `cd` and a directory at argv[0..1], so every argv-reading filter (grep's pattern, cargo/dotnet/gh's subcommand, make's target, ...) read the wrong tokens on a cd-prefixed command. */
export function dispatchArgv(argv: string[], cwd?: string): { argv: string[]; cwd: string | undefined } {
  return peelLeadingCd(argv, cwd) ?? { argv, cwd }
}

/** Return the first registered filter whose `matches(argv)` is true, or null when none applies (callers should NOT wrap such commands — the subprocess overhead would be pure cost). argv is prefix-stripped first so `sudo time python -m pytest` resolves to the pytest filter. When `cwd` is supplied and `argv` is a package-manager run-script form (`npm test`, `npm run build`, `yarn lint`, `pnpm run build`, `bun run build`), this first tries resolving the aliased script (via the nearest ancestor `package.json`) and dispatching on THAT — so `npm test` backed by `"test": "vitest run"` matches the vitest filter instead of the generic npm one. If resolution isn't applicable/safe or the resolved command matches no filter, this falls through to the unresolved `argv` exactly as before (which still lets the generic npm/pnpm/yarn/bun filter claim it). */
export function selectFilter(argv: string[], cwd?: string): ToolFilter | null {
  return selectFilterMatch(argv, cwd)?.filter ?? null
}

/** The words a filter is chosen on: `cd DIR &&` peeled, then leading assignments and launcher words stripped, so `AWS_PROFILE=dev terraform plan` gives `terraform plan`. A filter reads its subcommand, flags and pattern from the words it is handed, so these -- and never the raw words -- are what it must receive. Prefix-stripping can consume every word (bare `env`, `env -0`); the first word is kept then, so a dedicated env filter can still opt in. Empty only for empty input. */
export function matchedWords(argv: string[], cwd?: string): { words: string[]; cwd: string | undefined } {
  const { argv: effectiveArgv, cwd: effectiveCwd } = dispatchArgv(argv, cwd)
  const stripped = stripPrefixes(effectiveArgv)
  return { words: stripped.length > 0 ? stripped : effectiveArgv.slice(0, 1), cwd: effectiveCwd }
}

/** {@link selectFilter} plus the words the filter was chosen on (see {@link matchedWords}), for a caller that goes on to run the filter and must hand it the same words. */
export function selectFilterMatch(argv: string[], cwd?: string): { filter: ToolFilter; argv: string[] } | null {
  if (argv.length === 0) return null
  const { words: resolved, cwd: effectiveCwd } = matchedWords(argv, cwd)
  if (resolved.length === 0) return null
  const filter = firstMatchingFilter(resolved, effectiveCwd)
  return filter === null ? null : { filter, argv: resolved }
}

function firstMatchingFilter(resolved: string[], effectiveCwd: string | undefined): ToolFilter | null {
  if (effectiveCwd !== undefined) {
    const scriptArgv = resolvePackageManagerScript(resolved, effectiveCwd)
    if (scriptArgv !== null) {
      const scriptResolved = stripPrefixes(scriptArgv)
      if (scriptResolved.length > 0) {
        for (const f of TOOL_FILTERS) {
          try {
            if (f.matches(scriptResolved)) return f
          } catch {
            // A filter raising during matches() must not break dispatch.
          }
        }
      }
    }
  }
  for (const f of TOOL_FILTERS) {
    try {
      if (f.matches(resolved)) return f
    } catch {
      // A filter raising during matches() must not break dispatch.
    }
  }
  return null
}

/** True when any argv token is a bare shell redirect (`>`, `2>`, `>>`, `<`, ...). */
function hasRedirect(argv: string[]): boolean {
  return argv.some((tok) => REDIRECT_TOKEN_RE.test(tok))
}

/** True when an unescaped `$(` or backtick would trigger shell substitution. Single quotes suppress both; double quotes do not. */
function hasActiveCommandSubstitution(command: string): boolean {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      i += 1
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true
      continue
    }
    if (ch === "'") {
      quote = "'"
      continue
    }
    if (ch === '"') {
      quote = '"'
      continue
    }
    if (ch === '`' || (ch === '$' && command[i + 1] === '(')) return true
  }
  return false
}

/** Parse a shell command string and return `{ filter, argv }`, or null when the command is empty/oversized, contains active command substitutions (`$()` or backticks), unquoted control operators (`&&`, `||`, `|`, `;`), a bare `&` (background operator), an embedded newline, uses redirects, or matches no filter. The wrapper only intercepts a single command, so compounds/pipelines/backgrounded/multi-line commands are left untouched. */
export function detectFromCommand(command: string, cwd?: string): { filter: ToolFilter; argv: string[] } | null {
  if (!command || command.length > 65536) return null
  if (hasActiveCommandSubstitution(command)) return null
  // Quote-aware: a `|`/`;`/`&&`/`||` inside a quoted argument (`grep -E 'foo|bar'`) is literal text, not a control operator, and must not disqualify an otherwise-single command.
  if (hasUnquotedOperator(command, ['&&', '||', '|', ';'])) return null
  if (hasBareBackgroundOrNewline(command)) return null
  let argv: string[]
  try {
    argv = shlexSplit(command)
  } catch {
    return null
  }
  if (hasRedirect(argv)) return null
  return selectFilterMatch(argv, cwd)
}

/** Options for {@link compressOutput}. */
export interface CompressOptions {
  maxLines?: number
  maxBytes?: number
  compressionProfile?: CompressionProfile
}

/** Canonical wrapper entry point: run `filter` over the captured output and return a {@link CompressedOutput}. Valid profiles reach the filter's exception-safe `apply`; unrecognized profiles are rejected first. The profile sets the effective line cap; an explicit tighter `maxLines` still wins. */
export function compressOutput(
  filter: ToolFilter,
  stdout: string,
  stderr: string,
  exitCode: number,
  argv: string[],
  opts: CompressOptions = {},
): CompressedOutput {
  const profile = parseCompressionProfile(opts.compressionProfile ?? 'balanced')
  const maxLines = opts.maxLines ?? 1000
  let effectiveMaxLines = PROFILE_CAPS[profile]
  if (maxLines < effectiveMaxLines) effectiveMaxLines = maxLines
  const skipProgress = profile === 'minimal'
  const applyOpts: ApplyOptions = { maxLines: effectiveMaxLines, skipProgress }
  if (opts.maxBytes !== undefined) applyOpts.maxBytes = opts.maxBytes
  return filter.apply(stdout, stderr, exitCode, argv, applyOpts)
}

/** What a caller actually delivers after {@link compressOutput}, split into the pieces so each caller can assemble its own body. */
export interface DeliveredCompression {
  /** True when the rewrite cleared the net-benefit floor and the compressed body ships. */
  readonly applied: boolean
  /** The body without the marker: the compressed text, or the original streams when the floor was not cleared. */
  readonly text: string
  /** The trailing compression marker, or `''` when nothing was applied. */
  readonly marker: string
  /** The underlying measurement, for stats and reporting. */
  readonly compressed: CompressedOutput
}

/** The single definition of "what does the model actually receive for this command". A rewrite whose savings do not clear the marker's own byte cost plus the configured floor destabilises the bytes for too small a gain, so below the floor the ORIGINAL streams ship untouched (no compression marker) -- exactly as though no filter had matched, EXCEPT redaction: `compressed` already ran `filter.apply()`, which redacts secret-shaped values before any truncator can cut one below its recognition floor (see base.ts's Step 1.5/9.5 comments). Falling back to the raw `combineStreams(stdout, stderr)` here used to throw that redaction away -- a credential in a command whose compression didn't clear the net-benefit floor shipped to the model raw, live, on this exact rewrite surface. Re-redacting the raw streams on the fallback path keeps the invariant "the net-benefit gate only ever discards compression, never redaction" true for both branches; it is a no-op whenever nothing in stdout/stderr looked like a secret. Callers assemble `text + marker` themselves rather than receiving a finished body, because the runner caps tokens BETWEEN the two so the savings marker survives truncation. Anything measuring delivery (see `token-goat bench`) must go through here rather than re-deriving the gate, or the measurement can disagree with what ships. */
export function deliverCompressed(
  filter: ToolFilter,
  stdout: string,
  stderr: string,
  exitCode: number,
  argv: string[],
  opts: CompressOptions = {},
): DeliveredCompression {
  const compressed = compressOutput(filter, stdout, stderr, exitCode, argv, opts)
  const minNet = resolveMinNetSavingsBytes()
  const applied = compressed.worthApplying(minNet)
  const text = applied ? compressed.text : redactSecrets(combineStreams(stdout, stderr)).text
  const marker = applied ? compressed.withMarker(minNet).slice(compressed.text.length) : ''
  return { applied, text, marker, compressed }
}

/** Look up a registered filter by name. `"generic"` resolves to a fresh {@link GenericFilter} (the explicit opt-in fallback, not in `TOOL_FILTERS`). Returns null for unknown names; the wrapper then falls back to {@link selectFilter}. */
export function filterByName(name: string): ToolFilter | null {
  if (name === 'generic') return new GenericFilter()
  if (name === 'passthrough') return new PassthroughFilter()
  for (const f of TOOL_FILTERS) if (f.name === name) return f
  return null
}
