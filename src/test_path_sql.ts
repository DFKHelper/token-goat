import { TEST_PATH_RULES } from './util.js'

function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** An SQL string literal for `s`, with any single quote doubled. */
function sqlStringLiteral(s: string): string {
  return ["'", s.replaceAll("'", "''"), "'"].join('')
}

/** An SQL condition true for the same paths isTestFile accepts, built from the same rules. `pathExpr` must yield the stored forward-slash path with one leading slash (for a column `c`: `('/' || c)`); LIKE folds ASCII case, and `_` and `%` in a rule are escaped. Kept out of util.ts so the hook start-up bundle does not carry it. */
export function testPathSqlCondition(pathExpr: string): string {
  const likes = TEST_PATH_RULES.map((r) => {
    const t = likeEscape(r.text)
    const pattern = r.kind === 'dir' ? `%/${t}/%` : r.kind === 'prefix' ? `%/${t}%` : r.kind === 'contains' ? `%${t}%` : r.kind === 'suffix' ? `%${t}` : `%/${t}`
    return `${pathExpr} LIKE ${sqlStringLiteral(pattern)} ESCAPE ${sqlStringLiteral('\\')}`
  })
  return `(${likes.join(' OR ')})`
}
