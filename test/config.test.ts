import { assert, describe, it } from "@effect/vitest"
import { inspect } from "node:util"
import { Effect, Option, Redacted } from "effect"
import { AppConfig } from "../src/core/config.ts"
import { testConfig } from "./support.ts"

const read = (env: Record<string, string>) => AppConfig.pipe(Effect.provide(testConfig(env)))

const failure = (env: Record<string, string>) =>
  Effect.map(Effect.flip(read(env)), (error) => String(error))

describe("config", () => {
  it.effect("has defaults that work without any setup", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        { ...(yield* read({})) },
        {
          port: 3000,
          corsOrigins: [],
          development: true,
          production: false,
          databaseUrl: Option.none(),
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
      const { databaseUrl } = yield* read({ NODE_ENV: "production", DATABASE_URL: url })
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
        "postgres://shop:hunter2%@db.example/shop",
        "postgres://shop:hunter2@db.example/shop?sslmode=yes",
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
})
