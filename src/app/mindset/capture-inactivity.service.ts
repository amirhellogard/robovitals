import { Injectable, NgZone } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { MindsetVitalsService } from './mindset-vitals.service';

export const CAPTURE_INACTIVITY_TIMEOUT_MS = 60_000;
const SESSION_TOUCH_INTERVAL_MS = 15_000;

@Injectable({ providedIn: 'root' })
export class CaptureInactivityService {
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private onTimeout: (() => void) | null = null;
  private patientId = '';
  private lastBackendTouchAt = 0;
  private backendTouchEnabled = false;
  private readonly activityHandler = (): void => {
    this.recordActivity();
  };

  constructor(
    private readonly mindsetVitalsService: MindsetVitalsService,
    private readonly ngZone: NgZone,
  ) {}

  start(patientId: string, onTimeout: () => void): void {
    this.stop();
    this.patientId = (patientId || '').trim();
    this.onTimeout = onTimeout;
    this.lastBackendTouchAt = 0;
    this.backendTouchEnabled = false;
    this.armTimer();
    this.bindActivityListeners();
  }

  /** Enable server session touch after backend authorize/new-pro creates a session. */
  enableBackendTouch(): void {
    this.backendTouchEnabled = true;
    this.lastBackendTouchAt = 0;
  }

  stop(): void {
    this.clearTimer();
    this.unbindActivityListeners();
    this.onTimeout = null;
    this.patientId = '';
    this.lastBackendTouchAt = 0;
    this.backendTouchEnabled = false;
  }

  /** Reset the idle timer for explicit user interaction or an active measurement. */
  recordActivity(): void {
    this.armTimer();
    void this.touchBackendSessionIfDue();
  }

  private armTimer(): void {
    this.clearTimer();
    this.timeoutId = setTimeout(() => {
      this.ngZone.run(() => this.onTimeout?.());
    }, CAPTURE_INACTIVITY_TIMEOUT_MS);
  }

  private clearTimer(): void {
    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  private bindActivityListeners(): void {
    if (typeof document === 'undefined') {
      return;
    }

    const options: AddEventListenerOptions = { passive: true, capture: true };
    document.addEventListener('pointerdown', this.activityHandler, options);
    document.addEventListener('keydown', this.activityHandler, options);
    document.addEventListener('touchstart', this.activityHandler, options);
  }

  private unbindActivityListeners(): void {
    if (typeof document === 'undefined') {
      return;
    }

    document.removeEventListener('pointerdown', this.activityHandler, true);
    document.removeEventListener('keydown', this.activityHandler, true);
    document.removeEventListener('touchstart', this.activityHandler, true);
  }

  private async touchBackendSessionIfDue(): Promise<void> {
    if (!this.backendTouchEnabled) {
      return;
    }

    const patientId = this.patientId;
    if (!patientId) {
      return;
    }

    const now = Date.now();
    if (now - this.lastBackendTouchAt < SESSION_TOUCH_INTERVAL_MS) {
      return;
    }

    this.lastBackendTouchAt = now;

    try {
      const result = await firstValueFrom(this.mindsetVitalsService.touchVitalsSession(patientId));
      if (!result?.success && result?.expired) {
        this.ngZone.run(() => this.onTimeout?.());
      }
    } catch (error) {
      const body = (error as { error?: { expired?: boolean } })?.error;
      if (body?.expired) {
        this.ngZone.run(() => this.onTimeout?.());
      }
    }
  }
}
