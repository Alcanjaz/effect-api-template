import { Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { groupApi } from "./group-api.ts"

const Healthy = Schema.Struct({ status: Schema.Literal("ok") })

export class DatabaseUnavailable extends Schema.TaggedError<
  DatabaseUnavailable,
  { readonly brand: unique symbol }
>()("DatabaseUnavailable", { message: Schema.String }, { httpApiStatus: 503 }) {}

export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("live", "/health/live", { success: Healthy }),
  HttpApiEndpoint.get("ready", "/health/ready", { success: Healthy, error: DatabaseUnavailable }),
)

export const HealthHandlers = HttpApiBuilder.group(groupApi(HealthGroup), "health", (handlers) =>
  Effect.map(SqlClient.SqlClient, (sql) =>
    handlers
      .handle("live", () => Effect.succeed({ status: "ok" as const }))
      .handle("ready", () =>
        sql`SELECT 1`.pipe(
          // A database that hangs is as unusable as one that refuses.
          Effect.timeout("2 seconds"),
          Effect.tapError((error) => Effect.logWarning("The database didn't answer", error)),
          Effect.mapError(
            () => new DatabaseUnavailable({ message: "The database is not answering" }),
          ),
          Effect.as({ status: "ok" as const }),
        ),
      ),
  ),
)
