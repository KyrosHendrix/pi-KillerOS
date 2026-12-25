- Windows only. Node.js/pnpm development, npm publication. Strict TypeScript and Effect v4 for touched code/tests. Lint bans native async and `try` in `src/`.
- Read affected code/tests. Fix shared owners in `src/`. `src/index.ts`: wiring only. `index.ts`: load `dist/killeros.cjs` or `src/index.ts` and re-export its public API, nothing else. Never leave `dist/` in a checkout: it overrides `src/`. `scripts/prepare.ts` builds it only where dev dependencies are missing (GitHub installs) and must never fail an install.
- After dependency or override changes, refresh `pnpm-lock.yaml` and `package-lock.json` as in [README](README.md#build-from-source). Keep `package-lock.json` complete: a partial one makes GitHub installs slow again.
- In `src/`, import Effect only as `import { … } from "./effect.ts"` and add no dynamic imports. Direct Effect imports slow source loading; dynamic imports slow the bundle.
- Register goal settlement before request activity and completion sounds.
- Apply and maintain `GLOSSARY.md` everywhere.

## Pi

- Check each entry point against installed Pi docs/types and [mode rules](README.md#pi-modes-and-settings). Keep RPC TUI-free. Preserve fullscreen transcript navigation and Pi preferences. Never migrate credentials.
- Keep `killeros_goal_update` sequential and `model-only`. Retest changed labels/notices in T3 Code desktop. Preserve Task list `notify` and U+3000 padding, never `pi.sendMessage`.
- Finalize receipts and completion sounds at `agent_settled`. Preserve goal ownership through settlement.
- Invalidate pending work and contexts on committed navigation, never cancelled navigation. Recheck goal commands after each await for session, branch or goal changes.
- Never infer a goal's files from its objective. File proof covers only files the agent names in `killeros_goal_update`.
- Active goals require `killeros_goal_update`; continuation requires accepted turn decisions. Compaction and retries neither grant turns nor restart blocked or completed goals.
- Blocked-goal completion: eligible later ordinary TUI/RPC request only, unchanged saved goal snapshot, no turns.
- In `src/settings.ts`, reread under lock, preserve unrelated fields and reject malformed settings.
- Keep fast mode process-local. Change only service tier for exact eligible native model/endpoint matches, excluding Azure. Show preference, not acceptance.
- Enforce trust and file boundaries for personal instructions. Reject recognized credentials before linked session creation. Save validated handoff summaries before success. Start no turn.

## Docs and releases

- Read and update README for command, configuration, requirement or mode changes.
- `CHANGELOG.md`: add only user-visible changes and security fixes under `[Unreleased]`. Never edit released sections. Explain what users notice or must do in plain language without jargon.
- Bump versions only on request. Follow [release rules](README.md#release-process). Never bypass publication guards. After merging, switch to `main`, pull, then `git branch -d` locally. Keep remote branches.
- Keep `docs/`, `.pi/` and private checks ignored unless asked. Use `read`. Consult `docs/adr/` before reversing decisions. Record only surprising, hard-to-reverse choices. Move only implemented, verified specs to `docs/implemented-spec/`. Replace stale rules here.

## Testing and checks

- Use real Pi CLI via `test/support/`. Split independent scenarios into top-level tests. Map new modules/tests in `scripts/test-changed.ts`.
- Investigate CI reports. Rerun failures. Fix, never mask. Link unresolved issues with reports in PRs. Restore manifest and lockfile after compatibility installs.
- For persistently uneven shards, save `gh run view <run> --log`, then run `node scripts/test-suite.ts --record <green-log>`.
- Leave checks and tests to [PR CI](README.md#build-from-source). Run them locally only by request or to reproduce a CI failure, limited to the failing check or test. Report local checks as `SKIPPED` until CI runs. Install for fresh checkouts/lockfile changes.
- README/changelog: verify paths/examples.
- `AGENTS.md`/`docs/` alone: verify paths, headings and commands.
