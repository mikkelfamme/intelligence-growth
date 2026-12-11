// Lille cache i processen med udløbstid og deling af samtidige kald.
// På Cloud Run har hver instans sin egen cache; det er nok til få minutters genbrug af live-kald.

type Entry<T> = { value?: T; expires: number; pending?: Promise<T> };
const store = new Map<string, Entry<unknown>>();

export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T>, now = Date.now): Promise<{ value: T; hit: boolean }> {
  const entry = store.get(key) as Entry<T> | undefined;
  if (entry && entry.value !== undefined && entry.expires > now()) return { value: entry.value, hit: true };
  if (entry?.pending) return { value: await entry.pending, hit: true };
  const pending = load();
  store.set(key, { ...entry, expires: entry?.expires ?? 0, pending });
  try {
    const value = await pending;
    store.set(key, { value, expires: now() + ttlMs });
    return { value, hit: false };
  } catch (error) {
    store.delete(key);
    throw error;
  }
}

export function clearCache(prefix = "") {
  for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key);
}

/** Måler varighed af et trin til Server-Timing. */
export class Timing {
  private readonly entries: Array<{ name: string; ms: number; detail?: string }> = [];
  async measure<T>(name: string, run: () => Promise<T>, detail?: (value: T) => string): Promise<T> {
    const start = performance.now();
    const value = await run();
    this.entries.push({ name, ms: performance.now() - start, detail: detail?.(value) });
    return value;
  }
  get summary() {
    return Object.fromEntries(this.entries.map(({ name, ms }) => [name, Math.round(ms)]));
  }
  header() {
    return this.entries.map(({ name, ms, detail }) => `${name};dur=${ms.toFixed(1)}${detail ? `;desc="${detail}"` : ""}`).join(", ");
  }
}
