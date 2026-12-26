import { ByteSize, Schema, SchemaTransformation } from "effect"
import { HttpIncomingMessage, Multipart } from "effect/http"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { RequireAdmin } from "../../core/auth.ts"
import { BodyTooLarge, InvalidRequest, RequestErrors } from "../../core/errors.ts"
import { PageQuery, pageOf } from "../../core/pagination.ts"

export class ProductNotFound extends Schema.TaggedError<
  ProductNotFound,
  { readonly brand: unique symbol }
>()("ProductNotFound", { message: Schema.String }, { httpApiStatus: 404 }) {}

export class ProductInUse extends Schema.TaggedError<
  ProductInUse,
  { readonly brand: unique symbol }
>()("ProductInUse", { message: Schema.String }, { httpApiStatus: 409 }) {}

export class ImageNotFound extends Schema.TaggedError<
  ImageNotFound,
  { readonly brand: unique symbol }
>()("ImageNotFound", { message: Schema.String }, { httpApiStatus: 404 }) {}

export const ProductId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("ProductId"))
export type ProductId = typeof ProductId.Type

/**
 * The only names there are, because the server makes them all. Nothing else gets as far as
 * the storage, so a name can't point outside it.
 */
export const ImageName = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|png)$/, {
    expected: "the imageName of a product",
  }),
).pipe(Schema.brand("ImageName"))
export type ImageName = typeof ImageName.Type

/** Postgres can't store a NUL in text, and no other control character belongs in a name. */
const ProductName = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^\P{Cc}*$/u, { expected: "text without control characters" }),
)

/** Up to what the database column holds. */
const PriceCents = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 31 - 1 }))

/** Digits only, because `Number("")` is 0 and a forgotten price shouldn't make a product free. */
const PriceCentsFromText = Schema.String.check(
  Schema.isPattern(/^\d+$/, { expected: "a whole number that is 0 or more" }),
).pipe(Schema.decodeTo(PriceCents, SchemaTransformation.numberFromString))

export const Product = Schema.Struct({
  id: ProductId,
  name: Schema.String,
  priceCents: Schema.Int,
  imageName: ImageName,
  createdAt: Schema.DateFromString,
})
export type Product = typeof Product.Type

export const NewProduct = Schema.Struct({
  name: ProductName,
  priceCents: PriceCentsFromText,
  image: Multipart.SingleFileSchema,
})

export const ProductChanges = Schema.Struct({
  name: Schema.optionalKey(ProductName),
  priceCents: Schema.optionalKey(PriceCents),
}).check(Schema.isMinProperties(1, { expected: "a name, a priceCents or both" }))

export const maxImageSize = ByteSize.mebibytes(5)
/** The whole form: the image, the other fields and what separates them. */
const maxFormSize = ByteSize.sum(maxImageSize, ByteSize.kibibytes(64))

const params = { id: ProductId }

export const ProductsGroup = HttpApiGroup.make("products")
  .add(
    HttpApiEndpoint.get("list", "/products", { query: PageQuery, success: pageOf(Product) }),
    HttpApiEndpoint.get("get", "/products/:id", {
      params,
      success: Product,
      error: ProductNotFound,
    }),
    HttpApiEndpoint.post("create", "/products", {
      payload: NewProduct.pipe(HttpApiSchema.asMultipart()),
      success: Product.pipe(HttpApiSchema.status(201)),
      // What is wrong with an image is only known once it has been looked into.
      error: [InvalidRequest, BodyTooLarge],
    })
      .annotate(HttpIncomingMessage.MaxBodySize, maxFormSize)
      .middleware(RequireAdmin),
    HttpApiEndpoint.patch("update", "/products/:id", {
      params,
      payload: ProductChanges,
      success: Product,
      error: ProductNotFound,
    })
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
      .middleware(RequireAdmin),
    HttpApiEndpoint.delete("delete", "/products/:id", {
      params,
      success: HttpApiSchema.NoContent,
      error: [ProductNotFound, ProductInUse],
    }).middleware(RequireAdmin),
  )
  .middleware(RequestErrors)

export const ImagesGroup = HttpApiGroup.make("images")
  .add(
    HttpApiEndpoint.get("get", "/images/:name", {
      params: { name: ImageName },
      success: HttpApiSchema.StreamUint8Array({ contentType: ["image/jpeg", "image/png"] }),
      error: ImageNotFound,
    }),
  )
  .middleware(RequestErrors)
