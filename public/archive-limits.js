// Shared by the archive readers, writers, path planner and explorer UI.
export const maxEntries = 100_000;
export const maxBytes = 8 * 1024 ** 3;
export const maxOverhead = 256 * 1024 ** 2;
export const maxArchive = maxBytes + maxOverhead;
