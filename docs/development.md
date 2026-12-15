# Development

Running the app on your machine, the commands, and the tests.

## Getting started

Requires Node 24 (`.nvmrc`), Corepack (`corepack enable`) and Docker.

```bash
yarn install
yarn setup        # .env, Postgres, Keycloak, database and migrations
yarn dev          # http://localhost:3000
```

Sign in as `ada` / `ada` or `grace` / `grace` on the local Keycloak. Then run
`yarn db:seed ada@example.test` to give that user demo bookings. Keycloak's
admin console is at http://localhost:8180 (admin / admin).

`yarn dev` runs the BFF (port 3001, restarts on change) and Vite (port 3000).
Vite forwards `/api` and `/auth` to the BFF, so the browser sees a single
origin, as in production.

## Scripts

| Command                                           | What it does                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------- |
| `yarn dev`                                        | BFF and Vite dev servers                                                  |
| `yarn build` / `yarn start`                       | production build; serve it with the BFF                                   |
| `yarn verify`                                     | format, types, type-aware lint, boundaries, API contract, unit tests      |
| `yarn test`                                       | Playwright against the production build (Postgres and Keycloak in Docker) |
| `yarn test:unit` / `yarn test:watch`              | Vitest                                                                    |
| `yarn api:generate`                               | OpenAPI document from the BFF's routes, then client, hooks and mocks      |
| `yarn setup`                                      | prepare a checkout or worktree                                            |
| `yarn rename <name> ["Display Name"]`             | once, in a new project: replace the starter's name everywhere             |
| `yarn sync-from-starter [--dry-run]`              | in a project: merge in what changed in the starter since the last sync    |
| `yarn dev:session [email] [--seed]`               | sign in locally without Keycloak, print the cookie                        |
| `yarn db:generate --name=<x>` / `yarn db:migrate` | new migration / apply migrations                                          |
| `yarn db:seed <email>`                            | demo bookings for a user who has signed in                                |
| `yarn db:up` / `yarn keycloak:up`                 | start the local containers                                                |
| `yarn docker:build`                               | build the image                                                           |
| `yarn docker:up` / `yarn docker:down`             | the image with Postgres, migrations and Keycloak (Docker Compose)         |
| `yarn deploy`                                     | ship the current commit to a server, backup first ("Deploying")           |

## Tests

- **Unit and component tests** (`yarn test:unit`) live next to the code. Pure
  logic runs on Node. Components run in jsdom with Testing Library, and every
  request goes to MSW handlers from `@booking/api/mocks`; an unhandled request
  fails the test.
- **End-to-end tests** (`yarn test`) build the app and run it with the bundled
  BFF on its own port and database, signing in through the local Keycloak.
  Every test also fails on a browser console error, or on an axe accessibility
  violation (WCAG 2.2 AA) on the page it ends on (in Chromium and WebKit:
  Firefox crashes under axe, see `docs/decisions.md`). Most tests sign in by writing
  a session row; `e2e/auth.spec.ts` drives the real Keycloak login.

## CI

`.github/workflows/ci.yml` runs `yarn verify` and `yarn test` on every pull
request and on `main`, then builds the image on `main` and on tags. The
workflows run on GitHub's runners (`ubuntu-latest`), unless the repository
variable `RUNNER` names a label of your own self-hosted runners (Settings →
Secrets and variables → Actions → Variables, for example `RUNNER=my-runners`).
Every job then runs there, except the deploy job (`deploy.yml`), which
stays on GitHub's runners: it writes its SSH key into the runner's home, which
every job on a self-hosted runner shares.

What such a runner needs, installed once by an admin, since the workflows
use these before any setup step and the runner has no sudo: Node with
Corepack enabled (CI runs `corepack enable` before `setup-node`), the `gh`
CLI (the sync and notify workflows), git, jq, curl, Docker (rootless is fine)
with the compose and buildx plugins, and the system libraries of Chromium,
Firefox and WebKit (the e2e job installs the browsers without them when it's
not on GitHub's runners, and the nightly uses all three). From any checkout:
`sudo yarn playwright install-deps chromium firefox webkit`. The
e2e jobs of a repository run one at a time there, as they share that Docker's
Postgres and Keycloak containers. Setting up a project in an organization,
private, on such runners: [new-project.md](new-project.md), "In an
organization, private, on your own runners".

### Bot pull requests merge themselves

The **Merge when green** workflow (`scripts/merge-when-green.ts`) merges the
bots' pull requests (Renovate's, the sync from the starter, audit exceptions,
a nightly fix) once their required checks have passed on the current head,
with no conflict, no other check failed or running, and no review asking for
changes. It runs when CI finishes, when a review is left, and hourly. Renovate's
majors are left out: Renovate marks them "Automerge: Disabled". It works in
private repositories, where GitHub's auto-merge may not exist, and needs the
bot app's secrets (docs/new-project.md, "Secrets"). To keep one from merging,
add the `hold` label. `yarn merge-when-green --dry-run` (with `GH_REPO` set)
says what it would do. Only pull requests opened by their bot whose commits
are all by bots merge this way (the sync, opened with a person's token, is
judged by its commits): a person's commit on a Renovate branch keeps it for a
person. Adding `hold` turns GitHub's auto-merge off as well, within a minute;
add it before CI finishes. A test (`scripts/conflict-markers.test.ts`, in
`yarn verify`) fails on any conflict marker left in a tracked file.

### Bot pull requests fix themselves

The **Bot fix** workflow (`scripts/bot-fix.ts` plans it from the state of
the pull requests and of the last nightly, hourly and after CI, a nightly or
a push to `main`) keeps them moving without a session:

- a bot's pull request in conflict with `main` gets `main` merged in:
  `yarn.lock` and the generated client are taken from `main` and rebuilt
  (`yarn install`, `yarn api:generate`), and Claude resolves any other file.
  Renovate's own pull requests are left to Renovate, which rebases them,
  until someone other than the bot commits to one. It rebases only on a
  conflict (`rebaseWhen: conflicted` in `default.json`), not each time
  `main` moves, so a fix's push is refused less often for a branch that
  moved meanwhile;
- a bot's pull request whose CI failed gets a fix: first `yarn api:generate`
  alone (a new orval writing the client differently, Renovate's usual red),
  then Claude if that wasn't it; not when the only failure is the red
  nightly's hold. Renovate ignores the bot's commits (`gitIgnoredAuthors` in
  `default.json`), so it keeps managing the pull request;
- a red nightly gets a fix proposed on `nightly-fix`, unless only the audit
  (the audit exceptions workflow), the deploy or the backup failed.

Claude never pushes or merges, and the bot's token never shares a machine
with the branch's code: the **Fix** job runs Claude, installs and tests with
no write token and hands over a git bundle; the **Push** job, on a clean
runner with `main`'s code only, checks it again (`yarn bot-fix check`: the
fix job's own commits on the judged commit, no conflict marker, no package
going back) and only then mints the token and pushes. A change to a protected
file (tests, `e2e/`, `scripts/`, `docker/`, configs, `.yarnrc.yml`, the audit,
coverage and Renovate files, anything in a `package.json` but its version, so a new dependency) is pushed with the
`hold` label for a person; one to `.github/` is never pushed, since a workflow
a bot edited would run with the secrets, and stays in the run's artifact. CI
runs again on whatever is pushed. Pull requests labelled `hold` are left
alone; three attempts per pull request, then a person takes over (a try
the infrastructure stopped, such as a push refused because the branch moved,
is a retry, not an attempt, with a cap of five); Claude runs
at most 20 times a day per repository. It needs the bot app's secrets and
`CLAUDE_CODE_OAUTH_TOKEN` (or `ANTHROPIC_API_KEY`).

### The nightly

`.github/workflows/nightly.yml` runs at 01:13, Paris time, on `main` as it is
then (**Run workflow** in the Actions tab runs it now):

- **CI itself** (`ci.yml`, called with `nightly: true`), with three more
  checks than on a pull request: coverage (`yarn test:coverage` in place of
  `yarn test`), Playwright in Firefox
  and WebKit as well as Chromium (`E2E_BROWSERS=all`), and no retries
  (`E2E_RETRIES=0`), so a flaky test fails here instead of passing on a
  retry. To run the same locally:
  `E2E_BROWSERS=all E2E_RETRIES=0 yarn test:coverage`, after
  `yarn playwright install firefox webkit`.
- **A dependency audit**, `yarn npm audit --all --recursive --severity high`:
  new flaws appear in code that hasn't changed. When it fails, the
  `Audit exceptions` workflow (also daily) runs `yarn audit:exceptions`: a
  flaw whose fix is younger than the 7-day age gate gets a dated exception
  in `audit-exceptions.json`, removed (and the package upgraded) once the fix
  is old enough; a critical flaw in a package that ships in the image is
  upgraded at once when its fix has npm provenance from the same repository
  as the last release already past the age gate, that version alone let
  past the gate; a fix
  already old enough is installed. It opens a pull request from the bot
  (merged once green: by GitHub in a public repository, by the
  merge-when-green job in a private one) and an issue labelled
  `audit-exception` when the package ships. Before the audit, the nightly
  runs `yarn audit:exceptions --check`, which fails once an exception has
  ended, so none outlives its day even if the workflow stops working. A flaw with no fix is left to a
  person: to accept one, add it to `audit-exceptions.json` with
  `"manual": true`, a `"reason"` and an `"until"`, then run
  `yarn audit:exceptions --write`. Never edit the block it writes in
  `.yarnrc.yml` (docs/specs/automated-maintenance.md).
- **Then the deploy** (`deploy.yml`, [auto-deploy.md](auto-deploy.md)): the
  commit checked is deployed only if everything passed, and the database is
  backed up either way.

A red night opens one issue labelled `nightly`, or comments on the open one,
with each check's result and a link to the run; the next green night closes
it. While it's open, Renovate's pull requests and the sync from the starter
fail CI's "Is the nightly green?" step and don't merge themselves. Renovate's
security fixes (label `security`) aren't held, since one may be what turns it
green, and people's pull requests never are. To merge a held pull request
that fixes it, close the issue: closing it, by hand or on a green night,
runs CI again on the held pull requests (`nightly-closed.yml`,
`scripts/rerun-held.sh`). A cancelled nightly opens no issue and deploys
nothing.

### Coverage

`yarn test:coverage` (`scripts/coverage.ts`) counts what all the tests run,
together: the Vitest suites, and the Playwright tests, in the browser
(Chromium records each test's coverage, `e2e/support.ts`) and in the BFF
(`NODE_V8_COVERAGE`, written when the server stops). Both are mapped back to
the source files through the build's source maps and merged by file, into
`coverage/report/index.html`. It then fails if any metric is below
`coverage-minimums.json`. It needs Docker, like `yarn test`, and takes the
same arguments: `yarn test:coverage e2e/bookings.scenario.spec.ts` shows what
that file covers on its own, without the unit tests or the minimums. `yarn test:unit
--coverage` shows the unit tests' alone.

The minimums are each project's own: the sync adds the file once and never
changes it (`SEED_ONLY`, docs/starter-sync.md). The sync sets them to 0
(`seeded()` in `scripts/sync-from-starter.ts`), since the starter's levels
aren't the project's, and its Claude pass flags the file for a person. Set them once:
run `yarn test:coverage` and write its four figures, rounded down. Untested
files count as uncovered (compiled like the build, so their statements count
too). Vitest's coverage comes through `vitest-monocart-coverage`, so both
are raw V8 data, merged by source file through the source maps (the e2e
build is left unminified for it: `apps/web/vite.config.ts`).

One limit to know: a file is measured on the code that loaded it. Vitest's
compile and the build's split a file into statements slightly differently,
so a file only the e2e tests load counts fewer statements and lines than the
same file loaded by a unit test, and a file both load counts the two sets
together. The figures don't change from one run to the next, but the first
unit test for a file the e2e tests already cover can move the total a little
either way. If a run fails right after such a test, check the file in the
report before anything else. Raise the minimums in the pull request that
raises coverage, to the new level rounded down; never lower them to make a
run pass. A whole journey through a feature is an e2e scenario (the
`e2e-scenario` skill); logic with many cases is a unit test next to it.
