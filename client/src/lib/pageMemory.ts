/**
 * What the app used to remember in localStorage about the current work (open session, running
 * jobs, activity log, chosen server) now lives only as long as the page: a reload or closing the
 * window forgets it. Same small API as Storage, so callers stay unchanged.
 */
const values = new Map<string, string>();

export const pageMemory = {
  getItem: (key: string): string | null => values.get(key) ?? null,
  setItem: (key: string, value: string): void => {
    values.set(key, String(value));
  },
  removeItem: (key: string): void => {
    values.delete(key);
  },
  clear: (): void => values.clear(),
};
