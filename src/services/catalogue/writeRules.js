import { ApiError } from '../../utils/ApiError.js';
import { approvedImage, catalogueConflict } from './shared.js';

export function checkImages(images, origins) {
  if (images.some((image) => !approvedImage(image, origins))) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Images require a credential-free HTTPS URL on an approved media origin',
    );
  }
  if (images.filter(({ role }) => role === 'primary').length > 1) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Select at most one primary image');
  }
}

export function applyLifecycle(record, requested, slug) {
  if (record.status === 'archived') throw catalogueConflict('Archived records are read-only');
  if (!record.isNew && record.status === 'active' && slug && record.slug !== slug) {
    throw catalogueConflict('Published slugs are reserved for their existing URLs');
  }
  if (requested) record.status = requested;
}
