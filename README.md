# Sentry to PR

An error shows up in Sentry, and a little later there is a draft pull request in the repository of the application: with a fix
by [Codex](https://github.com/openai/codex-action) and, if possible, a test that fails without it. You add one file and two
secrets. How your project is installed and tested, Codex finds out by itself.

It has tried three real errors so far, in January 2027, all in a web application without tests. It found the right cause each
time, but only one of the three fixes could stay as it was. The other two answered ordinary clicks with "not found", so a person
corrected them. What came out of that is in here now, for example [what it does without tests](#if-there-are-no-tests). The runs
took 13 to 28 minutes and cost $0.31 to $0.75 at OpenAI.

## Set it up

1. **Allow pull requests from workflows:** on GitHub, Settings → Actions → General → "Allow GitHub Actions to create and
   approve pull requests". If the box is locked, an owner has to allow it in the settings of the organization first.
2. **A token for Sentry:** in the settings of your organization, Service Accounts → New Service Account. You have to be a
   Manager or Owner for that. Give it access only to the project that belongs to your repository, and the permission "Issue &
   Event: Read" and nothing else. Then click Create Token. The token ends after 30 days unless you choose more, so write down
   the date. Save it on GitHub as the secret `SENTRY_TOKEN`. On Sentry's free plan this may not work, because its price page
   contradicts itself about the API there. I have not tried it.
3. **A key for OpenAI:** create an [API key](https://platform.openai.com/api-keys) only for this and give it a monthly
   [hard limit](https://developers.openai.com/api/docs/guides/spend-limits). Then not even a flood of errors can cost you
   more than that. Save the key as the secret `OPENAI_API_KEY`.
4. **The workflow:** copy [`examples/sentry-to-pr.yml`](examples/sentry-to-pr.yml) to `.github/workflows/` of your
   application. There is nothing to fill in.
5. **Try it:** Actions → Sentry to PR → Run workflow, with the address of an issue in Sentry. The first run can take an hour or
   more, because Codex [gets to know your tests](#how-it-gets-to-know-your-tests). After that it is more like a quarter of an hour.

Then choose what starts it from now on:

| | Needs | Starts |
| --- | --- | --- |
| **By hand in Sentry**, with "Link Issue" next to an error: [`from-github-issue.yml`](examples/from-github-issue.yml) | Sentry's Team plan and its GitHub app | When a person wants it |
| **Every hour**, the next error that keeps coming back: the lines with `schedule` in your `sentry-to-pr.yml` | Nothing else | One at a time |
| **Right away**, for every new issue: [`relay/`](#the-relay) | A Cloudflare Worker, the free plan is enough | Within seconds |
| **An alert** that creates a GitHub issue: [`from-github-issue.yml`](examples/from-github-issue.yml) | Sentry's Business plan and its GitHub app | Within seconds |

I would start by hand, and switch on the schedule once you like what you get.

With the schedule, the workflow asks Sentry for errors that are new in the last seven days and happened at least three
times. It takes the one with the most users that it has not tried yet. So a bad release that causes thirty errors at once does
not cause thirty attempts. What it looks for is up to you, see `search` in the [settings](#settings). It looks at the first
300 errors at most, so archive in Sentry what you do not want to have fixed.

## What happens then

```mermaid
flowchart LR
  S([Sentry]) -- number of the issue --> C
  subgraph G [GitHub Actions, one machine per job]
    C[collect<br>reads the issue] --> L[learn, about once a month<br>Codex finds out how the tests run] --> F[fix<br>Codex changes the code] --> K[check<br>runs the tests] --> P[propose<br>opens the pull request]
  end
  P --> D([Draft pull request])
```

| Job | What it knows | What it cannot do |
| --- | --- | --- |
| `collect` | The Sentry token | There is no AI in it, and it runs no code of the application |
| `learn` | The OpenAI key, and a `setup-token` if you use one | Codex has a network and every right on this machine. So it learns nothing about the error |
| `fix` | The OpenAI key, behind a proxy. The `setup-token` only before that, to install the project | Codex sees the error. So it has no way out, no `sudo`, and cannot write to GitHub |
| `check` | Nothing but the `setup-token` | The tests have no network, because an AI wrote some of them |
| `propose` | A token that can write to GitHub | There is no AI in it, and it runs nothing from the patch |

The job `check` runs your tests up to three times, each time in a closed box: a container without network that gets a fresh
copy of the repository. While Codex works, it can use the same box as often as it wants.

1. **With the new test, but without the fix.** If they pass, the pull request says that they prove nothing.
2. **With everything.** If they fail, there is no pull request.
3. **With the fix, but with your tests as they were.** If they fail, the pull request warns you, because the agent may have
   changed or switched off a test that was in its way.

### If there are no tests

Or if they need more than a machine on GitHub has, or if none can reach the code in question. Then Codex shows in another way that
its fix works. It writes a script that runs the real code, with small stand-ins for what is missing, such as the framework, the
database or the session. The script plays the error and what people do around it, for example a second click or a session that is
over, and prints what they see. `check` runs it on a fresh machine, without the fix and with it, and both answers are in the pull
request. Then it runs it once more with nonsense in the changed files, to see whether the script uses them at all. If it does not
pass with the fix, there is no pull request.

But only Codex has decided what this script plays and what counts as right, and the stand-ins are its own idea of the rest. One of
the real fixes passed although its script printed "404" for two ordinary situations. So read what it prints, and try such a fix in
the real application before you merge it. And if Codex finds no way to run the code at all, it repairs the error anyway, and the pull
request says that nothing was tested.

### What is a test

The workflow recognizes tests by the usual names, such as `cart.test.js`, `test_cart.py` or `jest.config.js`, and by the scripts
that start them. Everything else counts as the fix, also a test inside of a source file, as in Rust. The pull request lists the
files that were left out in the first and in the last run, so you can see if it was wrong.

## How it gets to know your tests

Codex reads your CI, your README and the files of your package managers, tries things, and writes two scripts. `setup.sh`
installs the project on a new machine. `test.sh` runs the tests in the box, and starts what they need there: a database, a cache,
another application. Both can use Docker, so Compose and Testcontainers work, too.

Nobody has to take its word for it. The workflow breaks your test files on purpose and looks whether `test.sh` notices. If it only
notices a broken application, the pull request says so. And a second machine tries both scripts from the beginning. If they do
not work there, Codex repairs them.

The workflow remembers the scripts for 30 days, and every pull request shows them, together with what Codex has left out and
why. Have a look at that: Codex has chosen these tests, so "the tests pass" means these and no others. If the scripts stop
working, it repairs them in the next run.

- **If Codex gets something wrong or cannot know something, write it into the `AGENTS.md` or `CLAUDE.md` in the root folder.**
  For example "The tests in `e2e` need a browser, leave them out". When that file changes, Codex looks again. If you have both, it
  only reads the first one.
- **Some tests are left out:** those that need the internet, and those that already fail on the day when Codex looks.
- **Private packages:** pass a token that can only read them as the secret `setup-token`, next to the other two. Codex gets it as
  `$SETUP_TOKEN` while it looks for the way to install your project, and so does `setup.sh`. The Codex that has read the error
  does not.
- **If it does not find a way,** or if your tests fail before anything is changed, it goes on
  [without them](#if-there-are-no-tests). If you know that already, write it into that file, and Codex does not have to search
  for an hour.
- **Several applications in one repository:** give each one a copy of the workflow with its own `sentry-project`. The schedule
  and the relay can handle that, a GitHub issue always starts `sentry-to-pr.yml`. The two limits count for all of them together.

How often Codex finds the way, I have not measured yet. In a trial, Claude took its place, and both projects worked:
[one in Node.js](https://github.com/hagopj13/node-express-boilerplate) with MongoDB, and the backend of
[one in Python](https://github.com/fastapi/full-stack-fastapi-template) with PostgreSQL. It took about eight minutes for each.

## What it costs

Expect $0.20 to $0.80 for an attempt, as of January 2027. The first three real ones cost $0.10, $0.30 and $0.31 for Codex, and
$0.10 to $0.19 for GitHub's machines. The benchmarks are more expensive, and so are some real projects:

- **OpenAI:** two benchmarks measured [$0.57](https://artificialanalysis.ai/agents/coding-agents/comparisons/claude-code-vs-codex)
  and [$0.69](https://cognition.com/frontiercode) per task for `gpt-6.2-sol` with medium effort, which is the default here. The
  pull request says what it was in your case.
- **Getting to know your tests:** $0.21 and $0.45 in the first real project, and by my own estimate up to $3 in a large one. That comes
  about once a month for each application, and again when the scripts stop working or when your `AGENTS.md` changes, which can be every week in a busy project. For each version of that file,
  three runs a week is the limit. The summary of the run says what it was.
- **GitHub:** about ten cents in a private repository, if Codex works for eight minutes and your tests need one. With tests
  that need five, it is twice that. Each job counts as at least one minute, so a run that ends in the first job costs $0.002,
  and the schedule about $1.50 a month. An hour of getting to know your tests is another $0.36. Your plan includes $12 or more a
  month.
- **The relay:** nothing, on Cloudflare's free plan.

If you pay for Sentry anyway and do not need Codex, look at [`examples/seer.yml`](examples/seer.yml) first. It asks Sentry's own
agent to do the same, for about $1.30 a fix, and it is a single file.

## After the merge

The issue stays open in Sentry until somebody marks it as resolved. That is right at the moment when the fix goes live, and not
before: until then the error goes on, and Sentry would report it as one that has come back. So it depends on how you deploy, and
both ways are optional:

| Your application goes live | Who closes the issue |
| --- | --- |
| By itself, when somebody pushes to a branch | [`examples/sentry-resolved.yml`](examples/sentry-resolved.yml), a second workflow |
| By hand, or at another time | Sentry, with "Auto Resolve" |

**The second workflow:** copy the file to `.github/workflows/` and write down the branch that goes live. When new commits arrive
there, it looks for "Fixes SHOP-1A" in their messages, waits ten minutes until they are live, and marks these issues as resolved.
Every fix of sentry-to-pr says that, and your own commits can say it, too. If you merge into one branch first and release from
another, the message travels along. It only gets lost if you squash, and the message is your own or nothing but the title. The service
account needs "Issue & Event: Read & Write" for this, and then a new token, because an existing one does not get new permissions.
Leave this workflow away if your project has the same name in another tracker: it cannot tell whether SHOP-12 is from there.

**Auto Resolve** is in Sentry, under Settings → Projects → your project → General Settings. It closes every issue that has not
been seen for as many days as you choose. That is for all issues of the project, and it begins right away, so old ones disappear
from the list.

If the error comes back after that, Sentry opens the issue again by itself. Then start the workflow again with `force`.

**If Sentry's GitHub app is connected, tell Sentry your releases, too, with their commits.** Then you need neither of the two:
Sentry reads "Fixes SHOP-1A" itself, and
[closes the issue with the release that has the fix](https://docs.sentry.io/integrations/source-code-mgmt/github/#resolve-via-commit-or-pull-request).
But without releases it waits for that one for ever, and an error that comes back does not open its issue again, whoever closed it.

## When there is no pull request

Each of these is a normal end, and the summary of the run says which one it was.

- **Before anything costs money:** the issue is resolved or not an error, there is a pull request for it, it was tried in
  the last 30 days, it looks like an outage of another service, or no file in the stack trace belongs to the repository.
  The last one often means that source maps are missing in Sentry.
- **The agent gave up.** It is told to do that rather than guess.
- **The patch was refused**, because it is too large (10 files or 400 lines), deletes or renames a file of the tests, or
  changes files that take effect before anybody has read them: CI, dependencies, Docker, settings with secrets, README files and
  instructions for agents. The list is in [`pull-request.mjs`](scripts/pull-request.mjs), and `protect` adds to it.
- **The tests fail with the fix.**

If a limit is reached (`per-day` or `max-open`), or if Codex cannot begin, for example because your key has no money left, the
issue does not count as tried. The schedule comes back to it, if it still fits the search. After three such runs within 24 hours,
it pauses. Otherwise start it again yourself.
Everything else counts, also an attempt that breaks off in the middle, so that no error is paid for twice.

The workflow remembers this in the files of its runs, for 30 days. After that, it tries an error again that is still
unresolved and fits the search. If your repository or your organization keeps such files for a shorter time, it forgets sooner.

GitHub notifies you about a failed run if you started it, or if you were the last one to change the lines with `schedule`. A
run that came from a GitHub issue is only red in the list.

## Settings

You need none of them. They go under `with:` in your workflow, and [`fix.yml`](.github/workflows/fix.yml) describes them.

| Name | Default | |
| --- | --- | --- |
| `sentry-project` | The one that the token can see | The slug or the number of yours if the token can see several, or several with a space in between |
| `sentry-environment` | All but development, tests and staging | Where the schedule looks for errors, as Sentry calls it |
| `search` | `is:unresolved issue.category:error age:-7d times_seen:>=3` | What it looks for, in the language of Sentry's own search. With `lastSeen:-7d` instead of `age:-7d`, it works through your old errors as well |
| `model`, `effort` | `gpt-6.2-sol`, `medium` | |
| `per-day` | `10` | Attempts within 24 hours. Those that cost nothing do not count |
| `max-open` | `5` | Starts nothing while this many pull requests of sentry-to-pr are open |
| `draft` | `true` | Opens the pull requests as drafts |
| `instructions` | | What Codex should keep in mind, see [below](#your-own-instructions) |
| `protect` | | More files that the AI may not change, as regular expressions, one per line |
| `force` | `false` | Tries the given `issue`, even if it would leave it alone, for example because it was tried before. The two limits still count |
| `allow-public` | `false` | See [below](#what-it-does-not-do) |
| `runner` | `ubuntu-latest` | See [below](#what-it-does-not-do) |
| `sentry-org`, `sentry-url` | What the token says | Only for tokens that do not belong to a service account |
| `openai-url` | OpenAI | Another endpoint for the same API, such as the one of Azure |

### Your own instructions

Codex reads your `AGENTS.md` or `CLAUDE.md` anyway, and that is the place for everything that people have to know as well. What only
concerns these pull requests goes here, in at most 1,000 characters:

```yaml
    with:
      instructions: |
        Start titles with "fix:".
        Describe the change in simple words, for people who do not know the code.
```

Codex sees this when it fixes an error, and not while it gets to know your tests. So it does not learn them again when you change
this. It will mostly follow it, but nothing enforces that. The name of the branch and the number of the issue at the end of the
title stay as they are, and so do the limits and the protected files.

## What protects you, and what does not

An error report is text from strangers. They choose what they send to your application, and whoever knows your DSN, which is
part of every web page that uses Sentry, can send reports of errors that never happened. In June 2026, researchers used
[such reports to take over coding agents](https://tenetsecurity.ai/blog/agentjacking-coding-agents-with-fake-sentry-errors/).
So this assumes that the agent does whatever the report says.

[A test](test/hijack) plays exactly that: a stand-in for the model that obeys the attacker. It tries to read secrets, reach
the network, become root, use Docker, talk to processes outside of the sandbox, and leave programs behind that start later. In
an ordinary step of a job, all 14 attacks work. With Codex as it comes, two of them still do, and a third one can work later.
Here, none does, neither in the sandbox of Codex nor in the box for the tests. The test runs with every push and needs no key.
These are the three:

- The agent sees every variable of the job, also those with a secret. Here, names with KEY, SECRET or TOKEN are hidden.
- It can write to `/tmp`, where GitHub's runner keeps debug pipes. [Researchers got out of the sandbox through
  them](https://depi.security/blog/20261111-backdooring-codex/). Here, it gets a folder of its own.
- The third one may concern other workflows as well, so it is not described here. In this one it is closed.

In one point this is not stricter but different: Codex blocks so much of the network that many ordinary programs hang or fail,
also those that only use a port on the same machine. Here, the commands get a network of their own with a proxy that refuses
every address. Codex calls that experimental, so the version is pinned, and the test tries it directly and through the proxy.

**If your tests use Docker, the box is weaker.** They get a Docker of their own, which reaches no other machine, and root in it
has no more rights on the machine than an ordinary user. [Another test](test/docker.test.mjs) takes every right that there is
in it, and finds no way out. But it can use more of the Linux kernel than a box without Docker, so one hole in the kernel would
be enough. Without Docker images in your setup, there is no Docker in the box.

**A malicious package is a danger here, as in every CI.** Whatever your project installs runs with every right, while Codex gets
to know your tests and again at the beginning of `fix`. It could take the OpenAI key and the `setup-token` from there, and even
write itself into the remembered scripts. That is one more reason to give the key a hard limit, and to look at the scripts in the
pull request.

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
- **Self-hosted runners:** only use machines that are thrown away after each job. They need Ubuntu 24.04 or newer, Docker, Node 22
  or newer, `sudo` without a password, and what [OpenAI's action](https://github.com/openai/codex-action) asks for. While Codex
  gets to know your tests, it may do anything there, also in your internal network.
- **Browser applications:** their DSN is public, so anybody can start the agent and spend your money, up to `per-day` and
  the limit of your key. Let a person start it there.

## What leaves Sentry

The agent, and with it OpenAI, gets the type and the message of the error, the stack trace, the names of variables with a
description of their values ("text with 13 characters"), the path of the request, the last twelve breadcrumbs, and tags such
as the release and the browser. Numbers below 1,000, true, false and empty values are sent as they are.

Email addresses, IP addresses, long numbers and keys of common services are masked. The name of a person in an error message
or in a path is not, because no rule can recognize it.

Users, cookies, headers, request bodies and query strings stay in Sentry. The complete list is what
[`report.mjs`](scripts/report.mjs) picks; everything else is left out. What Codex gets is also in the log and in the files of the
run on GitHub, for everybody who can read the repository.

## The relay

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
itself. If it cannot reach GitHub for more than about 15 seconds, the schedule finds the error once it has happened three times.

The runs that it starts count as started by the owner of the token. So this person gets a message from GitHub for every run
that fails, also when many errors come at once and a limit is reached.

## Working on it

The scripts are plain JavaScript without dependencies. They need Node 22 or newer.

```sh
node --test "test/*.test.mjs"
```

Some of them use `sudo` and change the machine, so they only run where the variable `CI` is set, as on GitHub. Otherwise use a
virtual machine for them.

To change it for yourself, fork the repository, or copy `.github/workflows/fix.yml`, `scripts/`, `prompt.md`,
`learn.md`, `answer.schema.json`, `codex.toml` and `learn.toml` into your own and call it with `uses:
./.github/workflows/fix.yml`. The workflow finds its own files either way, and the agent may not change them. If your copy is
private, the second way is the one that works.

## License

[MIT](LICENSE)
