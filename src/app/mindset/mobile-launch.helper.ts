export interface MobileLaunchParams {
  patientId: string | null;
  returnUrl: string | null;
}

export function parseMobileLaunchParams(search: string): MobileLaunchParams {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const patientId =
    (params.get('patientId') || params.get('patient_id') || '').trim() || null;
  const returnUrl =
    (params.get('returnUrl') || params.get('return_url') || '').trim() || null;

  return { patientId, returnUrl };
}

export function isAllowedReturnUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }

  try {
    const parsed = new URL(trimmed, typeof window !== 'undefined' ? window.location.origin : 'https://localhost');
    const scheme = parsed.protocol.replace(':', '').toLowerCase();
    if (scheme === 'https' || scheme === 'http') {
      return true;
    }
    return /^[a-z][a-z0-9+.-]*$/i.test(scheme);
  } catch {
    return /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  }
}

export function buildScanCompletionUrl(
  returnUrl: string,
  status: 'completed' | 'cancelled' = 'completed',
): string {
  try {
    const base = returnUrl.includes('://')
      ? returnUrl
      : `${typeof window !== 'undefined' ? window.location.origin : ''}${returnUrl.startsWith('/') ? returnUrl : `/${returnUrl}`}`;
    const url = new URL(base);
    url.searchParams.set('status', status);
    return url.toString();
  } catch {
    const separator = returnUrl.includes('?') ? '&' : '?';
    return `${returnUrl}${separator}status=${encodeURIComponent(status)}`;
  }
}

export function buildMobileCaptureUrl(
  origin: string,
  patientId: string,
  returnUrl?: string | null,
): string {
  const base = origin.replace(/\/$/, '');
  const params = new URLSearchParams();
  params.set('patientId', (patientId || '').trim());
  const normalizedReturnUrl = (returnUrl || '').trim();
  if (normalizedReturnUrl) {
    params.set('returnUrl', normalizedReturnUrl);
  }
  return `${base}/capture?${params.toString()}`;
}

const MOBILE_RETURN_URL_KEY = 'hg-mobile-return-url';
const MOBILE_PATIENT_ID_KEY = 'hg-mobile-patient-id';

export function persistMobileLaunchContext(
  patientId: string,
  returnUrl?: string | null,
): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    const normalizedPatientId = (patientId || '').trim();
    const normalizedReturnUrl = (returnUrl || '').trim();
    if (normalizedReturnUrl) {
      sessionStorage.setItem(MOBILE_RETURN_URL_KEY, normalizedReturnUrl);
    }
    if (normalizedPatientId) {
      sessionStorage.setItem(MOBILE_PATIENT_ID_KEY, normalizedPatientId);
    }
  } catch {
  }
}

export function readStoredMobileReturnUrl(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return sessionStorage.getItem(MOBILE_RETURN_URL_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function readStoredMobilePatientId(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return sessionStorage.getItem(MOBILE_PATIENT_ID_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function clearMobileLaunchContext(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    sessionStorage.removeItem(MOBILE_RETURN_URL_KEY);
    sessionStorage.removeItem(MOBILE_PATIENT_ID_KEY);
  } catch {
  }
}
