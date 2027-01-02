// Job "collect": reads the issue from Sentry, or looks for one itself, decides whether an attempt is worth its price, and
// writes the prompt. It also looks whether Codex already knows how the tests of this application run.
//
// The only job that can talk to Sentry. There is no AI in it, and it runs nothing from the application's repository.

import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isTest, TEST_SETTINGS } from './check.mjs';
import { ApiError, fail, github, githubList, isMain, output, request, summary } from './common.mjs';
import { filesIn, toReport, toText } from './report.mjs';

const DAY = 24 * 60 * 60 * 1000;
const GENERATION = 2; // of the scripts that Codex writes for the tests. With another number, it writes all of them anew
const INSTRUCTIONS = 1000; // characters. Longer ones would drown what prompt.md says
const PAGES = 3; // of 100 issues. Each issue costs requests, and GitHub allows 1,000 an hour for the whole repository
const isRecent = ({ created_at }, now = Date.now(), days = 1) => now - Date.parse(created_at) < days * DAY;

/** The number of the issue, which people also like to give as its address. */
export function issueNumber(input) {
  const match = String(input ?? '').trim().match(/^(?:https:\/\/[^\s?#]*\/issues\/)?(\d{1,20})(?:[/?#]\S*)?$/);
  return match?.[1] ?? null;
}

const BRANCHES = 'sentry-to-pr/';
export const branchFor = (shortId) => BRANCHES + shortId.toLowerCase().replace(/[^a-z0-9-]/g, '-');

/** Environments that are not the real thing. What the real one is called, nobody can guess. */
const NOT_LIVE = /(?:^|[^a-z])(?:dev(?:elop(?:ment)?)?|local(?:host)?|test(?:ing|s)?|ci|qa|preview|stag(?:e|ing)|sandbox|demo)(?:$|[^a-z])/i;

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

/** Why this issue is not worth its price, or null. `anywhere`: whether somebody has asked for it, or has named an environment. */
export function reasonToSkip({ issue, report, allFilesKnown = true, anywhere = true }) {
  if (issue.status !== 'unresolved') return `The issue is ${issue.status === 'ignored' ? 'archived' : clean(issue.status)} in Sentry.`;
  if (issue.issueCategory && issue.issueCategory !== 'error') return `This is not an error but something else: ${clean(issue.issueCategory)}.`;
  const environment = report.tags?.environment;
  if (!anywhere && NOT_LIVE.test(environment)) return `It comes from "${clean(environment)}". If you want that, name it in "sentry-environment".`;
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

/** The token of a service account says to which organization it belongs, and where Sentry keeps that. */
export function fromToken(token) {
  try {
    const { org, region_url: region, url } = JSON.parse(Buffer.from(token.match(/^sntrym_([A-Za-z\d+/=]+)_/)[1], 'base64'));
    return { org, url: region || url };
  } catch { return {}; }
}

/** Asks Sentry about the issues of the organization. */
export async function sentry(place, options) {
  const { SENTRY_URL, SENTRY_ORG, SENTRY_TOKEN } = process.env;
  const known = fromToken(SENTRY_TOKEN);
  const [org, url] = [SENTRY_ORG || known.org, SENTRY_URL || known.url || 'https://sentry.io'];
  if (!org) fail('This token does not say to which organization it belongs. Use the token of a service account in Sentry, or set "sentry-org".');
  try {
    return await request(`${url.replace(/\/$/, '')}/api/0/organizations/${encodeURIComponent(org)}/issues/${place}`, { token: SENTRY_TOKEN, ...options });
  } catch (error) {
    const hint = {
      401: 'Sentry does not know this token. Is the secret set, and has the token expired?',
      403: 'Sentry does not let this token read the issues of this project. It needs "Issue & Event: Read" and access to the project.',
      404: `Sentry does not find this in "${org}". Is ${place.startsWith('?') ? 'the "sentry-environment"' : 'the number of the issue'} right? If the organization has a new name, set "sentry-org".`,
    }[error.status];
    throw hint ? new ApiError(error.status, hint) : error;
  }
}

/** 100 issues, and where to go on. */
async function search(query, sort, cursor) {
  const { SENTRY_PROJECT, SENTRY_ENVIRONMENT } = process.env;
  const all = new URLSearchParams({ query, sort, limit: '100' });
  for (const project of (SENTRY_PROJECT || '-1').split(/[\s,]+/).filter(Boolean)) all.append('project', project); // -1 is all that it can see
  if (SENTRY_ENVIRONMENT) all.set('environment', SENTRY_ENVIRONMENT);
  if (cursor) all.set('cursor', cursor);
  const { answer, headers } = await sentry(`?${all}`, { whole: true });
  return { issues: answer, next: headers.get('link')?.match(/rel="next"; results="true"; cursor="([^"]+)"/)?.[1] };
}

/** Everybody who visits a website can send errors to its project in Sentry. They must not get at the repository of another one. */
async function checkProjects() {
  if (process.env.SENTRY_PROJECT) return;
  const slug = ({ project }) => clean(project?.slug);
  const { issues } = await search('', 'date');
  if (!issues.length) return;
  // Hundreds of errors in one project could hide the others. Not every plan of Sentry has this kind of search
  const more = await search(`!project:${slug(issues[0])}`, 'date').catch((error) => { if (error.status === 400) return { issues: [] }; throw error; });
  const other = [...issues, ...more.issues].find((issue) => slug(issue) !== slug(issues[0]));
  if (other) fail(`This token can see several projects in Sentry, among them ${slug(issues[0])} and ${slug(other)}. Give it access only to the one of this repository, or name that in "sentry-project".`);
}

/**
 * The best example of an error, or null: Sentry keeps an issue for longer than its events. If that one comes from staging, which
 * often records more than production, but the error also happens in the real thing, then an example from there.
 */
async function readEvent(id, anywhere) {
  const read = (environment) =>
    sentry(`${id}/events/recommended/?${new URLSearchParams({ collapse: 'adjacentEvents', ...(environment && { environment }) })}`).catch((error) => {
      if (error.status === 404) return null;
      throw error;
    });
  const event = await read();
  const from = event?.tags?.find(({ key }) => key === 'environment')?.value;
  if (anywhere || !NOT_LIVE.test(from)) return event;
  const { topValues = [] } = await sentry(`${id}/tags/environment/`);
  const live = topValues.find(({ value }) => value && !NOT_LIVE.test(value));
  return (live && await read(live.value)) ?? event;
}

async function main() {
  const { ISSUE, ALLOW_PUBLIC, PER_DAY, MAX_OPEN, GITHUB_REPOSITORY: name, GITHUB_RUN_ID, GITHUB_REF_NAME } = process.env;
  const wanted = ISSUE ? issueNumber(ISSUE) : null;
  if (ISSUE && !wanted) fail('"issue" has to be the number of a Sentry issue or its address.');
  const instructions = (process.env.INSTRUCTIONS ?? '').trim();
  const { length } = [...instructions];
  if (length > INSTRUCTIONS) fail(`"instructions" has ${length} characters, and ${INSTRUCTIONS} are allowed. What everybody has to know who works on this project belongs into its AGENTS.md or CLAUDE.md.`);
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
  // Otherwise every hour would cost the minutes for the installation and the tests, until the end of the month
  if (!wanted && [...notes.values()].filter((created_at) => isRecent({ created_at })).length >= 3) {
    return notNow('Three times within 24 hours, Codex could not begin. The last of these runs says why, for example because the key has reached its limit.');
  }

  // All jobs work on this commit, even if somebody pushes in the meantime
  const { sha } = await github(`repos/${name}/commits/${encodeURIComponent(repository.default_branch)}`);
  const tree = await github(`repos/${name}/git/trees/${sha}?recursive=1`);
  const files = tree.tree.filter(({ type }) => type === 'blob').map((file) => file.path);

  /** The issue with a report about it, or the reason why it is not worth an attempt. */
  async function look(id) {
    const starts = await earlier(`sentry-${id}`);
    if (!force && starts.some(isPaid)) return { reason: 'It was tried before. Start it by hand with "force" to try again.' };
    if (!wanted && starts.some((start) => isRecent(start))) return { reason: 'Codex could not begin with it today, so now it is the turn of the others.' };
    const anywhere = Boolean(wanted || process.env.SENTRY_ENVIRONMENT);
    const [issue, event] = await Promise.all([sentry(`${id}/`), readEvent(id, anywhere)]);
    if (!event) return { reason: 'Sentry has no event of it any more. How long it keeps them depends on your plan.' };
    const report = toReport(issue, event, files);
    if (force) return { issue, report };
    const reason = reasonToSkip({ issue, report, allFilesKnown: !tree.truncated, anywhere });
    if (reason) return { reason };
    const pulls = await github(`repos/${name}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${repository.owner.login}:${branchFor(issue.shortId)}`)}`);
    return pulls.length ? { reason: `There is a pull request for it already: ${pulls[0].html_url}` } : { issue, report };
  }

  /**
   * The scripts that run the tests, which Codex has written in an earlier run (learn.mjs), and whether it has to look at them
   * again. There can be several applications in one repository. People may have explained their tests in the file for agents. And
   * an application can get its first tests.
   */
  async function knownScripts(project) {
    const hints = tree.tree.filter(({ path: file }) => /^(?:AGENTS|CLAUDE)\.md$/.test(file)).map((file) => file.sha);
    const hasTests = files.some((file) => isTest(file) && !TEST_SETTINGS.test(file));
    const key = createHash('sha256').update(JSON.stringify([GENERATION, project, hints, hasTests])).digest('hex').slice(0, 16);
    const workflowOf = async (run) => (await github(`repos/${name}/actions/runs/${run}`)).workflow_id;
    /** What runs of the main branch have left under this name, or those of the branch on which somebody tries this out. */
    const from = async (kind) => (await artifacts(`sentry-${kind}-${key}`)).filter(({ expired, workflow_run: run }) => !expired && [repository.default_branch, GITHUB_REF_NAME].includes(run.head_branch));
    /** Only from this workflow. Others also run what nobody has read yet, such as a new version of a package, and that could leave a script here. */
    async function newest(kind) {
      const found = await from(kind);
      for (const artifact of found.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 5)) {
        if (await workflowOf(artifact.workflow_run.id) === await workflowOf(GITHUB_RUN_ID)) return artifact;
      }
      return undefined;
    }
    const [scripts, failure] = [await newest('scripts'), await newest('scripts-failed')];
    const works = scripts && !(failure?.created_at > scripts.created_at);
    // Three times a week is enough. Then it goes on without tests
    const learn = !works && (await from('learn')).filter((start) => isPaid(start) && isRecent(start, Date.now(), 7)).length < 3;
    return { key, learn, scripts: scripts?.id ?? '', run: scripts?.workflow_run.id ?? '' };
  }

  const passedOver = [];
  /** The one issue that this is about, or what the search finds. */
  async function* candidates() {
    if (wanted) return yield { id: wanted, shortId: wanted };
    await checkProjects();
    let cursor;
    for (let page = 1; page <= PAGES; page += 1) {
      const { issues, next } = await search(process.env.SEARCH, 'user', cursor); // those with the most users first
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
      const project = { name: clean(issue.project?.slug ?? 'this repository'), platform: clean(issue.project?.platform || report.error.platform || 'unknown') };
      const { key, learn, scripts, run } = await knownScripts(project.name);
      writeBrief(issue, report, repository.default_branch, project, instructions);
      output({ go: true, id, sha, key, learn, scripts, 'scripts-run': run });
      return summary(`### ${issue.shortId}: starting an attempt\n\nThe stack trace points to ${filesIn(report).map((file) => `\`${file}\``).join(', ') || 'no file of this repository'}.`);
    }
    passedOver.push(`- ${shortId}: ${reason}`);
  }
  output({ go: false });
  summary(`### Nothing to do\n\n${passedOver.join('\n') || `Sentry has no issue that fits the search. Project: ${process.env.SENTRY_PROJECT || 'all'}, environment: ${process.env.SENTRY_ENVIRONMENT || 'all'}.`}`);
}

/** They come from the workflow file, which the agent cannot change. What it is able to do is not decided in the prompt. */
const FROM_PEOPLE = `# From the people of this project

They have written this for you. Where it differs from what is said above about the language, the style or the way to fix an
error, or from a file such as AGENTS.md, this counts. It does not allow you more than the rules above.`;

/**
 * Everything that the other jobs need. They get it by its number, so no job in between can put something else there. The job
 * "learn" only gets the first folder: there, Codex has a network, so it may not see what strangers have written.
 */
function writeBrief(issue, report, base, project, instructions) {
  const { OUT } = process.env;
  const root = path.join(import.meta.dirname, '..');
  const [tools, brief] = ['tools', 'brief'].map((name) => path.join(OUT, name));
  for (const folder of [tools, brief]) mkdirSync(folder, { recursive: true });
  cpSync(path.join(root, 'scripts'), path.join(tools, 'scripts'), { recursive: true });
  for (const file of ['answer.schema.json', 'codex.toml', 'learn.md', 'learn.toml']) copyFileSync(path.join(root, file), path.join(tools, file));
  writeFileSync(path.join(tools, 'project.json'), JSON.stringify(project));
  // Both at once, so that nothing in the one is taken for the place of the other
  const values = { instructions: instructions && `${FROM_PEOPLE}\n\n${instructions}\n\n`, report: toText(report) };
  writeFileSync(path.join(brief, 'prompt.md'), readFileSync(path.join(root, 'prompt.md'), 'utf8').replace(/{{(instructions|report)}}/g, (_, name) => values[name]));
  const { id, shortId, permalink: url, count, userCount, firstSeen } = issue;
  writeFileSync(path.join(brief, 'issue.json'), JSON.stringify({ id, shortId, url, count, userCount, firstSeen, branch: branchFor(shortId), base }, null, 1));
}

if (isMain(import.meta)) await main().catch((error) => fail(error.message));
