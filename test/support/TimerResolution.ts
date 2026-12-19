import "./TimerResolutionPreload.mjs";

// Plain JavaScript spares every Pi child from loading Node's type stripper.
const preload = `--import="${new URL("./TimerResolutionPreload.mjs", import.meta.url).href}"`;

export function piTimerResolutionOptions(env: NodeJS.ProcessEnv): void {
  if (!env.NODE_OPTIONS?.includes(preload))
    env.NODE_OPTIONS = env.NODE_OPTIONS
      ? `${env.NODE_OPTIONS} ${preload}`
      : preload;
}
