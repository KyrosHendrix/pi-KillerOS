export type Barrier = { released: Promise<void>; release(): void };

export function makeBarrier(): Barrier {
  let releasePromise: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    releasePromise = resolve;
  });
  return {
    released: promise,
    release: () => releasePromise(),
  };
}
