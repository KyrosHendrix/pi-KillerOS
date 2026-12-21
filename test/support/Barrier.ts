export type Barrier = { released: Promise<void>; release(): void };

export function makeBarrier(): Barrier {
  let releasePromise: () => void = () => {};
  let released = false;
  const promise = new Promise<void>((resolve) => {
    releasePromise = resolve;
  });
  return {
    released: promise,
    release() {
      if (released) return;
      released = true;
      releasePromise();
    },
  };
}
