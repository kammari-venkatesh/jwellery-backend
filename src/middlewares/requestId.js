import { randomUUID } from 'node:crypto';

import { REQUEST_ID_HEADER } from '../constants/api.js';

/** Accept a caller's ID only if it is short and harmless to echo and log. */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function requestId() {
  return (req, res, next) => {
    const incoming = req.get(REQUEST_ID_HEADER);
    req.id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.set(REQUEST_ID_HEADER, req.id);
    next();
  };
}
