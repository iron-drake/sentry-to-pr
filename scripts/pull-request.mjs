// What a patch may contain, and how the agent's words get into a pull request.

import { isTest } from './check.mjs';

/**
 * Files that the agent may not touch, because a change there works before anybody has read it (CI, previews, install
 * scripts, dependencies), or steers the next agent. A fix that needs one of them is a job for a person.
 */
const PROTECTED = [
  // CI, git, editors, containers
  /(?:^|\/)\.(?:github|gitlab|circleci|buildkite|semaphore|teamcity|woodpecker|gitea|forgejo|husky|devcontainer|vscode|idea)\//,
  /(?:^|\/)(?:\.(?:gitlab-ci|travis|drone|cirrus|woodpecker|appveyor)|appveyor|azure-pipelines|bitbucket-pipelines|buildspec|cloudbuild|codemagic|bitrise|action|lefthook|\.pre-commit-config)\.ya?ml$|(?:^|\/)(?:Jenkinsfile[^/]*|CODEOWNERS)$/i,
  // Services that build a preview of every pull request, such as Netlify and Vercel
  /(?:^|\/)(?:(?:netlify|fly|railway|wrangler)\.toml|(?:vercel|now|app|firebase|railway|wrangler)\.jsonc?|vercel\.[cm]?[jt]s|(?:render|amplify)\.ya?ml|Procfile)$/i,
  /(?:^|\/)\.git[^/]*$/,
  /(?:^|\/)(?:Dockerfile[^/]*|Containerfile[^/]*|[^/]+\.dockerfile|(?:docker-)?compose[^/]*\.ya?ml|(?:GNU)?makefile|justfile|Taskfile\.ya?ml|Rakefile|(?:nox|fab)file\.py|tox\.ini)$/i,
  // Dependencies and what runs when they are installed
  /(?:^|\/)(?:node_modules\/|\.cargo\/|bunfig\.toml$)/,
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|bun\.lockb?|deno\.(?:jsonc?|lock)|\.npmrc|\.yarnrc(?:\.yml)?|\.yarn\/.*|\.pnp\.[^/]+|\.pnpmfile\.c?js)$/,
  /(?:^|\/)(?:requirements[^/]*\.(?:txt|in)|pyproject\.toml|uv\.(?:lock|toml)|poetry\.lock|pdm\.lock|Pipfile(?:\.lock)?|setup\.(?:py|cfg)|pip\.conf|[^/]+\.pth|(?:site|user)customize\.py)$/,
  /(?:^|\/)(?:go\.(?:mod|sum|work)|Cargo\.(?:toml|lock)|build\.rs|Gemfile(?:\.lock)?|[^/]+\.gemspec|composer\.(?:json|lock)|mix\.(?:exs|lock)|pubspec\.(?:yaml|lock))$/,
  /(?:^|\/)(?:Podfile(?:\.lock)?|Cartfile[^/]*|Package\.(?:swift|resolved)|[^/]+\.sbt|environment\.ya?ml|flake\.(?:nix|lock)|conanfile\.(?:py|txt)|vcpkg\.json|stack\.yaml(?:\.lock)?|[^/]+\.cabal)$/,
  /(?:^|\/)(?:pom\.xml|[^/]+\.gradle(?:\.kts)?|gradle\.properties|gradlew(?:\.bat)?|gradle\/.*|[^/]+\.(?:cs|fs|vb)proj|[^/]+\.(?:props|targets)|packages\.lock\.json|nuget\.config)$/i,
  // Instructions and settings of agents. In the job "learn", Codex also follows what people have written for people
  /(?:^|\/)(?:README|CONTRIBUTING)(?:[^/]*\.(?:mdx?|markdown|rst|txt|a(?:scii)?doc|rdoc|org))?$|(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)[^/]*\.md$|(?:^|\/)\.(?:codex|claude|cursor|agents|gemini|windsurf|clinerules|continue|mcp)[^/]*(?:\/|$)|(?:^|\/)(?:copilot-instructions\.md|SKILL\.md)$/i,
  // Settings with secrets
  /(?:^|\/)\.env[^/]*$/,
];

export const LIMITS = { files: 10, lines: 400 };

/**
 * What is wrong with a patch, or null.
 * `changes`: { path, status, mode, added, deleted }, as git reports them; `added` is null for binary files.
 */
export function objection(changes, more = []) {
  if (!changes.length) return 'The patch is empty.';
  if (changes.length > LIMITS.files) return `It changes ${changes.length} files. More than ${LIMITS.files} are too many for a fix that nobody asked for.`;
  const guarded = changes.filter(({ path }) => [...PROTECTED, ...more].some((pattern) => pattern.test(path)));
  if (guarded.length) return `It changes files that only people may change: ${guarded.map(({ path }) => code(path)).join(', ')}.`;
  const lost = changes.filter(({ path, status }) => status === 'D' && isTest(path));
  if (lost.length) return `It deletes tests, or files that belong to them: ${lost.map(({ path }) => code(path)).join(', ')}.`;
  const odd = changes.filter(({ status, mode }) => status !== 'D' && mode !== '100644' && mode !== '100755');
  if (odd.length) return `It creates links instead of files: ${odd.map(({ path }) => code(path)).join(', ')}.`;
  const runnable = changes.filter(({ status, mode }) => status === 'A' && mode === '100755');
  if (runnable.length) return `It adds programs: ${runnable.map(({ path }) => code(path)).join(', ')}.`;
  const binary = changes.filter(({ added }) => added === null);
  if (binary.length) return `It changes files that are not text: ${binary.map(({ path }) => code(path)).join(', ')}.`;
  const lines = changes.reduce((sum, { added, deleted }) => sum + added + deleted, 0);
  if (lines > LIMITS.lines) return `It changes ${lines} lines. More than ${LIMITS.lines} are too many for a fix that nobody asked for.`;
  return null;
}

// ---------------------------------------------------------------- text by the agent

const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff0-\ufffb\u{e0000}-\u{e0fff}]/gu;

/** Without characters that nobody can see. tool.mjs does this, too, so that Codex tries the same text that runs later. */
export const visible = (text) => String(text).replace(HIDDEN, '');

export const code = (text) => `\`${String(text).replace(HIDDEN, '').replaceAll('`', "'").replace(/\s+/g, ' ').slice(0, 200)}\``;

/**
 * The agent's words as plain text for a pull request: no links, pictures, HTML or mentions, and nothing that closes
 * other issues. Only `code` stays what it is. The agent has read text by strangers, and this one is read by people
 * who trust their own repository.
 */
export function prose(value, max = 1500) {
  const text = String(value ?? '').replace(HIDDEN, '').trim();
  const short = text.length > max ? `${text.slice(0, max)} …` : text;
  return short
    .split(/(`[^`\n]+`)/)
    .map((part, index) => (index % 2 ? defuse(part) : escape(part)))
    .join('')
    .replace(/\n{3,}/g, '\n\n');
}

const escape = (text) =>
  text
    .replace(/[\\`*_{}[\]()<>#+!|~$:&=-]/g, '\\$&')
    .replaceAll('@', '@\u2060') // word joiner: invisible, and "@name" is no mention any more
    .replaceAll('\\$', '<span>$</span>') // and "$x$" is no formula
    .replace(/\\#(?=\d)/g, '\\#\u2060')
    .replace(/\b(GH)(?=\\?-\d)/gi, '$1\u2060')
    .replace(/\b(www)\./gi, '$1\u2060.');

/**
 * "Fixes SHOP-2" would mark another issue as resolved in Sentry, here or through Sentry's own GitHub app, which reads on for a while
 * after such a word. So an invisible character comes in front of these names. Only title() and body() name an issue, the right one.
 */
const defuse = (text) => text.replace(/\b(?:fix|clos|resolv)(?:e[sd]?)?\b.*/gi, (rest) => rest.replace(/(?<![\w-])(?=[\w-]*-(?:[A-Z0-9]+|\w*\d\w*)(?![\w-]))/g, '\u2060'));

/** One line without markup, for the title and the commit. */
export function line(value, max) {
  const text = visible(value ?? '').replace(/\s+/g, ' ').replace(/[<>`]/g, '').trim()
    .replaceAll('@', '@\u2060').replace(/#(?=\d)/g, 'no. ').replace(/:\/\//g, ': //');
  return defuse(text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
}

/**
 * The answer of the agent, which should follow answer.schema.json, but might be anything. The script loses its hidden characters here
 * and not where people see it, so that they read what has run. Linux starts nothing with more than 128 KB.
 */
export function readAnswer(text) {
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  const word = (name) => (typeof answer?.[name] === 'string' ? answer[name] : '');
  return { fixed: answer?.fixed === true, title: word('title'), cause: word('cause'), change: word('change'), doubts: word('doubts'), script: Buffer.byteLength(word('script')) < 100_000 ? visible(word('script')).trim() : '' };
}

// ---------------------------------------------------------------- the bill

// Dollars per million tokens: input, cached input, written to the cache, output. From OpenAI's price list of 2027-01-01.
const PRICES = {
  'gpt-6.3-astra': [8, 0.4, 10, 40],
  'gpt-6.2-astra': [8, 0.4, 10, 40],
  'gpt-6.2-sol': [2, 0.1, 2.5, 10],
  'gpt-6.1-sol': [2, 0.1, 2.5, 10],
  'gpt-6.1-terra': [1, 0.05, 1.25, 5],
  'gpt-6-luna': [0.1, 0.01, 0.125, 0.5],
};

export function price(model, tokens) {
  const rates = PRICES[model];
  if (!rates || !tokens) return null;
  const [input, cached, written, output] = [tokens.input, tokens.cached, tokens.written, tokens.output].map((count) => Number(count) || 0);
  return ((input - cached - written) * rates[0] + cached * rates[1] + written * rates[2] + output * rates[3]) / 1e6;
}

export function bill({ model, tokens } = {}) {
  if (!tokens) return code(model ?? 'unknown model');
  const dollars = price(model, tokens);
  const total = Math.round((Number(tokens.input) + Number(tokens.output)) / 1000);
  return `${code(model)}, ${total}k tokens${dollars === null ? '' : `, about $${dollars.toFixed(2)}`}`;
}

// ---------------------------------------------------------------- the pull request

/** A list of files that says what has happened to them. */
const list = (changes) =>
  changes.map(({ path, status, added, deleted }) => `${code(path)} (${{ A: 'new', D: 'deleted' }[status] ?? `+${added} −${deleted}`})`).join(', ');

/** Why no test could show anything. `says`: whether test.sh says itself that it runs no tests, see try.mjs. */
function whyNot({ before, says }) {
  if (before === 'setup') return 'This project could not be installed here, although nothing was changed yet.';
  if (says || ['none', 'builds', '', undefined].includes(before)) return 'This project has no tests that run here.';
  return 'The tests of this project did not work here, although nothing was changed yet.';
}
const ONLY_BUILT = '`test.sh` only builds the application or checks its syntax, and that still works with this change.';

/**
 * What the script of the agent has shown, if there is no new test for the error. `check`: { without, with, nonsense }, each as below,
 * and before, tested and says. `shown`: what it has printed without the fix and with it. `fix`: the changed files.
 *
 * The agent has written this script, and nobody has read it yet. So this only says what it did, and not what that proves.
 */
export function shownBy(check, shown, script, fix) {
  const notes = [
    check.without === 'pass'
      ? 'But it **also passes without this change**, so it proves nothing about the error.'
      : 'It **fails without this change, and passes with it**, on a fresh machine and not on the agent’s.',
    check.without !== 'pass' && fix.some(({ status }) => status === 'A') && 'New files were missing then, and that alone can make it fail.',
    check.nonsense === 'pass' && 'But it **also passes with a line of nonsense at the beginning and at the end of the changed files**. So it may only take a part out of them, or not use them at all.',
    'Nobody but the agent has decided what it plays. So read it, and try the change in the real application, too.',
  ];
  return [
    `${check.tested ? 'For the error itself, the agent has written a script' : `**${whyNot(check)}** So the agent has written a script`} that is meant to run the changed code, with stand-ins for what is missing. ${notes.filter(Boolean).join(' ')}`,
    ...[['Without this change', shown.without], ['With it', shown.with]].map(([name, text]) => `${name}, it prints:\n\n${defuse(block(text || '(lost, because GitHub drops everything that contains a secret)', { language: '' }))}`),
    `<details><summary>The script</summary>\n\n${defuse(block(script, { max: 10_000 }))}\n\n</details>`, // GitHub takes 65,536 characters, with the two others
    check.before === 'builds' && !check.tested && ONLY_BUILT,
  ].filter(Boolean).join('\n\n');
}

/**
 * What the tests have shown. `check`: { before, without, with, old }, each "pass", "fail", "timeout", "none" or empty, and
 * `tested` and `says`, see isTested and saysNoTests in try.mjs. `fix` and `tests` come from sortOut. It only says which changes were left out in which run.
 * Which file is a test is a guess.
 */
export function findings(check, { fix, tests }) {
  if (!check.with || check.with === 'none') {
    if (check.before === 'none' || !check.before) return '**Nothing was tested.** Codex has found no tests in this project, or not how they run.';
    const more = !check.says || check.before === 'setup' ? 'Codex looks at that again in one of the next runs.'
      : check.before === 'blind' ? 'And its `test.sh` would not notice a mistake.' : 'Its build or the check of its syntax has failed before the change already.';
    return `**Nothing was tested.** ${whyNot(check)} ${more}`;
  }
  if (!check.tested) return `**${whyNot(check)}** ${ONLY_BUILT} The agent found no way to show more than that, so try it yourself.`;
  if (check.before === 'builds') return 'The application can still be built with this change. But `test.sh` uses **no file of the tests**, so maybe none has run.';
  if (tests.length && !fix.length) return `The tests pass with this change. But **every changed file looks like a part of the tests**, so they could not run without the fix: ${list(tests)}.`;
  const first = {
    fail: `The tests **fail without the changes to ${list(fix)}, and pass with them**.${fix.some(({ status }) => status === 'A') ? ' New files were missing then, and that alone can make a test fail.' : ''}`,
    pass: `The tests pass with this change. But **they also pass without the changes to ${list(fix)}**, so they prove nothing about the error.`,
    timeout: `The tests pass with this change. **Without the changes to ${list(fix)}, they did not end in time.** That can be the error, or just a slow start.`,
  }[check.without] ?? 'The tests pass with this change. **No new test was found for the error.**';
  const look = 'An old test may not fit the fix, or `test.sh` also checks something like the coverage. Look at these files first, and at the log of the run.';
  const second = {
    pass: `With the fix, they also pass without the changes to ${list(tests)}.`,
    fail: `**But with the fix, they fail without the changes to ${list(tests)}.** ${look}`,
    timeout: `**But with the fix, they did not end in time without the changes to ${list(tests)}.** ${look}`,
  }[check.old];
  return [`${first} All runs were on a fresh machine, not on the agent’s.`, second].filter(Boolean).join('\n\n');
}

export const title = (answer, issue) => `${line(answer.title, 72) || 'Fix an error from Sentry'} (${issue.shortId})`;

/** A script as a block of code. It cannot end that itself, because the line at the end is longer than any such line in it. */
export function block(script, { max = 15_000, language = 'bash' } = {}) {
  const text = script.replace(HIDDEN, '').trim();
  const line = '~'.repeat(Math.max(8, ...[...text.matchAll(/~+/g)].map(([tildes]) => tildes.length + 1)));
  return `${line}${language}\n${text.slice(0, max)}${text.length > max ? '\n# ... and more. The whole script is in the files of the run' : ''}\n${line}`;
}

/** The two scripts that Codex has written in the job "learn", and what it has said about them. Nobody else has chosen these tests. */
export const show = ({ setup, test, note }) => [
  '<details><summary>How Codex installs and tests this project</summary>',
  prose(note),
  ...[['It runs this on a new machine', setup], ['And this without a network', test]].filter(([, text]) => text.trim()).map(([name, text]) => `${name}:\n\n${block(text)}`),
  'If something is wrong, write into the `AGENTS.md` or `CLAUDE.md` in the root folder how it has to be. Then Codex looks again.',
  '</details>',
].filter(Boolean).join('\n\n');

export function body({ answer, issue, results, scripts, usage, run }) {
  const seen = [`seen ${Number(issue.count) || 'a few'} times`, issue.userCount && `by ${Number(issue.userCount)} users`].filter(Boolean).join(' ');
  return [
    `Fixes ${issue.shortId}`,
    `**Cause.** ${prose(answer.cause) || 'The agent gave none.'}`,
    `**Change.** ${prose(answer.change) || 'The agent gave no description.'}`,
    answer.doubts.trim() && `**To check.** ${prose(answer.doubts)}`,
    results,
    (scripts?.setup || scripts?.test || scripts?.note) && show(scripts),
    '---',
    `[The error in Sentry](${issue.url}), ${seen}, first on ${String(issue.firstSeen).slice(0, 10)} · [This run](${run}) · ${bill(usage)}`,
    'Written by an AI that read an error report, and parts of such reports come from outside. Please read it like a pull request from somebody you do not know. Workflows on GitHub wait until you approve them.',
  ].filter(Boolean).join('\n\n');
}
