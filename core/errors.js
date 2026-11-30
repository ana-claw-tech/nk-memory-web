export function invocationError(message, code, confirmationId = null) {
  const error = new Error(message);
  error.code = code;
  if (confirmationId) {
    error.confirmationId = confirmationId;
  }
  return error;
}
