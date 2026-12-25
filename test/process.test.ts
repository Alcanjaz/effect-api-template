import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { pglite, postgres, withMigrations } from "../src/core/database.ts"
import { temporaryDatabase, testServerUrl } from "./support.ts"

/** Asks the system for a port, since the config refuses `PORT=0`. */
const freePort = Effect.callback<string>((resume) => {
  const server = createServer().listen(0, () => {
    const address = server.address()
    const port = typeof address === "object" ? address?.port : undefined
    server.close(() => resume(Effect.succeed(String(port))))
  })
})

/** Runs one of our programs until it exits, in production unless `env` says otherwise. */
const run = (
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
          env: { PATH: process.env["PATH"], NODE_ENV: "production", PORT, ...env },
        },
        (error, stdout, stderr) =>
          resume(Effect.succeed({ succeeded: error === null, output: stdout + stderr })),
      )
      return Effect.sync(() => child.kill())
    }),
  )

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
