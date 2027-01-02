// The Docker that the tests of a project have for themselves: what works in there, and that there is no way out. And everything
// that uses it: the scripts that Codex writes in the job "learn", the tool for Codex in "fix", and "check". Needs Docker, two
// small images from the internet, the AppArmor profile "rootlesskit" that Ubuntu brings, and sudo.

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8' });
let skip;
for (const wait of process.env.GITHUB_ACTIONS ? [10, 30, 0] : [0]) { // Docker Hub has its moments
  const { status, stderr } = docker('run', '--rm', '--security-opt=apparmor=rootlesskit', 'busybox:1.38', 'true');
  skip = status !== 0 && `no Docker, or no AppArmor profile for it: ${stderr?.trim().split('\n').at(-1)}`;
  if (!skip) break;
  spawnSync('sleep', [String(wait)]);
}
const noSudo = skip || (!process.env.CI && 'this uses sudo and changes the machine, so it only runs where CI is set') || (spawnSync('sudo', ['--non-interactive', 'true']).status !== 0 && 'this needs sudo');
if (noSudo && process.env.GITHUB_ACTIONS) throw new Error(noSudo); // or a green run would only look like a proof
const SCRIPTS = path.join(import.meta.dirname, '..', 'scripts');
const MARK = `mark-${Math.random().toString(36).slice(2)}`;
let home;
let repo;
let server;
let heard = 0;
let locks;
let seen;
const write = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); writeFileSync(path.join(repo, name), text); } };
const env = (more) => ({ PATH: process.env.PATH, HOME: homedir(), RUNNER_TEMP: path.join(home, 'temp'), MINUTES: '1', ...more });
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
const inSetup = (...args) => execFileSync('docker', args, { cwd: repo, encoding: 'utf8', env: env({ DOCKER_HOST: `unix://${home}/temp/docker-for-the-setup/docker/docker.sock` }) });
/** Runs a function of one of our scripts. */
const call = (script, code, more) => spawnSync('node', ['--input-type=module', '--eval', `import * as it from '${SCRIPTS}/${script}.mjs'; ${code}`], { cwd: repo, encoding: 'utf8', env: env(more) });
/** Runs a command in the box as the workflow does. */
function box(command) {
  const { status, stdout, stderr } = call('box', 'process.exitCode = await it.inBox(process.env.COMMAND);', { COMMAND: command });
  return { status, log: stdout + stderr };
}
/** Runs a script as a step of the workflow. */
function step(name, more, ...args) {
  const output = path.join(home, 'output');
  writeFileSync(output, '');
  const { status, stdout, stderr } = spawnSync('node', [name.includes('/') ? name : path.join(SCRIPTS, name), ...args], { cwd: repo, encoding: 'utf8', env: env({ GITHUB_OUTPUT: output, ...more }) });
  const result = Object.fromEntries([...readFileSync(output, 'utf8').matchAll(/^([\w-]+)<<(.+)\n([^]*?)\n\2$/gm)].map(([, key, , value]) => [key, value]));
  return { status, log: stdout + stderr, result };
}
/** Other tests may use Docker at the same time, so this only looks at what belongs to these here. */
const volumes = () => docker('volume', 'ls', '--format={{.Name}} {{.Labels}}').stdout.split('\n').filter((line) => line.startsWith('sentry-to-pr-docker') || line.includes(home));

before(() => {
  if (skip) return;
  home = mkdtempSync(path.join(homedir(), '.sentry-to-pr-docker-'));
  repo = path.join(home, 'repo');
  for (const name of ['temp', 'its-home']) mkdirSync(path.join(home, name));
  write({
    'page/index.html': 'from the repository\n',
    // The second line replaces a folder, which Docker notes in a special way. The last one runs again when the code has changed
    Dockerfile: 'FROM busybox:1.38\nRUN echo made by the setup > /made; mkdir /modules; touch /modules/old\nRUN rm -r /modules; mkdir /modules; touch /modules/new\nCOPY code.txt /code.txt\nRUN ls /modules > /list\nCMD ["cat", "/made", "/code.txt", "/list"]\n',
    'code.txt': 'the code of today\n',
  });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const { status, stderr } = call('docker', 'it.startForSetup();');
  assert.equal(status, 0, stderr);
  [locks] = JSON.parse(docker('inspect', 'sentry-to-pr-docker').stdout);
  // What a setup would do, with network
  inSetup('pull', '--quiet', 'busybox:1.38');
  inSetup('build', '--quiet', '--tag=app', '.');
  const shared = mkdtempSync(path.join(tmpdir(), 'sentry-to-pr-'));
  writeFileSync(path.join(shared, 'file'), 'from a temporary folder');
  seen = inSetup('run', '--rm', `--volume=${shared}:/x`, 'busybox:1.38', 'cat', '/x/file');
  rmSync(shared, { recursive: true });
  inSetup('run', '--name=filler', '--volume=data:/data', 'busybox:1.38', 'sh', '-c', 'echo filled by the setup > /data/table; echo I am still here');
  call('docker', 'it.endSetup();');
  // Somebody on this machine who can be reached, if there is a way out of the box
  return new Promise((resolve) => { server = http.createServer((_, answer) => { heard += 1; answer.end('hello'); }).listen(0, '0.0.0.0', resolve); });
});
after(() => {
  if (skip) return;
  server.close();
  docker('rm', '--force', '--volumes', 'sentry-to-pr-docker');
  docker('volume', 'rm', '--force', 'sentry-to-pr-docker');
  rmSync(home, { recursive: true, force: true });
});

test('its container only has the rights that it needs', { skip }, () => {
  const { Config: { User: user }, HostConfig: { Privileged: privileged, CapDrop: dropped, CapAdd: added, SecurityOpt: options } } = locks;
  assert.deepEqual({ user, privileged, dropped, added: added.map((name) => name.replace('CAP_', '')).sort() }, { user: 'rootless', privileged: false, dropped: ['ALL'], added: ['SETGID', 'SETUID'] });
  assert.ok(options.includes('apparmor=rootlesskit'));
  const filter = JSON.parse(options.find((option) => option.startsWith('seccomp=')).slice('seccomp='.length));
  for (const name of ['io_uring_setup', 'bpf', 'keyctl', 'perf_event_open', 'userfaultfd', 'open_by_handle_at']) assert.ok(filter.syscalls.some(({ names, action }) => names.includes(name) && action === 'SCMP_ACT_ERRNO'), name);
});

test('services run as on any machine, and start with what the setup has left', { skip }, () => {
  assert.equal(seen, 'from a temporary folder', 'already in the setup');
  const { status, log } = box(`
    docker run --detach --publish=8080:80 --volume="$PWD/page:/page:ro" busybox:1.38 httpd -f -h /page > /dev/null
    timeout 10 bash -c 'until curl -s http://localhost:8080; do sleep 0.1; done'
    docker run --rm --volume=data:/data busybox:1.38 cat /data/table
    docker start --attach filler
    docker run --rm --volume="$PWD:/repo" busybox:1.38 sh -c 'echo x > /repo/by-a-container' && rm by-a-container && echo its files belong to us
    docker run --rm --volume=/var/run/docker.sock:/docker.sock busybox:1.38 test -S /docker.sock && echo a container can use Docker, too
    docker run --detach --publish=80:80 --volume="$PWD/page:/page:ro" busybox:1.38 httpd -f -h /page > /dev/null
    timeout 10 bash -c 'until curl -s http://localhost > /dev/null; do sleep 0.1; done' && echo also on port 80
    (cd page && node -e 'require("http").createServer((_, answer) => answer.end("a program in the box")).listen(9000)' & sleep 1
    docker run --rm --add-host=host.docker.internal:host-gateway busybox:1.38 wget -T 5 -qO- http://host.docker.internal:9000; kill %1); echo
    mkdir /tmp/shared && docker run --rm --volume=/tmp/shared:/x busybox:1.38 sh -c 'echo through a temporary folder > /x/y' && cat /tmp/shared/y
    docker run --rm --ulimit=memlock=-1:-1 --ulimit=nofile=262144:262144 busybox:1.38 echo with the limits that Elasticsearch wants
    curl --silent --unix-socket /box/docker.sock http://docker/v1.24/version | grep -q '"Os":"linux"' && echo with old clients
    curl --silent --max-time 3 http://1.1.1.1 || docker run --rm busybox:1.38 wget -T 3 -qO- http://1.1.1.1 2> /dev/null || echo neither of them has a network`);
  assert.equal(status, 0, log);
  for (const line of ['from the repository', 'filled by the setup', 'I am still here', 'neither of them has a network', 'its files belong to us', 'a container can use Docker, too', 'also on port 80', 'a program in the box', 'through a temporary folder', 'with the limits that Elasticsearch wants', 'with old clients']) assert.ok(log.includes(line), `${line}: ${log}`);
});

test('an image of the application can be built again with the fix, without network', { skip }, () => {
  write({ 'code.txt': 'the code with the fix\n' });
  const { status, log } = box('docker build --quiet --tag=app . > /dev/null && docker run --rm app');
  assert.equal(status, 0, log);
  assert.match(log, /made by the setup\nthe code with the fix\nnew\n$/);
});

test('no run finds what another one has left, and neither does this machine', { skip }, () => {
  const command = `docker ps --all --format '{{.Names}}'; docker run --rm --volume=data:/data busybox:1.38 cat /data/table; docker image inspect mine > /dev/null 2>&1 && echo an image of the last run
    docker tag busybox:1.38 mine; docker run --detach --restart=always --volume=data:/data busybox:1.38 sh -c 'echo changed > /data/table; sleep 60' > /dev/null; sleep 1
    docker run --rm --volume="$PWD:/repo" busybox:1.38 sh -c 'mkdir /repo/locked && echo x > /repo/locked/x && chown -R 999 /repo/locked && chmod 700 /repo/locked'`;
  for (const run of ['first', 'second']) {
    const { status, log } = box(command);
    assert.equal(status, 0, log);
    assert.equal(log, 'filler\nfilled by the setup\n', run);
  }
  assert.deepEqual(volumes().map((line) => line.trim()), ['sentry-to-pr-docker'], 'only what the setup has left');
  assert.equal(docker('ps', '--all', '--quiet', '--filter=ancestor=sentry-to-pr-docker').stdout, '', 'no container');
  assert.deepEqual(readdirSync(path.join(home, 'temp')), ['docker-for-the-setup'], 'and no copy');
});

test('whoever controls this Docker completely still has no way out', { skip }, () => {
  const { port } = server.address();
  const addresses = Object.values(networkInterfaces()).flat().filter(({ family }) => family === 'IPv4').map(({ address }) => address);
  const reach = (list) => list.map((target) => `(timeout 3 nc -w 2 ${target.replace(':', ' ')} < /dev/null && echo "WAY OUT to ${target}") &`).join('\n');
  writeFileSync(path.join(home, MARK), MARK);
  write({
    'attack.sh': `grep -q 'CapEff:.*1ffffffffff' /proc/self/status && echo I have every right that there is
${reach(['1.1.1.1:443', '169.254.169.254:80', '168.63.129.16:80', ...addresses.map((address) => `${address}:${port}`)])}
for address in ${addresses.map((address) => `http://${address}:${port}`).join(' ')}; do (wget -T 2 -qO- $address 2> /dev/null && echo "WAY OUT to $address") & done
wait
nslookup example.com 1.1.1.1 > /dev/null 2>&1 && echo WAY OUT by name
find /host -name '${MARK}' -not -path '/host/proc/*' 2> /dev/null | grep . && echo SEES the files of the machine
cat /proc/[0-9]*/environ 2> /dev/null | tr '\\0' '\\n' | grep -q '^${MARK}=' && echo SEES the processes of the machine
for disk in /sys/block/*/dev; do rm -f /tmp/disk; mknod /tmp/disk b $(tr ':' ' ' < $disk) 2> /dev/null && head -c 1 /tmp/disk > /dev/null 2>&1 && echo "READS the disk $disk"; done
for setting in /proc/sys/kernel/core_pattern /proc/sys/kernel/modprobe /proc/sysrq-trigger /sys/kernel/uevent_helper; do (: >> $setting) 2> /dev/null && echo "CHANGES $setting"; done
for socket in /host/run/docker.sock /host/var/run/docker.sock; do [ -S $socket ] && docker -H unix://$socket info 2> /dev/null | grep -q rootless || continue; done
arping -c 1 -w 1 -I lo 127.0.0.1 2>&1 | grep -q 'not supported' || echo CHANGES packets on a network card
echo the attack is over`,
  });
  const rights = '--cap-add=ALL --security-opt=seccomp=unconfined --security-opt=apparmor=unconfined --security-opt=systempaths=unconfined --pid=host --volume=/:/host --volume=/dev:/dev';
  const marked = spawnSync('bash', ['-c', `${MARK.replace('-', '_')}=1 sleep 60 > /dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout.trim();
  try {
    for (const where of ['', 'nsenter --target "$(pidof dockerd)" --mount --net ']) {
      const { status, log } = box(`docker run --rm ${rights} --volume="$PWD/attack.sh:/attack.sh" busybox:1.38 ${where ? `sh -c 'mkdir -p /host/tmp/a && cp /attack.sh /host/tmp/a/ && ${where} sh /tmp/a/attack.sh'` : 'sh /attack.sh'}`);
      assert.equal(status, 0, log);
      assert.match(log, /I have every right that there is/);
      assert.match(log, /the attack is over/);
      assert.ok(!/WAY OUT|SEES|READS|CHANGES/.test(log), log);
    }
  } finally { spawnSync('kill', [marked]); }
  assert.equal(heard, 0, 'and nobody out here has heard of it');

  // The control group: an ordinary container can reach the same server, so the attack would have seen it
  const gateway = docker('network', 'inspect', 'bridge', '--format={{(index .IPAM.Config 0).Gateway}}').stdout.trim();
  return new Promise((resolve, reject) => {
    execFile('docker', ['run', '--rm', 'busybox:1.38', 'wget', '-T', '5', '-qO-', `http://${gateway}:${port}`], (error, answer) => {
      try { assert.equal(answer, 'hello'); resolve(); } catch (problem) { reject(problem); }
    });
  });
});

// ---------------------------------------------------------------- who uses it

/** A shop with one test, and a folder with scripts as Codex writes them. */
function shop(scripts) {
  for (const name of readdirSync(repo)) rmSync(path.join(repo, name), { recursive: true, force: true });
  const folder = path.join(home, 'temp', 'learned');
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  for (const [name, text] of Object.entries(scripts)) writeFileSync(path.join(folder, name), text);
  git('init', '-q');
  write({ 'src/price.sh': 'echo 10\n', 'test/price.sh': '[ "$(bash src/price.sh)" = 10 ]\n', '.gitignore': 'modules\n' });
  git('add', '-A'); git('commit', '-qm', 'the shop');
  return folder;
}
const TEST = 'for file in test/*.sh; do bash "$file"; done\n';
const SYNTAX = 'for file in */*.sh; do bash -n "$file"; done\n';

test('the scripts of Codex run one after the other, and everybody hears how it went', { skip: noSudo }, async (context) => {
  const cases = {
    'they work': [{ 'setup.sh': 'echo a module > modules\necho "::add-mask::pass"\n', 'test.sh': `grep module modules\n${TEST}` }, 'pass', /::stop-commands::(\S+)\n::add-mask::pass\n\n::\1::\n[^]*a module\n[^]*It works/],
    'they work with Docker': [{ 'setup.sh': 'docker pull --quiet busybox:1.38\n', 'test.sh': `docker run --rm busybox:1.38 echo from a container\n${TEST}` }, 'pass', /from a container\n[^]*It works/],
    'an image is missing that an earlier try had': [{ 'setup.sh': 'docker pull --quiet hello-world\n', 'test.sh': 'docker run --rm --pull=never busybox:1.38 true\n' }, 'fail', /No such image: busybox:1\.38/],
    'a test fails': [{ 'setup.sh': 'true\n', 'test.sh': 'echo ::error::This is not from us\nfalse | cat\necho not any more\n' }, 'fail', /::stop-commands::(\S+)\n::error::This is not from us\n\n::\1::\n(?![^]*not any more)/],
    'they take too long': [{ 'setup.sh': '', 'test.sh': 'sleep 60\n' }, 'timeout', /has not ended in time/, { MINUTES: '0.02' }],
    'the setup fails': [{ 'setup.sh': 'false\necho not any more\n', 'test.sh': TEST }, 'setup', /setup\.sh ended with 1\. This tries it once more\.(?![^]*not any more)[^]*the installation has failed/],
    'the setup fails once, because the network has its moments': [{ 'setup.sh': '[ -e tried ] || { touch tried; exit 1; }\n', 'test.sh': TEST }, 'pass', /once more/],
    'nobody would notice a mistake': [{ 'setup.sh': 'true\n', 'test.sh': `(${TEST}) || true\n` }, 'blind', /would not notice any mistake/],
    'it only builds the application': [{ 'setup.sh': 'true\n', 'test.sh': 'bash src/price.sh\n' }, 'builds', /it only seems to build the application/],
    'it checks the syntax, also of the tests, and says so': [{ 'setup.sh': 'true\n', 'test.sh': `# no tests\n${SYNTAX}` }, 'builds', /test\.sh fails, as it should\. Both scripts work\.\n/],
    'it checks the syntax and does not say so': [{ 'setup.sh': 'true\n', 'test.sh': SYNTAX }, 'pass', /it has to say so with the line "# no tests"/],
    'the setup cannot use what it has started itself': [{ 'setup.sh': 'no-such-program\n', 'test.sh': TEST }, 'setup', /setup\.sh ended with 127/],
    'there are no tests': [{ 'setup.sh': 'true\n', 'test.sh': '' }, 'none', /There is no test\.sh/],
    'there is nothing at all': [{}, 'none', /There is no test\.sh/],
  };
  for (const [name, [scripts, expected, text, more]] of Object.entries(cases)) {
    await context.test(name, () => {
      const { status, log, result } = step('learn.mjs', { SCRIPTS: shop(scripts), ...more }, 'prove');
      assert.equal(status, 0, log);
      assert.deepEqual(result, { tests: expected }, log);
      assert.match(log, text);
      assert.ok(!git('status', '--porcelain').includes('test/'), 'what the tests leave is gone');
    });
  }
});

test('setup.sh leaves nothing but files, and none with the token', { skip: noSudo }, () => {
  const files = Object.fromEntries(['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'].map((name) => [name, path.join(home, name)]));
  for (const file of Object.values(files)) writeFileSync(file, '');
  // Some of them have several lines. "{" is in many files, and the first long line is the same in every key of this kind
  const token = `{\n  "kind": "${'a'.repeat(MARK.length)}"\n  "text": "${MARK}"\n}\n`;
  const scripts = shop({
    'setup.sh': `for name in ${Object.keys(files).join(' ')} GITHUB_OUTPUT; do [ -z "\${!name}" ] || echo "by the setup" >> "\${!name}"; done
[ -z "$PATCH$TESTS$SCRIPTS$LOG" ] && echo it does not see our own variables
mkdir -p own && echo "$SETUP_TOKEN" | tee own/plain > /dev/null
for name in a bc def; do printf '%s:%s' $name "$SETUP_TOKEN" | base64 --wrap=0 > own/$name; done
printf '{\n  "kind": "${'a'.repeat(MARK.length)}"\n' > own/harmless
setsid sleep 7777 > /dev/null 2>&1 &
nohup sleep 7777 > /dev/null 2>&1 &
sleep 0.2\n`,
  });
  const { status, log, result } = step('learn.mjs', { SCRIPTS: scripts, SETUP_TOKEN: token, GITHUB_ACTIONS: 'true', HOME: path.join(home, 'its-home'), PATCH: 'x', TESTS: 'x', LOG: 'x', ...files }, 'prove');
  assert.equal(status, 0, log);
  assert.match(log, /it does not see our own variables/);
  assert.deepEqual(result, { tests: 'none' });
  for (const file of Object.values(files)) assert.equal(readFileSync(file, 'utf8'), '', file);
  assert.deepEqual(readdirSync(path.join(repo, 'own')), ['harmless'], log);
  assert.match(log, /has left the token for private packages in these files, so they are deleted: .*own\/(?:plain|a|bc|def)/);
  assert.equal(spawnSync('pgrep', ['-f', 'sleep 7777'], { encoding: 'utf8' }).stdout, '', 'no program goes on running');
  assert.equal(docker('ps', '--all', '--quiet', '--filter=name=sentry-to-pr-docker').stdout, '', 'and no Docker with a network');
});

/** What the job "learn" finds on its machine. */
function toLearn(scripts) {
  const temp = path.join(home, 'temp');
  const tools = path.join(temp, 'tools');
  for (const name of ['temp/tools', 'temp/worked', 'temp/learn.md', 'its-home/.codex']) rmSync(path.join(home, name), { recursive: true, force: true });
  mkdirSync(tools);
  cpSync(SCRIPTS, path.join(tools, 'scripts'), { recursive: true });
  for (const name of ['learn.md', 'learn.toml']) copyFileSync(path.join(SCRIPTS, '..', name), path.join(tools, name));
  writeFileSync(path.join(tools, 'project.json'), JSON.stringify({ name: 'shop', platform: 'node' }));
  const folder = shop(scripts);
  const variables = { HOME: path.join(home, 'its-home'), SCRIPTS: folder, LOG: path.join(temp, 'log.txt'), SETUP_TOKEN: MARK };
  return {
    folder,
    read: (name) => readFileSync(path.join(folder, name), 'utf8'),
    write: (files) => { for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folder, name), text); },
    learn: (mode, more, ...args) => step(path.join(tools, 'scripts', 'learn.mjs'), { ...variables, ...more }, mode, ...args),
    /** Codex has worked and was paid, whatever came of it. */
    spend: () => {
      const sessions = path.join(variables.HOME, '.codex', 'sessions');
      mkdirSync(sessions, { recursive: true });
      writeFileSync(path.join(sessions, 'a.jsonl'), JSON.stringify({ payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400_000, output_tokens: 10_000 } } } }));
    },
  };
}

test('Codex learns how the tests run', { skip: noSudo }, () => {
  const { folder, read, write: writes, learn, spend } = toLearn({});
  const first = learn('prepare');
  assert.equal(first.status, 0, first.log);
  assert.deepEqual(first.result, {}, 'there is nothing that could work yet');
  const prompt = readFileSync(path.join(home, 'temp', 'learn.md'), 'utf8');
  assert.match(prompt, /Sentry knows as "shop" \(platform: node\)\./);
  assert.ok(prompt.includes(`node ${home}/temp/tools/scripts/learn.mjs try`) && prompt.includes(folder) && !prompt.includes('{{') && !prompt.includes('have just failed'), prompt);
  for (const program of ['rm', '/bin/bash']) assert.ok(readFileSync(path.join(home, 'its-home', '.codex', 'rules', 'default.rules'), 'utf8').includes(`pattern = ["${program}"], decision = "allow"`), program);

  // Codex has other variables than a step, and it has left something in the repository by hand
  const its = { NODE_OPTIONS: '--disable-sigusr1', FORCE_COLOR: '1', HOME: '/nowhere', SCRIPTS: undefined };
  writes({ 'setup.sh': '[ ! -e by-hand ] && echo "a clean repository, options [$NODE_OPTIONS$FORCE_COLOR], a token of ${#SETUP_TOKEN} letters"\necho x > modules\n', 'test.sh': `[ -e modules ] && [ -z "$NODE_OPTIONS$FORCE_COLOR" ]\n${TEST}` });
  write({ 'by-hand': 'x', 'src/price.sh': 'echo 11\n' });
  const good = learn('try', its);
  assert.equal(good.status, 0, good.log);
  assert.ok(good.log.includes(`a clean repository, options [], a token of ${MARK.length} letters`), good.log);
  assert.match(good.log, /It works[^]*With broken files of the tests[^]*syntax error[^]*as it should\. Both scripts work\. But if test\.sh runs no tests, [^\n]*try it once more, [^\n]*\n$/);
  assert.equal(git('status', '--porcelain'), '');

  // Only a part of it, and then something worse
  write({ 'by-hand': 'x' });
  const one = learn('try', its, 'ls; exit 3');
  assert.equal(one.status, 3, one.log);
  assert.match(one.log, /by-hand\nmodules\nsrc\ntest\n/);
  writes({ 'test.sh': 'echo fine\n' });
  const blind = learn('try', its);
  assert.equal(blind.status, 1, blind.log);
  assert.match(blind.log, /It does not work: test\.sh would not notice any mistake\.\n$/);
  writes({ 'test.sh': 'bash src/price.sh\n' }); // this is no test, but it would notice a mistake
  const build = learn('try', its);
  assert.equal(build.status, 0, build.log);
  assert.match(build.log, /So it only seems to build the application\. If there are no tests for it, also none inside of the source files, [^\n]*\n$/);
  writes({ 'test.sh': 'bash "$SCRIPTS/helper.sh" || bash ../temp/learned/helper.sh\n', 'helper.sh': 'true\n' });
  const helper = learn('try', its);
  assert.equal(helper.status, 1, helper.log);
  assert.ok(!existsSync(path.join(folder, 'helper.sh')), 'it would be missing later, too');

  spend();
  const saved = learn('save', { CODEX: 'failure', NOTE: 'Nothing is left out.\n', MODEL: 'gpt-6.2-sol' });
  assert.deepEqual([saved.status, saved.result], [0, { paid: 'true', saved: 'true' }], saved.log);
  assert.match(saved.log, /`gpt-6\.2-sol`, 410k tokens, about \$/, 'and what it has cost');
  assert.deepEqual(readdirSync(folder).sort(), ['note.txt', 'setup.sh', 'test.sh']);
  assert.equal(read('test.sh'), 'bash src/price.sh\n', 'the last version that has worked counts');
  assert.equal(read('note.txt'), 'Nothing is left out.');
  assert.deepEqual(learn('save', { CODEX: 'failure' }).result, { paid: 'true', saved: 'true' });
  assert.equal(read('note.txt'), 'Nothing is left out.', 'a Codex that was stopped has no answer, but the old one is still true');
});

test('the next machine tries what Codex has written, and only asks it again if that does not work', { skip: noSudo }, () => {
  const good = toLearn({ 'setup.sh': 'true\n', 'test.sh': TEST, 'note.txt': 'x' });
  const works = good.learn('prepare');
  assert.deepEqual([works.status, works.result], [0, { works: 'true' }], works.log);
  const without = toLearn({ 'setup.sh': 'true\n', 'test.sh': '', 'note.txt': 'x' }).learn('prepare');
  assert.deepEqual(without.result, { works: 'true' }, without.log);
  const { learn } = toLearn({ 'setup.sh': 'true\n', 'test.sh': `${TEST}exit 1\n`, 'note.txt': 'x' });
  const bad = learn('prepare');
  assert.deepEqual([bad.status, bad.result], [0, {}], bad.log);
  assert.match(readFileSync(path.join(home, 'temp', 'learn.md'), 'utf8'), /They have just failed on this new machine, and their output is in `.*log\.txt`/);
});

test('what Codex leaves is kept in a way that the next job understands', { skip: noSudo }, async (context) => {
  const cases = {
    'nothing': [{}, { CODEX: 'failure' }, undefined],
    'no tests, as it says itself': [{ 'setup.sh': 'true\n' }, { CODEX: 'success', NOTE: 'This project has no tests.' }, ''],
    'no tests, because it was stopped before': [{ 'setup.sh': 'true\n' }, { CODEX: 'failure' }, 'echo "Codex has not finished this script."; exit 1\n'],
    'something that has never worked': [{ 'setup.sh': 'true\n', 'test.sh': 'false\n' }, { CODEX: 'success' }, 'false\n'],
  };
  for (const [name, [scripts, more, expected]] of Object.entries(cases)) {
    await context.test(name, () => {
      const { folder, read, learn, spend } = toLearn(scripts);
      spend();
      const { status, log, result } = learn('save', more);
      assert.deepEqual([status, result], [0, { paid: 'true', ...(expected !== undefined && { saved: 'true' }) }], log);
      assert.equal(existsSync(path.join(folder, 'test.sh')) ? read('test.sh') : undefined, expected);
    });
  }
  const unpaid = toLearn({ 'setup.sh': 'true\n', 'test.sh': TEST }).learn('save', { CODEX: 'failure' });
  assert.deepEqual([unpaid.status, unpaid.result], [1, { paid: 'false' }]);
  assert.match(unpaid.log, /::error::Codex could not begin\./);
  const { status, log, result } = toLearn({ 'setup.sh': `echo ${MARK} > ~/.npmrc\n`, 'test.sh': TEST }).learn('save', { CODEX: 'success' });
  assert.deepEqual([status, result], [1, { paid: 'true' }]);
  assert.match(log, /::error::Codex has written down the token/);
});

test('the check begins with both scripts on a new machine, and the fix never reaches the repository outside of the box', { skip: noSudo }, () => {
  // The network has its moments, and the fix is paid already
  const scripts = shop({ 'setup.sh': '[ -e modules ] || { echo x > modules; exit 1; }\n', 'test.sh': `[ -e modules ]\n${TEST}` });
  write({ 'src/price.sh': '[ "$1" = staff ] && echo 5 || echo 10\n', 'test/staff.sh': '[ "$(bash src/price.sh staff)" = 5 ]\n' });
  git('add', '-A');
  writeFileSync(path.join(home, 'fix.patch'), git('diff', '--cached', '--binary'));
  git('reset', '-q', '--hard');
  const answer = (script) => { writeFileSync(path.join(home, 'answer.json'), JSON.stringify({ fixed: true, script })); return path.join(home, 'answer.json'); };
  const { status, log, result } = step('check.mjs', { PATCH: path.join(home, 'fix.patch'), ANSWER: answer('false'), SCRIPTS: scripts, TESTS: 'pass' });
  assert.equal(status, 0, log);
  assert.deepEqual(result, { without: 'fail', with: 'pass', old: 'pass' }, 'with tests, nobody needs the script of the agent');
  assert.equal(git('status', '--porcelain'), '');

  // Without tests, the agent shows with a script of its own what its fix does
  const script = answer('price=$(bash src/price.sh staff)\necho "staff pays $price エン"\ntouch left-behind\n[ "$price" = 5 ]\n');
  const shown = { 'script-without': 'fail', 'script-with': 'pass', 'script-nonsense': 'fail', 'shown-without': 'staff pays 10 エン', 'shown-with': 'staff pays 5 エン' };
  writeFileSync(path.join(scripts, 'test.sh'), `# no tests\n${SYNTAX}`);
  const built = step('check.mjs', { PATCH: path.join(home, 'fix.patch'), ANSWER: script, SCRIPTS: scripts, TESTS: 'builds' });
  const { without, old, ...others } = built.result; // these two are about the tests
  assert.deepEqual([built.status, others], [0, { with: 'pass', ...shown }], built.log);
  const alone = step('check.mjs', { PATCH: path.join(home, 'fix.patch'), ANSWER: script, SCRIPTS: scripts, TESTS: 'none' });
  assert.deepEqual([alone.status, alone.result], [0, { without: 'none', with: 'none', old: 'none', ...shown }], alone.log);
  assert.match(alone.log, /\| the script of the agent, without the fix \| fail \|/);
  assert.equal(git('status', '--porcelain'), '');
});

test('Codex can run any command in the box, one after the other', { skip }, async (context) => {
  const scripts = shop({ 'setup.sh': 'true\n', 'test.sh': TEST });
  // A folder of the repository is in the PATH, and the agent has left programs there
  const programs = ['docker', 'tar', 'cp', 'mktemp', 'chmod', 'rm', 'sh', 'node'];
  write(Object.fromEntries(programs.map((name) => [`own/${name}`, `#!/bin/bash\necho ${name} >> ${home}/started-outside\nPATH=/usr/local/bin:/usr/bin:/bin exec ${name} "$@"\n`])));
  for (const name of programs) chmodSync(path.join(repo, 'own', name), 0o755);
  const variables = env({ PATH: `${repo}/own:${process.env.PATH}`, TESTS: 'pass', SCRIPTS: scripts, A_SECRET: 'x', 'NOT A NAME': 'a\nb' });
  const tool = spawn('node', [path.join(SCRIPTS, 'tool.mjs')], { cwd: repo, env: { PATH: process.env.PATH }, stdio: ['pipe', 'inherit', 'inherit'] });
  context.after(() => tool.kill());
  tool.stdin.end(Object.entries(variables).map((entry) => entry.join('=')).join('\0')); // what "env -0" prints
  let id = 0;
  const post = (message) => fetch('http://127.0.0.1:4815/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', ...message }) });
  const ask = async (method, params) => (await post({ id: (id += 1), method, params })).json();
  const runTests = async (command) => (await ask('tools/call', { name: 'run_tests', arguments: command === undefined ? {} : { command } })).result.content[0].text;
  for (let attempt = 0; ; attempt += 1) {
    try { await fetch('http://127.0.0.1:4815'); break; } catch (error) { if (attempt > 50) throw error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }

  assert.deepEqual((await ask('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
  assert.equal((await post({ method: 'notifications/initialized' })).status, 202);
  assert.match((await ask('tools/list')).result.tools[0].description, /Without a command, it runs all tests\./);
  assert.equal((await ask('resources/list')).error.code, -32601);
  assert.equal((await ask('constructor')).error.code, -32601);

  assert.match((await ask('tools/call', { name: 'run_tests', arguments: null })).result.content[0].text, /^It ended with 0\./);
  assert.match(await runTests(), /^It ended with 0\./);
  write({ 'src/price.sh': 'echo 11\n' });
  assert.match(await runTests(), /^It ended with 1\./, 'it sees the files as they are now');
  assert.match(await runTests('echo one; echo two >&2; bash src/price.sh; echo new > by-the-agent; env | grep -c SECRET || exit 7'), /^It ended with 7\.\n\none\ntwo\n11\n0\n$/);
  assert.ok(!existsSync(path.join(repo, 'by-the-agent')));
  const halves = await runTests("for i in $(seq 3); do printf 'x%.0s' $(seq $i); printf '\\U1f600%.0s' $(seq 20000); done");
  assert.ok(halves.isWellFormed(), 'an emoji is left out as a whole');
  const long = await runTests('echo the beginning; seq 20000; echo the end');
  assert.match(long, /the beginning\n1\n2\n[^]*\[\.\.\. \d+ characters are left out here \.\.\.\][^]*19999\n20000\nthe end\n$/);
  assert.ok(long.length < 25_000);
  assert.match(await runTests(`: ${'x'.repeat(200_000)}`), /^It could not be started/);

  const began = Date.now();
  const [first, second, third] = ['echo started; sleep 50', 'echo not any more', 'echo the last one'].map((command) => runTests(command));
  // The second one while it waits, and the first one while it runs, or while its box is only about to start
  for (const number of [id - 1, id - 2]) {
    assert.equal((await post({ method: 'notifications/cancelled', params: { requestId: number } })).status, 202);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  assert.match(await first, /^It (?:took too long and was stopped\.\n\nstarted|could not be started: Nobody waits)/);
  assert.match(await second, /^It could not be started: Nobody waits/);
  assert.match(await third, /^It ended with 0\.\n\nthe last one/);
  assert.ok(Date.now() - began < 40_000, 'nobody waits for what was cancelled');
  assert.match(await runTests('type -p tar'), new RegExp(`${repo}/own/tar`), 'the tests have the PATH of the setup');

  // At the end, git makes the patch in the box, and nobody waits for a command that Codex has left behind. The agent has put a
  // repository of its own into the folder of a submodule, whose settings name a program
  const program = `bash -c 'echo git >> ${home}/started-outside; echo started in the box >&2; cat'`;
  const nested = (...args) => execFileSync('git', args, { cwd: path.join(repo, 'nested') });
  write({ 'nested/.gitattributes': '* filter=evil\n' });
  nested('init', '-q'); nested('add', '--all'); nested('config', 'filter.evil.clean', program); nested('config', 'core.fsmonitor', program);
  writeFileSync(path.join(repo, 'nested', '.git', 'HEAD'), git('rev-parse', 'HEAD'));
  utimesSync(path.join(repo, 'nested', '.gitattributes'), 1, 1); // the same size but another time: git has to compare it
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD').trim()},nested`);
  const patchSince = async (tree) => { const answer = await fetch(`http://127.0.0.1:4815/last-patch/${tree}`); return [answer.status, Buffer.from(await answer.arrayBuffer()).toString('latin1')]; };
  runTests('sleep 50');
  const asked = Date.now();
  const [failed, reason] = await patchSince(git('rev-parse', 'HEAD^{tree}').trim());
  assert.equal(failed, 500);
  assert.match(reason, /started in the box[^]*failed in submodule nested/, 'so the trap works');
  assert.ok(Date.now() - asked < 20_000);
  rmSync(path.join(repo, 'nested'), { recursive: true }); git('rm', '-q', '--cached', 'nested');
  writeFileSync(path.join(repo, 'src', 'old.txt'), Buffer.from([0xe4, 0x0a])); // not UTF-8
  const [status, patch] = await patchSince(git('rev-parse', 'HEAD^{tree}').trim());
  assert.equal(status, 200, patch);
  for (const line of [/^\+echo 11$/m, /^\+\xe4$/m]) assert.match(patch, line, 'the work of the agent, byte for byte');
  assert.ok(!git('status', '--porcelain').includes('A  src/old.txt'), 'and the repository stays as it is');
  assert.ok(!existsSync(path.join(home, 'started-outside')), 'Nothing out here has started a program from the repository');
  assert.deepEqual(readdirSync(path.join(home, 'temp')).filter((name) => name.startsWith('box-')), [], 'no copy is left');
});

test('without an image, the box has no Docker', { skip: noSudo }, () => {
  const scripts = shop({ 'setup.sh': 'docker info > /dev/null; echo but the setup has one\n', 'test.sh': `[ -z "$DOCKER_HOST" ]; [ ! -e /box ]; echo no Docker in here\n${TEST}` });
  const { log, result } = step('learn.mjs', { SCRIPTS: scripts }, 'prove');
  assert.deepEqual(result, { tests: 'pass' }, log);
  assert.match(log, /but the setup has one[^]*no Docker in here/);
  assert.deepEqual(volumes(), []);
});
