// Bounds a best-effort side effect (e.g. enqueueing an email job) so a Redis outage can
// never hold a customer request open: BullMQ queues wait for the connection indefinitely.
// The underlying promise is left running (the job is still enqueued once Redis returns).
export function raceTimeout<T>(p: Promise<T>, ms = 1500, label = 'operation'): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  // avoid an unhandled rejection if the original promise fails after the timeout won
  p.catch(() => undefined);
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
