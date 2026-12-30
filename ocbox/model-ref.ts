// Profile refs are identifiers, never URLs, package names or paths to provider configuration.
export const modelPattern = "^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*#[A-Za-z0-9_-]+$"
export const isProfileModel = (ref: unknown): ref is string => typeof ref === "string" && new RegExp(modelPattern).test(ref)
