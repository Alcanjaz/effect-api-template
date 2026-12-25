import { existsSync } from "node:fs"
import { NodeRuntime } from "@effect/platform-node"
import { Data, Effect, Layer, Option, Schema } from "effect"
import { AppConfig } from "./core/config.ts"
import { ConfiguredDatabase, developmentFolder } from "./core/database.ts"
import { LoggingLive } from "./core/logging.ts"
import { Email } from "./modules/users/endpoints.ts"
import { grantAdmin } from "./modules/users/users.ts"

class GrantFailed extends Data.TaggedError("GrantFailed")<{ readonly message: string }> {}

/**
 * Makes a user an admin: `pnpm admin:grant <email>`.
 *
 * It picks its database the way the server does, and says which one that was, so forgetting
 * DATABASE_URL doesn't go unnoticed. It never creates or migrates a database.
 */
const program = Effect.gen(function* () {
  const { databaseUrl } = yield* AppConfig
  const email = yield* Schema.decodeUnknownEffect(Email)(process.argv[2]).pipe(
    Effect.mapError(() => new GrantFailed({ message: "Usage: pnpm admin:grant <email>" })),
  )
  const isLocal = Option.isNone(databaseUrl)
  if (isLocal && !existsSync(developmentFolder)) {
    return yield* new GrantFailed({
      message: `There is no development database in ${developmentFolder} yet. Run \`pnpm dev\` and sign up first, or set DATABASE_URL.`,
    })
  }
  const database = isLocal
    ? `the development database in ${developmentFolder}`
    : "the database in DATABASE_URL"
  if (!(yield* grantAdmin(email).pipe(Effect.provide(ConfiguredDatabase)))) {
    return yield* new GrantFailed({
      message: `No user has the email ${email} in ${database}. Sign up first.`,
    })
  }
  return yield* Effect.logInfo(`${email} is now an admin in ${database}`)
})

program.pipe(
  Effect.provide(LoggingLive.pipe(Layer.provideMerge(AppConfig.layer))),
  NodeRuntime.runMain,
)
