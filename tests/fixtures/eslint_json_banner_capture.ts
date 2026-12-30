// CAPTURE: literal stdout of `npm run lint` (npm script runner banner, then eslint 10.10.0 `-f json` report) over one scratch file, scratch paths rewritten to C:\proj (this comment).

export const CAPTURE_ESLINT_JSON_AFTER_NPM_BANNER = `
> proj@1.0.0 lint
> node /proj/node_modules/eslint/bin/eslint.js --no-config-lookup -c eslint.config.js -f json src

[{"filePath":"C:\\\\proj\\\\src\\\\a.js","messages":[{"ruleId":"no-unused-vars","severity":2,"message":"'v0' is assigned a value but never used.","line":1,"column":7,"messageId":"unusedVar","endLine":1,"endColumn":9,"suggestions":[{"messageId":"removeVar","data":{"varName":"v0"},"fix":{"range":[0,12],"text":""},"desc":"Remove unused variable 'v0'."}]},{"ruleId":"eqeqeq","severity":1,"message":"Expected '===' and instead saw '=='.","line":2,"column":7,"messageId":"unexpected","endLine":2,"endColumn":9,"fix":{"range":[19,21],"text":"==="}}],"suppressedMessages":[],"errorCount":1,"fatalErrorCount":0,"warningCount":1,"fixableErrorCount":0,"fixableWarningCount":1,"source":"const v0 = 1\\nif (1 == 2) {}\\n","usedDeprecatedRules":[]}]
`
