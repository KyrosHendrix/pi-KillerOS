# KillerOS

[![CI](https://github.com/KyrosHendrix/pi-KillerOS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KyrosHendrix/pi-KillerOS/actions/workflows/ci.yml?query=branch%3Amain)
[![npm version](https://img.shields.io/npm/v/killeros)](https://www.npmjs.com/package/killeros)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

KillerOS is a Windows terminal UI for the [Pi coding agent](https://github.com/earendil-works/pi). It adds goals that keep working across turns, handoffs into a fresh session, automatic compaction at a threshold you set, and a receipt for every request. It is for people who already run Pi on Windows and want long tasks to keep moving without re-explaining them.

![KillerOS in Pi: a /goal command, its receipt with duration, tokens, changed files, and a passed check, and the footer with model, context, Git changes, and goal turns](.github/assets/killeros-preview.png)

_A goal turn settles with its receipt. The footer shows the model, remaining context, Git changes, and goal progress._

## Features

- **Goals that keep going.** `/goal <objective>` starts work that continues turn after turn, through compaction and reloads, until the agent completes it, reports it blocked, or you pause it. Each goal gets 20 turns at a time.
- **Handoff to a fresh session.** `/handoff [focus]` saves a handoff summary of the current session into a new linked session. Nothing runs there until you send a prompt.
- **Automatic compaction at your threshold.** `/auto-compact 20` compacts when 20% of the context window remains, then resumes the interrupted work.
- **Receipts.** Every settled request shows its duration, token usage, output speed, and model, plus the files it changed and any tests, lints, or builds it ran.
- **Session status in the footer.** Model, thinking level, remaining context, session time and cost, Git branch and changes, and goal status.
- **Task list.** For work with three or more steps, the agent keeps a checklist above the editor and marks each step running or done as it goes. T3 Code shows each update as an ordinary tool call, not as a checklist. The list belongs to the session branch, so it follows reloads, tree navigation, and compaction.
- **Questions in the terminal.** The agent can ask a question with single-select and multi-select answers. You can filter the options or type your own answer.
- **OpenAI fast mode.** `/codex-fast` asks OpenAI for priority service on eligible models and changes nothing else in the request.
- **Project hooks and personal instructions.** In a trusted project, run shell commands on tool calls and settled requests, and add private instructions from `AGENTS.local.md`.
- **Completion sound.** `/notification` turns on a terminal bell when a request settles. It is off by default.

## Install

KillerOS supports Windows only. Requires native Windows Node.js 26.13.0 or later within Node 26 and Pi 1.10.0 or later below 2.0.0. Users on older Node or Pi versions must upgrade. For a managed Pi installation, run `pi update` and check the version with `pi --version`.

```powershell
pi install npm:killeros
pi
```

Run `/login` if Pi asks for a provider.

- Install from GitHub: `pi install git:github.com/KyrosHendrix/pi-KillerOS`.
- Pin a version: `npm:killeros@4.1.2` or `git:github.com/KyrosHendrix/pi-KillerOS@v4.1.2`.
- Add `-l` to install for the current project only.

## Quick start

Give the agent a goal it can check:

```text
/goal Create `./summary.md` describing this repository's entry points, verified against the source files
```

You see `Goal started` with the objective, and the footer shows `/goal active` with a turn count such as `1/20`. Each turn ends with a receipt. When the file exists and the agent reports the goal complete, the goal stops.

To move to a fresh session from an idle one, with no active goal:

```text
/handoff Focus next on implementing the agreed plan
```

### Commands

```text
/goal                     View the current goal
/goal <objective>         Set an objective
/goal edit <objective>    Update an active or paused goal
/goal pause               Stop automatic continuation
/goal resume              Resume automatic continuation
/goal clear               Remove the current goal
/handoff [focus]          Carry context into a linked session
/auto-compact [status|on|off|<percent>]
/codex-fast [status]      Toggle or report fast mode
/notification             Turn the completion sound on or off
/new                      Start a new session using Pi's native command
/exit                     Quit Pi
```

### What each Pi mode supports

| Mode       | Questions | Goals | Automatic compaction | Task list        |
| ---------- | --------- | ----- | -------------------- | ---------------- |
| TUI        | Yes       | Yes   | Yes                  | Above the editor |
| RPC        | No        | Yes   | Yes                  | In tool events   |
| Print/JSON | No        | No    | No                   | Saved, not shown |

## Before you run

- Model requests cost money. Goals make repeated requests. OpenAI priority service can cost more and is not guaranteed.
- Your source context reaches your configured provider. Handoff rejects recognized credentials, but secret detection is incomplete.
- Extensions and hooks run with your permissions. Review a project's hooks before you trust it.
- Not on Windows? KillerOS refuses to load on macOS and Linux. Use Pi without it.

## Tips

**Why did my goal stop?**
It pauses when it uses its 20-turn allowance or when a turn ends without a goal update. It blocks when the agent reports the same blocker three times. Run `/goal resume` to continue. Resuming a goal that used its allowance grants another 20 turns, up to 10,000 in its lifetime.

**How does KillerOS know a goal is done?**
When the objective names one file to create, as in the quick start, KillerOS requires that file to exist, or to have changed if it already existed. Objectives with several file targets get no file proof, and the agent's own report decides. Neither proves every requirement in the objective.

**Why does `/handoff` refuse to run?**
It needs an idle saved session with no active goal. It rejects a handoff summary that contains a recognized credential and names the kind of match without showing it. If it reports that the session lacks context space, run `/compact` or lower `handoffMaxTokens`.

**Compaction happened with `/auto-compact off`. Why?**
That was Pi compaction. Turning automatic compaction off doesn't disable Pi's own compaction. Compaction triggers by default at 15% tokens remaining.

**Does the fast label mean OpenAI used priority service?**
No. Fast mode's footer label doesn't confirm OpenAI accepted the priority tier or guarantee faster responses. It applies to the `openai-codex` provider and to `openai` models on the Responses API at `api.openai.com`, not to Azure. Fast mode resets when Pi exits.

**My hooks or `AGENTS.local.md` don't apply.**
Both work only in a trusted project. Run `/trust` to save the trust decision. KillerOS warns when it ignores hooks.

**The tab title shows a box instead of an icon.**
The tab-title indicator requires a Nerd Font.

<details>
<summary><b>Project hooks and personal instructions</b></summary>

Project hooks run shell commands on Pi events. Put them in `.pi/killeros-hooks.json` inside the project, in a file of at most 64 KiB:

```json
{
  "hooks": {
    "tool_call": [
      { "matcher": "^bash$", "command": "node scripts/check-command.js" }
    ],
    "tool_result": [
      {
        "matcher": "^(write|edit)$",
        "command": "npm run lint --silent",
        "timeoutMs": 60000
      }
    ],
    "agent_settled": [{ "command": "npm run format --silent" }]
  }
}
```

- `command` is required and runs in the project folder. `timeoutMs` is optional, from 1 to 300000, and defaults to 30000.
- `matcher` is an optional regular expression tested against the tool name. Omit it or use `"*"` to match every tool. It is valid only for `tool_call` and `tool_result`.
- A `tool_call` hook that exits with a nonzero code, or times out, blocks that tool call and shows its output. A failing `tool_result` or `agent_settled` hook is reported and blocks nothing.
- Each hook receives `KILLEROS_EVENT`, `KILLEROS_TOOL`, and `KILLEROS_PAYLOAD`. The payload is JSON: the tool input for `tool_call`, and `{ "input", "isError" }` for `tool_result`. A payload over 8000 characters arrives as a truncated preview.
- `agent_settled` hooks run after KillerOS saves the receipt and plays the completion sound, so files a hook edits don't count as the agent's changes. The next goal turn waits for these hooks to finish.

Personal instructions are private additions to the system prompt. KillerOS appends `AGENTS.local.md` from the project folder, up to 32 KiB. If the file holds a single `@path` line, KillerOS appends that file instead. The path must point inside Pi's agent directory and may start with `~/`. Keep `AGENTS.local.md` out of version control.

</details>

<details>
<summary><b>Pi settings KillerOS respects</b></summary>

- KillerOS leaves Pi's `tuiMode` and `quietStartup` preferences unchanged. Pi defaults to fullscreen. Use `--tui-mode regular` or `"tuiMode": "regular"` for terminal-owned scrollback. Your keybindings still apply.
- Pi's native `--tools` and `--exclude-tools` support `*` patterns. Quote patterns such as `"killeros_*"` so the shell does not expand them. An explicit allowlist must include `question` for questions, `killeros_task_list` for the Task list, and permit `killeros_goal_update` for goals. Excluding the goal tool pauses goals. Use `--exclude-tools` rather than `-name` modifiers. See [tool selection](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md#tools).
- In Pi codemode, `tools.read()` returns an image block for images that you can pass to `image()`. See [codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#call-tools).
- Use `/thinking` and `samplingParamsByThinkingLevel` for [native sampling](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md#configure-sampling-by-thinking-level). Use `.pi/mcp.json` for [trusted project MCP overrides](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md#configure-servers).
- A nonempty `--tools` list with no `mcp__` entry preserves MCP tool availability. For example, `--tools codemode` does not disable MCP connections. Use `--no-mcp` to disable MCP connections. See [MCP tool exposure](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md#control-tool-exposure).

</details>

<details>
<summary><b>Goals in Pi RPC hosts</b></summary>

Use a saved Pi session with KillerOS enabled. In T3 Code, load KillerOS in the Pi provider and enter `/goal` commands in the composer. T3 Code can show the live goal in the Pi extension status above the composer.

**Discover and control a goal**

1. Send `{"type":"get_commands"}`. Check `data.commands` for `name: "goal"` and `source: "extension"`.
2. Send a command with `prompt`, for example `{"type":"prompt","message":"/goal Review the release notes"}`. Send `/goal` to inspect, `/goal edit <objective>` to edit an active or paused goal, and `/goal pause`, `/goal resume`, or `/goal clear` to control it.
3. If Pi sends an `extension_ui_request` with `method: "confirm"`, show it to the user. Send an `extension_ui_response` with the same `id` and the user's `confirmed` boolean, or `cancelled: true` if they dismiss it.

A `prompt` response with `data.disposition: "handled"` means Pi ran the command handler. Read the goal entry stream and `notify` events for the outcome. For example, `/goal resume` in an empty session returns `handled`, sends `No goal is set`, and starts zero turns.

**Track and recover the saved goal**

Pi sends new goal entries as `entry_appended` events. Read the event's `entry` when `type` is `custom` and `customType` is `killeros-goal`. Hosts use these version 1 `entry.data` fields:

| Field     | Meaning                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version` | The record format version, currently `1`.                                                                                                                                              |
| `event`   | A string that names the reason Pi appended the record, such as `set`, `edit`, `pause`, `resume`, `blocked`, `complete`, or `clear`.                                                    |
| `state`   | The saved state after the event. Read `objective` as text, `status` as `active`, `paused`, `blocked`, or `complete`, and `turns` as a non-negative integer. A clear has `state: null`. |

On reconnect and after committed navigation, use `get_state` to identify the session by `data.sessionId`, then request `get_entries` for that session. Index `data.entries` by `id`. Start at `data.leafId` and follow `parentId` until you find the first `killeros-goal` entry or reach the root. That first entry gives the saved goal, even if a different branch has a newer entry. A clear or the absence of a goal entry means the branch has no saved goal. If the first goal entry uses an unsupported version, treat its state as unavailable and stop the search.

Scope cached entries to the session ID. If you use `get_entries` with a `since` cursor, merge the returned entries with your cache and use the returned `leafId`. Request the full entry list if an ancestor is missing. For a supported version, use `state` even if the event name is unfamiliar.

**Display the live goal**

Listen for `extension_ui_request` events with `method: "setStatus"` and `statusKey: "killeros-goal"`. Keep one label with that key for the current session. Replace it with `statusText`, for example `Goal paused · Review the release notes`. If Pi omits `statusText`, remove the label. These events require no reply.

The label follows the live goal when Pi opens or reloads a session, changes branches, or updates the goal. The live goal can differ from the saved goal when a write fails. Display the label as text and use the versioned entries for saved state.

</details>

## Your data

KillerOS keeps its settings in Pi's agent directory, `%USERPROFILE%\.pi\agent\` by default. `PI_CODING_AGENT_DIR` or `--agent-dir` moves it.

| File                      | What it holds                                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `killeros.json`           | `autoCompaction`, `completionSound`, and `handoffMaxTokens`. KillerOS preserves fields it doesn't know and never overwrites a malformed file. |
| Pi session files          | Goal history as `killeros-goal` entries and receipts as `killeros-worked-for` entries, saved on the session branch they belong to.            |
| `.pi/killeros-hooks.json` | Project hooks, read from the project folder in a trusted project.                                                                             |
| `AGENTS.local.md`         | Personal instructions, read from the project folder in a trusted project.                                                                     |

The defaults are `"autoCompaction": { "enabled": true, "percentRemaining": 15 }`, `"completionSound": false`, and `"handoffMaxTokens": 8192`. `handoffMaxTokens` must be a positive integer; KillerOS uses the default for any other value. Fast mode isn't saved.

## Build from source

KillerOS is TypeScript that Pi loads directly. There is no build step and no bundler. Development uses Node.js and pnpm; publication uses npm.

1. Install [Node.js](https://nodejs.org/) 26.13.0, pinned in `.node-version`, and [pnpm](https://pnpm.io/) 12.26.0, pinned by the `packageManager` field in `package.json`.
2. Install dependencies:

   ```powershell
   pnpm install --frozen-lockfile --ignore-scripts
   ```

3. Disable any installed copy of KillerOS, then run Pi with the checkout:

   ```powershell
   npx pi -e .
   ```

<details>
<summary><b>For developers</b></summary>

Read [AGENTS.md](AGENTS.md) for the contracts each feature must keep, and use the terms in [GLOSSARY.md](GLOSSARY.md).

```powershell
pnpm run check         # tsc typecheck, oxlint (type-aware, zero warnings), oxfmt --check
pnpm run test:changed  # tests that cover your changes since origin/main
node --test --test-force-exit --experimental-strip-types test/RepositoryContracts.test.ts
```

`pnpm test` runs the full suite through `scripts/test-suite.ts` under Node's test runner. Application scenarios drive the real Pi CLI through `test/support/`.

| Path                     | Owns                                                         |
| ------------------------ | ------------------------------------------------------------ |
| `Killeros.ts`            | Registers every feature in order.                            |
| `src/goal-*.ts`          | Goal commands, state, turns, and settlement.                 |
| `src/auto-compaction.ts` | Automatic compaction and the `/auto-compact` command.        |
| `src/handoff.ts`         | `/handoff`, with `secret-detector.ts` for credential checks. |
| `src/worked-for.ts`      | Receipts, with `change-receipt.ts` and `checks.ts`.          |
| `src/footer.ts`          | The footer, with `passive-git-status.ts` for Git scans.      |
| `src/shell-ui.ts`        | Header, editor, theme, and working indicator.                |
| `src/task-list.ts`       | The Task list tool and its widget above the editor.          |
| `src/hooks.ts`           | Project hooks, trust checks, and process cleanup.            |
| `src/settings.ts`        | Locked reads and writes of `killeros.json`.                  |
| `themes/killeros.json`   | The KillerOS theme.                                          |

CI plans Windows test shards from recorded test times. Pull requests run the tests that cover the diff; changes to shared test inputs, pushes to `main`, and scheduled and manual runs run the full suite. When the latest compatible Pi packages differ from the lockfile, CI also checks and tests that set. A successful same-repository PR into `main` publishes a `tested-full-tree-v2` artifact, which a push to `main` reuses only when the merged tree and Pi package versions match. CodeQL runs in a separate workflow.

### Release process

Prepare releases on `dev`, update package versions and changelog, and open a PR into `main`. Wait for required checks and review, then use a merge commit. CI and CodeQL must both pass for the same commit on `main` before publication. Do not push version tags manually. Wait for the automated sync back to `dev` before advancing it.

</details>

---

[Changelog](CHANGELOG.md) · [Report a bug](https://github.com/KyrosHendrix/pi-KillerOS/issues) · MIT license, see [LICENSE](LICENSE).
