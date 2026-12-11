import { z } from 'zod';

const boundedDecimal = (max) =>
  z
    .string()
    .regex(/^[1-9]\d{0,3}$/)
    .transform(Number)
    .pipe(z.number().int().max(max));

export const paginationQuery = z.object({
  page: boundedDecimal(50).default(1),
  pageSize: boundedDecimal(48).default(12),
});

export function pageWindow({ page, pageSize }) {
  return { skip: (page - 1) * pageSize, limit: pageSize + 1 };
}
