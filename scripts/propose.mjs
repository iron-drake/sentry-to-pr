// Job "propose": turns the patch into a draft pull request, or says why there is none.
//
// The only job that can write to the repository. There is no AI in it, and it runs nothing from the patch: it looks at
// the changes, and hands the new contents of the files to GitHub, which makes a signed commit from them.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ApiError, fail, github, isMain, output, request, summary } from './common.mjs';
import { git } from './pack.mjs';
import { fixOf, needsScript, sortOut } from './check.mjs';
import { bill, body, findings, line, objection, prose, readAnswer, shownBy, title } from './pull-request.mjs';
import { canTest, isTested, readScripts, saysNoTests } from './try.mjs';

/** Applies the patch to the index only, so not one file of it is written to the disk, and lists what it changes. */
export function changesIn(patch, cwd) {
  git(['apply', '--cached', '--binary', '--whitespace=nowarn', patch], { cwd });
  const read = (...args) => git(['diff', '--cached', '--no-renames', '-z', ...args], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const changes = new Map();
  const raw = read('--raw'); // ":100644 100644 <before> <after> M", then the path
  for (let index = 0; index < raw.length; index += 2) {
    const [, mode, , , status] = raw[index].split(' ');
    changes.set(raw[index + 1], { path: raw[index + 1], mode, status });
  }
  for (const row of read('--numstat')) { // "3\t1\tpath", and "-\t-\tpath" for binary files
    const [added, deleted, ...rest] = row.split('\t');
    Object.assign(changes.get(rest.join('\t')), added === '-' ? { added: null, deleted: null } : { added: Number(added), deleted: Number(deleted) });
  }
  return [...changes.values()];
}

export function contentOf(changes, cwd) {
  const present = changes.filter(({ status }) => status !== 'D');
  return {
    additions: present.map((change) => ({ path: change.path, contents: git(['show', `:${change.path}`], { cwd }).toString('base64') })),
    deletions: changes.filter(({ status }) => status === 'D').map((change) => ({ path: change.path })),
  };
}

/** Where somebody has copied this project into the application, a patch could change what the next agent may do. */
const ownFiles = () =>
  ['prompt.md', 'learn.md', 'learn.toml', 'answer.schema.json', 'codex.toml', ...readdirSync(import.meta.dirname).map((name) => `scripts/${name}`)]
    .map((file) => new RegExp(`^${file.replaceAll('.', '\\.')}$`));

/**
 * The commit for the new branch: the latest one, unless something has changed since the start that the patch touches, too.
 * GitHub does not let a workflow create a branch at an older commit once somebody has changed a workflow file.
 */
async function startingPoint(repository, base, head, changes) {
  const { sha } = await github(`repos/${repository}/commits/${encodeURIComponent(base)}`);
  if (sha === head) return head;
  const { status, files = [] } = await github(`repos/${repository}/compare/${head}...${sha}`);
  const touched = new Set(changes.map((change) => change.path));
  const collides = files.length >= 300 || files.some((file) => touched.has(file.filename) || touched.has(file.previous_filename)); // it lists 300 at most
  return status === 'ahead' && !collides ? sha : head;
}

async function createBranch(repository, name, sha) {
  const another = `${name}-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  for (const ref of [name, another]) {
    try {
      await github(`repos/${repository}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${ref}`, sha } });
      return ref;
    } catch (error) {
      if ([403, 404].includes(error.status)) {
        throw new Error(`GitHub does not allow a branch here. That happens if somebody has changed a workflow file and a file of this patch since the start. Start it again with "force". ${error.message}`);
      }
      if (!(error instanceof ApiError && /already exists/i.test(error.message))) throw error;
    }
  }
  throw new Error(`The branches ${name} and ${another} exist already.`);
}

/** With the API and not with "git push": the commit gets GitHub's signature, and no token is stored on the disk. */
async function commit(repository, branch, head, message, fileChanges) {
  const { data, errors } = await request(process.env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql', {
    token: process.env.GITHUB_TOKEN,
    method: 'POST',
    body: {
      query: 'mutation ($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
      variables: { input: { branch: { repositoryNameWithOwner: repository, branchName: branch }, expectedHeadOid: head, message, fileChanges } },
    },
  });
  if (errors) throw new Error(`GitHub did not take the commit: ${errors.map((error) => error.message).join(' ')}`);
  return data.createCommitOnBranch.commit.oid;
}

async function openPullRequest(repository, pull) {
  try {
    return await github(`repos/${repository}/pulls`, { method: 'POST', body: pull });
  } catch (error) {
    // Free plans have no drafts in private repositories
    if (pull.draft && /draft/i.test(error.message)) return openPullRequest(repository, { ...pull, title: `[Draft] ${pull.title}`, draft: false });
    if (/not permitted to create/i.test(error.message)) {
      throw new Error('GitHub Actions may not open pull requests here. Allow it under Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests", then run this job again.');
    }
    throw error;
  }
}

async function main() {
  const { BRIEF, WORK, SCRIPTS, TESTS, WITHOUT, WITH, OLD, SCRIPT_WITHOUT, SCRIPT_WITH, SCRIPT_NONSENSE, SHOWN_WITHOUT, SHOWN_WITH, DRAFT, PROTECT, COPIED, GITHUB_REPOSITORY: repository, GITHUB_SERVER_URL, GITHUB_RUN_ID } = process.env;
  const cwd = process.cwd();
  const json = (folder, name) => JSON.parse(readFileSync(path.join(folder, name), 'utf8'));
  const issue = json(BRIEF, 'issue.json');
  const usage = json(WORK, 'usage.json');
  const answer = readAnswer(readFileSync(path.join(WORK, 'answer.json'), 'utf8'));
  const check = { before: TESTS, without: WITHOUT, with: WITH, old: OLD };
  const scripts = readScripts(SCRIPTS);
  const state = { before: TESTS, tested: isTested(TESTS, scripts.test), says: saysNoTests(scripts.test) };

  const stop = (reason) => {
    output({ url: '' });
    summary(`### ${issue.shortId}: no pull request\n\n${reason}\n\n${bill(usage)}`);
  };
  if (!answer.fixed) return stop(`The agent gave up. ${prose(answer.cause) || 'It did not say why.'}`);

  const patch = path.join(WORK, 'fix.patch');
  if (!readFileSync(patch).length) return stop('The agent says that it fixed the error, but it changed nothing.');
  const changes = changesIn(patch, cwd);
  const more = (PROTECT ?? '').split('\n').map((pattern) => pattern.trim()).filter(Boolean).map((pattern) => new RegExp(pattern));
  if (COPIED === 'true') more.push(...ownFiles());
  const problem = objection(changes, more);
  if (problem) return stop(`The patch was refused. ${problem}\n\nIt is in the files of this run, if you want to look at it.`);
  // The runner drops a result that contains a secret, and whatever runs in that job can declare any word to be one
  const lost = (what) => stop(`${what} ran, but the result got lost, so the patch was not proposed. It is in the files of this run.`);
  if (!TESTS || (canTest(TESTS) && !(WITHOUT && WITH && OLD))) return lost('The tests');
  if (canTest(TESTS) && WITH !== 'pass') return stop(`The tests do not pass with the fix (${check.with}), so it was not proposed. The patch is in the files of this run.`);
  const ownScript = needsScript(TESTS, WITHOUT) ? answer.script : ''; // otherwise nobody has run it
  if (ownScript && !(SCRIPT_WITHOUT && SCRIPT_WITH)) return lost('The script of the agent');
  if (ownScript && SCRIPT_WITH !== 'pass') return stop(`The agent has written a script to show that its fix works, and that script does not pass (${SCRIPT_WITH}). So the fix was not proposed. Both are in the files of this run.`);

  const sorted = sortOut(changes, scripts.test);
  const results = [
    (state.tested || !ownScript) && findings({ ...check, ...state }, sorted),
    ownScript && shownBy({ ...state, without: SCRIPT_WITHOUT, with: SCRIPT_WITH, nonsense: SCRIPT_NONSENSE }, { without: SHOWN_WITHOUT, with: SHOWN_WITH }, ownScript, fixOf(changes)),
  ].filter(Boolean).join('\n\n');
  const head = await startingPoint(repository, issue.base, git(['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), changes);
  const branch = await createBranch(repository, issue.branch, head);
  const headline = title(answer, issue);
  const run = `${GITHUB_SERVER_URL}/${repository}/actions/runs/${GITHUB_RUN_ID}`;
  try {
    await commit(repository, branch, head, { headline, body: `${line(answer.cause, 600)}\n\nFixes ${issue.shortId}` }, contentOf(changes, cwd));
    const pull = await openPullRequest(repository, {
      title: headline, head: branch, base: issue.base, draft: DRAFT !== 'false', maintainer_can_modify: true,
      body: body({ answer, issue, results, scripts, usage, run }),
    });
    output({ url: pull.html_url });
    summary(`### ${issue.shortId}: ${pull.html_url}\n\n${bill(usage)}`);
  } catch (error) {
    // A branch without a pull request would only be in the way of the next attempt
    await github(`repos/${repository}/git/refs/heads/${branch}`, { method: 'DELETE' }).catch(() => {});
    throw error;
  }
}

if (isMain(import.meta)) await main().catch((error) => fail(error.message));
