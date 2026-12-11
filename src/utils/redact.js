const CONNECTION_STRING_CREDENTIALS = /(mongodb(?:\+srv)?:\/\/)[^@/\s]+@/gi;

/** Removes credentials from any MongoDB connection string embedded in a message. */
export function redactConnectionStrings(text) {
  return String(text).replace(CONNECTION_STRING_CREDENTIALS, '$1[REDACTED]@');
}

/** Safe, minimal error description for logs (no stack for expected infrastructure errors). */
export function describeError(error) {
  return {
    name: error?.name ?? 'Error',
    message: redactConnectionStrings(error?.message ?? String(error)),
  };
}
