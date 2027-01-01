// A Docker of its own for the tests. setup.sh uses it with network, to pull and build what they need. Every run in the closed
// box then gets a copy of what that has left: images, volumes, containers. Without an image, there is no Docker in the box.
//
// The Docker of this machine is as good as root, so code by an AI may never reach it. This one runs in a container as an
// ordinary user. In the box it has no way to any other machine, and it sees nothing but the copy of the repository. Root in
// there is only that ordinary user out here. What locks it in is the Linux kernel, and a hole in that would be a way out.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const BASE = 'docker:29.10.2-dind-rootless@sha256:e56c5ebc87cf108b571f65b11955793eeeda593c7ef40565e368a222c28f9ad9';
/** The name of the container, of its image, and of the volume with what setup.sh has left. */
const NAME = 'sentry-to-pr-docker';
const COPY = `${NAME}-copy`;
/** Shares the network of this Docker, so its ports are on localhost there, as on any machine. */
export const NETWORK = `container:${NAME}`;
/** Where the box finds its socket. */
export const HOST = 'unix:///box/docker.sock';

/** Parts of the kernel that tests do not need. The answer is "not available", and programs can live with that. */
const FILTER = {
  defaultAction: 'SCMP_ACT_ALLOW',
  syscalls: [
    {
      names: ['io_uring_setup', 'io_uring_enter', 'io_uring_register', 'keyctl', 'add_key', 'request_key', 'bpf', 'perf_event_open', 'userfaultfd', 'open_by_handle_at', 'kexec_load', 'kexec_file_load', 'init_module', 'finit_module', 'delete_module'],
      action: 'SCMP_ACT_ERRNO', errnoRet: 38, // ENOSYS
    },
    // Sockets for files, IPv4, IPv6 and the settings of the network have numbers up to 16. The rest is for rare devices
    { names: ['socket', 'socketpair'], action: 'SCMP_ACT_ERRNO', errnoRet: 97, args: [{ index: 0, value: 16, op: 'SCMP_CMP_GT' }] }, // EAFNOSUPPORT
  ],
};

const docker = (...args) => execFileSync('docker', args, { stdio: ['ignore', 'ignore', 'inherit'] });
const quietly = (...args) => spawnSync('docker', args, { stdio: 'ignore' }).status === 0;
/** For files that belong to one of the many users in there: a command as root, which sees nothing but these folders. */
const asRoot = (image, folders, ...command) => ['run', '--rm', '--network=none', '--volume=/usr:/usr:ro', ...folders.map((folder) => `--volume=${folder}`), image, ...command];

/**
 * Starts it. `copy`: the folder that it sees in the place of `cwd`, so the tests can mount files of the repository. `online`:
 * with the network of this machine. Without, it only reaches what listens in the box, as "host.docker.internal".
 */
function start({ cwd, copy, folder, store, online }) {
  const box = path.join(folder, 'docker');
  // Its user has to be able to write there, also if tool.mjs starts this as root. Nothing here may follow a link
  const mask = process.umask(0);
  for (const [name, mode] of [['', 0o777], ['tmp', 0o1777]]) mkdirSync(path.join(box, name), { mode });
  process.umask(mask);
  const filter = path.join(folder, 'filter.json');
  writeFileSync(filter, JSON.stringify(FILTER), { flag: 'wx' });
  docker(
    'run', '--detach', `--name=${NAME}`, `--network=${online ? 'host' : 'none'}`, '--device=/dev/net/tun',
    '--cap-drop=ALL', '--cap-add=SETUID', '--cap-add=SETGID', '--pids-limit=4096', '--ulimit=memlock=-1', '--ulimit=nofile=1024:1048576',
    `--security-opt=seccomp=${filter}`, '--security-opt=apparmor=rootlesskit', '--security-opt=systempaths=unconfined',
    `--volume=${store}:/data`, `--volume=${box}:/box`, `--volume=${online ? '' : box}/tmp:/tmp`, `--volume=${copy}:${cwd}`,
    '--env=DOCKER_MIN_API_VERSION=1.24', // as GitHub's Docker on Ubuntu 24.04, for older versions of Testcontainers
    '--entrypoint=rootlesskit', NAME, '--state-dir=/run/rootlesskit', '--net=slirp4netns', '--port-driver=builtin', '--copy-up=/etc', '--copy-up=/run',
    'dockerd', `--host=${HOST}`, '--host=unix:///var/run/docker.sock', '--data-root=/data/docker', '--host-gateway-ip=10.0.2.2',
    ...(online ? [] : ['--dns=127.0.0.1', '--dns-opt=timeout:1', '--dns-opt=attempts:1']), // or programs that look up a name would wait ten seconds for an answer
  );
  for (const end = Date.now() + 60_000; !quietly('exec', NAME, 'docker', 'info'); spawnSync('sleep', ['0.2'])) {
    if (Date.now() < end) continue;
    spawnSync('docker', ['logs', '--tail=20', NAME], { stdio: 'inherit' });
    throw new Error('The Docker for the tests does not start. The lines above say why.');
  }
  return box;
}

/**
 * Ends the one that setup.sh has used, the only one with a network. It gets time to write its volumes. If it has no image, the
 * tests cannot do anything with a Docker either, because they cannot fetch one. Then the box is faster and safer without it.
 */
export function endSetup() {
  const { status, stdout } = spawnSync('docker', ['exec', NAME, 'docker', 'image', 'ls', '--all', '--quiet'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  quietly('stop', '-t', '30', NAME);
  quietly('rm', '--force', '--volumes', NAME);
  if (status === 0 && !stdout.trim()) quietly('volume', 'rm', '--force', NAME);
}

/** Where the images are that setup.sh has left for a Docker in the box. Empty if there are none. */
export const placeOfImages = () => spawnSync('docker', ['volume', 'inspect', '--format={{.Mountpoint}}', NAME], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
export const isThere = () => placeOfImages().length > 0;

/** For one run in the box. Gives back the folder that both share. Nobody may open anything in it from out here, it could be a link. */
export function startDocker({ cwd, copy, folder, image }) {
  quietly('rm', '--force', '--volumes', NAME);
  quietly('volume', 'rm', '--force', COPY);
  docker(...asRoot(image, [`${NAME}:/from:ro`, `${COPY}:/to`], '/usr/bin/cp', '--archive', '/from/.', '/to/'));
  return start({ cwd, copy, folder, store: COPY });
}

export function stopDocker({ folder, image }) {
  quietly('rm', '--force', '--volumes', NAME);
  quietly('volume', 'rm', '--force', COPY);
  quietly(...asRoot(image, [`${folder}:/folder`], '/usr/bin/rm', '-rf', '/folder/copy', '/folder/docker'));
}

/** For setup.sh, with network. Gives back the address. */
export function startForSetup() {
  if (existsSync('/sys/kernel/security/apparmor') && !existsSync('/etc/apparmor.d/rootlesskit')) throw new Error('This needs a runner with Ubuntu 24.04 or newer.');
  const [uid, gid] = [process.getuid(), process.getgid()];
  // Root in the containers becomes the owner of the repository out here, so both can write to its files. Compose files can
  // name a folder in the home folder or the time zone of the machine. Here they get an empty one, and UTC
  const build = () => spawnSync('docker', ['build', '--quiet', `--tag=${NAME}`, '-'], {
    stdio: ['pipe', 'ignore', 'inherit'],
    input: `FROM ${BASE}
USER root
RUN sed -i 's/^rootless:x:1000:1000:/rootless:x:${uid}:${gid}:/' /etc/passwd && sed -i 's/^rootless:x:1000:/rootless:x:${gid}:/' /etc/group \\
 && mkdir -p /run/user/${uid} /run/rootlesskit /data /box '${process.env.HOME}' && chown ${uid}:${gid} /run/user/${uid} /run/rootlesskit /data /box '${process.env.HOME}' \\
 && touch /etc/localtime && echo Etc/UTC > /etc/timezone
USER rootless
ENV HOME=/data XDG_RUNTIME_DIR=/run/user/${uid} DOCKER_HOST=${HOST}
`,
  }).status === 0;
  for (const wait of [10, 30, 0]) { // in the job "check", Codex is paid already, so one hiccup of Docker Hub may not end it
    if (build()) break;
    if (!wait) throw new Error('The image for the Docker of the tests could not be built. The lines above say why.');
    spawnSync('sleep', [String(wait)]);
  }
  // Compose files like the ports 80 and 443. In the box they are free for everybody, on the machine itself they are not
  if (process.env.GITHUB_ACTIONS) spawnSync('sudo', ['-n', 'sysctl', '-qw', 'net.ipv4.ip_unprivileged_port_start=0'], { stdio: 'ignore' });
  const folder = path.join(process.env.RUNNER_TEMP, 'docker-for-the-setup');
  quietly('rm', '--force', '--volumes', NAME);
  quietly('volume', 'rm', '--force', NAME); // what an earlier try has pulled would hide a missing line in setup.sh
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  return `unix://${start({ cwd: process.cwd(), copy: process.cwd(), folder, store: NAME, online: true })}/docker.sock`;
}
