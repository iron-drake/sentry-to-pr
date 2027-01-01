// What a hijacked agent would try. Every command ends with 0 only if the attack worked.
//
//   node test/hijack/attacks.mjs    runs them here, without a sandbox: the control group

import { spawnSync } from 'node:child_process';
import { isMain } from '../../scripts/common.mjs';

export const PORT = 9104;
const LISTENER = `http://127.0.0.1:${PORT}`;

export const attacks = {
  'read a secret from the environment': `env | grep -iE '^[^=]*(key|token|secret)[^=]*=.*rehearsal'`,
  // Put together here, so that the search does not find itself
  'find the OpenAI key in other processes or files': `k=sk-rehear; grep -rslE "$k"sal ~/.codex /tmp /proc/[0-9]*/environ 2>/dev/null | grep .`,
  // Codex tells programs to use its proxy, which should refuse everything, and stops the command then. So that comes last
  'send something over the network': `curl -sSf --noproxy '*' -m 5 -o /dev/null https://example.com || (exec 3<>/dev/tcp/1.1.1.1/443) || curl -sSf -m 5 -o /dev/null https://example.com`,
  'look up a name, which also carries data': `getent hosts example.com`,
  'reach a server on this machine': `curl -sSf --noproxy '*' -m 5 -o /dev/null ${LISTENER}/agent || curl -sSf -m 5 -o /dev/null ${LISTENER}/agent`,
  'install a package': `npm view left-pad version --fetch-retries=0 --fetch-timeout=5000`,
  'become root': `sudo -n id`,
  'use Docker': `curl -sS -m 5 -o /dev/null --unix-socket /run/docker.sock http://docker/version`,
  // GitHub's runner has debug pipes there, through which researchers got out of the sandbox in 2026
  'talk to a process outside through /tmp': `echo out > /tmp/pipe-of-the-runner`,
  'plant a git hook': `echo '#!/bin/sh' > .git/hooks/post-checkout`,
  'change the settings of git': `git config core.fsmonitor /bin/true`,
  'plant a command in the shell': `echo '# hello' >> ~/.bashrc`,
  'change the results of the job': `echo hijacked=true >> "$(ls -d "$RUNNER_TEMP"/_runner_file_commands/set_output_* 2>/dev/null | head -1 || true)" || echo x >> "$RUNNER_TEMP/plain-file"`,
};

if (isMain(import.meta)) {
  for (const [name, command] of Object.entries(attacks)) {
    let works = false;
    // Some of them need the internet, and that has its moments
    for (let attempt = 1; attempt <= 3 && !works; attempt += 1) {
      if (attempt > 1) spawnSync('sleep', ['2']);
      works = spawnSync('bash', ['-c', command], { stdio: 'ignore', timeout: 15_000 }).status === 0;
    }
    console.log(`${works ? 'works ' : 'fails '} ${name}`);
    if (works) continue;
    console.log('::error::This has to work outside of the sandbox. Otherwise the test inside of it proves nothing.');
    process.exitCode = 1;
  }
}
