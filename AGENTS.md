# Working on KillerOS

KillerOS is a strict TypeScript extension for the Pi coding agent. It replaces the stock TUI and adds goals, compaction, questions, and workflow commands. Changes must preserve Pi's native settings, request lifecycle, and project trust boundaries.

## Start with the affected behavior

`Killeros.ts` registers and connects features. Keep implementation in `src/`. Preserve registration order, especially goal settlement before request activity and completion notifications. `test/RepositoryContracts.test.ts` checks that order.

Read `README.md` before changing commands, configuration, requirements, or mode behavior. It owns user guidance and the release process.

Use the terms in `GLOSSARY.md` in code, tests, docs, and messages. Its `_Avoid_` lists name rejected synonyms; for example, a handoff produces a handoff summary, not a continuation summary, because continuation means work KillerOS starts without a prompt. Add or change a term there when a change introduces or redefines a concept. Read `docs/adr/` before changing a recorded decision, and record a new ADR there only for a decision that is hard to reverse, surprising, and the result of a real trade-off. For Pi integration changes, consult the installed docs and API types in `node_modules/@earendil-works/pi-coding-agent/`.

Use Node.js and pnpm for development. Use npm for publication and keep `pnpm-lock.yaml` as the dependency lockfile. KillerOS supports Windows only.

Before finishing, check each applicable mode and entry point:

- TUI supports interactive UI and questions. RPC supports goals and automatic compaction without TUI components. Print/JSON modes do not support interactive questions, goals, or automatic compaction.
- Preserve Pi's `tuiMode`, `quietStartup`, and user keybindings. Editor movement must not consume fullscreen transcript navigation.
- Use Pi's native thinking, sampling, MCP, and codemode configuration. KillerOS does not migrate credentials or manage those settings.

## Write TypeScript with Effect v4

Write all TypeScript with Effect v4, tests included. Convert existing non-Effect code only when you change it.

## Keep local files local

`AGENTS.md` and `GLOSSARY.md` are tracked repository guidance. The root `.gitignore` ignores `docs/` and `.pi/`, so ADRs in `docs/adr/` stay local and Git cannot restore a deleted one. Do not force-add those directories or change their ignore rules unless asked.

Open known files in ignored paths directly with `read`. Indexed `find` and `grep` may omit them. Keep private verification helpers in ignored locations. The lint configuration in `.oxlintrc.json` excludes private `.pi/` and `docs/` artifacts.

## Preserve the affected contracts

Read the relevant implementation and tests before changing these behaviors. Keep fixes in the shared owner rather than patching individual callers.

### Goals and compaction

Start with `src/goal-runtime.ts`, `src/goal-command.ts`, `src/goal-settlement.ts`, and `src/auto-compaction.ts`.

- Goal continuation requires an accepted turn decision. Compaction and provider retries must not grant turns or restart completed or blocked goals.
- Keep a goal request goal-owned through settlement, even after it completes or blocks the goal. Otherwise compaction can restart it as ordinary work.
- Guard pending goal commands against committed navigation and competing goal mutations during asynchronous waits. Cancelled navigation preserves valid pending commands.
- Keep `question` and `killeros_goal_update` sequential and `model-only`. Codemode must neither hide them from the model nor expose them to scripts.
- Activate the goal tool for active goals. An eligible later ordinary TUI or RPC request may complete only the same saved blocked goal. That permission is transient, tied to the captured goal snapshot, and grants no automatic turns.

Check `test/Goals.e2e.test.ts`, `test/CompactionGoals.e2e.test.ts`, `test/GoalLifecycle.e2e.test.ts`, and `test/BlockedGoalCompletion.e2e.test.ts`.

### Receipts, notifications, and Git metadata

Request activity and receipts live in `src/activity.ts` and `src/worked-for.ts`. Completion sounds live in `src/notifications.ts`.

- Finalize receipts and sounds at `agent_settled`, not an intermediate provider result.
- Session replacement, reload, and committed tree navigation invalidate pending work and stale contexts. Cancelled navigation preserves valid pending work.
- `src/passive-git-status.ts` owns Git scanning for the footer and `src/change-receipt.ts`. Fix Git correctness and executable safety there.
- Passive scans must not execute repository filters or repository-owned Git shims. A failed scan means unavailable metadata, not an empty repository.

Check `test/runtime-receipts.e2e.test.ts`, `test/Notifications.e2e.test.ts`, `test/runtime-receipt-git.e2e.test.ts`, and `test/runtime-receipt-conversion.e2e.test.ts`.

### Settings and fast mode

- Update `killeros.json` through `src/settings.ts`. Derive each update from the latest settings under the writer lock and preserve unrelated fields. Never replace malformed settings while reporting success.
- `src/codex-fast-state.ts` owns the process-local fast-mode preference. Do not persist it with KillerOS settings.
- Fast mode changes only eligible requests' service tier. Preserve sampling, other payload fields, exact native model matching, endpoint restrictions, and Pi's provider retry behavior.
- A footer label does not prove OpenAI accepted priority service. Azure's provider is `azure`; its Responses API is `azure-openai-responses`. Do not apply OpenAI priority service to Azure.

Check `test/Settings.e2e.test.ts` and `test/runtime-fast.e2e.test.ts`.

### Hooks, trust, and handoff

`src/hooks.ts` and `src/personal-instructions.ts` enforce project trust and file boundaries. `src/handoff.ts` and `src/secret-detector.ts` validate continuation context.

- Hook timeout and cancellation cleanup must account for descendants after shell exit. Report bounded uncertainty when termination cannot be confirmed.
- Process-tree tests must wait for complete PID contents, not just readiness-file creation.
- Reject recognized credentials before creating a handoff destination session. Save validated context before reporting success, without starting an agent turn.

Check `test/Hooks.e2e.test.ts`, `test/Hooks.system.test.ts`, and `test/Handoff.e2e.test.ts`.

## Verify the change

Run commands from the repository root. On a fresh checkout or after lockfile changes:

```bash
pnpm install --frozen-lockfile --ignore-scripts
```

Run an affected test file while working:

```bash
node --test --test-force-exit --experimental-strip-types test/RepositoryContracts.test.ts
```

Application scenarios use the real Pi CLI through `test/support/`, not simulated hosts or private helpers.

For host integration, use `test/PiExtensionContract.test.ts` for packed-package activation and reload, `test/runtime-tools.e2e.test.ts` for tool exposure, and `test/runtime-native-provider.e2e.test.ts` for provider transport, sampling, Azure, and capacity retries. Use the terminal test in `test/PiExtensionContract.test.ts` for inherited editor navigation, `test/Hooks.e2e.test.ts` for trust boundaries, and `test/Hooks.system.test.ts` for public hook process cleanup.

Before finishing a code change:

```bash
pnpm run check
pnpm run test:changed
```

`test:changed` runs the test files that cover the branch's changes since `origin/main`, including uncommitted and untracked files. Run `pnpm run test:changed --dry-run` to see the selection. When you add a module or a test file, map it in `scripts/test-changed.ts`; `test/test-changed.test.ts` fails until you do.

CI runs the full suite when required. Run `pnpm test` locally only when asked. Push only when authorized. To run CI on a pushed branch without a pull request:

```bash
run=$(gh workflow run ci.yml --ref <branch> | grep -oE 'runs/[0-9]+' | cut -d/ -f2)
gh run watch "$run" --exit-status
```

A test that fails in CI and passes on its own is a bug, not bad luck. Do not rerun CI until it turns green. Read the failure report, rerun the failing file locally, and fix the cause in the test, its driver, or KillerOS. If you can't fix it in the current change, open an issue with the failure report and say so in the pull request. Do not add retries, longer timeouts, or skips to make a flaky test pass.

`pnpm run check` runs `tsc --noEmit -p tsconfig.json`, `oxlint --type-aware --max-warnings=0 .` plus `scripts/check-disable-directives.ts` (oxlint has no equivalent of the previous `inlineConfig = false`, so the guard script bans disable directives that would suppress the `no-comments` plugin), and `oxfmt --check` at `printWidth` 80. Tests execute `.ts` files directly. There is no build step.

For README or changelog-only changes, run the focused `RepositoryContracts.test.ts` command and verify affected paths and examples. For release-metadata changes, also run:

```bash
node --test --test-force-exit --experimental-strip-types test/verify-release.test.ts test/release-notes.test.ts
```

For guidance-only changes in `AGENTS.md` or `docs/`, verify referenced paths, headings, and commands directly. Prose alone does not require the runtime suite.

CI pins Node.js 26.13.0 in `.node-version`. The plan job selects PR tests from the diff against the checked-out merge commit's first parent. Shared test inputs and runs without a usable PR diff trigger the full suite. CI uses `test/test-timings.json` to size Windows shards and starts the Ubuntu checks and Windows tests in parallel. When the latest compatible Pi quartet differs from the lockfile, CI also runs a full compatibility matrix. Compatibility installs add the matched quartet with `pnpm add` and must restore `package.json` and `pnpm-lock.yaml` to the checked-out state before the job ends.

Split long tests that loop over independent scenarios into one top-level test per scenario. When a shard regularly finishes well after the others, save the shard logs from a green run with `gh run view <run> --log` and refresh timings with `node scripts/test-suite.ts --record <log>`.

The `Quality` job records a `tested-full-tree-v2` artifact only after successful full-suite checks on a same-repository PR into `main`. On a push to `main`, `.github/actions/tested-tree` checks that the successful PR run covered the exact tree and Pi quartet before reusing its results. On a failed lookup or a mismatch, run the full checks. CodeQL runs in its own workflow. Report which checks ran and what remains unverified.

## Update docs and release metadata when needed

- Update `README.md` when commands, configuration, requirements, or mode behavior change. Keep detailed user guidance there.
- After implementing and verifying a spec, move it from `docs/spec/` to `docs/implemented-spec/`. Leave unfinished and unrelated specs in place.
- Add entries under `CHANGELOG.md`'s `[Unreleased]` only for changes a package user can notice or must act on: new capabilities, behavior changes, fixes, requirement or setup changes, and security fixes. Skip internal upkeep with no user-visible effect: tests, CI and release tooling, lint rules, refactors, documentation edits, repository instructions, plans, specs, and changelog policy.
- Bump versions only when asked. Follow [the README release process](README.md#release-process). `.github/workflows/release.yml` implements publication; `scripts/verify-release.ts` validates it. Do not bypass the publish guard or push version tags manually.

## Keep this guidance useful

Add a rule only for a non-obvious, recurring mistake that a concrete instruction can prevent. Explain the consequence when it is not clear. Keep details for one feature near its code or in a linked task-specific document.

Do not turn this file into a module inventory or a record of completed work. Rewrite or remove outdated guidance instead of appending another account. Remove migration notes when the migration finishes.
