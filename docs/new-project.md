# Starting a new project from the starter

Every step to go from nothing to a project that follows the starter by
itself: its code, its GitHub repository, auto-merge, CI, Claude, Renovate and
the starter sync. When it's done, you only work on branches: pull requests
merge themselves once CI passes, Renovate keeps versions current, and what's
merged into the starter reaches the project within minutes.

Each step says who does it:

- **Claude**: a command Claude can run for you.
- **You**: needs your browser, an account, or a secret Claude must never see.

## Ask Claude to do it

In a Claude Code session in `project-starter` (or a folder that holds it),
say:

> Set up a new project from the starter, following docs/new-project.md:
> slug `acme-portal`, title "Acme Portal", public repository.

Claude runs the **Claude** steps and stops at each **You** step with what to
do. At the end it runs `scripts/check-github.sh` and reports what's missing.

## What you need

- `gh`, signed in as the owner of the repositories (`gh auth status`), Node
  24 with Corepack, Docker.
- A checkout of the starter at `~/Workspace/project-starter`, on `main`, up to
  date (`git switch main && git pull`).
- Done once, already in place for the existing projects (see "Once, for every
  project" at the end): the `STARTER_SYNC_TOKEN` token, a Claude token, and the
  Renovate and Claude GitHub apps installed on your account.

## 1. Make the code (Claude)

From a fresh clone of the starter, so the rename starts from its latest
commit, which `.starter.json` records:

```bash
cd ~/Workspace
git clone https://github.com/skyrix-lang/project-starter.git acme-portal
cd acme-portal
yarn install
yarn rename acme-portal "Acme Portal"
```

`yarn rename` replaces the starter's name wherever it's an identifier: the
`@booking/*` package scope, the root package and image, the local containers,
database, Keycloak realm and client, and the site name. It leaves the bookings
feature alone: keep it to copy from, and remove it when the project has its
own. It also writes `.starter.json`: commit it, it's where
`yarn sync-from-starter` starts from.

Then give it its own history, starting from the renamed code:

```bash
rm -rf .git
git init -b main
git add -A
git commit -m "Initial commit: acme-portal, from project-starter"
```

Then, as `yarn rename` says at the end: `rm -f .env && yarn setup`,
`yarn verify && yarn test`. Still yours to write: the description in
`package.json`, and the site's description, logo and metadata in
`apps/web/index.html` and `packages/core/src/site.ts`. The look: run the
`design` skill, which takes the brand from a brief and references to its own
theme and `docs/design.md` (until then, that file describes the starter's
default brand).

## 2. Create the repository and push (Claude, after you say yes)

```bash
gh repo create skyrix-lang/acme-portal --public --source . --push
```

**Public or private?** Auto-merge needs `main` to require CI, and GitHub Free
offers that (rulesets) on public repositories only. On a private repository
you need GitHub Pro (or a Team organization); without it everything else
works, but sync pull requests wait for you to merge them (the sync workflow
checks, and never turns auto-merge on where `main` requires no checks).

## 3. Repository settings (Claude)

```bash
~/Workspace/project-starter/scripts/setup-github.sh skyrix-lang/acme-portal
```

It allows auto-merge, merge commits only (a squash would lose the starter
commits `.starter.json` records), deletes merged branches, and adds a ruleset
on `main`: changes only through a pull
request, with CI's checks and Playwright jobs passing. Without required
checks, GitHub would merge an auto-merge pull request before CI has run.
Safe to run again.

## 4. Secrets (You)

Claude must never see these values: you paste them, `gh` sends them.

1. **Add the repository to the `STARTER_SYNC_TOKEN` token.** It's a
   fine-grained token covering only the repositories you picked:
   [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens)
   → the token → **Edit** → Repository access → add `acme-portal` → Save.
   Its value doesn't change.
2. **Set both secrets** in the new repository. Each command asks you to paste
   the value. Paste the token alone: an extra line or space breaks it.

   ```bash
   gh secret set STARTER_SYNC_TOKEN -R skyrix-lang/acme-portal
   ```

   ```bash
   gh secret set CLAUDE_CODE_OAUTH_TOKEN -R skyrix-lang/acme-portal
   ```

   GitHub never shows a secret again. If you didn't keep the values: a new
   fine-grained token, or `claude setup-token` for a new Claude token
   (`sk-ant-oat…`, about a year). Then update every repository that uses it.

3. **Give the bot access.** The maintenance bot is a GitHub App,
   `skyrix-maintenance-bot`: install it on the new repository
   ([github.com/apps/skyrix-maintenance-bot/installations/new](https://github.com/apps/skyrix-maintenance-bot/installations/new)
   → the owner → **Only select repositories** → add it), then set its two
   secrets: the App ID, then the whole private key file (`.pem`, from the
   app's settings, **Generate a private key** if you didn't keep one).

   ```bash
   gh secret set BOT_APP_ID -R skyrix-lang/acme-portal
   ```

   ```bash
   gh secret set BOT_APP_PRIVATE_KEY -R skyrix-lang/acme-portal < bot.private-key.pem
   ```

   To create the app the first time: the owner's **Settings** → **Developer
   settings** → **GitHub Apps** → **New GitHub App**, no webhook, repository
   permissions Contents, Pull requests, Issues and Workflows read and write,
   Checks and Actions read, installable on any account.

   The same key goes in every repository: whoever can read one repository's
   secrets can act as the bot on all of them, workflow files included. Give
   write access to these repositories only to people you'd trust with all of
   them, and generate a new key (then update every repository) if one leaks.

What they do: `STARTER_SYNC_TOKEN` lets the sync workflow open pull requests
that run CI (and push changes to workflow files), and lets the starter send
the project its "sync now" signal. `CLAUDE_CODE_OAUTH_TOKEN` runs Claude on
your subscription: the review on every pull request, `@claude`, and the pass
over each sync. Without it no sync counts as clean, so none merges itself. The bot's
secrets let the maintenance workflows push and open pull requests that run
CI, as the bot rather than as you (docs/specs/automated-maintenance.md):
without them, they do nothing.

## 5. Tell the starter about it (Claude)

Add the repository to the starter's `STARTER_PROJECTS` variable, the list the
starter notifies when its `main` changes:

```bash
current=$(gh variable get STARTER_PROJECTS -R skyrix-lang/project-starter)
gh variable set STARTER_PROJECTS -R skyrix-lang/project-starter \
  --body "$current skyrix-lang/acme-portal"
```

## 6. Renovate and Claude apps (You)

- **Renovate:** [github.com/settings/installations](https://github.com/settings/installations)
  → Renovate → **Configure** → Repository access → add `acme-portal`. Then on
  [developer.mend.io](https://developer.mend.io) → skyrix-lang → acme-portal,
  click **Run Renovate scan**. Its first run opens the "Dependency Dashboard"
  issue. Nothing to add to the repository: `yarn rename` pointed
  `renovate.json` at the starter's policy for projects (`project.json`).
- **Claude:** if the Claude GitHub app is installed for selected repositories
  only, add `acme-portal` the same way (Claude → **Configure**). If it's
  installed for all repositories, there's nothing to do.

## 7. Security alerts and notifications (You)

- **Dependabot alerts: on.** Repository → **Settings → Advanced Security**
  (or "Code security") → **Dependabot alerts → Enable**. Or, from a terminal:

  ```bash
  gh api -X PUT repos/skyrix-lang/acme-portal/vulnerability-alerts
  ```

  GitHub then lists known vulnerabilities in the **Security** tab, and
  Renovate sees them: it opens a `[SECURITY]` pull request for each, on its
  next pass (within hours, not on Monday), which merges itself once CI passes.
  A fix published less than 7 days ago waits until it's 7 days old
  (`.yarnrc.yml`), on purpose.

- **Dependabot security updates: leave off**, and don't add a
  `.github/dependabot.yml`. Renovate is the only bot opening pull requests:
  Dependabot's would duplicate Renovate's, ignore `default.json` (the 7-day
  wait, merge commits), get no secrets (the Claude review fails) and wait for
  you to merge them.
- **Not too many notifications** (once for your account, already done):
  [github.com/settings/notifications](https://github.com/settings/notifications)
  → **Dependabot alerts** → "Email weekly digest" (or GitHub only). Most
  alerts are already fixed and merged when you read it; the digest still shows
  one that's stuck (a major update, or no fix yet). To hear only about pull
  requests that need you, set the repository's **Watch** menu to
  "Participating and @mentions".

## 8. Check (Claude)

```bash
~/Workspace/project-starter/scripts/check-github.sh skyrix-lang/acme-portal
```

Every line should say `ok`. Renovate's line can stay `FAIL` until its first
scan has run. Then try the whole chain once:

1. **The starter's signal:** run the starter's **Notify projects** workflow
   (`gh workflow run notify-projects.yml -R skyrix-lang/project-starter`). Its
   log says "Asked skyrix-lang/acme-portal to sync", and the project's **Sync
   from starter** workflow runs: "Nothing new in the starter".
2. **A pull request:** open a small one (a README line). CI and the Claude
   review run; turn on auto-merge (`gh pr merge --auto --merge`, or ask Claude)
   and it merges itself once CI passes.

## 9. Deploying automatically (optional)

To have `main` deployed to a server every night once the nightly checks passed on it, with
the database backed up to Cloudflare R2 first: the steps, SSH key, secrets
and bucket included, are in [auto-deploy.md](auto-deploy.md).

## In an organization, private, on your own runners

For a project owned by an organization (here `acme-org`) rather than your
account, as a private repository whose CI runs on the organization's
self-hosted runners. Steps 1 to 8 still apply, with these differences.

- **Private on GitHub Free (You decide first):** rulesets aren't enforced on
  private repositories (the API answers 403 "Upgrade to GitHub Pro"), so step
  3 can't protect `main`, and clean syncs wait for you to merge them (the
  sync workflow warns). A paid plan (GitHub Team for an organization) fixes
  it, or keep the repository public.
- **Step 2 (Claude):** `gh repo create acme-org/acme-portal --private --source . --push`.
- **Step 4, a token for the organization (You):** a fine-grained token has a
  single resource owner, so the organization's projects need their own. The
  starter has room for one such organization (a single `STARTER_SYNC_TOKEN_2`
  and `STARTER_SYNC_TOKEN_2_OWNER`): a second one would replace the first's
  token and break its syncs. Once, for that organization: a
  [new fine-grained token](https://github.com/settings/personal-access-tokens/new),
  resource owner `acme-org`, "Only select repositories" (its projects), with
  _Contents_, _Pull requests_ and _Workflows_ set to read and write. The
  organization may hold it for an admin's approval (its **Settings →
  Personal access tokens → Pending requests**). Then, once, in the starter:

  ```bash
  gh secret set STARTER_SYNC_TOKEN_2 -R skyrix-lang/project-starter
  ```

  ```bash
  gh variable set STARTER_SYNC_TOKEN_2_OWNER -R skyrix-lang/project-starter --body acme-org
  ```

  For each project in the organization: add the repository to that token,
  and set the project's own `STARTER_SYNC_TOKEN` to it (not your account's).

- **Step 5 (Claude):** add `acme-org/acme-portal` to `STARTER_PROJECTS`.
- **Step 6, apps on the organization (You):** install
  [Renovate](https://github.com/apps/renovate) and
  [Claude](https://github.com/apps/claude) on `acme-org` for selected
  repositories, and add the project
  (`github.com/organizations/acme-org/settings/installations` once they're
  installed). The Claude workflows can't work without the app: they get their
  GitHub token through it, not from the workflow's own token.
  `renovate.json` keeps extending the public starter's preset.
- **Own runners (You, then Claude):** runners registered on the organization
  with a label (here `my-runners`), with what
  [development.md](development.md#ci) ("CI") lists installed: Node with
  Corepack, `gh`, git, jq, curl, Docker with compose and buildx, and
  Chromium's system libraries. In the organization's **Settings → Actions →
  Runner groups**, leave "Allow public repositories" off (a public
  repository's pull requests from forks would run on your machine), and
  limit the group to selected repositories. Then point the project at them:

  ```bash
  gh variable set RUNNER -R acme-org/acme-portal --body my-runners
  ```

  Step 8's pull request then runs its jobs on `my-runners`; the nightly
  deploy stays on GitHub's runners.

### Moving an existing project into the organization

1. **Transfer (Claude, after you say yes):**
   `gh api repos/skyrix-lang/acme-portal/transfer -f new_owner=acme-org`, then
   `gh repo edit acme-org/acme-portal --visibility private --accept-visibility-change-consequences`
   if it becomes private. Secrets, variables, environments and settings come
   along.
2. **Token (You):** your account's token no longer covers it (checkouts fail
   with 403): add it to the organization's token and set its
   `STARTER_SYNC_TOKEN` again, as above.
3. **The starter (Claude):** in `STARTER_PROJECTS`, replace
   `skyrix-lang/acme-portal` with `acme-org/acme-portal`.
4. **Apps and runners (You):** as above.
5. **Locally (Claude):**
   `git remote set-url origin git@github.com:acme-org/acme-portal.git`. CI
   pushes the image to `ghcr.io/acme-org/acme-portal` from then on.

## When something doesn't work

| Symptom                                           | Cause, and the fix                                                                                                                                                      |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Claude review fails in about 2 seconds        | The Claude token is wrong (often an extra line pasted with it): set it again, then re-run the job.                                                                      |
| The Claude review doesn't run                     | The pull request was opened as a draft: close and reopen it, or comment `@claude review`. Renovate's pull requests are skipped on purpose.                              |
| CI doesn't run on a sync pull request             | `STARTER_SYNC_TOKEN` is missing: pull requests opened with GitHub's default token don't run workflows.                                                                  |
| The sync fails on a workflow file                 | Same: the default token can't push workflow changes.                                                                                                                    |
| Notify projects: "Couldn't reach" a repository    | The token doesn't cover that repository (step 4.1).                                                                                                                     |
| A clean sync doesn't merge itself                 | `main` requires no checks (step 3; on a private repository, GitHub Pro), or auto-merge isn't allowed. The run's warning says which.                                     |
| A sync pull request is a draft                    | Conflicts Claude couldn't resolve: fix the `<<<<<<<` markers on its branch, push, mark it ready.                                                                        |
| No Dependency Dashboard                           | Renovate can't see the repository, or hasn't run yet (step 6).                                                                                                          |
| `gh pr merge --auto`: "auto-merge is not allowed" | Step 3 wasn't run on this repository.                                                                                                                                   |
| A vulnerability alert gets no pull request        | Dependabot alerts are off (step 7), Renovate hasn't run since, the fix is a major update (waits for you, on the Dependency Dashboard), or there's no fixed version yet. |
| Pull requests from Dependabot                     | Dependabot security updates are on, or a `.github/dependabot.yml` exists: turn them off and delete it (step 7), and close its pull requests.                            |
| `corepack` or `gh`: command not found             | On a self-hosted runner, a tool GitHub's runners have is missing: install it on the runner ([development.md](development.md#ci), "CI").                                 |
| Checkout or sync fails with 403 after a transfer  | The project's `STARTER_SYNC_TOKEN` belongs to the old owner: use the new owner's token ("In an organization" above).                                                    |
| The Claude workflows fail in an organization      | The Claude GitHub app isn't installed on the organization, or not for this repository ("In an organization" above).                                                     |

## Once, for every project

Already done; here for when a token expires or you start over.

- **`STARTER_SYNC_TOKEN`:** a
  [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new),
  resource owner `skyrix-lang`, repository access "Only select repositories"
  (the starter and every project), with _Contents_, _Pull requests_ and
  _Workflows_ set to read and write. Set it in the starter and in every
  project. When it expires, syncs stop opening pull requests: make a new one
  and update it everywhere.
- **`CLAUDE_CODE_OAUTH_TOKEN`:** `claude setup-token`, set in the starter and
  every project. When it expires, reviews fail in seconds and no sync is clean.
- **The starter itself:** `scripts/setup-github.sh skyrix-lang/project-starter`,
  the `STARTER_PROJECTS` variable, and both secrets.
- **Apps:** [Renovate](https://github.com/apps/renovate) and
  [Claude](https://github.com/apps/claude) installed on your account.
- **Notifications:** Dependabot alerts as a weekly digest (step 7).

How the sync and Renovate work: [starter-sync.md](starter-sync.md).
