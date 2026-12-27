import { Duration, Effect, Layer } from "effect"
import { RateLimiter } from "effect/persistence"
import { SqlClient } from "effect/sql"

/** How long a count can stay in the database after its window has passed. */
const cleanupInterval = Duration.minutes(1)

const storeError = (message: string, cause?: unknown) =>
  new RateLimiter.RateLimiterError({
    reason: new RateLimiter.RateLimitStoreError({ message, cause }),
  })

const unsupported = (what: string) =>
  Effect.fail(storeError(`The Postgres rate limit store doesn't support ${what}`))

/**
 * Keeps the counts in Postgres, so that all copies of the server share them. Times come from the
 * database, because the clocks of the copies may differ.
 *
 * Only what `AuthLimits` needs is here: a fixed window that refuses what goes over the limit.
 */
export const LimitStoreLive = Layer.effect(
  RateLimiter.RateLimiterStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Keys hold emails and addresses, so they don't stay longer than they are needed. Skipping
    // locked rows keeps two copies that clean up at the same time from waiting for each other.
    yield* sql`
      DELETE FROM auth_limits WHERE key IN (
        SELECT key FROM auth_limits WHERE expires_at <= now() FOR UPDATE SKIP LOCKED
      )
    `.pipe(
      // The database may be down for a while. The next round tries again.
      Effect.catch((error) => Effect.logWarning("Could not delete old login counts", error)),
      Effect.delay(cleanupInterval),
      Effect.forever,
      Effect.forkScoped,
    )

    return {
      /**
       * One statement, so requests that arrive together are counted one after the other. Refused
       * ones are counted too, but only the first of a window decides when it ends.
       */
      fixedWindow: ({ key, tokens, refillRate, limit }) => {
        if (limit === undefined) return unsupported("delaying requests over the limit")
        const window = Duration.toMillis(refillRate) * limit
        return sql<{ count: number; ttl: number }>`
          INSERT INTO auth_limits (key, count, expires_at)
          VALUES (${key}, ${tokens}, now() + ${window}::float8 * interval '1 millisecond')
          ON CONFLICT (key) DO UPDATE SET
            count = excluded.count +
              CASE WHEN auth_limits.expires_at <= now() THEN 0 ELSE auth_limits.count END,
            expires_at =
              CASE WHEN auth_limits.expires_at <= now()
                THEN excluded.expires_at ELSE auth_limits.expires_at END
          RETURNING count, extract(epoch FROM expires_at - now())::float8 * 1000 AS ttl
        `.pipe(
          Effect.mapError((error) => storeError("Could not count in the database", error)),
          Effect.flatMap(([row]) =>
            row === undefined
              ? Effect.die(new Error("The new count was not returned"))
              : // A request that waited for the one that opened the window is a little older than
                // the window, and would see more time left than the window has.
                Effect.succeed([row.count, Math.min(row.ttl, window)] as const),
          ),
        )
      },
      tokenBucket: () => unsupported("token buckets"),
      adaptiveConsume: () => unsupported("adaptive limits"),
      adaptiveFeedback: () => unsupported("adaptive limits"),
    }
  }),
)
