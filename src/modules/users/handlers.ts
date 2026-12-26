import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { AccessTokens, AuthLive, CurrentUser } from "../../core/auth.ts"
import { RequestErrors } from "../../core/errors.ts"
import { groupApi } from "../../core/group-api.ts"
import { AuthGroup, UsersGroup } from "./endpoints.ts"
import { AuthLimits } from "./limits.ts"
import { UserLookupLive, Users } from "./users.ts"

const AuthHandlers = HttpApiBuilder.group(groupApi(AuthGroup), "auth", (handlers) =>
  Effect.gen(function* () {
    const users = yield* Users
    const tokens = yield* AccessTokens
    const limits = yield* AuthLimits
    return handlers
      .handle("signup", ({ payload, request }) =>
        Effect.andThen(limits.signup(request), users.create(payload.email, payload.password)),
      )
      .handle("login", ({ payload, request }) =>
        limits.login(payload.email, request).pipe(
          Effect.andThen(users.authenticate(payload.email, payload.password)),
          Effect.flatMap(tokens.issue),
          Effect.map((accessToken) => ({ accessToken })),
        ),
      )
  }),
).pipe(Layer.provide(AuthLimits.layer))

const UsersHandlers = HttpApiBuilder.group(groupApi(UsersGroup), "users", (handlers) =>
  Effect.gen(function* () {
    const users = yield* Users
    return handlers
      .handle("me", () => CurrentUser)
      .handle("deleteMe", () =>
        Effect.flatMap(CurrentUser, ({ id }) =>
          users.remove(id).pipe(
            // Two of these at once: the account is gone, which is what both asked for.
            Effect.catchTag("UserNotFound", () => Effect.void),
          ),
        ),
      )
      .handle("delete", ({ params }) => users.remove(params.id))
  }),
)

/** The module's handlers, and the login checks that every module uses. */
export const UsersModule = Layer.mergeAll(AuthHandlers, UsersHandlers).pipe(
  Layer.provideMerge(AuthLive),
  Layer.provide([AccessTokens.layer, UserLookupLive, RequestErrors.layer]),
  Layer.provide(Users.layer),
)
