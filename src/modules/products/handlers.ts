import { ByteSize, Effect, Layer, Option } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { RequestErrors } from "../../core/errors.ts"
import { groupApi } from "../../core/group-api.ts"
import { ImageNotFound, ImagesGroup, ProductsGroup } from "./endpoints.ts"
import { ImageStorage, mediaType } from "./images.ts"
import { Products } from "./products.ts"

const ProductsHandlers = HttpApiBuilder.group(groupApi(ProductsGroup), "products", (handlers) =>
  Effect.gen(function* () {
    const products = yield* Products
    return handlers
      .handle("list", ({ query }) => products.list(query))
      .handle("get", ({ params }) => products.find(params.id))
      .handle("create", ({ payload }) => products.create(payload))
      .handle("update", ({ params, payload }) => products.update(params.id, payload))
      .handle("delete", ({ params }) => products.remove(params.id))
  }),
)

const ImagesHandlers = HttpApiBuilder.group(groupApi(ImagesGroup), "images", (handlers) =>
  Effect.gen(function* () {
    const images = yield* ImageStorage
    return handlers.handle("get", ({ params }) =>
      Effect.flatMap(
        images.read(params.name),
        Option.match({
          onNone: () =>
            Effect.fail(new ImageNotFound({ message: "There is no image with this name" })),
          onSome: ({ size, content }) =>
            Effect.succeed(
              HttpServerResponse.stream(content, {
                contentType: mediaType(params.name),
                contentLength: ByteSize.toNumberUnsafe(size),
                // Browsers must take our word for the type, and never guess that it is a page.
                headers: { "x-content-type-options": "nosniff" },
              }),
            ),
        }),
      ),
    )
  }),
)

/** The module's handlers. They need the login checks, which the users module provides. */
export const ProductsModule = Layer.mergeAll(ProductsHandlers, ImagesHandlers).pipe(
  Layer.provide([Products.layer, RequestErrors.layer]),
  Layer.provide(ImageStorage.layerDisk),
)
