// In the job "fix", right before Codex starts: tells it about the tests, and notes how the repository looks now.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, output } from './common.mjs';
import { git, readPatch } from './pack.mjs';
import { block } from './pull-request.mjs';
import { canTest, readScripts } from './try.mjs';

const TESTED = 'Run the tests with the tool `run_tests`. Without a command, it runs all of them. They have to pass, and before you started, all of them did. When you have finished, the workflow runs them again itself, also the old versions of tests that you have changed. If only those fail, the reviewer gets a warning.';
const UNTESTED = 'The tests of this project do not run here at the moment. Try your fix as well as you can with the tool `run_tests`, for example with a test of your own, and say in "doubts" how the reviewer can verify it.';

try {
  const { HOME, RUNNER_TEMP, SCRIPTS, TESTS } = process.env;
  mkdirSync(path.join(RUNNER_TEMP, 'agent'));
  mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  copyFileSync(path.join(import.meta.dirname, '..', 'codex.toml'), path.join(HOME, '.codex', 'config.toml'));

  const prompt = path.join(RUNNER_TEMP, 'brief', 'prompt.md');
  if (existsSync(prompt)) {
    const script = canTest(TESTS) ? `- This script runs all tests. It also shows what a single one needs, such as variables or services:\n\n${block(readScripts(SCRIPTS).test)}\n` : '';
    writeFileSync(prompt, readFileSync(prompt, 'utf8').replace('{{test}}', () => (canTest(TESTS) ? TESTED : UNTESTED)).replace('{{script}}', () => script));
  }

  // What the setup has changed in the repository is not the work of the agent
  git(['add', '--all'], { cwd: process.cwd() });
  const tree = git(['write-tree'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  // Nobody has changed anything since then. If git sees it differently in the box, every patch would be refused after it was paid
  const patch = (await readPatch('patch', tree)).toString();
  const files = [...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(([, file]) => file);
  if (patch) throw new Error(`git calls files changed that nobody has touched: ${files.slice(0, 5).join(', ')}. So no patch could be made, and Codex was not started. The reason can be line endings or Git LFS, and then "git add --renormalize ." helps.`);
  output({ tree });
} catch (error) { fail(error.cause?.message ?? error.message); }
