import { expect } from 'vitest';

const makeErrorMatcher =
  (code: string, fallbackMessage: string) =>
  (message: any = null) => ({
    message: message ?? expect.anything(),
    displayError: {
      version: 1,
      code,
      args: {},
      fallback: {
        locale: 'en',
        message: fallbackMessage,
      },
    },
  });

export const errorDto = {
  badRequest: makeErrorMatcher('http_bad_request', 'This request could not be accepted.'),
  notFound: makeErrorMatcher('http_not_found', 'The requested resource is unavailable.'),
  unauthorized: makeErrorMatcher('http_unauthorized', 'Authentication is required for this request.'),
  forbidden: makeErrorMatcher('http_forbidden', 'This request is not permitted.'),
  conflict: makeErrorMatcher('http_conflict', 'This request conflicts with the current state.'),
};
