import { Schema, SchemaTransformation } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { RequireAdmin, RequireUser, User, UserId } from "../../core/auth.ts"
import { RequestErrors } from "../../core/errors.ts"

export class EmailTaken extends Schema.TaggedError<EmailTaken, { readonly brand: unique symbol }>()(
  "EmailTaken",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class InvalidCredentials extends Schema.TaggedError<
  InvalidCredentials,
  { readonly brand: unique symbol }
>()("InvalidCredentials", { message: Schema.String }, { httpApiStatus: 401 }) {}

export class TooManyLogins extends Schema.TaggedError<
  TooManyLogins,
  { readonly brand: unique symbol }
>()("TooManyLogins", { message: Schema.String }, { httpApiStatus: 429 }) {}

export class TooManySignups extends Schema.TaggedError<
  TooManySignups,
  { readonly brand: unique symbol }
>()("TooManySignups", { message: Schema.String }, { httpApiStatus: 429 }) {}

export class UserNotFound extends Schema.TaggedError<
  UserNotFound,
  { readonly brand: unique symbol }
>()("UserNotFound", { message: Schema.String }, { httpApiStatus: 404 }) {}

/** The HTML standard's rule, the one browsers apply to `<input type="email">`. */
const emailPattern =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/

/** Lowercased while decoding, so everything after this sees one spelling per account. */
export const Email = Schema.String.check(
  Schema.isPattern(emailPattern, { expected: "an email address" }),
  Schema.isMaxLength(254),
).pipe(Schema.decode(SchemaTransformation.toLowerCase()))

const NewPassword = Schema.RedactedFromValue(
  Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(128)),
)

export const AuthGroup = HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("signup", "/auth/signup", {
      payload: Schema.Struct({ email: Email, password: NewPassword }),
      success: User.pipe(HttpApiSchema.status(201)),
      error: [EmailTaken, TooManySignups],
    }),
    HttpApiEndpoint.post("login", "/auth/login", {
      // Takes any password, so that changing the rules for new ones never locks anyone out.
      payload: Schema.Struct({ email: Email, password: Schema.RedactedFromValue(Schema.String) }),
      success: Schema.Struct({ accessToken: Schema.RedactedFromValue(Schema.String) }),
      error: [InvalidCredentials, TooManyLogins],
    }),
  )
  .middleware(RequestErrors)

export const UsersGroup = HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("me", "/users/me", { success: User }).middleware(RequireUser),
    HttpApiEndpoint.delete("deleteMe", "/users/me", {
      success: HttpApiSchema.NoContent,
    }).middleware(RequireUser),
    HttpApiEndpoint.delete("delete", "/users/:id", {
      params: { id: UserId },
      success: HttpApiSchema.NoContent,
      error: UserNotFound,
    }).middleware(RequireAdmin),
  )
  .middleware(RequestErrors)
