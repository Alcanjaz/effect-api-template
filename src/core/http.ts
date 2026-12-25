import { Cause, Clock, Effect, Layer } from "effect"
import { SecureRandom } from "effect/crypto"
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { type HttpApi, HttpApiBuilder, type HttpApiGroup, HttpApiScalar } from "effect/http-api"
import { AppConfig } from "./config.ts"
import { InternalError, RouteNotFound } from "./errors.ts"

const errorResponse = (error: InternalError | RouteNotFound, status: number) =>
  HttpServerResponse.jsonUnsafe({ _tag: error._tag, message: error.message }, { status })

/**
 * Wraps every request: gives it an id, logs one line about it, and turns anything
 * unexpected into a 500 that says nothing about the cause. The cause goes to the log.
 */
const RequestContext = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const requestId = SecureRandom.uuidV4Unsafe()
      const startedAt = yield* Clock.currentTimeMillis

      return yield* httpEffect.pipe(
        Effect.catchCauseIf(
          // An interrupted request was cancelled, so there is nobody to answer.
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logError("Unexpected failure", cause).pipe(
              Effect.as(errorResponse(new InternalError({ message: "Something went wrong" }), 500)),
            ),
        ),
        Effect.map(HttpServerResponse.setHeader("x-request-id", requestId)),
        Effect.tap((response) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.logInfo("Request").pipe(
              Effect.annotateLogs({
                method: request.method,
                // The query string is left out because it can hold private values.
                path: request.url.split("?")[0],
                status: response.status,
                durationMs: now - startedAt,
              }),
            ),
          ),
        ),
        Effect.annotateLogs({ requestId }),
      )
    }),
  { global: true },
)

const Cors = Layer.unwrap(
  Effect.map(AppConfig, ({ corsOrigins }) =>
    // Pass a function, not the list: Effect reads an empty list as "allow every origin".
    HttpRouter.middleware(
      HttpMiddleware.cors({ allowedOrigins: (origin) => corsOrigins.includes(origin) }),
      { global: true },
    ),
  ),
)

const NotFound = HttpRouter.add(
  "*",
  "/*",
  Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
    errorResponse(
      new RouteNotFound({ message: `No route for ${request.method} ${request.url.split("?")[0]}` }),
      404,
    ),
  ),
)

/** Serves an API with its docs and everything all endpoints share. */
export const serveApi = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(api, { openapiPath: "/openapi.json" }),
    HttpApiScalar.layer(api, { path: "/docs" }),
    NotFound,
    Cors,
    RequestContext,
  )
