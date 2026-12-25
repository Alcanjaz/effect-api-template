import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "./api.ts"
import { HealthHandlers } from "./core/health.ts"
import { serveApi } from "./core/http.ts"

/** Every module's handlers. */
const Handlers = Layer.mergeAll(HealthHandlers)

export const Server = HttpRouter.serve(serveApi(Api).pipe(Layer.provide(Handlers)), {
  // core/http.ts logs requests itself.
  disableLogger: true,
})
