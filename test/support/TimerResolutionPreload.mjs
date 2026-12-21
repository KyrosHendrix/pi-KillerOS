/** @typedef {{ functions: { timeBeginPeriod(milliseconds: number): number } }} WinmmLibrary */
/** @typedef {{ dlopen(path: string, definitions: object): WinmmLibrary }} NodeFfi */

if (process.platform === "win32") {
  // node:ffi warns that it is experimental on first load. Pi children and tests check stderr, so hide only that warning.
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning, ...rest) => {
    if (String(warning).includes("FFI")) return;
    Reflect.apply(emitWarning, process, [warning, ...rest]);
  };
  try {
    // A variable specifier keeps TypeScript from requiring declarations that @types/node does not ship yet.
    const specifier = "node:ffi";
    const ffi = /** @type {NodeFfi} */ (await import(specifier));
    ffi
      .dlopen("winmm.dll", {
        timeBeginPeriod: { arguments: ["uint32"], return: "uint32" },
      })
      .functions.timeBeginPeriod(1);
  } catch {
  } finally {
    process.emitWarning = emitWarning;
  }
}
