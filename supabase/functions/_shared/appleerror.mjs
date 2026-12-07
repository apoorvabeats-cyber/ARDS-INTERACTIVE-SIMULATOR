// The one error type of the Apple verification code (applejws.mjs, applechain.mjs). retryable = the verdict could not be reached (a certificate-status responder was unreachable, Apple was down):
// the caller answers 5xx so the sender tries again, and NOTHING is granted meanwhile.
export class AppleVerifyError extends Error {
  constructor(code, { retryable = false, cause } = {}) { super(code); this.name = "AppleVerifyError"; this.code = code; this.retryable = retryable; if (cause) this.cause = cause; }
}
