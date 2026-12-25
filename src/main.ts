import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { AppConfig } from "./core/config.ts"
import { LoggingLive } from "./core/logging.ts"
import { Server } from "./server.ts"

const HttpServer = Layer.unwrap(
  Effect.map(AppConfig, ({ port }) => NodeHttpServer.layer(createServer, { port })),
)

Server.pipe(
  Layer.provide(HttpServer),
  Layer.provide(LoggingLive),
  Layer.provide(AppConfig.layer),
  Layer.launch,
  NodeRuntime.runMain,
)
