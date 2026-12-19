/**
 * node:sqlite is synchronous and the gateway runs inside the desktop app's main process:
 * a long loop must hand the event loop a turn now and then, or the window, status polls
 * and Stop all wait for it to finish. Call `due()` per row; it yields about every 20 ms.
 */
export function eventLoopTurns(intervalMs = 20) {
  let last = Date.now();
  return async () => {
    if (Date.now() - last < intervalMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    last = Date.now();
  };
}
