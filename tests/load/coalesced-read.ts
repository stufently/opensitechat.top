export function coalescedRead(read: () => Promise<void>, alive = () => true) {
  let busy = false,
    requested = false;
  return async () => {
    if (!alive()) return;
    if (busy) {
      requested = true;
      return;
    }
    busy = true;
    try {
      do {
        requested = false;
        await read();
      } while (requested && alive());
    } finally {
      busy = false;
    }
  };
}
