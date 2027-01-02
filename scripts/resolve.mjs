// Marks errors as resolved in Sentry when their fix arrives in the branch that goes live. That can be days after the merge, if
// there is another branch in between. Before that, the error still happens, and Sentry would call it one that has come back.
//
// It reads the messages of the new commits. Those of sentry-to-pr say "Fixes SHOP-1A", and people can write that as well. There
// is no AI in here, and nothing from the application's repository runs.

import { setTimeout as sleep } from 'node:timers/promises';
import { sentry } from './collect.mjs';
import { fail, githubList, isMain, summary } from './common.mjs';

/** The short names of the issues that these messages fix, with the same words that Sentry knows. Code does not count. */
export function fixedBy(messages) {
  const words = messages.map((message) => message.replace(/^(~{3,}|`{3,})[^]*?^\1/gm, '').replace(/`[^`\n]*`/g, ''));
  const found = words.flatMap((message) => [...message.matchAll(/\b(?:[Ff]ix(?:e[sd])?|[Cc]lose[sd]?|[Rr]esolve[sd]?):?\s+([A-Z0-9][A-Z0-9_-]*-[A-Z0-9]+)\b/g)]);
  return [...new Set(found.map(([, name]) => name))];
}

/** The issue, or null for a name of another tracker, or one that this token may not see. */
async function read(name) {
  try { return await sentry(`${name}/`); } catch (error) {
    if ([403, 404].includes(error.status)) return null;
    throw error;
  }
}

async function resolve(name) {
  const issue = await read(name); // somebody can have changed it in the meantime
  if (issue?.status !== 'unresolved') return 'it is not open any more';
  try { await sentry(`${issue.id}/`, { method: 'PUT', body: { status: 'resolved' } }); } catch (error) {
    if (error.status === 403) throw new Error('Sentry does not let this token change issues. It needs "Issue & Event: Read & Write". A token keeps the permissions that it had when it was created, so create a new one.');
    throw error;
  }
  return `resolved: ${issue.permalink}`;
}

async function main() {
  const { GITHUB_REPOSITORY: repository, BEFORE, AFTER, WAIT_MINUTES } = process.env;
  if (!/[1-9a-f]/.test(BEFORE)) return summary('This branch is new, so nobody knows what has just arrived in it.');
  const commits = await githubList(`repos/${repository}/compare/${BEFORE}...${AFTER}?`, 'commits');
  const names = fixedBy(commits.map(({ commit }) => commit.message));
  const issues = new Map();
  for (const name of names) issues.set(name, await read(name));
  const open = names.filter((name) => issues.get(name)?.status === 'unresolved');
  const others = names.filter((name) => !open.includes(name));
  const rest = others.length ? `\n\nNot open, or not in Sentry for this token: ${others.join(', ')}.` : '';
  if (!open.length) return summary(`None of the new commits fixes an open issue in Sentry.${rest}`);

  await sleep(Number(WAIT_MINUTES || 10) * 60_000); // until it is live
  const problems = [];
  const lines = [];
  for (const name of open) {
    // One that does not work must not keep the others open
    lines.push(`- ${name}: ${await resolve(name).catch((error) => { problems.push(error.message); return error.message; })}`);
  }
  summary(`### What this push has fixed\n\n${lines.join('\n')}${rest}`);
  return problems.length ? fail(problems[0]) : undefined;
}

if (isMain(import.meta)) await main().catch((error) => fail(error.message));
