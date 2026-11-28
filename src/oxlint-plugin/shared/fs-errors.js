const FS_READ_ERROR_CODES = new Set([
  "EACCES",
  "EISDIR",
  "ENOENT",
  "ENOTDIR",
  "EPERM",
]);

export function isFsReadError(cause) {
  return (
    typeof cause === "object" &&
    cause !== null &&
    FS_READ_ERROR_CODES.has(cause.code)
  );
}
