/**
 * `Content-Disposition: attachment` carrying the original filename, per
 * RFC 6266 and RFC 8187.
 *
 * The filename is user-supplied, so it is never placed in the header as-is:
 *
 *   - `filename*` is percent-encoded UTF-8. `encodeURIComponent` leaves
 *     `'()*` alone, and `'` is RFC 8187's own delimiter, so those four are
 *     encoded here as well.
 *   - `filename` is the fallback for clients that ignore `filename*`: printable
 *     ASCII only, with `"` and `\` replaced, so it cannot close the quoted
 *     string or smuggle a second parameter.
 */
export function attachmentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
