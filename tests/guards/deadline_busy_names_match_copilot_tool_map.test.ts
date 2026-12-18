import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const deadlineRs = readFileSync(join(root, 'native', 'tg-hook', 'src', 'deadline.rs'), 'utf8');
const toolMapTs = readFileSync(join(root, 'src', 'copilot_tool_names.ts'), 'utf8');

// The busy arms of copilot_answer in deadline.rs must name the same Copilot tools the map labels.
const copilotAnswerStart = deadlineRs.indexOf('fn copilot_answer(');
const copilotAnswerBody = deadlineRs.slice(copilotAnswerStart, deadlineRs.indexOf('\n}', copilotAnswerStart));

const WRITE_ARM = /^\s*((?:"\w+"\s*\|\s*)*"\w+")\s*=>\s*Deadline::Busy/gm;
const SHELL_ARM = /^\s*((?:"\w+"\s*\|\s*)*"\w+")\s*=>\s*match copilot_command/gm;

function armNames(arm: RegExp): string[] {
  const names: string[] = [];
  for (const match of copilotAnswerBody.matchAll(arm)) {
    for (const quoted of (match[1] ?? '').matchAll(/"(\w+)"/g)) {
      names.push(quoted[1] ?? '');
    }
  }
  return names.sort();
}

function mapNames(keep: (value: string) => boolean): string[] {
  const names: string[] = [];
  for (const entry of toolMapTs.matchAll(/^\s*(\w+):\s*'(\w+)',/gm)) {
    if (keep(entry[2] ?? '')) names.push(entry[1] ?? '');
  }
  return names.sort();
}

describe('deadline.rs busy names match the Copilot CLI tool map', () => {
  it('copilot_answer busies the map names for Write and Edit', () => {
    const expected = mapNames((value) => value === 'Write' || value === 'Edit');
    expect(expected.length).toBeGreaterThan(0);
    expect(armNames(WRITE_ARM)).toEqual(expected);
  });

  it('copilot_answer sends the map names for Bash to the walk guard', () => {
    const expected = mapNames((value) => value === 'Bash');
    expect(expected.length).toBeGreaterThan(0);
    expect(armNames(SHELL_ARM)).toEqual(expected);
  });
});
