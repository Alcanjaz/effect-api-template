import { NodeCrypto } from "@effect/platform-node"
import { Clock, Context, Duration, Effect, Layer, Option, Redacted, Schema } from "effect"
import type { Mac } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { Jwk, Jwt } from "effect/jose"
import { JwtSecret } from "./config.ts"

export const UserId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("UserId"))
export type UserId = typeof UserId.Type

/** A user as the API shows it. It never holds the password hash. */
export const User = Schema.Struct({
  id: UserId,
  email: Schema.String,
  role: Schema.Literals(["user", "admin"]),
  createdAt: Schema.DateFromString,
})
export type User = typeof User.Type

export class Unauthorized extends Schema.TaggedError<
  Unauthorized,
  { readonly brand: unique symbol }
>()("Unauthorized", { message: Schema.String }, { httpApiStatus: 401 }) {}

export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  "Forbidden",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

const tokenLifetime = Duration.hours(1)

/** Only the user id: anything else could be out of date by the time the token is used. */
const Claims = Schema.Struct({ sub: UserId, iat: Schema.Int, exp: Schema.Int })

const unauthorized = new Unauthorized({ message: "A valid access token is required" })

export class AccessTokens extends Context.Service<
  AccessTokens,
  {
    readonly issue: (id: UserId) => Effect.Effect<Redacted.Redacted>
    readonly verify: (token: Redacted.Redacted) => Effect.Effect<UserId, Unauthorized>
  }
>()("core/AccessTokens") {
  static readonly layer = Layer.effect(
    AccessTokens,
    Effect.gen(function* () {
      const secret = yield* JwtSecret
      const mac = yield* Effect.context<Mac.Mac>()
      const key = yield* Jwk.importSecret(
        Redacted.make({ kty: "oct", k: Base64Url.encode(Redacted.value(secret)) }),
        "HS256",
      )
      return {
        issue: (id) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => {
              const iat = Math.floor(now / 1000)
              const exp = iat + Duration.toSeconds(tokenLifetime)
              return Jwt.sign(Claims, { sub: id, iat, exp }, key)
            }),
            Effect.orDie,
            Effect.provideContext(mac),
          ),
        verify: (token) =>
          Jwt.verify(Claims, token, key).pipe(
            Effect.map(({ claims }) => claims.sub),
            Effect.mapError(() => unauthorized),
            Effect.provideContext(mac),
          ),
      }
    }),
  ).pipe(Layer.provide(NodeCrypto.layerMac))
}

/** Finds a token's user. The users module provides it, because core/ can't import modules. */
export class UserLookup extends Context.Service<
  UserLookup,
  (id: UserId) => Effect.Effect<Option.Option<User>>
>()("core/UserLookup") {}

/** Whoever sent the request, loaded from the database for this request. */
export class CurrentUser extends Context.Service<CurrentUser, User>()("core/CurrentUser") {}

const security = { bearer: HttpApiSecurity.bearer }

/** Add to a group or an endpoint that needs a logged-in user. */
export class RequireUser extends HttpApiMiddleware.Service<
  RequireUser,
  { provides: CurrentUser }
>()("core/RequireUser", { security, error: Unauthorized }) {}

/** Add to a group or an endpoint that only admins may use. It replaces RequireUser. */
export class RequireAdmin extends HttpApiMiddleware.Service<
  RequireAdmin,
  { provides: CurrentUser }
>()("core/RequireAdmin", { security, error: [Unauthorized, Forbidden] }) {}

const makeAuthenticate = Effect.gen(function* () {
  const tokens = yield* AccessTokens
  const findUser = yield* UserLookup
  return (token: Redacted.Redacted) =>
    tokens
      .verify(token)
      .pipe(
        Effect.flatMap(findUser),
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(unauthorized), onSome: Effect.succeed }),
        ),
      )
})

/** Both checks. Every group that uses one needs this layer. */
export const AuthLive = Layer.mergeAll(
  Layer.effect(
    RequireUser,
    Effect.map(makeAuthenticate, (authenticate) => ({
      bearer: (handler, { credential }) =>
        Effect.provideServiceEffect(handler, CurrentUser, authenticate(credential)),
    })),
  ),
  Layer.effect(
    RequireAdmin,
    Effect.map(makeAuthenticate, (authenticate) => ({
      bearer: (handler, { credential }) =>
        Effect.provideServiceEffect(
          handler,
          CurrentUser,
          Effect.filterOrFail(
            authenticate(credential),
            ({ role }) => role === "admin",
            () => new Forbidden({ message: "Only an admin can do this" }),
          ),
        ),
    })),
  ),
)
