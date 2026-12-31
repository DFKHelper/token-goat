/** Defense-in-depth secret redaction for {@link file://./disk_cache.ts}'s `storeBlob()` choke point. token-goat persists a lot of tool output to disk (bash-output, web-output, and mcp-output caches, all funneling through `storeBlob()`). If a cached tool result happens to contain a real credential (an API key echoed by a misconfigured script, a token pasted into a bash command's output), it would otherwise sit in plaintext under `~/.token-goat` indefinitely. This module scans the JSON-serialized blob text for a small set of high-confidence secret patterns and replaces each match with a fixed-width placeholder before it ever reaches disk. Deliberately a small, high-confidence pattern set rather than an exhaustive one: broad heuristics (generic "api_key=..." key/value pairs, high-entropy hex/base64 blobs, bare AWS secret-access-key strings with no anchoring prefix) false-fire constantly on normal code, JSON, and log output, and a redaction pass that mangles ordinary content is worse for a caching layer than one that misses an unusual credential format. Each pattern here has a distinctive, low-collision prefix or block marker. `src/pack.ts` has its own `SECRET_PATTERNS` list, but it exists for a different purpose (scanning project files for `token-goat pack`'s report-only secret warning) and is deliberately noisier — it includes generic "api_key=", "password=", and database-URL patterns that are fine for a human-reviewed report but too false-positive-prone to blindly mangle cached tool output. That list is also module-private. This module keeps a separate, narrower set tuned for automatic in-place redaction. All patterns are single-pass and non-backtracking: fixed-width, bounded, or a single negated-class quantifier whose alternatives are disjoint, so nothing here has a nested or overlapping quantifier for the engine to explore two ways. Every quantifier inside a lookbehind is bounded, which is a stronger requirement than the rest of the pattern needs and is not decoration. A variable-length lookbehind is re-evaluated at each start position, so an unbounded run inside one turns the pass quadratic even though no single match backtracks: the generic assignment pattern below once held `\s*` around its separator, and the literal input `'password' + ' '.repeat(n) + '=!'` took 108 ms at n=20000 and 1726 ms at n=80000 -- four times the work for twice the input, on a path that runs over every command output before it reaches the model. Bounding the run made the same input 0.5 ms and 1.9 ms. Keep quantifiers inside a lookbehind bounded. */

import { loadConfig, loadConfigOrDefaults, type Config } from './config.js'
import { growsExponentially, hasNestedQuantifier } from './regex_guard.js'
import { displaySafeText } from './paths.js'

/** Names that make a following value a credential; most allow an identifier tail, bare `token` does not. */
const SECRET_KEY_NAME_LONG =
  String.raw`(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|` +
  String.raw`auth[_-]?token|private[_-]?key|credential)[a-z0-9_-]{0,64}`
const SECRET_KEY_NAME = String.raw`(?:${SECRET_KEY_NAME_LONG}|token)`

/** An unquoted value ends at whitespace, a structural character, or a separator before the next `key=`. */
const UNQUOTED_VALUE =
  String.raw`(?:\\[^\n]|[^\s\\&;#,:'"[\]{}]|` +
  String.raw`[&;#,:](?![ \t]*[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=])){4,}`

/** An identifier path ending in a call whose argument is empty or a short number, as in `lexer.next()`. */
const SOURCE_CALL =
  String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(\d{0,3}\)` +
  String.raw`(?:\.[A-Za-z_$][\w$]*(?:\(\d{0,3}\))?)*[;,]?(?!\S)`

/** A property path on a receiver name (`this.privateKey`, `process.env.KEY`) is source, not a literal. */
const SOURCE_RECEIVER_PATH =
  String.raw`(?:this|self|process\.env|req|request|config|options|opts|props|params|args|state|ctx|context|settings|env|import\.meta\.env|os\.environ)` +
  String.raw`(?:\.[A-Za-z_$]+(?![\w$]))+[;,]?(?!\S)`

/** A source call or receiver property path is not a literal secret value; any other dotted value is. */
const SOURCE_EXPRESSION = String.raw`(?:${SOURCE_CALL}|${SOURCE_RECEIVER_PATH})`

/** A `Bearer` or `Basic` scheme word and the credential behind it: the credential is the value, not the word. */
const SCHEME_CREDENTIAL_CHARS = String.raw`[A-Za-z0-9\-._~+/]{6,}=*`
const SCHEME_AND_CREDENTIAL = String.raw`(?:Bearer|Basic)[ \t]{1,8}${SCHEME_CREDENTIAL_CHARS}`

/** A bare `token` value is hidden unless it is a source expression, the type `Token` or a scheme word with a credential behind it. */
const BARE_TOKEN_NOT_SOURCE = String.raw`(?!${SOURCE_EXPRESSION})(?!token(?![A-Za-z0-9_]))(?!${SCHEME_AND_CREDENTIAL})`

/** Separator between a key name and its value: optional quotes around `:` or `=` and a bounded gap. */
const SECRET_SEPARATOR = String.raw`["']?[ \t]{0,8}[:=][ \t]{0,8}`

/** A value in `quote` after a key name, hidden to the closing quote; a `[REDACTED:` placeholder is refused. */
const quotedValue = (quote: string): string =>
  String.raw`(?<=${SECRET_KEY_NAME}${SECRET_SEPARATOR}${quote})(?!\[REDACTED:)(?:\\[^\n]|[^${quote}\\\n]){4,}`

/** An unquoted value that is exactly one no-value word and ends where UNQUOTED_VALUE would end: at the end, whitespace, a quote or bracket, or a separator that is followed by whitespace, the end or the next `key=`. A word with more behind it is a value. */
const BARE_NO_VALUE_WORD =
  String.raw`(?:None|null|undefined|true|false)(?:(?=[\s'"[\]{}]|(?![\s\S]))|[,;](?=\s|(?![\s\S]))|` +
  String.raw`[&;#,:](?=[ \t]*[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=]))`

/** A value that directly follows an opening quote is a string, not a no-value word, so the quoted form stays hidden. */
const NOT_BARE_NO_VALUE = String.raw`(?:(?<=["'])|(?!${BARE_NO_VALUE_WORD}))`

/** A value after a long key name: an optional quote, then the unquoted value (excluding source expressions and a bare no-value word). */
const LONG_NAME_VALUE = String.raw`(?<=${SECRET_KEY_NAME_LONG}${SECRET_SEPARATOR}["']?)${NOT_BARE_NO_VALUE}(?!${SOURCE_EXPRESSION})(?!${SCHEME_AND_CREDENTIAL})${UNQUOTED_VALUE}`

/** A value after the bare `token` keyword, excluding source-shaped values and a bare no-value word. */
const BARE_TOKEN_VALUE = String.raw`(?<=token${SECRET_SEPARATOR})${NOT_BARE_NO_VALUE}${BARE_TOKEN_NOT_SOURCE}${UNQUOTED_VALUE}`

/** An unspaced `key=value` assignment hides every value except a source call and a bare no-value word, so receiver paths are not exempt. */
const ENV_LINE_VALUE = String.raw`(?<=${SECRET_KEY_NAME}=)${NOT_BARE_NO_VALUE}(?!${SOURCE_CALL})(?!${SCHEME_AND_CREDENTIAL})${UNQUOTED_VALUE}`

/** The credential after a scheme word that follows a secret-named key: `token: Bearer <credential>`. */
const SCHEME_VALUE = String.raw`(?<=${SECRET_KEY_NAME}${SECRET_SEPARATOR}["']?(?:Bearer|Basic)[ \t]{1,8})${SCHEME_CREDENTIAL_CHARS}`

/** The text between a secret-named key and the value of a typed declaration: `: string = `, `: &str = `, `: Vec<u8> = `. */
const TYPED_ASSIGNMENT_HEAD =
  String.raw`${SECRET_KEY_NAME}[ \t]{0,8}:[ \t]{0,8}&?(?:'[a-z]{1,8}[ \t]{1,4})?(?:mut[ \t]{1,4})?` +
  String.raw`[A-Za-z_][\w.]{0,40}(?:<[\w, ]{0,32}>)?(?:\[\])?[ \t]{0,8}=[ \t]{0,8}`

/** A typed value that is only a no-value word (None, null, nil, undefined, true, false), not a prefix of a longer value. */
const NO_VALUE_WORD = String.raw`(?:None|null|nil|undefined|true|false)(?![^\s\\&;#,:'"\[\]{}])`

/** An unquoted value after a typed declaration, judged like an untyped assignment: a call or index chain is left to the code-line check. */
const TYPED_UNQUOTED_VALUE = String.raw`(?<=${TYPED_ASSIGNMENT_HEAD})(?![=>"'])(?!${NO_VALUE_WORD})(?!${SOURCE_EXPRESSION})${UNQUOTED_VALUE}`

/** A quoted literal after a typed declaration, hidden to the closing quote. */
const typedQuotedValue = (quote: string): string =>
  String.raw`(?<=${TYPED_ASSIGNMENT_HEAD}${quote})(?!\[REDACTED:)(?:\\[^\n]|[^${quote}\\\n]){4,}`

/** The items of a bracketed list after a secret-named key, as in YAML `password: [hunter2]` or a JSON document cut short; a `[REDACTED:` placeholder is refused. */
const SECRET_LIST_VALUE = String.raw`(?<=${SECRET_KEY_NAME_LONG}${SECRET_SEPARATOR}\[)(?!REDACTED:)[^\]\n]+`

/** The base64 of `-----BEGIN <label>-----` as it starts a run after 0, 1 or 2 other bytes, as alternatives: one, two or three wildcard characters for the group the other bytes share with the header, then only the characters that never change, cut to whole 3-byte groups. */
const pemHeaderBase64 = (label: string): string => {
  const header = Buffer.from(`-----BEGIN ${label}-----`)
  return [0, 1, 2]
    .map((lead) => {
      const encoded = Buffer.concat([Buffer.alloc(lead), header]).toString('base64')
      const fixedFrom = lead === 0 ? 0 : lead + 1
      const fixed = encoded.slice(fixedFrom, Math.floor((lead + header.length) / 3) * 4).replace(/\+/g, String.raw`\+`)
      return `${lead === 0 ? '' : `[A-Za-z0-9+/]{${fixedFrom}}`}${fixed}`
    })
    .join('|')
}

/** A base64 run starting with the encoded header of a private key, then any lines folded from it: a following line joins only if it is 16 or more base64 characters, and the encoded END marker makes the last folded line longer than that, so a bare word after an unfolded key is left alone. */
const PRIVATE_KEY_BASE64 = new RegExp(
  String.raw`(?<![A-Za-z0-9+/])(?:${['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'DSA PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'].map(pemHeaderBase64).join('|')})[A-Za-z0-9+/]*={0,2}` +
    String.raw`(?:\r?\n[ \t]*[A-Za-z0-9+/]{16,}={0,2}(?![^\r\n]))*`,
  'g',
)

/** The text of a leaf element whose local name (any prefix, any attributes) is a secret key, as in a Maven settings.xml `<password>`; whitespace-only text, a `${...}` or `{{...}}` placeholder and a `[REDACTED:` marker are refused, and every run is bounded. */
const XML_ELEMENT_VALUE =
  String.raw`(?<=<[\w.:-]{0,32}${SECRET_KEY_NAME}(?:[ \t\r\n][^<>]{0,120})?>)` +
  String.raw`(?!\s{0,200}<)(?!\[REDACTED:)(?![ \t]{0,8}(?:[$#]\{|\{\{)[^<>]{0,200}</)[^<>]+(?=</)`

const SECRET_PATTERNS: Array<[string, RegExp, (boolean | 'typed')?]> = [
  // Anthropic keys share OpenAI's "sk-" prefix but are more specific ("sk-ant-"), so they're matched first — the generic OpenAI pattern's negative lookahead below is defense in depth, not the sole guard.
  ['anthropic_api_key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  // Modern (post-2024, now the default) OpenAI project keys: "sk-proj-" followed by a long base64url-ish body that legitimately contains '-' and '_' -- the generic pattern below deliberately excludes those characters (hyphenated prose would false-fire), so this needs its own entry with the more specific prefix matched first, like sk-ant- above.
  ['openai_project_key', /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g],
  ['openai_api_key', /sk-(?!ant-|proj-|svcacct-|admin-)[A-Za-z0-9]{20,}/g],
  // ASIA prefixes a temporary (STS) access key id; it shares AKIA's fixed 16-character tail.
  ['aws_access_key', /(?:AKIA|ASIA)[0-9A-Z]{16}/g],
  ['gitlab_token', /glpat-[A-Za-z0-9_-]{20,}/g],
  // The word boundary keeps hf_ out of longer identifiers; the 34-character floor skips hf_model_dir.
  ['huggingface_token', /\bhf_[A-Za-z0-9]{34,}/g],
  // SendGrid keys are SG.<22>.<43>: both segments are fixed-width and the dot is outside their class.
  ['sendgrid_api_key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g],
  // xoxe is Slack's config and refresh token (`xoxe-1-...`, `xoxe.xoxp-1-...`); it runs before xox[baprs]-.
  ['slack_token', /xoxe(?:\.xox[bp])?-[A-Za-z0-9-]{10,}/g],
  // Fine-grained PATs ("github_pat_...") are matched before the classic gh[oprsu]_ pattern so the full token is always consumed as one match -- a fine-grained token's own body can contain '_' and could otherwise partially match the classic pattern.
  ['github_token', /github_pat_[A-Za-z0-9_]{22,}/g],
  ['github_token', /gh[oprsu]_[A-Za-z0-9]{36,}/g],
  // xapp- is Slack's app-level token (Socket Mode), a bearer credential in its own right that the xox[baprs]- prefix does not cover. It gets its own entry rather than joining the alternation above because it needs the full segmented shape (xapp-<ver>-<app id>-<digits>- <hex>) to be safe: a bare /xapp-[A-Za-z0-9-]+/ redacted ordinary identifiers like "xapp-config" and the css class "xapp-container", mangling normal source. The xox* prefixes are distinctive enough on their own; "xapp-" is not.
  ['slack_token', /xox[baprs]-[A-Za-z0-9-]+/g],
  ['slack_token', /xapp-\d-[A-Za-z0-9]{6,}-\d{8,}-[A-Za-z0-9]{16,}/g],
  // Matches the full block (BEGIN marker through its matching END marker), not just the header -- the actual secret material is the base64 body between them, so redacting only the header line would leave the key bytes themselves fully readable in the cached blob. The body is lazy and additionally refuses to cross a following BEGIN marker. Both halves matter. The laziness bounds a successful match at the very next END marker; the negative lookahead bounds a *failing* one, because a BEGIN with no END of its own would otherwise scan to end-of-input, and a blob full of such markers made the pass quadratic -- 6 ms, 20 ms and 78 ms for 2000, 4000 and 8000 of them, four times the work for twice the input, the same shape as the lookbehind incident described above. Private key blocks do not nest, so refusing to cross a BEGIN costs nothing in correctness. The algorithm and ` BLOCK` groups are backreferenced in the END marker rather than repeated, so a BEGIN only ever pairs with its own END spelling. Written as two independent optional groups, `BEGIN PGP PRIVATE KEY` would happily close on a distant `END RSA PRIVATE KEY BLOCK` and redact everything in between. A non-participating group backreferences as the empty string in JS, which is exactly what the unprefixed `BEGIN PRIVATE KEY` form needs. The algorithm list covers every armored private-key header openssl, ssh-keygen and gpg actually emit, not just the ones a first draft happened to think of. ENCRYPTED is the PKCS#8 passphrase-protected form (`openssl genpkey -aes256`, `ssh-keygen -m PKCS8`) and is the most common shape of all; DSA is legacy but still written verbatim; PGP carries the ` BLOCK` suffix, which is why that suffix is optional here. All three used to fall through to disk in full. An encrypted key is still key material: the passphrase can be attacked offline once the bytes are cached, so it is redacted like any other. PuTTY `.ppk` files are deliberately not matched. They have no END marker -- the private section is a `Private-Lines: N` count followed by exactly N base64 lines -- so bounding a match would take a stateful parse rather than a regex, on a path that runs over every command output. A regex guess at where the body ends is exactly the over-eager match this module's header warns against.
  ['private_key_block', /-----BEGIN (RSA |DSA |EC |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY( BLOCK)?-----(?:(?!-----BEGIN )[\s\S])*?-----END \1PRIVATE KEY\2-----/g],
  // A private key kept as the base64 of its PEM file (`client-key-data:` in `kubectl config view --raw`, `tls.key:` in a secret). The field name is not used; the fixed start of the base64 of each private-key header is. The run and the lines that wrap it are hidden; a certificate or public key has a different start and stays readable. Linear: one alternation of literals, then a character-class run, then lines that each start with a newline.
  ['private_key_base64', PRIVATE_KEY_BASE64],
  // Redacts only the token itself, not the "Authorization: Bearer " prefix -- the lookbehind anchors on the header name and scheme so the surrounding request-log line stays readable, matching how AWS_ACCESS_KEY_ID=... above keeps its own prefix intact. The optional quotes on either side of the colon are what let this see a header carried in JSON rather than in raw wire format. Without them the lookbehind demanded the colon sit directly against the header name and the scheme directly against the space, so a body like {"Authorization": "Bearer <token>"} -- the shape any logged fetch or MCP result arrives in -- matched nothing and the token was cached verbatim. `token` is the second scheme spelling in wide use -- it is what curl and gh examples pass for GitHub and many other APIs -- and an opaque value behind it carries exactly the same authority as one behind `Bearer`. The trailing gap is `{1,8}` rather than a single space for the same reason every other gap in this lookbehind already is: a hand-aligned or reformatted header ("Authorization: Bearer <token>") is ordinary, and demanding exactly one space there made this the one position in the pattern that a second space defeated.
  ['auth_bearer_token', /(?<=Authorization["']?[ \t]{0,8}:[ \t]{0,8}["']?[ \t]{0,8}(?:Bearer|token)[ \t]{1,8})[A-Za-z0-9\-._~+/]{10,}=*/gi],
  ['auth_basic_token', /(?<=Authorization["']?[ \t]{0,8}:[ \t]{0,8}["']?[ \t]{0,8}Basic[ \t]{1,8})[A-Za-z0-9+/]{6,}=*/gi],
  // JWTs have no distinctive prefix of their own, but the base64url encoding of the smallest realistic header ('{"alg":' or similar) always starts with "eyJ", so that's the practical anchor here -- each of the three dot-separated segments requires a minimum length to avoid matching a short, coincidentally dotted token. The trailing `={0,2}` on each segment is what makes a padded token match. Base64url as the JWT spec defines it drops the `=` padding, but producers that reach for a plain base64 encoder emit it anyway, and a `=` in the header or payload segment used to defeat the match outright: not a partial redaction, but none at all, so the entire token was printed. `=` cannot appear anywhere except the end of a segment, since it is not one of the characters the segment body allows, so accepting it here cannot widen the match onto anything else.
  ['jwt', /eyJ[A-Za-z0-9_-]{10,}={0,2}\.[A-Za-z0-9_-]{10,}={0,2}\.[A-Za-z0-9_-]{10,}={0,2}/g],
  ['npm_token', /npm_[A-Za-z0-9]{36}/g],
  // rk_live_ (restricted keys) share the sk_live_/sk_test_ secret-key shape and risk level, so one pattern covers all three rather than adding a near-duplicate entry.
  ['stripe_key', /(?:sk_live_|sk_test_|rk_live_)[A-Za-z0-9]{20,}/g],
  ['google_api_key', /AIza[A-Za-z0-9_-]{35}/g],
  // Presigned-url signatures: AWS SigV4 (X-Amz-Signature), Google Cloud Storage (X-Goog-Signature), and Azure blob SAS (sig). These are bearer credentials in query-string clothing -- anyone holding the whole url can read or write the object until it expires, and none of the prefix-anchored patterns above match them because the signature is a bare hex or base64 blob with no distinctive prefix of its own. The '[?&]' anchor and the 16-char floor are what make the short, generic 'sig' name safe to key on: a prose or code mention of "sig" never sits directly after a query separator followed by that much opaque token.
  ['presigned_signature', /(?<=[?&](?:X-Amz-Signature|X-Goog-Signature|sig)=)[A-Za-z0-9%+/=_-]{16,}/gi],
  // A password inside a connection url. `postgres://user:hunter2@db.internal` carries the credential in the authority section, where there is no `key=value` separator for the generic pattern below to anchor on, so a DATABASE_URL echoed by a failing migration or a psql error went through untouched. The anchors are what keep this narrow: a scheme's `://`, a userinfo segment, the colon, and a following `@`. `http://host:8080/path` has no `@` and is left alone; so is any url without credentials. The password class admits `:` and `@` (RFC 3986 lets userinfo carry the first, and a sloppy producer leaves the second unencoded), so the greedy run backtracks to the LAST `@` before the host; it still stops at whitespace, `/`, quotes and angle brackets, which keeps a quoted JSON neighbour or a following email out of the match. The username may be empty, because redis-py, Celery and most broker clients write a password-only url as `redis://:password@host:6379/0`, and it may hold an unencoded `@`, because a username that is itself an email address arrives that way; it still excludes `:` so the first colon after the scheme is the one that starts the password.
  ['url_credentials', /(?<=:\/\/[^\s:/]{0,64}:)[^\s/"'`<>]{1,2048}(?=@)/g],
  // Azure storage account connection strings (`DefaultEndpointsProtocol=https;AccountName=...; AccountKey=<base64>==;EndpointSuffix=core.windows.net`) carry a full read/write key to the account in the AccountKey field, and none of the generic patterns above catch it: generic_secret_assignment's keyword list (password|passwd|secret|api[_-]?key| access[_-]?token|refresh[_-]?token|id[_-]?token) has nothing that matches "AccountKey", and an unanchored base64-shape pattern was deliberately rejected -- this module's header already warns that a bare high-entropy-blob heuristic false-fires on ordinary code, JSON and log output, and an 88-char base64 value is exactly the shape a hash, a compiled asset digest or a generated id can also take. Anchoring on the literal `AccountKey=` field name instead keeps the match specific to this one connection-string field. The value class is base64 proper (letters, digits, `+`, `/`, trailing `=` padding) and none of those characters include `;`, so the match terminates on its own at the `;` that starts the next `Name=` field -- unlike generic_secret_assignment's separator characters (`& ; # , :`), which double as ordinary credential characters and need a lookahead to tell the two roles apart, `;` is never valid base64 and needs no such lookahead here. The lookbehind keeps `AccountKey=` itself in the output, matching auth_bearer_token and presigned_signature above, so `;EndpointSuffix=core.windows.net` after it stays fully readable too. `SharedAccessKey` is the same credential one Azure service over: Service Bus, Event Hubs and Relay spell it that way (`Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=Root; SharedAccessKey=<base64>`) and it carries the same authority over that namespace that AccountKey does over a storage account. `SharedAccessKeyName` is a plain identifier rather than a secret, and never matches: the separator in the lookbehind sits directly against the key name, so the `Name` in between stops it dead. The separator is spelled the way auth_bearer_token above spells its own, for the same reasons that comment records having learned the hard way. Optional quotes on either side of it, so the JSON and YAML forms a logged MCP result or api response actually arrives in are matched rather than stopped dead at the opening quote. A bounded gap rather than exactly one space, so a hand-aligned or reformatted `AccountKey = ...` in an appsettings file is not the single variant that defeats the whole pattern. Case-insensitive for the same reason presigned_signature is. The leading word boundary is what keeps the widened name from reaching into the middle of a longer identifier such as `myaccountkey=`.
  ['azure_storage_key', /(?<=\b(?:AccountKey|SharedAccessKey)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)[A-Za-z0-9+/]{40,}=*/gi],
  // Vault service, batch and recovery tokens (hvs./hvb./hvr. prefix); the 24-char floor skips short words.
  ['vault_token', /\bhv[sbr]\.[A-Za-z0-9_-]{24,}/g],
  ['generic_secret_assignment', new RegExp(ENV_LINE_VALUE, 'gi')],
  // Generic key=value assignments in .env-file and connection-string/query-string shape. The lookbehind again redacts only the value, and the value's character class deliberately excludes whitespace, '&', ';', '#', quote characters, and '[' ']' ':' -- that exclusion is what stops this from swallowing the rest of the line (a trailing comment or the next key=value pair) or the remainder of a query string past the matched parameter, which is exactly the kind of over-eager match this module's own design note above warns broad heuristics produce. The '[' ']' ':' exclusion also matters because this pattern runs last: an earlier pattern's own "OPENAI_API_KEY=[REDACTED:openai_project_key]" replacement text contains "API_KEY=" too, and without excluding those characters this pattern would re-match and double-redact its own placeholder. The length has a lower bound only (no upper bound): capping it at 64 used to leave the tail of any longer secret unredacted in plain text, which is worse than no redaction because it looks handled. A single negated-class quantifier like this cannot backtrack catastrophically -- there is no nested or overlapping quantifier for the engine to explore multiple ways of matching, so removing the upper bound does not introduce a ReDoS risk. Quotes are permitted around the separator, but never inside the value class. A quoted value is the ordinary way secrets are written -- .env files, JSON, YAML, TOML all quote by default -- and the lookbehind used to stop dead at the opening quote, so `API_KEY="..."` passed through in full while the bare `API_KEY=...` was caught. The closing quote of the key name blocked it from the other side too, which is what kept every JSON body unredacted. Keeping quotes out of the value class is still what stops the match running past the closing quote. The keyword may be a prefix of a longer key name rather than the whole of it, so the trailing identifier class below is load-bearing: without it the lookbehind required the keyword to sit immediately before the separator, and AWS_SECRET_ACCESS_KEY=, SECRET_KEY=, and DB_PASSWORD_HASH= all passed through in full. That class matches identifier characters only, so prose that merely mentions a keyword still never reaches a separator and stays unredacted. api[_-]?key covers the apikey and api-key spellings too. `& ; # , :` play two incompatible roles. They separate one field from the next (a query string, a cookie header, an inline env list), and they are also perfectly ordinary credential characters. Rejecting them outright got the first role right and the second badly wrong: the match stopped at the first one and left everything after it in plain text, so `password=corr&horse&battery` redacted four characters and printed the rest, and `DB_PASSWORD=Aa1:xyz` matched nothing at all because the run before the `:` was under the four-character floor. A tail left sitting in the open is the outcome this module's header calls worse than no redaction, because it reads as handled. So the separator role is decided by what follows rather than assumed: one of these characters ends the value only when the next thing along is another `name=` / `name:` pair, which is what an actual field separator is always followed by. `,OTHER=public` and `; other=1` still end it; the `&` in the middle of a passphrase does not. Whitespace, quotes and brackets are unchanged -- they end a value unconditionally, which is also what keeps this pattern from re-matching the `[REDACTED:...]` placeholder it just wrote. A quoted value is hidden to its closing quote, spaces included; the bare entry below stops at whitespace.
  ['generic_secret_assignment', new RegExp(quotedValue('"'), 'gi')],
  ['generic_secret_assignment', new RegExp(quotedValue("'"), 'gi')],
  // Key-value entries below also leave a type or call on a code line in view: see the codeLine check in redactSecrets.
  ['generic_secret_assignment', new RegExp(LONG_NAME_VALUE, 'gi'), true],
  ['generic_secret_assignment', new RegExp(BARE_TOKEN_VALUE, 'gi'), true],
  ['generic_secret_assignment', new RegExp(SCHEME_VALUE, 'gi')],
  ['generic_secret_assignment', new RegExp(typedQuotedValue('"'), 'gi')],
  ['generic_secret_assignment', new RegExp(typedQuotedValue("'"), 'gi')],
  ['generic_secret_assignment', new RegExp(TYPED_UNQUOTED_VALUE, 'gi'), 'typed'],
  ['generic_secret_assignment', new RegExp(SECRET_LIST_VALUE, 'gi')],
  ['generic_secret_assignment', new RegExp(XML_ELEMENT_VALUE, 'gi')],
]

export interface RedactResult {
  /** Text with every detected secret replaced by a `[REDACTED:<kind>]` placeholder. */
  text: string
  /** Number of secrets redacted (0 when the input had none). */
  count: number
}

/** Count the `[REDACTED:<kind>]` placeholders present in `text`. `redactSecrets().count` answers "how many secrets were in the input"; this answers "how many are gone from THIS string" -- and for the `secret_redacted` stat the second is the honest number, because handlers rarely emit the whole redacted text. A poll-diff handler emits a suffix slice, the approved-plan handler emits a truncated prefix, and several branches replace the output with a notice entirely. In each of those, a secret outside the emitted region was removed by slicing, truncation, or replacement -- not by redaction -- so crediting the input count would report a protection that some other mechanism had already provided. Counting the emitted text also makes the number correct by construction for a branch nobody has written yet, which a hand-computed count at each emit site is not. Known false positive, in the over-reporting direction: text that already contained a literal `[REDACTED:foo]` before redaction ran counts as one. That is accepted rather than defended against -- distinguishing them would mean diffing against the pre-redaction string, which reintroduces exactly the slice-alignment problem this exists to avoid. */
export function countRedactionPlaceholders(text: string): number {
  return text.match(/\[REDACTED:[a-z0-9_]+\]/g)?.length ?? 0
}

/** The most patterns a `redaction.custom_patterns` list may contain, and the longest any one of them may be. These are not security limits -- the patterns come from the machine's own config file, so somebody able to set them can already do worse. They bound the cost of a mistake: this runs over every command output, and one accidentally pasted 50 KB regex, or a list grown to thousands of entries by a generator, turns a redaction pass into a visible stall with no obvious cause. */
const MAX_CUSTOM_PATTERNS = 64
const MAX_CUSTOM_PATTERN_LENGTH = 512

export interface CustomPatternProblem {
  readonly pattern: string
  readonly reason: string
}

/** Texts a custom pattern is probed against: the empty string, and a short phrase with word boundaries, since `\b` and a bare lookahead match zero-width there but not against ''. */
const ZERO_WIDTH_PROBES = ['', 'a b']

/** Whether `pattern` matches an empty string anywhere on a probe text, which would make the replace insert a marker at every such position. */
function matchesZeroWidth(compiled: RegExp): boolean {
  return ZERO_WIDTH_PROBES.some((probe) => Array.from(probe.matchAll(compiled)).some((m) => m[0].length === 0))
}

/** Compiled custom patterns plus whatever was rejected, memoised on the exact source list. */
let customCache: { key: string; patterns: RegExp[]; problems: CustomPatternProblem[] } | null = null

/** The compiled form of every usable custom pattern, plus what was wrong with the rest. A pattern is rejected, rather than used, when it cannot compile, when it is longer than {@link MAX_CUSTOM_PATTERN_LENGTH}, when it matches the empty string, or when it nests a quantifier inside a quantified group. The last two both come from an adversarial review: - `x*` matches the empty string at every position, so the replace inserts a marker between every character. `hello world` came back as twelve markers wrapped around eleven letters, with the redaction count reported as twelve. Output destroyed, and the counter -- the number an operator would read to decide the rule was working -- inflated to agree with it. - `(a+)+$` did not finish against twenty-two characters in sixty seconds. Both are what a trailing `*` or a copied snippet produces, so neither needs an attacker. Every rejection lands in `problems`, which `token-goat doctor` prints: a redaction rule an operator believes is running and which is not is worse than no rule at all, and that is only true if the silence is broken. */
export function compileCustomPatterns(sources: readonly string[]): {
  patterns: RegExp[]
  problems: CustomPatternProblem[]
} {
  const key = JSON.stringify(sources)
  if (customCache !== null && customCache.key === key) {
    return { patterns: customCache.patterns, problems: customCache.problems }
  }

  const patterns: RegExp[] = []
  const problems: CustomPatternProblem[] = []
  // Blank entries are dropped before the cap rather than after it. The environment variable that carries these is split on line breaks, so a list written with a blank line between groups, or with a trailing newline, arrives with empty entries in it -- and counting those against the cap would silently discard real patterns at the end of the list while reporting nothing.
  const written = sources.map((raw) => raw.trim()).filter((source) => source.length > 0)
  for (const source of written.slice(0, MAX_CUSTOM_PATTERNS)) {
    if (source.length > MAX_CUSTOM_PATTERN_LENGTH) {
      problems.push({ pattern: source.slice(0, 60), reason: `longer than ${MAX_CUSTOM_PATTERN_LENGTH} characters` })
      continue
    }
    if (hasNestedQuantifier(source)) {
      problems.push({
        pattern: source,
        reason: 'repeats a group that already repeats, which can take exponential time to match',
      })
      continue
    }
    let compiled: RegExp
    try {
      compiled = new RegExp(source, 'g')
    } catch (e) {
      problems.push({ pattern: source, reason: e instanceof Error ? e.message : 'is not a valid regular expression' })
      continue
    }
    if (matchesZeroWidth(compiled)) {
      problems.push({
        pattern: source,
        reason: 'matches the empty string, so it would replace every position in the text',
      })
      continue
    }
    if (growsExponentially(compiled)) {
      problems.push({
        pattern: source,
        reason: 'its running time doubles as the text grows, which can stall the process on a short input',
      })
      continue
    }
    patterns.push(compiled)
  }
  if (written.length > MAX_CUSTOM_PATTERNS) {
    problems.push({
      pattern: `(${written.length} entries)`,
      reason: `only the first ${MAX_CUSTOM_PATTERNS} custom patterns are used`,
    })
  }

  customCache = { key, patterns, problems }
  return { patterns, problems }
}

/** A run long enough, and varied enough, to be worth testing for randomness. Deliberately not anchored to any credential format: strict mode exists for the credentials whose format we do not know. `=` is accepted only as trailing padding, never inside the run. Allowing it in the body let a match run backwards through `TOKEN=` and redact the label along with the value, which loses the one piece of context an operator reading the output actually needs. */
const STRICT_CANDIDATE = /[A-Za-z0-9+/_-]{24,}={0,2}/g

/** Shannon entropy in bits per character. */
function entropyBitsPerChar(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let bits = 0
  for (const n of counts.values()) {
    const p = n / s.length
    bits -= p * Math.log2(p)
  }
  return bits
}

/** How many of {lowercase, uppercase, digit, symbol} a string draws on. */
function characterClasses(s: string): number {
  let n = 0
  if (/[a-z]/.test(s)) n++
  if (/[A-Z]/.test(s)) n++
  if (/[0-9]/.test(s)) n++
  if (/[+/=_-]/.test(s)) n++
  return n
}

/** Whether a candidate run looks like credential material rather than ordinary output. Three conditions, and the character-class count is the one doing most of the work. Entropy alone is a poor discriminator at this length: a 24-character string of distinct characters tops out near log2(24), so a long camelCase identifier scores close to a real token. Requiring three of the four classes separates them, and it spares the two things people most resent losing -- a git SHA and a hex digest are lowercase-plus-digits, two classes, so neither is touched. A base64 credential is almost always three or four. This is a heuristic and is documented as one. It runs only when `redaction.strict` is on. */
function looksLikeCredential(s: string): boolean {
  return characterClasses(s) >= 3 && entropyBitsPerChar(s) >= 3.5
}

/** Redact every secret this build knows how to recognise. Three passes, in order, and the order matters. The built-in patterns run first so a credential with a known shape is always labelled with that shape rather than the generic `custom` or `high_entropy`. Custom patterns run second, so an organisation's own rule can still catch what the built-ins missed. Strict mode runs last and only over what the first two left behind, which is what keeps it from relabelling a token the built-ins already handled correctly. `config` is a parameter rather than a module-level read so a test can drive a specific policy without writing a config file; every production caller takes the default. */
/** A note on markers this function did not write. Untrusted text can contain the literal string `[REDACTED:aws_access_key]`, and nothing here removes it, so a marker in the output is not by itself proof that this function put it there. An adversarial review raised defusing incoming markers as a fix. It was tried and reverted: the only way to defuse them is to rewrite them, and that breaks idempotence -- redacting already-redacted text stops being a no-op, which several call sites and their tests rely on, and it puts a second odd-looking marker in front of the reader to solve a cosmetic problem. So the limit is documented instead of papered over: `count` is the number of replacements this call made, never the number of markers in the text, and a marker is not evidence of anything on its own. Nothing downstream should read either as a measure of what was handled. */
/** The one pattern above that is tuned for recall rather than precision, named here so a caller whose cost asymmetry runs the other way can stand down from it. `generic_secret_assignment` keys on a keyword followed by a separator, with no left word boundary (a leading `\b` would stop matching `DB_PASSWORD_HASH=` and `AWS_SECRET_ACCESS_KEY=`, since `_` is a word character) and a trailing identifier class that must stay for the same reason. Those two choices are correct where it runs: on the persistence paths, over-redacting a cached blob costs nothing and a missed credential costs everything. They also make it match ordinary source -- a `PasswordException:` in a doc comment, a `SECRET_PATTERNS: Array<...> =` type annotation, a `secret_redacted:` object key -- so anything that reads its verdict as "this file holds a credential" is wrong roughly one file in ten. */
const RECALL_TUNED_KIND = 'generic_secret_assignment'

/** Whether an already-compiled pattern matches anywhere in `text`. `lastIndex` is cleared on both sides because most of the patterns above are global and are shared module state: a `test` left partway through one caller's text would make the next scan start mid-string and miss a secret sitting before that offset. */
function matchesAnywhere(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0
  const hit = pattern.test(text)
  pattern.lastIndex = 0
  return hit
}

// matchAll iterates a clone that starts from the original's lastIndex, so resetting it first is enough and the original is never advanced.
function matchesNonEmpty(compiled: RegExp, text: string): boolean {
  compiled.lastIndex = 0
  for (const match of text.matchAll(compiled)) {
    if (match[0].length > 0) return true
  }
  return false
}

/** Whether `text` matches a secret pattern precise enough to act on when a false positive costs the caller something. Written for the Read-hook fold gates, whose asymmetry is the inverse of the persistence paths': they decline to fold on a match, and a declined fold passes the file through to the model UNREDACTED, so a false positive buys no protection at all and costs the whole fold. Measured against first-party source of 12 kB or more, {@link RECALL_TUNED_KIND} alone vetoed every fold -- skeleton, outline and body -- for 9.4% of files. Every other built-in pattern is anchored on a literal credential prefix, header name or key field, so it stays in. Custom patterns stay in too: they are declared by the machine's own operator, who is entitled to have them treated as precise. So does the strict-mode entropy heuristic, which is off by default and, when on, is a deliberate request to err toward treating opaque blobs as secrets. Reads the same list {@link redactSecrets} does, so a pattern added there is covered here without a second edit, and changes nothing about what gets written to disk. */
export function hasPreciseSecret(text: string, config: Config = loadConfigOrDefaults(loadConfig)): boolean {
  for (const [kind, pattern] of SECRET_PATTERNS) {
    if (kind === RECALL_TUNED_KIND) continue
    if (matchesAnywhere(pattern, text)) return true
  }
  // A custom pattern can pass the compile-time zero-width probe and still match empty on real text, as `(?<=token:)` does; redactSecrets skips such a match, so counting it here would veto a fold over a file with nothing to redact.
  for (const custom of compileCustomPatterns(config.redaction.custom_patterns).patterns) {
    if (matchesNonEmpty(custom, text)) return true
  }
  if (config.redaction.strict) {
    for (const candidate of text.match(STRICT_CANDIDATE) ?? []) {
      if (looksLikeCredential(candidate)) return true
    }
  }
  return false
}

/** Line ends in text, real or escaped as serialized JSON writes them, that bound the line a value sits on. */
const CODE_LINE_END = /\\[nr]|[\r\n]/
/** How far either side of a value is read to judge its line; a longer line is never judged to be code. */
const CODE_LINE_WINDOW = 4096
/** A declaration keyword before the value, which marks its line as source code. */
const CODE_MARKER = /(?:^|[^\w$.])(?:const|let|var|function|interface|readonly|private|public|protected|async|def|fn|func|enum)(?![\w$])/
/** An `await` or `new` leading the value, which also marks its line as code. */
const CODE_LEAD = /^(?:await|new)[ \t]/
/** The key before the separator must be a token, secret, password or apiKey name for a code line to show. */
const CODE_KEY_PREFIX = /(?:token|secret|password|api[_-]?key)[a-z0-9_-]{0,64}\W{0,24}$/i
/** A colon before the value: the form a typed declaration takes. */
const COLON_FORM = /:[ \t]*$/
const IDENT = String.raw`[A-Za-z_$][\w$]*`
const CHAIN = String.raw`(?:(?:await|new)[ \t]+)?${IDENT}(?:\.${IDENT})*`
const ARGS = String.raw`[\w$.,\s+*/-]*`
const CALL_OR_INDEX = String.raw`(?:\(${ARGS}\)|\[${ARGS}\])`
/** A call, index or dotted chain read from the value on, ending at a statement or argument boundary. */
const CODE_EXPRESSION = new RegExp(String.raw`^${CHAIN}${CALL_OR_INDEX}(?:\.${IDENT}|${CALL_OR_INDEX})*[ \t]*(?:[;,)\]}]|$)`)
/** A call whose argument list is still open at the end of the line. */
const CODE_OPEN_CALL = new RegExp(String.raw`^${CHAIN}(?:\.${IDENT}|${CALL_OR_INDEX})*[(\[]${ARGS}$`)
/** A `process.env.NAME` reference, which names a variable without carrying its value. */
const CODE_ENV_REFERENCE = /^process\.env\.[A-Za-z_][\w$]*[ \t]*(?:[;,)\]}]|$)/
const BUILTIN_TYPE = String.raw`(?:string|number|boolean|any|unknown|never|void|object|bigint|symbol|null|undefined|str|int|float|bool|bytes)`
const TYPE_NAME = String.raw`(?:[A-Z][a-z]*(?:[A-Z][a-z]+)*)`
/** A type name on the value's line followed by a type ending: `;`, `)`, `=`, a union bar, or the line end. */
const CODE_TYPE = new RegExp(String.raw`^(?:${BUILTIN_TYPE}(?![\w$])(?:\[\])*[ \t]*(?:[|&,;)=<>\]}]|$)|${TYPE_NAME}(?![\w$])(?:\[\])*[ \t]*(?:[|,)=<]|$))`)
/** The shown value itself: one type name with only type punctuation after it. */
const SHOWN_TYPE = new RegExp(String.raw`^(?:${BUILTIN_TYPE}|${TYPE_NAME})(?:\[\])*[|&,;)=<>\]}:]*$`)

/** Characters before a value that the key-name test can reach: the longest name, its tail and the gap before the value. */
const CODE_KEY_REACH = 128

/** A word of six or more characters that holds a digit: the shape of a generated key. */
const KEY_LIKE_WORD = /(?:^|[^\w$])(?=[\w$]*\d)[\w$]{6,}/

/** Scan `text` for high-confidence secret patterns and replace each match with `[REDACTED:<kind>]`. Never partially reveals a matched secret. Pure and synchronous: callers decide how to handle a thrown error (regex engine failures are not expected in practice given the patterns above, but this function does not swallow them itself; see `storeBlob()` for the fail-safe wrapping applied at the actual disk-write choke point). */
export function redactSecrets(text: string, config: Config = loadConfigOrDefaults(loadConfig), opts: { keepLineCount?: boolean; labels?: readonly string[] | undefined } = {}): RedactResult {
  let count = 0
  let out = text
  // With keepLineCount a match spanning lines (a PEM private-key block, a custom pattern) leaves one placeholder per line it covered and keeps each line break, so a caller that numbers lines (`bash-output --file -n`, `--lines A-B`) stays aligned with the original text after it; the default collapses the match to one placeholder.
  const placeholder = (tag: string, match: string): string => (opts.keepLineCount === true ? match.split(ANY_LINE_BREAK).map((part, i) => (i % 2 === 1 ? part : tag)).join('') : tag)
  for (const [kind, pattern, codeLine] of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, offset: number, whole: string) => {
      if (codeLine === 'typed') {
        // The value after `name: type =` shows only when it is a call, index or property chain.
        const tail = whole.slice(offset, offset + CODE_LINE_WINDOW).split(CODE_LINE_END)[0] ?? ''
        const expression = CODE_EXPRESSION.exec(tail)?.[0] ?? CODE_ENV_REFERENCE.exec(tail)?.[0] ?? (CODE_OPEN_CALL.test(tail) ? tail : undefined)
        if (expression !== undefined && expression.length >= match.length && !KEY_LIKE_WORD.test(expression)) return match
      } else if (codeLine === true) {
        // A call or type on a code line after a token, secret, password or apiKey key shows as written.
        const near = whole.slice(Math.max(0, offset - CODE_KEY_REACH), offset).split(CODE_LINE_END)
        // The key test needs only the few characters before the value, so a value that fails it costs no wider slice.
        if (CODE_KEY_PREFIX.test(near[near.length - 1] ?? '')) {
          const before = whole.slice(Math.max(0, offset - CODE_LINE_WINDOW), offset).split(CODE_LINE_END)
          const after = whole.slice(offset, offset + CODE_LINE_WINDOW).split(CODE_LINE_END)
          const prefix = before[before.length - 1] ?? ''
          const tail = after[0] ?? ''
          const inWindow = (before.length > 1 || offset <= CODE_LINE_WINDOW) && (after.length > 1 || offset + CODE_LINE_WINDOW >= whole.length)
          if (inWindow && (CODE_MARKER.test(prefix) || CODE_LEAD.test(tail))) {
            const expression = CODE_EXPRESSION.exec(tail)?.[0] ?? CODE_ENV_REFERENCE.exec(tail)?.[0] ?? (CODE_OPEN_CALL.test(tail) ? tail : undefined)
            const readsAsCode = expression !== undefined ? expression.length >= match.length && !KEY_LIKE_WORD.test(expression) : COLON_FORM.test(prefix) && CODE_TYPE.test(tail) && SHOWN_TYPE.test(match)
            if (readsAsCode) return match
          }
        }
      }
      count++
      return placeholder(`[REDACTED:${kind}]`, match)
    })
  }

  for (const pattern of compileCustomPatterns(config.redaction.custom_patterns).patterns) {
    out = out.replace(pattern, (match) => {
      // A zero-width match (a lookbehind-only pattern, say) would insert a marker at a point and hide nothing
      if (match.length === 0) return match
      count++
      return placeholder('[REDACTED:custom]', match)
    })
  }

  if (config.redaction.strict) {
    // [start, end) of every exact occurrence of a path label in `out`. A run wholly inside one is the label itself, so it stays readable; a run that only overlaps one is body text and is still withheld.
    const spans: Array<[number, number]> = []
    for (const label of opts.labels ?? []) {
      if (label === '') continue
      for (let at = out.indexOf(label); at !== -1; at = out.indexOf(label, at + 1)) spans.push([at, at + label.length])
    }
    out = out.replace(STRICT_CANDIDATE, (candidate: string, offset: number) => {
      if (!looksLikeCredential(candidate)) return candidate
      let inLabel = false
      for (const [start, end] of spans) if (offset >= start && offset + candidate.length <= end) inLabel = true
      if (inLabel) return candidate
      count++
      return '[REDACTED:high_entropy]'
    })
  }

  return { text: out, count }
}

/** A BEGIN or END line of a private-key block of any kind. Wider than the kinds the paired pattern lists on purpose: a cut meets a marker without its partner, so a miss prints key bytes while a match that is not a key only hides a little more of the cut. */
const PEM_BEGIN_MARKER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,10}-----/g
const PEM_END_MARKER = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,10}-----/g

/** Whether a piece of a longer text leaves a private key open at its end (a BEGIN marker with no END after it) or holds the end of one opened before it (an END marker with no BEGIN before it). */
export function keyMarkerState(text: string): { readonly opens: boolean; readonly closes: boolean } {
  const begins = [...text.matchAll(PEM_BEGIN_MARKER)].map((m) => m.index)
  const ends = [...text.matchAll(PEM_END_MARKER)].map((m) => m.index)
  const lastBegin = begins.at(-1)
  const firstEnd = ends[0]
  const opens = lastBegin !== undefined && !ends.some((e) => e > lastBegin)
  const closes = firstEnd !== undefined && !begins.some((b) => b < firstEnd)
  return { opens, closes }
}

/** One line of the base64 body of a key, 40 or more characters long (a PEM body line is 64, an OpenSSH one 70, an armored PGP one 76). */
const KEY_BODY_LINE = /^[A-Za-z0-9+/]{40,}={0,2}$/

/** A short line that can end a key body: a partly filled last base64 line or a PGP `=xxxx` checksum. */
const KEY_TAIL_LINE = /^=?[A-Za-z0-9+/]{4,39}={0,2}$/

/** A PGP armor CRC-24 line: `=` and exactly four base64 characters. */
const KEY_CHECKSUM_LINE = /^=[A-Za-z0-9+/]{4}$/

/** At most the last body line and the checksum, so a short line mid-window is never taken for key. */
const MAX_KEY_TAIL_LINES = 2

/** The fewest distinct characters for key body lines: one repeated character is not key material. */
const MIN_KEY_BODY_DISTINCT_CHARACTERS = 8

/** Every spelling of a line break, kept apart from the text between them. */
const ANY_LINE_BREAK = /(\r\n|\n|\r)/

const KEY_BLOCK_PLACEHOLDER = '[REDACTED:private_key_block]'

/** `text` with `[from, to)` replaced by one placeholder per non-empty line it covered, every line break kept. */
function blankSpan(text: string, from: number, to: number): string {
  const covered = text
    .slice(from, to)
    .split(ANY_LINE_BREAK)
    .map((part, i) => (i % 2 === 1 || part === '' ? part : KEY_BLOCK_PLACEHOLDER))
    .join('')
  return text.slice(0, from) + covered + text.slice(to)
}

/** Whether `lines` are a mixed-case base64 remainder holding a digit or `+/`, then a CRC-24 line. */
function isLastBodyLineAndChecksum(lines: readonly string[]): boolean {
  const [last, checksum] = lines
  if (lines.length !== 2 || last === undefined || checksum === undefined) return false
  if (!KEY_CHECKSUM_LINE.test(checksum) || !/^[A-Za-z0-9+/]{8,39}={0,2}$/.test(last)) return false
  if (!/[a-z]/.test(last) || !/[A-Z]/.test(last) || !/[0-9+/]/.test(last)) return false
  return new Set(lines.join('')).size >= MIN_KEY_BODY_DISTINCT_CHARACTERS
}

/** Whether every non-blank line of `text` has the shape of a key body line, which is all a stored chunk wholly inside a key block holds. */
function isKeyBodyOnly(text: string): boolean {
  const lines = text
    .split(ANY_LINE_BREAK)
    .filter((part, i) => i % 2 === 0 && part.trim() !== '')
    .map((line) => line.trim())
  let long = lines.length
  const isTail = (n: number): boolean => KEY_TAIL_LINE.test(lines[n - 1] as string)
  while (long > 0 && lines.length - long < MAX_KEY_TAIL_LINES && isTail(long)) long--
  if (long === 0 && isLastBodyLineAndChecksum(lines)) return true
  if (long === 0 || !lines.slice(0, long).every((line) => KEY_BODY_LINE.test(line))) return false
  return new Set(lines.join('')).size >= MIN_KEY_BODY_DISTINCT_CHARACTERS
}

const HEX_ID_LENGTHS: ReadonlySet<number> = new Set([40, 56, 64, 96, 128])

const TEST_NAME_ID = /^(?:Test|test|Benchmark|Example|Fuzz)[A-Za-z0-9]*$/

/** Whether a whole stored value is a commit or digest id (all hex, a hash length) or a test name, which is no key body. */
function isIdentifierValue(text: string): boolean {
  const value = text.trim()
  if (/^[0-9a-fA-F]+$/.test(value) && HEX_ID_LENGTHS.has(value.length)) return true
  return TEST_NAME_ID.test(value)
}

/** {@link redactSecrets} for a cut of a file: keeps line breaks and hides a key block cut at either end. With `wholeValue` the text is one stored value (a note, a failure name, a json field), not a window of a file, so an identifier is not read as a key body. */
export function redactCutSecrets(
  text: string,
  config: Config = loadConfigOrDefaults(loadConfig),
  opts: { keepLineCount?: boolean; wholeValue?: boolean; labels?: readonly string[] | undefined } = { keepLineCount: true },
): RedactResult {
  if (!(opts.wholeValue === true && isIdentifierValue(text)) && isKeyBodyOnly(text)) return { text: blankSpan(text, 0, text.length), count: 1 }
  const paired = redactSecrets(text, config, opts)
  let out = paired.text
  let count = paired.count
  const beginAt = [...out.matchAll(PEM_BEGIN_MARKER)][0]?.index
  const lastEnd = [...out.matchAll(PEM_END_MARKER)].at(-1)
  const endTo = lastEnd?.index === undefined ? undefined : lastEnd.index + lastEnd[0].length
  if (beginAt !== undefined && endTo !== undefined && beginAt < endTo) {
    count++
    return { text: blankSpan(out, 0, out.length), count }
  }
  if (beginAt !== undefined) {
    count++
    out = blankSpan(out, beginAt, out.length)
  }
  if (endTo !== undefined) {
    count++
    out = blankSpan(out, 0, endTo)
  }
  return { text: out, count }
}

/** JSON.stringify's spelling of each control character, read off JSON.stringify itself. */
const CONTROL_ESCAPES: ReadonlyMap<string, string> = new Map(
  Array.from({ length: 0x20 }, (_, code) => {
    const ch = String.fromCharCode(code)
    return [ch, JSON.stringify(ch).slice(1, -1)] as const
  }),
)

const CONTROL_CHARACTER_OF_ESCAPE: ReadonlyMap<string, string> = new Map([...CONTROL_ESCAPES].map(([ch, escape]) => [escape, ch]))

/** One JSON escape sequence, matched whole, so the second half of an escaped backslash is never read as the start of an escape of its own. */
const JSON_ESCAPE = /\\(?:u[0-9a-fA-F]{4}|[^u])/g

/** The escape of a surrogate. JSON.stringify writes a surrogate as an escape only when it has no partner, and never beside the half that would pair with it, so the code unit it decodes to is still unpaired. */
const SURROGATE_ESCAPE = /^\\u[dD][89a-fA-F][0-9a-fA-F]{2}$/

/** Every character the decoding below can leave raw that JSON.stringify never writes raw: a control character, or a surrogate with no partner beside it. */
// eslint-disable-next-line no-control-regex -- the control characters are the point: JSON.stringify writes none of them raw, so each one here came from the decoding
const DECODED_CHARACTER = /[\u0000-\u001f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/** The character a JSON escape stands for, when it is one the patterns have to read as that character. A quote or a backslash stays escaped, since either one raw would end or break the string it sits in. */
function decodeEscape(escape: string): string {
  return CONTROL_CHARACTER_OF_ESCAPE.get(escape) ?? (SURROGATE_ESCAPE.test(escape) ? String.fromCharCode(Number.parseInt(escape.slice(2), 16)) : escape)
}

/** One JSON string literal: an escape pair or one character that is neither a quote nor a backslash, between quotes. */
const JSON_STRING_BODY = String.raw`"(?:\\[\s\S]|[^"\\])*"`

/** An object member's key, separator and string or scalar value; or a bare string; or a key with a nested value. */
const JSON_TOKEN = new RegExp(
  String.raw`(${JSON_STRING_BODY})(\s*:\s*)(?:(${JSON_STRING_BODY})|([^\s,\]}"{[]+))?|(${JSON_STRING_BODY})`,
  'g',
)

/** A secret-named key or flag word anywhere in a document, or a value that names a host credential. */
const SECRET_WORD_IN_JSON = new RegExp(String.raw`${SECRET_KEY_NAME}|authorization|accountkey|sharedaccesskey`, 'i')

/** A command-line flag that names a secret, such as --password or --api-key: the string after it is the secret. */
const SECRET_FLAG = new RegExp(String.raw`^--?${SECRET_KEY_NAME}$`, 'i')

/** The decoded text one member hands to the per-member pass, or undefined where that pass makes no call for it. */
function memberPassText(found: RegExpMatchArray): string | undefined {
  const [, key, sep, stringValue, scalarValue, standalone]: (string | undefined)[] = found
  if (standalone !== undefined) return standalone.slice(1, -1).replace(JSON_ESCAPE, decodeEscape)
  if (key === undefined || sep === undefined) return undefined
  if (stringValue === undefined && scalarValue === undefined) return key.slice(1, -1).replace(JSON_ESCAPE, decodeEscape)
  const body = stringValue !== undefined ? found[0].slice(0, -1) : `${found[0].slice(0, -(scalarValue ?? '').length)}"${scalarValue ?? ''}`
  return body.replace(JSON_ESCAPE, decodeEscape)
}

/** The credential words a container key can end in; both container checks below are built from this one list. */
const SECRET_WORD_STEMS = String.raw`password|passwd|secret|token|credential|api[_-]?key|private[_-]?key`
/** A key whose last word names a credential (`password`, `client_secret`, `access_token`), so its array or object holds secrets. A plural or descriptive key (`password_rules`, `secret_names`, `token_count`) names something else and is not a container. */
const SECRET_KEY_ONLY = new RegExp(String.raw`(?:^|[_-])(?:${SECRET_WORD_STEMS})$`, 'i')
/** A camelCase or PascalCase key, split into lowercase words with `_`, ends in a credential word with optional trailing digits; only the non-`credential` words take a plural `s`, since `credentials` is pinned readable. */
const SECRET_CONTAINER_WORD = new RegExp(
  String.raw`(?:^|_)(?:${SECRET_WORD_STEMS})\d*$|(?:^|_)(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)s\d*$`,
)
/** The scalar rule's key match, anchored at the key's end: a container key must also be one the scalar rule hides. */
const SECRET_KEY_END = new RegExp(String.raw`${SECRET_KEY_NAME}$`, 'i')
/** A structural bracket, or a run of bare value characters between members such as the number in `[12345, "x"]`. */
const GAP_TOKEN = /[[\]{}]|[^\s,:[\]{}"]+/g

/** Whether a key names a container of secrets: the last-word match, or a key the scalar rule hides whose last word is a credential word. */
function namesSecretContainer(key: string): boolean {
  if (SECRET_KEY_ONLY.test(key)) return true
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/-/g, '_').toLowerCase()
  return SECRET_KEY_END.test(key) && SECRET_CONTAINER_WORD.test(words)
}

/** A string literal that opens a JSON document, which may name a secret. */
const EMBEDDED_JSON_LITERAL = /^"\s*[[{]/

/** Whether a member names a secret key whose value opens an array or an object, so every string beneath it is the secret. */
function opensSecretContainer(json: string, found: RegExpMatchArray): boolean {
  const [, key, sep, stringValue, scalarValue, standalone]: (string | undefined)[] = found
  if (key === undefined || sep === undefined || stringValue !== undefined || scalarValue !== undefined || standalone !== undefined) {
    return false
  }
  if (!namesSecretContainer(key.slice(1, -1).replace(JSON_ESCAPE, decodeEscape))) return false
  return /[[{]/.test(json.charAt((found.index ?? 0) + found[0].length))
}

// limit: embedded JSON past this depth is hidden whole revisit-when: a real document nests deeper than this
const MAX_EMBEDDED_DEPTH = 8

/** Re-escapes one decoded control character or lone surrogate the way JSON.stringify writes it. */
const reEscapeCharacter = (ch: string): string => CONTROL_ESCAPES.get(ch) ?? JSON.stringify(ch).slice(1, -1)

/** A string literal holding a JSON document, redacted as that document and escaped again as a string body; undefined when nothing in it is redacted. Past MAX_EMBEDDED_DEPTH a literal that names a secret is hidden whole. */
function redactEmbeddedJson(literal: string, config: Config, depth: number): RedactResult | undefined {
  if (!EMBEDDED_JSON_LITERAL.test(literal) || !SECRET_WORD_IN_JSON.test(literal)) return undefined
  // Plain-text scanning misses a quoted key and value inside an escaped document, so past the bound nothing is parsed or scanned.
  if (depth + 1 >= MAX_EMBEDDED_DEPTH) return { text: '[REDACTED:generic_secret_assignment]', count: 1 }
  let inner: unknown
  try {
    inner = JSON.parse(literal)
  } catch {
    // An escape JSON.parse rejects is not a string literal, so the raw pass below still covers its text.
    return undefined
  }
  if (typeof inner !== 'string') return undefined
  const nested = redactSerializedJson(inner, config, depth + 1)
  if (nested.count === 0) return undefined
  const reEscaped = JSON.stringify(nested.text).slice(1, -1)
  return { text: reEscaped, count: nested.count }
}

/** Redact a compact JSON serialization (JSON.stringify output with no indentation) as the text its strings hold. The patterns are written for raw text, and JSON spells every control character as an escape, so a line break reads as the two characters `\` and `n`: an assignment value ran on across it and took the lines after it, a pattern anchored on a word boundary missed a match at the start of a line, and strict mode's candidate run took in the escape's letter and left a lone backslash that made the whole document unparseable. A surrogate with no partner is written as a `\u` escape as well, whose letter and hex digits gave strict mode's run the same start. Each of those escapes is decoded before the patterns run and escaped again after, byte for byte, which is safe because JSON.stringify writes none of those characters raw, so each one in the result came from that decoding. */
export function redactSerializedJson(
  json: string,
  config: Config = loadConfigOrDefaults(loadConfig),
  depth = 0,
  opts: { labels?: readonly string[] | undefined } = {},
): RedactResult {
  const labels = opts.labels
  try {
    JSON.parse(json)
  } catch {
    // Redacted as plain text: escapes are decoded first and written back after.
    const result = redactSecrets(json.replace(JSON_ESCAPE, decodeEscape), config, { labels })
    return { text: result.text.replace(DECODED_CHARACTER, reEscapeCharacter), count: result.count }
  }
  const whole = redactSecrets(json.replace(JSON_ESCAPE, decodeEscape), config, { labels })
  // Per-member passes add matches only where a secret-named word is present, so a clean document with no match stops here.
  if (whole.count === 0 && !SECRET_WORD_IN_JSON.test(json)) return { text: json, count: 0 }
  // One pass over every member's text, joined by line breaks, stands in for the per-member passes when it finds nothing: a match in one member alone is a match in the join.
  const members = [...json.matchAll(JSON_TOKEN)]
  const joined = redactSecrets(members.map(memberPassText).filter((text) => text !== undefined).join('\n'), config, { labels })
  const flagPrecedes = members.some((found) => found[5] !== undefined && SECRET_FLAG.test(found[5].slice(1, -1)))
  // A member whose string is a JSON document is redacted as that document once here, and the loop below reuses the result.
  const embeddedOf = members.map((found) => {
    const literal = found[3] ?? found[5]
    if (literal === undefined) return undefined
    // A secret key holding JSON text hides all of it, since nothing inside has to name a secret.
    if (found[3] !== undefined && found[1] !== undefined && EMBEDDED_JSON_LITERAL.test(found[3])) {
      const keyName = found[1].slice(1, -1).replace(JSON_ESCAPE, decodeEscape)
      if (namesSecretContainer(keyName) || SECRET_KEY_END.test(keyName)) return { text: '[REDACTED:generic_secret_assignment]', count: 1 }
    }
    return redactEmbeddedJson(literal, config, depth)
  })
  const scoped = members.some((found, index) => opensSecretContainer(json, found) || (embeddedOf[index]?.count ?? 0) > 0)
  if (joined.count === 0 && !flagPrecedes && !scoped && config.redaction.custom_patterns.length === 0) return { text: json, count: 0 }
  let afterSecretFlag = false
  let count = 0
  let text = ''
  let last = 0
  // Brackets open under a secret-named key: every string at any depth beneath them is the secret.
  let secretDepth = 0
  let armed = false
  // A bare value between members (a number in an array) is hidden when a secret container holds it, since no member pattern matches it.
  const passGap = (gap: string): string =>
    gap.replace(GAP_TOKEN, (token: string) => {
      if (token === '[' || token === '{') {
        if (secretDepth > 0 || armed) secretDepth++
        return token
      }
      if (token === ']' || token === '}') {
        if (secretDepth > 0) secretDepth--
        return token
      }
      if (secretDepth === 0) return token
      count++
      return '"[REDACTED:generic_secret_assignment]"'
    })
  for (const [index, found] of members.entries()) {
    const [, key, sep, stringValue, scalarValue, standalone]: (string | undefined)[] = found
    const start = found.index ?? 0
    // Every token opens with the quote of a string literal, and the output re-opens and re-closes it with that same character.
    const quote = json.charAt(start)
    text += passGap(json.slice(last, start))
    const inScope = secretDepth > 0
    last = start + found[0].length
    armed = opensSecretContainer(json, found)
    const flagged = afterSecretFlag
    const embedded = stringValue === undefined ? undefined : embeddedOf[index]
    afterSecretFlag = false
    if (standalone !== undefined) {
      // A string that follows a secret flag word is the secret itself, so it is hidden whole.
      if (flagged || inScope) {
        count++
        text += `${quote}[REDACTED:generic_secret_assignment]${quote}`
      } else {
        // Each string is redacted alone or with its own key, so no match runs past a quote into the next string.
        const result =
          embeddedOf[index] ?? redactSecrets(standalone.slice(1, -1).replace(JSON_ESCAPE, decodeEscape), config, { labels })
        count += result.count
        text += quote + result.text.replace(DECODED_CHARACTER, reEscapeCharacter) + quote
      }
      afterSecretFlag = SECRET_FLAG.test(standalone.slice(1, -1))
    } else if (key === undefined || sep === undefined) {
      text += found[0]
    } else if (stringValue === undefined && scalarValue === undefined) {
      const result = redactSecrets(key.slice(1, -1).replace(JSON_ESCAPE, decodeEscape), config, { labels })
      count += result.count
      text += quote + result.text.replace(DECODED_CHARACTER, reEscapeCharacter) + quote + sep
    } else if (inScope && stringValue !== undefined) {
      count++
      text += found[0].slice(0, -stringValue.length) + quote + '[REDACTED:generic_secret_assignment]' + quote
    } else if (inScope && scalarValue !== undefined && /^-?\d/.test(scalarValue)) {
      // A number is a JSON scalar that starts with a digit or a minus sign; true, false and null are left as written.
      count++
      text += found[0].slice(0, -scalarValue.length) + quote + '[REDACTED:generic_secret_assignment]' + quote
    } else if (embedded !== undefined) {
      count += embedded.count
      text += found[0].slice(0, -(stringValue ?? '').length) + quote + embedded.text + quote
    } else {
      // The member is redacted without its closing quote, so a quoted-value pattern cannot run past the member; the quote is restored after.
      const isString = stringValue !== undefined
      const body = isString ? found[0].slice(0, -1) : `${found[0].slice(0, -(scalarValue ?? '').length)}"${scalarValue ?? ''}`
      const result = redactSecrets(body.replace(JSON_ESCAPE, decodeEscape), config, { labels })
      count += result.count
      if (!isString && result.count === 0) text += found[0]
      else text += result.text.replace(DECODED_CHARACTER, reEscapeCharacter) + quote
    }
  }
  // With nothing redacted the input is returned as written, since decoding and re-escaping can change the case of an escape.
  text += passGap(json.slice(last))
  if (count === 0) return { text: json, count: 0 }
  return { text, count }
}

/** Error text from a library, a tool server or a transcript, ready to print: secret-shaped values replaced, then control characters made visible. */
export function hideErrorText(text: string): string {
  return displaySafeText(redactSecrets(text).text)
}

/** The flag names (without their dashes) whose value is a credential; the recovery policy builds its credential check from the same list. */
export const CREDENTIAL_FLAG_NAMES = 'password|passwd|passphrase|pass|pwd|pw|token|api[-_]?key|secret|access[-_]?key|client[-_]?secret|auth|cookie|credentials?'

const FLAG_MASK = '[REDACTED:credential_flag]'
// A value is a double-quoted, a single-quoted (an unterminated quote runs to the end, so one pass reads the text once) or a bare word; a value already redacted is left as it is.
const CREDENTIAL_FLAG_VALUE_RE = new RegExp(`(^|\\s)(--?(?:${CREDENTIAL_FLAG_NAMES})(?:=|\\s+))(?!\\[REDACTED)(?:"[^"]*"?|'[^']*'?|\\S+)`, 'gi')
// `-u user:pw`, `-uuser:pw`, `--user user:pw`, `--user=user:pw` and a curl bundle ending in u (`-su user:pw`): the name stays, the password goes.
const CREDENTIAL_USER_VALUE_RE = /(^|\s)((?:(?:--user|-[A-Za-z]*u)(?:=|\s+)|-[fgikLsSv]*u)[^\s:]*:)(?!\[REDACTED)\S+/g

/** Masks the value given to a credential flag in a command line (`--password x`, `--token=x`, `-u name:pw`), leaving the flag, the user name and every other word. */
export function maskCredentialFlagValues(text: string): string {
  return text
    .replace(CREDENTIAL_FLAG_VALUE_RE, (_all, lead: string, flag: string) => `${lead}${flag}${FLAG_MASK}`)
    .replace(CREDENTIAL_USER_VALUE_RE, (_all, lead: string, flag: string) => `${lead}${flag}${FLAG_MASK}`)
}
