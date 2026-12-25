import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { AppConfig, JwtSecret } from "./core/config.ts"
import { DatabaseLive } from "./core/database.ts"
import { LoggingLive } from "./core/logging.ts"
import { Server } from "./server.ts"

const HttpServer = Layer.unwrap(
  Effect.map(AppConfig, ({ port }) => NodeHttpServer.layer(createServer, { port })),
)

Server.pipe(
  Layer.provide(DatabaseLive),
  // Built before the database, so a second `pnpm dev` stops because the port is taken, which
  // says more than its database being in use.
  Layer.provide(HttpServer),
  Layer.provide(LoggingLive),
  // Outermost, so a bad setting stops the server before it does anything.
  Layer.provide([AppConfig.layer, JwtSecret.layer]),
  Layer.launch,
  NodeRuntime.runMain,
)
