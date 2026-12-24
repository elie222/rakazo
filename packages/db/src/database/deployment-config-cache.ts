import { AsyncLocalStorage } from "node:async_hooks";
import type { PrismaClient } from "../generated/prisma/client.js";

const CACHED_MODELS = new Set(["DeploymentSettings", "IntegrationProviderConfig"]);
const READ_OPERATIONS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
]);
const WRITE_OPERATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

const DEFAULT_TTL_MS = 15_000;
const MAX_ENTRIES_PER_MODEL = 64;

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

interface ModelBucket {
  generation: number;
  activeWrites: number;
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, Promise<unknown>>;
}

interface InternalParams {
  transaction?: { kind?: string };
  dataPath?: unknown[];
}

const bucketsByScope = new Map<string, Map<string, ModelBucket>>();
const transactionDirtyBuckets = new AsyncLocalStorage<Set<ModelBucket>>();

function modelBucket(scope: string, model: string): ModelBucket {
  let models = bucketsByScope.get(scope);
  if (!models) {
    models = new Map();
    bucketsByScope.set(scope, models);
  }
  let bucket = models.get(model);
  if (!bucket) {
    bucket = { generation: 0, activeWrites: 0, entries: new Map(), inFlight: new Map() };
    models.set(model, bucket);
  }
  return bucket;
}

function invalidateBucket(bucket: ModelBucket): void {
  bucket.generation += 1;
  bucket.entries.clear();
  bucket.inFlight.clear();
}

function serializeArgs(operation: string, args: unknown): string | undefined {
  try {
    return `${operation}:${JSON.stringify(args ?? null)}`;
  } catch {
    return undefined;
  }
}

interface DeploymentConfigCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

/**
 * Wraps `$transaction` so writes to cached config models hold `activeWrites` open until the
 * enclosing transaction commits or rolls back, preventing concurrent reads from caching stale
 * pre-commit rows in the gap between the write statement and commit.
 */
export function withDeploymentConfigTransactionTracking<T extends object>(prisma: T): T {
  return new Proxy(prisma, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== "$transaction" || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const existing = transactionDirtyBuckets.getStore();
        if (existing) return Reflect.apply(value, target, args);
        const dirty = new Set<ModelBucket>();
        return transactionDirtyBuckets.run(dirty, async () => {
          try {
            return await Reflect.apply(value, target, args);
          } finally {
            for (const bucket of dirty) {
              bucket.activeWrites = Math.max(0, bucket.activeWrites - 1);
              invalidateBucket(bucket);
            }
          }
        });
      };
    },
  });
}

/**
 * Short-TTL in-process cache for small, global, rarely changing deployment config tables
 * (`deployment_settings` and `integration_provider_configs`). Keyed by database scope so
 * multiple clients pointing at the same database share invalidations on write.
 * Reads inside transactions or during an active write always bypass the cache.
 */
export function withDeploymentConfigCache<T extends PrismaClient>(
  prisma: T,
  scope: string,
  options: DeploymentConfigCacheOptions = {},
): T {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const extended: object = prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query, ...rest }) {
          if (!model || !CACHED_MODELS.has(model)) return query(args);
          const bucket = modelBucket(scope, model);
          if (WRITE_OPERATIONS.has(operation)) {
            const dirty = transactionDirtyBuckets.getStore();
            if (dirty) {
              if (!dirty.has(bucket)) {
                dirty.add(bucket);
                bucket.activeWrites += 1;
              }
              invalidateBucket(bucket);
              return query(args);
            }
            bucket.activeWrites += 1;
            invalidateBucket(bucket);
            try {
              return await query(args);
            } finally {
              bucket.activeWrites = Math.max(0, bucket.activeWrites - 1);
              invalidateBucket(bucket);
            }
          }
          const internal = (rest as { __internalParams?: InternalParams }).__internalParams;
          if (
            !READ_OPERATIONS.has(operation) ||
            internal?.transaction ||
            internal?.dataPath?.length ||
            bucket.activeWrites > 0
          ) {
            return query(args);
          }
          const key = serializeArgs(operation, args);
          if (!key) return query(args);

          const cached = bucket.entries.get(key);
          if (cached && cached.expiresAt > now()) {
            return structuredClone(cached.value);
          }

          const pending = bucket.inFlight.get(key);
          if (pending) {
            return pending.then((value) => structuredClone(value));
          }

          const generation = bucket.generation;
          const load = query(args)
            .then((value) => {
              if (bucket.generation === generation && bucket.activeWrites === 0) {
                if (bucket.entries.size >= MAX_ENTRIES_PER_MODEL) bucket.entries.clear();
                bucket.entries.set(key, {
                  expiresAt: now() + ttlMs,
                  value: structuredClone(value),
                });
              }
              return value;
            })
            .finally(() => {
              if (bucket.inFlight.get(key) === load) bucket.inFlight.delete(key);
            });
          bucket.inFlight.set(key, load);
          return load.then((value) => structuredClone(value));
        },
      },
    },
  });
  return extended as T;
}
