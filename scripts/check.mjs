// Job "check": do the tests fail without the fix, do they pass with it, and do they also pass as they were before?
//
// There is no secret on this machine but the token for private packages, if there is one. And the tests run in a closed box,
// because an AI that has read text from strangers wrote some of them.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FILES } from './box.mjs';
import { fail, isMain, output, summary } from './common.mjs';
import { git } from './pack.mjs';
import { installWell, readScripts, runTests } from './try.mjs';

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

async function main() {
  const { PATCH, SCRIPTS } = process.env;
  await installWell(SCRIPTS);
  const result = await judge(PATCH, readScripts(SCRIPTS).test);
  output(result);
  summary(`| Tests | Result |\n| --- | --- |\n| without the fix | ${result.without} |\n| with everything | ${result.with} |\n| with the fix, but with the tests as they were before | ${result.old} |`);
}

if (isMain(import.meta)) {
  try { await main(); } catch (error) { fail(error.message); }
}
