import type {
  AuthenticationCreds,
  SignalDataSet,
  SignalDataTypeMap,
  SignalKeyStore,
} from '@whiskeysockets/baileys';

const MAX_MEM_ENTRIES = 20_000;
const MAX_PARALLEL_DISK_WRITES = 12;

export interface FastAuthOptions {
  onMutation?: (categories: string[]) => void;
}

export interface WrappedMultiFileAuth {
  state: {
    creds: AuthenticationCreds;
    keys: SignalKeyStore;
  };
  saveCreds: () => Promise<void>;
  flush: () => Promise<void>;
  dispose: () => void;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const effectiveLimit = Math.min(limit, items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: effectiveLimit }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        await worker(items[index]);
      }
    }),
  );
}

export function wrapFastMultiFileAuthState(
  base: {
    state: { creds: AuthenticationCreds; keys: SignalKeyStore };
    saveCreds: () => Promise<void>;
  },
  options: FastAuthOptions = {},
): WrappedMultiFileAuth {
  const baseKeys = base.state.keys;
  // null sentinel means confirmed absent on disk, eliminating repeated ENOENT lookups
  const memCache = new Map<string, unknown | null>();
  const inFlightByKey = new Map<string, Promise<void>>();
  let credsInFlight: Promise<void> | null = null;
  let credsQueued = false;
  let disposed = false;

  const makeKey = (type: string, id: string): string => `${type}\0${id}`;

  const setMem = (key: string, value: unknown | null): void => {
    if (memCache.has(key)) {
      memCache.delete(key);
    } else if (memCache.size >= MAX_MEM_ENTRIES) {
      const oldestKey = memCache.keys().next().value;
      if (oldestKey !== undefined) {
        memCache.delete(oldestKey);
      }
    }
    memCache.set(key, value);
  };

  // Serialize per-key operations so sequential updates/deletes on the same file
  // never race, and only update memCache after durable disk persistence succeeds.
  const persistSingleEntry = (type: string, id: string, value: unknown): Promise<void> => {
    const key = makeKey(type, id);
    const normalizedVal = value === undefined ? null : value;
    const prev = inFlightByKey.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (disposed) return;
        const singleSet = { [type]: { [id]: normalizedVal } } as unknown as SignalDataSet;
        await baseKeys.set(singleSet);
        if (!disposed) {
          setMem(key, normalizedVal);
        }
      })
      .finally(() => {
        if (inFlightByKey.get(key) === next) {
          inFlightByKey.delete(key);
        }
      });
    inFlightByKey.set(key, next);
    return next;
  };

  const wrappedKeys: SignalKeyStore = {
    get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
      const result: Record<string, unknown> = {};
      const missingIds: string[] = [];

      for (const id of ids) {
        const key = makeKey(type, id);
        const pendingWrite = inFlightByKey.get(key);
        if (pendingWrite) {
          await pendingWrite.catch(() => undefined);
        }
        if (memCache.has(key)) {
          const cachedVal = memCache.get(key);
          // LRU bump
          memCache.delete(key);
          memCache.set(key, cachedVal);
          if (cachedVal !== null && cachedVal !== undefined) {
            result[id] = cachedVal;
          }
        } else {
          missingIds.push(id);
        }
      }

      if (missingIds.length > 0) {
        const fetched = await baseKeys.get(type, missingIds);
        for (const id of missingIds) {
          const key = makeKey(type, id);
          if (memCache.has(key)) {
            const freshVal = memCache.get(key);
            if (freshVal !== null && freshVal !== undefined) {
              result[id] = freshVal;
            }
            continue;
          }
          const loaded = (fetched as Record<string, unknown>)[id];
          if (loaded !== null && loaded !== undefined) {
            setMem(key, loaded);
            result[id] = loaded;
          } else {
            setMem(key, null);
          }
        }
      }

      return result as { [id: string]: SignalDataTypeMap[T] };
    },

    set: async (data) => {
      const updates: Array<{ type: string; id: string; value: unknown }> = [];
      const deletes: Array<{ type: string; id: string }> = [];
      const touchedCategories: string[] = [];

      for (const category of Object.keys(data)) {
        const bucket = data[category as keyof SignalDataSet];
        if (!bucket || typeof bucket !== 'object') continue;
        let categoryHasEntries = false;

        for (const id of Object.keys(bucket)) {
          const value = (bucket as Record<string, unknown>)[id];
          categoryHasEntries = true;
          if (value !== null && value !== undefined) {
            updates.push({ type: category, id, value });
          } else {
            deletes.push({ type: category, id });
          }
        }
        if (categoryHasEntries) {
          touchedCategories.push(category);
        }
      }

      // Preserve Baileys' write-before-delete guarantee across session migrations & key rotations
      if (updates.length > 0) {
        await runWithConcurrency(updates, MAX_PARALLEL_DISK_WRITES, async (entry) => {
          await persistSingleEntry(entry.type, entry.id, entry.value);
        });
      }

      if (deletes.length > 0) {
        await runWithConcurrency(deletes, MAX_PARALLEL_DISK_WRITES, async (entry) => {
          await persistSingleEntry(entry.type, entry.id, null);
        });
      }

      if (!disposed && touchedCategories.length > 0) {
        options.onMutation?.(touchedCategories);
      }
    },

    clear: async () => {
      memCache.clear();
      await Promise.allSettled(Array.from(inFlightByKey.values()));
      await baseKeys.clear?.();
      if (!disposed) {
        options.onMutation?.(['clear']);
      }
    },

    ...(baseKeys.list
      ? {
          list: async function* <T extends keyof SignalDataTypeMap>(type: T) {
            const prefix = `${String(type)}\0`;
            const pendingForType: Array<Promise<void>> = [];
            for (const [k, p] of inFlightByKey.entries()) {
              if (k.startsWith(prefix)) {
                pendingForType.push(p);
              }
            }
            if (pendingForType.length > 0) {
              await Promise.allSettled(pendingForType);
            }
            for await (const entry of baseKeys.list!(type)) {
              yield entry;
            }
          },
        }
      : {}),

    ...(baseKeys.listIds
      ? {
          listIds: async function* <T extends keyof SignalDataTypeMap>(type: T) {
            const prefix = `${String(type)}\0`;
            const pendingForType: Array<Promise<void>> = [];
            for (const [k, p] of inFlightByKey.entries()) {
              if (k.startsWith(prefix)) {
                pendingForType.push(p);
              }
            }
            if (pendingForType.length > 0) {
              await Promise.allSettled(pendingForType);
            }
            for await (const id of baseKeys.listIds!(type)) {
              yield id;
            }
          },
        }
      : {}),
  };

  const coalescedSaveCreds = async (): Promise<void> => {
    if (disposed) return;
    if (credsInFlight) {
      credsQueued = true;
      return credsInFlight;
    }

    credsInFlight = (async () => {
      do {
        credsQueued = false;
        if (disposed) break;
        await base.saveCreds();
      } while (!disposed && credsQueued);
    })().finally(() => {
      credsInFlight = null;
    });

    return credsInFlight;
  };

  const flush = async (): Promise<void> => {
    while (inFlightByKey.size > 0) {
      await Promise.allSettled(Array.from(inFlightByKey.values()));
    }
    if (credsInFlight) {
      await credsInFlight.catch(() => undefined);
    }
  };

  const dispose = (): void => {
    disposed = true;
    memCache.clear();
  };

  return {
    state: {
      creds: base.state.creds,
      keys: wrappedKeys,
    },
    saveCreds: coalescedSaveCreds,
    flush,
    dispose,
  };
}
