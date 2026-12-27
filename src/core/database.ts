import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { NodeServices } from "@effect/platform-node"
import { PgClient } from "@effect/sql-pg"
import { PgliteClient } from "@effect/sql-pglite"
import { Data, Duration, Effect, Layer, Option, Predicate, Redacted } from "effect"
import { Migrator, type SqlClient, type SqlError } from "effect/sql"
import { fromFileSystem } from "effect/sql/MigratorFileSystem"
import { AppConfig } from "./config.ts"

// Postgres's own numbers for these types.
const int8 = 20
const date = 1082

/** Where development keeps its database, relative to where `pnpm dev` runs. */
export const developmentFolder = ".pglite"

export class InvalidDatabaseUrl extends Data.TaggedError("InvalidDatabaseUrl")<{
  readonly message: string
}> {}

/** The driver uses the last one when there are several. */
const disablesTls = (url: Redacted.Redacted) =>
  URL.parse(Redacted.value(url))?.searchParams.getAll("sslmode").at(-1) === "disable"

/**
 * Connects when first used, so the server can start while the database is down. The driver
 * does check the URL at once. Its error doesn't say which setting is wrong, so this one does.
 *
 * With `requireTls` or a `ca`, only `sslmode=disable` in the URL turns TLS off. Without them the
 * URL decides, and the driver uses no TLS unless it has an `sslmode`.
 *
 * Without a `poolSize` there are at most 10 connections. Without the timeouts there is no limit.
 */
export const postgres = (
  url: Redacted.Redacted,
  options: {
    readonly requireTls?: boolean
    readonly ca?: Option.Option<Redacted.Redacted>
    readonly poolSize?: number
    /**
     * How long a query may wait for a connection. The driver also gives up on opening one after
     * 5 seconds, or after the URL's `connect_timeout`, so a longer time here doesn't extend that.
     */
    readonly acquireTimeout?: Duration.Duration
    /** How long Postgres may work on a query before it stops it. */
    readonly queryTimeout?: Duration.Duration
  } = {},
) => {
  const ca = Option.getOrUndefined(options.ca ?? Option.none())
  // This overrides what the URL says, so it stays undefined when the URL has to decide.
  const ssl = disablesTls(url)
    ? undefined
    : ca === undefined
      ? options.requireTls || undefined
      : { ca: Redacted.value(ca) }
  return PgClient.layerFrom(
    Effect.mapError(
      PgClient.make({
        url,
        ssl,
        maxConnections: options.poolSize,
        acquireTimeout: options.acquireTimeout,
        // Postgres keeps this for the whole connection. Without a unit it means milliseconds.
        startupParameters:
          options.queryTimeout === undefined
            ? undefined
            : { statement_timeout: String(Duration.toMillis(options.queryTimeout)) },
      }),
      ({ message }) => new InvalidDatabaseUrl({ message: `DATABASE_URL is invalid. ${message}` }),
    ),
  )
}

export class DatabaseInUse extends Data.TaggedError("DatabaseInUse")<{
  readonly message: string
}> {}

/**
 * Lets one program at a time use a PGlite folder. PGlite doesn't check this itself, and two at
 * once can damage the data.
 *
 * The lock is SQLite's, on an empty file next to the folder. The system drops it when the
 * process ends, however it ends, so a crash never leaves it behind.
 */
const lockFolder = (dataDir: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const file = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(`${dataDir}.lock`)),
        (open) => Effect.sync(() => open.close()),
      )
      yield* Effect.try({
        try: () => file.exec("BEGIN EXCLUSIVE"),
        catch: () =>
          new DatabaseInUse({
            message: `Another program is using the database in ${dataDir}, probably \`pnpm dev\`. Stop it and try again.`,
          }),
      })
    }),
  )

/** Postgres running inside this process, saved in `dataDir` or kept in memory without one. */
export const pglite = (dataDir?: string) => {
  const client = PgliteClient.layer({
    ...(dataDir === undefined ? {} : { dataDir }),
    // Read these types the way the Postgres driver does, so code behaves the same on both.
    parsers: {
      [int8]: (value: string) => BigInt(value),
      [date]: (value: string) => value,
    },
  })
  return dataDir === undefined ? client : client.pipe(Layer.provide(lockFolder(dataDir)))
}

/**
 * Applies the files in `migrations/` that haven't run yet, and returns them.
 *
 * Only files numbered above the last applied one run, so a new file always takes the highest
 * number. They all run in one transaction: if one fails, none are applied.
 */
export const migrate = Migrator.make({})({
  loader: fromFileSystem(fileURLToPath(new URL("../../migrations", import.meta.url))),
}).pipe(Effect.provide(NodeServices.layer))

/** Migrates before anything that uses the database starts. */
export const withMigrations = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.effectDiscard(migrate).pipe(Layer.provideMerge(database))

const configured = (limits: { readonly queries: boolean }) =>
  Layer.unwrap(
    Effect.map(
      AppConfig,
      (
        config,
      ): Layer.Layer<SqlClient.SqlClient, InvalidDatabaseUrl | DatabaseInUse | SqlError.SqlError> =>
        Option.match(config.databaseUrl, {
          onNone: () => pglite(developmentFolder),
          onSome: (url) =>
            postgres(url, {
              requireTls: !config.development,
              ca: config.databaseCa,
              poolSize: config.databasePoolSize,
              acquireTimeout: config.databaseAcquireTimeout,
              ...(limits.queries ? { queryTimeout: config.databaseQueryTimeout } : {}),
            }),
        }),
    ),
  )

/** The database the settings ask for, as it is. */
export const ConfiguredDatabase = configured({ queries: true })

/** The same database for `migrate`, without a query timeout: a migration may take minutes. */
export const MigrationDatabase = configured({ queries: false })

/**
 * The database for the server, migrated on start in development. Anywhere else that is a
 * separate step, `pnpm db:migrate`.
 */
export const DatabaseLive = Layer.unwrap(
  Effect.map(AppConfig, ({ development, databaseUrl }) => {
    if (!development) return ConfiguredDatabase
    // Only one connection at a time can use a PGlite folder, and PGlite has no query timeout.
    if (Option.isNone(databaseUrl)) return withMigrations(ConfiguredDatabase)
    const migrated = Layer.effectDiscard(Effect.provide(migrate, MigrationDatabase))
    return ConfiguredDatabase.pipe(Layer.provide(migrated))
  }),
)

const violations: Record<string, "unique" | "reference" | "range"> = {
  "23505": "unique",
  "23503": "reference",
  // What ON DELETE RESTRICT raises since Postgres 18.
  "23001": "reference",
  "23514": "range",
}

/**
 * Which rule of the database a query broke, if that is why it failed.
 *
 * Effect gives unique violations their own reason but puts the others under one, so this
 * reads the Postgres error code.
 */
export const constraintViolation = ({ reason }: SqlError.SqlError) => {
  const { cause } = reason
  if (!Predicate.hasProperty(cause, "code") || !Predicate.hasProperty(cause, "constraint")) {
    return undefined
  }
  const kind = violations[String(cause.code)]
  return kind === undefined ? undefined : { kind, constraint: String(cause.constraint) }
}
