import { Effect, Layer, Logger } from "effect"
import { AppConfig } from "./config.ts"

/** JSON lines in production, readable output everywhere else. */
export const LoggingLive = Layer.unwrap(
  Effect.map(AppConfig, ({ production }) =>
    Logger.layer([production ? Logger.consoleJson : Logger.consolePretty()]),
  ),
)
