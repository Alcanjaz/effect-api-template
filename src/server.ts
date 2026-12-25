import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "./api.ts"
import { HealthHandlers } from "./core/health.ts"
import { serveApi } from "./core/http.ts"
import { UsersModule } from "./modules/users/handlers.ts"

/** Every module's handlers. */
const Handlers = Layer.mergeAll(HealthHandlers, UsersModule)

/** The whole API with its handlers. The tests serve this too. */
export const Routes = serveApi(Api).pipe(Layer.provide(Handlers))

export const Server = HttpRouter.serve(Routes, {
  // core/http.ts logs requests itself.
  disableLogger: true,
})
