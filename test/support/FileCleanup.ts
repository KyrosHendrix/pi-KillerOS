import { rm } from "node:fs/promises";

export const removeDirectoryEventually = (directory: string): Promise<void> =>
  rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 10,
  });
