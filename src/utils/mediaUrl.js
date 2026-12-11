// Accept references only. The API never dereferences a media URL.
export function parseMediaUrl(value) {
  if (typeof value !== 'string') return null;
  const authority = /^https:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || /[?#\\\s\p{Cc}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}
