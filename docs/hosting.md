# Hosting

AGI IS HERE is a static web app: players' browsers
talk to their AI provider directly. Any static host that serves HTTPS can run a
copy.

## Building and serving

Run `npm ci` at the root, then `npm run build`, and serve `app/dist` over HTTPS. Copy the security and cache
headers from [app/staticwebapp.config.json](../app/staticwebapp.config.json):
CSP, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and
`Cache-Control`. Keep `https://api.openai.com`, `https://api.anthropic.com` and
`https://generativelanguage.googleapis.com` in
CSP `connect-src` so browser provider requests can reach them. The CSP permits
local workers, blob media and image previews, and restricts scripts to the app's
origin. Configure the `/assets/*` immutable cache rule alongside the default
`no-store` policy.

`node --experimental-strip-types scripts/serve-production.ts` serves `app/dist`
with those headers for local production checks (`AGI_E2E_PORT`, default 5299).

[app/staticwebapp.config.json](../app/staticwebapp.config.json) also answers a
missing address with `404.html`. The canonical address and link preview in
`app/index.html`, `app/public/robots.txt` and `app/public/sitemap.xml` name
`agi.monotio.com`; change them to your own address.

For a subpath such as `/agi/`, build with:

```bash
npm --prefix app run build -- --base=/agi/
```

Check worker loading, ZIP import and provider connections on the actual host.
Production calls providers directly; only the development server proxies those
requests locally.

## Including games on your site

The tutorial is included in the build. To offer additional games you have
permission to redistribute, put their public AGI resources under
`app/public/games/<id>/` and add an entry to `app/public/catalog.json` before
building. You can also upload these folders and the manifest directly beside a
deployed `index.html`.

```json
{
  "format": "monotio.agi.catalog",
  "version": 1,
  "games": [
    {
      "id": "garden",
      "version": "1.0.0",
      "title": "The Garden",
      "description": "An afternoon in an unusual garden.",
      "author": "Your studio",
      "license": "MIT",
      "path": "games/garden/",
      "preview": "cover.png",
      "files": [
        "LOGDIR",
        "PICDIR",
        "VIEWDIR",
        "SNDDIR",
        "VOL.0",
        "WORDS.TOK",
        "OBJECT",
        "GAME.JSON"
      ]
    }
  ]
}
```

- List the actual filenames, preserving their case. List optional files such as
  `GAME.JSON` only if they are present.
- Use the game's actual license, and keep its required attribution and license
  files alongside the published game.
- The manifest fetches only declared public AGI files, never `PROJECT.JSON` or
  authoring conversations.
- Paths are relative to the manifest on the same origin, including when the app
  is hosted under a subpath.
- `preview` is optional: the file name of a PNG cover in the game's directory,
  outside `files`. The card shows it before play.

Each entry appears in **Your games** with **Play**, and with its cover when it
has one. Nothing else loads before play: **Play** fetches the declared files and
checks the opening, reporting missing or broken resources before the game
starts. Playing stores that release in the
browser; later visits use the saved copy and checkpoint. Change the entry's
version when you publish changed resources, so an existing player's saved
release stays intact.

A link ending in `#play/<id>` adds that game and starts it, so you can share one
game directly.

## Upgrading to 1.2

Existing 1.1 browser progress loads automatically in 1.2. The app adopts supported
autosaves, save slots and visited-room maps into storage identities tied to the
project lifetime or installed release, and retains the legacy records. Projects
and private archives retain version 1 with optional workspace and History data;
released recordings and recorded game tests remain readable through their
version migrations. See [project storage and archives](architecture.md#how-it-fits-together)
for the format boundaries.

## Production releases

The public site at [agi.monotio.com](https://agi.monotio.com/) deploys from
`main`.

- Only the owner may merge into protected `main`, and the required CI checks
  apply to administrators too.
- A successful push to `main` builds the production artifact, checks it in
  separate Chromium and WebKit jobs (`npm --prefix app run e2e:production`) and
  deploys from that same CI run.
- The deploy job then checks that the public site serves that artifact: the
  index carries the commit's build identifier (`<meta name="agi-build">`) and
  the entry assets match the artifact's SHA-256 digests
  (`scripts/verify-deploy.ts`).
- Pull request jobs have no deployment access, and workflows from outside
  contributors require approval.
- Fixture games are never deployment inputs. Browser failures keep their traces
  for diagnosis.

### Release branches

`main` is what is live. Work for a minor release gathers on `release/X.Y`:

1. Each release candidate is a pull request from `rc/X.Y-rc.N` into
   `release/X.Y`, with the version in both `package.json` files set to
   `X.Y.0-rc.N`. It is squash-merged once CI passes and the owner accepts it.
   Before acceptance, run every walkthrough tape whole in the browser with the
   local game fixtures: `npm --prefix app run e2e:walkthrough-full`. CI has no
   fixtures, and other runs replay most tapes only to their openings.
2. When the release passes QA, bump both versions to `X.Y.0` on `release/X.Y`
   and open a pull request from `release/X.Y` into `main`. Merging it deploys.
3. Once the deploy job's build identity and asset digest check and the deployed
   browser suite pass, tag the `main` commit `vX.Y.0` and publish a
   GitHub Release on the tag using the [release notes](#release-notes) section
   of the pull request.
4. Delete `release/X.Y` after its `vX.Y.0` tag. Tags are permanent; the branch
   is temporary.

#### Release cut checklist

Before opening the final `release/X.Y` → `main` pull request:

- [ ] Finish the [release review](#release-review).
- [ ] Update dependencies and clear the open alerts
      ([dependency updates](#dependency-updates)).
- [ ] Sync public docs and in-app help with shipped behavior:
      [README.md](../README.md), [docs/features.md](features.md),
      `app/src/shell/helpContent.ts` and `docs/media/`.
- [ ] Update [CHANGELOG.md](../CHANGELOG.md) with the release date (`YYYY-MM-DD`)
      and contributor credits.
- [ ] Bump `version` in both `package.json` and `app/package.json` to `X.Y.0`.
- [ ] Run [the gate](testing.md#the-gate) (`npm run gate`) with your game
      fixtures installed, and an original/fan game playtest audit.
- [ ] Open and merge the release pull request into `main`, verify the deployed
      site (`scripts/verify-deploy.ts` and `e2e:production`), tag `vX.Y.0`,
      publish the GitHub Release, and delete `release/X.Y`.

A patch release is a hotfix, and it stays small: at most about 1,500 net lines in
`src/` and `app/src/` (`git diff --shortstat main... -- src app/src`) and no new
saved field. Anything larger is a minor release and goes through a release
candidate. It branches from the latest `main`, sets both
package versions to `X.Y.Z`, and merges into `main` through its own fully
checked pull request, with the same full walkthrough run before it is
accepted. Before the pull request opens, check the pictures, guides, README and
in-app Help against what the patch changed. There is no back-merge into a release branch. Verify
deployment before tagging `vX.Y.Z` and publishing its release notes. The next
minor release, `release/X.(Y+1)`, is cut from `main` when it starts.

The pull request that sets a release version also dates its `CHANGELOG.md`
entry with the day it opens: `## [X.Y.Z] - YYYY-MM-DD`, never `Unreleased`. If
it merges on a later day, update the date in the same pull request before
merging, so `main` never ships an undated entry.

To roll back, merge a fix or a revert into `main`; it deploys forward through
the same checks. Never deploy code older than the browser data it will meet:
version 1.1 cannot open the browser database that 1.2 created. Re-running CI
rebuilds the same commit, so never re-run an older release job to roll back.

Verify build identity and asset hashes against a downloaded CI artifact with:

```bash
npm run verify:deploy -- --url https://agi.monotio.com --commit COMMIT_SHA --artifact ARTIFACT_DIR
```

Optional `--attempts` and `--delay` control retry count and delay. Then verify
browser behavior with:

```bash
AGI_DEPLOY_URL=https://agi.monotio.com npm --prefix app run e2e:production
```

A deployed site omits the build's chunk graph, so this run skips the lazy-loading
check; the local production run and `npm run check:bundle` cover that build.

Credentials, deployment identity and gateway configuration live outside this
repository.

#### Release review

Freeze the commit first. Wait until every automated reviewer has reported on it,
merge their findings and your own into one list without duplicates, fix them
together and push once. This holds for patch releases too.

The depth of a review follows what changed. A change to saves, formats, storage or
the worker gets an independent reader for its failure paths, however small it is.
Copy, guides and a change inside one editor need their own tests and a read of the
diff.

Before a release candidate is accepted, answer every automated review thread
against the code, not necessarily with code. An answer that declines a finding
names the file and line in the frozen commit that it rests on.
[Done](../AGENTS.md#done) says which findings block a release and where a
declined one is written down.

Then have another vendor's reviewer read the whole change once for failure paths,
a second tab, and closing before a write commits. Reviews of one push at a time
miss properties of the whole system.

When the maintainer asks for outside experts, prepare one consultation for each
angle with [candidate-expert-review](../.claude/skills/candidate-expert-review/SKILL.md)
and keep the packets local under `.local/expert-review/`.

A passing build or permission to push does not settle a product question. Tell the
owner directly which open choice blocks the merge.

#### Dependency updates

Dependencies are updated by hand as part of a release, patch releases included:
the root and `app/` packages, `evals/`, and the GitHub Actions pinned by commit
in `.github/workflows/` and `scripts/ci/setup/`. No bot opens update pull
requests.

GitHub's vulnerability alerts stay on. Read the
[open alerts](https://github.com/monotio/agi/security/dependabot) when a release
starts. An alert that affects the deployed site gets its own hotfix.

Take a new TypeScript version only when `typescript-eslint` supports it. A
Playwright update also moves its [container image](testing.md#ci-verification).

npm 10, which comes with Node 22, drops the `libc` fields each time it writes a
lockfile. Linux then installs two builds of every native package. Put the fields
back before committing; `test/repository-policy.test.ts` checks both lockfiles.

#### Release notes

For minor releases and hotfixes, start the pull request with **Release notes**.
Write for players and creators. Summarize the main benefit in one paragraph,
then group the most useful changes by task. Mention compatibility, any action
people need to take, known limitations and contributor credits where relevant.
Link the changelog for the full list. A small fix can fit in one paragraph.

Put **Verification** below the notes for reviewers. Link the checks, summarize
the evidence and disclose any gaps. Resolve outstanding product questions
with the maintainer before recommending a merge. When publishing the GitHub
Release, copy only the release notes section. Omit verification, review
history and automated badges.

#### Posts

Posts, release notes and other promotion may show a few frames of a commercial
game as comparison or commentary, such as the original interpreter beside this
engine on the same scene. Capture them from your own copies, credit the game and
its rights holder on the image, and say the project is not affiliated with them.
They never serve as a logo or the main image of a paid ad. Never share or point to
game files, disk images or ROMs, and keep these images out of the repository.

### Pull requests from forks

1. **Provenance and release contract:** verify there are no commercial game
   assets, copied interpreter code, or personal paths, and confirm any stored
   or archive format changes follow the [release contract](../AGENTS.md#release-contract).
2. **Cross-vendor review:** run an independent `--read-only` review (see
   [Parallel agent lanes](agent-lanes.md#run-and-wait)) against the full PR
   diff and check failure paths before running fork workflows.
3. **Merge forward without rewriting history:** if the target branch moved on
   and the contributor kept **Allow edits by maintainers** enabled, merge the
   target branch forward into the PR branch rather than force-pushing, keeping
   the contributor's commits intact.
4. **Approve CI:** approve the fork's GitHub Actions workflow runs once the diff
   is audited and wait for all required checks to pass.
5. **Squash-merge and credit:** squash-merge with the contributor's authorship
   preserved and credit the contributor in `CHANGELOG.md`.
