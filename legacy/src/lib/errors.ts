export type FieldErrors = Record<string, string>;

/** Domain error mapped to an HTTP status with a stable machine code. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: FieldErrors | undefined;
  readonly details: unknown;
  constructor(
    status: number,
    code: string,
    message: string,
    fields?: FieldErrors,
    details?: unknown,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.details = details;
  }
}

export const badRequest = (message: string, fields?: FieldErrors) =>
  new AppError(400, 'validation_failed', message, fields);
export const unauthorized = () => new AppError(401, 'unauthenticated', 'Sign in to continue.');
export const forbidden = (message = 'You do not have permission to do that.') =>
  new AppError(403, 'forbidden', message);
/** Generic not-found used for missing AND cross-tenant ids so existence is never leaked. */
export const notFound = () => new AppError(404, 'not_found', 'Not found.');
export const conflict = (message: string, details?: unknown) =>
  new AppError(409, 'conflict', message, undefined, details);
export const tooMany = () =>
  new AppError(429, 'rate_limited', 'Too many requests. Wait a moment and try again.');
export const gated = (message: string) => new AppError(501, 'feature_gated', message);
