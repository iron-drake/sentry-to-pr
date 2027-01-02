// In the job "fix", right before Codex starts: tells it about the tests, and notes how the repository looks now.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, output } from './common.mjs';
import { git, readPatch } from './pack.mjs';
import { block } from './pull-request.mjs';
import { canTest, isTested, readScripts, saysNoTests } from './try.mjs';

const SCRIPT = `write a Bash script that shows the error. It runs the real code of the project, with small stand-ins only for what is missing here, such as the framework, the database or the session. Let it play the situations from step 3, and also what has to go on working, and print one line for each: what somebody does, and what they get to see. It ends with another code than 0 if one of them goes wrong. Run it with the tool \`run_tests\`: now it has to fail in the same way as in the report.`;
const HAND_IN = `Put your script into "script" of your answer, and not into the repository. The workflow runs it itself on another machine: without your change, with it, and once more with a line of nonsense in the files that you have changed, where it has to fail. So load these files as a whole. The reviewer sees what it prints. It runs alone and with \`bash -eo pipefail\`, so it has to create every other file that it needs. At the end, run exactly this text as the command of \`run_tests\`: now it has to pass.`;
const WITH_TESTS = {
  first: `First write a test that fails with this error. Put it next to the existing ones, in their style. If this part of the project has no tests yet, write the first one. Only if none can run there, ${SCRIPT}`,
  test: `Run the tests with the tool \`run_tests\`. Without a command, it runs all of them. They have to pass, and before you started, all of them did. When you have finished, the workflow runs them again itself, also the old versions of tests that you have changed. If only those fail, the reviewer gets a warning. If you have written a script in the place of a test: ${HAND_IN}`,
};
// Somebody has to see that the fix works. Without tests, that would be the reviewer, who does not have much to go by
const WITHOUT_TESTS = {
  first: `This project has no tests that run here. So before you change anything, ${SCRIPT}`,
  test: `${HAND_IN} If there is no way to run this code here, leave "script" empty, and say in "doubts" how the reviewer can verify the fix.`,
};
const BROKEN_TESTS = {
  first: `The tests of this project do not work here at the moment, not even without a change, so they cannot show whether your fix is right. Before you change anything, ${SCRIPT} If there are tests for this part of the project, also write one for this error, next to them.`,
  test: WITHOUT_TESTS.test,
};

/** What Codex hears about the tests, and about test.sh. `result`: what that has shown before any change. */
function aboutTests(result, test) {
  if (isTested(result, test)) return [WITH_TESTS, 'This script runs all tests. It also shows what a single one needs, such as variables or services'];
  if (canTest(result)) return [WITHOUT_TESTS, 'This script runs no tests. It only builds the application or checks its syntax, but it shows how programs start here. It has to pass with your change, too, or nothing is proposed. So run it once at the end, with `run_tests` without a command'];
  return [test && !saysNoTests(test) ? BROKEN_TESTS : WITHOUT_TESTS, 'This script does not work here at the moment, not even without a change. But it shows how programs start'];
}

try {
  const { HOME, RUNNER_TEMP, SCRIPTS, TESTS } = process.env;
  mkdirSync(path.join(RUNNER_TEMP, 'agent'));
  mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  copyFileSync(path.join(import.meta.dirname, '..', 'codex.toml'), path.join(HOME, '.codex', 'config.toml'));

  const prompt = path.join(RUNNER_TEMP, 'brief', 'prompt.md');
  if (existsSync(prompt)) {
    const { test } = readScripts(SCRIPTS);
    const [texts, what] = aboutTests(TESTS, test);
    const values = { ...texts, script: test ? `- ${what}:\n\n${block(test)}\n` : '' };
    let text = readFileSync(prompt, 'utf8');
    for (const [name, value] of Object.entries(values)) text = text.replace(`{{${name}}}`, () => value); // only the first one, so not in the report
    writeFileSync(prompt, text);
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
