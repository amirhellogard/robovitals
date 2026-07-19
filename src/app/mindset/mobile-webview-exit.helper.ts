import {
  buildScanCompletionUrl,
  clearMobileLaunchContext,
  isAllowedReturnUrl,
  readStoredMobilePatientId,
  readStoredMobileReturnUrl,
} from './mobile-launch.helper';

export type MobileWebViewExitStatus = 'completed' | 'cancelled' | 'error';

export interface MobileWebViewExitOptions {
  returnUrl?: string | null;
  patientId?: string;
  status?: MobileWebViewExitStatus;
  /** When true, navigate away immediately if the browser tab cannot be closed. */
  immediate?: boolean;
}

declare global {
  interface Window {
    HelloGuard?: {
      closeCapture?: () => void;
      close?: () => void;
    };
    Android?: {
      close?: () => void;
      closeWebView?: () => void;
    };
    ReactNativeWebView?: {
      postMessage?: (message: string) => void;
    };
  }
}

export function completeMobileWebViewExit(options: MobileWebViewExitOptions): void {
  const status = options.status ?? 'completed';
  const immediate = options.immediate === true;

  if (status === 'error') {
    clearMobileLaunchContext();
  }

  const returnUrl = (options.returnUrl || readStoredMobileReturnUrl() || '').trim();
  const patientId =
    status === 'error'
      ? ''
      : (options.patientId || readStoredMobilePatientId() || '').trim();
  const redirectStatus = status === 'error' ? 'cancelled' : status;

  if (returnUrl && isAllowedReturnUrl(returnUrl)) {
    const target = buildScanCompletionUrl(returnUrl, redirectStatus);
    clearMobileLaunchContext();
    window.location.assign(target);
    if (!immediate) {
      scheduleExitFallback(1500, status);
    }
    return;
  }

  notifyMobileHostToClose({ patientId, status });
  attemptWindowClose();

  if (immediate || (!hasMobileCloseBridge() && !canCloseOpenedWindow())) {
    navigateAwayFromExitPage(status);
    return;
  }

  scheduleExitFallback(350, status);
}

/** Force navigation when auto-exit already ran but the tab is still open (e.g. Close click). */
export function forceExitPageNavigation(status: MobileWebViewExitStatus = 'error'): void {
  clearMobileLaunchContext();
  notifyMobileHostToClose({ patientId: '', status });
  attemptWindowClose();

  if (!hasMobileCloseBridge() && !canCloseOpenedWindow()) {
    navigateAwayFromExitPage(status);
    return;
  }

  scheduleExitFallback(150, status);
}

function canCloseOpenedWindow(): boolean {
  try {
    return !!(window.opener && !window.opener.closed);
  } catch {
    return false;
  }
}

function hasMobileCloseBridge(): boolean {
  return !!(
    window.HelloGuard?.closeCapture ||
    window.HelloGuard?.close ||
    window.Android?.closeWebView ||
    window.Android?.close ||
    window.ReactNativeWebView?.postMessage
  );
}

function navigateAwayFromExitPage(status: MobileWebViewExitStatus): void {
  clearMobileLaunchContext();

  if (status === 'error') {
    window.location.replace(`/?v=${Date.now()}`);
    return;
  }

  if (window.history.length > 1) {
    window.history.back();
    return;
  }

  window.location.replace('/');
}

function attemptWindowClose(): void {
  try {
    if (canCloseOpenedWindow()) {
      window.open('', '_self');
      window.close();
      return;
    }
  } catch {
  }

  try {
    window.open('', '_self');
    window.close();
  } catch {
  }
}

function scheduleExitFallback(delayMs: number, status: MobileWebViewExitStatus = 'completed'): void {
  window.setTimeout(() => {
    if (typeof document === 'undefined' || document.hidden) {
      clearMobileLaunchContext();
      return;
    }

    const path = window.location.pathname || '';
    if (!path.includes('capture-error') && !path.includes('scan-complete')) {
      clearMobileLaunchContext();
      return;
    }

    notifyMobileHostToClose({ patientId: '', status: 'cancelled' });
    attemptWindowClose();

    window.setTimeout(() => {
      if (typeof document === 'undefined' || document.hidden) {
        clearMobileLaunchContext();
        return;
      }

      const currentPath = window.location.pathname || '';
      if (!currentPath.includes('capture-error') && !currentPath.includes('scan-complete')) {
        clearMobileLaunchContext();
        return;
      }

      clearMobileLaunchContext();

      if (status === 'error') {
        window.location.replace(`/?v=${Date.now()}`);
        return;
      }

      if (window.history.length > 1) {
        window.history.back();
        return;
      }

      window.location.replace('/');
    }, 200);
  }, delayMs);
}

function notifyMobileHostToClose(options: {
  patientId: string;
  status: MobileWebViewExitStatus;
}): void {
  const payload = JSON.stringify({
    type: 'hellogard.capture.exit',
    status: options.status,
    patientId: options.patientId,
  });

  try {
    window.HelloGuard?.closeCapture?.();
  } catch {
  }

  try {
    window.HelloGuard?.close?.();
  } catch {
  }

  try {
    window.Android?.closeWebView?.();
  } catch {
  }

  try {
    window.Android?.close?.();
  } catch {
  }

  try {
    window.ReactNativeWebView?.postMessage?.(payload);
  } catch {
  }
}
