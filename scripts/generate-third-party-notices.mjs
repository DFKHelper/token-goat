/** Write THIRD_PARTY_NOTICES.md: the copyright and permission notices of every third-party package the shipping build inlines into dist/. dist/ is not a directory of this project's own code. esbuild's `bundle: true` copies the source of roughly two dozen npm packages into the emitted chunks, and package.json's `files` ships the whole directory. MIT and BSD both require their copyright notice to travel with a binary redistribution, and BlueOak requires the license text or a link, so the tarball owed those notices and carried almost none: esbuild's default `legalComments` mode keeps only `/*!` and `@license` comments, which most of these packages do not have, so only two of them left a trace in dist/ and there was no notices file at all. The package list is read from the build's own metafile rather than from package.json's dependencies. Those are different sets in both directions: `external` keeps several declared dependencies out of the bundle entirely, and a package can arrive as a transitive dependency nobody declared. Only what the bundler actually inlined creates the obligation, and only the metafile knows what that was. Run `node scripts/generate-third-party-notices.mjs` to write the file, or add `--check` to fail when it is out of date. */
import * as esbuild from 'esbuild'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'

import { buildDefines, ENTRY_POINTS, EXTERNAL_NATIVE_DEPS } from './build-options.mjs'
import { isMainModule } from './is-main-module.mjs'

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.md'

/** Licenses this project accepts in its bundle. Everything here is permissive: it asks for the notice this file exists to give, and nothing more. A copyleft or no-grant package reaching the bundle is not a notices problem to be written up, it is a dependency decision to be made deliberately, so the generator stops rather than quietly documenting it. (The LGPL libvips binaries behind `sharp` are not in this set and never reach here: nothing under `src/` imports `sharp`, so it is a development dependency and no part of it is in the graph this bundles.) */
export const PERMISSIVE = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'ISC',
  'MIT',
  'MIT-0',
  'Unlicense',
])

const LICENSE_FILE_RE = /^(LICENSE|LICENCE|COPYING|NOTICE)/i

/** Line endings, normalized to LF. Some bundled packages ship a CRLF LICENSE file, so the rendered document came out mixed while `.gitattributes` (`* text=auto`) normalizes the committed copy to LF. The two could never match on any platform: a Linux checkout is all-LF against a mixed render, a Windows one all-CRLF against the same mixed render. Normalizing what is written, and both sides of the `--check` comparison, is what makes the check stable. The notice text itself is untouched: a line ending is not part of what reproducing a notice verbatim obliges. */
function toLf(text) {
  return text.replace(/\r\n?/g, '\n')
}

/** `node_modules/a/b/c` -> `a`, or `@scope/a`. Null when the input is this project's own source. */
function packageOf(input) {
  const marker = input.replaceAll('\\', '/').lastIndexOf('node_modules/')
  if (marker === -1) return null
  const parts = input.replaceAll('\\', '/').slice(marker + 'node_modules/'.length).split('/')
  return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
}

/** `node_modules/a/node_modules/b/dist/x.js` -> `node_modules/a/node_modules/b`: the directory of the package the input belongs to, which is not always `node_modules/<name>`. A nested copy is a different release of the same name (onnxruntime-web carries its own onnxruntime-common 1.30.0 while the top level holds 1.14.0), and its manifest and notice are the ones that describe the code the bundle took. */
function packageDirOf(input) {
  const normalized = input.replaceAll('\\', '/')
  const marker = normalized.lastIndexOf('node_modules/')
  const name = packageOf(input)
  return name === null ? null : normalized.slice(0, marker + 'node_modules/'.length + name.length)
}

/** Every third-party package the shipping build inlines, sorted. */
export async function bundledPackages(repoRoot = process.cwd()) {
  return [...new Set((await bundledPackageDirs(repoRoot)).map((p) => p.name))].sort()
}

/** The shipping build run to its metafile only, so the package list and the input list read one build. */
async function buildMetafile(repoRoot) {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  return esbuild.build({
    absWorkingDir: repoRoot,
    metafile: true,
    write: false,
    entryPoints: ENTRY_POINTS,
    bundle: true,
    splitting: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outdir: 'dist',
    entryNames: '[name]',
    chunkNames: 'token-goat-chunk-[hash]',
    outExtension: { '.js': '.mjs' },
    external: EXTERNAL_NATIVE_DEPS,
    define: buildDefines(pkg),
  })
}

/** Every third-party input file the shipping build reads, with the directory of the package it belongs to, in the metafile's order. */
export async function bundledInputs(repoRoot = process.cwd()) {
  const result = await buildMetafile(repoRoot)
  return Object.keys(result.metafile.inputs)
    .filter((input) => packageOf(input) !== null)
    .map((input) => ({ input: input.replaceAll('\\', '/'), dir: packageDirOf(input) }))
}

/** Every third-party package directory the shipping build inlines code from, sorted by name and then directory. `write: false` because this only needs the metafile: the generator must never be able to overwrite a real dist/ as a side effect of describing it. */
export async function bundledPackageDirs(repoRoot = process.cwd()) {
  const result = await buildMetafile(repoRoot)

  const dirs = new Map()
  for (const input of Object.keys(result.metafile.inputs)) {
    const name = packageOf(input)
    if (name !== null) dirs.set(packageDirOf(input), name)
  }
  return [...dirs]
    .map(([dir, name]) => ({ name, dir }))
    .sort((a, b) => (a.name === b.name ? (a.dir < b.dir ? -1 : 1) : a.name < b.name ? -1 : 1))
}

/** The notice text for one package: its own LICENSE file when it ships one. A handful of packages carry the notice in the head of their source file instead of in a separate file (`omggif` is the one here). Falling back to that leading comment block keeps the obligation met from the package's own text, rather than from a license template this repository chose on the package's behalf -- which would be this project asserting someone else's copyright line. */
function noticeText(dir) {
  const files = readdirSync(dir).filter((f) => LICENSE_FILE_RE.test(f)).sort()
  if (files.length > 0) return readFileSync(path.join(dir, files[0]), 'utf8').trim()

  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const main = pkg.main ?? 'index.js'
  const mainPath = path.join(dir, main)
  if (!existsSync(mainPath)) return ''

  return leadingComment(readFileSync(mainPath, 'utf8'))
}

/** The comment a file opens with, as plain text: a run of `//` lines, or one `/* ... *\/` block (the `/*!` banner a minifier keeps is the common case), after an optional `"use strict"` directive. ONNX Runtime's packages ship no LICENSE file and carry their notice this way, one form in each. Empty when the file opens with code. */
function leadingComment(source) {
  const lines = source.split(/\r?\n/)
  let i = 0
  if (/^\s*['"]use strict['"];?\s*$/.test(lines[0] ?? '')) i = 1
  if ((lines[i] ?? '').startsWith('/*')) {
    const block = []
    for (; i < lines.length; i++) {
      const done = lines[i].includes('*/')
      block.push(lines[i].replace(/\*\/.*$/, '').replace(/^\s*\/\*!?\s?/, '').replace(/^\s*\* ?/, ''))
      if (done) break
    }
    return block.join('\n').trim()
  }
  const head = []
  for (; i < lines.length; i++) {
    if (!lines[i].startsWith('//')) break
    head.push(lines[i].replace(/^\/\/ ?/, ''))
  }
  return head.join('\n').trim()
}

/** The whole document, as it should appear on disk. */
export async function renderNotices(repoRoot = process.cwd()) {
  const packages = await bundledPackageDirs(repoRoot)

  const sections = []
  const unexpected = []
  for (const { name, dir: relativeDir } of packages) {
    const dir = path.join(repoRoot, ...relativeDir.split('/'))
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const license = typeof pkg.license === 'string' ? pkg.license : ''
    if (!PERMISSIVE.has(license)) unexpected.push(`${name} (${license === '' ? 'no license field' : license})`)

    const text = noticeText(dir)
    if (text === '') unexpected.push(`${name} (no notice text found)`)

    sections.push(`## ${name} ${pkg.version}\n\nLicense: ${license}\n\n\`\`\`text\n${text}\n\`\`\``)
  }

  if (unexpected.length > 0) {
    throw new Error(
      `These bundled packages are not permissively licensed, or ship no notice to reproduce:\n  ${unexpected.join('\n  ')}\n\n` +
      'Take the dependency out of the bundle, or decide deliberately to accept its terms and add ' +
      'the identifier to PERMISSIVE in scripts/generate-third-party-notices.mjs.',
    )
  }

  const header = [
    '# Third-party notices',
    '',
    `Token-Goat itself is licensed separately: see [LICENSE](LICENSE). This file covers only other people's code.`,
    '',
    `\`dist/\` is a bundle. Building it copies the source of the ${packages.length} packages below into the`,
    'shipped files, so their copyright and permission notices travel with this package and are',
    'reproduced here in full.',
    '',
    'This file is generated. Regenerate it with `npm run notices` after any dependency change that',
    'reaches the bundle; `tests/guards/third_party_notices.test.ts` fails if it drifts.',
    '',
    'Packages this project depends on but does not bundle are not listed here. `sqlite-vec` and the',
    'other optional native dependencies stay external and install separately from npm; the licenses that',
    'need a human answer are covered in [SECURITY.md](SECURITY.md#dependency-licenses).',
    '',
  ].join('\n')

  return toLf(`${header}\n${sections.join('\n\n')}\n`)
}

if (isMainModule(import.meta.url)) {
  const repoRoot = process.cwd()
  const target = path.join(repoRoot, NOTICES_FILE)
  const rendered = await renderNotices(repoRoot)

  if (process.argv.includes('--check')) {
    const onDisk = existsSync(target) ? toLf(readFileSync(target, 'utf8')) : ''
    if (onDisk !== rendered) {
      console.error(`${NOTICES_FILE} is out of date. Run \`npm run notices\` and commit the result.`)
      process.exitCode = 1
    } else {
      console.log(`${NOTICES_FILE} is up to date.`)
    }
  } else {
    writeFileSync(target, rendered)
    console.log(`Wrote ${NOTICES_FILE}`)
  }
}
