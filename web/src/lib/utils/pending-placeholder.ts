/**
 * FL-980: a library that makes previews when first viewed answers with a grey 3×7 picture while it makes one
 * (`THUMBNAIL_PLACEHOLDER` in the server's asset media controller). It is never the photo itself.
 */
export const isPendingPlaceholder = (image: HTMLImageElement | undefined) =>
  image?.naturalWidth === 3 && image.naturalHeight === 7;
