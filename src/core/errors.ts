import { Effect, Schema, SchemaIssue } from "effect"
import { type HttpApiError, HttpApiMiddleware } from "effect/http-api"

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
 * Declares `InvalidRequest` on a group, so the docs and the typed client know about it.
 * Without it the server still answers with `InvalidRequest`, but undocumented.
 */
export class RequestErrors extends HttpApiMiddleware.Service<RequestErrors>()(
  "core/RequestErrors",
  { error: InvalidRequest },
) {
  static readonly layer = HttpApiMiddleware.layerSchemaErrorTransform(RequestErrors, (error) =>
    Effect.fail(isRequestFault(error) ? invalidRequest(error) : error),
  )
}
