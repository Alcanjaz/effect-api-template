import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TLSSocket } from "node:tls"
import { inspect } from "node:util"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient, SqlError } from "effect/sql"
import {
  ConfiguredDatabase,
  constraintViolation,
  migrate,
  pglite,
  postgres,
  withMigrations,
} from "../src/core/database.ts"
import { emptyDatabase, testConfig, testDatabase, testServerUrl } from "./support.ts"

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

const temporaryFolder = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "database-"))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true })),
)

/** A private CA, and a certificate from it for 127.0.0.1. Made here, so that no key is in git. */
const privateCa = Effect.map(temporaryFolder, (cwd) => {
  const openssl = (...args: ReadonlyArray<string>) =>
    execFileSync("openssl", args, { cwd, stdio: "pipe" })
  const read = (file: string) => readFileSync(join(cwd, file), "utf8")
  const newKey = ["-newkey", "rsa:2048", "-nodes"]
  openssl("req", "-x509", ...newKey, "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=Test CA")
  openssl("req", ...newKey, "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=server")
  writeFileSync(join(cwd, "names"), "subjectAltName=IP:127.0.0.1")
  const signedByCa = ["-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-extfile", "names"]
  openssl("x509", "-req", "-in", "server.csr", ...signedByCa, "-out", "server.crt")
  return { ca: read("ca.crt"), key: read("server.key"), cert: read("server.crt") }
})

/** What Postgres sends to refuse a login. */
const refusal = (() => {
  const fields = Buffer.from("SFATAL\0VFATAL\0C28000\0Mmade-up refusal\0\0")
  const length = Buffer.alloc(4)
  length.writeInt32BE(fields.length + 4)
  return Buffer.concat([Buffer.from("E"), length, fields])
})()

/**
 * Does the start of a Postgres connection, with TLS if it has a certificate, and refuses every
 * login. `logins` says how each one arrived.
 */
const loginServer = (certificate?: { readonly key: string; readonly cert: string }) =>
  Effect.acquireRelease(
    Effect.callback<{ port: number; logins: Array<"TLS" | "plain text">; close: () => void }>(
      (resume) => {
        const logins: Array<"TLS" | "plain text"> = []
        const sockets = new Set<Socket>()
        const refuse = (socket: Socket, how: "TLS" | "plain text") => {
          logins.push(how)
          socket.end(refusal)
        }
        const server = createServer((socket) => {
          sockets.add(socket)
          socket.on("error", () => {})
          const onFirstMessage = (message: Buffer) => {
            // The number Postgres clients send to ask for TLS, instead of a protocol version.
            if (message.readInt32BE(4) !== 80877103) return refuse(socket, "plain text")
            if (certificate === undefined) {
              socket.once("data", onFirstMessage)
              return void socket.write("N")
            }
            socket.write("S")
            const secure = new TLSSocket(socket, { isServer: true, ...certificate })
            secure.on("error", () => {})
            return void secure.once("data", () => refuse(secure, "TLS"))
          }
          socket.once("data", onFirstMessage)
        })
        const close = () => {
          server.close()
          for (const socket of sockets) socket.destroy()
        }
        server.listen(0, "127.0.0.1", () => {
          const address = server.address()
          const port = typeof address === "object" ? (address?.port ?? 0) : 0
          resume(Effect.succeed({ port, logins, close }))
        })
      },
    ),
    ({ close }) => Effect.sync(close),
  )

/** Queries the database these settings ask for, and returns why that failed. */
const queryFailure = (env: Record<string, string>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1`).pipe(
    Effect.provide(ConfiguredDatabase.pipe(Layer.provide(testConfig(env))), { local: true }),
    Effect.flip,
    Effect.map((error) => inspect(error, { depth: null })),
  )

describe("the connection to Postgres", () => {
  const production = { NODE_ENV: "production", JWT_SECRET: "a".repeat(32) }
  const staging = { ...production, NODE_ENV: "staging" }

  it.live("uses TLS or not as the settings say", () =>
    Effect.gen(function* () {
      const { ca, ...certificate } = yield* privateCa
      const { port, logins } = yield* loginServer(certificate)
      const DATABASE_CA = ca
      for (const { env, query, expected } of [
        { env: { ...production, DATABASE_CA }, query: "", expected: "TLS" },
        { env: { ...staging, DATABASE_CA }, query: "", expected: "TLS" },
        { env: { ...production, DATABASE_CA }, query: "?sslmode=require", expected: "TLS" },
        { env: production, query: "?sslmode=disable", expected: "plain text" },
        { env: { ...production, DATABASE_CA }, query: "?sslmode=disable", expected: "plain text" },
        // The driver uses the last one.
        {
          env: { ...production, DATABASE_CA },
          query: "?sslmode=disable&sslmode=require",
          expected: "TLS",
        },
        { env: {}, query: "", expected: "plain text" },
        { env: { DATABASE_CA }, query: "", expected: "TLS" },
      ]) {
        logins.length = 0
        const DATABASE_URL = `postgres://shop@127.0.0.1:${port}/shop${query}`
        const failure = yield* queryFailure({ ...env, DATABASE_URL })
        assert.include(failure, "made-up refusal")
        assert.deepStrictEqual([...new Set(logins)], [expected], `${env.NODE_ENV} ${query}`)
      }
    }),
  )

  it.live("isn't made when the certificate can't be verified", () =>
    Effect.gen(function* () {
      const { ca, ...certificate } = yield* privateCa
      const { port, logins } = yield* loginServer(certificate)
      for (const { env, host, problem } of [
        { env: {}, host: "127.0.0.1", problem: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" },
        { env: { DATABASE_CA: ca }, host: "localhost", problem: "ERR_TLS_CERT_ALTNAME_INVALID" },
      ]) {
        for (const query of ["", "?sslmode=require"]) {
          const DATABASE_URL = `postgres://shop@${host}:${port}/shop${query}`
          assert.include(yield* queryFailure({ ...production, ...env, DATABASE_URL }), problem)
        }
      }
      assert.deepStrictEqual(logins, [])
    }),
  )

  it.live("isn't made in plain text when the server has no TLS", () =>
    Effect.gen(function* () {
      const { port, logins } = yield* loginServer()
      const DATABASE_URL = `postgres://shop@127.0.0.1:${port}/shop`
      assert.include(yield* queryFailure({ ...production, DATABASE_URL }), "Server refused TLS")
      assert.deepStrictEqual(logins, [])
    }),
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
      const parent = yield* temporaryFolder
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
