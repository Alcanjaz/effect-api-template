import { execFile, spawn } from "node:child_process"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { NodeHttpServer } from "@effect/platform-node"
import { ConfigProvider, Effect, Layer, Logger, Redacted } from "effect"
import { SecureRandom } from "effect/crypto"
import { HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { SqlClient, type SqlError } from "effect/sql"
import { Api } from "../src/api.ts"
import { AppConfig, JwtSecret } from "../src/core/config.ts"
import { pglite, postgres, withMigrations } from "../src/core/database.ts"
import { grantAdmin } from "../src/modules/users/users.ts"

/** Settings for a test, in place of the real environment, also for what modules read themselves. */
export const testConfig = (env: Record<string, string> = {}) =>
  Layer.mergeAll(AppConfig.layer, JwtSecret.layer).pipe(
    Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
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
    Layer.provide(testConfig({ UPLOAD_DIR: tmpdir(), ...options.env })),
    Layer.provide(captureLogs(options.logs ?? [])),
  )

/** The test server's port, for requests that HttpClient would clean up before sending. */
export const serverAddress = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer
  if (address._tag === "UnixPathAddress") return yield* Effect.die("the test server has no port")
  return address
})

/** Sends anything, also what the typed client would refuse to. */
export const send = Effect.fnUntraced(function* (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  token: Redacted.Redacted | undefined,
  body?: unknown,
) {
  const { port } = yield* serverAddress
  return yield* Effect.promise(async () => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${Redacted.value(token)}` }),
        ...(body === undefined || body instanceof FormData
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    })
    return { status: response.status, text: await response.text() }
  })
})

/** What an endpoint that should fail failed with. */
export const errorTag = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.map(Effect.flip(effect), ({ _tag }) => _tag)

/** A new account of the served API, and a typed client logged in to it. */
export const account = Effect.fnUntraced(function* (email: string, role: "user" | "admin") {
  const payload = { email, password: Redacted.make("correct horse") }
  const { auth } = yield* HttpApiClient.make(Api)
  const user = yield* auth.signup({ payload })
  if (role === "admin") yield* grantAdmin(email)
  const { accessToken } = yield* auth.login({ payload })
  const client = yield* HttpApiClient.make(Api, {
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(accessToken)),
  })
  return { user, accessToken, client }
})

/** Asks the system for a port, since the config refuses `PORT=0`. */
const freePort = Effect.callback<string>((resume) => {
  const server = createServer().listen(0, () => {
    const address = server.address()
    const port = typeof address === "object" ? address?.port : undefined
    server.close(() => resume(Effect.succeed(String(port))))
  })
})

const programEnv = (PORT: string, env: Record<string, string>) => ({
  PATH: process.env["PATH"],
  NODE_ENV: "production",
  PORT,
  ...env,
})

/** Runs one of our programs until it exits, in production unless `env` says otherwise. */
export const run = (
  file: string,
  env: Record<string, string>,
  options: { readonly args?: ReadonlyArray<string>; readonly cwd?: string } = {},
) =>
  Effect.flatMap(freePort, (PORT) =>
    Effect.callback<{ readonly succeeded: boolean; readonly output: string }>((resume) => {
      const child = execFile(
        process.execPath,
        [resolve(file), ...(options.args ?? [])],
        {
          cwd: options.cwd,
          env: programEnv(PORT, env),
        },
        (error, stdout, stderr) =>
          resume(Effect.succeed({ succeeded: error === null, output: stdout + stderr })),
      )
      return Effect.sync(() => child.kill())
    }),
  )

/** Starts the server as its own program, for a test that stops it. Returns once it answers. */
export const start = Effect.fnUntraced(function* (env: Record<string, string>) {
  const PORT = yield* freePort
  const url = `http://127.0.0.1:${PORT}`
  let output = ""
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const started = spawn(process.execPath, [resolve("src/main.ts")], {
        env: programEnv(PORT, env),
      })
      started.stdout.on("data", (chunk) => (output += chunk))
      started.stderr.on("data", (chunk) => (output += chunk))
      return started
    }),
    (running) => Effect.sync(() => running.kill("SIGKILL")),
  )
  // Null when a signal killed it.
  const exited = new Promise<number | null>((done) => child.once("exit", done))
  // While it is still starting, it answers 503.
  const answers = Effect.promise(() =>
    fetch(`${url}/health/live`).then(
      ({ ok }) => ok,
      () => false,
    ),
  )
  const waitUntil = (expected: boolean) =>
    answers.pipe(
      Effect.delay("50 millis"),
      Effect.repeat({ until: (answered) => answered === expected }),
    )
  yield* Effect.raceFirst(
    waitUntil(true),
    Effect.flatMap(
      Effect.promise(() => exited),
      () => Effect.die(new Error(`The server didn't start:\n${output}`)),
    ),
  )
  return {
    url,
    exitCode: Effect.promise(() => exited),
    /** Tells it to stop, and returns once it takes no new connections. */
    stop: Effect.andThen(
      Effect.sync(() => child.kill("SIGTERM")),
      waitUntil(false),
    ),
  }
})
