- Windows only. Node.js/pnpm development, npm publication.
- Use Effect v4 in touched code and tests; lint bans native async, `try`, and comments in `src/`.
- In `src/`, import Effect only as `import { … } from "./effect.ts"` and add no dynamic imports. Direct Effect imports slow source loading; dynamic imports slow the bundle.
- Never leave `dist/` in a checkout: it overrides `src/`.
- After dependency or override changes, refresh `pnpm-lock.yaml` and a complete `package-lock.json` (see [README](README.md#build-from-source)).
- Follow and maintain [GLOSSARY.md](GLOSSARY.md).

## Docs and releases

- Update [README.md](README.md) for command, configuration, requirement, or mode changes.
- [CHANGELOG.md](CHANGELOG.md): add only user-visible changes and security fixes under `[Unreleased]`. Never edit released sections. Explain what users notice or must do in plain language without jargon.
- Bump versions only on request; follow [release rules](README.md#release-process). After merging, switch to `main`, pull, and delete the local branch with `git branch -d`. Keep remote branches.
- Keep `docs/` and `.pi/` gitignored unless asked. Move only implemented, verified specs to `docs/implemented-spec/`.

## Testing and checks

- Leave checks and tests to [PR CI](README.md#build-from-source). Run them locally only by request or to reproduce a CI failure, limited to the failing check or test. Report local checks as `SKIPPED` until CI runs.
- Use real Pi CLI via `test/support/`, keep independent scenarios as top-level tests, and map new modules/tests in `scripts/test-changed.ts`.
- Retest changed labels/notices in T3 Code desktop.
- For persistently uneven shards, save `gh run view <run> --log`, then run `node scripts/test-suite.ts --record <green-log>`.
