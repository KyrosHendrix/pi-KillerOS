const CI_EXPRESSION_PATTERN =
  /\$\{\{[\t ]*(?:secrets|env|vars|inputs|github)\.[\w.-]+[\t ]*\}\}/gu;
const PLACEHOLDER = String.raw`(?:\*+|•+|\.{3,}(?!\.)|…+|[[(<]?(?i:redacted)[\])>]?|%\w+%|\$\{\w+\}|\$(?:[A-Z]+|[A-Z][A-Z\d]*_[A-Z\d_]*)|\$env:\w+|(?:process|import\.meta)\.env\.\w+|<[^<>\r\n"'\x60;]+>)`;
const MASKED_CLOSE = String.raw`(?:\\*["'\x60]|[)\]}])`;
const MASKED_TERMINATOR = String.raw`(?:$|[\s;,]|(?:\.${MASKED_CLOSE}*(?:$|[\s,])))`;
const MASKED_TOKEN_VALUE = String.raw`(?:$|[\s;,]|${MASKED_CLOSE}+${MASKED_TERMINATOR}|(?:\\*["'\x60])?(?:${PLACEHOLDER}|\{[^{}\s"'\x60;]+\})${MASKED_CLOSE}*${MASKED_TERMINATOR})`;

const TOKEN_PATTERNS = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/u,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /\bya29\.[A-Za-z0-9_-](?:\.?[A-Za-z0-9_-]){19}/u,
  /\bGOCSPX-[A-Za-z0-9_-]{28}/u,
  /\bgh[opurs]_[A-Za-z0-9]{36}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20}/u,
  /\bgl(?:pat|rt)-[A-Za-z0-9_-]{20}/u,
  /\bnpm_[A-Za-z0-9]{20}/u,
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50}/u,
  /\bhf_[A-Za-z0-9]{34}/u,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20}/u,
  /\b(?:xai-|gsk_|pplx-|lin_api_|ntn_)[A-Za-z0-9]{40}/u,
  /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}/u,
  /\bhvs\.[A-Za-z0-9_-]{24}/u,
  /\b[rs]k_live_[A-Za-z0-9]{16}/u,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/u,
  /\bdo[oprs]_v1_[a-f0-9]{64}/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10}/u,
  /\bxapp-\d-[A-Z0-9]+-\d+-[A-Za-z0-9]{24}/u,
  /\bhttps:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}\b/u,
  /\bhttps:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{60}/u,
  /(?<![A-Za-z0-9_-])(?:ghs_\d+_)?eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16}/u,
  /\bBearer[\t ]+(?![A-Z][A-Z\d]*_[A-Z\d_]*(?!\w))(?=[A-Za-z_~+-]*\d)[A-Za-z0-9_~+-]{20}/u,
  new RegExp(
    String.raw`:_(?i:authToken|auth|password)[\t ]*=[\t ]*(?!${MASKED_TOKEN_VALUE})["']?[^\s"'\x60;]`,
    "mu",
  ),
  new RegExp(
    String.raw`;[\t ]?(?i:password|pwd|accountkey|sharedaccesskey)=(?!${MASKED_TOKEN_VALUE})["']?[^\s"'\x60;]`,
    "mu",
  ),
  new RegExp(
    String.raw`:\/\/(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s:@]*:(?!${PLACEHOLDER}@)[^/\s@]+@`,
    "u",
  ),
] as const;

const LINE_ASSIGNMENT_PATTERN =
  /^[\t ]*(?:(?:[-*+]|\d+[.)])[\t ]+)?(?:\*\*|`)?["']?(?<key>[\w.-]+)["']?(?:\*\*|`)?[\t ]*[=:](?:\*\*|`)?[\t ]*(?:(?:"(?<double>[^"\r\n]+)"|'(?<single>(?:'(?:\\')?'|[^'\r\n])+)')(?<joined>(?![`*.,:!?)\]}]*(?:\s|$|[;&|<>]|,["']?[\w.-]+["']?[\t ]*:))[^\r\n])?|(?<bare>[^\s#"'][^\s]*)[\t ]*(?:#[^\r\n]*)?\r?$)/gmu;
const SHELL_EXPORT_PATTERN = /\bexport[\t ]+(?<key>\w+)=/gu;
const JSON_FIELD_PATTERN =
  /"(?<key>[\w.-]+)\\*"\s*:\s*(?:(?<escape>\\*)"(?!\k<escape>")(?<double>[^"\r\n]+)|(?<bare>-?\d[\w.+-]*))/gu;
const POWERSHELL_ASSIGNMENT_PATTERN =
  /\$\{?(?:\w+[:.])*(?<key>\w+)\}?[\t ]*=[\t ]*(?:ConvertTo-SecureString[\t ]+(?:-String[\t ]+)?)?(?:(?<escape>\\*)"(?!\k<escape>"|(?:\$[\w:{}]+|\$\([^()"\r\n]*\)|<[^<>"\r\n]+>)\\*")(?<double>[^"\r\n]+)|'(?!<[^<>'\r\n]+>')(?<single>(?:''|[^'\r\n])+)'|(?<bare>\d[\w.+-]*))/gu;
const SET_ENVIRONMENT_PATTERN =
  /SetEnvironmentVariable\([\t ]*\\*["'](?<key>\w+)\\*["'][\t ]*,[\t ]*(?:(?<escape>\\*)"(?!\k<escape>"|\$[\w:{}]+\\*")(?<double>[^"\r\n]+)|'(?<single>(?:''|[^'\r\n])+)')/gu;
const COMMAND_START = String.raw`(?:^|[\x60"'&|(;>]|\/[ck][\t ])[\t ]*(?:(?:[-*+]|\d+[.)])[\t ]+)?\x60?(?:@|call[\t ]+)?`;
const REFERENCE_VALUE = String.raw`(?!(?:%[^%\s]+%|%~?\w|![^!\s]+!|\$[\w:{}]+|<[^<>\r\n]+>|true|false)(?:$|[\s"'\x60&|\\]))`;
const CMD_QUOTED_SET_PATTERN = new RegExp(
  String.raw`\bset(?<=${COMMAND_START}set)[\t ]+(?<escape>\\*)"(?<key>\w+)=(?!\k<escape>")${REFERENCE_VALUE}(?<double>[^"\r\n]+)`,
  "gimu",
);
const CMD_SET_PATTERN = new RegExp(
  String.raw`\bset(?<=${COMMAND_START}set)[\t ]+(?<key>\w+)=(?:(?<escape>\\*)"(?!\k<escape>"|[\s,}\])]|$)${REFERENCE_VALUE}(?<double>[^"\r\n]+)|(?!\\*")${REFERENCE_VALUE}(?<bare>[^\s"\x60&|]+))`,
  "gimu",
);
const CMD_SETX_PATTERN = new RegExp(
  String.raw`\bsetx(?<=${COMMAND_START}setx)(?:\.exe)?[\t ]+(?:\/m[\t ]+)?\\*"?(?<key>\w+)\\*"?[\t ]+(?:(?<escape>\\*)"(?!\k<escape>")${REFERENCE_VALUE}(?<double>[^"\r\n]+)|'${REFERENCE_VALUE}(?<single>[^'\r\n]+)'|(?!\\*")${REFERENCE_VALUE}(?<bare>[^\s"'\x60&|<>]+)(?=["\x60&|]|[\t ]*(?:$|[\r&|;<>#]|\d>|\/m\b)))`,
  "gimu",
);
const ASSIGNMENT_PATTERNS = [
  LINE_ASSIGNMENT_PATTERN,
  JSON_FIELD_PATTERN,
  POWERSHELL_ASSIGNMENT_PATTERN,
  SET_ENVIRONMENT_PATTERN,
  CMD_QUOTED_SET_PATTERN,
  CMD_SET_PATTERN,
  CMD_SETX_PATTERN,
] as const;

const CREDENTIAL_NAME_PATTERN =
  /api_?key|password(?!less)|passwd|secret(?!ar)|token(?!i[sz])/u;
const PLURAL_CREDENTIAL_PATTERN =
  /(?:api_?key|password|passwd|secret|token)s(?:_|$)/u;
const SETTING_NAME_PATTERN =
  /(?:^|_)(?:max|min)(?:imum)?_?token$|tokens$(?<=(?:^|_)(?:max|min)(?:imum)?_?(?:[a-z]+_)*tokens)|(?:^|_)(?:input|output|total|cached?|context|reserved?|remaining|used)_?tokens$|(?:^|_)(?:length|size|limit|count|budget|ttl|timeout|expiry|expires(?:_in)?|age|(?:day|hour|minute|second)s?|interval|usage|window|threshold|retries|attempts|percent|rate|rounds|capacity|version|type|path|index|required|enabled)$/u;
const NUMBER_PATTERN = /^-?\d+(?:[.,_]\d+)*[`,]*$/u;
const PLACEHOLDER_VALUE_PATTERN = new RegExp(
  String.raw`^\x60?${PLACEHOLDER}[\x60,.;:)\]}]*(?<trailing>\\*)$`,
  "u",
);

function credentialName(key: string): string | undefined {
  const name = key
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/gu, "$1$3_$2")
    .replace(/[.-]+/gu, "_")
    .toLowerCase();
  return CREDENTIAL_NAME_PATTERN.test(name) && !SETTING_NAME_PATTERN.test(name)
    ? name
    : undefined;
}

function isCountValue(name: string, bare: string): boolean {
  return NUMBER_PATTERN.test(bare) && PLURAL_CREDENTIAL_PATTERN.test(name);
}

function isCredentialAssignment(
  groups: Readonly<Record<string, string | undefined>>,
): boolean {
  const { key = "", bare, escape = "", joined } = groups;
  const name = credentialName(key);
  if (name === undefined) return false;
  const value = bare ?? groups.double ?? groups.single ?? "";
  const trailing = PLACEHOLDER_VALUE_PATTERN.exec(value)?.groups?.trailing;
  if (trailing !== undefined) {
    const continuesPastQuote =
      bare === undefined &&
      (joined !== undefined || trailing.length > escape.length);
    return continuesPastQuote;
  }
  return bare === undefined || !isCountValue(name, bare);
}

function closingQuoteEnd(
  text: string,
  start: number,
  quote: string,
): number | undefined {
  const depth = quote.length - 1;
  const pattern = /(?<escape>\\*)(?<mark>["'`])|\\+|[\r\n]/gu;
  pattern.lastIndex = start;
  for (
    let match = pattern.exec(text);
    match !== null;
    match = pattern.exec(text)
  ) {
    if (/[\r\n]/u.test(match[0])) return undefined;
    const { escape = "", mark } = match.groups ?? {};
    if (
      mark === quote.at(-1) &&
      (quote === "'" || escape.length % (2 * depth + 2) === depth)
    )
      return pattern.lastIndex;
  }
  return undefined;
}

function shellWord(
  text: string,
  start: number,
  openQuotes: ReadonlySet<string>,
): string {
  const pattern = /\\*["'`]|\\+(?:[\t ;&|](?=[^\s;&|]))?|[^\s;&|\\"'`]+/uy;
  const emptyValue = /[,.;:)}\]]*(?:\s|$)/uy;
  const wrappers = [...openQuotes];
  let end = start;
  let quotedEnd = start;
  pattern.lastIndex = start;
  for (
    let match = pattern.exec(text);
    match !== null;
    match = pattern.exec(text)
  ) {
    const [token] = match;
    const next = text.charAt(pattern.lastIndex);
    if (/["'`]$/u.test(token)) {
      const open = openQuotes.has(token);
      if (token === "`" || (open && end > start)) break;
      const literal =
        token.length > 1 &&
        !wrappers.some((quote) => quote.length < token.length);
      const closed = literal
        ? undefined
        : closingQuoteEnd(text, pattern.lastIndex, token);
      emptyValue.lastIndex = pattern.lastIndex;
      if (
        closed === undefined &&
        !literal &&
        end === start &&
        emptyValue.test(text)
      )
        break;
      if (closed !== undefined) {
        pattern.lastIndex = closed;
        quotedEnd = closed;
      }
    } else if (
      /^\\+$/u.test(token) &&
      /[nrt]/u.test(next) &&
      wrappers.some((quote) => quote.length === token.length)
    )
      break;
    end = pattern.lastIndex;
    if (quotedEnd === end && /[<>()]/u.test(text.charAt(end))) break;
  }
  return quotedEnd > start && /^[,.:!?\]}]*$/u.test(text.slice(quotedEnd, end))
    ? text.slice(start, quotedEnd)
    : text.slice(start, end);
}

function hasCredentialExport(text: string): boolean {
  const openQuotes = new Set<string>();
  let cursor = 0;
  for (const { index, groups, 0: assignment } of text.matchAll(
    SHELL_EXPORT_PATTERN,
  )) {
    const prefix = text.slice(cursor, index);
    for (const { index: at, 0: token } of prefix.matchAll(
      /\\+["'`]?|["'`]|\n/gu,
    )) {
      const apostrophe = token === "'" && /\w/u.test(prefix.charAt(at - 1));
      if (token === "\n") openQuotes.clear();
      else if (
        !openQuotes.delete(token) &&
        !apostrophe &&
        !token.endsWith("\\")
      )
        openQuotes.add(token);
    }
    cursor = index;
    const name = credentialName(groups?.key ?? "");
    if (name === undefined) continue;
    const word = shellWord(text, index + assignment.length, openQuotes);
    const value = word.replace(/^[\\"'`]+|(?<![\\"'`])[\\"'`]+$/gu, "");
    if (
      value &&
      !PLACEHOLDER_VALUE_PATTERN.test(value) &&
      !isCountValue(name, word)
    )
      return true;
  }
  return false;
}

function hasCredentialAssignment(text: string): boolean {
  return (
    hasCredentialExport(text) ||
    ASSIGNMENT_PATTERNS.some((pattern) =>
      [...text.matchAll(pattern)].some(({ groups }) =>
        isCredentialAssignment(groups ?? {}),
      ),
    )
  );
}

export type SecretCategory =
  | "a recognized credential"
  | "a key: value line that names a password, token, secret, or API key";

export function likelySecretCategory(
  source: string,
): SecretCategory | undefined {
  const text = source.replace(CI_EXPRESSION_PATTERN, "[REDACTED]");
  if (TOKEN_PATTERNS.some((pattern) => pattern.test(text)))
    return "a recognized credential";
  const assignments = text
    .replace(/^[\t ]*(?:>[\t ]*)+/gmu, "")
    .replace(
      /^[\t ]*\|([^|\r\n]+)\|([^|\r\n]+)\|/gmu,
      (_row, key: string, value: string) => `${key.trim()}: ${value.trim()}\n`,
    );
  return hasCredentialAssignment(text) || hasCredentialAssignment(assignments)
    ? "a key: value line that names a password, token, secret, or API key"
    : undefined;
}

export function containsLikelySecret(text: string): boolean {
  return likelySecretCategory(text) !== undefined;
}
