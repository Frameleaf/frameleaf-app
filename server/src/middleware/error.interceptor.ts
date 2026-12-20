import {
  CallHandler,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable, catchError, throwError } from 'rxjs';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { LockedKeyUnavailableError, lockedKeyHttpException } from 'src/utils/locked-read.js';
import { isHttpException, onRouteError } from 'src/utils/logger.js';
import { routeToErrorMessage } from 'src/utils/misc.js';

@Injectable()
export class ErrorInterceptor implements NestInterceptor {
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(ErrorInterceptor.name);
  }

  intercept(context: ExecutionContext, next: CallHandler<any>): Observable<any> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    return next
      .handle()
      .pipe(
        catchError((error) =>
          throwError(() => this.translateError(error, request, response, context.getHandler().name)),
        ),
      );
  }

  private translateError(error: any, request: Request, response: Response, handlerName: string): Error {
    if (isHttpException(error)) {
      return error;
    }

    if (error instanceof LockedKeyUnavailableError) {
      return lockedKeyHttpException(error);
    }

    onRouteError(request, response, error, this.logger);
    return new InternalServerErrorException(routeToErrorMessage(handlerName));
  }
}
