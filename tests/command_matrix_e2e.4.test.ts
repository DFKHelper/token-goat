/** Built-bundle command matrix, shard 4 of 4 (pre-push / CI tier — slow). See tests/command_matrix_e2e.1.test.ts for the full doc comment (fixture, coverage gate) and tests/helpers/matrix_cases.ts for the shared fixture/case table this shard runs a slice of. Also owns the built-bundle image-shrink/OCR-wiring regression tests below, which need the same shared fixture (dataBase) but are not part of the sharded command case table. */

import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import sharp from 'sharp'

import { BUNDLE } from './helpers/bundle.js'
import { afterEachHeartbeatMitigation, cases, cleanupMatrixFixture, dataBase, mkIsolated, repo, run, setupMatrixFixture, shardKeys, tgEnv } from './helpers/matrix_cases.js'

// Runs the built bundle and settles on the child's close event, so the fork's event loop stays free while it runs (spawnSync blocked it, which starved vitest's own heartbeat and timer and reported a slow child as a test timeout). The child is ended on every path.
async function runAsync(args: string[], input: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [BUNDLE, ...args], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let timer: NodeJS.Timeout | undefined
  try {
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code))
      // Same 60000 ms bound as the base run() in tests/helpers/matrix_cases.ts; a hung child is killed here.
      timer = setTimeout(() => {
        child.kill()
        reject(new Error(`built bundle child still running after 60000 ms: ${args.join(' ')}`))
      }, 60000)
    })
    return { status, stdout, stderr }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

beforeAll(setupMatrixFixture, 120000)
afterAll(cleanupMatrixFixture)
afterEach(afterEachHeartbeatMitigation)

describe('built bundle command matrix (shard 4/4)', () => {
  for (const name of shardKeys(3)) {
    it(`'${name}' produces correct output from the built bundle`, cases[name], 120000)
  }
})

describe('built bundle image shrink (real sharp dlopen through the full CLI import graph)', () => {
  // Regression test: embeddings.ts used to `require('@xenova/transformers')` eagerly at module load time. index_prune.ts (reachable from every real CLI invocation via cmdIndex) imports embeddings.ts, so every run of the built bundle loaded @xenova/transformers — and transitively its own bundled onnxruntime-node and a nested, differently-versioned copy of sharp's native libvips binaries — before image_shrink.ts's own `import('sharp')` ever ran. That poisoned the Windows DLL search order: the top-level sharp's dlopen then failed with ERR_DLOPEN_FAILED, caught and silently swallowed as "sharp unavailable" by loadSharp()'s catch block, so image shrinking was a silent no-op in the shipped binary despite every image_shrink.test.ts case passing (those import image_shrink.ts directly, never through the CLI's full import graph, so @xenova/transformers was never loaded in-process). The backend is onnxruntime-node now and carries no sharp of its own, so that exact collision cannot recur — but it is still a native addon reached from the same place, and embed_model.ts still defers loading it for this reason, so the check keeps its point. This spawns the real dist/token-goat.mjs as a separate process and drives it through the actual `hook pre_tool_use` dispatch path with a real oversized image, asserting a genuine shrink happened — not just "no crash".
  it('shrinks an oversized image end-to-end through the built bundle', async () => {
    const side = 700 // 490,000px: comfortably under the default max_image_pixels cap
    const noise = Buffer.allocUnsafe(side * side * 3)
    for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
    const jpegBuf = await sharp(noise, { raw: { width: side, height: side, channels: 3 } })
      .jpeg({ quality: 100 })
      .toBuffer()
    expect(jpegBuf.length).toBeGreaterThan(512 * 1024) // must clear image_shrink's own threshold

    const imgDir = mkIsolated('tg-matrix-img-')
    const imgPath = path.join(imgDir, 'big.jpg')
    fs.writeFileSync(imgPath, jpegBuf)

    const payload = JSON.stringify({
      tool_name: 'Read',
      tool_input: { file_path: imgPath },
      session_id: 'matrix-image-shrink',
    })
    // OCR is disabled here: this test's whole point is the sharp DLL-poisoning regression, predating OCR entirely. Leaving OCR on would make the assertion depend on real tesseract.js's confidence score for random noise (low, but not a contract) rather than deterministically exercising the pixel-shrink path this test actually targets. OCR's own built-bundle wiring gets its own smoke test below. A harness that takes the shrink as a data-URL context payload, so the shrunk pixels are in stdout; Claude Code gets a rewritten Read path instead, covered by the case below.
    const r = run(['hook', 'pre_tool_use'], {
      input: payload,
      env: { ...tgEnv(dataBase), TOKEN_GOAT_OCR_ENABLED: 'false', TOKEN_GOAT_HARNESS_OVERRIDE: 'generic' },
    })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('sharp unavailable')

    const out = JSON.parse(r.stdout) as {
      hookSpecificOutput?: { additionalContext?: string }
    }
    const context = out.hookSpecificOutput?.additionalContext ?? ''
    expect(context).toContain('smaller')
    expect(context).toMatch(/data:image\/(jpeg|webp);base64,/)
  }, 30000)

  // FORMAT-DERIVED from https://code.claude.com/docs/en/hooks: Claude Code caps additionalContext at 10,000 characters, so the shrunk copy reaches it only as an updatedInput file_path, which the shipped bundle must write and point the Read at. The entry point names a host because the hook withholds its allow from a terminal session whose claude command line it cannot read, and this scrubbed environment has no claude process.
  it('rewrites a Claude Code Read inside its working directory to a shrunk copy through the built bundle', async () => {
    const side = 700
    const noise = Buffer.allocUnsafe(side * side * 3)
    for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256)
    const jpegBuf = await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).jpeg({ quality: 100 }).toBuffer()
    const imgDir = mkIsolated('tg-matrix-cc-img-')
    const imgPath = path.join(imgDir, 'big.jpg')
    fs.writeFileSync(imgPath, jpegBuf)
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: imgPath }, session_id: 'matrix-image-shrink-cc', cwd: imgDir })
    const r = run(['hook', 'pre_tool_use'], { cwd: imgDir, input: payload, env: { ...tgEnv(dataBase), TOKEN_GOAT_OCR_ENABLED: 'false', TOKEN_GOAT_HARNESS_OVERRIDE: 'claudecode', CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' } })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.length, 'the hook reply must fit Claude Code\'s 10,000-character field cap').toBeLessThan(10_000)
    const hso = (JSON.parse(r.stdout) as { hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string; updatedInput?: { file_path?: string } } }).hookSpecificOutput
    expect(hso?.permissionDecision).toBe('allow')
    expect(hso?.additionalContext ?? '').not.toContain('data:image/')
    const shrunk = hso?.updatedInput?.file_path ?? ''
    expect(shrunk).not.toBe(imgPath)
    expect(fs.statSync(shrunk).size).toBeLessThan(jpegBuf.length)
    fs.rmSync(shrunk, { force: true })
  }, 30000)

  // Regression coverage for the same class of bug the test above guards against, but for OCR's dependency instead of sharp's: 'tesseract.js' must be in esbuild.config.mjs's EXTERNAL_NATIVE_DEPS (see that file's comment) or esbuild would statically inline it into dist/token-goat.mjs, defeating graceful degradation on installs that skip optional deps -- a bug that, like the sharp/DLL one above, would pass every image_ocr.test.ts/ image_shrink.test.ts case (they import image_ocr.ts/image_shrink.ts directly from src, never through the built bundle) while being silently broken in the shipped binary. This spawns the real dist/token-goat.mjs against a genuinely text-heavy generated image and asserts only that the hook completes cleanly with SOME valid context output -- not that OCR specifically wins over the pixel-shrink path, since a CI runner with no cached eng.traineddata and no outbound network to fetch it is expected to fail open to the shrink path per this feature's own "must fail open" contract, not fail the test.
  it('handles a text-heavy image end-to-end through the built bundle without crashing or hanging (OCR wiring smoke test)', async () => {
    // A dense multi-line "terminal output" SVG, comfortably under the 16M-pixel decode cap (1400x900 = 1.26M) so it isn't rejected before OCR ever gets a chance to run, and rendered with PNG compression disabled so the byte count clears image_shrink's 512KB gate without needing extreme dimensions that would distort the text past legibility.
    const lines = Array.from(
      { length: 30 },
      (_, i) =>
        `<text x="20" y="${30 + i * 28}" font-family="monospace" font-size="22" fill="white">` +
        `line ${i}: npm run build succeeded, tests passed 214/214</text>`,
    ).join('')
    const svg = Buffer.from(`<svg width="1400" height="900" xmlns="http://www.w3.org/2000/svg">` + `<rect width="1400" height="900" fill="black"/>${lines}</svg>`)
    const textPng = await sharp(svg).png({ compressionLevel: 0 }).toBuffer()
    expect(textPng.length).toBeGreaterThan(512 * 1024)

    const imgDir = mkIsolated('tg-matrix-ocr-img-')
    const imgPath = path.join(imgDir, 'text.png')
    fs.writeFileSync(imgPath, textPng)

    const payload = JSON.stringify({
      tool_name: 'Read',
      tool_input: { file_path: imgPath },
      session_id: 'matrix-image-ocr',
    })
    // network.offline, so the spawned bundle takes the OCR path without fetching the 5 MB tesseract language data from cdn.jsdelivr.net. Measured by wrapping fetch for a whole suite run: this was the only test that reached that host, and it cost 12 s per run plus a hard dependency on the internet for a case whose own assertion below already accepts either outcome. What it still proves is the thing it was written for: the built bundle dispatches a large text-heavy image through the real hook path, loads its native addons in the right order, and answers without crashing or hanging. The OCR engine's own wiring -- the child script, the pinned langPath, the cache directory, the integrity refusal -- is covered by tests/image_ocr_integrity.test.ts and tests/image_ocr.test.ts against stubs. Pinned to a context-channel harness, whose reply carries either marker this case accepts; on Claude Code the OCR branch is skipped and the shrink is a rewritten path.
    const r = await runAsync(['hook', 'pre_tool_use'], payload, { ...tgEnv(dataBase), TOKEN_GOAT_OFFLINE: '1', TOKEN_GOAT_HARNESS_OVERRIDE: 'generic' })
    expect(r.status, r.stderr).toBe(0)

    const out = JSON.parse(r.stdout) as {
      hookSpecificOutput?: { additionalContext?: string }
    }
    const context = out.hookSpecificOutput?.additionalContext ?? ''
    // Either path is acceptable (see comment above); a crash, a hang, or an empty/pass-through response with neither marker is not.
    const gotOcrText = context.includes("OCR'd")
    // Contract: shrinkImage selects the smaller JPEG/PNG; the summary proves the source PNG was re-encoded.
    const shrunkPng = /token-goat shrank [^\n]+: (\d+)kb -> (\d+)kb/.exec(context)
    const hasShrunkPng =
      shrunkPng !== null &&
      Number(shrunkPng[1]) > Number(shrunkPng[2]) &&
      /data:image\/png;base64,/.test(context)
    const gotShrunkImage = /data:image\/(?:jpeg|webp);base64,/.test(context) || hasShrunkPng
    expect(gotOcrText || gotShrunkImage, `unexpected context output: ${context.slice(0, 200)}`).toBe(true)
  }, 30000)
})
