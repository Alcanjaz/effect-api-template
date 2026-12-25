import { NodeHttpServer } from "@effect/platform-node"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { AppConfig } from "../src/core/config.ts"

/** Settings for a test, in place of the real environment. */
export const testConfig = (env: Record<string, string> = {}) =>
  AppConfig.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

/** Collects log lines as JSON, so tests can read what was logged. */
export const captureLogs = (lines: Array<string>) =>
  Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))])

/** Serves routes on a free port, with an HttpClient that points at them. */
export const testServer = <A, E, R>(
  routes: Layer.Layer<A, E, R>,
  options: { readonly env?: Record<string, string>; readonly logs?: Array<string> } = {},
) =>
  HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(testConfig(options.env)),
    Layer.provide(captureLogs(options.logs ?? [])),
  )

/** The test server's port, for requests that HttpClient would clean up before sending. */
export const serverAddress = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer
  if (address._tag === "UnixPathAddress") return yield* Effect.die("the test server has no port")
  return address
})
