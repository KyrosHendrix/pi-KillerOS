- KillerOS supports Windows only. Use Node.js and pnpm for development, `pnpm-lock.yaml` for dependencies and npm for publication.
- Write strict TypeScript with Effect v4, including tests. Convert existing code only where you change it.
- Read the affected implementation and tests. Fix the shared owner in `src/`. Keep `Killeros.ts` for registration and wiring. Preserve registration order: goal settlement precedes request activity and completion sounds.
- Follow `GLOSSARY.md`, including its rejected synonyms, in code, tests, docs and messages. Update it when concepts change.

## Pi integration

- Consult installed docs and types in `node_modules/@earendil-works/pi-coding-agent/`. Check each affected entry point against [Pi modes and settings](README.md#pi-modes-and-settings).
- Restrict interactive questions to the TUI. Support goals and automatic compaction in TUI and RPC, never print/JSON. Keep RPC independent of TUI components.
- Preserve `tuiMode`, `quietStartup` and user keybindings. Editor movement must not intercept fullscreen transcript navigation.
- Leave thinking, sampling, MCP and codemode settings to Pi. Never migrate credentials.
- Keep `question` and `killeros_goal_update` sequential and `model-only`, visible to the model but inaccessible to codemode scripts.

## T3 Code features

T3 Code runs Pi in RPC mode. Keep these features in step with [the RPC host docs](README.md#pi-modes-and-settings), and recheck them in the T3 Code desktop app when you change them:

- Goal label: `setStatus` with `statusKey: "killeros-goal"`, owned by `src/goal-runtime.ts`.
- Task list label: `setStatus` with `statusKey: "killeros-task-list"`, owned by `src/task-list.ts`.
- Task list chat notice: `notify` after each accepted nonempty update, owned by `src/task-list.ts`. Keep U+3000 padding after the `☷ Tasks` summary so T3 Code's closed row hides the step lines. Use `notify`, not `pi.sendMessage`, to keep it out of model context.
- Questions: outside the TUI, `src/question.ts` hides `question` from the model and asks it to put questions in its reply.

## Requests and goals

- Finalize receipts and completion sounds at `agent_settled`, not on provider results.
- Invalidate pending work and stale contexts on committed navigation, including session replacement and reload. Preserve valid work on cancelled navigation. After each async wait, reject pending goal commands invalidated by navigation or competing goal changes.
- Require an accepted turn decision for goal continuation. Keep requests goal-owned through settlement, even after blocking or completing the goal. Neither compaction nor provider retries grant turns or restart blocked or completed goals.
- Activate the goal tool for active goals. An eligible later ordinary TUI or RPC request may complete a blocked goal only if the saved goal still matches the captured snapshot. Permission expires with the request and grants no turns.

## Settings and fast mode

- Update `killeros.json` through `src/settings.ts`. Read the latest settings under the writer lock, preserve unrelated fields and fail on malformed settings.
- Keep fast mode process-local in `src/codex-fast-state.ts`. Change only the service tier for eligible native models and endpoints. Preserve exact matching, sampling and Pi retries. Exclude Azure. The footer shows preference, not acceptance.

## Trust and handoff

- Enforce project trust and file boundaries for personal instructions.
- Reject recognized credentials before creating a linked session. Save the validated handoff summary before reporting success. Start no agent turn.

## Docs and releases

- Read `README.md` before changing commands, configuration, requirements or mode behavior. Update it with those changes.
- Check the section heading before editing `CHANGELOG.md`. Add user-visible changes and security fixes only under `[Unreleased]`. Never edit released sections or log internal upkeep.
- Bump versions only when asked. Follow the [release process](README.md#release-process). Never bypass the publish guard or push version tags manually.
- After a PR merges, switch to `main`, pull, and delete the local branch with `git branch -d`. Keep the branch on `origin`. Merged branches live only on `origin`; `main` is the only one kept locally.
- Keep `docs/`, `.pi/` and private verification helpers ignored. Don't force-add or change ignore rules unless asked. Use `read` directly for ignored files. Git cannot restore deleted local ADRs.
- Consult `docs/adr/` before revising decisions. Record only surprising, hard-to-reverse trade-offs. Move only implemented, verified specs from `docs/spec/` to `docs/implemented-spec/`.
- Replace stale rules here. Add only concrete guidance that prevents recurring, non-obvious mistakes.

## Testing

- Drive application scenarios through the real Pi CLI in `test/support/`. Split independent scenarios in long loops into top-level tests. Map new modules and test files in `scripts/test-changed.ts`.
- Investigate CI failures even if the file passes locally. Read the report, rerun the file and fix the cause. Never mask failures with reruns, retries, longer timeouts or skips. If unresolved, file an issue with the report and note it in the PR.
- Restore `package.json` and `pnpm-lock.yaml` after CI compatibility installs. On pushes to `main`, reuse results only when `.github/actions/tested-tree` confirms a successful full PR run for the exact tree and Pi versions. Otherwise run full CI checks.
- For persistently uneven shards, save green logs with `gh run view <run> --log` and refresh timings with `node scripts/test-suite.ts --record <log>`.

## Checks

Run from the repository root:

- Fresh checkout or lockfile change: `pnpm install --frozen-lockfile --ignore-scripts`.
- Code: run affected tests while working, then `pnpm run check` and `pnpm run test:changed`. Preview selection with `pnpm run test:changed --dry-run`. Run `pnpm test` locally only when asked.
- README or changelog: verify paths and examples, then run `node --test --test-force-exit --experimental-strip-types test/RepositoryContracts.test.ts`. For release metadata, additionally run `node --test --test-force-exit --experimental-strip-types test/verify-release.test.ts test/release-notes.test.ts`.
- `AGENTS.md` or `docs/` alone: verify paths, headings and commands directly. Skip runtime tests.
