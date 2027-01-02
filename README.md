# KillerOS

[![CI](https://github.com/KyrosHendrix/pi-KillerOS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KyrosHendrix/pi-KillerOS/actions/workflows/ci.yml?query=branch%3Amain)
[![npm version](https://img.shields.io/npm/v/killeros)](https://www.npmjs.com/package/killeros)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Give Pi a goal. Retire the “keep going” prompt.**

KillerOS gives the [Pi coding agent](https://github.com/earendil-works/pi) a new terminal UI on Windows. Give it a finish line like “fix the failing test and run it again.” Pi can keep working across turns while you follow the checklist and see which checks passed.

[Get started](#get-started) · [Try a goal](#try-a-goal) · [Commands](#commands) · [Tips](#tips)

![KillerOS in Pi runs npm test, shows two passing slug tests, and marks the goal complete. The receipt confirms the check passed.](.github/assets/killeros-preview.png)

_One goal, two passing tests, and a receipt. Captured in Pi with a scripted local model._

## Get started

On Windows, open PowerShell in your project and run:

```powershell
pi install npm:killeros
pi
```

Use `/login` if Pi asks for a provider.

**KillerOS supports Windows only.** You'll need native Windows Node.js 26.13.0 or later within Node 26 and Pi 1.12.0 or later below 2.0.0. Users on older Node or Pi versions must upgrade.

<details>
<summary><b>Check your version, install from GitHub, or pin a release</b></summary>

- Check your versions with `node --version` and `pi --version`. For a managed Pi installation, run `pi update` to update Pi.
- Install for just this project: `pi install -l npm:killeros`.
- Install from GitHub: `pi install git:github.com/KyrosHendrix/pi-KillerOS`. Installing and updating take longer than from npm because npm builds KillerOS on your machine. If the build fails, or Pi's `npmCommand` uses pnpm, KillerOS still works but starts slower.
- Pin a release: use `npm:killeros@4.5.0` or `git:github.com/KyrosHendrix/pi-KillerOS@v4.5.0` after `pi install`.

</details>

## Try a goal

New to a codebase? Ask Pi for a tour you can keep. In a saved session, enter:

```text
/goal Create `./tour.md` with this project's entry point and test command.
```

You'll see `Goal started`. The footer shows `/goal active` and a turn count like `1/20`. When Pi finishes, open `tour.md` and try the test command.

Want a detour? Use `/goal pause`, then `/goal edit <objective>` to change direction. Pick up with `/goal resume`.

A goal gets **20 turns at a time**. Each turn can make multiple paid requests to your provider.

## What you get

### See the work as it happens

- **Follow the progress.** For longer work, or whenever you ask for one, Pi can show a Task list above the editor; routine work skips it. While a request runs, the working message names the current step, and each update appears in the conversation as one line. The list stays with your session branch through reloads and compaction, where the agent keeps seeing its unfinished steps, and clears from above the editor once the request settles with every step completed.
- **Get the receipt.** In Pi's terminal interface, every settled request shows its outcome, duration, token usage, and model, unless Pi does not trust the project. See which tests, builds, and other recognized checks passed or failed.
- **Keep an eye on cost.** The footer shows session time and cost alongside the model, thinking level, remaining context, and goal progress.

### Pick up where you left off

**Same session, more room.** KillerOS asks Pi to compact the conversation and resume interrupted work. A finished request compacts without restarting. By default, compaction triggers once 75% of the context window or 400K tokens are used, whichever comes first. Want more breathing room? Set the threshold with `/auto-compact 40`.

**Fresh session, same decisions.** Once your saved session is idle and has no active goal, try:

```text
/handoff Keep the design decisions and focus next on the failing tests.
```

Pi opens a linked session with a handoff summary instead of the whole transcript. Nothing starts until you send a prompt.

### Go grab a coffee

Type `/notification` to turn on the terminal bell. It rings when a request settles, which can happen before the whole goal is done. It's off by default.

## Commands

Type these in Pi. Replace anything in `<angle brackets>` with your own words. Square brackets mark optional arguments.

```text
/goal                      Show the current goal
/goal <objective>          Start a goal
/goal edit <objective>     Change an active or paused goal
/goal pause                Pause automatic work
/goal resume               Pick up where you left off
/goal clear                Remove the goal or cancel one waiting to start

/handoff [focus]           Start a linked session with a summary
/auto-compact status       Check your threshold
/auto-compact on           Turn automatic compaction on
/auto-compact off          Turn it off
/auto-compact <percent>    Set the remaining context threshold, 0 to 100
/auto-compact default      Return to the default threshold

/codex-fast                Toggle OpenAI fast mode
/codex-fast status         Check fast mode
/notification              Toggle the completion sound
/new                       Start a fresh Pi session
/quit                      Quit Pi
```

OpenAI priority service can cost more. Check [how fast mode works](#tips) before turning it on.

## Tips

<details>
<summary><b>Why did my goal stop? How do I know it's done?</b></summary>

A goal pauses when it uses its turn allowance or a turn ends without a goal update. If the agent reports the same blocker three times, the goal becomes blocked. Resolve the blocker before you resume.

When the agent completes a goal, it can name up to 10 files it wrote. KillerOS checks that each one exists and was written since you set the goal, then shows `Goal completed (file proof)`. That doesn't check what's in them. `Goal completed (model-reported)` means the agent named no file, so KillerOS checked nothing and you should look at the result yourself. `/goal` lists the checked files. KillerOS never picks a file from the words in your objective.

Use `/goal resume` to continue. If you've used your allowance, resuming grants another 20 turns, up to 10,000 over the goal's lifetime.

</details>

<details>
<summary><b>Why did Pi compact anyway, or refuse a handoff?</b></summary>

`/auto-compact off` turns off KillerOS's automatic compaction. Pi can still start its own compaction. If you turn off Pi's own compaction, with Auto-compact in `/settings` or `compaction.enabled` in a project's `.pi/settings.json`, KillerOS doesn't compact automatically either, and `/auto-compact` warns you. If a request in progress passes Pi's own `reserveTokens` limit, Pi compacts it instead of KillerOS. If automatic compaction fails, KillerOS tries again in your next request. If a compaction frees less than 10% of the threshold, KillerOS waits until context grows by that much before it compacts again. If context is still above the threshold after a compaction, KillerOS waits until it grows by 10% of the context window.

For `/handoff`, wait until your saved session is idle and no goal is active. If there's too little context left, run `/compact` or lower `handoffMaxTokens`. If KillerOS detects a credential in your focus or the saved goal, it stops before asking the model. If it detects one in the handoff summary, it stops before creating the linked session. It names the kind of match without displaying the secret. It also stops if the summary leaves your focus out of `Exact next action`, or leaves out the saved goal's last evidence, blocker, next action, or checked files, or changes any of them; run `/handoff` again.

</details>

<details>
<summary><b>Does the fast label guarantee priority service?</b></summary>

No. `/codex-fast` asks for priority service on eligible `openai-codex` models and `openai` Responses API models at `api.openai.com`. It doesn't apply to Azure. Only the service tier changes. The footer shows your preference, not whether OpenAI accepted it. Fast mode resets when Pi exits.

</details>

<details>
<summary><b>Why do I see a box in the tab title?</b></summary>

Select a Nerd Font in your terminal to display the tab icon.

</details>

## Your data and permissions

Your configured provider receives the source context you share with Pi. Handoff checks catch some credentials, not every secret. Extensions run with your permissions. **Review a project's `AGENTS.local.md` before you use `/trust`.**

<details>
<summary><b>Where settings and history live</b></summary>

KillerOS stores `killeros.json` in Pi's agent directory, `%USERPROFILE%\.pi\agent\` by default. Change the directory with `PI_CODING_AGENT_DIR` or `--agent-dir`.

The defaults are:

```json
{
  "autoCompaction": { "enabled": true },
  "completionSound": false,
  "handoffMaxTokens": 8192
}
```

`/auto-compact <percent>` saves `autoCompaction.percentRemaining`, which replaces the default threshold. `/auto-compact default` removes it.

`handoffMaxTokens` must be a positive integer. Other values fall back to 8192. KillerOS preserves unknown fields and won't overwrite a malformed settings file. It doesn't save fast mode.

Pi session files hold goal history as `killeros-goal` entries and receipts as `killeros-worked-for` entries on the session branch where they belong.

</details>

<details>
<summary><b>Add personal instructions</b></summary>

Personal instructions require a trusted project. Use `/trust` to save your decision.

Put up to 32 KiB of UTF-8 text in `AGENTS.local.md` in the project folder. KillerOS adds it to the system prompt. Keep it out of version control. To reuse another file, put a single `@path` line in `AGENTS.local.md`. The path must point to a `.md` file inside Pi's agent directory and may start with `~/`. The file must use UTF-8. If KillerOS detects a credential in it or cannot use it, it shows a warning and skips the import. In Windows PowerShell 5.1, `>` saves UTF-16, so use an editor or `Set-Content -Encoding utf8` instead. KillerOS warns about an `AGENTS.local.md` that is a link, can't be read, or isn't valid UTF-8, and skips it. If the file is larger than 32 KiB, KillerOS shows a warning and uses only the first 32 KiB.

</details>

## Pi modes and settings

| Mode       | Goals | Automatic compaction | Task list        | Receipts         |
| ---------- | ----- | -------------------- | ---------------- | ---------------- |
| TUI        | Yes   | Yes                  | Above the editor | Unless untrusted |
| RPC        | Yes   | Yes                  | Status and chat  | No               |
| Print/JSON | No    | No                   | Saved, not shown | No               |

Pi trusts a project by default unless it contains protected resources such as `.pi/settings.json`. If receipts are missing, run `/trust`, then restart Pi.

<details>
<summary><b>Scrollback, keybindings, tools, and models</b></summary>

KillerOS leaves Pi's `tuiMode` and `quietStartup` preferences unchanged. Pi defaults to fullscreen. For terminal-owned scrollback, use `--tui-mode regular` or `"tuiMode": "regular"`. Your keybindings still apply.

- **Tools:** Pi's native `--tools` and `--exclude-tools` support `*` patterns. Quote patterns like `"killeros_*"` so the shell does not expand them. Use `--exclude-tools` instead of `-name` modifiers. See [tool selection](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md#tools).
- **Allowlists:** Your allowlist must include `killeros_task_list` for the Task list. It must also permit `killeros_goal_update` for goals. Excluding the goal tool pauses goals.
- **Images:** In Pi codemode, `tools.read()` returns an image block for images. Pass it to `image()` to display it. See [calling tools](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#call-tools).
- **Models:** Use `/thinking` and `samplingParamsByThinkingLevel` for [native sampling](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md#configure-sampling-by-thinking-level).
- **MCP:** Use `.pi/mcp.json` for [trusted project overrides](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md#configure-servers). A nonempty `--tools` list with no `mcp__` entry preserves MCP tool availability. For example, `--tools codemode` does not disable MCP connections. Use `--no-mcp` to disable MCP connections. See [MCP tool exposure](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md#control-tool-exposure).

</details>

<details>
<summary><b>Use goals in T3 Code or build a Pi RPC host</b></summary>

In T3 Code, enable KillerOS in the Pi provider and enter `/goal` commands in the composer of a saved session. T3 Code can show the live goal above the composer. Task list progress arrives as a separate status label, each nonempty update posts the full Task list in the chat, and agent questions arrive as chat replies.

While a goal is working, T3 Code holds every `/` command in its queue, including `/goal pause` and `/goal edit`. **Send now** only moves the command to the front. To pause a working goal, press **Stop**. Change it with `/goal edit <objective>` if you want, then continue with `/goal resume`. Ordinary messages still reach the agent while it works. After a goal completes, run `/goal` to see whether its files were checked.

**Send a command**

1. Send `{"type":"get_commands"}`. Look in `data.commands` for `name: "goal"` and `source: "extension"`.
2. Send `{"type":"prompt","message":"/goal Review the release notes"}`. Use the same `prompt` format for the other [goal commands](#commands).
3. For an `extension_ui_request` with `method: "confirm"`, show the question. Reply with an `extension_ui_response` using the same `id` and the user's `confirmed` boolean, or `cancelled: true` on dismissal.

`data.disposition: "handled"` means Pi ran the handler. Check goal entries and `notify` events for the result. For example, `/goal resume` in an empty session returns `handled` and sends `No goal is set` without starting a turn.

**Recover the saved goal**

Watch `entry_appended` events for an `entry` with `type: "custom"` and `customType: "killeros-goal"`. Read these fields in `entry.data`:

- `version`: currently `1`.
- `event`: why the entry exists, such as `set`, `edit`, `pause`, `resume`, `blocked`, `complete`, or `clear`.
- `state`: the `objective` text, `status` of `active`, `paused`, `blocked`, or `complete`, and non-negative integer `turns`. A clear has `state: null`.

On reconnect or committed navigation, get `data.sessionId` from `get_state`. Request `get_entries` for that session and index `data.entries` by `id`. Starting at `data.leafId`, follow `parentId` to the first `killeros-goal` entry or the root. Ignore newer entries on other branches.

A clear or no entry means there's no saved goal. If the first entry has an unsupported version, stop and treat the state as unavailable. For a supported version, use `state` even if the event name is new to you.

Cache entries by session ID. When using a `since` cursor, merge the returned entries into the cache and use the returned `leafId`. Request all entries if an ancestor is missing.

**Display the live goal**

Watch `extension_ui_request` events with `method: "setStatus"` and `statusKey: "killeros-goal"`. Keep one label for that key in the current session. Replace it with `statusText`, such as `Goal paused · Review the release notes`. Remove the label if Pi omits `statusText`. No reply is needed.

The label follows goal updates, session opens, reloads, and branch changes. A failed write can leave the live goal different from the saved goal. Display the label as text and use versioned entries for saved state.

**Display Task list progress**

Treat `statusKey: "killeros-task-list"` the same way, as a separate label beside the goal. Its `statusText` reads like `Task list 1/3 · Running: Build the fix`. KillerOS clears it when the list is emptied, and once a request settles with every step completed. It follows session opens, reloads, branch changes, and compaction. After each accepted update that leaves steps in the list, KillerOS also sends the full Task list as an `extension_ui_request` with `method: "notify"`. The first line reads like `☷ Tasks 1/3 · Build the fix`, followed by U+3000 spaces so a single-line view shows only the summary. An optional explanation comes next, then one line per step: `✓` completed, `◉` running, or `○` pending. KillerOS sends no Task list widget in RPC mode.

</details>

## Build from source

Pi loads a checkout's TypeScript directly, so there's no build step. Use [Node.js](https://nodejs.org/) 26.13.0 and [pnpm](https://pnpm.io/) 12.26.0. Disable any installed copy of KillerOS, then run these commands from the checkout:

```powershell
pnpm install --frozen-lockfile --ignore-scripts
npx pi -e .
```

<details>
<summary><b>For developers: checks, source map, and CI</b></summary>

Start with [AGENTS.md](AGENTS.md) for project rules and [GLOSSARY.md](GLOSSARY.md) for terminology.

```powershell
pnpm run check         # TypeScript, lint, and formatting
pnpm run test:changed  # Tests covering changes since origin/main
node --test --test-force-exit test/RepositoryContracts.test.ts
```

GitHub installs use npm, so the repository has two lockfiles. `package-lock.json` saves npm from looking up developer tools it won't install. After changing dependencies or overrides, update both:

```powershell
pnpm install --ignore-scripts
npm install --package-lock-only --legacy-peer-deps --ignore-scripts
```

Keep `overrides` the same in `package.json` for npm and `pnpm-workspace.yaml` for pnpm.

`pnpm test` runs the full suite through `scripts/test-suite.ts`. Application tests drive the real Pi CLI through `test/support/`.

| Path                     | What you'll find                                                |
| ------------------------ | --------------------------------------------------------------- |
| `index.ts`               | Entry point. Loads `dist/killeros.cjs` if present, else `src/`. |
| `scripts/build.ts`       | Bundles `src/` and Effect while npm packs a release.            |
| `scripts/prepare.ts`     | Runs that build when Pi installs KillerOS from GitHub.          |
| `src/index.ts`           | Feature registration order.                                     |
| `src/goal-*.ts`          | Goal commands, state, turns, and settlement.                    |
| `src/auto-compaction.ts` | Automatic compaction and `/auto-compact`.                       |
| `src/handoff.ts`         | Handoff, with credential checks in `src/secret-detector.ts`.    |
| `src/worked-for.ts`      | Receipts, with check recognition in `src/checks.ts`.            |
| `src/footer.ts`          | Session and goal status.                                        |
| `src/shell-ui*.ts`       | Header, editor, theme, and working indicator.                   |
| `src/task-list.ts`       | Task list tool, widget, and RPC status and notice.              |
| `src/settings.ts`        | Locked updates to `killeros.json`.                              |
| `themes/killeros.json`   | Terminal colors.                                                |

CI uses recorded test times to split Windows tests across a fixed set of jobs. Each job works out its own share. Only pushes to `main` wait for the planning job before starting the locked tests. PRs run tests covering the diff. Shared test inputs, scheduled runs, and manual runs trigger the full suite. CI also tests the latest compatible Pi packages when they differ from the lockfile.

A push to `main` runs the full suite unless a successful same-repository PR into `main` tested the exact tree and Pi package versions. CI uses the `tested-full-tree-v2` artifact to verify that match. Static checks and the publication test always run. CodeQL runs separately.

</details>

### Release process

Start a release branch from `main`. Update the package version, both install pins in this README, and the changelog. Open a PR into `main`, wait for required checks and review, then use a merge commit.

CI and CodeQL must both pass for the same commit on `main` before publication. The [release workflow](.github/workflows/release.yml) publishes to npm, waits until npm serves the package, then creates the GitHub release. Do not push version tags manually.

---

[Changelog](CHANGELOG.md) · [Report a bug](https://github.com/KyrosHendrix/pi-KillerOS/issues) · [MIT license](LICENSE)
