import { Context, Effect, Layer, Schema, SchemaIssue } from "effect"
import { HttpIncomingMessage } from "effect/http"
import { HttpApiError, HttpApiMiddleware } from "effect/http-api"

/**
 * Every error response has this shape: a `_tag` for code and a `message` for people.
 * Modules declare their own errors the same way, with `Schema.TaggedError` and a status.
 */
export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()("InvalidRequest", { message: Schema.String }, { httpApiStatus: 400 }) {}

export class RouteNotFound extends Schema.TaggedError<
  RouteNotFound,
  { readonly brand: unique symbol }
>()("RouteNotFound", { message: Schema.String }, { httpApiStatus: 404 }) {}

export class UnsupportedMediaType extends Schema.TaggedError<
  UnsupportedMediaType,
  { readonly brand: unique symbol }
>()("UnsupportedMediaType", { message: Schema.String }, { httpApiStatus: 415 }) {}

export class BodyTooLarge extends Schema.TaggedError<
  BodyTooLarge,
  { readonly brand: unique symbol }
>()("BodyTooLarge", { message: Schema.String }, { httpApiStatus: 413 }) {}

export class InternalError extends Schema.TaggedError<
  InternalError,
  { readonly brand: unique symbol }
>()("InternalError", { message: Schema.String }, { httpApiStatus: 500 }) {}

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Describes a request that doesn't match an endpoint's schemas, naming each bad field. */
export const invalidRequest = (error: HttpApiError.HttpApiSchemaError) =>
  new InvalidRequest({
    message: formatIssues(error.cause.issue)
      .issues.map((issue) => {
        const path = (issue.path ?? []).map((part) =>
          String(typeof part === "object" ? part.key : part),
        )
        return `${[error.kind.toLowerCase(), ...path].join(".")}: ${issue.message}`
      })
      .join("; "),
  })

/** These two kinds mean our own response was wrong, which is a 500 and not a bad request. */
export const isRequestFault = (error: HttpApiError.HttpApiSchemaError) =>
  error.kind !== "Body" && error.kind !== "ResponseHeaders"

/**
 * Declares `InvalidRequest` and `BodyTooLarge` on a group, so the docs and the typed client
 * know about them. Without it the server still answers with both, but undocumented.
 *
 * It also lets an endpoint replace `defaultBodyLimit` from http.ts, with
 * `.annotate(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(1))`. Without it that
 * annotation does nothing.
 */
export class RequestErrors extends HttpApiMiddleware.Service<RequestErrors>()(
  "core/RequestErrors",
  { error: [InvalidRequest, BodyTooLarge] },
) {
  static readonly layer = Layer.succeed(RequestErrors, (handler, { endpoint }) => {
    const limit = Context.get(endpoint.annotations, HttpIncomingMessage.MaxBodySize)
    const answered = Effect.mapError(handler, (error) =>
      HttpApiError.HttpApiSchemaError.is(error) && isRequestFault(error)
        ? invalidRequest(error)
        : error,
    )
    return limit === undefined
      ? answered
      : Effect.provideService(answered, HttpIncomingMessage.MaxBodySize, limit)
  })
}
