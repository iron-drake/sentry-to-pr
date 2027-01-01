// Job 1: reads the issue from Sentry, or looks for one itself, decides whether an attempt is worth its price, and writes
// the prompt.
//
// The only job that can talk to Sentry. There is no AI in it, and it runs nothing from the application's repository.

import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ApiError, fail, github, githubList, isMain, output, request, summary } from './common.mjs';
import { filesIn, toReport, toText } from './report.mjs';

const DAY = 24 * 60 * 60 * 1000;
const PAGES = 3; // of 100 issues. Each issue costs requests, and GitHub allows 1,000 an hour for the whole repository
const isRecent = ({ created_at }, now = Date.now()) => now - Date.parse(created_at) < DAY;

/** The number of the issue, which people also like to give as its address. */
export function issueNumber(input) {
  const match = String(input ?? '').trim().match(/^(?:https:\/\/[^\s?#]*\/issues\/)?(\d{1,20})(?:[/?#]\S*)?$/);
  return match?.[1] ?? null;
}

const BRANCHES = 'sentry-to-pr/';
export const branchFor = (shortId) => BRANCHES + shortId.toLowerCase().replace(/[^a-z0-9-]/g, '-');

/** Another service was down or the connection broke. In code there is rarely anything to fix, and these are many. */
const OUTAGE =
  /\b(?:ECONN(?:REFUSED|RESET|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|E(?:HOST|NET)UNREACH|EPIPE|socket hang up|fetch failed|failed to fetch|load failed|network ?error|ChunkLoadError|connection (?:refused|reset|aborted|closed|timed out)|(?:connect|connection|read|request|gateway)[ -]?time(?:d )?-?out|too many connections|name or service not known|temporary failure in name resolution|bad gateway|service unavailable)\b/i;

/**
 * Why nothing can start now, or null.
 * `attempts`: the artifacts that earlier runs left, one for each time that Codex was started and may have cost something.
 * `open`: all open pull requests.
 */
export function reasonToWait({ attempts, open, perDay, maxOpen, now = Date.now() }) {
  const today = attempts.filter((attempt) => isRecent(attempt, now)).length;
  if (today >= perDay) return `There were ${today} attempts in the last 24 hours already, and "per-day" allows ${perDay}.`;
  // Not those from forks, or a stranger could stop everything with a few pull requests
  const waiting = open.filter(({ head, base }) => head.ref.startsWith(BRANCHES) && head.repo?.id === base.repo.id).length;
  if (waiting >= maxOpen) return `${waiting} pull requests of sentry-to-pr are still open, and "max-open" allows ${maxOpen}. Merge or close some first.`;
  return null;
}

/** Why this issue is not worth its price, or null. */
export function reasonToSkip({ issue, report, allFilesKnown = true }) {
  if (issue.status !== 'unresolved') return `The issue is ${issue.status === 'ignored' ? 'archived' : clean(issue.status)} in Sentry.`;
  if (issue.issueCategory && issue.issueCategory !== 'error') return `This is not an error but something else: ${clean(issue.issueCategory)}.`;
  const last = report.exceptions.at(-1);
  if (!report.exceptions.some(({ frames }) => frames.length)) return 'Sentry has no stack trace for it.';
  const outage = `${last.type}: ${last.message}`.match(OUTAGE)?.[0];
  if (outage) return `This looks like an outage and not like a bug: "${outage}".`;
  if (!filesIn(report).length && allFilesKnown) {
    return 'No file in the stack trace belongs to this repository. Either the wrong repository was started, or the source maps are missing in Sentry.';
  }
  return null;
}

const clean = (word) => String(word).replace(/[^\w-]/g, '').slice(0, 40);

async function sentry(place, options) {
  const { SENTRY_URL, SENTRY_ORG, SENTRY_TOKEN } = process.env;
  const base = `${(SENTRY_URL || 'https://sentry.io').replace(/\/$/, '')}/api/0/organizations/${encodeURIComponent(SENTRY_ORG)}`;
  try {
    return await request(`${base}/issues/${place}`, { token: SENTRY_TOKEN, ...options });
  } catch (error) {
    const hint = {
      401: 'Sentry does not know this token. Is the secret set, and has the token expired?',
      403: 'Sentry does not let this token read the issues of this project. It needs "Issue & Event: Read" and access to the project. Is the name of the project right?',
      404: `Sentry does not find this in "${SENTRY_ORG}". Is the ${place.startsWith('?') ? '"sentry-environment"' : 'number of the issue'} right? Organizations in the EU need "sentry-url: https://de.sentry.io".`,
    }[error.status];
    throw hint ? new ApiError(error.status, hint) : error;
  }
}

/** 100 issues that fit the search, those with the most users first, and where to go on. */
async function search(cursor) {
  const { SENTRY_PROJECT, SENTRY_ENVIRONMENT, SEARCH } = process.env;
  const query = new URLSearchParams({ project: SENTRY_PROJECT, query: SEARCH, sort: 'user', limit: '100' });
  if (SENTRY_ENVIRONMENT) query.set('environment', SENTRY_ENVIRONMENT);
  if (cursor) query.set('cursor', cursor);
  const { answer, headers } = await sentry(`?${query}`, { whole: true });
  return { issues: answer, next: headers.get('link')?.match(/rel="next"; results="true"; cursor="([^"]+)"/)?.[1] };
}

/** The best example of an error, or null: Sentry keeps an issue for longer than its events. */
const readEvent = (id) =>
  sentry(`${id}/events/recommended/?collapse=adjacentEvents`).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });

async function main() {
  const { ISSUE, SENTRY_PROJECT, ALLOW_PUBLIC, PER_DAY, MAX_OPEN, SETUP, TEST_COMMAND, MINUTES, GITHUB_REPOSITORY: name, GITHUB_RUN_ID } = process.env;
  const wanted = ISSUE ? issueNumber(ISSUE) : null;
  if (ISSUE && !wanted) fail('"issue" has to be the number of a Sentry issue or its address.');
  if (!ISSUE && !SENTRY_PROJECT) fail('Give this either an "issue", or a "sentry-project" to look for one.');
  if (Number(MINUTES) > 50) fail('"test-minutes" can be 50 at most, because the tests run up to three times in one job.');
  const force = process.env.FORCE === 'true' && Boolean(wanted); // or the search would take the same issue every time

  const repository = await github(`repos/${name}`);
  if (!repository.private && ALLOW_PUBLIC !== 'true') {
    fail('This repository is public, so everybody could read what Sentry recorded in the logs of this workflow. Set "allow-public" if that is fine.');
  }
  /** What earlier runs left under this name, but not what a pull request from a fork has put there. */
  const artifacts = async (artifact) =>
    (await githubList(`repos/${name}/actions/artifacts?name=${artifact}`, 'artifacts')).filter(({ workflow_run: run }) => run?.head_repository_id === repository.id);
  // Somebody who starts this same run again wants another attempt
  const earlier = async (artifact) => (await artifacts(artifact)).filter(({ workflow_run: run }) => String(run.id) !== GITHUB_RUN_ID);

  // Every start counts as paid, unless the same run left a note later that Codex could not even begin. The other way
  // round, an attempt that breaks off without a note would be paid again every hour.
  const notes = new Map((await artifacts('sentry-free')).map(({ workflow_run: run, created_at }) => [run.id, created_at]));
  const isPaid = ({ workflow_run: run, created_at }) => !(notes.get(run.id) >= created_at);

  const [attempts, open] = await Promise.all([artifacts('sentry-attempt'), githubList(`repos/${name}/pulls?state=open`)]);
  const notNow = (reason) => {
    output({ go: false });
    summary(`### Not now\n\n${reason}`);
    // Somebody asked for this issue, and a green run would look as if it had been taken care of
    return wanted ? fail(reason) : undefined;
  };
  const wait = reasonToWait({ attempts: attempts.filter(isPaid), open, perDay: Number(PER_DAY || 10), maxOpen: Number(MAX_OPEN || 5) });
  if (wait) return notNow(wait);

  // All jobs work on this commit, even if somebody pushes in the meantime
  const { sha } = await github(`repos/${name}/commits/${encodeURIComponent(repository.default_branch)}`);
  // Tests that fail by themselves need another commit, and not another try every hour. The note is only about this commit
  // with these settings: there can be several applications in one repository, and somebody can try other settings on a branch
  const red = `sentry-red-${createHash('sha256').update(JSON.stringify([sha, SENTRY_PROJECT, SETUP, TEST_COMMAND, MINUTES])).digest('hex').slice(0, 16)}`;
  if (!force && (await earlier(red)).filter((note) => isRecent(note)).length >= 3) {
    return notNow('The tests of the latest commit failed three times within 24 hours, although nothing was changed yet. So this waits for another commit, or until a day has passed. If they only failed by chance, start it by hand with an issue and "force". The tests then run once more, and Codex starts if they pass.');
  }
  const tree = await github(`repos/${name}/git/trees/${sha}?recursive=1`);
  const files = tree.tree.filter(({ type }) => type === 'blob').map((file) => file.path);

  /** The issue with a report about it, or the reason why it is not worth an attempt. */
  async function look(id) {
    const starts = await earlier(`sentry-${id}`);
    if (!force && starts.some(isPaid)) return { reason: 'It was tried before. Start it by hand with "force" to try again.' };
    if (!wanted && starts.filter((start) => isRecent(start)).length >= 3) return { reason: 'Codex could not begin with it three times within a day, so now it is the turn of the others.' };
    const [issue, event] = await Promise.all([sentry(`${id}/`), readEvent(id)]);
    if (!event) return { reason: 'Sentry has no event of it any more. How long it keeps them depends on your plan.' };
    const report = toReport(issue, event, files);
    if (force) return { issue, report };
    const reason = reasonToSkip({ issue, report, allFilesKnown: !tree.truncated });
    if (reason) return { reason };
    const pulls = await github(`repos/${name}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${repository.owner.login}:${branchFor(issue.shortId)}`)}`);
    return pulls.length ? { reason: `There is a pull request for it already: ${pulls[0].html_url}` } : { issue, report };
  }

  const passedOver = [];
  /** The one issue that this is about, or what the search finds. */
  async function* candidates() {
    if (wanted) return yield { id: wanted, shortId: wanted };
    let cursor;
    for (let page = 1; page <= PAGES; page += 1) {
      const { issues, next } = await search(cursor);
      yield* issues;
      if (!next) return;
      cursor = next;
    }
    passedOver.push(`- Sentry has more, but this only looks at ${PAGES * 100}. Archive in Sentry what you do not want to have fixed.`);
  }

  let odd = 0;
  for await (const { id, shortId } of candidates()) {
    const { issue, report, reason } = await look(id).catch((error) => {
      // One odd issue must not stand in the way of all others. But if that goes on, or concerns the token, it is not the issue
      if (wanted || [401, 403, 429].includes(error.status) || (odd += 1) > 3) throw error;
      return { reason: error.message };
    });
    if (report) {
      writeBrief(issue, report, repository.default_branch);
      output({ go: true, id, sha, red });
      return summary(`### ${issue.shortId}: starting an attempt\n\nThe stack trace points to ${filesIn(report).map((file) => `\`${file}\``).join(', ') || 'no file of this repository'}.`);
    }
    passedOver.push(`- ${shortId}: ${reason}`);
  }
  output({ go: false });
  summary(`### Nothing to do\n\n${passedOver.join('\n') || `Sentry has no issue that fits the search. Project: ${SENTRY_PROJECT}, environment: ${process.env.SENTRY_ENVIRONMENT || 'all'}.`}`);
}

/** Everything that the other jobs need. They get it by its number, so no job in between can put something else there. */
function writeBrief(issue, report, base) {
  const { OUT, TEST_COMMAND } = process.env;
  const root = path.join(import.meta.dirname, '..');
  mkdirSync(OUT, { recursive: true });
  cpSync(path.join(root, 'scripts'), path.join(OUT, 'scripts'), { recursive: true });
  for (const file of ['answer.schema.json', 'codex.toml']) copyFileSync(path.join(root, file), path.join(OUT, file));
  const test = TEST_COMMAND // the first part is explained in the prompt
    ? `Run the tests with \`unset $(compgen -e | grep -i proxy); ${TEST_COMMAND}\`. They have to pass. Before you started, all of them did, in a container on this machine. Your sandbox is stricter, so if one cannot run in it, leave that test alone and name it in "doubts". In the end, the tests as they are now run against your fix, too.`
    : 'There is no command for tests here, so say in "doubts" how the reviewer can verify the fix.';
  const prompt = readFileSync(path.join(root, 'prompt.md'), 'utf8').replace('{{test}}', () => test).replace('{{report}}', () => toText(report));
  writeFileSync(path.join(OUT, 'prompt.md'), prompt);
  const { id, shortId, permalink: url, count, userCount, firstSeen } = issue;
  writeFileSync(path.join(OUT, 'issue.json'), JSON.stringify({ id, shortId, url, count, userCount, firstSeen, branch: branchFor(shortId), base }, null, 1));
}

if (isMain(import.meta)) await main().catch((error) => fail(error.message));
