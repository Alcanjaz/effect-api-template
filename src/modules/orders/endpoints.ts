import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { RequireUser, UserId } from "../../core/auth.ts"
import { RequestErrors } from "../../core/errors.ts"
import { PageQuery, pageOf } from "../../core/pagination.ts"
import { ProductId, ProductNotFound } from "../products/endpoints.ts"

/** Also the answer for someone else's order, so that nobody can find out which ids exist. */
export class OrderNotFound extends Schema.TaggedError<
  OrderNotFound,
  { readonly brand: unique symbol }
>()("OrderNotFound", { message: Schema.String }, { httpApiStatus: 404 }) {}

export const OrderId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("OrderId"))
export type OrderId = typeof OrderId.Type

export const Order = Schema.Struct({
  id: OrderId,
  userId: UserId,
  productId: ProductId,
  quantity: Schema.Int,
  /** The product's price when the order was placed. */
  unitPriceCents: Schema.Int,
  createdAt: Schema.DateFromString,
})
export type Order = typeof Order.Type

export const NewOrder = Schema.Struct({
  productId: ProductId,
  // Up to what the database column holds.
  quantity: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 ** 31 - 1 })),
})

const params = { id: OrderId }

export const OrdersGroup = HttpApiGroup.make("orders")
  .add(
    HttpApiEndpoint.get("list", "/orders", { query: PageQuery, success: pageOf(Order) }),
    HttpApiEndpoint.get("get", "/orders/:id", { params, success: Order, error: OrderNotFound }),
    HttpApiEndpoint.post("create", "/orders", {
      payload: NewOrder,
      success: Order.pipe(HttpApiSchema.status(201)),
      error: ProductNotFound,
    }),
    HttpApiEndpoint.delete("delete", "/orders/:id", {
      params,
      success: HttpApiSchema.NoContent,
      error: OrderNotFound,
    }),
  )
  .middleware(RequireUser)
  .middleware(RequestErrors)
