import { X509Certificate } from "node:crypto"
import { Config, Context, Duration, Effect, Layer, Option, Redacted, Result, Schema } from "effect"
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

/** These use plain text when the server has no TLS, and nothing would say so. */
const mayFallBack = (url: string) =>
  new URL(url).searchParams.getAll("sslmode").some((mode) => mode === "prefer" || mode === "allow")

/** Holds a password, so it stays redacted and the message never repeats the value. */
const DatabaseUrl = Config.schema(
  Schema.Redacted(Schema.String).check(
    Schema.makeFilter((url: Redacted.Redacted) => {
      if (!isPostgresUrl(Redacted.value(url))) {
        return "must be a URL such as postgres://user:password@host:5432/name, with special characters percent-encoded"
      }
      return mayFallBack(Redacted.value(url))
        ? "can't have sslmode=prefer or sslmode=allow, which may connect without TLS. Use sslmode=require, or sslmode=disable to connect without it"
        : undefined
    }),
  ),
  "DATABASE_URL",
)

const certificateStart = "-----BEGIN CERTIFICATE-----"

/** Node ignores certificates it can't read, so each one is read here first. */
const areCertificates = (pem: string) => {
  const [, ...certificates] = pem.split(certificateStart)
  return (
    certificates.length > 0 &&
    certificates.every((rest) =>
      Result.isSuccess(Result.try(() => new X509Certificate(certificateStart + rest))),
    )
  )
}

/** Not a secret, but redacted in case someone sets a private key by mistake. */
const DatabaseCa = Config.schema(
  Schema.Redacted(Schema.String).check(
    Schema.makeFilter((pem: Redacted.Redacted) =>
      areCertificates(Redacted.value(pem))
        ? undefined
        : "must be one or more certificates as PEM text, with its line breaks, starting with -----BEGIN CERTIFICATE-----",
    ),
  ),
  "DATABASE_CA",
)

const PoolSize = Schema.Int.check(
  Schema.makeFilter((size: number) => (size >= 1 ? undefined : "must be 1 or more")),
)

const parseDuration = Schema.decodeUnknownOption(Schema.DurationFromString)

/** The most that both Postgres and Node's timers can hold, almost 25 days. */
const longestTimeout = Duration.millis(2 ** 31 - 1)

/**
 * Zero is refused because it is unclear: Postgres reads it as no limit, and others as no time at
 * all. "Infinity" is refused because these limits are what keeps one slow query from holding a
 * connection for good.
 */
const Timeout = Schema.String.check(
  Schema.makeFilter((value: string) =>
    Option.exists(
      parseDuration(value),
      Duration.between({ minimum: Duration.millis(1), maximum: longestTimeout }),
    )
      ? undefined
      : "must be a time such as 5 seconds or 500 millis, from 1 millis to 24 days",
  ),
).pipe(Schema.decodeTo(Schema.DurationFromString))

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
    /** Certificates to trust for the database instead of the public ones. */
    readonly databaseCa: Option.Option<Redacted.Redacted>
    /** How many connections this copy of the server may have. */
    readonly databasePoolSize: number
    /** How long a query may wait for a connection. Opening one has its own limit too. */
    readonly databaseAcquireTimeout: Duration.Duration
    /** How long Postgres may work on a query before it stops it. */
    readonly databaseQueryTimeout: Duration.Duration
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
        databaseCa: Config.option(DatabaseCa),
        databasePoolSize: Config.schema(PoolSize, "DATABASE_POOL_SIZE").pipe(
          Config.withDefault(10),
        ),
        databaseAcquireTimeout: Config.schema(Timeout, "DATABASE_ACQUIRE_TIMEOUT").pipe(
          Config.withDefault(Duration.seconds(5)),
        ),
        databaseQueryTimeout: Config.schema(Timeout, "DATABASE_QUERY_TIMEOUT").pipe(
          Config.withDefault(Duration.seconds(30)),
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
