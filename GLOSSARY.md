# KillerOS

KillerOS extends the Pi coding agent with persistent goals, session handoff, automatic compaction, and receipts for settled requests. These terms name what users and hosts see, not how the code implements it.

## Requests

**Request**:
One prompt sent to Pi and everything Pi does for it, including tool calls and provider retries, until it reaches **Settlement**.
_Avoid_: run, task, job

**Settlement**:
The point at which Pi reports a **Request** finished. **Receipts**, **Completion sounds**, and **Goal turn** outcomes are final only at settlement.
_Avoid_: agent end, completion

**Committed navigation**:
A tree navigation, session replacement, or reload that changes the active branch or session. It invalidates pending work.
_Avoid_: navigation (unqualified)

**Cancelled navigation**:
A navigation that the user cancels or that leaves the branch unchanged. Pending work stays valid.

**Continuation**:
Work KillerOS starts without a user prompt: the next **Goal turn**, or the interrupted **Request** resumed after **Automatic compaction**.
_Avoid_: using "continuation" for a **Handoff**

## Goals

**Goal**:
A user-set **Objective** that KillerOS keeps working toward across **Goal turns**, compaction, and reloads until it is complete, blocked, or paused.
_Avoid_: task, plan, mission

**Objective**:
The exact text of a **Goal** as the user set or last edited it. It outranks any summary that describes it.
_Avoid_: prompt, description

**Goal status**:
One of active, paused, blocked, or complete. The user or KillerOS can pause a **Goal**, but only the user resumes, edits, or clears it. Only a **Turn decision** blocks or completes it.

**Saved goal**:
The goal state recorded on the current session branch. It is the source of truth after reloads, branch changes, and host reconnects.

**Live goal**:
The goal state KillerOS currently holds. It differs from the **Saved goal** only when saving fails.

**Goal turn**:
One counted unit of automatic work on an active **Goal**. **Automatic compaction** can interrupt and resume a goal turn without starting a new one.
_Avoid_: iteration, step, loop

**Goal-owned request**:
A **Request** that runs a **Goal turn**. It stays goal-owned through **Settlement**, even after it completes or blocks the **Goal**.

**Turn allowance**:
The number of **Goal turns** a **Goal** may run before it pauses, granted 20 at a time. Only the user renews an exhausted allowance by resuming the **Goal**.
_Avoid_: max turns, turn budget, turn limit

**Turn decision**:
The single accepted goal update that a **Goal turn** records: continue, blocker audit, blocked, or complete. A goal turn that ends without one pauses the **Goal**.
_Avoid_: progress report, status update

**Continue report**:
The evidence and next action behind a continue **Turn decision**. It is model-reported and KillerOS does not verify it.

**Blocker key**:
The short name the agent gives one external impasse so that repeated reports of the same impasse can be counted.

**Blocker audit**:
A recorded report of a **Blocker key**. The first and second reports of the same key are audits. The third marks the **Goal** blocked.

**File proof**:
Evidence that a **Goal**'s single named deliverable file now exists, or has changed since the **Goal** was set. It proves the deliverable, not every requirement of the **Objective**.
_Avoid_: file verification, single-file proof

**Model-reported completion**:
Completion of a **Goal** without **File proof**, accepted on the agent's own evidence.

**Blocked-goal completion**:
The one case in which an ordinary **Request** may mark the same blocked **Saved goal** complete. It grants no **Goal turns**.

## Context and continuity

**Automatic compaction**:
Compaction that KillerOS asks Pi to run when remaining context falls to the user's threshold, followed by a **Continuation** of the interrupted work.
_Avoid_: proactive compaction, auto-compaction, KillerOS compaction

**Pi compaction**:
Compaction that Pi starts on its own, regardless of the **Automatic compaction** setting.

**Manual compaction**:
Compaction that the user starts with `/compact`.

**Handoff**:
The creation of a **Linked session** that carries a **Handoff summary** of an idle saved session. It starts no **Goal** and no agent turn.
_Avoid_: fork, export, continuation

**Linked session**:
The new session that a **Handoff** creates, linked to the session it summarizes.
_Avoid_: child session, linked child

**Handoff summary**:
The structured document a **Handoff** saves in the **Linked session**. It replaces the transcript rather than copying it.
_Avoid_: continuation summary, continuation document

**Focus**:
Optional text given to `/handoff` that names what the **Linked session** should do first.

## Receipts

**Receipt**:
The record KillerOS shows when a **Request** reaches **Settlement**: duration, token usage, the **Change receipt**, and any **Check attempts**.
_Avoid_: worked-for line, task receipt, summary

**Change receipt**:
The part of a **Receipt** that lists the repository files the **Request** changed, or says why the list is unavailable.

**Check attempt**:
A recognized test, lint, type-check, or build command that the agent ran during a **Request**, with its outcome.

**Passive scan**:
A read-only look at repository status for the footer or a **Change receipt**. It never runs code the repository supplies. A failed scan means the status is unavailable, not that nothing changed.

## Trust

**Trusted project**:
A project folder the user has trusted in Pi. **Project hooks** and **Personal instructions** apply only there.

**Project hook**:
A shell command that a **Trusted project** configures to run on a tool call, a tool result, or **Settlement**.

**Personal instructions**:
Private, untracked additions to the system prompt that a **Trusted project** supplies.
_Avoid_: local AGENTS, user rules

## Provider service

**Fast mode**:
A preference, kept only for the current Pi process, that asks OpenAI for **Priority service** on eligible **Requests**.
_Avoid_: codex fast, turbo mode

**Priority service**:
OpenAI's faster, more expensive service tier. Asking for it does not prove that OpenAI provided it.

## Interaction

**Question**:
A single-select or multi-select prompt that the agent shows the user in the terminal.

**Task list**:
The ordered steps of the current work that the agent keeps up to date, each pending, running, or completed, with at most one running. Each update replaces the whole list, and the list belongs to the session branch. It is neither a **Request** nor a **Goal**, and its steps are not **Goal turns**.
_Avoid_: todo list, plan, checklist

**Completion sound**:
The sound KillerOS plays when a **Request** reaches **Settlement**.
_Avoid_: completion notification, alert
