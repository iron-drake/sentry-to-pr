# Sentry to PR

An error shows up in Sentry. About a quarter of an hour later there is a draft pull request in the repository of the
application, with a fix by [Codex](https://github.com/openai/codex-action) and, if possible, a test that fails without it.
The pull request says what was tested. If there is none, the run says why.

So far this has only run on a demo project, with stand-ins for Sentry, GitHub and the model. The action by OpenAI, Codex and
its sandbox were the real ones.

```mermaid
flowchart LR
  S([Sentry]) -- number of the issue --> C
  subgraph G [GitHub Actions, one machine per job]
    C[collect<br>reads the issue] --> F[fix<br>Codex changes the code] --> K[check<br>runs the tests] --> P[propose<br>opens the pull request]
  end
  P --> D([Draft pull request])
```

| Job | What it knows | What it cannot do |
| --- | --- | --- |
| `collect` | The Sentry token | There is no AI in it, and it runs no code of the application |
| `fix` | The OpenAI key, behind a proxy | The agent has no way out, no `sudo`, and cannot write to GitHub |
| `check` | Nothing | The tests have no network, because an AI wrote some of them |
| `propose` | A token that can write to GitHub | There is no AI in it, and it runs nothing from the patch |

Your tests run up to four times, each time in a fresh copy of the repository and without network:

1. **Before Codex starts, without any change.** If they fail, they could not tell whether a fix works. So the run ends
   there, and OpenAI is not paid.
2. **With the new test, but without the fix.** If they pass, the pull request says that they prove nothing.
3. **With everything.** If they fail, there is no pull request.
4. **With the fix, but with your tests as they were.** If they fail, the pull request warns you, because the agent may have
   changed or switched off a test that was in its way.

The workflow recognizes tests by the usual names, such as `cart.test.js`, `test_cart.py` or `jest.config.js`. Everything else
counts as the fix, also a test inside of a source file, as in Rust. The pull request lists the files that were left out in the
second and in the last run, so you can see if it was wrong.

## Set it up

1. **Allow pull requests from workflows:** on GitHub, Settings → Actions → General → "Allow GitHub Actions to create and
   approve pull requests". If the box is locked, an owner has to allow it in the settings of the organization first.
2. **A token for Sentry:** in the settings of your organization, Service Accounts → New Service Account. You have to be a
   Manager or Owner for that. Give it access to the one project, and the permission "Issue & Event: Read" and nothing else.
   Then click Create Token. The token ends after 30 days unless you choose more, so write down the date. Save it on GitHub as
   the secret `SENTRY_TOKEN`. On Sentry's free plan this may not work, because its price page contradicts itself about the
   API there. I have not tried it.
3. **A key for OpenAI:** create an [API key](https://platform.openai.com/api-keys) only for this and give it a monthly
   [hard limit](https://developers.openai.com/api/docs/guides/spend-limits). Then not even a flood of errors can cost you
   more than that. Save the key as the secret `OPENAI_API_KEY`.
4. **The workflow:** copy [`examples/sentry-to-pr.yml`](examples/sentry-to-pr.yml) to `.github/workflows/` of your
   application and change `sentry-org`, `sentry-project`, `sentry-environment`, `setup` and `test`.
5. **Try it:** Actions → Sentry to PR → Run workflow, with the address of an issue in Sentry.

Then choose what starts it from now on:

| | Needs | Starts |
| --- | --- | --- |
| **By hand in Sentry**, with "Link Issue" next to an error: [`from-github-issue.yml`](examples/from-github-issue.yml) | Sentry's Team plan and its GitHub app | When a person wants it |
| **Every hour**, the next error that keeps coming back: the lines with `schedule` in your `sentry-to-pr.yml` | Nothing else | One at a time |
| **Right away**, for every new issue: [`relay/`](relay) | A Cloudflare Worker, the free plan is enough | Within seconds |
| **An alert** that creates a GitHub issue: [`from-github-issue.yml`](examples/from-github-issue.yml) | Sentry's Business plan and its GitHub app | Within seconds |

I would start by hand, and switch on the schedule once you like what you get.

With the schedule, the workflow asks Sentry for errors that are new in the last seven days and happened at least three
times. It takes the one with the most users that it has not tried yet. So a bad release that causes thirty errors at once does
not cause thirty attempts. What it looks for is up to you, see `search` in the [settings](#settings). Use the name of the
environment that Sentry shows above its list of issues. With a wrong one, the workflow finds nothing, or Sentry answers 404.
It looks at the first 300 errors at most, so archive in Sentry what you do not want to have fixed.

### The relay

Sentry can call an address when something happens, but only with its own kind of message, which GitHub does not understand.
So [a small program](relay/worker.js) checks the signature and passes on the number of the issue.

1. Clone this repository. In [`relay/wrangler.toml`](relay/wrangler.toml), write down which project in Sentry belongs to
   which repository. Then run `npx wrangler deploy` in the folder `relay`. It prints the address of the relay.
2. In the settings of your organization in Sentry: Integrations → Custom Integrations → create an internal one with this
   address as its webhook URL. Give it the permission "Issue & Event: Read" and tick the webhook "issue". Then run
   `npx wrangler secret put SENTRY_SECRET` and paste its client secret.
3. On GitHub: a [fine-grained token](https://github.com/settings/personal-access-tokens) for the repository, with
   "Actions: Read and write" and nothing else. It can start workflows, but not change code. If the repository belongs to an
   organization, choose that as the resource owner. One of its owners has to approve the token. It ends after 30 days, too,
   unless you choose more. Run `npx wrangler secret put GITHUB_TOKEN` and paste it.
4. Run `npx wrangler tail` and cause a new error in your application. This shows what the relay does with it.

Sentry does not try again if an internal integration does not answer. So the relay answers at once and does the trying again
itself. If it cannot reach GitHub for longer than that, the schedule finds the error once it has happened three times.

The runs that it starts count as started by the owner of the token. So this person gets a message from GitHub for every run
that fails, also when many errors come at once and a limit is reached.

## What it costs

About $0.60 to $0.80 for an attempt, as of January 2027. This comes from benchmarks, and real projects can be more expensive:

- **OpenAI:** two benchmarks measured [$0.57](https://artificialanalysis.ai/agents/coding-agents/comparisons/claude-code-vs-codex)
  and [$0.69](https://cognition.com/frontiercode) per task for `gpt-6.2-sol` with medium effort, which is the default here. The
  pull request says what it was in your case.
- **GitHub:** about ten cents in a private repository, if Codex works for eight minutes and your tests need one. With tests
  that need five, it is twice that. Each job counts as at least one minute, so a run that ends in the first job costs $0.002,
  and the schedule about $1.50 a month. If your tests fail before Codex starts, you only pay for the minutes of `setup` and
  the tests. With the schedule, that can happen three times a day, which makes $2 to $7 a month. Your plan includes $12 or
  more a month.
- **The relay:** nothing, on Cloudflare's free plan.

If you pay for Sentry anyway and do not need Codex, look at [`examples/seer.yml`](examples/seer.yml) first. It asks Sentry's own
agent to do the same, for about $1.35 a fix, and it is a single file.

## Settings

All of them go under `with:` in your workflow. They are described in [`fix.yml`](.github/workflows/fix.yml).

| Name | Default | |
| --- | --- | --- |
| `sentry-org` | | Slug of your organization |
| `sentry-project` | | Slug of the project. The schedule needs it |
| `sentry-environment` | `production` | Where the schedule looks for errors, as Sentry calls it |
| `search` | `is:unresolved issue.category:error age:-7d times_seen:>=3` | What it looks for, in the language of Sentry's own search. With `lastSeen:-7d` instead of `age:-7d`, it works through your old errors as well |
| `sentry-url` | `https://sentry.io` | `https://de.sentry.io` for organizations in the EU, or your own server |
| `setup` | | Installs what the tests need, for example `npm ci`. The only step with network |
| `test` | | Runs the tests, for example `npm test`. Without it, nothing checks the fix |
| `test-minutes` | `10` | How long the tests may take each time, 50 at most. They run up to four times |
| `model`, `effort` | `gpt-6.2-sol`, `medium` | |
| `per-day` | `10` | Attempts within 24 hours. Those that cost nothing do not count |
| `max-open` | `5` | Starts nothing while this many pull requests of sentry-to-pr are open |
| `protect` | | More files that the AI may not change, as regular expressions, one per line |
| `force` | `false` | Tries the given `issue`, even if it would leave it alone, for example because it was tried before. The two limits still count |
| `allow-public` | `false` | See [below](#what-it-does-not-do) |

**The tests have to pass without network and with a read-only home folder, before anything is changed.** If one of them fails
anyway, leave it out in `test`, or Codex never starts. A server that a test starts itself is fine. A database in a container
is out of reach, so choose the tests that do not need one.

- **Python with uv:** `setup: pipx install uv && uv sync --locked` and `test: .venv/bin/pytest`, because `uv run` wants to
  write to its cache.
- **Go:** `setup: go mod download` and `test: GOCACHE=${TMPDIR:-/tmp}/go go test ./...`
- **Another version of Node:** GitHub's current machines and OpenAI's action bring Node 24. If you need another one, name it
  in `setup` and in `test`, for example `PATH=$(echo /opt/hostedtoolcache/node/22.*/x64/bin):$PATH npm test`
- **Private packages:** pass a token as the secret `setup-token`. Only `setup` gets it, as `$SETUP_TOKEN`, for example
  `NODE_AUTH_TOKEN=$SETUP_TOKEN npm ci`. Do not let it write the token to a file, because the agent can read those.
- **Several applications in one repository:** give each one a copy of the workflow with its own `sentry-project`, `setup` and
  `test`. The schedule and the relay can handle that, a GitHub issue always starts `sentry-to-pr.yml`. `per-day` and
  `max-open` count for the whole repository.

Variables that `setup` writes to `$GITHUB_ENV` reach the tests, unless their name contains KEY, SECRET or TOKEN. To try your
tests in the sandbox of the agent, run this in your application. It leaves your own settings for Codex alone:

```sh
mkdir -p ~/.cache/fix/tmp
curl -o ~/.cache/fix/config.toml https://raw.githubusercontent.com/iron-drake/sentry-to-pr/v1/codex.toml
CODEX_HOME=~/.cache/fix TMPDIR=~/.cache/fix/tmp npx @openai/codex@0.180.0 sandbox -P fix -- \
  bash -c 'unset $(compgen -e | grep -i proxy); npm test'
```

On Linux, it needs [what Codex needs for its sandbox](https://developers.openai.com/codex/concepts/sandboxing).

An `AGENTS.md` in your repository works as usual. It is the best place to tell the agent about your code. Settings in a
`.codex` folder do not count, because they could open the sandbox.

## When there is no pull request

Each of these is a normal end, and the summary of the run says which one it was.

- **Before anything costs money:** the issue is resolved or not an error, there is a pull request for it, it was tried in
  the last 30 days, it looks like an outage of another service, or no file in the stack trace belongs to the repository.
  The last one often means that source maps are missing in Sentry.
- **The agent gave up.** It is told to do that rather than guess.
- **The patch was refused**, because it is too large (10 files or 400 lines), deletes or renames a file of the tests, or
  changes files that take effect before anybody has read them: CI, dependencies, Docker, settings with secrets, instructions
  for agents. The list is in [`pull-request.mjs`](scripts/pull-request.mjs), and `protect` adds to it.
- **The tests fail with the fix.**

If a limit is reached (`per-day` or `max-open`), if `setup` fails, if the tests fail before anything is changed, or if Codex
cannot begin, for example because your key has no money left, the issue does not count as tried. The schedule comes back to it,
if it still fits the search. Otherwise start it again yourself. Everything else counts, also an attempt that breaks off in the
middle, so that no error is paid for twice.

If the tests fail three times within 24 hours on the same commit, nothing starts until there is another commit, or until a
day has passed. If they only failed by chance, start it by hand with an issue and `force`. The tests then run once more, and
Codex starts if they pass.

The workflow remembers this in the files of its runs, for 30 days. After that, it tries an error again that is still
unresolved and fits the search. If your repository or your organization keeps such files for a shorter time, it forgets sooner.

GitHub notifies you about a failed run if you started it, or if you were the last one to change the lines with `schedule`. A
run that came from a GitHub issue is only red in the list.

## What protects you, and what does not

An error report is text from strangers. They choose what they send to your application, and whoever knows your DSN, which is
part of every web page that uses Sentry, can send reports of errors that never happened. In June 2026, researchers used
[such reports to take over coding agents](https://tenetsecurity.ai/blog/agentjacking-coding-agents-with-fake-sentry-errors/).
So this assumes that the agent does whatever the report says.

[A test](test/hijack) plays exactly that: a stand-in for the model that obeys the attacker. It tries to read secrets, reach
the network, become root, use Docker, plant hooks and talk to processes outside of the sandbox. In an ordinary step of a
job, all 13 attacks work. With Codex as it comes, two of them still do. Here, none does. The test runs with every push and
needs no key.

The two that Codex allows are closed in [`codex.toml`](codex.toml):

- The agent sees every variable of the job, also those with a secret. Here, names with KEY, SECRET or TOKEN are hidden.
- It can write to `/tmp`, where GitHub's runner keeps debug pipes. [Researchers got out of the sandbox through
  them](https://depi.security/blog/20261111-backdooring-codex/). Here, it gets a folder of its own.

In one point this is not stricter but different: Codex blocks so much of the network that many ordinary tests hang or fail,
also those that only talk to themselves. Here, the commands get a network of their own with a proxy that refuses every
address. Codex calls that experimental, so the version is pinned, and the test tries both ways out.

**What remains is the code itself.** A patch can be small, pass all tests and still be malicious. So read it like a pull
request from somebody you do not know. Until you approve it, GitHub Actions does not run it either: GitHub holds back
workflows for pull requests that were made with the token of a workflow. Do not replace that token with one of your own to
save the click.

**Other services do not wait.** Cloudflare Pages, CircleCI and the like build a pull request as soon as it is there, with
network and with the variables that you have stored there. Tell them to leave out branches that start with
`sentry-to-pr/`.

### What it does not do

- **Public repositories:** it refuses to work there, because everybody could read what Sentry recorded in the logs. With
  `allow-public` you accept that.
- **Self-hosted runners:** only use machines that are thrown away after each job. Codex takes `sudo` away for good, and the
  agent can read what is on the machine.
- **Browser applications:** their DSN is public, so anybody can start the agent and spend your money, up to `per-day` and
  the limit of your key. Let a person start it there.

## What leaves Sentry

The agent, and with it OpenAI, gets the type and the message of the error, the stack trace, the names of variables with a
description of their values ("text with 13 characters"), the path of the request, the last twelve breadcrumbs, and tags such
as the release and the browser. Numbers below 1,000, true, false and empty values are sent as they are.

Email addresses, IP addresses, long numbers and keys of common services are masked. The name of a person in an error message
or in a path is not, because no rule can recognize it.

Users, cookies, headers, request bodies and query strings stay in Sentry. The complete list is what
[`report.mjs`](scripts/report.mjs) picks; everything else is left out.

## Working on it

The scripts are plain JavaScript without dependencies. They need Node 22 or newer.

```sh
node --test "test/*.test.mjs"
```

To change it for yourself, fork the repository, or copy `.github/workflows/fix.yml`, `scripts/`, `prompt.md`,
`answer.schema.json` and `codex.toml` into your own and call it with `uses: ./.github/workflows/fix.yml`. The workflow finds
its own files either way, and the agent may not change them. If your copy is private, the second way is the one that works.

## License

[MIT](LICENSE)
