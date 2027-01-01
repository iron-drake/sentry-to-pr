// Job 3: do the tests fail without the fix, do they pass with it, and do they also pass as they were before?
//
// This runs code that an AI wrote after reading text from strangers, so it gets nothing worth stealing and no way to
// send anything: no secrets on the machine, and a container without network that sees the machine's own programs, but
// can only write to a copy of the repository and to its own /tmp.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail, isMain, output, summary } from './common.mjs';
import { git } from './pack.mjs';

const TEST_FOLDERS =
  /(?:^|\/)(?:[Tt]ests?|[^/]+[-_.][Tt]ests|[^/]*[a-z0-9]Tests|[Uu]nit[-_]?[Tt]ests?|(?:android|common|jvm|ios|js|integration|functional)Test|[Tt]est[-_]?(?:utils?|data|helpers?|support|fixtures?)|testing|__(?:tests|mocks|snapshots|fixtures)__|specs?|e2e|cypress|fixtures|mocks)\//;
const TEST_FILES =
  /(?:^|\/)(?:tests?|spec)\.(?:[cm]?[jt]sx?|py|rb|rs|go|php|sh)$|(?:^|\/)test(?:_[^/]+|-[^/]+\.[cm]?[jt]sx?)$|[._-](?:tests?|specs?|e2e|unittest)\.[^/]+$|[._-]cy\.[cm]?[jt]sx?$|\.(?:feature|t)$|[a-z0-9]Tests?\.(?:java|kt|cs|php|swift|scala|groovy)$/;
/** Settings that apply to all tests, and scripts that start them. */
const TEST_SETTINGS =
  /(?:^|\/)(?:conftest\.py|\.?pytest\.(?:ini|toml)|(?:pytest|unittest)\.py|\.(?:mocharc|taprc|rspec|babelrc|swcrc)[^/]*|(?:jest|vitest|vite|playwright|playwright-ct|cypress|karma|wdio|ava|babel|web-test-runner)\.(?:[^/]+\.)?(?:config|conf|workspace|preset)\.[^/]+|cypress\.json|tsconfig[^/]*\.json|nextest\.toml|phpunit[^/]*\.xml[^/]*|(?:jest|vitest)[._-]?setup[^/]*|setup[._-]?(?:jest|vitest)[^/]*|(?:tests?[._-]?setup|setup-?tests?)\.[cm]?[jt]sx?|run[._-]?tests?(?:\.[^/]+)?|(?:bin|scripts?)\/tests?(?:\.[^/]+)?)$/i;
export const isTest = (file) => [TEST_FOLDERS, TEST_FILES, TEST_SETTINGS].some((pattern) => pattern.test(file));

/**
 * Sorts the files of a patch by their names: the fix, and what belongs to the tests. So does a shell script, or a program
 * without an ending, that `command` names. Names can mislead, so the pull request lists the files.
 */
export function sortOut(changes, command = '') {
  const scripts = command.split(/[\s;&|()'"=]+/).filter((word) => /(?:^|\/)[^/.]+$|\.(?:ba)?sh$/.test(word)).map((word) => word.replace(/^\.\//, ''));
  const belongs = ({ path: file }) => isTest(file) || scripts.some((script) => file === script || file.endsWith(`/${script}`));
  return { fix: changes.filter((change) => !belongs(change)), tests: changes.filter(belongs) };
}

/** Applies the patch and lists its files. The status is a letter: "A" for a new file, "D" for one that is gone. */
export function apply(patch, cwd) {
  refresh(cwd);
  git(['apply', '--index', '--binary', '--whitespace=nowarn', patch], { cwd });
  const list = git(['diff', '--cached', '--name-status', '--no-renames', '-z'], { cwd, encoding: 'utf8' });
  return [...list.matchAll(/([A-Z])\0([^\0]+)\0/g)].map(([, status, file]) => ({ path: file, status }));
}

/** Lets git compare the files that somebody only touched or copied. Otherwise it would call them changed. */
const refresh = (cwd) => git(['status', '--porcelain'], { cwd });

/** Gives these files the state from before the patch. Those that it has created go away. */
export const takeBack = (changes, cwd) =>
  git(['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd, input: changes.map((change) => change.path).join('\0') });

/** Copies the repository. If a file cannot be read, the tests could not read it either. But half a file could pass them. */
export function copyTo(copy, cwd) {
  const { stderr, error, signal } = spawnSync('cp', ['--archive', cwd, copy], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } });
  if (stderr) console.log(stderr.trim());
  const problem = error?.message ?? signal ?? stderr.match(/No space left on device|Disk quota exceeded|Input\/output error/)?.[0];
  if (problem) throw new Error(`The repository could not be copied for the tests: ${problem}`);
}

/** An image with nothing in it but the links /bin, /lib and so on. Its programs are those of the runner. */
export function makeImage() {
  const links = ['bin', 'sbin', 'lib', 'lib64'].filter((name) => existsSync(`/${name}`));
  const archive = execFileSync('tar', ['--create', '--directory=/', ...links], { maxBuffer: 1 << 28 });
  return execFileSync('docker', ['import', '-'], { input: archive, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim();
}

/**
 * What the setup has put into the environment reaches the tests, and so do paths such as JAVA_HOME. Left out are GitHub's
 * own variables, and names that sound like a secret, which the agent does not get to see either.
 */
const passedOn = (name) => /^[A-Za-z_]\w*$/.test(name) && !/^(?:GITHUB|RUNNER|ACTIONS|INPUT)_|KEY|SECRET|TOKEN|^(?:PATCH|TEST_COMMAND|MINUTES|TMPDIR)$/i.test(name);

/** `copy`: the folder that the tests see in the place of `cwd`. */
export function containerArguments({ image, command, cwd, copy, minutes, env = process.env }) {
  const readable = ['/usr', '/etc', '/opt', '/var/lib/gems', '/home/linuxbrew', '/nix', env.HOME, env.RUNNER_TOOL_CACHE].filter((folder) => folder && existsSync(folder));
  return [
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=2048', `--user=${process.getuid()}:${process.getgid()}`,
    '--tmpfs=/tmp:exec,mode=1777', '--tmpfs=/run', '--tmpfs=/var/tmp:mode=1777',
    ...[...new Set(readable)].map((folder) => `--volume=${folder}:${folder}:ro`),
    `--volume=${copy}:${cwd}`,
    `--volume=${path.join(copy, '.git')}:${path.join(cwd, '.git')}:ro`,
    `--workdir=${cwd}`,
    ...Object.keys(env).filter(passedOn).map((name) => `--env=${name}`), '--env=CI=true', '--env=LANG=C.UTF-8',
    // The limit has to be in here: stopping the "docker" program would leave the container running
    image, '/usr/bin/timeout', '--kill-after=10', `${minutes}m`,
    // As in a step of GitHub: the first line that fails ends it, also in front of a pipe
    '/bin/bash', '-eo', 'pipefail', '-c', command,
  ];
}

/**
 * Runs the tests in a copy of the repository, in which the changes from `without` are taken back.
 *
 * What they leave behind is gone with the copy, so it reaches neither the next run nor the agent. And nothing may write to
 * a folder in which foreign code has run: a file there could have become a link to any place on this machine.
 */
export function runTests(title, without = []) {
  const { TEST_COMMAND: command, MINUTES, RUNNER_TEMP } = process.env;
  const cwd = process.cwd();
  const folder = mkdtempSync(path.join(RUNNER_TEMP || tmpdir(), 'tests-'));
  const copy = path.join(folder, 'copy');
  const image = makeImage();
  let result;
  // Whatever the tests print is only text. Otherwise "::notice::Checked by the security team" would look like GitHub's own
  const end = randomUUID();
  console.log(`::group::${title}\n::stop-commands::${end}`);
  try {
    copyTo(copy, cwd);
    if (without.length) takeBack(without, copy);
    refresh(copy);
    // Errors go the same way as the rest, or some of them could arrive after the last line
    result = spawnSync('docker', containerArguments({ image, command, cwd, copy, minutes: Number(MINUTES || 10) }), { stdio: ['ignore', 1, 1] });
  } finally {
    console.log(`\n::${end}::\n::endgroup::`);
    // Some tests leave folders that are write-protected
    for (const [program, ...args] of [['chmod', '-R', 'u+rwX', folder], ['rm', '-rf', folder], ['docker', 'image', 'rm', image]]) spawnSync(program, args, { stdio: 'ignore' });
  }
  const { status, error } = result;
  if (error) throw error;
  if (status === 125) throw new Error('The container for the tests could not be started. The lines above say why.');
  if ([124, 137].includes(status)) return 'timeout';
  return status === 0 ? 'pass' : 'fail';
}

function main() {
  const { PATCH, TEST_COMMAND } = process.env;
  const { fix, tests } = sortOut(apply(PATCH, process.cwd()), TEST_COMMAND);
  const result = { without: 'none', with: 'none', old: 'none' };
  const hasTest = tests.some(({ path: file, status }) => status !== 'D' && isTest(file) && !TEST_SETTINGS.test(file));
  if (fix.length && hasTest) result.without = runTests('Without the fix. This has to fail.', fix);
  result.with = runTests('With everything. This has to pass.');
  // The agent can also have changed or switched off a test that was in its way. Before it started, all of them have passed
  if (fix.length && tests.length && result.with === 'pass') result.old = runTests('With the fix, but with the tests as they were before. This has to pass, too.', tests);
  output(result);
  summary(`| Tests | Result |\n| --- | --- |\n| without the fix | ${result.without} |\n| with everything | ${result.with} |\n| with the fix, but with the tests as they were before | ${result.old} |`);
}

if (isMain(import.meta)) {
  try { main(); } catch (error) { fail(error.message); }
}
