import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect"
import { Base64Url } from "effect/encoding"
import type { SqlClient, Statement } from "effect/sql"

export const defaultPageSize = 20
export const maxPageSize = 100

/**
 * The last item of a page. Its time is in microseconds since 1970, because that is what
 * Postgres keeps: a `Date` only has milliseconds, and would skip or repeat items made within
 * the same one.
 */
const Position = Schema.Struct({
  createdAt: Schema.Int,
  id: Schema.String.check(Schema.isUUID()),
})

/** A position as the API sends and takes it: text that clients pass back unread. */
export const Cursor = Schema.String.pipe(
  Schema.decodeTo(
    Position,
    SchemaTransformation.transformEffect({
      decode: (text, options) => {
        const decoded = Base64Url.decodeString(text)
        const [, createdAt, id] =
          (decoded._tag === "Success" && /^(-?\d{1,16}) (\S+)$/.exec(decoded.success)) || []
        return createdAt === undefined || id === undefined
          ? Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: "Expected the nextCursor of an earlier page" },
                text,
                options,
              ),
            )
          : Effect.succeed({ createdAt: Number(createdAt), id })
      },
      encode: ({ createdAt, id }) => Effect.succeed(Base64Url.encode(`${createdAt} ${id}`)),
    }),
  ),
)

/** The query parameters of an endpoint that returns a list. */
export const PageQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.String.annotate({
      description: `How many items to return, up to ${maxPageSize}. ${defaultPageSize} by default.`,
    }).pipe(
      Schema.decodeTo(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPageSize })),
        SchemaTransformation.numberFromString,
      ),
    ),
  ),
  cursor: Schema.optionalKey(Cursor),
})

/** What such an endpoint returns. `nextCursor` is null on the last page. */
export const pageOf = <Item extends Schema.Constraint>(item: Item) =>
  Schema.Struct({ items: Schema.Array(item), nextCursor: Schema.NullOr(Cursor) })

/**
 * Reads one page of a query, oldest first. The query must return an `id` and a `createdAt`,
 * and may have a WHERE, but no ORDER BY or LIMIT:
 *
 *     paginate(sql, sql<Order>`SELECT ${columns} FROM orders WHERE user_id = ${id}`, query)
 */
export const paginate = Effect.fnUntraced(function* <
  Row extends { readonly id: string; readonly createdAt: Date },
>(
  sql: SqlClient.SqlClient,
  query: Statement.Statement<Row>,
  { limit = defaultPageSize, cursor }: typeof PageQuery.Type,
) {
  const after =
    cursor === undefined
      ? sql`true`
      : sql`("createdAt", id) > (
          timestamptz 'epoch' + ${cursor.createdAt}::float8 * interval '1 microsecond',
          ${cursor.id}::uuid
        )`
  // One more than asked for, to know whether there is a next page.
  const rows = yield* sql<Row & { readonly microseconds: bigint }>`
    SELECT *, (extract(epoch FROM "createdAt") * 1000000)::bigint AS microseconds
    FROM (${query}) AS listed
    WHERE ${after}
    ORDER BY "createdAt", id
    LIMIT ${limit + 1}
  `
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      last !== undefined && rows.length > limit
        ? { createdAt: Number(last.microseconds), id: last.id }
        : null,
  }
})
