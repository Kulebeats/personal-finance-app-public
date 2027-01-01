const latest = new Map<string, Promise<unknown>>();

/**
 * Runs requests that share a key one after another, so the server stores them in the
 * order they were made. A refused request does not stop the next one.
 */
export function inOrder<T>(key: string, send: () => Promise<T>): Promise<T> {
  const previous = latest.get(key);
  const current = previous ? previous.then(send, send) : send();
  latest.set(key, current);
  const forget = () => { if (latest.get(key) === current) latest.delete(key); };
  current.then(forget, forget);
  return current;
}
