/** Parse route inputs once and forward Zod failures to the shared error handler. */
export function validateRequest(schema) {
  return (req, res, next) => {
    res.locals.input = schema.parse({ params: req.params, query: req.query, body: req.body });
    next();
  };
}
