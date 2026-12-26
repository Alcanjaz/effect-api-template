import { NodeFileSystem } from "@effect/platform-node"
import { ByteSize, Context, Effect, FileSystem, Layer, Option } from "effect"
import { SqlClient } from "effect/sql"
import { constraintViolation } from "../../core/database.ts"
import { BodyTooLarge, InvalidRequest } from "../../core/errors.ts"
import { type PageQuery, type pageOf, paginate } from "../../core/pagination.ts"
import {
  maxImageSize,
  type NewProduct,
  type Product,
  type ProductChanges,
  type ProductId,
  ProductInUse,
  ProductNotFound,
} from "./endpoints.ts"
import { ImageStorage, newImageName, recogniseImage } from "./images.ts"

const notFound = new ProductNotFound({ message: "There is no product with this id" })

/** A failing database is never the caller's to handle, so it is a defect, which becomes a 500. */
export class Products extends Context.Service<
  Products,
  {
    readonly list: (
      query: typeof PageQuery.Type,
    ) => Effect.Effect<ReturnType<typeof pageOf<typeof Product>>["Type"]>
    readonly find: (id: ProductId) => Effect.Effect<Product, ProductNotFound>
    readonly create: (
      product: typeof NewProduct.Type,
    ) => Effect.Effect<Product, InvalidRequest | BodyTooLarge>
    readonly update: (
      id: ProductId,
      changes: typeof ProductChanges.Type,
    ) => Effect.Effect<Product, ProductNotFound>
    readonly remove: (id: ProductId) => Effect.Effect<void, ProductNotFound | ProductInUse>
  }
>()("products/Products") {
  static readonly layer = Layer.effect(
    Products,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const images = yield* ImageStorage
      const columns = sql.literal(
        `id, name, price_cents AS "priceCents", image_name AS "imageName", created_at AS "createdAt"`,
      )

      return {
        list: (query) =>
          Effect.orDie(paginate(sql, sql<Product>`SELECT ${columns} FROM products`, query)),

        find: (id) =>
          sql<Product>`SELECT ${columns} FROM products WHERE id = ${id}`.pipe(
            Effect.orDie,
            Effect.flatMap(([product]) =>
              product === undefined ? Effect.fail(notFound) : Effect.succeed(product),
            ),
          ),

        create: Effect.fnUntraced(function* ({ name, priceCents, image }) {
          const { size } = yield* Effect.orDie(fs.stat(image.path))
          if (ByteSize.isGreaterThan(size, maxImageSize)) {
            return yield* new BodyTooLarge({
              message: `The image is larger than ${ByteSize.format(maxImageSize)}`,
            })
          }
          const type = yield* recogniseImage(image.path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.orDie,
          )
          if (Option.isNone(type)) {
            return yield* new InvalidRequest({
              message: "payload.image: Expected a JPEG or PNG image",
            })
          }

          const imageName = newImageName(type.value)
          return yield* images.save(imageName, image.path).pipe(
            Effect.andThen(
              Effect.orDie(sql<Product>`
                INSERT INTO products (name, price_cents, image_name)
                VALUES (${name}, ${priceCents}, ${imageName})
                RETURNING ${columns}
              `),
            ),
            Effect.flatMap(([product]) =>
              product === undefined
                ? Effect.die(new Error("The new product was not returned"))
                : Effect.succeed(product),
            ),
            Effect.onError(() => images.remove(imageName)),
            // A client that leaves now must not stop this between the file and the product.
            Effect.uninterruptible,
          )
        }),

        update: (id, { name, priceCents }) =>
          sql<Product>`
            UPDATE products SET
              name = COALESCE(${name ?? null}, name),
              price_cents = COALESCE(${priceCents ?? null}, price_cents)
            WHERE id = ${id}
            RETURNING ${columns}
          `.pipe(
            Effect.orDie,
            Effect.flatMap(([product]) =>
              product === undefined ? Effect.fail(notFound) : Effect.succeed(product),
            ),
          ),

        // The product goes first, because the database may refuse, and then it needs its image.
        remove: (id) =>
          sql<Pick<Product, "imageName">>`
            DELETE FROM products WHERE id = ${id} RETURNING image_name AS "imageName"
          `.pipe(
            Effect.catch((error) =>
              constraintViolation(error)?.kind === "reference"
                ? Effect.fail(
                    new ProductInUse({
                      message:
                        "This product can't be deleted, because something still refers to it",
                    }),
                  )
                : Effect.die(error),
            ),
            Effect.flatMap(([deleted]) =>
              deleted === undefined ? Effect.fail(notFound) : images.remove(deleted.imageName),
            ),
            Effect.uninterruptible,
          ),
      }
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer))
}
