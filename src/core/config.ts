import { Config, Context, Layer, Schema } from "effect"

const isOrigin = (value: string) => URL.canParse(value) && new URL(value).origin === value

const Origin = Schema.String.check(
  Schema.makeFilter((value: string) =>
    isOrigin(value) ? undefined : "must be an origin such as https://example.com, with no path",
  ),
)

/** Settings read from the environment. The server refuses to start if one is invalid. */
export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly port: number
    readonly corsOrigins: ReadonlyArray<string>
    readonly production: boolean
  }
>()("core/AppConfig") {
  static readonly layer = Layer.effect(
    AppConfig,
    Config.all({
      port: Config.Port("PORT").pipe(Config.withDefault(3000)),
      corsOrigins: Config.Array(Origin, "CORS_ORIGINS").pipe(Config.withDefault([])),
      production: Config.String("NODE_ENV").pipe(
        Config.withDefault("development"),
        Config.map((env) => env === "production"),
      ),
    }),
  )
}
