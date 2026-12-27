import { NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { AppConfig } from "./core/config.ts"
import { MigrationDatabase, migrate } from "./core/database.ts"
import { LoggingLive } from "./core/logging.ts"

/** Applies the pending migrations and exits: `pnpm db:migrate`. */
migrate.pipe(
  Effect.flatMap((applied) =>
    Effect.logInfo(
      applied.length === 0
        ? "The database is up to date"
        : `Applied ${applied.map(([id, name]) => `${id} ${name}`).join(", ")}`,
    ),
  ),
  Effect.provide(
    MigrationDatabase.pipe(Layer.provideMerge(LoggingLive), Layer.provide(AppConfig.layer)),
  ),
  NodeRuntime.runMain,
)
