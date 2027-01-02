// Job "learn": finds out how to install the application and how to run its tests, and keeps that as two scripts, which
// try.mjs explains. The workflow remembers them for 30 days.
//
// It runs twice, each time on a new machine. If there are scripts already, from an earlier run or from the first time, it only
// tries them. Codex starts if they do not work, or if there are none. It gets a network and every right on the machine for
// that. So it does not get the error: there is no text from strangers in this job.
//
//   node learn.mjs prepare          tries what is there, and writes the prompt and the settings
//   node learn.mjs try              for Codex: tries its scripts as on a new machine, and keeps them if they work
//   node learn.mjs try '<command>'  for Codex: runs only this in the box, with what setup.sh has left the last time
//   node learn.mjs save             leaves the scripts for the next job
//   node learn.mjs prove            for the job "fix": only says whether they work

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inBox } from './box.mjs';
import { isTest, TEST_SETTINGS } from './check.mjs';
import { fail, output, summary } from './common.mjs';
import { git, tokensUsed } from './pack.mjs';
import { bill, show } from './pull-request.mjs';
import { broken, canTest, CODE, install, isTested, readScripts, runTests, saysNoTests, traceOf, tryScripts } from './try.mjs';

const TOOLS = path.join(import.meta.dirname, '..');
const VARIABLES = path.join(TOOLS, 'variables.json');
const [mode, command] = process.argv.slice(2);

// Commands of Codex have other variables than a step: NODE_OPTIONS, with which Node 20 does not start, colours, another PATH.
// So it goes back to those that "prepare" had. Otherwise it would not be the same as later
if (mode === 'try') {
  const { SETUP_TOKEN } = process.env;
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, JSON.parse(readFileSync(VARIABLES, 'utf8')), SETUP_TOKEN && { SETUP_TOKEN });
}

const { HOME, RUNNER_TEMP, SCRIPTS, LOG, SETUP_TOKEN, CODEX, NOTE, MODEL } = process.env;
const WORKED = path.join(RUNNER_TEMP, 'worked');

/**
 * Like tryScripts. But Codex has written test.sh itself, and it knows that 0 means success. So this also looks whether the script
 * fails if the files of the tests are broken. If not, or if it says itself that it runs no tests, it can still be one that builds
 * the application: "builds". Otherwise it is worth nothing: "blind".
 */
async function prove(folder, start) {
  const result = await tryScripts(folder, start);
  if (result !== 'pass') return result;
  const all = git(['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile());
  const [tests, code] = [all.filter((file) => isTest(file) && !TEST_SETTINGS.test(file)), all.filter((file) => !isTest(file) && CODE.test(file))];
  const tested = !saysNoTests(readScripts(folder).test);
  if (!code.length && !(tested && tests.length)) return tested ? result : 'builds'; // there is nothing here that could be broken
  const notices = async (what, files) => files.length > 0 && await runTests(readScripts(folder).test, `With broken files of the ${what}. This has to fail.`, broken(files)) !== 'pass';
  if (tested && await notices('tests', tests)) {
    console.log('With broken files of the tests, test.sh fails, as it should. Both scripts work. But if test.sh runs no tests, and only builds the application or checks its syntax, it has to say so with the line "# no tests". Then try it once more, because only the last version that has passed counts.');
    return 'pass';
  }
  if (await notices('application', code)) {
    console.log(tested
      ? 'With broken files of the application, test.sh fails, but it uses no file of the tests. So it only seems to build the application. If there are no tests for it, also none inside of the source files, test.sh has to say so with the line "# no tests". Then try it once more, because only the last version that has passed counts.'
      : 'With broken files of the application, test.sh fails, as it should. Both scripts work.');
    return 'builds';
  }
  console.log('It does not work: test.sh would not notice any mistake.');
  return 'blind';
}

async function prepare() {
  mkdirSync(SCRIPTS, { recursive: true });
  const scripts = readScripts(SCRIPTS);
  const isNew = !scripts.setup && !scripts.test;
  const result = isNew ? '' : await prove(SCRIPTS);
  if (canTest(result) || result === 'none') {
    output({ works: true });
    return summary('### The scripts work on a new machine');
  }

  const { name, platform } = JSON.parse(readFileSync(path.join(TOOLS, 'project.json'), 'utf8'));
  const values = {
    name, platform,
    earlier: isNew ? '' : `\nThere are scripts in that folder already. They have just failed on this new machine, and their output is in \`${LOG}\`. Find the reason and repair that part. Do not write everything anew. If tests fail only because somebody has just broken the project itself, leave the scripts as they are and say so. Every run tries them again.\n`,
    folder: SCRIPTS,
    try: `node ${import.meta.filename} try`,
  };
  writeFileSync(path.join(RUNNER_TEMP, 'learn.md'), readFileSync(path.join(TOOLS, 'learn.md'), 'utf8').replace(/{{(\w+)}}/g, (_, key) => values[key]));
  const { SETUP_TOKEN: _, ...variables } = process.env;
  writeFileSync(VARIABLES, JSON.stringify(variables));
  const settings = path.join(HOME, '.codex');
  mkdirSync(path.join(settings, 'rules'), { recursive: true });
  copyFileSync(path.join(TOOLS, 'learn.toml'), path.join(settings, 'config.toml'));
  // Without these, Codex refuses "rm -rf node_modules", although it may do everything. Lines that it cannot take apart, for
  // example because of a variable, are commands for bash
  writeFileSync(path.join(settings, 'rules', 'default.rules'), ['rm', 'sudo', 'bash', '/bin/bash'].map((program) => `prefix_rule(pattern = ["${program}"], decision = "allow")\n`).join(''));
  return undefined;
}

async function tryIt() {
  if (command) return inBox(command);
  // What somebody has changed or created here by hand, such as a file ".env", is missing on the next machine
  execFileSync('git', ['checkout', '--quiet', '--force', 'HEAD', '--', '.'], { stdio: 'inherit' });
  execFileSync('sudo', ['git', '-c', 'safe.directory=*', 'clean', '--quiet', '-ffdx'], { stdio: 'inherit' });
  // Only these two are there later. And Codex could change them while this runs, so it takes a copy
  for (const name of readdirSync(SCRIPTS)) if (!['setup.sh', 'test.sh', 'note.txt'].includes(name)) rmSync(path.join(SCRIPTS, name), { recursive: true });
  const scripts = path.join(RUNNER_TEMP, 'these');
  rmSync(scripts, { recursive: true, force: true });
  cpSync(SCRIPTS, scripts, { recursive: true });
  const works = canTest(await prove(scripts, install));
  if (!works) return 1;
  rmSync(WORKED, { recursive: true, force: true });
  cpSync(scripts, WORKED, { recursive: true });
  return 0;
}

function save() {
  const tokens = tokensUsed(path.join(HOME, '.codex'));
  const paid = CODEX === 'success' || tokens !== null;
  output({ paid });
  if (!paid) throw new Error('Codex could not begin. The step before says why, for example because the key has reached its limit. So the next job could not begin either.');
  // The last version that has passed, or else what there is. Then the next time begins with that
  const works = existsSync(WORKED);
  const { setup, test } = readScripts(works ? WORKED : SCRIPTS);
  const note = (NOTE ?? '').trim().slice(0, 2000) || readScripts(SCRIPTS).note;
  if (SETUP_TOKEN && [setup, test, note].some((text) => text.includes(traceOf(SETUP_TOKEN)))) throw new Error('Codex has written down the token for private packages, so its scripts are not used.');
  // An application without tests has an empty test.sh. That is not the same as a Codex that was stopped before it came to that
  const scripts = { setup, test: test || (CODEX === 'success' ? '' : 'echo "Codex has not finished this script."; exit 1\n'), note };
  const title = works ? `### Codex has found ${isTested('pass', test) ? 'out how the tests run' : 'no tests, but a way to check the application'}` : scripts.test ? '### Codex did not get the tests to pass' : '### Codex has found no tests';
  summary([title, show(scripts), bill({ model: MODEL, tokens })].join('\n\n'));
  if (!setup && !test) return;
  // Always all three, because they replace older ones, and nothing else that lies there
  rmSync(SCRIPTS, { recursive: true });
  mkdirSync(SCRIPTS);
  for (const [name, text] of Object.entries({ 'setup.sh': scripts.setup, 'test.sh': scripts.test, 'note.txt': note })) writeFileSync(path.join(SCRIPTS, name), text);
  output({ saved: true });
}

try { process.exitCode = await { prepare, try: tryIt, save, prove: async () => output({ tests: await prove(SCRIPTS) }) }[mode](); } catch (error) { fail(error.message); }
