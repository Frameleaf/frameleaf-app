import { expect } from 'vitest';

type ValidationIssue = {
  path: ReadonlyArray<string | number>;
  message: string;
};

const FALLBACK_EN_MESSAGE = 'This request could not be accepted.';

const createDisplayError = (code: string) => ({
  version: 1,
  code,
  args: {},
  fallback: {
    locale: 'en',
    message: FALLBACK_EN_MESSAGE,
  },
});

const createBadRequestMatcher = (message: any = null) => ({
  message: message ?? expect.anything(),
  displayError: createDisplayError('http_bad_request'),
});

const createValidationErrorMatcher = (issues?: ReadonlyArray<ValidationIssue>) => ({
  message: 'Validation failed',
  errors: issues ? expect.arrayContaining(issues.map((issue) => expect.objectContaining(issue))) : expect.any(Array),
  displayError: createDisplayError('request_validation_failed'),
});

export const errorDto = {
  badRequest: createBadRequestMatcher,
  validationError: createValidationErrorMatcher,
};
