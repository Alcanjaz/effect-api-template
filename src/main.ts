import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { AppConfig } from "./core/config.ts"
import { DatabaseLive } from "./core/database.ts"
import { LoggingLive } from "./core/logging.ts"
import { Server } from "./server.ts"

const HttpServer = Layer.unwrap(
  Effect.map(AppConfig, ({ port }) => NodeHttpServer.layer(createServer, { port })),
)

Server.pipe(
  Layer.provide(DatabaseLive),
  // Built before the database: PGlite doesn't lock its folder, so a second `pnpm dev` has to
  // stop at the busy port before it opens the first one's database.
  Layer.provide(HttpServer),
  Layer.provide(LoggingLive),
  Layer.provide(AppConfig.layer),
  Layer.launch,
  NodeRuntime.runMain,
)
