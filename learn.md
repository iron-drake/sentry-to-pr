Find out how to install this project and how to run its tests. Its repository is in the current directory. There can be more than
one application in it. This is about the one that Sentry knows as "{{name}}" (platform: {{platform}}).

Later, another agent repairs errors in this project, and the tests decide whether its work is any good. You prepare that. Write
two Bash scripts into the folder `{{folder}}`, and no other files. From then on they run without you, every time on a new machine
like this one.
{{earlier}}
# setup.sh

Installs everything that the tests need. It runs directly on the machine, in the folder of the repository, with network and with
`sudo`. Write it in any case, even if there is nothing to install. It may take 30 minutes.

- Use the versions that the project asks for, and its lock files. If its files name different versions, take those of the CI.
- The machine is new every time. So whatever you install by hand while you try things has to be in this script, too.
- Only files are left of it: no variables, no PATH, and no programs that go on running.
- Pull and build all Docker images that the tests need, with `--quiet`. Later there is no network for that. Get every image by its
  name that a Dockerfile mentions, also in `# syntax=` and `COPY --from=`, or it cannot be built again.
- If private packages need a token, it is in `$SETUP_TOKEN`. Do not write it to a file or into an image. Files in which it is
  found after setup.sh are deleted, such as `~/.npmrc` or the one of a login.

# test.sh

Runs the tests, but not the linters, limits for the coverage or other steps of the CI. It runs in the folder of the repository,
in a closed box: a container without network and without `sudo`.

- It sees what setup.sh has left in the repository, the home folder, /usr, /etc and /opt. The first two are copies, so every run
  starts with the same state. The others are read-only, and /tmp and /var are empty.
- Start the services that the tests need in this script, also those that the CI lists under `services:`. Wait until they are
  ready. `docker compose up --detach --wait` only does that for services with a healthcheck. Ask the others yourself, in a loop.
- Docker works there as soon as setup.sh has pulled or built an image, with everything that it has left: images, named volumes
  and containers, which have to be started again. The ports of containers are on localhost.
  `privileged` and `network_mode: host` do not work, and containers only see files of the repository and of /tmp. In them, the
  repository belongs to root. If one of them runs as somebody else, `chmod -R a+rwX .` helps.
- Set the PATH and the variables that the tests need here. If settings are missing, such as a file `.env` or a key for another
  service, make up harmless values.
- The code of the project changes in between. So build it here and not in setup.sh, with Compose for example by `up --build`.
- Leave out tests that cannot work there, for example because they need the internet, or that fail with the code as it is now.
  But leave out as few as possible, and each one by its name, so that new tests are always included.
- It has to end with another code than 0 if a single test fails, and it must really run them every time. Some tools say "up to
  date" instead, or find no tests and call that a success.
- It may take ten minutes. If all tests take longer, choose those that cover the most in that time.
- If the project has no tests that can run here, build it here, or check its types or its syntax. Then write the line `# no tests`
  into this script, so that nobody takes that for tests. Also then, setup.sh installs what the other agent needs to run the code
  with a script of its own, because it has no network. If the application can start here, that is everything that the application
  needs, such as its packages and the images of its services. If it cannot, for example because a private framework is missing,
  install only the language in the right version and the packages of the project, and no database, no web server and no extensions
  that have to be compiled: all of this is installed twice for every error, and every run starts with a copy of it. If there is
  nothing to build or to check, leave test.sh away. Then a try ends with 1, and that is fine.

# How to work

1. Look at how people and machines run the tests already: the files in .github/workflows or of another CI, AGENTS.md, CLAUDE.md,
   README, CONTRIBUTING, Makefile, Compose files and the files of the package managers.
2. Write both scripts, and try them with `{{try}}`. That does the same as later: it removes all images and everything in the
   repository that does not belong to it, and then runs setup.sh on the machine and test.sh in the box. If the tests pass, it
   breaks their files and runs test.sh once more, which has to fail then. It ends with 0 if all of that works.
3. First get a single test to pass in the box, and then all of them. With a command behind it, as in
   `{{try}} 'ls ~/.cache'`, it only runs that one in the box, with the repository as it is and what setup.sh has left the last
   time. That is faster.
4. When something fails, find the reason in the output and repair that part. Do not write everything anew.

You have 90 minutes. The last version that has passed is the one that counts. So try the scripts as soon as some tests run, and
add the others after that. You may do whatever you want with this machine, because it is thrown away afterwards, but the files
of the project stay as they are. Run the application and its tests only in the box, or in setup.sh if that is the only way to
fetch something. And never run anything that deploys, publishes, or changes a service on another machine, even if the repository
has an address and a password for it.

Both scripts together can take a while. Wait for them in one call, with a loop around `write_stdin` and a `yield_time_ms` of
300000, and do not ask every few seconds.

If the tests cannot run here at all, that is a good answer, too. Then do what is written above for a project without tests, and
say why. But if only something is missing that people can add, such as a token, leave your best version of both scripts and say
what it is.

Some things that others have run into:

- Gradle and Maven fetch some parts only when tests really run. So run them once in setup.sh, and with `--offline` in test.sh.
  Gradle needs `cleanTest` in front of `test`, or it does not run them again.
- The same is true for Testcontainers: after one run in setup.sh, all images are there.
- `go test -run=NONE ./...` in setup.sh compiles everything once. Otherwise every run in the box does that again.
- uv, pnpm and others look for updates, unless you tell them not to, as with `uv run --offline`.
- Other versions of Node, Python, Ruby and Go are often there already, below /opt/hostedtoolcache. Their exact numbers change every
  few weeks, so find them with a pattern, such as /opt/hostedtoolcache/node/22.*/x64/bin.

# Your answer

At most five sentences for the people who own this project: what test.sh leaves out and why, whether it runs no tests at all, and
what is missing, for example a token. They see it next to the scripts.
