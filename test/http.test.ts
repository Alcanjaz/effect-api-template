import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer, Redacted, Schema } from "effect"
import { HttpBody, HttpClient } from "effect/http"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiGroup,
} from "effect/http-api"
import { Api } from "../src/api.ts"
import { apiId, groupApi } from "../src/core/group-api.ts"
import { RequestErrors } from "../src/core/errors.ts"
import { postgres } from "../src/core/database.ts"
import { serveApi } from "../src/core/http.ts"
import { Routes } from "../src/server.ts"
import { run, serverAddress, testDatabase, testServer } from "./support.ts"

class TeapotEmpty extends Schema.TaggedError<TeapotEmpty, { readonly brand: unique symbol }>()(
  "TeapotEmpty",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/** Endpoints that go wrong in each way a real one can. */
const FailingGroup = HttpApiGroup.make("failing")
  .add(
    HttpApiEndpoint.get("declared", "/declared", { error: TeapotEmpty }),
    HttpApiEndpoint.get("unexpected", "/unexpected"),
    HttpApiEndpoint.post("typed", "/typed", {
      payload: Schema.Struct({ quantity: Schema.Int }),
      success: Schema.Struct({ quantity: Schema.Int }),
    }),
  )
  .middleware(RequestErrors)

const FailingHandlers = HttpApiBuilder.group(groupApi(FailingGroup), "failing", (handlers) =>
  handlers
    .handle("declared", () => Effect.fail(new TeapotEmpty({ message: "No tea left" })))
    .handle("unexpected", () => Effect.die(new Error("secret database detail")))
    .handle("typed", ({ payload }) => Effect.succeed(payload)),
).pipe(Layer.provide(RequestErrors.layer))

/** A group with input but without the RequestErrors middleware. */
const UndeclaredGroup = HttpApiGroup.make("undeclared").add(
  HttpApiEndpoint.post("undeclared", "/undeclared", {
    payload: Schema.Struct({ quantity: Schema.Int }),
  }),
)
const UndeclaredHandlers = HttpApiBuilder.group(
  groupApi(UndeclaredGroup),
  "undeclared",
  (handlers) => handlers.handle("undeclared", () => Effect.void),
)

const failingRoutes = serveApi(HttpApi.make(apiId).add(FailingGroup, UndeclaredGroup)).pipe(
  Layer.provide([FailingHandlers, UndeclaredHandlers]),
)
const appRoutes = Routes.pipe(Layer.provide(testDatabase))

layer(testServer(appRoutes))("the API", (it) => {
  it.effect("reports that it is alive", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(Api)
      assert.deepStrictEqual(yield* client.health.live(), { status: "ok" })
    }),
  )

  it.effect("reports that it is ready when the database answers", () =>
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(Api)
      assert.deepStrictEqual(yield* client.health.ready(), { status: "ok" })
    }),
  )

  it.effect("serves its docs and OpenAPI description", () =>
    Effect.gen(function* () {
      const docs = yield* HttpClient.get("/docs")
      assert.strictEqual(docs.status, 200)
      assert.match(docs.headers["content-type"] ?? "", /text\/html/)

      const openapi = yield* HttpClient.get("/openapi.json")
      assert.nestedProperty(yield* openapi.json, "paths./health/live")
    }),
  )

  it.effect("answers an unknown route with a 404 in the error format", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.get("/nope?token=private")
      assert.strictEqual(response.status, 404)
      assert.deepStrictEqual(yield* response.json, {
        _tag: "RouteNotFound",
        message: "No route for GET /nope",
      })
    }),
  )

  it.effect("answers an undecodable URL with a 404, not a failure", () =>
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const response = yield* Effect.promise(() => fetch(`http://127.0.0.1:${port}/%`))
      assert.strictEqual(response.status, 404)
      assert.propertyVal(yield* Effect.promise(() => response.json()), "_tag", "RouteNotFound")
    }),
  )

  it.effect("answers HEAD wherever it answers GET", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* HttpClient.head("/health/live")).status, 200)
      assert.strictEqual((yield* HttpClient.head("/nope")).status, 404)
    }),
  )
})

const logs: Array<string> = []

layer(testServer(failingRoutes, { logs }))("errors", (it) => {
  it.effect("sends a declared error with its status", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.get("/declared")
      assert.strictEqual(response.status, 409)
      assert.deepStrictEqual(yield* response.json, { _tag: "TeapotEmpty", message: "No tea left" })
    }),
  )

  it.effect("hides the cause of an unexpected failure, and logs it with the request id", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.get("/unexpected?token=private")
      assert.strictEqual(response.status, 500)
      assert.deepStrictEqual(yield* response.json, {
        _tag: "InternalError",
        message: "Something went wrong",
      })

      const requestId = response.headers["x-request-id"] ?? "no request id"
      const own = logs.filter((line) => line.includes(requestId))
      assert.lengthOf(own, 2)
      assert.include(own[0], "secret database detail")
      assert.include(own[1], '"status":500')
      assert.notInclude(own.join(), "token=private")
    }),
  )

  it.effect("keeps serving after an unexpected failure", () =>
    Effect.gen(function* () {
      yield* HttpClient.get("/unexpected")
      assert.strictEqual((yield* HttpClient.get("/declared")).status, 409)
    }),
  )

  it.effect("names the field when a request has the wrong shape", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.post("/typed", {
        body: HttpBody.jsonUnsafe({ quantity: "two" }),
      })
      assert.strictEqual(response.status, 400)
      const body = yield* response.json
      assert.propertyVal(body, "_tag", "InvalidRequest")
      assert.match(JSON.stringify(body), /"message":"payload\.quantity: /)
    }),
  )

  it.effect("answers an unsupported content type in the error format", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.post("/typed", {
        body: HttpBody.text("two", "text/plain"),
      })
      assert.strictEqual(response.status, 415)
      assert.propertyVal(yield* response.json, "_tag", "UnsupportedMediaType")
    }),
  )

  it.effect("treats a bad request as one even when a group forgets RequestErrors", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.post("/undeclared", {
        body: HttpBody.jsonUnsafe({ quantity: "two" }),
      })
      assert.strictEqual(response.status, 400)
      assert.propertyVal(yield* response.json, "_tag", "InvalidRequest")
    }),
  )

  it.effect("treats malformed JSON as a bad request", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.post("/typed", {
        body: HttpBody.text("{nope", "application/json"),
      })
      assert.strictEqual(response.status, 400)
      assert.propertyVal(yield* response.json, "_tag", "InvalidRequest")
    }),
  )
})

/** Asks a server whose database is on this port, and returns what it answered and logged. */
const healthWithDatabaseOn = (port: number) => {
  const lines: Array<string> = []
  const url = Redacted.make(`postgres://shop:hunter2@127.0.0.1:${port}/shop`)
  return Effect.gen(function* () {
    const ready = yield* HttpClient.get("/health/ready")
    const live = yield* HttpClient.get("/health/live")
    return { ready: ready.status, body: yield* ready.json, live: live.status, logs: lines.join() }
  }).pipe(Effect.provide(testServer(Routes.pipe(Layer.provide(postgres(url))), { logs: lines })))
}

/** A port that accepts connections and never says anything, or one that refuses them. */
const silentPort = (accepts: boolean) =>
  Effect.acquireRelease(
    Effect.callback<{ port: number; close: () => void }>((resume) => {
      const sockets = new Set<Socket>()
      const server = createServer((socket) => void sockets.add(socket))
      const close = () => {
        server.close()
        for (const socket of sockets) socket.destroy()
      }
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        const port = typeof address === "object" && address !== null ? address.port : 0
        if (!accepts) close()
        resume(Effect.succeed({ port, close }))
      })
    }),
    ({ close }) => Effect.sync(close),
  )

describe("without a database", () => {
  for (const [state, accepts] of [
    ["refuses connections", false],
    ["never answers", true],
  ] as const) {
    it.live(`is alive but not ready when the database ${state}`, () =>
      Effect.gen(function* () {
        const { port } = yield* silentPort(accepts)
        const { ready, body, live, logs: lines } = yield* healthWithDatabaseOn(port)
        assert.strictEqual(ready, 503)
        assert.deepStrictEqual(body, {
          _tag: "DatabaseUnavailable",
          message: "The database is not answering",
        })
        assert.strictEqual(live, 200)
        assert.include(lines, "The database didn't answer")
        assert.notInclude(lines, "hunter2")
      }),
    )
  }
})

describe("PUBLIC_DOCS", () => {
  const settings = {
    DATABASE_URL: "postgres://shop@db.example/shop",
    JWT_SECRET: "a".repeat(32),
  }
  const production = { ...settings, NODE_ENV: "production" }

  for (const [name, env] of [
    ["isn't set in production", production],
    ["isn't set in any other environment", { ...settings, NODE_ENV: "staging" }],
    ["is false", { ...production, PUBLIC_DOCS: "false" }],
  ] as const) {
    it.live(`hides the docs outside development when it ${name}`, () =>
      Effect.gen(function* () {
        for (const path of ["/docs", "/openapi.json"]) {
          const response = yield* HttpClient.get(path)
          assert.strictEqual(response.status, 404)
          assert.deepStrictEqual(yield* response.json, {
            _tag: "RouteNotFound",
            message: `No route for GET ${path}`,
          })
        }
        assert.strictEqual((yield* HttpClient.get("/health/live")).status, 200)
      }).pipe(Effect.provide(testServer(appRoutes, { env }))),
    )
  }

  for (const [name, env] of [
    ["outside development when it is true", { ...production, PUBLIC_DOCS: "true" }],
    ["in development even when it is false", { PUBLIC_DOCS: "false" }],
  ] as const) {
    it.live(`serves the docs ${name}`, () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* HttpClient.get("/docs")).status, 200)
        const openapi = yield* HttpClient.get("/openapi.json")
        assert.nestedProperty(yield* openapi.json, "paths./health/live")
      }).pipe(Effect.provide(testServer(appRoutes, { env }))),
    )
  }

  it.live("stops the server when it is invalid, and is named", () =>
    Effect.gen(function* () {
      const env = { ...production, UPLOAD_DIR: tmpdir(), PUBLIC_DOCS: "maybe" }
      const { succeeded, output } = yield* run("src/main.ts", env)
      assert.isFalse(succeeded)
      assert.include(output, "PUBLIC_DOCS")
    }),
  )
})

const allowedOrigin = (path: string, origin: string, corsOrigins?: string) =>
  HttpClient.get(path, { headers: { origin } }).pipe(
    Effect.map((response) => response.headers["access-control-allow-origin"]),
    Effect.provide(
      testServer(
        appRoutes,
        corsOrigins === undefined ? {} : { env: { CORS_ORIGINS: corsOrigins } },
      ),
    ),
  )

describe("CORS", () => {
  const configured = "https://shop.example,https://admin.example"

  it.live("allows no origin by default", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* allowedOrigin("/health/live", "https://shop.example"))
    }),
  )

  it.live("allows a configured origin, on errors too", () =>
    Effect.gen(function* () {
      const origin = "https://admin.example"
      assert.strictEqual(yield* allowedOrigin("/health/live", origin, configured), origin)
      assert.strictEqual(yield* allowedOrigin("/nope", origin, configured), origin)
    }),
  )

  it.live("doesn't allow any other origin", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* allowedOrigin("/health/live", "https://evil.example", configured))
      assert.isUndefined(
        yield* allowedOrigin("/health/live", "https://evil.example", "https://shop.example"),
      )
    }),
  )

  it.live("answers a preflight request", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.options("/health/live", {
        headers: {
          origin: "https://shop.example",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      })
      assert.strictEqual(response.status, 204)
      assert.strictEqual(response.headers["access-control-allow-origin"], "https://shop.example")
      assert.include(response.headers["access-control-allow-headers"], "authorization")
    }).pipe(Effect.provide(testServer(appRoutes, { env: { CORS_ORIGINS: configured } }))),
  )
})
