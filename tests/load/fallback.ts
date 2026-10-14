export function disconnectedFallback(
  read: () => Promise<void>,
  ready: () => boolean,
  alive = () => true,
  intervalMs = 5000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined,
    active = false,
    generation = 0;
  function schedule(epoch: number) {
    timer = setTimeout(async () => {
      timer = undefined;
      if (!active || generation !== epoch || ready() || !alive()) return;
      try {
        await read();
      } finally {
        if (active && generation === epoch && !ready() && alive())
          schedule(epoch);
      }
    }, intervalMs);
  }
  return {
    start() {
      if (active || ready() || !alive()) return;
      active = true;
      schedule(++generation);
    },
    stop() {
      active = false;
      generation++;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
