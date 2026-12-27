import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { AppConfig, JwtSecret } from "./core/config.ts"
import { DatabaseLive } from "./core/database.ts"
import { LoggingLive } from "./core/logging.ts"
import { Server } from "./server.ts"

// A load balancer usually keeps idle connections for 60 seconds. If the server closed them first,
// a request could arrive on a connection that is closing, and the client would get a 502.
const server = createServer({ keepAliveTimeout: 65_000 })

const HttpServer = Layer.unwrap(
  Effect.map(AppConfig, ({ port }) => NodeHttpServer.layer(() => server, { port })),
)

/**
 * Stopping closes only the connections that are idle at that moment. One whose request finishes
 * later would stay open for the whole timeout and hold up the stop, so this shortens it. Node
 * adds a second to the value, and 0 would mean no timeout. A request that is already open still
 * tells its client 65 seconds.
 */
const CloseIdleWhenStopping = Layer.effectDiscard(
  Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.keepAliveTimeout = 1
    }),
  ),
)

CloseIdleWhenStopping.pipe(
  // Built after the server, so it runs before the server starts waiting for open requests.
  Layer.provide(Server),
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
