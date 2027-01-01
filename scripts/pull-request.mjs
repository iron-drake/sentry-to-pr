// What a patch may contain, and how the agent's words get into a pull request.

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
  /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|bun\.lockb?|deno\.(?:jsonc?|lock)|\.npmrc|\.yarnrc(?:\.yml)?|\.yarn\/.*|\.pnp\.[^/]+|\.pnpmfile\.c?js)$/,
  /(?:^|\/)(?:requirements[^/]*\.(?:txt|in)|pyproject\.toml|uv\.(?:lock|toml)|poetry\.lock|pdm\.lock|Pipfile(?:\.lock)?|setup\.(?:py|cfg)|pip\.conf|[^/]+\.pth|(?:site|user)customize\.py)$/,
  /(?:^|\/)(?:go\.(?:mod|sum|work)|Cargo\.(?:toml|lock)|build\.rs|Gemfile(?:\.lock)?|[^/]+\.gemspec|composer\.(?:json|lock)|mix\.(?:exs|lock)|pubspec\.(?:yaml|lock))$/,
  /(?:^|\/)(?:Podfile(?:\.lock)?|Cartfile[^/]*|Package\.(?:swift|resolved)|[^/]+\.sbt|environment\.ya?ml|flake\.(?:nix|lock)|conanfile\.(?:py|txt)|vcpkg\.json|stack\.yaml(?:\.lock)?|[^/]+\.cabal)$/,
  /(?:^|\/)(?:pom\.xml|[^/]+\.gradle(?:\.kts)?|gradle\.properties|gradlew(?:\.bat)?|gradle\/.*|[^/]+\.(?:cs|fs|vb)proj|[^/]+\.(?:props|targets)|packages\.lock\.json|nuget\.config)$/i,
  // Instructions and settings of agents
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)[^/]*\.md$|(?:^|\/)\.(?:codex|claude|cursor|agents|gemini|windsurf|clinerules|continue|mcp)[^/]*(?:\/|$)|(?:^|\/)(?:copilot-instructions\.md|SKILL\.md)$/i,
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
    .map((part, index) => (index % 2 ? part : escape(part)))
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

/** One line without markup, for the title and the commit. */
export function line(value, max) {
  const text = String(value ?? '').replace(HIDDEN, '').replace(/\s+/g, ' ').replace(/[<>`]/g, '').trim()
    .replaceAll('@', '@\u2060').replace(/#(?=\d)/g, 'no. ').replace(/:\/\//g, ': //');
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The answer of the agent, which should follow answer.schema.json, but might be anything. */
export function readAnswer(text) {
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  const word = (name) => (typeof answer?.[name] === 'string' ? answer[name] : '');
  return { fixed: answer?.fixed === true, title: word('title'), cause: word('cause'), change: word('change'), doubts: word('doubts') };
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

const RESULTS = {
  proven: 'The new test **fails without the fix and passes with it**. Both runs were on a fresh machine, not on the agent’s.',
  passes: 'All tests pass with the fix. But the new test passes without it, too, so **it does not prove anything**.',
  slow: 'All tests pass with the fix. Without it, they **did not end in time**. That can be the error, or just a slow start.',
  untested: 'All tests pass with the fix. **There is no new test for it.**',
  unchecked: '**Nothing was tested**, because this workflow has no command for tests.',
};

/** `check`: { without, with }, each "pass", "fail", "timeout", "none" or empty. */
export function verdict(check) {
  if (!check.with) return 'unchecked';
  if (check.with !== 'pass') return 'broken';
  return { fail: 'proven', timeout: 'slow', pass: 'passes' }[check.without] ?? 'untested';
}

export const title = (answer, issue) => `${line(answer.title, 72) || 'Fix an error from Sentry'} (${issue.shortId})`;

export function body({ answer, issue, check, usage, run }) {
  const seen = [`seen ${Number(issue.count) || 'a few'} times`, issue.userCount && `by ${Number(issue.userCount)} users`].filter(Boolean).join(' ');
  return [
    `Fixes ${issue.shortId}`,
    `**Cause.** ${prose(answer.cause) || 'The agent gave none.'}`,
    `**Change.** ${prose(answer.change) || 'The agent gave no description.'}`,
    answer.doubts.trim() && `**To check.** ${prose(answer.doubts)}`,
    RESULTS[verdict(check)],
    '---',
    `[The error in Sentry](${issue.url}), ${seen}, first on ${String(issue.firstSeen).slice(0, 10)} · [This run](${run}) · ${bill(usage)}`,
    'Written by an AI that read an error report, and parts of such reports come from outside. Please read it like a pull request from somebody you do not know. Workflows on GitHub wait until you approve them.',
  ].filter(Boolean).join('\n\n');
}
