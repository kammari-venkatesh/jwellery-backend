import { slugInput } from '../../validation/catalogue.js';
import { approvedImage } from './shared.js';

function displayText(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength || /\p{Cc}/u.test(value)) return null;
  return value.trim() || null;
}

export function publicProductDisplay(product, mediaOrigins) {
  const name = displayText(product.name, 180);
  if (!name) return null;
  const slug = slugInput.safeParse(product.slug);
  const primary = Array.isArray(product.images)
    ? product.images.find(
        (image) =>
          image?.role === 'primary' &&
          typeof image.url === 'string' &&
          image.url.length <= 2048 &&
          approvedImage(image, mediaOrigins),
      )
    : undefined;
  return {
    name,
    slug: slug.success ? slug.data : null,
    image: primary
      ? { url: primary.url, alt: displayText(primary.alt, 250), role: 'primary' }
      : null,
  };
}

/** Call only for an existing account-owned record. Prior publication permits a name-only label. */
export function retainedProductDisplay(product) {
  if (
    !product ||
    product.demonstration ||
    !['active', 'archived'].includes(product.status) ||
    !(product.publishedAt instanceof Date) ||
    !Number.isFinite(product.publishedAt.getTime())
  )
    return null;

  const name = displayText(product.name, 180);
  return name ? { name, slug: null, image: null } : null;
}

export function describeVariant(options) {
  const finish = displayText(options?.finish, 100);
  const size = displayText(options?.size, 100);
  const length = options?.lengthMm;
  const other = Array.isArray(options?.other)
    ? options.other.slice(0, 8).flatMap((option) => {
        const name = displayText(option?.name, 100);
        const value = displayText(option?.value, 100);
        return name && value ? [[name.replaceAll('-', ' '), value]] : [];
      })
    : [];
  other.sort(([first], [second]) => first.localeCompare(second, 'en'));

  return (
    [
      finish,
      size && 'Size ' + size,
      Number.isSafeInteger(length) && length > 0 && length + ' mm',
      ...other.map(([name, value]) => name + ': ' + value),
    ]
      .filter(Boolean)
      .join(' · ') || null
  );
}
