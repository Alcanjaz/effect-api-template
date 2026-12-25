import { HttpApi, type HttpApiGroup } from "effect/http-api"

export const apiId = "api"

/**
 * An API holding a single group, for building that group's handlers.
 *
 * Effect finds handlers by API id and group name, so a module can implement its group
 * without importing the full API. That is what lets modules be deleted freely.
 *
 * Middleware belongs on the group for the same reason. A group whose endpoints take input
 * should add `.middleware(RequestErrors)`, so its docs and client include those errors.
 */
export const groupApi = <Group extends HttpApiGroup.Constraint>(group: Group) =>
  HttpApi.make(apiId).add(group)
