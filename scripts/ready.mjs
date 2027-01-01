// In job 2, before Codex starts and costs money: do the tests pass as long as nothing is changed?
//
// If they do not, they cannot tell a fix that works from one that does not, and every attempt would be thrown away after
// it was paid for. They run here as they do in job 3, so this also finds tests that need the network.

import { runTests } from './check.mjs';
import { fail } from './common.mjs';

try {
  const result = runTests('Before anything is changed. This has to pass.');
  const [problem, advice] = {
    fail: ['The tests fail', 'Repair them, or leave out in "test" what cannot work here.'],
    timeout: [`The tests did not end within ${process.env.MINUTES || 10} minutes`, 'Raise "test-minutes", or leave out in "test" what cannot work here.'],
  }[result] ?? [];
  if (problem) {
    fail(`${problem}, although nothing was changed yet. So they could not tell whether a fix works, and Codex was not started. The log of this step shows what happened. The tests ran without network and with a read-only home folder, which may be different in your CI. ${advice}`);
  }
} catch (error) { fail(error.message); }
