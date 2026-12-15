# Automated maintenance: bot pull requests and audit exceptions

Status: built

## Goal

Dependency updates, syncs from the starter and audit failures reach `main`
without the maintainer opening a session to fix, resolve or merge them. A
pull request from a bot that goes red gets fixed, a conflict gets resolved,
and a green one merges, in every project, private ones included. A new
advisory whose fix is younger than `npmMinimalAgeGate` gets a dated exception
that removes itself on day 7.

Until now each of these took a person (or a Claude session they started):
regenerating the API client after an orval bump, resolving `yarn.lock`
between two Renovate pull requests, adding then removing audit exceptions,
merging in zbeul, where auto-merge isn't available.

## Users and access

- **The maintainer** is told, not asked: an issue when an exception covers a
  dependency that ships in the image, and the nightly issue when nothing could
  fix it. They review nothing by default.
- **Bot pull requests** are the ones this acts on: Renovate's (`renovate/*`),
  the sync from the starter (`sync-from-starter`) and the audit exceptions'
  (`audit-exceptions`). A person's pull request is never touched.
- **A GitHub App, the bot**, pushes and merges. The default token's pushes
  start no CI and its merges start no workflow on `main`; the app's do, and
  they show as the bot's, not a person's. Workflows get a short-lived token
  with `actions/create-github-app-token` from `BOT_APP_ID` and
  `BOT_APP_PRIVATE_KEY`. Setup, once, by the owner (it goes in
  `docs/new-project.md` too): create the app under skyrix-lang (no webhook;
  repository permissions Contents, Pull requests, Issues and Workflows read
  and write, Checks and Actions read; installable on any account), generate a
  private key, install it on every project (Fexoda's too), and add the two
  secrets to each repository.
- **Claude** (`claude-code-action`, `CLAUDE_CODE_OAUTH_TOKEN`) fixes and
  resolves; it never merges. Merging is a plain job that checks the rules
  below, so what lands on `main` doesn't depend on a model's judgment.
- Everything is in the starter and reaches the projects through the sync.

## Behaviour

### 1. Renovate pull requests keep the generated client in step (no model)

When CI fails on a bot's pull request, the Bot fix workflow (step 3) first
runs `yarn api:generate`: if only `packages/api/src/generated` changes and
`yarn verify` passes, that is the fix, pushed as the bot like any other, and
Claude isn't called. Renovate's config lists the bot's commit address in
`gitIgnoredAuthors` (`default.json`), so Renovate keeps updating the pull
request after the bot's commit (it stopped on every pull request someone else
committed to). Renovate rebases only a pull request in conflict
(`rebaseWhen: conflicted`), not each time `main` moves: a fix takes minutes
from plan to push, and on 2026-12-14 both pushes the bot tried were refused
because Renovate had rebased the branch meanwhile. A conflict or a new
version still makes Renovate rebuild the branch, dropping the bot's commit:
CI then fails again and the client is regenerated again, as a new attempt. A
push refused because the branch moved since the plan is a retry instead
(step 3).

Option, if this proves fragile: Renovate run on the maintainer's VPS, where
`postUpgradeTasks` can run `yarn api:generate` inside Renovate's own commit.
Not the default: one more service to keep up, and a token that writes to every
repository on a production machine.

### 2. Audit exceptions until day 7 (no model)

`scripts/audit-exceptions.ts` reads `yarn npm audit --all --recursive
--severity high --json` and `audit-exceptions.json` (id, package, advisory URL,
fixed version, `until`, `ships`), the one place exceptions live; it writes
`npmAuditIgnoreAdvisories` in `.yarnrc.yml` from it.

For each advisory the audit reports:

- **Critical, the package ships, and the fix has npm provenance:** upgrade
  now rather than wait. The fixed version, exactly that one, is allowed past
  the age gate (`npmPreapprovedPackages`), the package is upgraded, and the
  pull request merges once green (step 5). An issue labelled
  `audit-exception` says the gate was bypassed, for which version and why.
  Provenance (a build attested by the package's own CI) is the guard against
  a hijacked maintainer account publishing a "security fix": without it, the
  next rule applies.
- **Otherwise, a fixed version exists and is younger than 7 days:** add an exception
  until the day it turns 7 days old, plus one. `ships` says whether the
  package ends up in the image (`yarn why` from the BFF and web workspaces'
  production dependencies). If it does, also open an issue labelled
  `audit-exception` saying which advisory, why, until when.
- **A fixed version is 7 days old or more:** no exception; the upgrade
  (`yarn up -R <package>`, or a `resolutions` entry when a parent pins the
  old major, as `node-gyp` did with `tar`) goes in the same pull request,
  then left to step 3 if it fails.
- **No fixed version:** nothing automatic. The nightly stays red and its
  issue says so: a person decides.

Exceptions whose `until` has passed are removed and the package upgraded, as
above. The script runs at the start of the nightly's audit job and once a day
on its own; any change goes in one `audit-exceptions` pull request.

Why it's acceptable: the 7-day gate guards against a malicious new release; an
exception keeps a version with a known, public flaw for at most 7 days while
the fix ages. That is bounded but not zero, which is why a shipped dependency
also opens an issue, and why a critical flaw in one is fixed at once when the
fix's provenance can be checked.

### 3. Claude fixes red bot pull requests

When a required check fails on a bot pull request, a workflow runs Claude on
that branch with a fixed prompt: find the root cause in the logs, fix it with
the repository's rules (AGENTS.md), run `yarn verify`, push. Never skip,
disable or loosen a test or a check; never edit `yarn.lock` by hand (start
from `main`'s and run `yarn install`, then check that no package goes back a
version). At most three attempts per pull request; after that, a comment and
the pull request waits. A try the infrastructure stopped (a failed fetch, a
push refused because the branch moved) is a retry, not an attempt: at most
five, so a lasting breakage still stops. A change touching tests, e2e, ci or workflow files,
audit or coverage settings, or anything in a package.json but its version (a new dependency
included) is pushed held: the pull
request gets the `hold` label for a person.

A red check caused by the nightly hold ("Is the nightly green?") is not a
failure to fix: it waits for the nightly.

### 4. Conflicts are resolved by Claude, and resolved syncs merge

A bot pull request with a conflict with `main` gets `main` merged in by
Claude: `yarn.lock` from `main`'s then `yarn install`, generated files
regenerated, other files resolved keeping the project's choices. The sync
already resolves its own conflicts; it no longer turns auto-merge off when it
did (this reverses "conflicts, even ones Claude resolved, wait for a person").
CI and the review are the checks.

### 5. Merge when green, private repositories included

A job runs when checks complete on a bot pull request. It merges (merge
commit) if every required check passed on the current head, it has no
conflict, no review asks for changes, and the nightly hold allows it. In
public repositories GitHub's auto-merge does the same; this job is what
private repositories (zbeul) use, where auto-merge isn't available.

### 6. A red nightly gets a fix proposal, merged like the rest

When the nightly fails and step 2 didn't fix it, Claude opens a pull request
with a fix (branch `nightly-fix`), which then merges like any bot pull request
once green. This reverses "a fix for a red nightly waits for a person"
(`nightly-and-release.md`): the nightly, the CI and the review are the checks.

## Data

`audit-exceptions.json` at the root (versioned). No database change.

## Pages and API

None.

## Known limits

- "Ships" is by package name: a flaw in a build-only copy of a package that
  also ships counts as shipping (more early upgrades and notices, never
  fewer). The image's migrate stage, which runs `drizzle-kit` with all of
  `node_modules`, isn't counted as shipping.
- Provenance is trusted only from the repository of the last release already
  past the age gate, which had provenance too: a stolen npm token can
  publish with valid provenance from the attacker's own repository, and
  publish two releases in a row.
- One app key sits in every repository's secrets: anyone who can read one
  repository's secrets can act as the bot on all of them.

## Out of scope

- Majors: they still wait for a person (Renovate config).
- Pull requests from people.
- Deciding whether a flaw is reachable: the exception rule is by age only.

## Tests

- `audit-exceptions.test.ts`: upgrades at once a critical, shipped package
  whose fix has provenance, allowing only that version; falls back to an
  exception without provenance, when not critical, or when it doesn't ship;
  adds an exception for a fix younger than 7 days,
  with the right `until`; none for an older fix; none without a fix; removes
  an expired one; marks `ships` from production dependencies.
- The merge job's rules as a tested function: refuses a red check, a stale
  head, a conflict, a change request, a held nightly; merges otherwise.
- Each workflow tried once on a throwaway pull request in the starter.

## Decisions

Agreed with the owner on 2026-12-02:

1. The bot is a GitHub App (see "Users and access").
2. Claude runs at most 20 times a day per repository; past that, the pull
   request waits and the nightly issue says so.
3. zbeul keeps its own deviations (nightly started by the server's cron).
4. A critical flaw in a shipped dependency is fixed at once when the fix has
   npm provenance, instead of waiting for the age gate.

## Open questions

None.
