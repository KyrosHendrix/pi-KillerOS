import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as piAi from "@earendil-works/pi-ai";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import * as typebox from "typebox";

type KillerosModule = typeof import("./src/index.ts");
type KillerosBundle = (
  load: (id: string) => unknown,
  sourceUrl: string,
) => KillerosModule;

const bundlePath = fileURLToPath(
  new URL("./dist/killeros.cjs", import.meta.url),
);

function loadBundle(): KillerosModule {
  const nativeRequire = createRequire(import.meta.url);
  const hostModules = new Map<string, unknown>([
    ["@earendil-works/pi-ai", piAi],
    ["@earendil-works/pi-coding-agent", piCodingAgent],
    ["@earendil-works/pi-tui", piTui],
    ["typebox", typebox],
  ]);
  delete nativeRequire.cache[nativeRequire.resolve(bundlePath)];
  const bundle = nativeRequire(bundlePath) as KillerosBundle;
  return bundle(
    (id) => hostModules.get(id) ?? nativeRequire(id),
    new URL("./src/index.ts", import.meta.url).href,
  );
}

const killeros = existsSync(bundlePath)
  ? loadBundle()
  : await import("./src/index.ts");

export type { KillerosOptions } from "./src/index.ts";
export const { contextPercentRemaining, formatCost, formatContextProgress } =
  killeros;
export default killeros.default;
