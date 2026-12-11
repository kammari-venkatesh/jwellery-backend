/** Sends the standard success envelope: { success, data, [meta], requestId }. */
export function sendSuccess(req, res, data, { status = 200, meta } = {}) {
  return res.status(status).json({
    success: true,
    data,
    ...(meta ? { meta } : {}),
    requestId: req.id,
  });
}
