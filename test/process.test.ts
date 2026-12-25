import { execFile } from "node:child_process"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { temporaryDatabase, testServerUrl } from "./support.ts"

/** Runs one of our programs until it exits. */
const run = (file: string, env: Record<string, string>) =>
  Effect.callback<{ readonly succeeded: boolean; readonly output: string }>((resume) => {
    const child = execFile(
      process.execPath,
      [file],
      { env: { PATH: process.env["PATH"], NODE_ENV: "production", ...env } },
      (error, stdout, stderr) =>
        resume(Effect.succeed({ succeeded: error === null, output: stdout + stderr })),
    )
    return Effect.sync(() => child.kill())
  })

describe("starting in production", () => {
  for (const file of ["src/main.ts", "src/migrate.ts"]) {
    it.live(`${file} stops without DATABASE_URL, and names it`, () =>
      Effect.gen(function* () {
        const { succeeded, output } = yield* run(file, {})
        assert.isFalse(succeeded)
        assert.include(output, "DATABASE_URL")
      }),
    )

    // The first is refused by core/config.ts, the second by the driver.
    for (const host of ["db.example:port", "db.example:0"]) {
      it.live(`${file} stops on a URL with ${host}, naming the setting but not its value`, () =>
        Effect.gen(function* () {
          const { succeeded, output } = yield* run(file, {
            DATABASE_URL: `postgres://shop:hunter2@${host}/shop`,
          })
          assert.isFalse(succeeded)
          assert.include(output, "DATABASE_URL")
          assert.notInclude(output, "hunter2")
        }),
      )
    }
  }
})

describe("pnpm db:migrate", () => {
  it.live("fails without showing the password when the database can't be reached", () =>
    Effect.gen(function* () {
      const { succeeded, output } = yield* run("src/migrate.ts", {
        DATABASE_URL: "postgres://shop:hunter2@127.0.0.1:1/shop",
      })
      assert.isFalse(succeeded)
      assert.include(output, "Failed to connect")
      assert.notInclude(output, "hunter2")
    }),
  )

  // It needs a server to connect to, so this one runs in the Postgres job only.
  it.live.skipIf(testServerUrl === undefined)("migrates Postgres, then changes nothing", () =>
    Effect.gen(function* () {
      const env = { DATABASE_URL: yield* temporaryDatabase(testServerUrl ?? "") }
      const first = yield* run("src/migrate.ts", env)
      assert.include(first.output, "Applied 1 users")
      const second = yield* run("src/migrate.ts", env)
      assert.isTrue(second.succeeded)
      assert.include(second.output, "The database is up to date")
    }),
  )
})
