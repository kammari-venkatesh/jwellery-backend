import { ApiError } from './ApiError.js';

// Resource-specific codes extend the public envelope without changing the shared base constants.
export const invalidCredentials = () =>
  new ApiError(401, 'INVALID_CREDENTIALS', 'Email or credentials were not accepted');
export const unauthorized = () => new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue');
export const forbidden = () =>
  new ApiError(403, 'FORBIDDEN', 'You do not have access to this resource');
export const invalidChallenge = () =>
  new ApiError(400, 'TOKEN_INVALID', 'This link is invalid or has expired');
