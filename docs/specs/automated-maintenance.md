# Automated maintenance: bot pull requests and audit exceptions

Status: draft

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
- **A token that triggers workflows** pushes and merges. The default token's
  pushes start no CI and its merges start no workflow on `main`, so this uses
  `STARTER_SYNC_TOKEN` (or a GitHub App token), as the sync does already.
- **Claude** (`claude-code-action`, `CLAUDE_CODE_OAUTH_TOKEN`) fixes and
  resolves; it never merges. Merging is a plain job that checks the rules
  below, so what lands on `main` doesn't depend on a model's judgment.
- Everything is in the starter and reaches the projects through the sync.

## Behaviour

### 1. Renovate pull requests keep the generated client in step (no model)

A job on pushes to `renovate/*` runs `yarn install --immutable` then
`yarn api:generate`. If `packages/api/src/generated` changed, it commits it as
a bot with a fixed author and pushes. Renovate's config lists that author in
`gitIgnoredAuthors`, so Renovate keeps rebasing the branch (it stopped on
every pull request this week once a commit wasn't its own). After a rebase
the job runs again.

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

- **A fixed version exists and is younger than 7 days:** add an exception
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
also opens an issue.

### 3. Claude fixes red bot pull requests

When a required check fails on a bot pull request, a workflow runs Claude on
that branch with a fixed prompt: find the root cause in the logs, fix it with
the repository's rules (AGENTS.md), run `yarn verify`, push. Never skip,
disable or loosen a test or a check; never edit `yarn.lock` by hand (start
from `main`'s and run `yarn install`, then check that no package goes back a
version). At most two attempts per head commit; after that, a comment and the
pull request waits.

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

## Out of scope

- Majors: they still wait for a person (Renovate config).
- Pull requests from people.
- Deciding whether a flaw is reachable: the exception rule is by age only.

## Tests

- `audit-exceptions.test.ts`: adds an exception for a fix younger than 7 days,
  with the right `until`; none for an older fix; none without a fix; removes
  an expired one; marks `ships` from production dependencies.
- The merge job's rules as a tested function: refuses a red check, a stale
  head, a conflict, a change request, a held nightly; merges otherwise.
- Each workflow tried once on a throwaway pull request in the starter.

## Open questions

1. Token: keep using `STARTER_SYNC_TOKEN` (a person's token) or create a
   GitHub App for the bot (its own identity, finer permissions)?
2. Cost limits: a cap on Claude runs per day per repository?
3. zbeul's own deviations (nightly started by the server): kept as they are.
