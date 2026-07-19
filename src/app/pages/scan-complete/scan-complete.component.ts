import { CommonModule } from '@angular/common';

import { Component, OnDestroy, OnInit, ViewEncapsulation } from '@angular/core';

import { ActivatedRoute } from '@angular/router';

import { isAllowedReturnUrl, readStoredMobilePatientId } from '../../mindset/mobile-launch.helper';

import {
  completeMobileWebViewExit,
  forceExitPageNavigation,
} from '../../mindset/mobile-webview-exit.helper';



const CLOSE_DELAY_SECONDS = 5;



@Component({

  selector: 'app-scan-complete',

  standalone: true,

  imports: [CommonModule],

  templateUrl: './scan-complete.component.html',

  styleUrls: ['./scan-complete.component.scss'],

  encapsulation: ViewEncapsulation.None,

})

export class ScanCompleteComponent implements OnInit, OnDestroy {

  readonly closeDelaySeconds = CLOSE_DELAY_SECONDS;



  returnUrl: string | null = null;

  redirectPending = false;

  cancelled = false;

  countdownSeconds = CLOSE_DELAY_SECONDS;

  countdownProgress = 100;



  private patientId = '';

  private countdownTimer: ReturnType<typeof setInterval> | null = null;

  private exitStarted = false;



  constructor(private route: ActivatedRoute) {}



  ngOnInit(): void {

    document.body.classList.add('hg-scan-complete-page');



    this.route.queryParamMap.subscribe((params) => {

      if (this.exitStarted) {

        return;

      }



      this.patientId = readStoredMobilePatientId() || '';

      const explicitReturn =

        params.get('returnUrl') || params.get('return_url') || '';

      this.returnUrl = explicitReturn.trim() || null;

      const status = (params.get('status') || 'completed').trim();

      this.cancelled = status === 'cancelled';

      this.redirectPending = !!(this.returnUrl && isAllowedReturnUrl(this.returnUrl));



      this.startCloseCountdown();

    });

  }



  ngOnDestroy(): void {

    this.clearCountdown();

    document.body.classList.remove('hg-scan-complete-page');

  }



  get countdownDescription(): string {

    if (this.redirectPending) {

      return 'You will be returned to the app when the timer ends.';

    }

    return 'This window will close automatically. If it stays open, you will be returned home or can tap Close.';

  }



  onCloseClick(): void {
    this.clearCountdown();
    if (this.exitStarted) {
      forceExitPageNavigation(this.cancelled ? 'cancelled' : 'completed');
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

    completeMobileWebViewExit({
      returnUrl: this.returnUrl,
      patientId: this.patientId,
      status: this.cancelled ? 'cancelled' : 'completed',
      immediate,
    });
  }

}

