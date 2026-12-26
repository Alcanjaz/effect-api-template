import { Context, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import type { User } from "../../core/auth.ts"
import { constraintViolation } from "../../core/database.ts"
import { type PageQuery, type pageOf, paginate } from "../../core/pagination.ts"
import { ProductNotFound } from "../products/endpoints.ts"
import { type NewOrder, type Order, type OrderId, OrderNotFound } from "./endpoints.ts"

const orderNotFound = new OrderNotFound({ message: "There is no order with this id" })
const productNotFound = new ProductNotFound({ message: "There is no product with this id" })

/**
 * Each of these takes the user who asks. Users reach their own orders and admins reach all.
 * A failing database is never the caller's to handle, so it is a defect, which becomes a 500.
 */
export class Orders extends Context.Service<
  Orders,
  {
    readonly list: (
      user: User,
      query: typeof PageQuery.Type,
    ) => Effect.Effect<ReturnType<typeof pageOf<typeof Order>>["Type"]>
    readonly find: (user: User, id: OrderId) => Effect.Effect<Order, OrderNotFound>
    readonly create: (
      user: User,
      order: typeof NewOrder.Type,
    ) => Effect.Effect<Order, ProductNotFound>
    readonly remove: (user: User, id: OrderId) => Effect.Effect<void, OrderNotFound>
  }
>()("orders/Orders") {
  static readonly layer = Layer.effect(
    Orders,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const columns = sql.literal(
        `id, user_id AS "userId", product_id AS "productId", quantity, unit_price_cents AS "unitPriceCents", created_at AS "createdAt"`,
      )
      const reachableBy = ({ id, role }: User) =>
        role === "admin" ? sql`true` : sql`user_id = ${id}`

      return {
        list: (user, query) =>
          Effect.orDie(
            paginate(
              sql,
              sql<Order>`SELECT ${columns} FROM orders WHERE ${reachableBy(user)}`,
              query,
            ),
          ),

        find: (user, id) =>
          sql<Order>`
            SELECT ${columns} FROM orders WHERE id = ${id} AND ${reachableBy(user)}
          `.pipe(
            Effect.orDie,
            Effect.flatMap(([order]) =>
              order === undefined ? Effect.fail(orderNotFound) : Effect.succeed(order),
            ),
          ),

        // One statement, so the price is the product's at that moment, and no product means no row.
        create: (user, { productId, quantity }) =>
          sql<Order>`
            INSERT INTO orders (user_id, product_id, quantity, unit_price_cents)
            SELECT ${user.id}::uuid, id, ${quantity}::integer, price_cents
            FROM products WHERE id = ${productId}
            RETURNING ${columns}
          `.pipe(
            Effect.catch((error) =>
              // The product was deleted while this ran.
              constraintViolation(error)?.constraint === "orders_product_id_fkey"
                ? Effect.fail(productNotFound)
                : Effect.die(error),
            ),
            Effect.flatMap(([order]) =>
              order === undefined ? Effect.fail(productNotFound) : Effect.succeed(order),
            ),
          ),

        remove: (user, id) =>
          sql`DELETE FROM orders WHERE id = ${id} AND ${reachableBy(user)} RETURNING id`.pipe(
            Effect.orDie,
            Effect.filterOrFail(
              (deleted) => deleted.length > 0,
              () => orderNotFound,
            ),
            Effect.asVoid,
          ),
      }
    }),
  )
}
