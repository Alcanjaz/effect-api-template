import { isIPv6 } from "node:net"
import { Context, Duration, Effect, Layer, Option } from "effect"
import type { HttpServerRequest } from "effect/http"
import { RateLimiter } from "effect/persistence"
import { TooManyLogins } from "./endpoints.ts"

/** How many logins one client may try for one email in each window, right or wrong. */
export const loginLimit = 10
export const loginWindow = Duration.minutes(15)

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

/** Counts logins in this process's memory, so each running copy of the server counts alone. */
export class LoginLimit extends Context.Service<
  LoginLimit,
  {
    /**
     * Counts a login for this email, and fails once there were too many.
     *
     * The address is the connection's own. Headers such as X-Forwarded-For are ignored,
     * because a client can put anything in them.
     */
    readonly count: (
      email: string,
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<void, TooManyLogins>
  }
>()("users/LoginLimit") {
  static readonly layer = Layer.effect(
    LoginLimit,
    Effect.map(RateLimiter.RateLimiter, (limiter) => ({
      count: (email, request) => {
        const client = clientNetwork(Option.getOrElse(request.remoteAddress, () => "unknown"))
        return limiter
          .consume({ key: `${client} ${email}`, limit: loginLimit, window: loginWindow })
          .pipe(
            Effect.catchReason(
              "RateLimiterError",
              "RateLimitExceeded",
              ({ retryAfter }) => {
                const minutes = Math.ceil(Duration.toMinutes(retryAfter))
                return Effect.fail(
                  new TooManyLogins({ message: `Too many logins. Try again in ${minutes} min` }),
                )
              },
              Effect.die,
            ),
            Effect.asVoid,
          )
      },
    })),
  ).pipe(Layer.provide(RateLimiter.layer), Layer.provide(RateLimiter.layerStoreMemory))
}
