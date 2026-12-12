import { spawn } from "node:child_process";
import path from "node:path";
import { Effect, Exit } from "effect";

export const terminateWindowsProcessTreeEffect = Effect.fnUntraced(function* (
  pid: number,
) {
  const spawnExit = yield* Effect.exit(
    Effect.try({
      try: () => {
        const taskkill = process.env.SystemRoot
          ? path.join(process.env.SystemRoot, "System32", "taskkill.exe")
          : "taskkill";
        return spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        });
      },
      catch: (cause) => cause,
    }),
  );
  if (Exit.isFailure(spawnExit)) return false;
  const killer = spawnExit.value;
  return yield* Effect.callback<boolean>((resume) => {
    let settled = false;
    const done = (confirmed: boolean): void => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(confirmed));
    };
    killer.once("error", () => done(false));
    killer.once("close", (code) => done(code === 0));
  });
});
