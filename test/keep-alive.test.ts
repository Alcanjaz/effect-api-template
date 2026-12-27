import { once } from "node:events"
import { Agent, type IncomingMessage, request } from "node:http"
import { tmpdir } from "node:os"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { start } from "./support.ts"

// The server connects to the database when it first needs it, and these requests never do.
const env = {
  DATABASE_URL: "postgres://shop@db.example/shop",
  JWT_SECRET: "0123456789abcdef0123456789abcdef",
  UPLOAD_DIR: tmpdir(),
}

describe("keep-alive", () => {
  it.live("keeps idle connections longer than a load balancer's usual 60 seconds", () =>
    Effect.gen(function* () {
      const server = yield* start(env)
      // Node announces its keepAliveTimeout, so the test doesn't have to wait for it.
      const response = yield* Effect.promise(() => fetch(`${server.url}/health/live`))
      const seconds = /timeout=(\d+)/.exec(response.headers.get("keep-alive") ?? "")?.[1]
      assert.isAbove(Number(seconds), 60)
    }),
  )

  it.live("finishes an open request when told to stop, then doesn't wait for its connection", () =>
    Effect.gen(function* () {
      const server = yield* start(env)
      const agent = yield* Effect.acquireRelease(
        Effect.sync(() => new Agent({ keepAlive: true })),
        (open) => Effect.sync(() => open.destroy()),
      )
      const signup = request(`${server.url}/auth/signup`, {
        method: "POST",
        agent,
        headers: { "content-type": "application/json", expect: "100-continue" },
      })
      signup.flushHeaders()
      // The server says this when it starts reading the body, so the request is open from here.
      yield* Effect.promise(() => once(signup, "continue"))
      yield* server.stop

      const answered: Promise<Array<IncomingMessage>> = once(signup, "response")
      signup.end(JSON.stringify({ email: "ada@example.com", password: "short" }))
      const [response] = yield* Effect.promise(() => answered)
      // A 400 about the password, so the server did read the half sent after the order to stop.
      assert.strictEqual(response?.statusCode, 400)
      assert.strictEqual(response?.headers.connection, "keep-alive")
      response?.resume()

      // It takes about a second. Waiting for the connection would take Effect's limit of 20.
      const exitCode = yield* Effect.timeout(server.exitCode, "10 seconds")
      // Effect's exit code for a program that was told to stop.
      assert.strictEqual(exitCode, 130)
    }),
  )
})
