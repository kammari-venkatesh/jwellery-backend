import mongoose from 'mongoose';

import { ApiError } from '../../utils/ApiError.js';
import { parseMediaUrl } from '../../utils/mediaUrl.js';

export const MAX_VARIANTS = 48;
export const QUERY_MS = 3500;

export function requireCatalogueDatabase(_req, _res, next) {
  if (mongoose.connection.readyState !== 1) {
    throw ApiError.serviceUnavailable('Catalogue database is unavailable');
  }
  next();
}

export function paginationMeta({ page, pageSize }, totalItems) {
  const totalPages = Math.ceil(totalItems / pageSize);
  return { page, pageSize, totalItems, totalPages, hasNextPage: page < 50 && page < totalPages };
}

export async function pagedRows(Model, stages, sort, paging) {
  const [{ rows = [], count = [] } = {}] = await Model.aggregate([
    ...stages,
    {
      $facet: {
        rows: [
          { $sort: sort },
          { $skip: (paging.page - 1) * paging.pageSize },
          { $limit: paging.pageSize },
        ],
        count: [{ $count: 'value' }],
      },
    },
  ]).option({ maxTimeMS: QUERY_MS });
  return { rows, meta: paginationMeta(paging, count[0]?.value ?? 0) };
}

export function requireRecord(record, message) {
  if (!record) throw ApiError.notFound(message);
  return record;
}

export function catalogueConflict(message) {
  return new ApiError(409, 'CATALOGUE_CONFLICT', message);
}

export function approvedImage(image, origins) {
  const url = parseMediaUrl(image?.url);
  return Boolean(url && origins.includes(url.origin));
}

export function imageReferences(images, origins) {
  return (images ?? [])
    .filter((image) => approvedImage(image, origins))
    .map(({ url, alt, role }) => ({ url, alt, role: role ?? 'other' }));
}
