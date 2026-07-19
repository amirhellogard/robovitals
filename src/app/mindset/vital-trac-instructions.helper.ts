import { VITAL_TRAC_QUICK_VIEW_PATH } from './instructions-for-use.constants';

export function buildVitalTracQuickViewEmbedUrl(options?: { captureFlow?: boolean }): string {
  const params = new URLSearchParams({ embed: '1' });
  if (options?.captureFlow) {
    params.set('capture', '1');
  }
  return `${VITAL_TRAC_QUICK_VIEW_PATH}?${params.toString()}`;
}
