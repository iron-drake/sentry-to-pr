// Installs what the application needs and runs its tests, with the two scripts that Codex has written in the job "learn":
//
//   setup.sh   directly on the machine, with network and sudo
//   test.sh    in the closed box, with a copy of what the first one has left
//
// learn.mjs and check.mjs use this, each time on a new machine.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { FILES, inBox, isOurs } from './box.mjs';
import { endSetup, placeOfImages, startForSetup } from './docker.mjs';

const MINUTES = 30; // for setup.sh, also in learn.md
const GROUP = '/sys/fs/cgroup/setup-of-the-tests';

/** Both scripts and what Codex has said about them, as far as that is there. Without tests, `test` is empty. */
export function readScripts(folder) {
  const read = (name) => (existsSync(path.join(folder, name)) ? readFileSync(path.join(folder, name), 'utf8') : '');
  return { setup: read('setup.sh'), test: read('test.sh'), note: read('note.txt') };
}

/**
 * Whatever the setup and the tests print is only text. Otherwise "::notice::Checked by the security team" would look like GitHub's
 * own, and with "::add-mask::pass", GitHub would drop every result that contains this word.
 */
async function onlyText(title, work) {
  const end = randomUUID();
  console.log(`::group::${title}\n::stop-commands::${end}`);
  try { return await work(); } finally { console.log(`\n::${end}::\n::endgroup::`); }
}

/**
 * Runs setup.sh, and throws if it fails. What it puts into the environment reaches nobody. A folder of the repository in the
 * PATH would be a trap: the agent could leave a "git" there, and a later step would start it outside of the sandbox. And what
 * goes on running ends here, because it could watch for changes and run the code of the agent, with a network. Daemons leave
 * the session of a program, but not its group.
 */
export const install = (folder) => onlyText('setup.sh', async () => {
  const script = path.join(folder, 'setup.sh');
  if (!existsSync(script)) return;
  const env = { ...process.env, DOCKER_HOST: startForSetup(), TESTCONTAINERS_RYUK_DISABLED: 'true' };
  for (const name of Object.keys(env)) if (isOurs(name) || /^GITHUB_(?:ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$/.test(name)) delete env[name];
  let code;
  try {
    endGroup(); // of an earlier try that somebody has stopped
    execFileSync('sudo', ['mkdir', GROUP]);
    const setup = spawn('bash', ['-c', `echo $$ | sudo tee ${GROUP}/cgroup.procs > /dev/null && exec timeout --kill-after=10 ${MINUTES}m bash -eo pipefail "$0"`, script], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    code = await new Promise((resolve, reject) => setup.on('error', reject).on('exit', resolve));
  } finally {
    endGroup();
    endSetup();
  }
  // Only there, because on the machine of a person this would also find what that person has written down
  if (process.env.SETUP_TOKEN && process.env.GITHUB_ACTIONS) forget(process.env.SETUP_TOKEN);
  if (code !== 0) throw new Error(code === 124 ? `setup.sh did not end within ${MINUTES} minutes.` : `setup.sh ended with ${code}.`);
});

/** The same for a machine on which nobody is there to repair it. Registries have their moments, and Codex is paid already. */
export const installWell = (folder) =>
  install(folder).catch((error) => {
    console.log(`${error.message} This tries it once more.`);
    return install(folder);
  });

/** Ends everything that setup.sh has started. */
const endGroup = () => execFileSync('sudo', ['timeout', '10', 'bash', '-c', `[ ! -e ${GROUP} ] || echo 1 > ${GROUP}/cgroup.kill; while [ -e ${GROUP} ]; do rmdir ${GROUP} 2> /dev/null || sleep 0.1; done`]);

/**
 * What to look for to find a secret. A key can have several lines. One may be only "{", and the first long one is the same in many
 * keys. So this is the last one of the longest.
 */
export const traceOf = (secret) => secret.split('\n').map((line) => line.trim()).sort((a, b) => a.length - b.length).at(-1);

/** Removes the files in which setup.sh has left the token for private packages, as a login does. The agent could read them. */
function forget(secret) {
  const token = traceOf(secret);
  if (token.length < 10) return;
  // As it is, and as a part of something in base64. There it has three forms, because three letters become four
  const inBase64 = [0, 1, 2].map((before) => Buffer.from(' '.repeat(before) + token).toString('base64').slice(Math.ceil(before * 4 / 3), Math.floor((before + Buffer.byteLength(token)) * 4 / 3)));
  const { stdout } = spawnSync('sudo', ['grep', '--recursive', '--files-with-matches', '--null', '--devices=skip', '--exclude-dir=.codex', '--fixed-strings', '--file=-', process.env.HOME, process.cwd(), '/etc', '/usr/local/etc', ...placeOfImages()], { input: [token, ...inBase64].join('\n'), encoding: 'utf8', maxBuffer: 1 << 26 });
  const files = [...new Set(stdout.split('\0').filter(Boolean))];
  if (!files.length) return;
  execFileSync('sudo', ['xargs', '--null', 'rm', '--force'], { input: files.join('\0') });
  console.log(`setup.sh has left the token for private packages in these files, so they are deleted: ${files.slice(0, 20).join(', ')}`);
}

/**
 * Runs test.sh in the closed box. `changes`: what the box does before that, see patched() in check.mjs. `onOutput`: gets what it
 * prints, in the place of the log.
 */
export async function runTests(test, title, changes, onOutput) {
  const status = await onlyText(title, () => inBox(test, { ...changes, onOutput }));
  if ([124, 137].includes(status)) return 'timeout';
  return status === 0 ? 'pass' : 'fail';
}

/** Whether test.sh is of any use, see prove() in learn.mjs. "builds": it runs no tests, but notices if the application is broken. */
export const canTest = (result) => ['pass', 'builds'].includes(result);

/**
 * Codex writes this line into test.sh if it runs no tests. "# No tests are left out" is something else. Nothing else gives it away: a check of the syntax also fails if the
 * files of the tests are broken, and then the pull request would say that the tests pass.
 */
export const saysNoTests = (test) => /^[ \t]*# no tests\b(?![ \t]+\w)/im.test(test);

/** Whether the application has tests that run here. Otherwise the agent has to show in another way that its fix works. */
export const isTested = (result, test) => canTest(result) && !saysNoTests(test);

/** Files with a program in them, by their names. Elsewhere, two lines of nonsense do not have to break anything. */
export const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|php|phtml|inc|java|kts?|scala|groovy|go|rs|zig|d|cs|fs|vb|swift|dart|elm|exs?|erl|clj|c|cc|cpp|h|hpp|m|mm|lua|p[lm]|r|jl|hs|ml|gd|ps1|sh|cljs|cf[mc])$/i;

/** For a run that has to fail: puts two lines into these files that make no sense in any language, also not in front of "<?php". */
export const broken = (files) => ({
  files: { broken: files.join('\0') },
  first: `xargs --null --arg-file=${FILES}/broken sed -i -e '1i<?php ) broken on purpose (' -e '$a) broken on purpose ('`,
});

const RESULTS = {
  pass: 'It works: test.sh has passed.',
  fail: 'It does not work: test.sh has failed.',
  timeout: 'It does not work: test.sh has not ended in time.',
  setup: 'It does not work: the installation has failed.',
  none: 'The installation has worked. There is no test.sh.',
};

/** Does both, and gives back one of the names above. `start`: how it installs. */
export async function tryScripts(folder, start = installWell) {
  const { test } = readScripts(folder);
  let result = 'none';
  try {
    await start(folder);
    if (test) result = await runTests(test, 'test.sh, in the box');
  } catch (error) {
    console.log(error.message);
    result = 'setup';
  }
  console.log(RESULTS[result]);
  return result;
}
