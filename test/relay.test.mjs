import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import worker, { readIssue, startWorkflow } from '../relay/worker.js';

const env = { SENTRY_SECRET: 'client-secret', GITHUB_TOKEN: 'token', REPOSITORIES: '{"python":"acme/api","front-end":"acme/web"}' };
const payload = (name) => readFileSync(new URL(`fixtures/webhook-${name}.json`, import.meta.url), 'utf8');
const sign = (body, secret = env.SENTRY_SECRET) => createHmac('sha256', secret).update(body).digest('hex');

let calls;
let answers; // status codes or errors, one for each request
const original = globalThis.fetch;
beforeEach(() => {
  calls = [];
  answers = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, ...options, body: options.body && JSON.parse(options.body) });
    const answer = answers.shift() ?? 200;
    if (answer instanceof Error) throw answer;
    return new Response('{"default_branch":"trunk"}', { status: answer });
  };
});
afterEach(() => { globalThis.fetch = original; });

async function ring(body, signature = sign(body), method = 'POST') {
  const waiting = [];
  const request = new Request('https://relay.example/', { method, headers: signature ? { 'sentry-hook-signature': signature } : {}, body: method === 'POST' ? body : undefined });
  const response = await worker.fetch(request, env, { waitUntil: (promise) => waiting.push(promise) });
  await Promise.all(waiting);
  return response.status;
}

test('passes on a new issue, and only its number', async () => {
  assert.equal(await ring(payload('issue')), 202);
  assert.deepEqual(calls.map(({ method = 'GET', url }) => `${method} ${url}`), ['GET https://api.github.com/repos/acme/api', 'POST https://api.github.com/repos/acme/api/actions/workflows/sentry-to-pr.yml/dispatches']);
  assert.deepEqual(calls[1].body, { ref: 'trunk', inputs: { issue: '1234567890' } }, 'on the default branch, whatever its name is');
  assert.deepEqual(calls.map(({ headers }) => headers.Authorization), ['Bearer token', 'Bearer token']);
});

test('knows repositories with several projects', async () => {
  assert.equal(await startWorkflow('acme/platform/sentry-billing.yml', '1', env), true);
  assert.deepEqual(calls.map(({ url }) => url), ['https://api.github.com/repos/acme/platform', 'https://api.github.com/repos/acme/platform/actions/workflows/sentry-billing.yml/dispatches']);
});

test('passes on an alert, whose project is only in an address', async () => {
  assert.equal(await ring(payload('event-alert')), 202);
  assert.match(calls[1].url, /acme\/web/);
  assert.deepEqual(calls[1].body.inputs, { issue: '1117540176' });
});

test('ignores the news that Seer sends, resolved issues, feedback and unknown projects', async () => {
  const issue = JSON.parse(payload('issue'));
  assert.equal(await ring(payload('activity-alert')), 200);
  assert.equal(await ring(JSON.stringify({ ...issue, action: 'resolved' })), 200);
  assert.equal(await ring(payload('issue').replace('"issueCategory": "error"', '"issueCategory": "feedback"')), 200);
  assert.equal(await ring(payload('issue').replaceAll('"slug": "python"', '"slug": "other"')), 200);
  assert.equal(await ring(payload('issue').replaceAll('"slug": "python"', '"slug": "__proto__"')), 200);
  assert.equal(calls.length, 0);
});

test('refuses everything that Sentry did not sign', async () => {
  const body = payload('issue');
  assert.equal(await ring(body, null), 401);
  assert.equal(await ring(body, 'nonsense'), 401);
  assert.equal(await ring(body, sign(body, 'another secret')), 401);
  assert.equal(await ring(body.replace('1234567890', '1234567891'), sign(body)), 401);
  assert.equal(await ring(body, sign(body), 'GET'), 405);
  assert.equal(calls.length, 0);
});

test('only lets a number through', () => {
  const issue = JSON.parse(payload('issue'));
  assert.equal(readIssue({ ...issue, data: { issue: { ...issue.data.issue, id: '1; rm -rf /' } } }), null);
  assert.equal(readIssue({}), null);
});

test('tries again, because Sentry does not', async (context) => {
  context.mock.method(console, 'error', () => {});
  answers = [502, 200, new Error('no route'), 200, 200];
  assert.equal(await startWorkflow('acme/api', '1', env, [0, 0, 0]), true);
  assert.equal(calls.length, 5);
  answers = [403, 403, 403, 403];
  assert.equal(await startWorkflow('acme/api', '1', env, [0, 0, 0]), false);
  assert.equal(console.error.mock.callCount(), 6);
});
