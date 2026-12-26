import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { CurrentUser } from "../../core/auth.ts"
import { RequestErrors } from "../../core/errors.ts"
import { groupApi } from "../../core/group-api.ts"
import { OrdersGroup } from "./endpoints.ts"
import { Orders } from "./orders.ts"

const OrdersHandlers = HttpApiBuilder.group(groupApi(OrdersGroup), "orders", (handlers) =>
  Effect.gen(function* () {
    const orders = yield* Orders
    return handlers
      .handle("list", ({ query }) =>
        Effect.flatMap(CurrentUser, (user) => orders.list(user, query)),
      )
      .handle("get", ({ params }) =>
        Effect.flatMap(CurrentUser, (user) => orders.find(user, params.id)),
      )
      .handle("create", ({ payload }) =>
        Effect.flatMap(CurrentUser, (user) => orders.create(user, payload)),
      )
      .handle("delete", ({ params }) =>
        Effect.flatMap(CurrentUser, (user) => orders.remove(user, params.id)),
      )
  }),
)

/** The module's handlers. They need the login check, which the users module provides. */
export const OrdersModule = OrdersHandlers.pipe(Layer.provide([Orders.layer, RequestErrors.layer]))
