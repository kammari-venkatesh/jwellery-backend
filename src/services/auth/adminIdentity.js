import { isSafePasswordInput } from './password.js';

const accountPrefix = 'admin:';
const localAdminDatabase = 'ayra_admin_dev';
export const adminUsernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export function adminAccountKey(username) {
  // This namespace cannot collide with a valid customer email and uses the existing unique index.
  return accountPrefix + username;
}

export function adminUsername(accountKey) {
  return accountKey?.startsWith(accountPrefix) ? accountKey.slice(accountPrefix.length) : null;
}

export function isStrongAdminPassword(password, minimumLength = 15) {
  return isSafePasswordInput(password) && [...password].length >= minimumLength;
}

export function isLocalAdminDatabase(uri, dbName) {
  return (
    dbName === localAdminDatabase &&
    /^mongodb:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/ayra_admin_dev(?:\?[^#\s]+)?$/.test(
      uri,
    )
  );
}
