/** Share bounded index checks, and discard results from a disconnected MongoDB generation. */
export function createStorageCheck(database, verify, { ttlMs = 15000, now = Date.now } = {}) {
  let latest;
  return async function storageReady() {
    const generation = database.connectionGeneration;
    if (generation === null) return false;

    if (latest?.generation !== generation || latest.expires <= now()) {
      const entry = { generation, expires: Infinity };
      entry.result = Promise.resolve()
        .then(verify)
        .then(
          (healthy) => healthy === true,
          () => false,
        )
        .finally(() => {
          entry.expires = now() + ttlMs;
        });
      latest = entry;
    }

    const healthy = await latest.result;
    return database.connectionGeneration === generation && healthy;
  };
}
