import { stat } from "node:fs/promises"
import { assert, describe, it, layer } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Redacted } from "effect"
import { Base64Url } from "effect/encoding"
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { Api } from "../src/api.ts"
import { AccessTokens, UserId } from "../src/core/auth.ts"
import { JwtSecret } from "../src/core/config.ts"
import {
  clientLoginLimit,
  clientNetwork,
  loginLimit,
  signupLimit,
} from "../src/modules/users/limits.ts"
import { grantAdmin } from "../src/modules/users/users.ts"
import { Routes } from "../src/server.ts"
import { errorTag, testDatabase, testServer } from "./support.ts"

const JWT_SECRET = "0123456789abcdef0123456789abcdef"
const password = Redacted.make("correct horse")

/** The API with its database, which the tests can also query. */
const server = (logs: Array<string> = [], env: Record<string, string> = {}) =>
  testServer(Routes, { env: { JWT_SECRET, ...env }, logs }).pipe(Layer.provideMerge(testDatabase))

const anyone = HttpApiClient.make(Api)

const withToken = (token: Redacted.Redacted | string) =>
  HttpApiClient.make(Api, {
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
  })

const signUp = (email: string) =>
  Effect.flatMap(anyone, ({ auth }) => auth.signup({ payload: { email, password } }))

const logIn = (email: string, tried = password) =>
  Effect.flatMap(anyone, ({ auth }) => auth.login({ payload: { email, password: tried } }))

/** A new account, and a client logged in to it. */
const join = Effect.fnUntraced(function* (email: string) {
  const user = yield* signUp(email)
  const { accessToken } = yield* logIn(email)
  return { user, accessToken, client: yield* withToken(accessToken) }
})

/** Sends JSON the typed client would refuse to. */
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.post(path, { body: HttpBody.jsonUnsafe(body), headers })
    return { status: response.status, text: yield* response.text }
  })

const getMe = (headers: Record<string, string>) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get("/users/me", { headers })
    return { status: response.status, body: yield* response.json }
  })

const unauthorized = {
  status: 401,
  body: { _tag: "Unauthorized", message: "A valid access token is required" },
}

layer(server())("accounts", (it) => {
  it.effect("can be created, used and deleted", () =>
    Effect.gen(function* () {
      const { user, client } = yield* join("ada@example.com")
      assert.strictEqual(user.email, "ada@example.com")
      assert.strictEqual(user.role, "user")
      assert.deepStrictEqual(yield* client.users.me(), user)

      yield* client.users.deleteMe()
      assert.strictEqual(yield* errorTag(client.users.me()), "Unauthorized")
      assert.strictEqual(yield* errorTag(logIn("ada@example.com")), "InvalidCredentials")
    }),
  )

  it.effect("answer with the documented statuses", () =>
    Effect.gen(function* () {
      const body = { email: "status@example.com", password: "correct horse" }
      const created = yield* post("/auth/signup", body)
      assert.strictEqual(created.status, 201)
      assert.hasAllKeys(JSON.parse(created.text), ["id", "email", "role", "createdAt"])
      assert.strictEqual((yield* post("/auth/signup", body)).status, 409)

      const { status, text } = yield* post("/auth/login", body)
      assert.strictEqual(status, 200)
      const headers = { authorization: `Bearer ${JSON.parse(text).accessToken}` }
      assert.strictEqual((yield* getMe(headers)).status, 200)
      assert.strictEqual((yield* HttpClient.del("/users/me", { headers })).status, 204)
    }),
  )

  it.effect("are one per email, whatever its letter case", () =>
    Effect.gen(function* () {
      const user = yield* signUp("Bob@Example.com")
      assert.strictEqual(user.email, "bob@example.com")
      assert.strictEqual(yield* errorTag(signUp("bOB@example.COM")), "EmailTaken")
      yield* logIn("BOB@example.com")
    }),
  )

  it.effect("are one per email when the requests arrive together", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        ["cleo@example.com", "Cleo@example.com", "CLEO@example.com", "cleo@Example.com"],
        (email) =>
          signUp(email).pipe(
            Effect.as("created"),
            Effect.catch(({ _tag }) => Effect.succeed(_tag)),
          ),
        { concurrency: "unbounded" },
      )
      assert.sameMembers(results, ["created", "EmailTaken", "EmailTaken", "EmailTaken"])
    }),
  )

  it.effect("are never admins at signup", () =>
    Effect.gen(function* () {
      const body = { email: "eve@example.com", password: "correct horse", role: "admin" }
      const { text } = yield* post("/auth/signup", body)
      assert.propertyVal(JSON.parse(text), "role", "user")
    }),
  )

  it.effect("need an email and a password of 8 to 128 characters", () =>
    Effect.gen(function* () {
      const email = "new@example.com"
      for (const [body, field] of [
        [{ email, password: "hunter2" }, "password"],
        [{ email, password: "hunter2".repeat(19) }, "password"],
        [{ email, password: 12345678 }, "password"],
        [{ email }, "password"],
        [{ email: "new", password: "correct horse" }, "email"],
        [{ email: "new\0@example.com", password: "correct horse" }, "email"],
        [{ email: `${"a".repeat(250)}@example.com`, password: "correct horse" }, "email"],
      ] as const) {
        const { status, text } = yield* post("/auth/signup", body)
        assert.strictEqual(status, 400)
        assert.include(text, `payload.${field}`)
        for (const secret of ["hunter2", "12345678", "correct horse"]) {
          assert.notInclude(text, secret)
        }
      }
    }),
  )

  it.effect("don't have their password repeated when the JSON is broken", () =>
    Effect.gen(function* () {
      const response = yield* HttpClient.post("/auth/login", {
        body: HttpBody.text(`{"password":hunter2}`, "application/json"),
      })
      assert.strictEqual(response.status, 400)
      assert.notInclude(yield* response.text, "hunter2")
    }),
  )

  it.effect("accept a password typed as different bytes", () =>
    Effect.gen(function* () {
      const payload = { email: "zoe@example.com", password: Redacted.make("zo\u00eb and zo\u00eb") }
      yield* Effect.flatMap(anyone, ({ auth }) => auth.signup({ payload }))
      yield* logIn("zoe@example.com", Redacted.make("zoe\u0308 and zoe\u0308"))
    }),
  )
})

const attempt = (tried: string, headers = {}) =>
  post("/auth/login", { email: "limited@example.com", password: tried }, headers)

layer(server())("logging in", (it) => {
  it.effect("fails the same way for an unknown email and a wrong password", () =>
    Effect.gen(function* () {
      yield* signUp("ada@example.com")
      const wrong = yield* post("/auth/login", { email: "ada@example.com", password: "wrong" })
      const unknown = yield* post("/auth/login", { email: "bob@example.com", password: "wrong" })
      assert.strictEqual(wrong.status, 401)
      assert.deepStrictEqual(unknown, wrong)

      const empty = yield* post("/auth/login", { email: "ada@example.com", password: "" })
      assert.deepStrictEqual(empty, wrong)
    }),
  )

  // A login that skips the hashing takes a few milliseconds instead of dozens. The fastest of
  // three tries, compared loosely, keeps a busy machine from failing this.
  it.effect("takes the hashing time for an unknown email too", () =>
    Effect.gen(function* () {
      yield* signUp("timed@example.com")
      const fastest = Effect.fnUntraced(function* (email: string) {
        const times: Array<number> = []
        for (let i = 0; i < 3; i++) {
          const start = performance.now()
          yield* post("/auth/login", { email, password: "wrong" })
          times.push(performance.now() - start)
        }
        return Math.min(...times)
      })
      const known = yield* fastest("timed@example.com")
      assert.isAbove(yield* fastest("nobody@example.com"), known / 3)
    }),
  )

  // The server runs in this process, so this read waits for the same threads as its own.
  it.effect("leaves room for reading files while many passwords are hashed", () =>
    Effect.gen(function* () {
      const answered: Array<string> = []
      const first = yield* Deferred.make<void>()
      const logins = yield* Effect.forEach(
        Array.from({ length: 30 }, (_, i) => `busy${i}@example.com`),
        Effect.fnUntraced(function* (email) {
          yield* post("/auth/login", { email, password: "wrong" })
          answered.push(email)
          yield* Deferred.succeed(first, undefined)
        }),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild)
      yield* Deferred.await(first)
      yield* Effect.promise(() => stat("."))
      assert.isBelow(answered.length, 15)
      yield* Fiber.join(logins)
    }),
  )

  it.effect("is limited per email and client, and works again after the window", () =>
    Effect.gen(function* () {
      yield* signUp("limited@example.com")
      yield* signUp("other@example.com")
      for (let i = 0; i < loginLimit; i++) {
        assert.strictEqual((yield* attempt("wrong")).status, 401)
      }
      const refused = yield* attempt("correct horse")
      assert.strictEqual(refused.status, 429)
      assert.deepStrictEqual(JSON.parse(refused.text), {
        _tag: "TooManyLogins",
        message: "Too many logins. Try again in 15 min",
      })
      const forged = { "x-forwarded-for": "192.0.2.7", forwarded: "for=192.0.2.7" }
      assert.strictEqual((yield* attempt("correct horse", forged)).status, 429)
      assert.strictEqual(yield* errorTag(logIn("LIMITED@example.com")), "TooManyLogins")
      yield* logIn("other@example.com")

      yield* TestClock.adjust("14 minutes")
      assert.strictEqual((yield* attempt("correct horse")).status, 429)
      yield* TestClock.adjust("1 minute")
      assert.strictEqual((yield* attempt("correct horse")).status, 200)
    }),
  )
})

/** The status of a wrong login, sent with an X-Forwarded-For header. */
const loginFrom = (forwardedFor: string, email: string) =>
  Effect.map(
    post("/auth/login", { email, password: "wrong" }, { "x-forwarded-for": forwardedFor }),
    ({ status }) => status,
  )

const signupFrom = (forwardedFor: string, email: string) =>
  Effect.map(
    post("/auth/signup", { email, password: "correct horse" }, { "x-forwarded-for": forwardedFor }),
    ({ status }) => status,
  )

layer(server())("one client", (it) => {
  it.effect("can only make so many accounts, and more after the window", () =>
    Effect.gen(function* () {
      // One that is taken counts too, or signing up would be a free way to look for accounts.
      yield* signUp("taken@example.com")
      for (let i = 1; i < signupLimit; i++) {
        assert.strictEqual(yield* errorTag(signUp("taken@example.com")), "EmailTaken")
      }
      const refused = yield* post("/auth/signup", {
        email: "late@example.com",
        password: "correct horse",
      })
      assert.strictEqual(refused.status, 429)
      assert.deepStrictEqual(JSON.parse(refused.text), {
        _tag: "TooManySignups",
        message: "Too many signups. Try again in 60 min",
      })
      // No proxy is trusted here, so the header changes nothing.
      assert.strictEqual(yield* signupFrom("192.0.2.7", "late@example.com"), 429)
      yield* logIn("taken@example.com")

      yield* TestClock.adjust("1 hour")
      yield* signUp("late@example.com")
    }),
  )

  it.effect("can only try so many logins, whatever the email", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour")
      const statuses = yield* Effect.forEach(
        Array.from({ length: clientLoginLimit + 5 }, (_, i) => `guess${i}@example.com`),
        (email) => loginFrom("192.0.2.7", email),
        { concurrency: 10 },
      )
      assert.lengthOf(
        statuses.filter((status) => status === 401),
        clientLoginLimit,
      )
      assert.lengthOf(
        statuses.filter((status) => status === 429),
        5,
      )
    }),
  )
})

// The tests connect from this machine, which here plays the part of the proxy.
const behindProxy = { TRUSTED_PROXIES: "127.0.0.0/8,::1/128,10.0.0.0/8" }

layer(server([], behindProxy))("clients behind a trusted proxy", (it) => {
  it.effect("have a count of logins each", () =>
    Effect.gen(function* () {
      const email = "ada@example.com"
      for (let i = 0; i < loginLimit; i++) {
        assert.strictEqual(yield* loginFrom("192.0.2.1", email), 401)
      }
      assert.strictEqual(yield* loginFrom("192.0.2.1", email), 429)
      assert.strictEqual(yield* loginFrom("192.0.2.2", email), 401)
      // What a client adds comes before what the proxies add, and is not believed.
      assert.strictEqual(yield* loginFrom("198.51.100.9, 192.0.2.1", email), 429)
      assert.strictEqual(yield* loginFrom("198.51.100.9, 192.0.2.1, 10.0.0.3", email), 429)
    }),
  )

  it.effect("have a count of signups each", () =>
    Effect.gen(function* () {
      const email = "bob@example.com"
      assert.strictEqual(yield* signupFrom("192.0.2.1", email), 201)
      for (let i = 1; i < signupLimit; i++) {
        assert.strictEqual(yield* signupFrom("192.0.2.1", email), 409)
      }
      assert.strictEqual(yield* signupFrom("192.0.2.1", email), 429)
      assert.strictEqual(yield* signupFrom("192.0.2.2", email), 409)
    }),
  )
})

describe("the client a login counts for", () => {
  it("is an IPv4 address, or the network of an IPv6 one", () => {
    assert.strictEqual(clientNetwork("192.0.2.1"), "192.0.2.1")
    assert.strictEqual(clientNetwork("::ffff:192.0.2.1"), "::ffff:192.0.2.1")
    assert.strictEqual(clientNetwork("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2")
    assert.strictEqual(clientNetwork("2001:db8:1:2::9"), "2001:db8:1:2")
    assert.strictEqual(clientNetwork("2001:db8::9"), "2001:db8:0:0")
    assert.strictEqual(clientNetwork("2001::3:4:5:6:7:8"), "2001:0:3:4")
    assert.strictEqual(clientNetwork("::1"), "0:0:0:0")
  })
})

/** Signs tokens like the server does, with any secret. */
const tokenFor = (id: UserId, secret: string) =>
  Effect.flatMap(AccessTokens, ({ issue }) => issue(id)).pipe(
    Effect.provide(
      AccessTokens.layer.pipe(Layer.provide(Layer.succeed(JwtSecret, Redacted.make(secret)))),
      { local: true },
    ),
    Effect.map(Redacted.value),
  )

const encodeJson = (value: unknown) => Base64Url.encode(JSON.stringify(value))

layer(server())("access tokens", (it) => {
  it.effect("carry only the user id and their times, one hour apart", () =>
    Effect.gen(function* () {
      const { user, accessToken } = yield* join("claims@example.com")
      const [, payload = ""] = Redacted.value(accessToken).split(".")
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString())
      assert.hasAllKeys(claims, ["sub", "iat", "exp"])
      assert.strictEqual(claims.sub, user.id)
      assert.strictEqual(claims.exp - claims.iat, 3600)
    }),
  )

  it.effect("are refused when missing, malformed, wrongly signed or unsigned", () =>
    Effect.gen(function* () {
      const { user } = yield* join("ada@example.com")
      const valid = yield* tokenFor(user.id, JWT_SECRET)
      assert.strictEqual((yield* getMe({ authorization: `Bearer ${valid}` })).status, 200)

      const [header, payload, signature = ""] = valid.split(".")
      const unsigned = `${encodeJson({ alg: "none", typ: "JWT" })}.${payload}.`
      for (const headers of [
        {},
        { authorization: "Bearer" },
        { authorization: "Bearer nonsense" },
        { authorization: `Basic ${valid}` },
        { authorization: valid },
        { authorization: `Bearer ${yield* tokenFor(user.id, JWT_SECRET.toUpperCase())}` },
        { authorization: `Bearer ${unsigned}` },
        {
          authorization: `Bearer ${header}.${payload}.${signature.split("").toReversed().join("")}`,
        },
        { authorization: `Bearer ${header}.${encodeJson({ sub: user.id })}.${signature}` },
      ]) {
        assert.deepStrictEqual(yield* getMe(headers), unauthorized)
      }
    }),
  )

  it.effect("stop working after an hour", () =>
    Effect.gen(function* () {
      const { client } = yield* join("expiring@example.com")
      yield* TestClock.adjust("59 minutes")
      yield* client.users.me()
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(yield* errorTag(client.users.me()), "Unauthorized")
    }),
  )

  it.effect("are checked before the rest of the request", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* HttpClient.del("/users/not-an-id")).status, 401)
    }),
  )

  it.effect("are described in the docs", () =>
    Effect.gen(function* () {
      const openapi = yield* Effect.flatMap(HttpClient.get("/openapi.json"), (r) => r.json)
      assert.nestedProperty(openapi, "components.securitySchemes.bearer")
      assert.deepNestedPropertyVal(openapi, "paths./users/me.get.security", [{ bearer: [] }])
    }),
  )
})

layer(server())("admins", (it) => {
  it.effect("are the only ones who can delete someone else's account", () =>
    Effect.gen(function* () {
      const ada = yield* join("ada@example.com")
      const bob = yield* join("bob@example.com")
      const params = { id: bob.user.id }

      assert.strictEqual(yield* errorTag(ada.client.users.delete({ params })), "Forbidden")
      yield* bob.client.users.me()

      // Ada's token is the same one, so only the stored role can have changed the answer.
      assert.isTrue(yield* grantAdmin("ada@example.com"))
      assert.propertyVal(yield* ada.client.users.me(), "role", "admin")
      yield* ada.client.users.delete({ params })
      assert.strictEqual(yield* errorTag(bob.client.users.me()), "Unauthorized")
      assert.strictEqual(yield* errorTag(ada.client.users.delete({ params })), "UserNotFound")

      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE users SET role = 'user' WHERE email = 'ada@example.com'`
      assert.strictEqual(yield* errorTag(ada.client.users.delete({ params })), "Forbidden")
    }),
  )

  it.effect("get a 400 for an id that isn't one", () =>
    Effect.gen(function* () {
      const { accessToken } = yield* join("cleo@example.com")
      yield* grantAdmin("cleo@example.com")
      const response = yield* HttpClient.del("/users/not-an-id", {
        headers: { authorization: `Bearer ${Redacted.value(accessToken)}` },
      })
      assert.strictEqual(response.status, 400)
      assert.propertyVal(yield* response.json, "_tag", "InvalidRequest")
    }),
  )

  it.effect("are only made from accounts that exist", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* grantAdmin("nobody@example.com"))
    }),
  )
})

describe("the log", () => {
  const logs: Array<string> = []

  it.live("never holds a password, hash or token, even when saving a user fails", () =>
    Effect.gen(function* () {
      const { accessToken, client } = yield* join("ada@example.com")
      yield* client.users.me()
      yield* errorTag(signUp("ada@example.com"))
      yield* errorTag(logIn("ada@example.com", Redacted.make("wrong horse")))
      yield* getMe({ authorization: `Bearer ${Redacted.value(accessToken)}x` })

      // Postgres describes the whole refused row in its error, hash included.
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE users ADD CONSTRAINT refuse_all CHECK (false) NOT VALID`
      const failed = yield* post("/auth/signup", {
        email: "bob@example.com",
        password: "correct horse",
      })
      assert.strictEqual(failed.status, 500)
      assert.deepStrictEqual(JSON.parse(failed.text), {
        _tag: "InternalError",
        message: "Something went wrong",
      })

      const everything = logs.join("\n")
      assert.include(everything, "Unexpected failure")
      assert.include(everything, "refuse_all")
      for (const secret of ["horse", "argon2", Redacted.value(accessToken), JWT_SECRET]) {
        assert.notInclude(everything, secret)
      }
    }).pipe(Effect.provide(server(logs))),
  )
})
