import { test } from "./support/EffectTest.ts";
import assert from "node:assert/strict";

import {
  containsLikelySecret,
  likelySecretCategory,
} from "../src/secret-detector.ts";

const jwt = [
  `eyJ${"h".repeat(20)}`,
  `eyJ${"p".repeat(40)}`,
  "s".repeat(43),
].join(".");
const tokens: ReadonlyArray<readonly [label: string, value: string]> = [
  ["private key", `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`],
  ["encrypted private key", `-----BEGIN ${"ENCRYPTED"} PRIVATE KEY-----`],
  ["AWS access key", `AKIA${"Q".repeat(16)}`],
  ["AWS session key", `ASIA${"7".repeat(16)}`],
  ["Google API key", `AIza${"b".repeat(35)}`],
  ["Google OAuth access token", `ya29.${"a0AfH6SM".repeat(3)}`],
  ["Google OAuth ya29.c access token", `ya29.c.b0Aaekm1${"A".repeat(25)}`],
  ["GitHub token", `ghp_${"a".repeat(36)}`],
  ["GitHub server token", `ghs_${"Z".repeat(40)}`],
  ["GitHub fine-grained token", `github_pat_${"x".repeat(22)}`],
  ["GitLab token", `glpat-${"k".repeat(20)}`],
  ["npm token", `npm_${"n".repeat(36)}`],
  ["OpenAI key", `sk-${"o".repeat(40)}`],
  ["Anthropic key", `sk-ant-${"a".repeat(40)}`],
  ["OpenAI project key", `sk-proj-${"p".repeat(40)}`],
  ["Stripe live key", `sk_live_${"s".repeat(24)}`],
  ["Slack token", `xoxb-${"1".repeat(12)}`],
  [
    "Slack webhook URL",
    `https://hooks.slack.com/services/T${"1".repeat(8)}/B${"2".repeat(8)}/${"s".repeat(24)}`,
  ],
  [
    "Discord webhook URL",
    `https://discord.com/api/webhooks/${"1".repeat(18)}/${"d".repeat(64)}`,
  ],
  [
    "Discord canary webhook URL",
    `https://canary.discordapp.com/api/webhooks/${"1".repeat(18)}/${"d".repeat(64)}`,
  ],
  [
    "Discord versioned webhook URL",
    `https://discord.com/api/v10/webhooks/${"1".repeat(18)}/${"d".repeat(64)}`,
  ],
  [
    "Discord webhook URL ending in hyphen",
    `https://discord.com/api/webhooks/${"1".repeat(18)}/${"d".repeat(59)}-`,
  ],
  ["OpenAI key over 255 characters", `sk-proj-${"p".repeat(300)}`],
  ["Stripe restricted key", `rk_live_${"s".repeat(24)}`],
  ["Slack app token", `xapp-1-A0${"B".repeat(9)}-123-${"c".repeat(64)}`],
  ["Google OAuth secret", `GOCSPX-${"g".repeat(28)}`],
  ["Hugging Face token", `hf_${"h".repeat(34)}`],
  ["PyPI token", `pypi-AgEIcHlwaS5vcmc${"y".repeat(80)}`],
  ["SendGrid key", `SG.${"s".repeat(22)}.${"g".repeat(43)}`],
  ["DigitalOcean token", `dop_v1_${"d".repeat(64)}`],
  ["JSON web token", jwt],
  ["GitHub app installation token", `ghs_123456_${jwt}`],
  ["bearer token", `Authorization: Bearer ${"a1".repeat(16)}`],
  ["npm registry token", `//npm.example.test/:_authToken=${"hunter2"}`],
  ["database password", `Server=db;User Id=sa;Password=${"hunter2"};`],
  ["Azure storage key", `AccountName=app;AccountKey=${"k".repeat(86)}==`],
  ["URL credentials", `https://deploy:${"hunter2"}@example.test/repo.git`],
];

const assignments: ReadonlyArray<readonly [label: string, value: string]> = [
  ["assignment", `api_key = "${"abc123"}"`],
  ["YAML password", `password: ${"correct-horse"}`],
  ["bulleted token", `* GITHUB_TOKEN: ${"value"}`],
  ["bold secret", `**client_secret**: ${"value"}`],
  ["numeric password", "password: 123456"],
  ["numeric API key", "API_KEY=123456"],
  ["camel-case token", "githubAccessToken: abc123"],
  ["joined words", "dbpassword=abc123"],
  ["secret key", "AWS_SECRET_ACCESS_KEY: abc123"],
  ["token named after an input", "INPUT_TOKEN: abc123"],
  ["numbered inline code", "2) `token`: fixture-only-value"],
];

test("every token pattern flags a real-shaped value inside prose", function* () {
  for (const [label, value] of tokens) {
    assert.equal(
      containsLikelySecret(
        `## Context\n\nThe run used ${value} before stopping.\n`,
      ),
      true,
      `${label} in prose`,
    );
  }
});

test("placeholders in token positions are not credentials", () => {
  for (const text of [
    "Authorization: Bearer <token>",
    "Authorization: Bearer $GITHUB_TOKEN",
    "Authorization: Bearer ${GITHUB_TOKEN}",
    "Authorization: Bearer [REDACTED]",
    "Authorization: Bearer YOUR_API_TOKEN_GOES_HERE",
    "The bearer authentication-middleware-changes were merged.",
    "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
    "//registry.npmjs.org/:_authToken=[REDACTED]",
    "Server=db;User Id=sa;Password=;Encrypt=true",
    "Server=db;User Id=sa;Password=***;Encrypt=true",
    "Server=db;User Id=sa;Password=${DB_PASSWORD}",
    "Server=db;User Id=sa;Password=%DB_PASSWORD%",
    "Server=db;User Id=sa;Password={your_password};",
    "const user = read(); password = read();",
    "Authorization: Bearer process.env.AUTH0_ACCESS_TOKEN",
    "Authorization: Bearer MY_OAUTH2_ACCESS_TOKEN",
    "The bearer src/auth/oauth2-client.ts change is done.",
    "Bearer config.api.v2.accessToken",
    "Set `//registry.npmjs.org/:_authToken=` in `.npmrc`.",
    "//registry.npmjs.org/:_authToken=%NPM_TOKEN%",
    "//registry.npmjs.org/:_authToken=(redacted)",
    "//registry.npmjs.org/:_authToken=...",
    "The parser drops `;Password=` from strings.",
    '"Server=db;Password=" + pwd',
    'Server=db;Password="";Encrypt=true',
    "Server=db;Password=...;",
    "Server=db;Password=…;",
    "Server=db;Password=••••;",
    "Server=db;Password=(redacted);",
    '{"conn":"Server=db;Password=***"}',
    '{"conn":"Server=db;Password=[REDACTED]"}',
    '{"npmrc":"//registry.npmjs.org/:_authToken=${NPM_TOKEN}"}',
    '"Use Server=db;Password=***."',
    '["Server=db;Password=***"]',
    JSON.stringify('{"conn":"Server=db;Password=***"}'),
    JSON.stringify(JSON.stringify('{"conn":"Server=db;Password=***"}')),
    JSON.stringify({ conn: 'Server=db;Password="***"' }),
    '{"conn":"Server=db;Password="}',
    "Use Server=db;Password=***. Next step.",
    "The token starts with eyJ and has three parts.",
  ])
    assert.equal(containsLikelySecret(text), false, text);
});

test("suffixed and escaped masked token values remain credentials", () => {
  for (const text of [
    "Server=db;Password=***real",
    "Server=db;Password=***.abc",
    "Server=db;Password=***}real",
    "Server=db;Password=***]real",
    "Server=db;Password=***)real",
    "Server=db;Password=.",
    '{"conn":"Server=db;Password=***real"}',
    '{"conn":"Server=db;Password=***.abc"}',
    String.raw`{"conn":"Server=db;Password=***\"real"}`,
    String.raw`{"conn":"Server=db;Password=\"hunter2\""}`,
    '{"npmrc":"//registry.npmjs.org/:_authToken=${NPM_TOKEN}real"}',
    '{"npmrc":"//registry.npmjs.org/:_authToken=${NPM_TOKEN}.abc"}',
  ])
    assert.equal(containsLikelySecret(text), true, text);
});

test("a placeholder is accepted in every credential position, but not with a value joined to it", () => {
  const positions: ReadonlyArray<(value: string) => string> = [
    (value) => `API_KEY=${value}`,
    (value) => `password: ${value}`,
    (value) => `password: "${value}"`,
    (value) => `- password: \`${value}\``,
    (value) => `| password | ${value} |`,
    (value) => `export API_KEY=${value}`,
    (value) => `export API_KEY="${value}"`,
    (value) => JSON.stringify({ password: value }),
    (value) => JSON.stringify(JSON.stringify({ password: value })),
    (value) => `$env:API_KEY = "${value}"`,
    (value) => `set DB_PASSWORD=${value}`,
    (value) => `setx DB_PASSWORD "${value}"`,
    (value) => `//registry.npmjs.org/:_authToken=${value}`,
    (value) => `Server=db;Password=${value};`,
    (value) => `postgres://deploy:${value}@db.example.test`,
  ];
  for (const placeholder of [
    "***",
    "...",
    "[REDACTED]",
    "<your-password>",
    "${DB_PASSWORD}",
    "$DB_PASSWORD",
    "$TOKEN",
    "%DB_PASSWORD%",
    "$env:DB_PASSWORD",
    "$Env:DB_PASSWORD",
    "process.env.DB_PASSWORD",
    "null",
    "undefined",
    "None",
    "string",
  ])
    for (const position of positions) {
      const text = position(placeholder);
      assert.equal(containsLikelySecret(text), false, text);
      const joined = position(`${placeholder}-hunter2`);
      assert.equal(containsLikelySecret(joined), true, joined);
    }
  for (const text of [
    "password: ${DB_PASSWORD:-hunter2}",
    'API_KEY="${API_KEY}"-hunter2',
    'API_KEY="${API_KEY}".hunter2',
    'API_KEY="${API_KEY}":"hunter2"',
    'API_KEY="${API_KEY}"#hunter2',
    'export API_KEY="$API_KEY"1234',
    "export API_KEY=${{ secrets.API_KEY }}hunter2",
    "password: $uperSecret99",
    "export API_KEY=$ecret_value",
  ])
    assert.equal(containsLikelySecret(text), true, text);
  for (const reference of [
    'os.environ["API_KEY"]',
    "os.environ['API_KEY']",
    'os.getenv("API_KEY")',
  ]) {
    const text = `API_KEY = ${reference}`;
    assert.equal(containsLikelySecret(text), false, text);
    assert.equal(containsLikelySecret(`${text}+hunter2`), true, text);
  }
  for (const text of [
    "password: nullhunter2",
    "password: string123",
    'password: "None shall pass"',
    "API_KEY = hunter2",
  ])
    assert.equal(containsLikelySecret(text), true, text);
  for (const text of [
    "  token: string;",
    "- `token: null`",
    "| `token` | `undefined` |",
    'password: "${{ secrets.DB_PASSWORD }}"',
    "export API_KEY=${{ secrets.API_KEY }}",
  ])
    assert.equal(containsLikelySecret(text), false, text);
});

test("every assignment pattern flags a credential line in a summary, but not a mid-sentence mention", function* () {
  for (const [label, value] of assignments) {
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
});

test("Markdown quotes and tables cannot hide an assignment", function* () {
  assert.equal(containsLikelySecret(`> > password: ${"hunter2"}`), true);
  assert.equal(containsLikelySecret(`| password | ${"hunter2"} |`), true);
  assert.equal(
    containsLikelySecret(
      `| Setting | Value |\n| --- | --- |\n| api_key | ${"abc123"} |`,
    ),
    true,
  );
  assert.equal(
    containsLikelySecret(
      `| password | ${"hunter2"} | rotate after the release |`,
    ),
    true,
  );
  assert.equal(containsLikelySecret(`- **password:** ${"hunter2"}`), true);
  assert.equal(
    containsLikelySecret(`password: ${"hunter2"} # production`),
    true,
  );
});

test("shell exports and inline JSON fields are credentials anywhere in a line", () => {
  for (const text of [
    "export API_KEY=abc",
    "export API_KEY='abc def'",
    "export API_KEY='`abc\\'",
    "- `export API_KEY=abc`",
    "The run used export API_KEY=abc && pnpm test before stopping.",
    '{"password":"abc"}',
    '{"user":"kai","password": "abc"}',
    '{"password":123456}',
    '{\n  "password": 123456,\n  "user": "kai"\n}',
    'The request body was {"nested":{"apiKey":"abc"}} in the log.',
    String.raw`"{\"password\":\"abc\"}"`,
    String.raw`{"password":"\\abc"}`,
  ])
    assert.equal(containsLikelySecret(text), true, text);
});

test("PowerShell and cmd assignments are credentials", () => {
  for (const text of [
    '$env:DB_PASSWORD = "hunter2"',
    "$env:DB_PASSWORD='hunter2'",
    '${env:DB_PASSWORD} = "hunter2"',
    '[string]$password = "hunter2"',
    "$env:DB_PASSWORD = 123456",
    'The run used `$env:API_KEY = "abc"; pnpm test` before stopping.',
    JSON.stringify({ command: '$env:API_KEY = "abc"' }),
    "set DB_PASSWORD=hunter2",
    'set "DB_PASSWORD=hunter2"',
    "- `SET DB_PASSWORD=hunter2`",
    "1. set DB_PASSWORD=hunter2",
    "C:\\work> set DB_PASSWORD=hunter2",
    "cd app && set DB_PASSWORD=hunter2&& pnpm test",
    "cmd /c set DB_PASSWORD=hunter2",
    JSON.stringify({ command: 'set "API_KEY=abc"' }),
    "setx DB_PASSWORD hunter2",
    'setx /M DB_PASSWORD "hunter2"',
    "setx.exe DB_PASSWORD hunter2",
    "setx DB_PASSWORD hunter2 >nul",
    "setx DB_PASSWORD hunter2 > nul 2>&1",
    "setx DB_PASSWORD hunter2 2>nul",
    "setx DB_PASSWORD hunter2 # note",
    "setx DB_PASSWORD 'hunter two'",
    "Run `setx DB_PASSWORD hunter2` before the build.",
    JSON.stringify({ command: 'setx DB_PASSWORD "hunter2"' }),
    'set DB_PASSWORD="hunter2"',
    JSON.stringify({ command: 'set DB_PASSWORD="hunter2"' }),
    "@set DB_PASSWORD=hunter2",
    "call set DB_PASSWORD=hunter2",
    "set DB_PASSWORD=%PREFIX%hunter2",
    '$cfg.password = "hunter2"',
    '$password = ConvertTo-SecureString "hunter2" -AsPlainText -Force',
    '[Environment]::SetEnvironmentVariable("API_KEY", "abc", "User")',
    "Server=db;Password=$uperSecret99!;",
    "Server=db;Password=*Secret123;",
    "Server=db;Password=%PREFIX%hunter2;",
    "Server=db;Password=***hunter2;",
    "Server=db;Password=redactedSecret;",
    "//registry.npmjs.org/:_authToken=***hunter2",
    "//registry.npmjs.org/:_authToken=redacted12345",
  ])
    assert.equal(containsLikelySecret(text), true, text);

  for (const text of [
    '$env:DB_PASSWORD = "[REDACTED]"',
    "$env:DB_PASSWORD = '***'",
    '$env:DB_PASSWORD = ""',
    JSON.stringify({ command: '$env:API_KEY = "***"' }),
    JSON.stringify({ command: '$env:API_KEY = ""' }),
    "$token = Get-Token",
    "$token = $env:GITHUB_TOKEN",
    '$token = "$env:GITHUB_TOKEN"',
    '$env:MAX_TOKENS = "8192"',
    "set DB_PASSWORD=***",
    'set "DB_PASSWORD=[REDACTED]"',
    "set DB_PASSWORD=",
    JSON.stringify({ command: "set DB_PASSWORD=" }),
    JSON.stringify({ command: "set DB_PASSWORD=", user: "kai" }),
    JSON.stringify({ command: 'set "DB_PASSWORD="' }),
    JSON.stringify({ command: 'set DB_PASSWORD=""' }),
    'Run "set DB_PASSWORD=" to clear it.',
    "set DB_PASSWORD=%SAVED_PASSWORD%",
    "set MAX_TOKENS=8192",
    "Set password rules in the settings file.",
    "setx DB_PASSWORD ***",
    "Use `setx DB_PASSWORD` to save it.",
    "- setx API_KEY and restart the shell",
    "setx token support was added",
    "- `setx API_KEY <value>`",
    "setx API_KEY $env:API_KEY",
    'setx DB_PASSWORD "***"',
    JSON.stringify({ command: 'setx DB_PASSWORD "***"' }),
    JSON.stringify({ command: 'setx DB_PASSWORD ""' }),
    JSON.stringify({ command: 'setx DB_PASSWORD "" && echo hi' }),
    "- set password=true in the config",
    "set DB_PASSWORD=%~1",
    "set DB_PASSWORD=!SAVED!",
    "set DB_PASSWORD=<value>",
    'Example: `$env:API_KEY = "<your key>"`',
    '$password = "$($env:DB_PASSWORD)"',
    '$tokenPath = "C:\\x.txt"',
    "$tokenIndex = 0",
    "$passwordRequired = 1",
  ])
    assert.equal(containsLikelySecret(text), false, text);
});

test("a credential after a redaction marker and an escaped quote is still a credential", () => {
  for (const marker of ["***", "redacted", "[REDACTED]"]) {
    const fields = { password: `${marker}"abc` };
    const json = JSON.stringify(fields);
    for (const text of [
      JSON.stringify(fields, null, 2),
      json,
      JSON.stringify(json),
      JSON.stringify(JSON.stringify(json)),
      `export API_KEY="${marker}\\"abc"`,
      `export API_KEY='${marker}'\\''abc'`,
      `password: "${marker}\\"abc"`,
      `password: '${marker}''abc'`,
    ])
      assert.equal(containsLikelySecret(text), true, text);

    const redacted = JSON.stringify({ password: marker, user: 'a "b"' });
    for (const text of [
      JSON.stringify({ password: marker, user: 'a "b"' }, null, 2),
      redacted,
      JSON.stringify(redacted),
      JSON.stringify(JSON.stringify(redacted)),
      `export API_KEY="${marker}"`,
      `export API_KEY='${marker}'`,
      `password: "${marker}"`,
    ])
      assert.equal(containsLikelySecret(text), false, text);
  }
  const quoteFirst = JSON.stringify({ password: '"abc' });
  assert.equal(containsLikelySecret(quoteFirst), true, quoteFirst);
  assert.equal(
    containsLikelySecret(JSON.stringify('{"password":"","token":null}')),
    false,
  );
});

test("an unquoted export continues past an escape unless the quote closes surrounding text", () => {
  for (const marker of ["***", "redacted", "[REDACTED]"]) {
    for (const text of [
      `export API_KEY=${marker}\\"abc`,
      `export API_KEY=${marker}\\'abc`,
      `export API_KEY=${marker}\\ abc`,
      `export API_KEY=${marker}\\;abc`,
      `export API_KEY=${marker}\\",\\"abc`,
      `echo \\"hi\\"; export API_KEY=${marker}\\"abc`,
      `echo \\"hi\nexport API_KEY=${marker}\\"abc`,
      JSON.stringify({ command: `export API_KEY=${marker}\\"abc` }),
      JSON.stringify({ command: `export API_KEY=${marker}"abc` }),
      JSON.stringify(
        JSON.stringify({ command: `export API_KEY=${marker}\\"abc` }),
      ),
    ])
      assert.equal(containsLikelySecret(text), true, text);

    const command = { command: `export API_KEY=${marker}`, user: "kai" };
    for (const text of [
      `export API_KEY=${marker}`,
      `export API_KEY=${marker} && pnpm test`,
      `export API_KEY=${marker} \\\n  && pnpm test`,
      `- \`export API_KEY=${marker}\`, then stop`,
      JSON.stringify(command),
      JSON.stringify(JSON.stringify(command)),
      JSON.stringify(JSON.stringify(command, null, 2)),
      JSON.stringify(JSON.stringify(JSON.stringify(command))),
      JSON.stringify(JSON.stringify([command, command])),
    ])
      assert.equal(containsLikelySecret(text), false, text);
  }
});

test("a redaction marker joined to more shell text is a credential", () => {
  for (const marker of ["***", "redacted", "[REDACTED]"]) {
    const joined = [
      `export API_KEY=${marker}"abc"`,
      `export API_KEY=${marker}'abc'`,
      `export API_KEY="${marker}"abc`,
      `export API_KEY='${marker}'abc`,
      `export API_KEY="${marker}""abc"`,
      `export API_KEY="${marker}"'abc def'`,
      `export API_KEY=""${marker}"abc"`,
      `export API_KEY="${marker}"\\"abc`,
    ];
    const unclosed = JSON.stringify({ command: 'export API_KEY="}abc' });
    for (const command of [...joined, unclosed, `API_KEY="${marker}"abc`])
      assert.equal(containsLikelySecret(command), true, command);
    for (const command of joined)
      for (const text of [
        `- \`${command}\`, then stop`,
        `Don't run ${command} again`,
        JSON.stringify({ command, user: "kai" }),
        JSON.stringify(JSON.stringify({ command, user: "kai" })),
      ])
        assert.equal(containsLikelySecret(text), true, text);

    for (const value of [marker, `"${marker}"`, `'${marker}'`]) {
      const command = `export API_KEY=${value}`;
      for (const text of [
        command,
        `${command}; echo "abc"`,
        JSON.stringify({ script: `${command}\npnpm test` }),
        JSON.stringify(JSON.stringify({ script: `${command}\npnpm test` })),
        `- \`${command}\`, then \`pnpm test\``,
        `The run used \`${command}\`/"abc"`,
        JSON.stringify({ command, user: "kai" }),
        JSON.stringify(JSON.stringify({ command, user: "kai" })),
        JSON.stringify(JSON.stringify([command, "pnpm test"], null, 2)),
      ])
        assert.equal(containsLikelySecret(text), false, text);
    }
    for (const text of [
      `They ran "export API_KEY=${marker}", then "pnpm test".`,
      `They ran "export API_KEY=${marker}"abc`,
      `They didn't run 'export API_KEY=${marker}', only 'pnpm test'.`,
      `They ran "export API_KEY='${marker}'" and "pnpm test".`,
      `They ran export API_KEY="${marker}".`,
      `They ran it (export API_KEY="${marker}").`,
      `<code>export API_KEY="${marker}"</code>`,
      `They ran export API_KEY="", then stopped.`,
      `bash -c "\nexport API_KEY=${marker}"`,
    ])
      assert.equal(containsLikelySecret(text), false, text);
  }
});

test("URL credentials are recognized only after a valid scheme", () => {
  for (const text of [
    "postgres://deploy:hunter2@db.example.test/app",
    "git+ssh://deploy:hunter2@example.test/repo.git",
    "HTTPS://deploy:hunter2@example.test",
    "redis://:hunter2@cache.example.test:6379",
    "1.https://deploy:hunter2@example.test",
    "see(https://deploy:hunter2@example.test)",
  ])
    assert.equal(containsLikelySecret(text), true, text);
  for (const text of [
    "://deploy:hunter2@example.test",
    "1://deploy:hunter2@example.test",
    "https://example.test:8080/@scope",
    "redis://:***@cache.example.test",
    "redis://:[REDACTED]@cache.example.test",
    "redis://:%REDIS_PASSWORD%@cache.example.test",
    "postgres://deploy:${DB_PASSWORD}@db.example.test",
  ])
    assert.equal(containsLikelySecret(text), false, text);
});

for (const { prefix = "", unit, suffix = "" } of [
  { prefix: "| a |", unit: " " },
  { prefix: "| a |", unit: " ", suffix: "x" },
  { unit: "\\" },
  { unit: "a." },
  { unit: "a-" },
  { unit: "a://" },
  { unit: 'export API_KEY=***\\" ' },
  { unit: 'export API_KEY="***" ' },
  { unit: "$env:" },
  { unit: "set " },
  { unit: " ", suffix: "set x" },
  { unit: "max_", suffix: "password=***" },
  { unit: "max_", suffix: "session_tokens=abc" },
])
  test(`scan time grows linearly after ${JSON.stringify(prefix)} with repeated ${JSON.stringify(unit)} before ${JSON.stringify(suffix)}`, () => {
    const fastest = (length: number): number => {
      const text = prefix + unit.repeat(length / unit.length) + suffix;
      return Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = performance.now();
          assert.equal(containsLikelySecret(text), false);
          return performance.now() - start;
        }),
      );
    };
    const small = fastest(20_000);
    const large = fastest(160_000);
    assert.ok(
      large < Math.max(small, 1) * 24,
      `8x the input took ${small.toFixed(2)} ms, then ${large.toFixed(2)} ms`,
    );
  });

test("the category names the kind of match, never the value", function* () {
  assert.equal(
    likelySecretCategory(`ghp_${"a".repeat(36)}`),
    "a recognized credential",
  );
  assert.equal(
    likelySecretCategory(`password: ${"hunter2"}`),
    "a key: value line that names a password, token, secret, or API key",
  );
  assert.equal(likelySecretCategory("The token budget is 4,000."), undefined);
});

test("near misses and ordinary handoff prose are not credentials", function* () {
  const ordinary = [
    "## Goal\nFinish the settings migration and run npm run check.",
    "The token budget is 4,000 and the password field is now required.",
    "Rotate the API key in the dashboard; do not paste it here.",
    "Use AKIA-style prefixes only in docs.",
    `AKIA${"Q".repeat(15)}`,
    `ghp_${"a".repeat(35)}`,
    `sk-${"o".repeat(19)}`,
    `xoxb-${"1".repeat(9)}`,
    "ya29.<token>",
    "ya29.c.<token>",
    "ya29.c.short",
    `ya29.${".".repeat(25)}`,
    "https://hooks.slack.com/services/T123/B456/short",
    "https://discord.com/api/webhooks/12345/short",
    `https://discord.com/api/v10/webhooks/${"1".repeat(18)}/${"d".repeat(59)}`,
    "https://example.test/repo.git",
    "https://user@example.test/repo.git",
    "-----BEGIN PUBLIC KEY-----",
    "password:",
    "- maxTokens: raised the handoff budget to 8192",
    "- **Password**: reset flow now hashes with bcrypt",
    "- Token: refresh rotation added in auth.ts",
    "- `secretName`: references the vault entry, not the value",
    "handoffMaxTokens: 8192",
    "handoffMaxTokens: default",
    "max_output_tokens: auto",
    "tokenizer: enabled",
    "tokenBudget: 4000",
    "tokens: 4,000",
    "passwordMinLength: 12",
    "session_token_ttl=3600",
    "max_new_session_tokens=auto",
    "minimum_tokens: auto",
    "secretary: Jane",
    '{"maxTokens":8192,"input_tokens":12,"tokenizer":"enabled"}',
    '{"password":"","token":null}',
    '{"password":"[REDACTED]"}',
    "export API_KEY=[REDACTED]",
    "export MAX_TOKENS=8192",
    "| Setting | Meaning |\n| --- | --- |\n| handoffMaxTokens | output budget for the summary |",
  ];
  for (const text of ordinary)
    assert.equal(containsLikelySecret(text), false, JSON.stringify(text));
});
