// Job "check": do the tests fail without the fix, do they pass with it, and do they also pass as they were before? In a project
// without tests, it asks the same of the script with which the agent shows its fix.
//
// There is no secret on this machine but the token for private packages, if there is one. And the tests run in a closed box,
// because an AI that has read text from strangers wrote some of them.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { excerpt, FILES } from './box.mjs';
import { fail, isMain, output, summary } from './common.mjs';
import { git } from './pack.mjs';
import { readAnswer } from './pull-request.mjs';
import { broken, canTest, CODE, installWell, readScripts, runTests } from './try.mjs';

const TEST_FOLDERS =
  /(?:^|\/)(?:[Tt]ests?|[^/]+[-_.][Tt]ests|[^/]*[a-z0-9]Tests|[Uu]nit[-_]?[Tt]ests?|(?:android|common|jvm|ios|js|integration|functional)Test|[Tt]est[-_]?(?:utils?|data|helpers?|support|fixtures?)|testing|__(?:tests|mocks|snapshots|fixtures)__|specs?|e2e|cypress|fixtures|mocks)\//;
const TEST_FILES =
  /(?:^|\/)(?:tests?|spec)\.(?:[cm]?[jt]sx?|py|rb|rs|go|php|sh)$|(?:^|\/)test(?:_[^/]+|-[^/]+\.[cm]?[jt]sx?)$|[._-](?:tests?|specs?|e2e|unittest)\.[^/]+$|[._-]cy\.[cm]?[jt]sx?$|\.(?:feature|t)$|[a-z0-9]Tests?\.(?:java|kt|cs|php|swift|scala|groovy)$/;
/** Settings that apply to all tests, and scripts that start them. */
export const TEST_SETTINGS =
  /(?:^|\/)(?:conftest\.py|\.?pytest\.(?:ini|toml)|(?:pytest|unittest)\.py|\.(?:mocharc|taprc|rspec|babelrc|swcrc)[^/]*|(?:jest|vitest|vite|playwright|playwright-ct|cypress|karma|wdio|ava|babel|web-test-runner)\.(?:[^/]+\.)?(?:config|conf|workspace|preset)\.[^/]+|cypress\.json|tsconfig[^/]*\.json|nextest\.toml|phpunit[^/]*\.xml[^/]*|(?:jest|vitest)[._-]?setup[^/]*|setup[._-]?(?:jest|vitest)[^/]*|(?:tests?[._-]?setup|setup-?tests?)\.[cm]?[jt]sx?|run[._-]?tests?(?:\.[^/]+)?|(?:bin|scripts?)\/tests?(?:\.[^/]+)?)$/i;
export const isTest = (file) => [TEST_FOLDERS, TEST_FILES, TEST_SETTINGS].some((pattern) => pattern.test(file));

/**
 * Sorts the files of a patch by their names: the fix, and what belongs to the tests. So does a shell script, or a program without
 * an ending, that `test` names, the text of test.sh. Names can mislead, so the pull request lists the files.
 */
export function sortOut(changes, test = '') {
  const scripts = test.split(/[\s;&|()'"=]+/).filter((word) => /\/[^/.]+$|\.(?:ba)?sh$/.test(word)).map((word) => word.replace(/^\.\//, ''));
  const belongs = ({ path: file }) => isTest(file) || scripts.some((script) => file === script || file.endsWith(`/${script}`));
  return { fix: changes.filter((change) => !belongs(change)), tests: changes.filter(belongs) };
}

/** What counts as the fix for the script of the agent. Some applications have files that only look like tests. */
export function fixOf(changes) {
  const { fix, tests } = sortOut(changes);
  return fix.length ? fix : tests;
}

/** Whether the script of the agent has something to add: not if a test has shown the error. `tests`: what prove() has said. */
export const needsScript = (tests, without) => !(tests === 'pass' && ['fail', 'timeout'].includes(without));

/** Lists the files of a patch. The status is a letter: "A" for a new file, "D" for one that is gone. */
export function filesOf(patch, cwd) {
  const folder = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'list-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, 'index') };
  try {
    git(['read-tree', 'HEAD'], { cwd, env });
    git(['apply', '--cached', '--binary', '--whitespace=nowarn', patch], { cwd, env });
    const list = git(['diff', '--cached', '--name-status', '--no-renames', '-z'], { cwd, env, encoding: 'utf8' });
    return [...list.matchAll(/([A-Z])\0([^\0]+)\0/g)].map(([, status, file]) => ({ path: file, status }));
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

/**
 * What the box does before the tests: it applies the patch to its copy, and gives the files in `without` the state from before
 * it. Those that the patch has created go away. So the repository itself never gets the files of the AI. Programs out here
 * could find them there: a "git", if the setup has put a folder of it into the PATH, or a server that the setup has started
 * and that watches for changes.
 */
export const patched = (patch, without = []) => ({
  files: { patch: readFileSync(patch), back: without.map((change) => change.path).join('\0') },
  first: `git apply --index --binary --whitespace=nowarn ${FILES}/patch${without.length ? ` && git --literal-pathspecs restore --source=HEAD --staged --worktree --pathspec-from-file=${FILES}/back --pathspec-file-nul` : ''}`,
});

/** What the tests say about a patch: "pass", "fail", "timeout", or "none" if there was no reason to run them. */
export async function judge(patch, test, run = runTests) {
  const { fix, tests } = sortOut(filesOf(patch, process.cwd()), test);
  const result = { without: 'none', with: 'none', old: 'none' };
  const hasTest = tests.some(({ path: file, status }) => status !== 'D' && isTest(file) && !TEST_SETTINGS.test(file));
  if (fix.length && hasTest) result.without = await run(test, 'Without the fix. This has to fail.', patched(patch, fix));
  result.with = await run(test, 'With everything. This has to pass.', patched(patch));
  // The agent can also have changed or switched off a test that was in its way. Before it started, all of them have passed
  if (fix.length && tests.length && result.with === 'pass') result.old = await run(test, 'With the fix, but with the tests as they were before. This has to pass, too.', patched(patch, tests));
  return result;
}

/**
 * The same for the script of the agent, and what it has printed each time. The third run shows whether it uses the changed files at
 * all: with nonsense in them, it has to fail. That finds mistakes and no lies, because a script can notice what is going on.
 */
export async function replay(patch, script, run = runTests) {
  const one = async (title, changes) => {
    const printed = excerpt(1_000, 2_000);
    const result = await run(script, title, changes, (part) => { process.stdout.write(part); printed.add(part); });
    return [result, String(printed).trim() || '(nothing)'];
  };
  const fix = fixOf(filesOf(patch, process.cwd())); // a test that the script starts has to be there in every run
  const [without, shownWithout] = await one('The script of the agent, without the fix. This has to fail.', patched(patch, fix));
  const fixed = patched(patch);
  const [withFix, shownWith] = await one('The script of the agent, with the fix. This has to pass.', fixed);
  const files = fix.filter(({ status }) => status !== 'D').map((change) => change.path);
  const nonsense = broken(files);
  const [used] = without !== 'pass' && withFix === 'pass' && files.length && files.every((file) => CODE.test(file))
    ? await one('The script of the agent, with nonsense in the changed files. This has to fail.', { files: { ...fixed.files, ...nonsense.files }, first: `${fixed.first} && ${nonsense.first}` })
    : ['none'];
  return { 'script-without': without, 'script-with': withFix, 'script-nonsense': used, 'shown-without': shownWithout, 'shown-with': shownWith };
}

async function main() {
  const { PATCH, SCRIPTS, TESTS, ANSWER } = process.env;
  const { script } = readAnswer(readFileSync(ANSWER, 'utf8'));
  // If the installation has failed in "fix" already, the script has passed there without it
  await installWell(SCRIPTS).catch((error) => { if (TESTS !== 'setup') throw error; console.log(error.message); });
  const result = canTest(TESTS) ? await judge(PATCH, readScripts(SCRIPTS).test) : { without: 'none', with: 'none', old: 'none' };
  if (script && needsScript(TESTS, result.without) && ['none', 'pass'].includes(result.with)) Object.assign(result, await replay(PATCH, script));
  output(result);
  const rows = {
    'test.sh, without the fix': result.without, 'test.sh, with everything': result.with, 'test.sh, with the fix, but with the tests as they were before': result.old,
    'the script of the agent, without the fix': result['script-without'], 'the script of the agent, with the fix': result['script-with'], 'the script of the agent, with nonsense in the changed files': result['script-nonsense'],
  };
  summary(['| What has run | Result |', '| --- | --- |', ...Object.entries(rows).filter(([, value]) => value).map((row) => `| ${row.join(' | ')} |`)].join('\n'));
}

if (isMain(import.meta)) {
  try { await main(); } catch (error) { fail(error.message); }
}
