import assert from "node:assert/strict";
import test from "node:test";
import {
  containsLikelySecret,
  likelySecretCategory,
} from "../src/secret-detector.ts";
import { Effect } from "effect";

const repeat = (character: string, count: number): string =>
  character.repeat(count);

const tokens: ReadonlyArray<readonly [label: string, value: string]> = [
  ["private key", `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`],
  ["encrypted private key", `-----BEGIN ${"ENCRYPTED"} PRIVATE KEY-----`],
  ["AWS access key", `AKIA${repeat("Q", 16)}`],
  ["AWS session key", `ASIA${repeat("7", 16)}`],
  ["Google API key", `AIza${repeat("b", 35)}`],
  ["GitHub token", `ghp_${repeat("a", 36)}`],
  ["GitHub server token", `ghs_${repeat("Z", 40)}`],
  ["GitHub fine-grained token", `github_pat_${repeat("x", 22)}`],
  ["GitLab token", `glpat-${repeat("k", 20)}`],
  ["npm token", `npm_${repeat("n", 36)}`],
  ["OpenAI key", `sk-${repeat("o", 40)}`],
  ["Anthropic key", `sk-ant-${repeat("a", 40)}`],
  ["OpenAI project key", `sk-proj-${repeat("p", 40)}`],
  ["Stripe live key", `sk_live_${repeat("s", 24)}`],
  ["Slack token", `xoxb-${repeat("1", 12)}`],
  ["URL credentials", `https://deploy:${"hunter2"}@example.test/repo.git`],
];

const assignments: ReadonlyArray<readonly [label: string, value: string]> = [
  ["assignment", `api_key = "${"abc123"}"`],
  ["YAML password", `password: ${"correct-horse"}`],
  ["bulleted token", `- GITHUB_TOKEN: ${"value"}`],
  ["bold secret", `**client_secret**: ${"value"}`],
];

test("every token pattern flags a real-shaped value, alone and inside prose", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [label, value] of tokens) {
        assert.equal(containsLikelySecret(value), true, `${label} alone`);
        assert.equal(
          containsLikelySecret(
            `## Context\n\nThe run used ${value} before stopping.\n`,
          ),
          true,
          `${label} in prose`,
        );
      }
    }),
  ));

test("every assignment pattern flags a credential line in a summary, but not a mid-sentence mention", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [label, value] of assignments) {
        assert.equal(containsLikelySecret(value), true, `${label} alone`);
        assert.equal(
          containsLikelySecret(`## Context\n\n${value}\n\nThe run stopped.\n`),
          true,
          `${label} on its own line`,
        );
        assert.equal(
          containsLikelySecret(`The run set ${value} earlier.`),
          false,
          `${label} mid-sentence is prose`,
        );
      }
    }),
  ));

test("Markdown quotes and tables cannot hide an assignment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.equal(
        containsLikelySecret(`> > password: ${"hunter2"}`),
        true,
        "Nested blockquote",
      );
      assert.equal(
        containsLikelySecret(`| password | ${"hunter2"} |`),
        true,
        "Table row",
      );
      assert.equal(
        containsLikelySecret(
          `| Setting | Value |\n| --- | --- |\n| api_key | ${"abc123"} |`,
        ),
        true,
        "Table body row",
      );
      assert.equal(
        containsLikelySecret(
          `| password | ${"hunter2"} | rotate after the release |`,
        ),
        true,
        "Table row with a third column",
      );
      assert.equal(
        containsLikelySecret(`- **password:** ${"hunter2"}`),
        true,
        "Colon inside the bold marker",
      );
      assert.equal(
        containsLikelySecret(`password: ${"hunter2"} # production`),
        true,
        "Trailing comment",
      );
    }),
  ));

test("the category names the kind of match, never the value", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      assert.equal(
        likelySecretCategory(`ghp_${repeat("a", 36)}`),
        "a recognized credential",
      );
      assert.equal(
        likelySecretCategory(`password: ${"hunter2"}`),
        "a key: value line that names a password, token, secret, or API key",
      );
      assert.equal(
        likelySecretCategory("The token budget is 4,000."),
        undefined,
      );
    }),
  ));

test("near misses and ordinary handoff prose are not credentials", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ordinary = [
        "## Goal\nFinish the settings migration and run npm run check.",
        "The token budget is 4,000 and the password field is now required.",
        "Rotate the API key in the dashboard; do not paste it here.",
        "Use AKIA-style prefixes only in docs.",
        `AKIA${repeat("Q", 15)}`,
        `ghp_${repeat("a", 35)}`,
        `sk-${repeat("o", 19)}`,
        `xoxb-${repeat("1", 9)}`,
        "https://example.test/repo.git",
        "https://user@example.test/repo.git",
        "-----BEGIN PUBLIC KEY-----",
        "password:",
        "- maxTokens: raised the handoff budget to 8192",
        "- **Password**: reset flow now hashes with bcrypt",
        "- Token: refresh rotation added in auth.ts",
        "- `secretName`: references the vault entry, not the value",
        "handoffMaxTokens: 8192",
        "| Setting | Meaning |\n| --- | --- |\n| handoffMaxTokens | output budget for the summary |",
      ];
      for (const text of ordinary)
        assert.equal(containsLikelySecret(text), false, JSON.stringify(text));
    }),
  ));
