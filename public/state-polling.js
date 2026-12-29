export function createStatePolling({ load, apply, isActive, connection, onError,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer, revision = 0, lastState, failures = 0, follow = false;

  function schedule(milliseconds) {
    timer = setTimer(() => refresh().catch(onError), milliseconds);
  }

  async function refresh({ followRequest = false } = {}) {
    clearTimer(timer);
    follow ||= followRequest;
    const request = ++revision;
    let next;
    try { next = await load(); }
    catch (error) {
      if (request !== revision) return;
      if (!error.retryable || !(follow || (lastState && isActive(lastState)))) throw error;
      connection(false);
      const backoff = Math.min(1500 * 2 ** Math.min(failures++, 3), 10_000);
      schedule(backoff);
      return;
    }
    if (request !== revision) return;
    failures = 0;
    follow = false;
    lastState = next;
    connection(true);
    apply(next);
    if (isActive(next)) schedule(1500);
  }

  function stop() {
    clearTimer(timer);
    revision++;
    lastState = undefined;
    failures = 0;
    follow = false;
    connection(true);
  }

  return { refresh, stop };
}
