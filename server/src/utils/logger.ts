import { HttpException } from '@nestjs/common';
import { Request, Response } from 'express';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

const BUILTIN_ERROR_NAMES = [
  [TypeError, 'TypeError'],
  [RangeError, 'RangeError'],
  [SyntaxError, 'SyntaxError'],
  [ReferenceError, 'ReferenceError'],
  [URIError, 'URIError'],
  [EvalError, 'EvalError'],
  [AggregateError, 'AggregateError'],
] as const;

const isClientDisconnect = (req: Request): boolean => req.destroyed && !req.complete;

export const isHttpException = (error: Error): error is HttpException => error instanceof HttpException;

export const isConnectionAbortedError = (error: Error | any): boolean => error.code === 'ECONNABORTED';

const safeErrorLabel = (error: Error): string => {
  for (const [Constructor, label] of BUILTIN_ERROR_NAMES) {
    if (error instanceof Constructor) {
      return label;
    }
  }
  return 'Error';
};

export const onRouteError = (
  req: Request | undefined,
  res: Response,
  error: Error,
  logger: LoggingRepository,
): { canWrite: boolean } => {
  if (res.headersSent || isConnectionAbortedError(error) || (req && isClientDisconnect(req))) {
    logger.debug('Client aborted request');
    return { canWrite: false };
  }

  if (isHttpException(error)) {
    logger.debug(`HttpException(${error.getStatus()})`);
    return { canWrite: true };
  }

  if (error instanceof Error) {
    logger.error(`Unknown route error\n${safeErrorLabel(error)}`);
    return { canWrite: true };
  }

  return { canWrite: true };
};
