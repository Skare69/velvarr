/**
 * Client-side retry for tile image loads (VELV-432). One transient image
 * proxy failure — a cold Discover rail can 500 before the upstream cache
 * warms — must not stick a release tile on its letter fallback until the
 * page is reloaded. The image asks again a bounded number of times, after a
 * pause, with a cache-buster, and only then falls back to the letter. The
 * retry counter and the busted URL are pure, so the tests pin the threshold
 * without a DOM.
 */

/** Retries after the first failure: four loads in total. */
export const IMAGE_RETRY_LIMIT = 3;

/** Pause between a failure and its retry: long enough for a cold upstream
 * fetch to settle, short enough that a rail recovers within a glance. */
export const IMAGE_RETRY_PAUSE_MS = 2500;

/** True when the attempts are spent and the tile shows its letter fallback.
 * Attempt 0 is the first load and attempts 1..IMAGE_RETRY_LIMIT are the
 * retries, so the budget exhausts after IMAGE_RETRY_LIMIT + 1 failures. */
export function imageRetriesExhausted(attempt: number): boolean {
  return attempt > IMAGE_RETRY_LIMIT;
}

/** One attempt's image URL. Attempt 0 keeps the pristine URL; a retry
 * appends `_r=<attempt>` as a new query param, so no cache layer — browser,
 * service worker, proxy — can answer a retry from an earlier failure's
 * response. The image route ignores unknown params. The separator follows
 * the URL: a src with no query yet (root-relative srcs pass imgSrc
 * unwrapped) takes `?`. Srcs come from imgSrc/artSrcSet, which never emit
 * a fragment or a bare trailing "?", so appending to the end is always
 * well-formed. */
export function retryImageSrc(src: string, attempt: number): string {
  if (attempt <= 0) return src;
  const joiner = src.includes("?") ? "&" : "?";
  return `${src}${joiner}_r=${attempt}`;
}
