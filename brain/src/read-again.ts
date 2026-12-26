// The one retry loop of the brain's start: a read, or a call to a host, made again until it answers.

/**
 * Makes `read` until it answers, or null once `signal` aborts. `failed` is told each failure: it throws to give the read
 * up, and resolves when the next try may be made.
 */
export async function readAgain<T>(read: () => Promise<T>, failed: (error: unknown) => Promise<void>, signal?: AbortSignal): Promise<{ readonly value: T } | null> {
  while (signal?.aborted !== true) {
    try {
      const value = await read();
      if (signal?.aborted) break;
      return { value };
    } catch (error) {
      if (signal?.aborted) break;
      await failed(error);
    }
  }
  return null;
}
