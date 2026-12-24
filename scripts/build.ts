import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));

function importEffectModules(source: string): string {
  return source.replace(
    /import (type )?\{([^}]*)\} from "\.\/effect\.ts";/gu,
    (_statement, type: string | undefined, names: string) =>
      names
        .split(",")
        .map((name) => name.trim().replace(/^type /u, ""))
        .filter(Boolean)
        .map(
          (name) => `import ${type ?? ""}* as ${name} from "effect/${name}";`,
        )
        .join(" "),
  );
}

const directEffectImports: Plugin = {
  name: "direct-effect-imports",
  setup(bundler) {
    bundler.onLoad({ filter: /\.ts$/ }, ({ path: file }) =>
      path.dirname(file) === path.join(root, "src")
        ? {
            contents: importEffectModules(readFileSync(file, "utf8")),
            loader: "ts",
          }
        : undefined,
    );
  },
};

async function buildBundle(packageDirectory: string): Promise<void> {
  const { metafile, outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node26",
    external: [
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "typebox",
    ],
    define: { "import.meta.url": "sourceUrl" },
    plugins: [directEffectImports],
    metafile: true,
    write: false,
  });
  if ("src/effect.ts" in metafile.inputs)
    throw new Error(
      'Import from "./effect.ts" by name only; other forms bundle all of Effect',
    );
  const [output] = outputFiles;
  if (output === undefined) throw new Error("esbuild produced no bundle");
  const directory = path.join(packageDirectory, "dist");
  mkdirSync(directory, { recursive: true });
  const bundle = path.join(directory, "killeros.cjs");
  const license = readFileSync(
    path.join(root, "node_modules/effect/LICENSE"),
    "utf8",
  );
  writeFileSync(
    `${bundle}.tmp`,
    `/*\nIncludes Effect (https://effect.website):\n\n${license.trim()}\n*/\nmodule.exports = (function (require, sourceUrl) {\nconst module = { exports: {} };\n${output.text}\nreturn module.exports;\n});\n`,
  );
  renameSync(`${bundle}.tmp`, bundle);
}

const [argument = root] = process.argv.slice(2);
if (argument === "--clean")
  rmSync(path.join(root, "dist"), { recursive: true, force: true });
else await buildBundle(path.resolve(argument));
