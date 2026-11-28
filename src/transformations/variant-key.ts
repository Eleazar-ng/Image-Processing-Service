/** Where a variant's output lives in object storage. Server-controlled values only. */
export function buildVariantKey(
  ownerId: string,
  variantId: string,
  extension: string,
): string {
  return `users/${ownerId}/variants/${variantId}.${extension}`;
}
