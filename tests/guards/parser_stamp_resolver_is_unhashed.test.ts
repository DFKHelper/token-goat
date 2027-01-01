/** parserFingerprintForLanguage only reads back which digest an already-indexed row should carry. It decides nothing about what a parse extracts or how a file's bytes become chunk text, so it must not live in a file either fingerprint hashes -- and it did, for one commit: it was added to src/parser_types.ts, which embedFingerprintSources() hashes whole, and the embed digest moved from b7b2ff71de288d13 to 08d8101c9bce353e. That would have re-embedded every already-indexed file on upgrade (17,855 of them on one real index measured here), the expensive half of indexing, for a pure map lookup. This guard pins the property rather than either digest's current value: wherever the resolver is defined, that file must be outside both hashed sets. */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { embedFingerprintSources, extractionSources } from '../../scripts/parser-fingerprint.mjs'
import { pinnedPopulation } from './population.js'
import { ROOT } from '../helpers/bundle.js'

const SRC = path.join(ROOT, 'src')

const relative = (f: string): string => path.relative(ROOT, f).split(path.sep).join('/')

/** FORMAT-DERIVED: the exported-function declaration form is TypeScript's own syntax (https://www.typescriptlang.org/docs/handbook/2/modules.html), not a shape read off this repo's code. The only borrowed token is the symbol name itself, and the non-vacuity assertion below turns a stale name into a failure rather than a silent pass. */
const DECLARATION = /^export function parserFingerprintForLanguage\b/m

/** Every .ts file under src/, pinned so a broken walk cannot report "the resolver is nowhere hashed" by having scanned nothing. The anchor names parser_types.ts, the file the resolver was wrongly added to, since a walk that stopped reaching it would go green with the defect restored. */
function srcTypeScriptFiles(): readonly string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) found.push(relative(full))
    }
  }
  walk(SRC)
  // Moved 524 -> 529 when src/unbounded_walk.ts (find2), src/process_tree.ts (orph4), src/resident_process.ts and src/stray_residents.ts (s1), and src/bash_backslash_repair.ts (BS) were added (measured: 529 modules). Moved 529 -> 530 when src/git_hint.ts (gitasync 1b: the spawn-free branch read and the timed-out dirty probe) was added (measured: 530 modules). Moved 530 -> 531 when src/git_async.ts (gitasync 4b: runGitAsync, loaded lazily by the hooks) was added (measured: 531 modules). Moved 531 -> 532 when src/bridges/aider_install.ts was added (measured: 532 modules). Moved 532 -> 533 when src/read_signature.ts was added (measured: 533 modules). Moved 533 -> 534 when src/inline_symbol_answer.ts (the inlined Grep answer) was added (measured: 534 modules). Moved 534 -> 535 when src/inline_grep_scan.ts (the ripgrep line model the answer proves its pattern against) was added (measured: 535 modules). Moved 535 -> 536 when src/image_slice.ts was added (measured: 536 modules). Moved 536 -> 537 when src/cold_gap.ts (the session-audit cold-cache re-write accounting) was added (measured: 537 modules). Moved 537 -> 538 when src/verification_commands.ts (the Stop advisory's script-check recogniser) was added (measured: 538 modules). Moved 538 -> 539 when src/shell_writes.ts (the files a shell command writes, and whether it may write any) was added (measured: 539 modules). Moved 539 -> 540 when src/build_stamp.ts (the running build against the one on disk) was added (measured: 540 modules). Moved 540 -> 541 when src/reconcile_stamp.ts (session start remembers a recent sweep and a slow listing) was added (measured: 541 modules). Moved 541 -> 542 when src/hooks_read_window_stream.ts (streamed bounded source-window reads) was added (measured: 542 modules). Moved 542 -> 543 when src/skill_section_spec.ts was added (measured: 543 modules). Moved 543 -> 544 when src/impact_order.ts was added (measured: 544 modules). 559 -> 563: the added modules are src/grep_scan.ts, src/hint_target_cache.ts, src/read_outline_cache.ts and src/manifest_sweep.ts, from the origin/main merges; none defines or hashes the parser-stamp resolver. 563 -> 566: the added modules are src/duty_cycle.ts, src/stamp_authority.ts and src/spooled_output.ts; none defines or hashes the parser-stamp resolver. 566 -> 568: the added modules are src/install_entry.ts and src/cli_doctor_build.ts; neither defines or hashes the parser-stamp resolver. 568 -> 569: the added module is src/hook_capture.ts; it neither defines nor hashes the parser-stamp resolver. 569 -> 571: the added modules are src/hook_pointer.ts and src/bridges/shim_fail_open.ts; neither defines or hashes the parser-stamp resolver. Moved 571 -> 575 when src/hook_guard.ts and src/hook_selftest.ts (T6, guarded hook registration) were added (measured: 573 modules). 571 -> 575 on main: hook_guard, hook_selftest, claude_hook_shell and native_build_stamp were added (measured 575). Moved 575 -> 576 when src/redact_or_withhold.ts was added (measured: 576 modules). Moved 576 -> 579 when the merge of main joined both sides' added modules, among them src/read_deny.ts (measured: 579 modules); none defines or hashes the parser-stamp resolver. Moved 579 -> 583 when src/unbounded_walk.ts was split into unbounded_walk_scan, _words, _tools and _xargs (measured: 583 modules); none defines or hashes the parser stamp. Moved 583 -> 584 when src/copilot_host_config.ts (the cached Copilot settings.json reader) was added (measured: 584 modules); it neither defines nor hashes the parser stamp. Moved 583 -> 584 when src/copilot_host_config.ts (the cached Copilot settings.json reader) was added (measured: 584 modules); it neither defines nor hashes the parser stamp. Moved 584 -> 585 when src/semantic_window.ts (query-time hybrid semantic sub-windowing) was added (measured: 585 modules); it neither defines nor hashes the parser stamp. Moved 585 -> 586 when src/process_gone.ts (the bounded wait for a killed pid, split out of process_tree.ts) was added (measured: 586 modules); it neither defines nor hashes the parser stamp.
  return pinnedPopulation({
    what: 'TypeScript modules under src/',
    items: found.sort(),
    floor: 540,
    // Moved 586 -> 587 when src/kill_verdict.ts (rec1-t1) was added (measured: 587 modules). Moved 587 -> 588 when src/hook_watchdog.ts (rec1-t3) was added (measured: 588 modules). Moved 588 -> 590 when src/bridges/hermes.ts and src/bridges/hermes_hooks.ts were added (measured: 590 modules). Moved 590 -> 591 when src/bridges/hermes_plugin.ts (the Hermes transform_tool_result plugin source) was added (measured: 591 modules); it neither defines nor hashes the parser stamp.

    // Moved 591 -> 592 when src/bridges/hermes_install.ts was added, and 592 -> 593 when src/bridges/hermes_config_edit.ts was added (measured: 593 modules; it imports only js-yaml); no stamp lookup. Moved 593 -> 594 when src/canonical_skill_hash.ts was added (measured: 594 modules; it imports only node:crypto); no stamp lookup. Moved 594 -> 595 when src/edit_callers_hint.ts (the edit-callers hint from o55g) was added (measured: 595 modules); no stamp lookup. Moved 595 -> 596 when src/lockfiles.ts (the package-lock diff summary) was added (measured: 596 modules); it neither defines nor hashes the parser stamp. Moved 596 -> 597 when src/input_key_drift.ts (the hook input-key drift record) was added (measured: 597 modules); it neither defines nor hashes the parser stamp. Moved 597 -> 599 when src/task_list.ts and src/hooks_tasks.ts (o55a) were added (measured: 599 modules); neither defines nor hashes the parser stamp. Moved 599 -> 601 when src/glob_fold.ts (the Glob fold text helpers) and src/db_write_marks.ts (the global.db write-intent markers and the lock-holder log) were added (measured: 601 modules); it neither defines nor hashes the parser stamp.

    // Moved 601 -> 602 for src/semantic_query.ts; 602 -> 604 for the project map modules (module counts, no stamp); 604 -> 605 for src/browser_screenshot_shrink.ts (no stamp lookup); 605 -> 606 for src/image_codecs.ts. 606 -> 607: chunk_vectors.ts added (607 files); 607 -> 608: hooks_read_cut_notice.ts added, a lazily loaded module for cut-read notices (no stamp lookup, 608 files). 608 -> 609: hook_answer_merge.ts added, a lazily loaded module (no stamp lookup, 609 files). Measured 612 with index_eligibility.ts added (no stamp lookup). 612 -> 613: shell_guards.ts added (no stamp lookup). 613 -> 614: modules joined in from the other branch (no stamp lookup). 614 -> 617: modules joined in from both branches (no stamp lookup). 617 -> 619: parser_treesitter_parse.ts and structured_line_scan.ts added, parsing code split out of hook start (no stamp lookup). 619 -> 622: plain_hook_command.ts and entry_command.ts joined in from the other branch (no stamp lookup, 622 files measured). 622 -> 623: test_path_sql.ts added (no stamp lookup). 623 -> 628: modules joined in from other branches, measured 628 (no stamp lookup). 628 -> 629: cli_wait.ts added (no stamp lookup, 629 files). 629 -> 630: spawn_named_brief.ts added, loaded lazily by hooks_agent_spawn.ts (no stamp lookup, 630 files). 630 -> 631: session_start_size.ts added, a lazily loaded module for context-stats (no stamp lookup, 631 files). 631 -> 632: src/hook_budget.ts added (no stamp lookup, 632 files). 632 -> 633: native_process_query.ts added (no stamp lookup, 633 files).
    ceiling: 633,
    mustIncludeExact: ['src/parser_types.ts'],
  })
}

function srcFilesDefining(pattern: RegExp): string[] {
  return srcTypeScriptFiles().filter((f) => pattern.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
}

describe('the parser-stamp resolver lives outside every hashed fingerprint source', () => {
  it('is defined exactly once under src/, so this guard cannot pass because it found nothing', () => {
    expect(
      srcFilesDefining(DECLARATION),
      'no src/ file declares parserFingerprintForLanguage -- the symbol was renamed or removed, and every assertion below would have passed vacuously against an empty set',
    ).toHaveLength(1)
  })

  it('is not hashed by extractionSources() or embedFingerprintSources(), so editing a stamp lookup reparses and re-embeds nothing', () => {
    const extraction = new Set(extractionSources().map(relative))
    const embed = new Set(embedFingerprintSources().map(relative))
    for (const file of srcFilesDefining(DECLARATION)) {
      expect(
        embed.has(file),
        `${file} defines parserFingerprintForLanguage and is hashed into EMBED_FINGERPRINT, so every edit to a stamp lookup re-embeds every indexed file -- the expensive half of indexing, for a map lookup that decides nothing about chunk text`,
      ).toBe(false)
      expect(
        extraction.has(file),
        `${file} defines parserFingerprintForLanguage and is hashed into PARSER_FINGERPRINT, so every edit to a stamp lookup invalidates every indexed file's parse`,
      ).toBe(false)
    }
  })
})
