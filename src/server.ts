import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "./api.ts"
import { HealthHandlers } from "./core/health.ts"
import { serveApi } from "./core/http.ts"
import { OrdersModule } from "./modules/orders/handlers.ts"
import { ProductsModule } from "./modules/products/handlers.ts"
import { UsersModule } from "./modules/users/handlers.ts"

/** Every module's handlers. The users module also gives the others their login checks. */
const Handlers = Layer.mergeAll(HealthHandlers, ProductsModule, OrdersModule).pipe(
  Layer.provideMerge(UsersModule),
)

/** The whole API with its handlers. The tests serve this too. */
export const Routes = serveApi(Api).pipe(Layer.provide(Handlers))

export const Server = HttpRouter.serve(Routes, {
  // core/http.ts logs requests itself.
  disableLogger: true,
})
