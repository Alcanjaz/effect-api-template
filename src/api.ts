import { HttpApi, OpenApi } from "effect/http-api"
import { apiId } from "./core/group-api.ts"
import { HealthGroup } from "./core/health.ts"
import { ImagesGroup, ProductsGroup } from "./modules/products/endpoints.ts"
import { AuthGroup, UsersGroup } from "./modules/users/endpoints.ts"

/** The whole API contract. Add each module's group here and its handlers in server.ts. */
export const Api = HttpApi.make(apiId)
  .add(HealthGroup, AuthGroup, UsersGroup, ProductsGroup, ImagesGroup)
  .annotate(OpenApi.Title, "Shop API")
