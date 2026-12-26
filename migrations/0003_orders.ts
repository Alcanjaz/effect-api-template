import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.all(
    [
      sql`
        CREATE TABLE orders (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
          product_id uuid NOT NULL REFERENCES products ON DELETE RESTRICT,
          quantity integer NOT NULL CHECK (quantity >= 1),
          unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
          created_at timestamptz NOT NULL DEFAULT now()
        )
      `,
      // What the list reads: a user's own orders, or everyone's for an admin.
      sql`CREATE INDEX orders_user_id_created_at_id ON orders (user_id, created_at, id)`,
      sql`CREATE INDEX orders_created_at_id ON orders (created_at, id)`,
      // Deleting a product looks for its orders.
      sql`CREATE INDEX orders_product_id ON orders (product_id)`,
    ],
    { discard: true },
  ),
)
