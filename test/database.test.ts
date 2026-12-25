import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect } from "node:util"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient, SqlError } from "effect/sql"
import {
  constraintViolation,
  migrate,
  pglite,
  postgres,
  withMigrations,
} from "../src/core/database.ts"
import { emptyDatabase, testDatabase, testServerUrl } from "./support.ts"

const addUser = (email: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO users (email, password_hash) VALUES (${email}, 'hash')`,
  )

const emails = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ email: string }>`SELECT email FROM users ORDER BY email`,
).pipe(Effect.map((rows) => rows.map(({ email }) => email)))

/** The violation a query fails with. */
const violationOf = <A, R>(query: Effect.Effect<A, SqlError.SqlError, R>) =>
  Effect.map(Effect.flip(query), constraintViolation)

describe("the Postgres URL", () => {
  it.live("is checked before connecting, naming the setting but not showing the password", () =>
    Effect.forEach(
      [
        "postgres://shop:hunter2%@db.example/shop",
        "postgres://shop:hunter2@db.example:0/shop",
        "postgres://shop:hunter2@db.example/sh%00op",
        "postgres://shop:hunter2@db.example/shop?sslmode=yes",
        "postgres://shop:hunter2@db.example/shop?connect_timeout=10s",
      ],
      (url) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(Effect.scoped(Layer.build(postgres(Redacted.make(url)))))
          assert.include(error.message, "DATABASE_URL is invalid")
          assert.notInclude(inspect(error, { depth: null, showHidden: true }), "hunter2")
        }),
    ),
  )
})

describe("migrations", () => {
  it.live("apply once, and change nothing when run again", () =>
    Effect.gen(function* () {
      const applied = yield* migrate
      assert.deepInclude(applied, [1, "users"])
      yield* addUser("ada@example.com")

      assert.deepStrictEqual(yield* migrate, [])
      assert.deepStrictEqual(yield* emails, ["ada@example.com"])
    }).pipe(Effect.provide(emptyDatabase)),
  )

  it.live("keep a development database's data between runs", () =>
    Effect.gen(function* () {
      const parent = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "pglite-"))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true })),
      )
      const run = Effect.provide(withMigrations(pglite(join(parent, "data"))))

      yield* addUser("ada@example.com").pipe(run)
      assert.deepStrictEqual(yield* emails.pipe(run), ["ada@example.com"])
    }),
  )
})

describe("test databases", () => {
  it.live("are separate from each other", () =>
    addUser("ada@example.com").pipe(
      // `local` builds a second database instead of sharing the first.
      Effect.andThen(Effect.provide(emails, testDatabase, { local: true })),
      Effect.map((found) => assert.deepStrictEqual(found, [])),
      Effect.provide(testDatabase),
    ),
  )
})

const Tables = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE parents (id int PRIMARY KEY, amount bigint, day date)`
    yield* sql`
      CREATE TABLE children (
        parent_id int CONSTRAINT children_parent REFERENCES parents ON DELETE RESTRICT,
        quantity int CONSTRAINT children_quantity CHECK (quantity >= 1)
      )
    `
    yield* sql`CREATE TABLE notes (parent_id int CONSTRAINT notes_parent REFERENCES parents)`
    yield* sql`INSERT INTO parents VALUES (1, 5, '2026-01-31'), (2, 5, '2026-01-31')`
    yield* sql`INSERT INTO children VALUES (1, 1)`
    yield* sql`INSERT INTO notes VALUES (2)`
  }),
)

layer(Tables.pipe(Layer.provideMerge(testDatabase)))("the database", (it) => {
  it.effect("is the one this run asked for", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [row] = yield* sql<{ version: string }>`SELECT version()`
      assert.strictEqual(row?.version.includes("PGlite"), testServerUrl === undefined)
    }),
  )

  it.effect("reports a value that is already taken", () =>
    Effect.gen(function* () {
      yield* addUser("ada@example.com")
      assert.deepStrictEqual(yield* violationOf(addUser("ada@example.com")), {
        kind: "unique",
        constraint: "users_email_key",
      })
    }),
  )

  it.effect("reports a reference to something that doesn't exist", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* violationOf(sql`INSERT INTO children VALUES (99, 1)`), {
        kind: "reference",
        constraint: "children_parent",
      })
    }),
  )

  it.effect("reports deleting something that is still referenced", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* violationOf(sql`DELETE FROM parents WHERE id = 1`), {
        kind: "reference",
        constraint: "children_parent",
      })
      assert.deepStrictEqual(yield* violationOf(sql`DELETE FROM parents WHERE id = 2`), {
        kind: "reference",
        constraint: "notes_parent",
      })
    }),
  )

  it.effect("reports a value outside its range", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* violationOf(sql`INSERT INTO children VALUES (1, 0)`), {
        kind: "range",
        constraint: "children_quantity",
      })
    }),
  )

  it.effect("doesn't call any other failure a violation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.isUndefined(yield* violationOf(sql`SELECT * FROM missing`))
    }),
  )

  it.effect("only accepts lowercase emails and known roles", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.propertyVal(yield* violationOf(addUser("Ada@example.com")), "kind", "range")
      const badRole = sql`
        INSERT INTO users (email, password_hash, role) VALUES ('bob@example.com', 'hash', 'root')
      `
      assert.propertyVal(yield* violationOf(badRole), "kind", "range")
    }),
  )

  it.effect("reads numbers and dates the same way on both databases", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.deepStrictEqual(yield* sql`SELECT amount, day FROM parents WHERE id = 1`, [
        { amount: 5n, day: "2026-01-31" },
      ])
      assert.deepStrictEqual(yield* sql`SELECT count(*) FROM parents`, [{ count: 2n }])
    }),
  )
})
