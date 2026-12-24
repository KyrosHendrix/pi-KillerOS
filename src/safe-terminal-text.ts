import { stripTerminalSequences } from "@earendil-works/pi-tui";

export function safeTerminalText(value: string): string {
  return stripTerminalSequences(value).replace(
    /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/gu,
    "",
  );
}
