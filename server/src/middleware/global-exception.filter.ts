import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import { Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';
import { ZodSerializationException, ZodValidationException } from 'nestjs-zod';
import { ZodError } from 'zod';
import { RequestHeader } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { LockedKeyUnavailableError, lockedKeyHttpException } from 'src/utils/locked-read.js';
import { isHttpException, onRouteError } from 'src/utils/logger.js';
import { serverErrorDisplay } from 'src/utils/server-error-display.js';

const PRIVATE_NO_STORE_PATH =
  /^\/(?:api\/)?(?:icloud-sync\/edits\/evidence|system-config\/config-file\/(?:activation|reload))\/?$/i;

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter<Error> {
  constructor(
    private logger: LoggingRepository,
    private cls: ClsService,
  ) {
    this.logger.setContext(GlobalExceptionFilter.name);
  }

  catch(error: Error, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    this.handleError(http.getRequest<Request>(), http.getResponse<Response>(), error);
  }

  handleError(req: Request, res: Response, error: Error): void {
    const resolvedError = error instanceof LockedKeyUnavailableError ? lockedKeyHttpException(error) : error;
    const { canWrite } = onRouteError(req, res, resolvedError, this.logger);
    if (!canWrite) {
      return;
    }

    const { status, body } = this.serializeError(resolvedError);
    const retryAfter =
      (status === 429 || status === 503) &&
      'retryAfter' in body &&
      typeof body.retryAfter === 'number' &&
      body.retryAfter > 0
        ? String(body.retryAfter)
        : undefined;

    const cacheControl = PRIVATE_NO_STORE_PATH.test(req.path ?? '') ? 'private, no-store' : 'no-store';

    res
      .header({
        [RequestHeader.CorrelationId]: this.cls.getId(),
        'Content-Type': 'application/json',
        ...(retryAfter ? { 'Retry-After': retryAfter } : {}),
        'Cache-Control': cacheControl,
      })
      .status(status)
      .json(body);
  }

  private serializeError(error: Error): { status: number; body: Record<string, unknown> } {
    if (!isHttpException(error)) {
      return {
        status: 500,
        body: {
          message: 'Internal server error',
          displayError: serverErrorDisplay(500, {}),
        },
      };
    }

    const status = error.getStatus();
    if (error instanceof ZodValidationException || error instanceof ZodSerializationException) {
      const zodError = error.getZodError();
      if (zodError instanceof ZodError && zodError.issues.length > 0) {
        const validationPayload = { message: 'Validation failed', errors: zodError.issues };
        const errorCode =
          error instanceof ZodValidationException ? 'request_validation_failed' : 'response_validation_failed';
        return {
          status,
          body: {
            ...validationPayload,
            displayError: serverErrorDisplay(status, validationPayload, errorCode),
          },
        };
      }
    }

    const rawResponse = error.getResponse();
    const payload: Record<string, unknown> =
      typeof rawResponse === 'string' ? { message: rawResponse } : { ...(rawResponse as object) };

    if (!('error_description' in payload)) {
      delete payload.error;
    }
    delete payload.statusCode;

    return {
      status,
      body: {
        ...payload,
        displayError: serverErrorDisplay(status, payload),
      },
    };
  }
}
