// Worker refs are identifiers, never URLs or paths to provider configuration.
export const modelPattern = "^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*#[A-Za-z0-9_-]+$"
export const isWorkerModel = (ref: unknown): ref is string => typeof ref === "string" && new RegExp(modelPattern).test(ref)
