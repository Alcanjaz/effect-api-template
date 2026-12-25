import { Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { groupApi } from "./group-api.ts"

const Healthy = Schema.Struct({ status: Schema.Literal("ok") })

export const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("live", "/health/live", { success: Healthy }),
)

export const HealthHandlers = HttpApiBuilder.group(groupApi(HealthGroup), "health", (handlers) =>
  handlers.handle("live", () => Effect.succeed({ status: "ok" as const })),
)
