export interface RefJobLike {
  index?: number;
  is_scene_first_frame?: boolean;
  role?: string;
  mode?: string;
  prompt?: string;
  use_source_image?: boolean;
  source_frame_sec?: number;
  cover_flash_skipped?: boolean;
  effective_start_sec?: number;
  product_image_index?: number;
  angle_label?: string;
}

/**
 * Determine whether a reference job is a white-background cutout/edit job
 * (including `product_swap_white_edit` and `non_first_frame_person_edit`),
 * so BYOK local pixel white-bg cleaning and white-bg guard rules apply consistently.
 */
export function isWhiteBgRefJobMode(job: RefJobLike): boolean {
  if (job.is_scene_first_frame) return false;
  if (job.mode === 'product_swap_white_edit' || job.mode === 'non_first_frame_person_edit') return true;
  if (job.role && /white_bg|product_white_bg/i.test(job.role)) return true;
  return /纯白底|#ffffff|white\s+background/i.test(job.prompt || '') || !job.is_scene_first_frame;
}

/**
 * Order uploaded product images for a ref job, prioritizing `product_image_index`
 * when matched by multi-angle Stage 2 output, then appending remaining images up to `maxCount`.
 */
export function selectMatchedProductImages(
  productImages: string[],
  productImageIndex?: number,
  maxCount = 2,
): string[] {
  const valid = (productImages || []).filter(Boolean);
  if (!valid.length) return [];
  const limit = Math.max(1, maxCount);
  if (
    typeof productImageIndex === 'number' &&
    Number.isInteger(productImageIndex) &&
    productImageIndex >= 0 &&
    productImageIndex < valid.length
  ) {
    const primary = valid[productImageIndex];
    const rest = valid.filter((p, i) => i !== productImageIndex && p !== primary);
    return [primary, ...rest].slice(0, limit);
  }
  return valid.slice(0, limit);
}

/**
 * Assemble reference input image paths for non-first-frame `product_swap_white_edit`:
 * Strictly `[sourceFramePath, ...matchedProductImages]` (Image 1 = source video frame,
 * Image 2[+Image 3] = user's new product images, prioritizing `product_image_index`).
 */
export function assembleProductSwapWhiteEditInputs(
  sourceFramePath: string,
  productImages: string[],
  productImageIndex?: number,
): string[] {
  const inputs: string[] = [];
  if (sourceFramePath) inputs.push(sourceFramePath);
  const matched = selectMatchedProductImages(productImages, productImageIndex, 2);
  for (const p of matched) {
    if (!inputs.includes(p)) inputs.push(p);
  }
  return inputs;
}
