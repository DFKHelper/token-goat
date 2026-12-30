// Batch F — container / kubernetes filter family.
//
// Faithfully ported from the Python bash_compress.py container family: DockerFilter, DockerComposeFilter, KubectlFilter, KubectlLogsFilter, HelmFilter.
//
// Dispatch ordering in CONTAINER_FILTERS: 1. KubectlLogsFilter before KubectlFilter — both match `kubectl`/`k`; KubectlLogsFilter's custom matches() gate (requires the `logs` positional arg) is the more specific guard and must win first. 2. DockerComposeFilter before DockerFilter — both match `docker`; the compose-subcommand check in DockerComposeFilter.matches() would lose to DockerFilter's generic binary match if DockerFilter came first.

import { countNoun } from '../util.js'
import { ToolFilter } from './base.js'
import {
  ERROR_SIGNAL_RE,
  TIMESTAMP_PREFIX_RE,
  headTailCompress,
  headTailKeepErrors,
  pathName,
  pathStem,
  positionalArgs,
  truncateTableRows,
} from './helpers.js'
import { echoedValue } from '../hint_suggestion_guard.js'

// --------------------------------------------------------------------------- Docker regexes (BuildKit and legacy format) ---------------------------------------------------------------------------

// #N sha256:… digest lines or #N resolve … lines — noise
const _DOCKER_DIGEST_RE = /^\s*#\d+\s+(sha256:[a-f0-9]{8,}|resolve\s)/
// #N 12.3MB / 50.0MB … — layer-transfer progress
const _DOCKER_PROGRESS_RE = /^\s*#\d+\s+\d+(?:\.\d+)?(?:MB|kB|GB)\s+\//
// #N [internal/build/stage …] or => … — step header (keep)
const _DOCKER_STEP_RE = /^\s*=>\s|^\s*#\d+\s+\[(internal|build|stage)/
// #N 0.123s some body line — step body (drop unless step header or error)
const _DOCKER_STEP_BODY_RE = /^\s*#\d+\s+\d+(?:\.\d+)?\s+/
// #N ERROR: process "..." did not complete successfully — BuildKit's verdict line for a failed step; capture group 1 is the step number
const _DOCKER_STEP_FAILED_RE = /^\s*#(\d+)\s+ERROR:/
// the step number of a body line, to match it against a failed step
const _DOCKER_STEP_NUMBER_RE = /^\s*#(\d+)\s/
// #N CACHED — layer reused from cache; dozens appear on warm builds
const _DOCKER_CACHED_RE = /^\s*#\d+\s+CACHED\s*$/
// push noise: "Layer already exists" / "Mounted from …" / "Pushing N:"
const _DOCKER_PUSH_NOISE_RE = /^\s*(?:\S+:\s+)?(?:Layer already exists|Mounted from \S+|Pushing\s+\S+:\s+\d)/i
// pull per-layer status lines
const _DOCKER_PULL_LAYER_RE =
  /^\s*[a-f0-9]{12}:\s+(?:Pull complete|Verifying Checksum|Download complete|Already exists|Waiting|Pulling fs layer)/i
// old-format (non-BuildKit) patterns
const _DOCKER_OLD_CACHE_RE = /^ *---> Using cache\s*$/
const _DOCKER_OLD_SHA_RE = /^ *---> (?:sha256:)?[0-9a-f]{12,}\s*$/
const _DOCKER_OLD_STEP_RE = /^Step \d+\/\d+ : /
const _DOCKER_OLD_SUCCESS_RE = /^Successfully built [0-9a-f]+/
const _DOCKER_OLD_INTERMEDIATE_RE = /^Removing intermediate container [0-9a-f]+/
// Real-world RUN failures rarely spell the literal word "error" (npm/yarn use "npm ERR!"), but docker's own legacy builder always emits this line right after a failed step's command output, so it's a reliable signal even when the command's own error text doesn't say "error".
const _DOCKER_OLD_STEP_ERROR_RE = /error|returned a non-zero code/i

// --------------------------------------------------------------------------- DockerFilter ---------------------------------------------------------------------------

export class DockerFilter extends ToolFilter {
  readonly name = 'docker'
  override readonly binaries = new Set(['docker', 'buildah', 'podman', 'nerdctl'])

  // Every rule below is about image transfer and build noise -- layer digests, pull/push progress, cached step lines, step bodies -- so the filter is declared for exactly the subcommands that emit them, including buildah's `bud` spelling of build, `create` and `plugin install`/`plugin upgrade`, which pull layers and emit the same per-layer status lines as `pull`. The base matcher scans the first three positionals, so the management-command spellings (`docker image pull`, `docker container create`) are covered by the same entries. With no subcommand set it claimed every `docker …` invocation and removed a single blank line from the ones it has no rules for, which matters because dispatch stops at the first match: `docker logs` on a service repeating a heartbeat went 8702 bytes in, 8701 out, where the generic compressor it was displacing returns 6987. On output with nothing repeated (`docker images` here: 15912 bytes) neither saves anything, so the gain is confined to the repetitive case -- but a filter that claims a command it cannot compress blocks whatever could.
  override readonly subcommands = new Set(['build', 'bud', 'buildx', 'pull', 'push', 'run', 'load', 'create', 'install', 'upgrade'])

  override matches(argv: string[]): boolean {
    return !_isComposeInnerOutput(argv) && super.matches(argv)
  }

  // Docker writes progress/errors to stderr; only stdout carries build bodies. Merge with stderr first so errors appear before raw build output.
  override compress(stdout: string, stderr: string, _exitCode: number, _argv: string[]): string {
    // Note: reversed arg order (stderr, stdout) — docker progress goes to stderr
    const merged = this.combineOutput(stderr, stdout)
    const lines = merged.split('\n')
    let kept: string[] = []
    let droppedDigest = 0
    let droppedProgress = 0
    let droppedBody = 0
    let droppedCached = 0
    let droppedPushNoise = 0
    let droppedPullLayers = 0

    // The failing RUN step's own output is the diagnosis (tools spell it 'Error:', 'npm error', 'error:'), so its whole body is kept; BuildKit's summary box repeats only the last 10 lines of it.
    const failedSteps = new Set<string>()
    for (const line of lines) {
      const failed = _DOCKER_STEP_FAILED_RE.exec(line)
      if (failed) failedSteps.add(failed[1]!)
    }

    for (const line of lines) {
      if (_DOCKER_DIGEST_RE.test(line)) { droppedDigest++; continue }
      if (_DOCKER_PROGRESS_RE.test(line)) { droppedProgress++; continue }
      if (_DOCKER_CACHED_RE.test(line)) { droppedCached++; continue }
      if (_DOCKER_PUSH_NOISE_RE.test(line)) { droppedPushNoise++; continue }
      if (_DOCKER_PULL_LAYER_RE.test(line)) { droppedPullLayers++; continue }
      // Drop step body lines (prefixed timestamp/counter) unless they are step headers or carry an error/warning signal.
      if (
        _DOCKER_STEP_BODY_RE.test(line) &&
        !_DOCKER_STEP_RE.test(line) &&
        !line.includes('ERROR') &&
        !line.toUpperCase().includes('WARN') &&
        !failedSteps.has(_DOCKER_STEP_NUMBER_RE.exec(line)?.[1] ?? '')
      ) {
        droppedBody++
        continue
      }
      kept.push(line)
    }

    // Old-format (non-BuildKit) docker build enhancement pass
    if (lines.some((l) => _DOCKER_OLD_STEP_RE.test(l))) {
      const oldStepCount = lines.filter((l) => _DOCKER_OLD_STEP_RE.test(l)).length
      const oldCacheCount = lines.filter((l) => _DOCKER_OLD_CACHE_RE.test(l)).length
      const oldNew: string[] = []
      let oldStepHdr: string | null = null
      let oldStepErr = false
      let oldDroppedCache = 0
      let oldDroppedSha = 0
      let oldDroppedImd = 0
      let oldDroppedStep = 0

      for (const ol of kept) {
        if (_DOCKER_OLD_SUCCESS_RE.test(ol)) {
          if (oldStepHdr !== null && !oldStepErr) oldDroppedStep++
          else if (oldStepHdr !== null) oldNew.push(oldStepHdr)
          oldStepHdr = null
          oldNew.push(ol)
          continue
        }
        if (_DOCKER_OLD_CACHE_RE.test(ol)) { oldDroppedCache++; continue }
        if (_DOCKER_OLD_SHA_RE.test(ol)) { oldDroppedSha++; continue }
        if (_DOCKER_OLD_INTERMEDIATE_RE.test(ol)) { oldDroppedImd++; continue }
        if (_DOCKER_OLD_STEP_RE.test(ol)) {
          if (oldStepHdr !== null) {
            if (oldStepErr) oldNew.push(oldStepHdr)
            else oldDroppedStep++
          }
          oldStepHdr = ol
          oldStepErr = false
          continue
        }
        if (_DOCKER_OLD_STEP_ERROR_RE.test(ol)) oldStepErr = true
        oldNew.push(ol)
      }
      if (oldStepHdr !== null) {
        if (oldStepErr) oldNew.push(oldStepHdr)
        else oldDroppedStep++
      }
      if (oldCacheCount > 0) {
        oldNew.unshift(`[building ${oldStepCount} layers, ${oldCacheCount} cached]`)
      }
      kept = oldNew
      // Suppress the old-format individual drop counters that were already folded in
      void oldDroppedCache; void oldDroppedSha; void oldDroppedImd; void oldDroppedStep
    }

    const parts: string[] = []
    if (droppedDigest) parts.push(`${droppedDigest} digest`)
    if (droppedProgress) parts.push(`${droppedProgress} transfer`)
    if (droppedBody) parts.push(`${droppedBody} body`)
    if (droppedCached) parts.push(`${droppedCached} CACHED`)
    if (droppedPushNoise) parts.push(`${droppedPushNoise} push-layer`)
    if (droppedPullLayers) parts.push(`${droppedPullLayers} pull-layer`)
    if (parts.length) kept.push(`[token-goat: dropped ${parts.join(', ')} lines]`)

    return this.finalize(kept)
  }
}

// --------------------------------------------------------------------------- DockerCompose helpers + filter ---------------------------------------------------------------------------

// Streaming service logs: "service_name | message"
const _DC_SERVICE_LOG_RE = /^(?<svc>[a-zA-Z0-9_\-.]+(?:-\d+)?)\s*\|\s*(?<msg>.*)$/
// Pulling service lines: "Pulling service_name (image:tag)..."
const _DC_PULLING_RE = /^Pulling\s+\S+\s+\(.*\)\s*\.\.\.\s*$/
// Health-check retry lines
const _DC_HEALTH_RE = /Container\s+\S+\s+(Waiting|health:\s+\w+|starting|unhealthy)/i

const MAX_STREAM_TAIL = 200
const MAX_STREAM_ERRORS = 20

/** The line count of `--tail N`, `--tail=N` or `-n N` in a compose command, or null when absent or not a positive whole number (`all`). */
function _composeTailArg(argv: string[]): number | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const value = a === '--tail' || a === '-n' ? argv[i + 1] : a.startsWith('--tail=') ? a.slice('--tail='.length) : undefined
    if (value !== undefined && /^\d+$/.test(value) && Number(value) > 0) return Number(value)
  }
  return null
}

// Compose options that take a SEPARATE next-token value and may sit before the subcommand, so the value is not mistaken for it.
const _COMPOSE_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--parallel', '--progress', '-c', '--context', '-H', '--host'])

// The compose subcommands whose output is the inner program's own, not service logs: `exec` and `run` pass that program's stdout through, so regrouping its `name|value` rows by their first cell would reorder and cut query output.
const _COMPOSE_INNER_OUTPUT = new Set(['exec', 'run'])

/** The compose subcommand of `docker compose ...` or `docker-compose ...` (options that take a value skipped), or null when argv is neither. */
function _composeSubcommand(argv: string[]): string | null {
  if (argv.length === 0) return null
  const stem = pathStem(argv[0]!).toLowerCase()
  const name = pathName(argv[0]!).toLowerCase()
  if (stem === 'docker-compose' || name === 'docker-compose') return positionalArgs(argv.slice(1), _COMPOSE_GLOBAL_VALUE_FLAGS)[0] ?? ''
  if (stem === 'docker' || name === 'docker') {
    const pos = positionalArgs(argv.slice(1), _COMPOSE_GLOBAL_VALUE_FLAGS)
    return pos[0] === 'compose' ? (pos[1] ?? '') : null
  }
  return null
}

/** True for `compose exec` and `compose run`, whose output is the inner program's. No docker filter claims these: the docker one would otherwise take `run` for `docker run`. */
function _isComposeInnerOutput(argv: string[]): boolean {
  return _COMPOSE_INNER_OUTPUT.has(_composeSubcommand(argv) ?? '')
}

export class DockerComposeFilter extends ToolFilter {
  readonly name = 'docker-compose'
  // binaries declared for documentation; matches() below is the real gate
  override readonly binaries = new Set(['docker-compose', 'docker'])
  override readonly errorPassthrough = true

  override matches(argv: string[]): boolean {
    const sub = _composeSubcommand(argv)
    return sub !== null && !_COMPOSE_INNER_OUTPUT.has(sub)
  }

  protected override compressBody(stdout: string, stderr: string, _exitCode: number, argv: string[]): string {
    const merged = this.combineOutput(stdout, stderr)
    const lines = merged.split('\n')

    const serviceLines = new Map<string, string[]>()
    const kept: string[] = []
    let pullingCount = 0
    let pullingKept = 0
    const healthCounts = new Map<string, number>()

    for (const line of lines) {
      // Health-check retry collapsing
      if (_DC_HEALTH_RE.test(line)) {
        const words = line.split(/\s+/)
        const containerKey = words[1] ?? 'container'
        const prev = healthCounts.get(containerKey) ?? 0
        healthCounts.set(containerKey, prev + 1)
        if (prev === 0) kept.push(line)
        continue
      }

      // Pulling lines: keep the first, collapse the rest
      if (_DC_PULLING_RE.test(line)) {
        pullingCount++
        if (pullingKept === 0) { kept.push(line); pullingKept = 1 }
        continue
      }

      // Streaming service log lines: buffer per service
      const sm = _DC_SERVICE_LOG_RE.exec(line)
      if (sm) {
        const svc = sm.groups?.['svc'] ?? sm[1]!
        if (!serviceLines.has(svc)) serviceLines.set(svc, [])
        serviceLines.get(svc)!.push(line)
        continue
      }

      kept.push(line)
    }

    // Flush pulled-count summary
    if (pullingCount > pullingKept) {
      kept.push(`[token-goat: ${countNoun(pullingCount - pullingKept, 'more Pulling line')} elided]`)
    }

    // Flush health-check summaries
    for (const [containerKey, count] of [...healthCounts.entries()].sort()) {
      if (count > 1) {
        kept.push(`[token-goat: ${countNoun(count - 1, 'more health-check wait line')} for ${containerKey}]`)
      }
    }

    // Flush service log buffers — collapse services with >50 lines
    const STREAM_THRESHOLD = 50
    // A `--tail N` the command gave is the length it asked to see, so it replaces the default tail, up to MAX_STREAM_TAIL.
    const STREAM_TAIL = Math.min(_composeTailArg(argv) ?? 10, MAX_STREAM_TAIL)
    for (const svc of [...serviceLines.keys()].sort()) {
      const svcLines = serviceLines.get(svc)!
      if (svcLines.length <= Math.max(STREAM_THRESHOLD, STREAM_TAIL)) {
        kept.push(...svcLines)
      } else {
        const tailLines = svcLines.slice(-STREAM_TAIL)
        // The error lines of the cut part stay, first MAX_STREAM_ERRORS of them, in order; the message after the `|` is what is tested, so a service named `error-proxy` does not keep every line.
        const errorLines = svcLines
          .slice(0, svcLines.length - STREAM_TAIL)
          .filter((l) => ERROR_SIGNAL_RE.test(_DC_SERVICE_LOG_RE.exec(l)?.groups?.['msg'] ?? l))
          .slice(0, MAX_STREAM_ERRORS)
        const extra = svcLines.length - STREAM_TAIL - errorLines.length
        const errorNote = errorLines.length ? ` and ${countNoun(errorLines.length, 'error line')} from the cut part` : ''
        kept.push(`[token-goat: ${extra} lines from ${svc} elided (showing last ${STREAM_TAIL}${errorNote})]`)
        kept.push(...errorLines, ...tailLines)
      }
    }

    return this.finalize(kept)
  }
}

// --------------------------------------------------------------------------- Kubectl table / describe / events helpers ---------------------------------------------------------------------------

function _compressKubectlTable(text: string, maxRows = 10): string {
  return truncateTableRows(text, maxRows, 'use --selector or -l to narrow')
}

const _MAX_PER_REASON = 3

function _compressKubectlEvents(text: string): string {
  const lines = text.split('\n')
  const nonEmpty = lines.filter((l) => l.trim())
  if (nonEmpty.length <= 5) return text
  const header = nonEmpty[0]!
  if (!header.toUpperCase().includes('REASON')) {
    return _compressKubectlTable(text, 10)
  }
  const reasonIdx = header.toUpperCase().indexOf('REASON')
  const groups = new Map<string, string[]>()
  for (const row of nonEmpty.slice(1)) {
    let reason = 'Unknown'
    if (row.length > reasonIdx) {
      const tail = row.slice(reasonIdx)
      const words = tail.split(/\s+/).filter(Boolean)
      if (words.length > 0) reason = words[0]!
    }
    if (!groups.has(reason)) groups.set(reason, [])
    groups.get(reason)!.push(row)
  }
  const kept: string[] = [header]
  let totalElided = 0
  for (const [reason, rows] of groups.entries()) {
    if (rows.length <= _MAX_PER_REASON) {
      kept.push(...rows)
    } else {
      const elided = rows.length - _MAX_PER_REASON
      totalElided += elided
      kept.push(...rows.slice(-_MAX_PER_REASON))
      kept.push(`  [token-goat: ${elided} earlier ${echoedValue(reason)} events elided]`)
    }
  }
  if (totalElided) {
    kept.push(`[token-goat: ${totalElided} events collapsed; use --field-selector to filter]`)
  }
  return kept.join('\n')
}

// The only describe labels dropped, each with the indented lines under it: volume mounts, environment, tolerations and the service address-family settings are long and rarely the answer. Every other line is kept, so a label kubectl adds later or a field not named here (Endpoints, Port, TargetPort, Taints, Liveness) is never lost.
const _DESCRIBE_NOISE_LABELS = new Set([
  'Mounts', 'Environment', 'Volumes', 'Tolerations', 'Node-Selectors', 'Session Affinity',
  'Internal Traffic Policy', 'IP Families', 'IP Family Policy', 'IPs',
])

function _compressKubectlDescribe(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  const droppedLabels = new Set<string>()
  let droppedCount = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const stripped = line.trim()
    if (!stripped) { i++; continue }

    const labelKey = stripped.includes(':') ? stripped.split(':')[0]! : ''

    // Collapse Labels / Annotations: keep header + first 3 indented entries
    if (labelKey === 'Labels' || labelKey === 'Annotations') {
      kept.push(line)
      const headerIndent = line.length - line.trimStart().length
      const entries: string[] = []
      i++
      while (i < lines.length) {
        const nxt = lines[i]!
        const nxtIndent = nxt.trim() ? nxt.length - nxt.trimStart().length : 0
        if (nxt.trim() && nxtIndent > headerIndent) {
          entries.push(nxt)
          i++
        } else {
          break
        }
      }
      kept.push(...entries.slice(0, 3))
      if (entries.length > 3) {
        kept.push(' '.repeat(headerIndent + 2) + `[token-goat: ${countNoun(entries.length - 3, 'more entry', 'more entries')} elided]`)
      }
      continue
    }

    // Conditions: keep the whole section
    if (stripped.startsWith('Conditions:')) {
      kept.push(line)
      i++
      while (i < lines.length) {
        const nxt = lines[i]!
        if (!nxt.trim()) break
        kept.push(nxt)
        i++
      }
      continue
    }

    // Events: keep the last 10 event rows of THIS resource, elide older with a count. `kubectl describe` without a name emits one document per resource, so the section must stop at the first line indented no deeper than the `Events:` header itself: that line starts the next resource, and consuming it here would drop every later resource and misreport the elision count.
    if (stripped.startsWith('Events:')) {
      kept.push('')
      kept.push(line.replace(/\s+$/, ''))
      const eventIndent = line.length - line.trimStart().length
      const eventLines: string[] = []
      i++
      while (i < lines.length) {
        const nxt = lines[i]!
        if (nxt.trim()) {
          const nxtIndent = nxt.length - nxt.trimStart().length
          if (nxtIndent <= eventIndent) break
          eventLines.push(nxt)
        }
        i++
      }
      if (eventLines.length > 10) {
        kept.push(`  [token-goat: ${eventLines.length - 10} earlier events elided]`)
        kept.push(...eventLines.slice(-10))
      } else {
        kept.push(...eventLines)
      }
      continue
    }

    // Noise labels: drop the line and the deeper-indented lines under it, and count them for the note.
    if (_DESCRIBE_NOISE_LABELS.has(labelKey)) {
      const noiseIndent = line.length - line.trimStart().length
      droppedLabels.add(labelKey)
      droppedCount++
      i++
      while (i < lines.length && lines[i]!.trim() && lines[i]!.length - lines[i]!.trimStart().length > noiseIndent) {
        droppedCount++
        i++
      }
      continue
    }

    kept.push(line)
    i++
  }

  if (droppedCount > 0) kept.push(`[token-goat: ${countNoun(droppedCount, 'line')} elided (${[...droppedLabels].join(', ')})]`)

  if (kept.length === 0) {
    return lines.slice(0, 20).join('\n') + '\n[token-goat: describe output truncated]'
  }
  return kept.join('\n')
}

// kubectl's global options that take a SEPARATE next-token value rather than a `--flag=value` or a no-value boolean form. These are valid before the subcommand (`kubectl -n myns get pods`, `kubectl --context prod describe pod x`), so positionalArgs must skip both the flag and its value token to keep pos[0]/pos[1] pointing at the real subcommand/resource, matching the AWS_GLOBAL_VALUE_FLAGS precedent in cloud_providers.ts.
const KUBECTL_GLOBAL_VALUE_FLAGS = new Set([
  '-n',
  '--namespace',
  '--context',
  '--kubeconfig',
  '--cluster',
  '--user',
  '-s',
  '--server',
  '--token',
  '--as',
  '--as-group',
  '--request-timeout',
])

// --------------------------------------------------------------------------- KubectlFilter ---------------------------------------------------------------------------

/** Output formats that produce a document or a template result rather than a table. `kubectl get` defaults to a table, which {@link _compressKubectlTable} is right to truncate: the rows that survive stay readable and the marker says how many did not. A document is not a table, and truncating one leaves something the caller cannot parse at all. Measured against the shipped 2.9.27 binary on 2026-09-23, a 1445-line `-o json` listing was cut to ten lines in the middle of an object -- 99% gone, the remainder not valid JSON -- and a 121-line `-o yaml` one was cut mid-document, each under a marker offering `--selector` as the remedy, which does not make either parseable. `wide`, `name` and `custom-columns` are absent deliberately. All three stay line-oriented, so a truncated one is still valid and the marker still discloses the loss; they are the same case as the default table, not this one. Matched as prefixes rather than whole words, because every suffixed spelling kubectl accepts extends one of these four: `jsonpath`, `jsonpath-file` and `jsonpath-as-json` all extend `json`, `go-template-file` extends `go-template`, and `templatefile` extends `template`. Nothing line-oriented shares a prefix with them, and a format kubectl does not accept never reaches here at all -- it exits with the error on stderr and no stdout to compress. This regex is a string literal in the shipped bundle rather than a comment the bundler strips, and `containers.ts` is hook-eager through the bash filter registry, so the shorter form is bytes on every install as well as the simpler statement of the rule. */
const _KUBECTL_STRUCTURED_OUTPUT = /^(json|yaml|go-template|template)/

/** The value of `-o`/`--output` in any of kubectl's four spellings -- separate, `=`-joined, or glued to the short flag -- lowercased, or an empty string when the flag is absent. */
function kubectlOutputFormat(argv: string[]): string {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '-o' || a === '--output') return (argv[i + 1] ?? '').toLowerCase()
    if (a.startsWith('--output=')) return a.slice('--output='.length).toLowerCase()
    if (a.startsWith('-o=')) return a.slice('-o='.length).toLowerCase()
    if (a.startsWith('-o') && !a.startsWith('--') && a.length > 2) return a.slice(2).toLowerCase()
  }
  return ''
}

function isKubectlStructuredOutput(argv: string[]): boolean {
  return _KUBECTL_STRUCTURED_OUTPUT.test(kubectlOutputFormat(argv))
}

export class KubectlFilter extends ToolFilter {
  readonly name = 'kubectl'
  override readonly binaries = new Set(['kubectl', 'k', 'k9s', 'oc'])
  override readonly errorPassthrough = true

  protected override compressBody(stdout: string, stderr: string, _exitCode: number, argv: string[]): string {
    const pos = positionalArgs(argv.slice(1), KUBECTL_GLOBAL_VALUE_FLAGS)
    const subcommand = pos[0] ?? ''
    let text = stdout

    if ((subcommand === 'get' || subcommand === 'top') && !isKubectlStructuredOutput(argv)) {
      if (text.includes('\n')) {
        const resource = pos[1] ?? ''
        if (resource === 'events' || resource === 'ev' || resource === 'event') {
          text = _compressKubectlEvents(text)
        } else {
          text = _compressKubectlTable(text, 10)
        }
      }
    } else if (subcommand === 'describe') {
      if (text.includes('\n')) text = _compressKubectlDescribe(text)
    } else if (subcommand === 'apply' || subcommand === 'create' || subcommand === 'delete') {
      // Typically short — pass through
    } else if (subcommand === 'logs') {
      if (text.includes('\n')) {
        const nonEmpty = text.split('\n').filter((l) => l.trim())
        if (nonEmpty.length > 50) {
          text = headTailKeepErrors(nonEmpty, 30, 20, 'log line')
        } else {
          text = nonEmpty.join('\n')
        }
      }
    } else if (subcommand === 'exec') {
      // Interactive — pass through
    } else if (subcommand === 'diff') {
      const diffLines = text.split('\n')
      if (diffLines.length > 50) {
        // Same 50-line budget, no longer spent entirely on the front. A `kubectl diff` lists resources in whatever order the manifests were given, so the change that matters is as likely to be in the last resource as the first, and a tail of zero meant every resource past the budget vanished with only a count to show for it.
        text = headTailCompress(diffLines, 35, 15, 'diff line')
      }
    }

    if (stderr.trim()) {
      return text.trim() ? `${text.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}` : stderr
    }
    return text
  }
}

// --------------------------------------------------------------------------- KubectlLogsFilter helpers ---------------------------------------------------------------------------

// HTTP access-log pattern: IP + HTTP method/path/status
const _KUBE_ACCESS_LOG_RE =
  /(?:\d{1,3}\.){3}\d{1,3}.*?"(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s[^"]*"\s+(\d{3})\b/

// Stack-trace frame patterns (Java, Python, Go, Node)
const _KUBE_STACKFRAME_RE = /^\s+(?:at\s+[\w.$<>]+\(|File "[^"]+", line \d+|goroutine \d+ \[|\s+\.\.\.)/

// A Python traceback frame is TWO physical lines: a `File "...", line N, in func` header, immediately followed by an indented source-snippet line (e.g. `    bar()`) that does NOT itself match _KUBE_STACKFRAME_RE. Used by _collapseStackTraces to pair the two together so MAX_FRAMES always lands on a frame boundary, never splitting a kept File line from its own source line (or vice versa), and so "N more frames" counts real frames, not physical lines.
const _PY_FILE_LINE_RE = /^\s+File "[^"]+", line \d+/

// Pod/container prefix for --prefix and sidecar-style output
const _KUBECTL_POD_PREFIX_RE =
  /^\[[^\]]+\]\s+|^[a-z0-9][a-z0-9\-.]*\s+\|\s+/

function _collapseAccessLogs(lines: string[]): string[] {
  const ACCESS_THRESHOLD = 20
  // A request answered with a 5xx status is a failure the reader looks for, so the first MAX_KEPT_5XX of them stay out of the fold.
  const MAX_KEPT_5XX = 20
  if (lines.filter((l) => _KUBE_ACCESS_LOG_RE.test(l)).length <= ACCESS_THRESHOLD) return lines
  const out: string[] = []
  const counts: Record<string, number> = {}
  let folded = 0
  let kept5xx = 0
  for (const line of lines) {
    const m = _KUBE_ACCESS_LOG_RE.exec(line)
    if (!m) { out.push(line); continue }
    const status = m[1]!
    if (status.startsWith('5') && kept5xx < MAX_KEPT_5XX) { kept5xx++; out.push(line); continue }
    const bucket = `${status[0]}xx`
    counts[bucket] = (counts[bucket] ?? 0) + 1
    folded++
  }
  const detail = Object.entries(counts).sort().map(([k, v]) => `${k}: ${v}`).join(', ')
  const keptNote = kept5xx ? `; ${countNoun(kept5xx, 'request')} answered with a 5xx status kept above` : ''
  out.push(`[token-goat: ${folded} HTTP access log lines collapsed (${detail})${keptNote}]`)
  return out
}

function _collapseStackTraces(lines: string[]): string[] {
  const MAX_FRAMES = 5
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    if (_KUBE_STACKFRAME_RE.test(lines[i]!)) {
      // Group contiguous stack-frame lines into logical frames rather than physical lines. A Python `File "...", line N` header absorbs its immediately-following indented source-snippet line into the same frame (see _PY_FILE_LINE_RE); `at ...` (Java) and `goroutine N [...]:` headers are standalone single-line frames. Without this pairing, the un-indented exception-summary line that always follows the last Python frame must NOT be absorbed, so absorption additionally requires the next line to be indented.
      const frames: string[][] = []
      let j = i
      while (j < lines.length && _KUBE_STACKFRAME_RE.test(lines[j]!)) {
        const line = lines[j]!
        const next = lines[j + 1]
        const pairsWithSource =
          _PY_FILE_LINE_RE.test(line) &&
          next !== undefined &&
          /^\s/.test(next) &&
          !_KUBE_STACKFRAME_RE.test(next)
        if (pairsWithSource) {
          frames.push([line, next!])
          j += 2
        } else {
          frames.push([line])
          j += 1
        }
      }
      out.push(...frames.slice(0, MAX_FRAMES).flat())
      if (frames.length > MAX_FRAMES) {
        out.push(`    ... ${countNoun(frames.length - MAX_FRAMES, 'more frame')}`)
      }
      i = j
    } else {
      out.push(lines[i]!)
      i++
    }
  }
  return out
}

function _normaliseLogLine(line: string): string {
  const noPod = line.replace(_KUBECTL_POD_PREFIX_RE, '')
  return noPod.replace(TIMESTAMP_PREFIX_RE, '').trim()
}

function _dedupLogLinesWithPodPrefix(lines: string[], keepFirstN = 3): string[] {
  const out: string[] = []
  const seen = new Map<string, number>()
  const omit = new Map<string, number>()
  let prevKey: string | null = null

  for (const line of lines) {
    const key = _normaliseLogLine(line)
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)

    if (count < keepFirstN) {
      // Flush any pending omit marker when moving to a different message
      if (prevKey !== null && prevKey !== key) {
        const pendingOmit = omit.get(prevKey) ?? 0
        if (pendingOmit > 0) {
          out.push(`[token-goat: ${countNoun(pendingOmit, 'more similar line')} omitted]`)
          omit.set(prevKey, 0)
        }
      }
      out.push(line)
    } else {
      omit.set(key, (omit.get(key) ?? 0) + 1)
    }
    prevKey = key
  }

  // Flush final omit counters in insertion order
  const flushed = new Set<string>()
  for (const [key, count] of omit.entries()) {
    if (count > 0 && !flushed.has(key)) {
      out.push(`[token-goat: ${countNoun(count, 'more similar line')} omitted]`)
      flushed.add(key)
    }
  }
  return out
}

function _jsonBlobParses(blobLines: string[]): boolean {
  try {
    JSON.parse(blobLines.join('\n'))
    return true
  } catch {
    return false
  }
}

function _jsonBlobSummary(blobLines: string[]): string {
  try {
    const obj: unknown = JSON.parse(blobLines.join('\n'))
    if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
      const rec = obj as Record<string, unknown>
      for (const key of ['message', 'msg', 'level', 'severity', 'event', 'type']) {
        if (key in rec) return `: ${key}=${JSON.stringify(rec[key])}`
      }
    }
  } catch {
    // ignore
  }
  return ''
}

/** Net braces opened by one line, ignoring braces inside a double-quoted string (a JSON string never spans lines). */
function _jsonBraceDelta(line: string): number {
  let delta = 0
  let inString = false
  for (let k = 0; k < line.length; k++) {
    const c = line[k]
    if (inString) {
      if (c === '\\') k++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') delta++
    else if (c === '}') delta--
  }
  return delta
}

// limit: a blob longer than this is printed as it is revisit-when: a real log shows a larger object worth folding
const MAX_JSON_BLOB_SCAN_LINES = 2000

function _collapseJsonBlobs(lines: string[], maxJsonLines = 5): string[] {
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const stripped = line.trim()
    if (stripped.startsWith('{') && !stripped.endsWith('}')) {
      let depth = _jsonBraceDelta(stripped)
      let j = i + 1
      while (j < lines.length && depth > 0 && j - i < MAX_JSON_BLOB_SCAN_LINES) {
        depth += _jsonBraceDelta(lines[j]!.trim())
        j++
      }
      const blobLines = lines.slice(i, j)
      // fold only an object whose braces closed and that parses; anything else is printed, so no later line is lost
      if (depth === 0 && blobLines.length > maxJsonLines && _jsonBlobParses(blobLines)) {
        const summary = _jsonBlobSummary(blobLines)
        out.push(`[token-goat: JSON blob ${blobLines.length} lines collapsed${summary}]`)
        i = j
        continue
      }
    }
    out.push(line)
    i++
  }
  return out
}

// --------------------------------------------------------------------------- KubectlLogsFilter ---------------------------------------------------------------------------

export class KubectlLogsFilter extends ToolFilter {
  readonly name = 'kubectl-logs'
  override readonly binaries = new Set(['kubectl', 'k'])
  override readonly errorPassthrough = true

  override matches(argv: string[]): boolean {
    if (argv.length === 0) return false
    const stem = pathStem(argv[0]!).toLowerCase()
    const name = pathName(argv[0]!).toLowerCase()
    if (!['kubectl', 'k'].includes(stem) && !['kubectl', 'k'].includes(name)) return false
    const pos = positionalArgs(argv.slice(1), KUBECTL_GLOBAL_VALUE_FLAGS)
    return pos.length > 0 && pos[0] === 'logs'
  }

  protected override compressBody(stdout: string, stderr: string, _exitCode: number, _argv: string[]): string {
    const lines = stdout.split('\n')
    let nonEmpty = lines.filter((l) => l.trim())

    if (nonEmpty.length <= 50) {
      // Short logs go out as they came, with the stderr text beside them as the longer path does.
      return stderr.trim() ? (stdout.trim() ? `${stdout.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}` : stderr) : stdout
    }

    // Step 1: JSON blob collapsing, before dedup: dedup would drop repeated closing braces and leave the object open
    nonEmpty = _collapseJsonBlobs(nonEmpty, 5)
    // Step 2: access-log collapsing
    nonEmpty = _collapseAccessLogs(nonEmpty)
    // Step 3: stack-trace collapsing
    nonEmpty = _collapseStackTraces(nonEmpty)
    // Step 4: repetitive-line dedup (timestamp + pod-prefix normalised)
    nonEmpty = _dedupLogLinesWithPodPrefix(nonEmpty, 3)
    // Step 5: hard head+tail cap
    let result: string
    if (nonEmpty.length > 200) {
      result = headTailKeepErrors(nonEmpty, 40, 40, 'log line')
    } else {
      result = nonEmpty.join('\n')
    }

    if (stderr.trim()) {
      return result.trim() ? `${result.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}` : stderr
    }
    return result
  }
}

// --------------------------------------------------------------------------- Helm helpers ---------------------------------------------------------------------------

// Release description boilerplate (first-word match)
const _HELM_RELEASE_DESC_RE =
  /^(NAME|LAST DEPLOYED|NAMESPACE|CHART|APP VERSION|REVISION|TEST SUITE|NOTES\.|RESOURCES:|==>|USER-SUPPLIED VALUES:|COMPUTED VALUES:|HOOKS:|MANIFEST:)\b/

const _HELM_STATUS_RE = /^STATUS:\s*\S+/

// helm's output formats are table, json and yaml; the last two are documents.
const _HELM_STRUCTURED_OUTPUT = /^(json|yaml)$/

function _compressHelmInstall(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let dropped = 0
  let inNotes = false

  for (const line of lines) {
    if (ERROR_SIGNAL_RE.test(line)) { kept.push(line); continue }
    if (_HELM_STATUS_RE.test(line)) { kept.push(line); continue }
    if (line.trim() === 'NOTES:') {
      inNotes = true
      dropped++
      continue
    }
    if (inNotes) {
      if (!line.trim()) inNotes = false
      dropped++
      continue
    }
    if (_HELM_RELEASE_DESC_RE.test(line)) { dropped++; continue }
    kept.push(line)
  }

  if (dropped) kept.push(`[token-goat: ${dropped} helm release description lines elided]`)
  return kept.join('\n')
}

// `helm list` is a resource table like `kubectl get` and `aws ... --output table`, so it goes through the same row budget those two use. This was its own head-only copy of that logic, which meant a release whose STATUS is failed or pending-upgrade was dropped whenever it sorted past the tenth row: helm sorts by name, so which releases survive had nothing to do with which ones the reader was looking for.
function _compressHelmList(text: string): string {
  return truncateTableRows(text, 10, 'use --filter or --namespace to narrow')
}

function _compressHelmTemplate(lines: string[]): string {
  const total = lines.length
  const sections: string[] = []
  for (const line of lines) {
    // The `# Source:` line under each separator names the template file the document came from.
    if (line.trim().startsWith('---') || /^#\s*Source:/.test(line)) sections.push(line)
  }
  if (sections.length === 0) {
    return headTailCompress(lines, 10, 10, 'template line')
  }
  sections.push(
    `[token-goat: helm template ${total} total lines; showing ${sections.length} document headers only]`,
  )
  return sections.join('\n')
}

// --------------------------------------------------------------------------- HelmFilter ---------------------------------------------------------------------------

export class HelmFilter extends ToolFilter {
  readonly name = 'helm'
  override readonly binaries = new Set(['helm'])
  override readonly errorPassthrough = true

  protected override compressBody(stdout: string, stderr: string, _exitCode: number, argv: string[]): string {
    const pos = positionalArgs(argv.slice(1))
    const subcommand = pos[0] ?? ''
    let text = stdout

    // `-o yaml` and `-o json` print a document, not a table or a report; cutting it by rows would split a release from its status.
    const isDocument = _HELM_STRUCTURED_OUTPUT.test(kubectlOutputFormat(argv))
    if (subcommand === 'install' || subcommand === 'upgrade') {
      if (!isDocument) text = _compressHelmInstall(text)
    } else if (subcommand === 'list') {
      if (!isDocument) text = _compressHelmList(text)
    } else if (subcommand === 'template') {
      const lines = text.split('\n')
      if (lines.length > 200) text = _compressHelmTemplate(lines)
    }
    // rollback, status, history, etc. — pass through

    if (stderr.trim()) {
      return text.trim() ? `${text.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}` : stderr
    }
    return text
  }
}

// --------------------------------------------------------------------------- Exported registry Ordering is load-bearing: KubectlLogsFilter BEFORE KubectlFilter; DockerComposeFilter BEFORE DockerFilter. ---------------------------------------------------------------------------

export const kubectlLogsFilter = new KubectlLogsFilter()
export const dockerComposeFilter = new DockerComposeFilter()
export const kubectlFilter = new KubectlFilter()
export const dockerFilter = new DockerFilter()
export const helmFilter = new HelmFilter()

export const CONTAINER_FILTERS: ToolFilter[] = [
  kubectlLogsFilter,  // must precede kubectlFilter
  dockerComposeFilter, // must precede dockerFilter
  kubectlFilter,
  dockerFilter,
  helmFilter,
]
