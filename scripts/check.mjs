// Job 3: does the new test fail without the fix, and does everything pass with it?
//
// This runs code that an AI wrote after reading text from strangers, so it gets nothing worth stealing and no way to
// send anything: no secrets on the machine, and a container without network that sees the machine's own programs, but
// can only write to the repository and to its own /tmp.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, isMain, output, summary } from './common.mjs';
import { git } from './pack.mjs';

const TESTS =
  /(?:^|\/)(?:tests?|__tests__|specs?|testing|e2e|fixtures)\/|(?:^|\/)(?:test_[^/]+|conftest\.py)$|[._-](?:test|spec|cy)\.[^/]+$|[a-z0-9]Tests?\.(?:java|kt|cs|php|swift|scala|groovy)$/;
export const isTest = (file) => TESTS.test(file);

/** Applies the patch and tells which files it changed. All of git's work happens here, before any foreign code runs. */
export function apply(patch, cwd) {
  git(['status', '--porcelain'], { cwd }); // compares files that the setup only touched, or git would call them changed
  git(['apply', '--index', '--binary', '--whitespace=nowarn', patch], { cwd });
  const names = git(['diff', '--cached', '--name-only', '--no-renames', '-z'], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const original = (file) => {
    try { return git(['show', `HEAD:${file}`], { cwd, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  };
  return names.map((file) => {
    const place = path.join(cwd, file);
    return { file, place, test: isTest(file), before: original(file), after: existsSync(place) ? readFileSync(place) : null };
  });
}

/** Puts the files of the fix, but not those of its tests, into the state `before` or `after`. */
export function put(changes, state) {
  for (const change of changes.filter(({ test }) => !test)) {
    if (change[state] === null) rmSync(change.place, { force: true });
    else writeFileSync(change.place, change[state]);
  }
}

const IMAGE = 'sentry-to-pr/this-machine';

/** An image with nothing in it but the links /bin, /lib and so on. Its programs are those of the runner. */
export function makeImage() {
  const links = ['bin', 'sbin', 'lib', 'lib64'].filter((name) => existsSync(`/${name}`));
  const archive = execFileSync('tar', ['--create', '--directory=/', ...links], { maxBuffer: 1 << 28 });
  execFileSync('docker', ['import', '-', IMAGE], { input: archive, stdio: ['pipe', 'ignore', 'inherit'] });
}

/**
 * What the setup has put into the environment reaches the tests, and so do paths such as JAVA_HOME. Left out are GitHub's
 * own variables, and names that sound like a secret, which the agent does not get to see either.
 */
const passedOn = (name) => /^[A-Za-z_]\w*$/.test(name) && !/^(?:GITHUB|RUNNER|ACTIONS|INPUT)_|KEY|SECRET|TOKEN|^(?:PATCH|TEST_COMMAND|MINUTES|TMPDIR)$/i.test(name);

export function containerArguments(command, cwd, minutes, env = process.env) {
  const readable = ['/usr', '/etc', '/opt', '/var/lib/gems', '/home/linuxbrew', '/nix', env.HOME, env.RUNNER_TOOL_CACHE].filter((folder) => folder && existsSync(folder));
  return [
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=2048', `--user=${process.getuid()}:${process.getgid()}`,
    '--tmpfs=/tmp:exec,mode=1777', '--tmpfs=/run', '--tmpfs=/var/tmp:mode=1777',
    ...[...new Set(readable)].map((folder) => `--volume=${folder}:${folder}:ro`),
    `--volume=${cwd}:${cwd}`,
    `--volume=${path.join(cwd, '.git')}:${path.join(cwd, '.git')}:ro`,
    `--workdir=${cwd}`,
    ...Object.keys(env).filter(passedOn).map((name) => `--env=${name}`), '--env=CI=true', '--env=LANG=C.UTF-8',
    // The limit has to be in here: stopping the "docker" program would leave the container running
    IMAGE, '/usr/bin/timeout', '--kill-after=10', `${minutes}m`,
    // As in a step of GitHub: the first line that fails ends it, also in front of a pipe
    '/bin/bash', '-eo', 'pipefail', '-c', command,
  ];
}

function runTests(title, command, cwd, minutes) {
  // Whatever the tests print is only text. Otherwise "::notice::Checked by the security team" would look like GitHub's own
  const end = randomUUID();
  console.log(`::group::${title}\n::stop-commands::${end}`);
  // Errors go the same way as the rest, or some of them could arrive after the last line
  const { status, error } = spawnSync('docker', containerArguments(command, cwd, minutes), { stdio: ['ignore', 1, 1] });
  console.log(`\n::${end}::\n::endgroup::`);
  if (error) throw error;
  if ([125, 126, 127].includes(status)) throw new Error(`The tests could not be started (exit code ${status}). The lines above say why.`);
  if ([124, 137].includes(status)) return 'timeout';
  return status === 0 ? 'pass' : 'fail';
}

function main() {
  const { PATCH, TEST_COMMAND, MINUTES } = process.env;
  const cwd = process.cwd();
  const changes = apply(PATCH, cwd);
  const hasTest = changes.some(({ test, after }) => test && after !== null);
  const hasFix = changes.some(({ test }) => !test);
  makeImage();

  let without = 'none';
  if (hasTest && hasFix) {
    put(changes, 'before');
    without = runTests('With the new test, but without the fix. This has to fail.', TEST_COMMAND, cwd, Number(MINUTES || 10));
    put(changes, 'after');
  }
  const withFix = runTests('With the fix. This has to pass.', TEST_COMMAND, cwd, Number(MINUTES || 10));
  output({ without, with: withFix });
  summary(`| Tests | Result |\n| --- | --- |\n| new test, without the fix | ${without} |\n| all tests, with the fix | ${withFix} |`);
}

if (isMain(import.meta)) {
  try { main(); } catch (error) { fail(error.message); }
}
