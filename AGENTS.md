- Windows only. Node.js/pnpm development, npm publication. Strict TypeScript and Effect v4 for touched code/tests.
- Read affected code/tests. Fix shared owners in `src/`. `Killeros.ts`: wiring only. Register goal settlement before request activity and completion sounds.
- Apply and maintain `GLOSSARY.md` everywhere.

## Pi

- Check each entry point against installed Pi docs/types and [mode rules](README.md#pi-modes-and-settings). Keep RPC TUI-free. Preserve fullscreen transcript navigation and Pi preferences. Never migrate credentials.
- Keep `question` and `killeros_goal_update` sequential and `model-only`. Retest changed labels/notices/questions in T3 Code desktop. Preserve Task list `notify` and U+3000 padding, never `pi.sendMessage`.
- Finalize receipts and completion sounds at `agent_settled`. Preserve goal ownership through settlement.
- Invalidate pending work and contexts on committed navigation, never cancelled navigation. Recheck goal commands after each await for session, branch or goal changes.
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
- Follow [root checks and CI reuse](README.md#build-from-source). Install for fresh checkouts/lockfile changes. Code: affected tests, then `pnpm run check` and `pnpm run test:changed`. Full local suite by request only.
- README/changelog: verify paths/examples and run RepositoryContracts. Release metadata: also run verify-release and release-notes tests.
- `AGENTS.md`/`docs/` alone: verify paths, headings and commands. Skip runtime tests.
