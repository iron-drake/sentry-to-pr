// The container in which the job "check" runs tests that an AI wrote. Needs Docker, which GitHub's machines have.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { containerArguments, makeImage } from '../scripts/check.mjs';

const skip = spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0 && 'there is no Docker here';
let repo;

before(() => {
  if (skip) return;
  repo = mkdtempSync(path.join(homedir(), '.sentry-to-pr-test-')); // in the home folder, like on GitHub's machines
  execFileSync('git', ['init', '-q'], { cwd: repo });
  makeImage();
});
after(() => repo && rmSync(repo, { recursive: true, force: true }));

const run = (command, minutes = 1) => spawnSync('docker', containerArguments(command, repo, minutes), { encoding: 'utf8' });

test('has the programs of this machine', { skip }, () => {
  const { status, stdout, stderr } = run('node --version && git --version && echo ok > /tmp/x && cat /tmp/x');
  assert.equal(status, 0, stderr);
  assert.match(stdout, new RegExp(`^${process.version}`));
});

test('has no network, and cannot change anything but the repository', { skip }, () => {
  writeFileSync(path.join(repo, 'a.txt'), 'before');
  for (const command of ['curl -sS -m 5 https://example.com', 'getent hosts example.com', 'touch ~/x', 'touch .git/x', 'touch /usr/x', 'sudo -n id', 'docker ps', 'ls /var/run/docker.sock']) {
    assert.notEqual(run(command).status, 0, command);
  }
  assert.equal(run('echo after > a.txt && echo new > b.txt').status, 0);
  assert.ok(existsSync(path.join(repo, 'b.txt')));
});

test('ends with the tests, or when their time is over', { skip }, () => {
  assert.equal(run('exit 3').status, 3);
  assert.equal(run('sleep 60', 0.02).status, 124);
});
