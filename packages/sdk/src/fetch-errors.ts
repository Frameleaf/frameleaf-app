import { HttpError } from './runtime.js';

export interface ApiValidationError {
  code: string;
  path: (string | number)[];
  message: string;
}

export interface ApiExceptionResponse {
  message: string;
  error?: string;
  statusCode: number;
  errors?: ApiValidationError[];
}

export interface ApiHttpError extends HttpError {
  data: ApiExceptionResponse;
}

export const isHttpError = (value: unknown): value is ApiHttpError => value instanceof HttpError;

export class MalformedResponseError extends Error {
  override readonly name = 'MalformedResponseError';

  constructor(
    reason: string,
    readonly url: string,
    readonly status: number,
    readonly contentType: string | null,
  ) {
    const mediaType = contentType ?? 'none';
    super(`${reason} (${url}, HTTP ${status}, content-type: ${mediaType})`);
  }
}

export const isMalformedResponseError = (value: unknown): value is MalformedResponseError =>
  value instanceof MalformedResponseError;
