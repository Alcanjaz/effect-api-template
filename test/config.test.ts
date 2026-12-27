import { assert, describe, it } from "@effect/vitest"
import { rootCertificates } from "node:tls"
import { inspect } from "node:util"
import { Duration, Effect, Option, Redacted } from "effect"
import { AppConfig, JwtSecret } from "../src/core/config.ts"
import { testConfig } from "./support.ts"

const read = (env: Record<string, string>) => AppConfig.pipe(Effect.provide(testConfig(env)))

const failure = (env: Record<string, string>) =>
  Effect.map(Effect.flip(read(env)), (error) => String(error))

const longSecret = "0123456789abcdef0123456789abcdef"

const readSecret = (env: Record<string, string>) =>
  Effect.map(JwtSecret.pipe(Effect.provide(testConfig(env))), Redacted.value)

describe("config", () => {
  it.effect("has defaults that work without any setup", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        { ...(yield* read({})) },
        {
          port: 3000,
          corsOrigins: [],
          trustedProxies: [],
          development: true,
          production: false,
          databaseUrl: Option.none(),
          databaseCa: Option.none(),
          databasePoolSize: 10,
          databaseAcquireTimeout: Duration.seconds(5),
          databaseQueryTimeout: Duration.seconds(30),
        },
      )
    }),
  )

  it.effect("names the setting that is invalid", () =>
    Effect.gen(function* () {
      assert.include(yield* failure({ PORT: "abc" }), "PORT")
      assert.include(yield* failure({ PORT: "70000" }), "PORT")
      assert.include(yield* failure({ CORS_ORIGINS: "https://a.example/path" }), "CORS_ORIGINS")
      assert.include(yield* failure({ CORS_ORIGINS: "*" }), "CORS_ORIGINS")
      for (const TRUSTED_PROXIES of ["10.0.0.1", "10.0.0.0/33", "10.0.0.0/8,proxy", "*"]) {
        assert.include(yield* failure({ TRUSTED_PROXIES }), "TRUSTED_PROXIES")
      }
    }),
  )

  it.effect("requires a database everywhere but in development", () =>
    Effect.gen(function* () {
      assert.include(yield* failure({ NODE_ENV: "production" }), "DATABASE_URL")
      assert.include(yield* failure({ NODE_ENV: "staging" }), "DATABASE_URL")
      assert.include(yield* failure({ NODE_ENV: "production", DATABASE_URL: "" }), "DATABASE_URL")
    }),
  )

  it.effect("accepts a Postgres URL", () =>
    Effect.gen(function* () {
      const url = "postgresql://shop:p%40ss@db.example:5432/shop?sslmode=require"
      const { databaseUrl } = yield* read({
        NODE_ENV: "production",
        DATABASE_URL: url,
        JWT_SECRET: longSecret,
      })
      assert.deepStrictEqual(Option.map(databaseUrl, Redacted.value), Option.some(url))
      assert.notInclude(inspect(databaseUrl), "p%40ss")
    }),
  )

  it.effect("names an invalid DATABASE_URL without showing it", () =>
    Effect.forEach(
      [
        "hunter2",
        "mysql://shop:hunter2@db.example/shop",
        "postgres://shop:hunter2@db.example:port/shop",
      ],
      (url) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(read({ DATABASE_URL: url }))
          assert.include(String(error), "DATABASE_URL")
          assert.include(String(error), "postgres://user:password@host:5432/name")
          const everything = inspect(error, { depth: null, showHidden: true }) + String(error)
          assert.notInclude(everything, "hunter2")
          assert.notInclude(JSON.stringify(error), "hunter2")
        }),
    ),
  )

  it.effect("refuses an sslmode that may fall back to plain text, without showing the URL", () =>
    Effect.forEach(
      ["sslmode=prefer", "sslmode=allow", "sslmode=prefer&sslmode=require"].flatMap((query) =>
        ["development", "production"].map((NODE_ENV) => ({ query, NODE_ENV })),
      ),
      ({ query, NODE_ENV }) =>
        Effect.gen(function* () {
          const DATABASE_URL = `postgres://shop:hunter2@db.example/shop?${query}`
          const error = yield* Effect.flip(read({ NODE_ENV, DATABASE_URL }))
          assert.include(String(error), "DATABASE_URL")
          assert.include(String(error), "sslmode=disable")
          const everything = inspect(error, { depth: null, showHidden: true }) + String(error)
          assert.notInclude(everything, "hunter2")
        }),
    ),
  )

  it.effect("accepts certificates in DATABASE_CA, and names it when one can't be read", () =>
    Effect.gen(function* () {
      const [first = "", second = ""] = rootCertificates
      for (const DATABASE_CA of [first, `${first}\n${second}\n`, first.replaceAll("\n", "\r\n")]) {
        const { databaseCa } = yield* read({ DATABASE_CA })
        assert.deepStrictEqual(Option.map(databaseCa, Redacted.value), Option.some(DATABASE_CA))
      }
      const broken = "-----BEGIN CERTIFICATE-----\nhunter2\n-----END CERTIFICATE-----"
      for (const DATABASE_CA of [
        "hunter2",
        broken,
        `${first}\n${broken}`,
        first.replaceAll("\n", "\\n"),
        "-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY-----",
      ]) {
        const error = yield* Effect.flip(read({ DATABASE_CA }))
        assert.include(String(error), "DATABASE_CA")
        const everything = inspect(error, { depth: null, showHidden: true }) + String(error)
        assert.notInclude(everything, "hunter2")
      }
    }),
  )

  it.effect("reads the database limits, and names one that is invalid", () =>
    Effect.gen(function* () {
      const settings = yield* read({
        DATABASE_POOL_SIZE: "1",
        DATABASE_ACQUIRE_TIMEOUT: "500 millis",
        DATABASE_QUERY_TIMEOUT: "2 minutes",
      })
      assert.strictEqual(settings.databasePoolSize, 1)
      assert.strictEqual(Duration.toMillis(settings.databaseAcquireTimeout), 500)
      assert.strictEqual(Duration.toMillis(settings.databaseQueryTimeout), 120_000)

      for (const DATABASE_POOL_SIZE of ["0", "-1", "1.5", "ten"]) {
        assert.include(yield* failure({ DATABASE_POOL_SIZE }), "DATABASE_POOL_SIZE")
      }
      for (const setting of ["DATABASE_ACQUIRE_TIMEOUT", "DATABASE_QUERY_TIMEOUT"]) {
        for (const value of ["30", "5s", "0 seconds", "100 micros", "-1 seconds", "25 days"]) {
          const message = yield* failure({ [setting]: value })
          assert.include(message, setting)
          assert.include(message, "such as 5 seconds")
        }
        assert.include(yield* failure({ [setting]: "Infinity" }), setting)
      }
    }),
  )

  it.effect("generates a different JWT_SECRET for each development run", () =>
    Effect.gen(function* () {
      const [first, second] = [yield* readSecret({}), yield* readSecret({})]
      assert.isAtLeast(first.length, 32)
      assert.notStrictEqual(first, second)
      assert.strictEqual(yield* readSecret({ JWT_SECRET: longSecret }), longSecret)
    }),
  )

  it.effect("measures JWT_SECRET in bytes", () =>
    Effect.gen(function* () {
      const twoBytesEach = "é".repeat(16)
      assert.strictEqual(yield* readSecret({ JWT_SECRET: twoBytesEach }), twoBytesEach)
    }),
  )

  it.effect("names a short JWT_SECRET without showing it, in development too", () =>
    Effect.forEach(["development", "production"], (NODE_ENV) =>
      Effect.gen(function* () {
        const env = { NODE_ENV, DATABASE_URL: "postgres://db.example/shop" }
        const secret = "hunter2".padEnd(31, "!")
        const error = yield* Effect.flip(readSecret({ ...env, JWT_SECRET: secret }))
        assert.include(String(error), "JWT_SECRET")
        assert.include(String(error), "at least 32 bytes")
        const everything = inspect(error, { depth: null, showHidden: true }) + JSON.stringify(error)
        assert.notInclude(everything, "hunter2")
      }),
    ),
  )
})
