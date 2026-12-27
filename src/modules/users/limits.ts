import { isIPv6 } from "node:net"
import { Context, Duration, Effect, Layer, Option } from "effect"
import type { HttpServerRequest } from "effect/http"
import { RateLimiter } from "effect/persistence"
import { TooManyLogins, TooManySignups } from "./endpoints.ts"
import { LimitStoreLive } from "./limit-store.ts"

/** Logins count right or wrong. The first limit protects one account. */
export const loginLimit = 10
/**
 * The second is for trying a few passwords on many accounts. It leaves room for an office or a
 * school, where many people share one address.
 */
export const clientLoginLimit = 100
export const loginWindow = Duration.minutes(15)

export const signupLimit = 20
export const signupWindow = Duration.hours(1)

/**
 * The part of an address that identifies a client. An IPv6 client usually has a whole /64 to
 * itself, so counting full addresses would let it start again with a new one each time.
 */
export const clientNetwork = (address: string) => {
  // An IPv4 client of a server listening on IPv6 looks like ::ffff:192.0.2.1.
  if (!isIPv6(address) || address.includes(".")) return address
  const [start = [], end = []] = address
    .split("::")
    .map((part) => part.split(":").filter((group) => group !== ""))
  const zeros = Array.from({ length: 8 - start.length - end.length }, () => "0")
  return [...start, ...zeros, ...end].slice(0, 4).join(":")
}

/** Uses the connection's own address, or the one a proxy in TRUSTED_PROXIES passed on. */
const clientOf = ({ remoteAddress }: HttpServerRequest.HttpServerRequest) =>
  clientNetwork(Option.getOrElse(remoteAddress, () => "unknown"))

/** Counts in the database, so all running copies of the server share the limits. */
export class AuthLimits extends Context.Service<
  AuthLimits,
  {
    /** Counts a login, and fails once this client made too many, for this email or for any. */
    readonly login: (
      email: string,
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<void, TooManyLogins>
    /** Counts a signup, and fails once this client made too many. */
    readonly signup: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<void, TooManySignups>
  }
>()("users/AuthLimits") {
  static readonly layer = Layer.effect(
    AuthLimits,
    Effect.map(RateLimiter.RateLimiter, (limiter) => {
      /** Counts one, and fails with the minutes to wait once there were too many. */
      const count = (key: string, limit: number, window: Duration.Duration) =>
        limiter.consume({ key, limit, window }).pipe(
          Effect.catchReason(
            "RateLimiterError",
            "RateLimitExceeded",
            ({ retryAfter }) => Effect.fail(Math.ceil(Duration.toMinutes(retryAfter))),
            Effect.die,
          ),
          Effect.asVoid,
        )
      return {
        login: (email, request) => {
          const client = clientOf(request)
          return count(`login ${client}`, clientLoginLimit, loginWindow).pipe(
            Effect.andThen(count(`login ${client} ${email}`, loginLimit, loginWindow)),
            Effect.mapError(
              (minutes) =>
                new TooManyLogins({ message: `Too many logins. Try again in ${minutes} min` }),
            ),
          )
        },
        signup: (request) =>
          Effect.mapError(
            count(`signup ${clientOf(request)}`, signupLimit, signupWindow),
            (minutes) =>
              new TooManySignups({ message: `Too many signups. Try again in ${minutes} min` }),
          ),
      }
    }),
  ).pipe(Layer.provide(RateLimiter.layer), Layer.provide(LimitStoreLive))
}
