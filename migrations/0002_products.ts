import { Effect } from "effect"
import { SqlClient } from "effect/sql"

export default Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.andThen(
    sql`
      CREATE TABLE products (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        price_cents integer NOT NULL CHECK (price_cents >= 0),
        image_name text NOT NULL UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    // The order the list is read in.
    sql`CREATE INDEX products_created_at_id ON products (created_at, id)`,
  ),
)
