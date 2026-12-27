import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Redacted, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { DatabaseLive, pglite, postgres, withMigrations } from "../src/core/database.ts"
import { run, temporaryDatabase, testConfig, testServerUrl } from "./support.ts"

const JWT_SECRET = "0123456789abcdef0123456789abcdef"

describe("starting in production", () => {
  // Only the server signs tokens, so only it asks for the secret.
  for (const { file, args, env } of [
    { file: "src/main.ts", args: [], env: { JWT_SECRET } },
    { file: "src/migrate.ts", args: [], env: {} },
    { file: "src/admin-grant.ts", args: ["ada@example.com"], env: {} },
  ]) {
    it.live(`${file} stops without DATABASE_URL, and names it`, () =>
      Effect.gen(function* () {
        const { succeeded, output } = yield* run(file, env, { args })
        assert.isFalse(succeeded)
        assert.include(output, "DATABASE_URL")
      }),
    )

    // The first is refused by core/config.ts, the second by the driver.
    for (const host of ["db.example:port", "db.example:0"]) {
      it.live(`${file} stops on a URL with ${host}, naming the setting but not its value`, () =>
        Effect.gen(function* () {
          const DATABASE_URL = `postgres://shop:hunter2@${host}/shop`
          const { succeeded, output } = yield* run(file, { ...env, DATABASE_URL }, { args })
          assert.isFalse(succeeded)
          assert.include(output, "DATABASE_URL")
          assert.notInclude(output, "hunter2")
        }),
      )
    }

    for (const { setting, value } of [
      { setting: "DATABASE_URL", value: "postgres://shop:hunter2@db.example/shop?sslmode=prefer" },
      { setting: "DATABASE_URL", value: "postgres://shop:hunter2@db.example/shop?sslmode=allow" },
      { setting: "DATABASE_CA", value: "hunter2" },
      { setting: "DATABASE_POOL_SIZE", value: "0" },
      { setting: "DATABASE_ACQUIRE_TIMEOUT", value: "0 seconds" },
      { setting: "DATABASE_QUERY_TIMEOUT", value: "30" },
    ]) {
      const problem = value.split("?")[1] ?? "an invalid value"
      it.live(`${file} stops on ${setting} with ${problem}, naming the setting`, () =>
        Effect.gen(function* () {
          const settings = { DATABASE_URL: "postgres://db.example/shop", ...env, [setting]: value }
          const { succeeded, output } = yield* run(file, settings, { args })
          assert.isFalse(succeeded)
          assert.include(output, setting)
          assert.notInclude(output, "hunter2")
        }),
      )
    }
  }

  for (const [problem, env] of [
    ["without JWT_SECRET", {}],
    ["with a short JWT_SECRET", { JWT_SECRET: "hunter2" }],
  ] as const) {
    it.live(`the server stops ${problem}, and names it`, () =>
      Effect.gen(function* () {
        const { succeeded, output } = yield* run("src/main.ts", {
          DATABASE_URL: "postgres://db.example/shop",
          ...env,
        })
        assert.isFalse(succeeded)
        assert.include(output, "JWT_SECRET")
        assert.notInclude(output, "hunter2")
      }),
    )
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

/**
 * Runs `migrating` while another connection is creating the same table. The first migration has
 * to wait for that one, and only gets to go on once it has waited for more than a second.
 */
const whileSlow = <A, E, R>(url: string, migrating: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const waiting = sql`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query LIKE '%CREATE TABLE users%' AND now() - query_start > interval '1 second'
    `.pipe(
      Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (rows) => rows.length > 0 }),
    )
    const holding = yield* Effect.scoped(
      Effect.gen(function* () {
        const other = yield* sql.reserve
        yield* other.executeUnprepared("BEGIN", [], undefined)
        yield* other.executeUnprepared("CREATE TABLE users (id int)", [], undefined)
        const fiber = yield* Effect.forkDetach(migrating)
        // If the migration ends early, it failed, and there is nothing left to wait for.
        yield* Effect.raceFirst(waiting, Fiber.await(fiber))
        yield* other.executeUnprepared("ROLLBACK", [], undefined)
        return fiber
      }),
    )
    return yield* Fiber.join(holding)
  }).pipe(Effect.provide(postgres(Redacted.make(url)), { local: true }))

describe("a migration that takes longer than DATABASE_QUERY_TIMEOUT", () => {
  const DATABASE_QUERY_TIMEOUT = "300 millis"

  it.live.skipIf(testServerUrl === undefined)("finishes with pnpm db:migrate", () =>
    Effect.gen(function* () {
      const DATABASE_URL = yield* temporaryDatabase(testServerUrl ?? "")
      const migrating = run("src/migrate.ts", { DATABASE_URL, DATABASE_QUERY_TIMEOUT })
      const { succeeded, output } = yield* whileSlow(DATABASE_URL, migrating)
      assert.isTrue(succeeded, output)
      assert.include(output, "Applied 1 users")
    }),
  )

  it.live.skipIf(testServerUrl === undefined)("finishes when a development server starts", () =>
    Effect.gen(function* () {
      const DATABASE_URL = yield* temporaryDatabase(testServerUrl ?? "")
      const database = DatabaseLive.pipe(
        Layer.provide(testConfig({ DATABASE_URL, DATABASE_QUERY_TIMEOUT })),
      )
      const migrating = Effect.provide(roles, database, { local: true })
      assert.deepStrictEqual(yield* whileSlow(DATABASE_URL, migrating), [])
    }),
  )
})

const signUp = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql`INSERT INTO users (email, password_hash) VALUES ('ada@example.com', 'hash')`,
)

const roles = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ role: string }>`SELECT role FROM users`,
).pipe(Effect.map((rows) => rows.map(({ role }) => role)))

const temporaryFolder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "grant-"))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true })),
)

const grant = (cwd: string, ...args: ReadonlyArray<string>) =>
  run("src/admin-grant.ts", { NODE_ENV: "development" }, { args, cwd })

describe("pnpm admin:grant", () => {
  it.live("makes a user of the development database an admin, once nothing else uses it", () =>
    Effect.gen(function* () {
      const cwd = yield* temporaryFolder
      const database = withMigrations(pglite(join(cwd, ".pglite")))

      const whileOpen = yield* Effect.andThen(signUp, grant(cwd, "ada@example.com")).pipe(
        Effect.provide(database),
      )
      assert.isFalse(whileOpen.succeeded)
      assert.include(whileOpen.output, "Another program is using the database")

      const unknown = yield* grant(cwd, "bob@example.com")
      assert.isFalse(unknown.succeeded)
      assert.include(unknown.output, "No user has the email bob@example.com")
      assert.deepStrictEqual(yield* Effect.provide(roles, database, { local: true }), ["user"])

      const granted = yield* grant(cwd, "Ada@Example.com")
      assert.isTrue(granted.succeeded, granted.output)
      assert.include(granted.output, "ada@example.com is now an admin in the development database")
      assert.deepStrictEqual(yield* Effect.provide(roles, database, { local: true }), ["admin"])
    }),
  )

  it.live("doesn't create a development database", () =>
    Effect.gen(function* () {
      const cwd = yield* temporaryFolder
      const { succeeded, output } = yield* grant(cwd, "ada@example.com")
      assert.isFalse(succeeded)
      assert.include(output, "There is no development database")
      assert.isFalse(existsSync(join(cwd, ".pglite")))
    }),
  )

  it.live("explains itself when the email is missing or isn't one", () =>
    Effect.gen(function* () {
      const cwd = yield* temporaryFolder
      for (const args of [[], ["ada"]]) {
        const { succeeded, output } = yield* grant(cwd, ...args)
        assert.isFalse(succeeded)
        assert.include(output, "Usage: pnpm admin:grant <email>")
      }
    }),
  )

  it.live.skipIf(testServerUrl === undefined)("uses the database in DATABASE_URL", () =>
    Effect.gen(function* () {
      const url = yield* temporaryDatabase(testServerUrl ?? "")
      const env = { NODE_ENV: "development", DATABASE_URL: url }
      const args = ["ada@example.com"]

      // Even in development, it leaves applying migrations to the server and db:migrate.
      const unmigrated = yield* run("src/admin-grant.ts", env, { args })
      assert.isFalse(unmigrated.succeeded)

      const database = postgres(Redacted.make(url))
      yield* Effect.provide(signUp, withMigrations(database), { local: true })
      const granted = yield* run("src/admin-grant.ts", env, { args })
      assert.include(granted.output, "is now an admin in the database in DATABASE_URL")
      assert.deepStrictEqual(yield* Effect.provide(roles, database, { local: true }), ["admin"])
    }),
  )
})
