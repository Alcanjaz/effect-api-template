import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect"

const isOrigin = (value: string) => URL.canParse(value) && new URL(value).origin === value

const Origin = Schema.String.check(
  Schema.makeFilter((value: string) =>
    isOrigin(value) ? undefined : "must be an origin such as https://example.com, with no path",
  ),
)

/** Catches what isn't a Postgres URL at all. The driver checks the rest, in core/database.ts. */
const isPostgresUrl = (value: string) => /^postgres(ql)?:\/\//.test(value) && URL.canParse(value)

/** Holds a password, so it stays redacted and the message never repeats the value. */
const DatabaseUrl = Config.schema(
  Schema.Redacted(Schema.String).check(
    Schema.makeFilter((url: Redacted.Redacted) =>
      isPostgresUrl(Redacted.value(url))
        ? undefined
        : "must be a URL such as postgres://user:password@host:5432/name, with special characters percent-encoded",
    ),
  ),
  "DATABASE_URL",
)

/** Settings read from the environment. The server refuses to start if one is invalid. */
export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly port: number
    readonly corsOrigins: ReadonlyArray<string>
    readonly development: boolean
    readonly production: boolean
    /** None only in development, where the database is a local PGlite folder instead. */
    readonly databaseUrl: Option.Option<Redacted.Redacted>
  }
>()("core/AppConfig") {
  static readonly layer = Layer.effect(
    AppConfig,
    Effect.gen(function* () {
      const { env, ...settings } = yield* Config.all({
        port: Config.Port("PORT").pipe(Config.withDefault(3000)),
        corsOrigins: Config.Array(Origin, "CORS_ORIGINS").pipe(Config.withDefault([])),
        env: Config.String("NODE_ENV").pipe(Config.withDefault("development")),
      })
      const development = env === "development"
      return {
        ...settings,
        development,
        production: env === "production",
        databaseUrl: yield* development
          ? Config.option(DatabaseUrl)
          : Config.map(DatabaseUrl, Option.some),
      }
    }),
  )
}
