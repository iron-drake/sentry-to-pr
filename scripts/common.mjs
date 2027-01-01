// What the jobs share: talking to the two APIs, and to GitHub Actions.

import { randomUUID } from 'node:crypto';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * A request with a JSON answer. Tries again when the other side is busy, because nobody watches this at night.
 * `whole`: gives back the headers as well.
 */
export async function request(url, { token, method = 'GET', body, whole = false } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'sentry-to-pr',
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (attempt < 4 && method === 'GET') { await wait(attempt); continue; }
      throw new Error(`${new URL(url).host} does not answer: ${error.cause?.message ?? error.message}`);
    }
    if (response.ok) {
      const answer = response.status === 204 ? null : await response.json();
      return whole ? { answer, headers: response.headers } : answer;
    }
    const text = (await response.text()).slice(0, 500);
    if (attempt < 4 && (response.status === 429 || (response.status >= 500 && method === 'GET'))) { await wait(attempt); continue; }
    throw new ApiError(response.status, `${method} ${url.replace(/\?.*/, '')} was answered with ${response.status}: ${text}`);
  }
}

const wait = (attempt) => new Promise((resolve) => setTimeout(resolve, 2 ** attempt * Number(process.env.RETRY_MS ?? 1000)));

export const github = (path, options) =>
  request(`${process.env.GITHUB_API_URL ?? 'https://api.github.com'}/${path}`, { token: process.env.GITHUB_TOKEN, ...options });

/** A list that GitHub splits into pages. A page can be shorter than asked for, so that alone is not the end. */
export async function githubList(path, key) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const answer = await github(`${path}&per_page=100&page=${page}`);
    const entries = key ? answer[key] : answer;
    all.push(...entries);
    if (!entries.length || page * 100 >= answer.total_count) return all; // not every list has a total
  }
}

/** Whether a script was started by itself and not loaded by a test. (import.meta.main needs Node 24.) */
export const isMain = (meta) => Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(meta.url);

/** Stops with a red run and one readable message instead of a stack trace. */
export function fail(message) {
  console.log(`::error::${escapeCommand(message)}`);
  process.exit(1);
}

// Otherwise text from outside could contain a command for the runner, such as ::set-output
const escapeCommand = (text) => String(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

export function output(values) {
  const lines = Object.entries(values).map(([name, value]) => {
    const end = randomUUID(); // cannot be guessed, so no value can end early and add a second one
    return `${name}<<${end}\n${value}\n${end}\n`;
  });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
  else console.log(values);
}

export function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  console.log(markdown);
}
