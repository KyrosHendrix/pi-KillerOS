import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./TimerResolution.ts";

const current = os.tmpdir();
if (path.basename(current) !== "killeros-tests") {
  // Pi loads .agents/skills from every ancestor folder, so fixtures must not sit under the user's home.
  const root = path.join(process.env.ProgramData ?? current, "killeros-tests");
  mkdirSync(root, { recursive: true });
  process.env.TEMP = root;
  process.env.TMP = root;
}
