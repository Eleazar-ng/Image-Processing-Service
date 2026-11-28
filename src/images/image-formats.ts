export const IMAGE_FORMATS = [
  'jpeg',
  'png',
  'webp',
  'avif',
  'gif',
  'tiff',
] as const;

export type ImageFormat = (typeof IMAGE_FORMATS)[number];

export const FORMATS: Record<
  ImageFormat,
  { mimeType: string; extension: string }
> = {
  jpeg: { mimeType: 'image/jpeg', extension: 'jpg' },
  png: { mimeType: 'image/png', extension: 'png' },
  webp: { mimeType: 'image/webp', extension: 'webp' },
  avif: { mimeType: 'image/avif', extension: 'avif' },
  gif: { mimeType: 'image/gif', extension: 'gif' },
  tiff: { mimeType: 'image/tiff', extension: 'tiff' },
};

/** The canonical file extension for a stored MIME type, if it is one we accept. */
export function extensionForMimeType(mimeType: string): string | undefined {
  return Object.values(FORMATS).find((format) => format.mimeType === mimeType)
    ?.extension;
}

/** The format for a stored MIME type, if it is one we accept. */
export function formatForMimeType(
  mimeType: string | null,
): ImageFormat | undefined {
  return IMAGE_FORMATS.find((format) => FORMATS[format].mimeType === mimeType);
}
