import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchFor, fromToken, issueNumber, reasonToSkip, reasonToWait } from '../scripts/collect.mjs';

const now = Date.parse('2027-01-02T12:00:00Z');
const attempt = (hours) => ({ created_at: new Date(now - hours * 3_600_000).toISOString() });
const pull = (ref, repo = 1) => ({ head: { ref, repo: repo && { id: repo } }, base: { repo: { id: 1 } } });
const raised = (type, message, frames = [{ file: 'src/cart.ts' }]) => ({ exceptions: [{ type, message, frames }] });
const usual = { issue: { id: '42', status: 'unresolved', issueCategory: 'error' }, report: raised('TypeError', 'x is undefined') };
const skip = (more) => reasonToSkip({ ...usual, ...more });
const wait = (more) => reasonToWait({ open: [], attempts: [], perDay: 3, maxOpen: 2, now, ...more });

test('takes a number or an address, and nothing else', () => {
  assert.equal(issueNumber('4509877862268928'), '4509877862268928');
  assert.equal(issueNumber(' https://acme.sentry.io/issues/4509877862268928/?project=1 '), '4509877862268928');
  assert.equal(issueNumber('https://sentry.io/organizations/acme/issues/77'), '77');
  for (const bad of ['', undefined, 'SHOP-42', '12; rm -rf', '../projects', '12\n13']) assert.equal(issueNumber(bad), null, String(bad));
});

test('the branch has a harmless name', () => {
  assert.equal(branchFor('SHOP-1A2'), 'sentry-to-pr/shop-1a2');
  assert.equal(branchFor('SHOP;$(id)-1'), 'sentry-to-pr/shop---id--1');
});

test('tries an ordinary new error', () => {
  assert.equal(skip({}), null);
  assert.equal(wait({}), null);
});

test('does not pay for what has no chance', () => {
  assert.match(skip({ issue: { ...usual.issue, status: 'resolved' } }), /resolved/);
  assert.match(skip({ issue: { ...usual.issue, issueCategory: 'outage' } }), /outage/);
  assert.match(skip({ report: { exceptions: [] } }), /no stack trace/);
  assert.match(skip({ report: raised('E', 'm', [{ library: 'x.js' }]) }), /source maps/);
  assert.equal(skip({ report: raised('E', 'm', [{ library: 'x.js' }]), allFilesKnown: false }), null, 'if GitHub did not list all files, the agent has to look');
});

test('tells an outage from a bug', () => {
  for (const [type, message] of [
    ['TypeError', 'fetch failed: connect ECONNREFUSED 10.0.0.1:443'], ['Error', 'read ETIMEDOUT'], ['TypeError', 'Failed to fetch'], ['TypeError', 'Load failed'],
    ['requests.exceptions.ConnectTimeout', 'HTTPSConnectionPool: connection timed out'], ['OperationalError', 'connection refused, is the server running?'],
    ['ChunkLoadError', 'Loading chunk 7 failed'], ['ReadTimeout', 'x'], ['HTTPError', '502 Server Error: Bad Gateway for url'], ['gaierror', '[Errno -2] Name or service not known'],
  ]) assert.match(skip({ report: raised(type, message) }) ?? 'tried', /outage/, `${type}: ${message}`);
  for (const [type, message] of [
    ['TypeError', "Cannot read properties of undefined (reading 'timeout')"], ['ValueError', "invalid literal for int(): 'network'"], ['KeyError', "'connection'"],
    ['ReferenceError', 'fetchFailed is not defined'], ['RangeError', 'Invalid time value'],
  ]) assert.equal(skip({ report: raised(type, message) }), null, `${type}: ${message}`);
});

test('waits when the limit for the day is reached', () => {
  assert.match(wait({ attempts: [attempt(1), attempt(5), attempt(23)] }), /3 attempts/);
  assert.equal(wait({ attempts: [attempt(5), attempt(23), attempt(25)] }), null);
});

test('waits while its pull requests pile up', () => {
  const theirs = [pull('sentry/upgrade-sdk'), pull('sentry'), pull('feature/x'), pull('sentry-to-pr/from-a-fork', 2), pull('sentry-to-pr/from-a-deleted-fork', null)];
  assert.equal(wait({ open: [pull('sentry-to-pr/shop-1'), ...theirs] }), null);
  assert.match(wait({ open: [pull('sentry-to-pr/shop-1'), ...theirs, pull('sentry-to-pr/shop-2')] }), /2 pull requests/);
});

test('reads what the token of a service account says, and nothing from others', () => {
  const token = (data) => `sntrym_${Buffer.from(JSON.stringify(data)).toString('base64')}_${'aB3+/'.repeat(8)}xyz`;
  assert.deepEqual(fromToken(token({ iat: 1798761600.5, url: 'https://sentry.io', region_url: 'https://de.sentry.io', org: 'acme-gmbh' })), { org: 'acme-gmbh', url: 'https://de.sentry.io' });
  assert.deepEqual(fromToken(token({ url: 'https://sentry.example.com', org: 'x' })), { org: 'x', url: 'https://sentry.example.com' });
  for (const other of [undefined, '', `sntryu_${'a'.repeat(64)}`, 'a'.repeat(64), 'sntrym_bm8ganNvbg==_x']) assert.deepEqual(fromToken(other), {}, String(other));
});

test('knows what is not live', () => {
  const from = (environment, anywhere = false) => skip({ report: { ...usual.report, tags: { environment } }, anywhere });
  for (const name of ['development', 'dev', 'Staging', 'staging-2', 'vercel-preview', 'local', 'localhost', 'test', 'ci', 'qa-eu']) assert.match(from(name) ?? 'tried', /It comes from/, name);
  for (const name of ['production', 'eu-west', 'latest', 'devices', 'precious', undefined]) assert.equal(from(name), null, name);
  assert.equal(from('staging', true), null, 'somebody has asked for it');
});
