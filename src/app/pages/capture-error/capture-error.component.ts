import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, ViewEncapsulation } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { CaptureSessionService } from '../../mindset/capture-session.service';
import { clearMobileLaunchContext, isAllowedReturnUrl } from '../../mindset/mobile-launch.helper';
import {
  completeMobileWebViewExit,
  forceExitPageNavigation,
} from '../../mindset/mobile-webview-exit.helper';

const CLOSE_DELAY_SECONDS = 5;

@Component({
  selector: 'app-capture-error',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './capture-error.component.html',
  styleUrls: ['./capture-error.component.scss'],
  encapsulation: ViewEncapsulation.None,
})
export class CaptureErrorComponent implements OnInit, OnDestroy {
  readonly closeDelaySeconds = CLOSE_DELAY_SECONDS;

  title = 'Patient not found';
  message =
    'We could not find a patient record for this ID. Return to the app, verify the patient ID, and try again.';
  returnUrl: string | null = null;
  redirectPending = false;
  countdownSeconds = CLOSE_DELAY_SECONDS;
  countdownProgress = 100;

  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private exitStarted = false;

  constructor(
    private route: ActivatedRoute,
    private captureSession: CaptureSessionService,
  ) {}

  ngOnInit(): void {
    document.body.classList.add('hg-capture-error-page');
    this.captureSession.clearAll();
    clearMobileLaunchContext();

    this.route.queryParamMap.subscribe((params) => {
      if (this.exitStarted) {
        return;
      }

      const title = (params.get('title') || '').trim();
      const message = (params.get('message') || '').trim();
      const explicitReturn = params.get('returnUrl') || params.get('return_url') || '';

      if (title) {
        this.title = title;
      }
      if (message) {
        this.message = message;
      }

      this.returnUrl = explicitReturn.trim() || null;
      this.redirectPending = !!(this.returnUrl && isAllowedReturnUrl(this.returnUrl));
      this.startCloseCountdown();
    });
  }

  ngOnDestroy(): void {
    this.clearCountdown();
    document.body.classList.remove('hg-capture-error-page');
  }

  get countdownDescription(): string {
    if (this.redirectPending) {
      return 'You will be returned to the app when the timer ends, or tap Close now.';
    }
    return 'This window will close automatically. If it stays open, you will be returned home or can tap Close.';
  }

  onCloseClick(): void {
    this.clearCountdown();
    if (this.exitStarted) {
      forceExitPageNavigation('error');
      return;
    }
    this.finishExit(true);
  }

  private startCloseCountdown(): void {
    this.clearCountdown();
    this.countdownSeconds = CLOSE_DELAY_SECONDS;
    this.countdownProgress = 100;

    this.countdownTimer = setInterval(() => {
      this.countdownSeconds = Math.max(0, this.countdownSeconds - 1);
      this.countdownProgress = (this.countdownSeconds / CLOSE_DELAY_SECONDS) * 100;

      if (this.countdownSeconds <= 0) {
        this.clearCountdown();
        this.finishExit();
      }
    }, 1000);
  }

  private clearCountdown(): void {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  private finishExit(immediate = false): void {
    if (this.exitStarted) {
      return;
    }
    this.exitStarted = true;
    this.clearCountdown();
    this.captureSession.clearAll();
    clearMobileLaunchContext();

    completeMobileWebViewExit({
      returnUrl: this.returnUrl,
      status: 'error',
      immediate,
    });
  }
}
