/** MASM macros are not HLASM, a Clojure macro template defines no symbol for an unquoted name, and a Kotlin function named in backticks is read by that name through the real index. Provenance: HAND-DERIVED from MASM macro syntax (https://learn.microsoft.com/en-us/cpp/assembler/masm/macro-directive: `name MACRO [parameters]` ... `ENDM`), the HLASM macro definition (https://www.ibm.com/docs/en/hla-and-toolkit/1.6.0?topic=definition-macro-statement: MACRO has no name entry and no operands), the Clojure reader (https://clojure.org/reference/reader, "Syntax-quote" and `~` unquote) and Kotlin identifiers (https://kotlinlang.org/spec/syntax-and-grammar.html, escaped identifiers in backticks). */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { extractAsm, isHlasmSource } from '../src/languages/asm.js'
import { extractClojure } from '../src/languages/clojure.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'
import { BUNDLE } from './helpers/bundle.js'

const MASM = ['PRINT MACRO MSG', '    MOV AH, 09H', '    LEA DX, MSG', '    INT 21H', 'ENDM', '', '.MODEL SMALL', '.CODE', 'MAIN PROC', '    PRINT HELLO', '    RET', 'MAIN ENDP', 'SHOWNUM PROC', '    RET', 'SHOWNUM ENDP', 'END MAIN'].join('\n')

describe('MASM macro versus HLASM', () => {
  it('a named MACRO line is MASM, and the procedures after it are indexed', () => {
    expect(isHlasmSource(MASM)).toBe(false)
    const names = extractAsm(MASM, 'demo.asm').symbols.map((s) => s.name)
    expect(names).toContain('MAIN')
    expect(names).toContain('SHOWNUM')
  })

  it('an unnamed MACRO or MEND line, or a named CSECT, is still HLASM', () => {
    expect(isHlasmSource(['         MACRO', '&N      SAMP', '         MEND'].join('\n'))).toBe(true)
    expect(isHlasmSource('PROG     CSECT\n         BR    14')).toBe(true)
    expect(isHlasmSource('         DSECT')).toBe(true)
  })
})

describe('Clojure macro template', () => {
  const clj = ['(ns app.core)', '', '(defmacro defthing [name & body]', '  `(defn ~name [x#] ~@body))', '', "(defn inc' [x] (+ x 1))", '', '(defn next-one [x] x)'].join('\n')

  it('defines the macro and the real functions, and no symbol for the unquoted name', () => {
    const names = extractClojure(clj, 'core.clj').symbols.map((s) => s.name)
    expect(names).toEqual(['app.core', 'defthing', "inc'", 'next-one'])
  })

  it('keeps a literal name written inside a template', () => {
    const names = extractClojure('(defmacro m []\n  `(defn helper [] 1))', 'm.clj').symbols.map((s) => s.name)
    expect(names).toContain('helper')
  })
})

describe('Kotlin function named in backticks', () => {
  let TMP: string
  let env: NodeJS.ProcessEnv
  beforeEach(() => {
    TMP = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tg-kt-bt-'))
    env = { ...process.env, TOKEN_GOAT_HOME: TMP, LOCALAPPDATA: TMP, XDG_DATA_HOME: TMP, TOKEN_GOAT_EMBEDDINGS_ENABLED: '0' }
    spawnSync('git', ['init', '-q'], { cwd: TMP })
  })
  afterEach(() => {
    closeAllDbs()
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('is found by its name, spaces included, through the production drain and the built read command', async () => {
    const abs = path.join(TMP, 'Spec.kt')
    fs.writeFileSync(abs, ['class Spec {', '  fun `adds two numbers`() {', '    check(1 + 1 == 2)', '  }', '  fun plain() {', '    check(true)', '  }', '}', ''].join('\n'), 'utf8')
    fs.mkdirSync(path.join(TMP, 'queue'), { recursive: true })
    fs.writeFileSync(path.join(TMP, 'queue', 'dirty.txt'), `${normalizePath(abs)}\n`)
    expect(drainOnce(TMP)).toBe(1)
    await pendingEmbeddings()

    const r = spawnSync(process.execPath, [BUNDLE, 'read', 'Spec.kt::adds two numbers'], { cwd: TMP, env, encoding: 'utf8', timeout: 60000 })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('check(1 + 1 == 2)')
    expect(r.stdout).not.toContain('plain')
  }, 60_000)
})
