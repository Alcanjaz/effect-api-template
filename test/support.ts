import { NodeHttpServer } from "@effect/platform-node"
import { ConfigProvider, Effect, Layer, Logger, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"
import { HttpRouter, HttpServer } from "effect/http"
import { SqlClient, type SqlError } from "effect/sql"
import { AppConfig, JwtSecret } from "../src/core/config.ts"
import { pglite, postgres, withMigrations } from "../src/core/database.ts"

/** Settings for a test, in place of the real environment. */
export const testConfig = (env: Record<string, string> = {}) =>
  Layer.mergeAll(AppConfig.layer, JwtSecret.layer).pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  )

/** Collects log lines as JSON, so tests can read what was logged. */
export const captureLogs = (lines: Array<string>) =>
  Logger.layer([Logger.map(Logger.formatJson, (line) => void lines.push(line))])

/**
 * The Postgres server to test on, when there is one. It isn't called DATABASE_URL, so that
 * running the tests can never touch the database someone develops with.
 */
export const testServerUrl = process.env["TEST_DATABASE_URL"]

/** Creates a database on the test server, and deletes it when the test is done. */
export const temporaryDatabase = (serverUrl: string) => {
  // Each statement connects by itself, because the cleanup runs after everything else closed.
  const run = (
    statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
  ) =>
    Effect.flatMap(SqlClient.SqlClient, statement).pipe(
      Effect.provide(postgres(Redacted.make(serverUrl)), { local: true }),
    )
  return Effect.acquireRelease(
    Effect.suspend(() => {
      const url = new URL(serverUrl)
      url.pathname = `test_${SecureRandom.uuidV4Unsafe().replaceAll("-", "")}`
      return Effect.as(
        run((sql) => sql`CREATE DATABASE ${sql(url.pathname.slice(1))}`),
        url,
      )
    }),
    (url) =>
      Effect.orDie(run((sql) => sql`DROP DATABASE ${sql(url.pathname.slice(1))} WITH (FORCE)`)),
  ).pipe(Effect.map((url) => url.href))
}

type DatabaseError = Layer.Error<ReturnType<typeof postgres> | ReturnType<typeof pglite>>

/** A new, empty database: PGlite in memory, or on the Postgres server in TEST_DATABASE_URL. */
export const emptyDatabase: Layer.Layer<SqlClient.SqlClient, DatabaseError> =
  testServerUrl === undefined
    ? pglite()
    : Layer.unwrap(
        Effect.map(temporaryDatabase(testServerUrl), (url) => postgres(Redacted.make(url))),
      )

/** A new database with every migration applied. */
export const testDatabase = withMigrations(emptyDatabase)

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
