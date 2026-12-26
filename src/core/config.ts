import { Config, Context, Effect, Layer, Option, Redacted, Result, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { IpNetwork } from "effect/net"

const isOrigin = (value: string) => URL.canParse(value) && new URL(value).origin === value

const Origin = Schema.String.check(
  Schema.makeFilter((value: string) =>
    isOrigin(value) ? undefined : "must be an origin such as https://example.com, with no path",
  ),
)

/** An address without a size is refused, so that nobody trusts more or less than they meant to. */
const Network = Schema.String.check(
  Schema.makeFilter((value: string) =>
    Result.isSuccess(IpNetwork.fromString(value))
      ? undefined
      : "must be a network such as 10.0.0.0/8, or 192.0.2.1/32 for one address",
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

/** Bytes, because that is what the signature's strength depends on. The message never repeats it. */
const Secret = Config.schema(
  Schema.Redacted(Schema.String).check(
    Schema.makeFilter((secret: Redacted.Redacted) =>
      Buffer.byteLength(Redacted.value(secret)) >= 32
        ? undefined
        : "must be at least 32 bytes long, such as the output of: openssl rand -hex 32",
    ),
  ),
  "JWT_SECRET",
)

const Environment = Config.String("NODE_ENV").pipe(Config.withDefault("development"))

/** Settings read from the environment. The server refuses to start if one is invalid. */
export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly port: number
    readonly corsOrigins: ReadonlyArray<string>
    /** The networks of our own proxies, whose X-Forwarded-For header is believed. */
    readonly trustedProxies: ReadonlyArray<IpNetwork.IpNetwork>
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
        trustedProxies: Config.Array(Network, "TRUSTED_PROXIES").pipe(
          Config.withDefault([]),
          Config.map((networks) => networks.map((network) => IpNetwork.fromStringUnsafe(network))),
        ),
        env: Environment,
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

/**
 * Signs access tokens. It is separate from AppConfig because only the server needs it: the
 * commands that just use the database shouldn't have to be given it.
 */
export class JwtSecret extends Context.Service<JwtSecret, Redacted.Redacted>()("core/JwtSecret") {
  static readonly layer = Layer.effect(
    JwtSecret,
    Effect.gen(function* () {
      if ((yield* Environment) !== "development") return yield* Secret
      return Option.getOrElse(yield* Config.option(Secret), () =>
        Redacted.make(SecureRandom.randomHexUnsafe(32)),
      )
    }),
  )
}
