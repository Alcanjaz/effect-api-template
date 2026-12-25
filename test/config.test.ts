import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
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
          production: false,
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
})
