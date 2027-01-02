// The closed box: runs a command in a copy of the repository, without network and with nothing worth stealing.
//
// try.mjs and check.mjs run the tests in it, tool.mjs lets Codex use it, and pack.mjs lets git work in it. What runs in here
// was written by an AI that has read text from strangers. It sees the machine's own programs, but whatever it writes is
// thrown away with the copy, or with a layer on top of the home folder.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { HOST, isThere, NETWORK, startDocker, stopDocker } from './docker.mjs';

const MINUTES = 15; // learn.md says ten. Only the tests of this project set another limit, as a variable

/** Copies the repository. If a file cannot be read, the tests could not read it either. But with half a file, they could pass by mistake. */
export function copyTo(copy, cwd, owner = {}) {
  const { stderr, error, signal } = spawnSync('cp', ['--archive', cwd, copy], { ...owner, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } });
  if (stderr) console.log(stderr.trim());
  const problem = error?.message ?? signal ?? stderr.match(/No space left on device|Disk quota exceeded|Input\/output error/)?.[0];
  if (problem) throw new Error(`The repository could not be copied for the tests: ${problem}`);
}

const run = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim();

/** An image with nothing in it but the links /bin, /lib and so on. Its programs are those of the runner. */
export function makeImage() {
  const links = ['bin', 'sbin', 'lib', 'lib64'].filter((name) => existsSync(`/${name}`));
  return run(['import', '-'], execFileSync('tar', ['--create', '--directory=/', ...links], { maxBuffer: 1 << 28 }));
}

/**
 * The home folder with a layer on top, because many tools want to write to their caches there. Two volumes: what is written
 * lands in the second one, which may not lie inside of the home folder itself. `folder`: to tell whose they are.
 */
export function makeHome(image, home, { uid, gid }, folder) {
  const volume = (...options) => run(['volume', 'create', `--label=box=${folder}`, ...options]);
  const layer = volume();
  run(['run', '--rm', '--network=none', '--volume=/usr:/usr:ro', `--volume=${layer}:/layer`, image, '/bin/sh', '-c',
    `mkdir /layer/upper /layer/work && chown ${uid}:${gid} /layer/upper && chmod ${(statSync(home).mode & 0o777).toString(8)} /layer/upper`]);
  const place = run(['volume', 'inspect', '--format={{.Mountpoint}}', layer]);
  return [volume('--opt=type=overlay', '--opt=device=overlay', `--opt=o=lowerdir=${home},upperdir=${place}/upper,workdir=${place}/work`), layer];
}

/** Variables that the workflow gives to its own steps. A Makefile could take such a name for its own. */
export const isOurs = (name) => /^(?:PATCH|ANSWER|SCRIPTS|TESTS|LOG)$/.test(name);
/**
 * The tests get the variables of the machine, such as JAVA_HOME. Left out are GitHub's own, and names that sound like a secret,
 * which the agent does not get to see either.
 */
const passedOn = (name) => /^[A-Za-z_]\w*$/.test(name) && !isOurs(name) && !/^(?:GITHUB|RUNNER|ACTIONS|INPUT|SUDO)_|KEY|SECRET|TOKEN|^(?:DOCKER_HOST|TMPDIR)$/i.test(name);

/** The exit code if `first` fails. Otherwise it would look as if the command had failed. */
const NOT_READY = 121;

// Copied files have the same size and the same time, but not the same number on the disk. git has to ignore that, or it would
// compare all of them again and call some of them changed that nobody has touched, such as old files with Windows line ends.
// Then it goes on as in a step of GitHub: the first line that fails ends it, also in front of a pipe. Errors go the same way
// as the rest, so that they stay in order. The command may end with numbers that mean something else out here: not ready, out
// of time, no container, and stopped from outside.
const SCRIPT = `{ git config core.checkStat minimal; git config core.trustCtime false; git status; } > /dev/null 2>&1
(eval "$1") || exit ${NOT_READY}
/bin/bash -eo pipefail -c "$0" 2>&1
code=$?
case $code in ${NOT_READY} | 124 | 125 | 137) exit 1 ;; *) exit $code ;; esac`;

/**
 * `copy`: the folder that the command sees in the place of `cwd`. `home`: the volume in the place of the home folder.
 * `docker`: the folder that it shares with its own Docker, if any. `first`: other commands that come before it.
 */
export function containerArguments({ image, name, command, first = '', cwd, copy, home, docker, minutes, owner: { uid, gid }, env }) {
  // No folder in which a service of the machine listens. "Read-only" does not keep a program from talking to it
  const readable = ['/usr', '/etc', '/opt', '/var/lib/gems', '/home/linuxbrew', '/nix/store', '/nix/var/nix/profiles', env.RUNNER_TOOL_CACHE].filter((folder) => folder && existsSync(folder));
  const variables = {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => passedOn(name))),
    CI: 'true', LANG: 'C.UTF-8',
    // Testcontainers finds its containers by the names in the middle, a different one for each language and version
    ...(docker && { DOCKER_HOST: HOST, TESTCONTAINERS_HOST_OVERRIDE: 'localhost', TESTCONTAINERS_CONNECTION_MODE: 'docker_host', TC_HOST: 'localhost', TESTCONTAINERS_RYUK_DISABLED: 'true' }),
  };
  return [
    'run', '--rm', ...(name ? [`--name=${name}`] : []), `--network=${docker ? NETWORK : 'none'}`, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=2048', `--user=${uid}:${gid}`, '--log-driver=none', // or Docker writes all output to the disk as well
    docker ? `--volume=${docker}/tmp:/tmp` : '--tmpfs=/tmp:exec,mode=1777', '--tmpfs=/run', '--tmpfs=/var/tmp:mode=1777',
    ...[...new Set(readable)].map((folder) => `--volume=${folder}:${folder}:ro`),
    `--volume=${home}:${env.HOME}`, `--volume=${copy}:${cwd}`, `--workdir=${cwd}`, ...(docker ? [`--volume=${docker}:/box:ro`] : []),
    ...Object.entries(variables).map((entry) => `--env=${entry.join('=')}`),
    // The limit has to be in here: stopping the "docker" program would leave the container running. The shell around it is there
    // for services that have ended. Without it they would stay in the list of processes, and "pg_ctl stop" would wait for ever
    image, '/bin/bash', '-c', 'trap "exit 130" INT TERM; /usr/bin/timeout --kill-after=10 "$@" & wait $!', 'box', `${minutes}m`, '/bin/bash', '-c', SCRIPT, command, first,
  ];
}

/** Keeps the beginning and the end of what a program prints, and not the rest. An endless loop can print a lot. */
export function excerpt(first, last) {
  let [start, end, length] = ['', '', 0];
  const decoder = new StringDecoder(); // a letter can come in two parts
  return {
    add(chunk) {
      const part = decoder.write(chunk);
      length += part.length;
      const room = first - start.length;
      start += part.slice(0, room);
      end = (end + part.slice(room)).slice(-last);
    },
    toString() {
      const missing = length - start.length - end.length;
      return `${start}${missing > 0 ? `\n[... ${missing} characters are left out here ...]\n` : ''}${end}`.toWellFormed(); // the cut can go through an emoji
    },
  };
}

/** Where the box finds `files`, seen from the repository. Nothing that changes there is a change of the project. */
export const FILES = '.git/for-the-box';

/**
 * Runs a command in a copy of the repository, and gives back its exit code. `first`: other commands that run in there before
 * it, with `files` (name -> content). `docker`: whether it gets one. `env`: the variables of the job, which tool.mjs does not
 * have itself. `isOver`: whether nobody waits for the command any more.
 *
 * What the command leaves behind is gone with the copy, so it reaches neither the next run nor the agent. And nothing out here
 * may write to a folder in which foreign code has run: a file there could have become a link to any place on this machine. Nor
 * may git work in one: it starts programs that the settings in there name.
 */
export async function inBox(command, { first, files = {}, docker = isThere(), env = process.env, name, onOutput, isOver = () => false } = {}) {
  const cwd = process.cwd();
  // tool.mjs runs as root. Nothing but Docker may do that here, because the agent can have put links into the repository
  const { uid, gid } = statSync(cwd);
  const owner = { uid, gid };
  const asOwner = process.getuid() === 0 ? owner : {};
  const folder = execFileSync('mktemp', ['--directory', path.join(env.RUNNER_TEMP || tmpdir(), 'box-XXXXXX')], { ...asOwner, encoding: 'utf8' }).trim();
  const copy = path.join(folder, 'copy');
  const image = makeImage();
  let volumes = [];
  try {
    copyTo(copy, cwd, asOwner);
    if (first) mkdirSync(path.join(copy, FILES));
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(copy, FILES, name), content);
    volumes = makeHome(image, env.HOME, owner, folder);
    const shared = docker && startDocker({ cwd, copy, folder, image });
    if (isOver()) throw new Error('Nobody waits for it any more.');
    const box = spawn('docker', containerArguments({ image, name, command, first, cwd, copy, home: volumes[0], docker: shared, minutes: Number(env.MINUTES || MINUTES), owner, env }), {
      stdio: ['ignore', ...(onOutput ? ['pipe', 'pipe'] : [1, 1])],
    });
    if (onOutput) for (const stream of [box.stdout, box.stderr]) stream.on('data', onOutput);
    const status = await new Promise((resolve, reject) => box.on('error', reject).on('close', resolve));
    if (status === 125) throw new Error('The container for the tests could not be started. The lines above say why.');
    if (status === null) throw new Error('The "docker" program was stopped before the tests had ended.');
    if (status === NOT_READY && first) throw new Error('The copy of the repository could not be prepared for the tests. The lines above say why.');
    return status;
  } finally {
    if (docker) stopDocker({ folder, image });
    // Some tests leave folders that are write-protected
    for (const [program, ...args] of [['chmod', '-R', 'u+rwX', folder], ['rm', '-rf', folder], ['docker', 'volume', 'rm', ...volumes], ['docker', 'image', 'rm', image]]) spawnSync(program, args, { stdio: 'ignore' });
  }
}
