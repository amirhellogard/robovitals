import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  NgZone,
  OnDestroy,
  OnInit,
  ViewChild,
  ViewEncapsulation,
} from '@angular/core';
import { Router } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { firstValueFrom, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { extractMindsetVitalsApiErrorMessage, isGatewayHttpStatus, isMissingProSubmissionCaptureError, normalizePatientLookupMessage } from '../../mindset/mindset-vitals-http-errors';
import { MindsetVitalsSdkRuntimeService } from '../../mindset/mindset-vitals-sdk-runtime.service';
import { CaptureSessionService } from '../../mindset/capture-session.service';
import { MindsetPatientRegistration, MindsetVitalsCaptureRequest, MindsetVitalsService } from '../../mindset/mindset-vitals.service';
import {
  mapSdkStopResultToCaptureRequest,
  MappedVitalsCaptureResult,
  VitalsCaptureScanState,
} from '../../mindset/mindset-vitals-sdk.mapper';
import {
  buildVitalResultRowsForCapture,
  hasUnmeasurableResults,
  hasSubmittableResults,
  needsRespiratoryRateVerification,
  needsPulseRateVerification,
  vitalEmojiIcon,
  vitalTagsToCaptureCards,
  VITALS_RESULTS_BP_NOTE,
  VITALS_RESULTS_DISCLAIMER,
  VitalCaptureCard,
  VitalResultRow,
} from '../../mindset/vitals-display.helper';
import {
  buildMindsetCameraVideoConstraints,
  logMindsetCameraSettings,
} from '../../mindset/mindset-vitals-camera.helper';
import { extractSdkWarningStatuses } from '../../mindset/mindset-vitals-guidance.helper';
import {
  buildAuthorizationFlagsFromTags,
  filterMappedCaptureRequestForAuthorizedTags,
  MindsetVitalsAuthorizationFlags,
} from '../../mindset/mindset-vitals-auth.helper';
import {
  buildScanProgressSegments,
  computeScanOverlayForStage,
  SCAN_OVERLAY,
  ScanOverlayLayout,
} from './scan-progress-paths';
import {
  measureWithRetries,
  MINDSET_VITALS_BOUNDARY_MAX_ATTEMPTS,
  MINDSET_VITALS_MAX_ATTEMPTS,
} from '../../mindset/mindset-vitals-retry.helper';
import { isAllowedReturnUrl, persistMobileLaunchContext } from '../../mindset/mobile-launch.helper';
import { CaptureInactivityService } from '../../mindset/capture-inactivity.service';
import { VITAL_TRAC_INSTRUCTIONS_COMPLETE_MESSAGE } from '../../mindset/instructions-for-use.constants';
import {
  buildVitalTracQuickViewEmbedUrl,
} from '../../mindset/vital-trac-instructions.helper';
import { IfuHelpButtonComponent } from '../../shared/ifu-help-button/ifu-help-button.component';
import { VitalTracInstructionsButtonComponent } from '../../shared/vital-trac-instructions-button/vital-trac-instructions-button.component';

const MOBILE_PATIENT_NOT_FOUND_MESSAGE =
  'We could not find a patient record for this ID. Return to the app, verify the patient ID, and try again.';

const SESSION_EXPIRED_MESSAGE =
  'Your session has expired due to inactivity. Please start again.';

@Component({
  selector: 'app-vitals-capture',
  standalone: true,
  imports: [CommonModule, IfuHelpButtonComponent, VitalTracInstructionsButtonComponent],
  templateUrl: './vitals-capture.component.html',
  styleUrls: ['./vitals-capture.component.scss'],
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VitalsCaptureComponent implements OnInit, AfterViewInit, OnDestroy {
  private static overlayCounter = 0;

  readonly overlayInstanceId = VitalsCaptureComponent.overlayCounter++;

  readonly faceMaskId = `hg-vitals-face-mask-${this.overlayInstanceId}`;
  readonly scanClipId = `hg-vitals-scan-clip-${this.overlayInstanceId}`;
  scanOverlay: ScanOverlayLayout = SCAN_OVERLAY;

  patientId = '';
  patientRegistration: MindsetPatientRegistration | null = null;
  mindsetPatientAlreadyRegistered = false;
  mobilePreRegistered = false;
  returnUrl: string | null = null;
  isMobileLaunch = false;
  mobilePatientValidationFailed = false;

  @ViewChild('videoEl', { static: false }) videoEl!: ElementRef<HTMLVideoElement>;
  public scanState: VitalsCaptureScanState = 'camera_permission_required';
  public statusMessage = '';
  public progressPercent = 0;
  public scanSecondsRemaining = 0;
  private maxSessionTime = 60;
  public showScanWarning = false;
  public isSubmitting = false;
  private pendingCaptureMapped: MappedVitalsCaptureResult | null = null;
  public faceGuideStyle: Record<string, string> | null = null;
  public videoStageStyle: Record<string, string> | null = null;
  public cameraInfo: string | null = null;
  public activeQualityWarnings: string[] = [];
  public captureCards: VitalCaptureCard[] = vitalTagsToCaptureCards([]);
  public resultRows: VitalResultRow[] = [];

  private vitalClient: ReturnType<MindsetVitalsSdkRuntimeService['getClient']> = null;
  private lastGuideCoords: { x: number; y: number; width: number; height: number } | null = null;
  private videoResizeObserver: ResizeObserver | null = null;
  private mediaStream: MediaStream | null = null;
  private readonly authorizedVitals = new Set<string>();
  private authorizationFlags: MindsetVitalsAuthorizationFlags = {
    pr: false,
    rr: false,
    bp: false,
    spo2: false,
  };
  private destroyPending = false;
  private qualityWarningTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private scanFinalizing = false;
  private scanFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
  private measurementInFlight = false;
  private progressAnimatingToComplete = false;
  private retryLoopActive = false;
  public awaitingRetry = false;
  public awaitingSessionReview = false;
  public sessionReviewRows: VitalResultRow[] = [];
  private retryAttemptNumber = 0;
  private retryStillNeeded: string[] = [];
  private waitForRetryResolver: ((wantsRetry: boolean) => void) | null = null;
  private userChoseSubmitDuringWait = false;
  private hasMeasuredOnce = false;
  private resultsMeasurementActive = false;
  private criticalErrorActive = false;
  private faceNotDetectedWarningMessage: string | null = null;
  private static readonly FACE_NOT_DETECTED_CODE = 'E-FDM-041';
  private static readonly FACE_NOT_DETECTED_MESSAGE = 'Face not detected';
  private static readonly FACE_NOT_DETECTED_RESTARTING_MESSAGE =
    'Face not detected, restarting measurement';
  private static readonly FACE_NOT_DETECTED_GIVE_UP_MESSAGE =
    'Could not detect a face. Please try again.';
  private captureEpoch = 0;

  private handlingMeasurementStop = false;

  private readonly successMessage = 'Your vitals were submitted successfully.';
  private readonly failureMessage = 'Vitals capture failed';
  private patientRegistered = false;
  private captureFlowStarted = false;
  private vitalsCaptureSubmitted = false;
  public submitErrorMessage = '';
  private sessionExpiredHandled = false;
  showInstructionsOverlay = false;
  instructionsOverlayCaptureFlow = false;
  instructionsAcknowledged = false;
  readonly instructionsCaptureFrameUrl: SafeResourceUrl;
  readonly instructionsViewFrameUrl: SafeResourceUrl;
  private inactivityMonitorStarted = false;
  private readonly instructionsMessageHandler = (event: MessageEvent): void => {
    if (event.origin !== window.location.origin) {
      return;
    }
    if (event.data?.type !== VITAL_TRAC_INSTRUCTIONS_COMPLETE_MESSAGE) {
      return;
    }
    this.ngZone.run(() => this.onInstructionsComplete(!!event.data?.skipFuture));
  };

  constructor(
    private mindsetVitalsService: MindsetVitalsService,
    private mindsetSdkRuntime: MindsetVitalsSdkRuntimeService,
    private captureSession: CaptureSessionService,
    private captureInactivity: CaptureInactivityService,
    private router: Router,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef,
    sanitizer: DomSanitizer,
  ) {
    this.instructionsCaptureFrameUrl = sanitizer.bypassSecurityTrustResourceUrl(
      buildVitalTracQuickViewEmbedUrl({ captureFlow: true }),
    );
    this.instructionsViewFrameUrl = sanitizer.bypassSecurityTrustResourceUrl(
      buildVitalTracQuickViewEmbedUrl(),
    );
  }

  ngOnInit(): void {
    document.body.classList.add('hg-capture-page');
    document.body.classList.remove('hg-landing-page');

    if (!this.captureSession.hasActiveSession()) {
      void this.router.navigate(['/']);
      return;
    }

    const session = this.captureSession.getSession();
    this.patientId = session.patientId;
    this.patientRegistration = session.registration;
    this.mindsetPatientAlreadyRegistered = session.mindsetPatientAlreadyRegistered;
    this.mobilePreRegistered = !!session.mobilePreRegistered;
    this.returnUrl = session.returnUrl ?? null;
    this.isMobileLaunch = !!session.mobileLaunch;
    this.mindsetSdkRuntime.setPatientId(this.patientId);
    this.captureEpoch = this.mindsetSdkRuntime.startCaptureEpoch();
    this.resetState();
    window.addEventListener('message', this.instructionsMessageHandler);
    if (this.instructionsAcknowledged) {
      this.startInactivityMonitor();
    }
  }

  ngAfterViewInit(): void {
    void this.startCaptureFlowWhenReady();
  }

  ngOnDestroy(): void {
    window.removeEventListener('message', this.instructionsMessageHandler);
    this.captureInactivity.stop();
    document.body.classList.remove('hg-capture-page');
    void this.cleanup();
  }

  private async startCaptureFlowWhenReady(): Promise<void> {
    if (this.captureFlowStarted || this.destroyPending) {
      return;
    }

    try {
      await this.waitForVideoElement();
      this.captureFlowStarted = true;
      await this.beginCaptureFlow();
    } catch (error) {
      console.error('Vitals capture init failed:', error);
      this.setFailedState(this.resolveErrorMessage(error), true);
    }
  }

  private waitForVideoElement(maxAttempts = 30): Promise<void> {
    return new Promise((resolve, reject) => {
      let attempts = 0;

      const tryFind = (): void => {
        if (this.destroyPending) {
          reject(new Error('Capture cancelled.'));
          return;
        }

        if (this.videoEl?.nativeElement) {
          resolve();
          return;
        }

        attempts += 1;
        if (attempts >= maxAttempts) {
          reject(new Error('Video element not available.'));
          return;
        }

        this.cdr.detectChanges();
        requestAnimationFrame(tryFind);
      };

      this.cdr.detectChanges();
      requestAnimationFrame(tryFind);
    });
  }

  onBackClick = (): void => {
    if (this.isMobileLaunch) {
      void this.completeCaptureExit('cancelled');
      return;
    }
    void this.exitCaptureFullReload();
  };

  onDoneClick = (): void => {
    if (this.isMobileLaunch) {
      void this.completeCaptureExit('completed');
      return;
    }
    void this.restartFromHomeKeepingPatientId();
  };

  public onBtnRetryClick = (): void => {
    this.returnToReadyScan();
  };

  public onStartScanClick = (): void => {
    if (this.scanState === 'scan_failed') {
      this.returnToReadyScan();
    }
    void this.startScan();
  };

  public get isPreparingScan(): boolean {
    return (
      this.scanState === 'camera_permission_required' ||
      this.scanState === 'initializing_scan'
    );
  }

  public get showVideoPreparingDim(): boolean {
    return (
      this.scanState === 'camera_permission_required' ||
      (this.scanState === 'initializing_scan' && !this.mediaStream)
    );
  }

  public get showCaptureCards(): boolean {
    return this.scanState === 'scanning_in_progress' || this.showSessionReviewInCards;
  }

  public get showSessionReviewInCards(): boolean {
    return (
      (this.awaitingRetry || this.awaitingSessionReview) &&
      this.scanState === 'ready_to_scan' &&
      this.sessionReviewRows.length > 0
    );
  }

  public get showStartScanButton(): boolean {
    return (
      (this.scanState === 'ready_to_scan' || this.scanState === 'scan_failed') &&
      !this.mobilePatientValidationFailed &&
      !this.measurementInFlight &&
      !this.scanFinalizing &&
      !this.awaitingRetry &&
      !this.awaitingSessionReview
    );
  }

  public get startScanDisabled(): boolean {
    return (
      this.isSubmitting ||
      this.measurementInFlight ||
      this.scanFinalizing ||
      this.scanState === 'initializing_scan' ||
      this.scanState === 'scanning_in_progress' ||
      this.scanState === 'camera_permission_required' ||
      this.hasBlockingScanWarnings ||
      this.showInstructionsOverlay ||
      !this.instructionsAcknowledged
    );
  }

  public get hasBlockingScanWarnings(): boolean {
    return this.scanState === 'ready_to_scan' && this.activeQualityWarnings.length > 0;
  }

  public get startScanHint(): string | null {
    return null;
  }

  public get readyScanTitle(): string | null {
    if (this.isSubmitting) {
      return null;
    }
    if (this.awaitingSessionReview) {
      return null;
    }
    if (this.awaitingRetry && this.retryAttemptNumber > 1) {
      return `Attempt ${this.retryAttemptNumber} of ${MINDSET_VITALS_MAX_ATTEMPTS}`;
    }
    return 'Ready to scan';
  }

  public get readyScanSubtitle(): string {
    if (this.isSubmitting && !this.isResultsView) {
      return 'Submitting vitals…';
    }
    if (this.submitErrorMessage) {
      return `${this.submitErrorMessage} Tap Submit to try again.`;
    }
    if (this.awaitingRetry && this.retryStillNeeded.length) {
      if (this.isBoundaryVerificationExhausted()) {
        return 'Threshold reading confirmed after two scans. Tap Submit to save your results.';
      }
      if (needsPulseRateVerification(this.sessionReviewRows)) {
        return 'Your pulse rate needs to be verified. Tap Retry to measure again, or Submit to save what you have.';
      }
      if (needsRespiratoryRateVerification(this.sessionReviewRows)) {
        return 'Your breathing rate needs to be verified. Tap Retry to measure again, or Submit to save what you have.';
      }
      if (!this.showMeasurementDecisionSubmit) {
        return 'We could not measure your vitals. Tap Retry to try again.';
      }
      return 'Review your results above. Tap Retry to measure again, or Submit to save what you have.';
    }
    if (this.awaitingSessionReview) {
      return 'Review your results above, and click Submit.';
    }
    if (this.statusMessage?.trim()) {
      return this.statusMessage;
    }
    return 'Center your face in the frame, then tap Start Scan.';
  }

  public get showRetryDecisionFooter(): boolean {
    return (
      this.awaitingRetry &&
      this.scanState === 'ready_to_scan' &&
      !this.isSubmitting
    );
  }

  public get showSessionReviewFooter(): boolean {
    return (
      this.awaitingSessionReview &&
      this.scanState === 'ready_to_scan' &&
      !this.isSubmitting
    );
  }

  public sessionResultForCard(card: VitalCaptureCard): VitalResultRow | null {
    const metricIdByCardKey: Record<string, string> = {
      PR: 'pr',
      RR: 'rr',
      BP: 'bp',
      SpO2: 'spo2',
    };
    const metricId = metricIdByCardKey[card.key];
    if (!metricId) {
      return null;
    }
    return this.sessionReviewRows.find((row) => row.id === metricId) ?? null;
  }

  public showCardSessionResult(card: VitalCaptureCard): boolean {
    return this.showSessionReviewInCards && !!this.sessionResultForCard(card);
  }

  public cardSessionResultText(card: VitalCaptureCard): string {
    const row = this.sessionResultForCard(card);
    if (!row) {
      return '';
    }
    if (row.kind === 'unmeasurable') {
      return 'Unable to measure';
    }
    return this.rowDisplayValue(row);
  }

  public cardSessionResultKind(card: VitalCaptureCard): VitalResultRow['kind'] | null {
    return this.sessionResultForCard(card)?.kind ?? null;
  }

  public rowDisplayValue(row: VitalResultRow): string {
    if (row.kind === 'unmeasurable') {
      return row.displayText ?? 'Unable to Measure';
    }
    if (row.displayText?.trim()) {
      return row.displayText;
    }
    return [row.valuePrefix, row.valueNumber, row.valueUnit].filter(Boolean).join(' ').trim();
  }

  public onMeasurementSubmitClick = (): void => {
    if (!this.showMeasurementDecisionSubmit) {
      return;
    }
    if (this.awaitingRetry) {
      this.onSubmitBetweenAttempts();
      return;
    }
    if (this.awaitingSessionReview) {
      this.onSubmitSessionReview();
    }
  };

  public get scanAttemptLabel(): string | null {
    if (
      this.retryLoopActive &&
      this.scanState === 'scanning_in_progress' &&
      this.retryAttemptNumber > 1
    ) {
      return `Attempt ${this.retryAttemptNumber} of ${MINDSET_VITALS_MAX_ATTEMPTS}`;
    }
    return null;
  }

  public get showMeasurementDecisionRetry(): boolean {
    if (!this.awaitingRetry || this.retryStillNeeded.length === 0) {
      return false;
    }

    if (this.isBoundaryVerificationExhausted()) {
      return false;
    }

    return true;
  }

  public get showMeasurementDecisionSubmit(): boolean {
    return hasSubmittableResults(this.sessionReviewRows);
  }

  public get showSessionReviewSubmit(): boolean {
    return hasSubmittableResults(this.sessionReviewRows);
  }

  public get retryButtonDisabled(): boolean {
    return this.hasBlockingScanWarnings;
  }

  public get coachingTip(): string | null {
    if (this.isPreparingScan) {
      return null;
    }
    const tip = this.primaryGuidanceTip;
    if (tip) {
      return tip;
    }
    if (this.scanState === 'scanning_in_progress') {
      return 'Hold still while we measure.';
    }
    return null;
  }

  public get isScanFinalizing(): boolean {
    return this.scanFinalizing;
  }

  public get scanStatusMessage(): string | null {
    if (this.scanState !== 'scanning_in_progress' || this.showSideWarning) {
      return null;
    }
    if (this.isMeasurementCompleting) {
      return 'Please wait while we finish.';
    }
    return this.coachingTip;
  }

  public get showScanStatusMessage(): boolean {
    return !!this.scanStatusMessage;
  }

  public showCardLoader(card: VitalCaptureCard): boolean {
    return (
      this.scanState === 'scanning_in_progress' &&
      !this.scanFinalizing &&
      this.progressPercent < 100
    );
  }

  public get showScanCompleteCardAnimation(): boolean {
    return this.scanState === 'scanning_in_progress' && this.isMeasurementCompleting;
  }

  public showCardCompleteDots(card: VitalCaptureCard): boolean {
    if (!this.showScanCompleteCardAnimation) {
      return false;
    }

    return card.key === 'PR' || card.key === 'RR' || card.key === 'BP' || card.key === 'SpO2';
  }

  private refreshAuthorizationFlags(): void {
    this.authorizationFlags = buildAuthorizationFlagsFromTags(this.getSelectedVitals());
    this.cdr.markForCheck();
  }

  private onSdkAuthorizedVitals(vitals: string[]): void {
    vitals?.forEach((vital) => this.authorizedVitals.add(vital));
    this.refreshAuthorizationFlags();
    console.info('[Vitals Auth] Allowed categories:', this.authorizationFlags);
    console.info('[Vitals Auth] Authorized tag set:', Array.from(this.authorizedVitals));
    this.syncCaptureCards();
  }

  private async authorizeAndSyncVitals(): Promise<string[]> {
    this.authorizedVitals.clear();
    this.authorizationFlags = { pr: false, rr: false, bp: false, spo2: false };

    const authResult = await this.vitalClient!.authorize();
    if (authResult?.authorizedVitals?.length) {
      console.info('[Vitals Auth] authorize() returned cached tags:', authResult.authorizedVitals);
      this.onSdkAuthorizedVitals(authResult.authorizedVitals);
    }
    if (
      typeof authResult?.maxSessionTime === 'number' &&
      Number.isFinite(authResult.maxSessionTime) &&
      authResult.maxSessionTime > 0
    ) {
      this.maxSessionTime = authResult.maxSessionTime;
    }

    await this.mindsetSdkRuntime.captureVitalCoreVersion();
    this.syncCaptureCards();
    this.captureInactivity.enableBackendTouch();
    this.captureInactivity.recordActivity();

    const vitals = await this.waitForAuthorizedVitals(1000);
    if (!vitals.length) {
      console.warn('[Vitals Auth] No authorized tags after authorize() — check SDK authorizedVitals event.');
    }
    return vitals;
  }

  public vitalEmoji = (key: string): string => vitalEmojiIcon(key);

  readonly resultsDisclaimer = VITALS_RESULTS_DISCLAIMER;
  readonly resultsBpNote = VITALS_RESULTS_BP_NOTE;

  public get showResultsBpNote(): boolean {
    return this.authorizationFlags.bp;
  }

  public showVitalMarkBadge = (row: VitalResultRow): boolean =>
    (row.id === 'bp' && this.authorizationFlags.bp) ||
    (row.id === 'spo2' && this.authorizationFlags.spo2);

  public get showResultsDisclaimerGwIcon(): boolean {
    if (!this.resultRows.length) {
      return true;
    }

    return !this.resultRows.some((row) => !this.showVitalMarkBadge(row));
  }

  public get showCoachingTip(): boolean {
    return !!this.coachingTip && (this.scanState === 'ready_to_scan' || this.scanState === 'scanning_in_progress');
  }

  public get scanGuidanceMessage(): string | null {
    if (this.scanState !== 'scanning_in_progress') {
      return null;
    }
    if (this.activeQualityWarnings.length > 0) {
      return this.pickPrimaryWarning();
    }
    return this.coachingTip || 'Hold still while we capture your vitals.';
  }

  public get isResultsView(): boolean {
    if (this.resultsMeasurementActive) {
      return false;
    }

    if (this.scanState === 'scan_failed' && this.resultRows.length === 0) {
      return false;
    }

    return (
      this.resultRows.length > 0 ||
      this.scanState === 'scan_completed' ||
      this.scanState === 'scan_failed'
    );
  }

  public get showFaceFrame(): boolean {
    return (
      this.scanState === 'ready_to_scan' ||
      this.scanState === 'initializing_scan' ||
      this.scanState === 'scanning_in_progress'
    );
  }

  public get showSideWarning(): boolean {
    return (
      !this.isPreparingScan &&
      !this.isScanFinalizing &&
      (this.scanState === 'ready_to_scan' || this.scanState === 'scanning_in_progress') &&
      this.activeQualityWarnings.length > 0
    );
  }

  public get sideAlertMessage(): string {
    if (this.activeQualityWarnings.length > 0) {
      return this.pickPrimaryWarning();
    }
    return this.coachingTip || 'Hold still while we capture your vitals.';
  }

  public get showResultsUnmeasurable(): boolean {
    return hasUnmeasurableResults(this.resultRows);
  }

  public get showResultsSuccessBanner(): boolean {
    return (
      this.scanState === 'scan_completed' &&
      this.vitalsCaptureSubmitted &&
      !this.isSubmitting
    );
  }

  public get showResultsSubmitError(): boolean {
    return (
      !!this.submitErrorMessage &&
      !this.isSubmitting &&
      this.resultRows.length > 0
    );
  }

  public get showScanLineAnimation(): boolean {
    return (
      this.scanState === 'scanning_in_progress' &&
      !this.isMeasurementCompleting
    );
  }

  public get scanProgressSegments() {
    const progress =
      this.scanState === 'scanning_in_progress' ? this.progressPercent : 0;
    return buildScanProgressSegments(progress, this.showScanWarning);
  }

  public get scanLineYValues(): string {
    const top = this.scanOverlay.face.y + 6;
    const bottom = this.scanOverlay.face.y + this.scanOverlay.face.height - 10;
    return `${top};${bottom};${top}`;
  }

  public trackScanSegment = (_index: number, segment: { d: string }): string => segment.d;

  public trackCaptureCard = (_index: number, card: VitalCaptureCard): string => card.key;

  public get startScanButtonText(): string {
    if (this.scanState === 'scan_failed') {
      return 'Try Again';
    }
    if (this.hasMeasuredOnce) {
      return 'Start New Session';
    }
    return 'Start Scan';
  }

  public onRetryBetweenAttempts = (): void => {
    this.resolveRetryPrompt(true);
  };

  public onSubmitBetweenAttempts = (): void => {
    if (!this.showMeasurementDecisionSubmit) {
      return;
    }
    this.userChoseSubmitDuringWait = true;
    this.resolveRetryPrompt(false);
  };

  public onSubmitSessionReview = (): void => {
    if (!this.pendingCaptureMapped || this.isSubmitting || !this.showSessionReviewSubmit) {
      return;
    }
    void this.submitAndShowResults(this.pendingCaptureMapped);
  };

  public onDiscardSessionResultsAndRestart = (): void => {
    if (this.isSubmitting) {
      return;
    }
    this.returnToReadyScan();
    const video = this.videoEl?.nativeElement;
    if (video) {
      void this.mindsetSdkRuntime.startPreview(video);
    }
  };

  private returnToReadyScan(message = '', preserveResults = false): void {
    if (!preserveResults) {
      this.resultRows = [];
      this.pendingCaptureMapped = null;
    }
    this.scanState = 'ready_to_scan';
    this.statusMessage = message;
    this.progressPercent = 0;
    this.scanSecondsRemaining = 0;
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.isSubmitting = false;
    this.showScanWarning = false;
    this.handlingMeasurementStop = false;
    this.measurementInFlight = false;
    this.retryLoopActive = false;
    this.criticalErrorActive = false;
    this.awaitingRetry = false;
    this.awaitingSessionReview = false;
    this.sessionReviewRows = [];
    this.userChoseSubmitDuringWait = false;
    this.submitErrorMessage = '';
    this.retryAttemptNumber = 0;
    this.retryStillNeeded = [];
    this.waitForRetryResolver = null;
    this.resultsMeasurementActive = false;
    this.clearQualityWarnings();
    this.faceNotDetectedWarningMessage = null;
    this.mindsetSdkRuntime.resetMeasurementState();
    this.refreshFaceGuideOverlay();
    this.cdr.markForCheck();
  }

  private resolveRetryPrompt(wantsRetry: boolean): void {
    if (!this.awaitingRetry || !this.waitForRetryResolver) {
      return;
    }

    const resolve = this.waitForRetryResolver;
    this.waitForRetryResolver = null;
    this.awaitingRetry = false;
    this.retryStillNeeded = [];
    resolve(wantsRetry);
    this.cdr.markForCheck();
  }

  private waitForRetryPrompt(
    stillNeeded: string[],
    attempt: number,
    partialEnvelope: Record<string, unknown>,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      this.awaitingRetry = true;
      this.awaitingSessionReview = false;
      this.retryStillNeeded = stillNeeded;
      this.retryAttemptNumber = attempt;
      this.progressPercent = 0;
      this.scanSecondsRemaining = 0;
      this.scanFinalizing = false;
      this.progressAnimatingToComplete = false;
      this.scanState = 'ready_to_scan';
      this.statusMessage = '';
      this.mindsetSdkRuntime.resetMeasurementState();
      this.waitForRetryResolver = resolve;
      this.updateSessionReviewFromSdkResult(partialEnvelope, stillNeeded);

      const video = this.videoEl?.nativeElement;
      if (video) {
        void this.mindsetSdkRuntime.startPreview(video);
      }

      this.refreshFaceGuideOverlay();
      this.cdr.markForCheck();
    });
  }

  private updateSessionReviewFromSdkResult(
    sdkResult: Record<string, unknown>,
    stillNeeded: string[] = [],
  ): void {
    const vitalCoreVersion = this.mindsetSdkRuntime.getVitalCoreVersion();
    const authorizedTags = this.getSelectedVitals();
    let mapped = mapSdkStopResultToCaptureRequest(sdkResult, vitalCoreVersion, authorizedTags);
    mapped = this.applyPendingVitalReadings(mapped, sdkResult, stillNeeded, authorizedTags);
    this.pendingCaptureMapped = mapped;
    this.sessionReviewRows = buildVitalResultRowsForCapture(mapped, this.captureCards);
  }

  private isBoundaryVerificationExhausted(): boolean {
    const needsBoundaryVerify =
      needsPulseRateVerification(this.sessionReviewRows) ||
      needsRespiratoryRateVerification(this.sessionReviewRows);

    if (!needsBoundaryVerify) {
      return false;
    }

    return this.retryAttemptNumber >= MINDSET_VITALS_BOUNDARY_MAX_ATTEMPTS;
  }

  private applyPendingVitalReadings(
    mapped: MappedVitalsCaptureResult,
    sdkResult: Record<string, unknown>,
    stillNeeded: string[],
    authorizedTags: string[],
  ): MappedVitalsCaptureResult {
    const pending = sdkResult['pendingVitalReadings'];
    if (!pending || typeof pending !== 'object') {
      return mapped;
    }

    const pendingReadings = pending as Record<string, Record<string, unknown>>;
    const authorized = new Set(authorizedTags);
    const next: MappedVitalsCaptureResult = { ...mapped };

    const needsRr =
      stillNeeded.some((tag) => tag.startsWith('RR_')) ||
      Object.keys(pendingReadings).some((tag) => tag.startsWith('RR_'));
    if (needsRr) {
      const rrReading =
        (authorized.has('RR_MD') ? pendingReadings['RR_MD'] : undefined) ??
        (authorized.has('RR_GW') ? pendingReadings['RR_GW'] : undefined);
      const rr = this.readPositiveSdkNumber(rrReading?.['rr']);
      if (rr != null) {
        next.breathingRate = rr;
      }
    }

    const needsPr =
      stillNeeded.some((tag) => tag.startsWith('PR_')) ||
      Object.keys(pendingReadings).some((tag) => tag.startsWith('PR_'));
    if (needsPr) {
      const prReading =
        (authorized.has('PR_MD') ? pendingReadings['PR_MD'] : undefined) ??
        (authorized.has('PR_GW') ? pendingReadings['PR_GW'] : undefined);
      const hr = this.readPositiveSdkNumber(prReading?.['hr']);
      if (hr != null) {
        next.pulseRate = hr;
      }
    }

    return next;
  }

  private readPositiveSdkNumber(value: unknown): number | undefined {
    if (value == null) {
      return undefined;
    }

    const parsed = typeof value === 'number' ? value : parseFloat(String(value));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  private showSessionReviewBeforeSubmit(mapped: MappedVitalsCaptureResult): void {
    this.pendingCaptureMapped = mapped;
    this.sessionReviewRows = buildVitalResultRowsForCapture(mapped, this.captureCards);
    this.awaitingSessionReview = true;
    this.awaitingRetry = false;
    this.scanState = 'ready_to_scan';
    this.progressPercent = 0;
    this.scanSecondsRemaining = 0;
    this.statusMessage = '';

    const video = this.videoEl?.nativeElement;
    if (video) {
      void this.mindsetSdkRuntime.startPreview(video);
    }

    this.refreshFaceGuideOverlay();
    this.cdr.markForCheck();
  }

  private beginRetryAttempt(attempt: number, _maxAttempts: number, vitals: string[]): void {
    this.retryAttemptNumber = attempt;
    this.progressPercent = 0;
    this.scanSecondsRemaining = 0;
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.showScanWarning = false;
    this.clearScanTimers();
    this.clearQualityWarnings();
    this.clearFaceNotDetectedWarning();
    this.scanState = 'scanning_in_progress';
    this.statusMessage = '';
    this.refreshFaceGuideOverlay();
    this.mindsetSdkRuntime.markMeasurementStarted();
    console.info(`[Vitals Retry] Starting attempt ${attempt}/${MINDSET_VITALS_MAX_ATTEMPTS} with tags:`, vitals);
    this.cdr.markForCheck();
  }

  private endRetryAttempt(): void {
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.mindsetSdkRuntime.resetMeasurementState();
    this.cdr.markForCheck();
  }

  private async exitCapture(): Promise<void> {
    await this.cleanup();
    this.captureSession.clearActiveSession();
    await this.router.navigate(['/']);
  }

  private async restartFromHomeKeepingPatientId(): Promise<void> {
    const session = {
      patientId: this.patientId,
      registration: this.patientRegistration,
      mindsetPatientAlreadyRegistered: this.mindsetPatientAlreadyRegistered,
      mobilePreRegistered: this.mobilePreRegistered,
      returnUrl: this.returnUrl,
      mobileLaunch: this.isMobileLaunch,
    };

    await this.cleanup();
    this.captureSession.clearActiveSession();
    this.captureSession.saveDoneRestartSnapshot(session);
    await this.mindsetSdkRuntime.ensureCleanCaptureStart();
    window.location.href = `/?v=${Date.now()}`;
  }

  private async completeCaptureExit(status: 'completed' | 'cancelled'): Promise<void> {
    const targetReturnUrl = this.returnUrl?.trim() ?? '';

    await this.cleanup();
    this.captureSession.clearActiveSession();
    await this.mindsetSdkRuntime.ensureCleanCaptureStart();

    if (this.isMobileLaunch) {
      persistMobileLaunchContext(this.patientId, targetReturnUrl || null);
      const params = new URLSearchParams();
      params.set('status', status);
      params.set('mobile', '1');
      if (targetReturnUrl && isAllowedReturnUrl(targetReturnUrl)) {
        params.set('returnUrl', targetReturnUrl);
      }
      window.location.replace(`/scan-complete?${params.toString()}`);
      return;
    }

    if (status === 'completed') {
      await this.restartFromHomeKeepingPatientId();
      return;
    }

    window.location.href = `/?v=${Date.now()}`;
  }

  private async exitCaptureFullReload(): Promise<void> {
    await this.cleanup();
    this.captureSession.clearAll();
    await this.mindsetSdkRuntime.ensureCleanCaptureStart();
    window.location.href = `/?v=${Date.now()}`;
  }

  private resetState(): void {
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.handlingMeasurementStop = false;
    this.measurementInFlight = false;
    this.retryLoopActive = false;
    this.awaitingRetry = false;
    this.awaitingSessionReview = false;
    this.sessionReviewRows = [];
    this.userChoseSubmitDuringWait = false;
    this.submitErrorMessage = '';
    this.retryAttemptNumber = 0;
    this.retryStillNeeded = [];
    this.waitForRetryResolver = null;
    this.hasMeasuredOnce = false;
    this.scanState = 'initializing_scan';
    this.statusMessage = '';
    this.progressPercent = 0;
    this.scanSecondsRemaining = 0;
    this.showScanWarning = false;
    this.isSubmitting = false;
    this.authorizedVitals.clear();
    this.authorizationFlags = { pr: false, rr: false, bp: false, spo2: false };
    this.cameraInfo = null;
    this.activeQualityWarnings = [];
    this.clearQualityWarnings();
    this.captureCards = vitalTagsToCaptureCards([]);
    this.resultRows = [];
    this.pendingCaptureMapped = null;
    this.resultsMeasurementActive = false;
    this.vitalsCaptureSubmitted = false;
    this.captureFlowStarted = false;
    this.mobilePatientValidationFailed = false;
    this.clearFaceGuide();
    this.videoStageStyle = null;
    this.clearFaceNotDetectedWarning();
  }

  private syncCaptureCards(): void {
    this.captureCards = vitalTagsToCaptureCards(this.getSelectedVitals());
    this.cdr.markForCheck();
  }

  private async ensureLocalPatientRegistered(): Promise<void> {
    if (this.mindsetPatientAlreadyRegistered || this.mobilePreRegistered) {
      return;
    }

    const result = await firstValueFrom(
      this.mindsetVitalsService.saveRoboVitalPatientRegistration(this.patientId, {
        heightCm: this.patientRegistration?.heightCm,
        weightKg: this.patientRegistration?.weightKg,
        temperature: this.patientRegistration?.temperature ?? 0,
      }),
    );

    const responseCode = parseInt(result?.responseCode ?? '', 10);
    const failed = result?.results?.some(
      (r) => r?.status && r.status.toLowerCase() !== 'success',
    );
    if ((Number.isFinite(responseCode) && responseCode >= 400) || failed) {
      throw new Error(
        result?.statusMessage ||
        result?.results?.find((r) => r?.syncErrorReason)?.syncErrorReason ||
        'Failed to save patient demographics.',
      );
    }
  }

  private async resolveMobilePatientRegistration(): Promise<void> {
    if (!this.isMobileLaunch) {
      return;
    }

    const status = await firstValueFrom(
      this.mindsetVitalsService.lookupPatient(this.patientId).pipe(
        catchError(() => of({ found: false, message: 'Unable to verify patient registration.' })),
      ),
    );

    if (!status?.found) {
      this.mobilePatientValidationFailed = true;
      const lookupMessage = normalizePatientLookupMessage(status?.message);
      throw new Error(
        lookupMessage.toLowerCase().includes('no patient record found')
          ? MOBILE_PATIENT_NOT_FOUND_MESSAGE
          : lookupMessage || MOBILE_PATIENT_NOT_FOUND_MESSAGE,
      );
    }

    this.mindsetPatientAlreadyRegistered = true;
    this.mobilePreRegistered = true;
    this.patientRegistered = true;
  }

  private async beginCaptureFlow(): Promise<void> {
    if (!this.patientId || this.destroyPending) {
      return;
    }

    if (!window.crossOriginIsolated) {
      this.setFailedState(
        'This browser session is not ready for vitals capture. Please refresh the page and try again.',
        true,
      );
      return;
    }

    try {
      this.scanState = 'initializing_scan';
      this.patientRegistration = this.patientRegistration ?? { memberId: this.patientId };
      await this.resolveMobilePatientRegistration();
      this.patientRegistered = this.mindsetPatientAlreadyRegistered || this.mobilePreRegistered;

      if (!this.patientRegistered) {
        const createResponse = await firstValueFrom(
          this.mindsetVitalsService.createPatient(this.patientId, {
            memberId: this.patientRegistration?.memberId ?? this.patientId,
            email: this.patientRegistration?.email,
            firstName: this.patientRegistration?.firstName,
            lastName: this.patientRegistration?.lastName,
            birthDate: this.patientRegistration?.birthDate,
            heightCm: this.patientRegistration?.heightCm,
            weightKg: this.patientRegistration?.weightKg,
            temperature: this.patientRegistration?.temperature,
          }),
        );
        if (!createResponse?.success) {
          throw new Error(createResponse?.message || 'Failed to create patient');
        }
        this.patientRegistered = true;
      }

      await this.ensureLocalPatientRegistered();

      await this.startCamera();
      this.cdr.markForCheck();
      await this.attachSharedSdk();
      this.syncCaptureCards();
      this.scanState = 'ready_to_scan';
      this.statusMessage = '';
      this.refreshFaceGuideOverlay();
      await this.loadScanInstructionsPreference();
      this.maybeShowInstructionsOverlay();
    } catch (error) {
      if (this.mobilePatientValidationFailed && this.isMobileLaunch) {
        void this.redirectToCaptureErrorPage(this.resolveErrorMessage(error));
        return;
      }

      console.error('Vitals capture flow failed:', error);
      this.setFailedState(this.resolveErrorMessage(error), true);
    }
  }

  private startInactivityMonitor(): void {
    if (this.inactivityMonitorStarted || !this.patientId) {
      return;
    }

    this.inactivityMonitorStarted = true;
    this.captureInactivity.start(this.patientId, () => {
      void this.handleSessionExpired();
    });
  }

  private async loadScanInstructionsPreference(): Promise<void> {
    if (!this.patientId) {
      return;
    }

    try {
      const preference = await firstValueFrom(
        this.mindsetVitalsService.getScanInstructionsPreference(this.patientId).pipe(
          catchError(() => of({ success: false, skip: false })),
        ),
      );

      if (preference.success && preference.skip) {
        this.instructionsAcknowledged = true;
      }
    } catch {
    }
  }

  private maybeShowInstructionsOverlay(): void {
    if (this.instructionsAcknowledged) {
      this.startInactivityMonitor();
      return;
    }

    this.instructionsOverlayCaptureFlow = true;
    this.showInstructionsOverlay = true;
    this.captureInactivity.stop();
    this.cdr.markForCheck();
  }

  private onInstructionsComplete(skipFuture: boolean): void {
    if (skipFuture && this.patientId) {
      void firstValueFrom(
        this.mindsetVitalsService.setScanInstructionsPreference(this.patientId, true).pipe(
          catchError(() => of({ success: false, skip: true })),
        ),
      ).catch(() => undefined);
    }

    this.instructionsAcknowledged = true;
    this.showInstructionsOverlay = false;
    this.startInactivityMonitor();
    this.cdr.markForCheck();
  }

  private async redirectToCaptureErrorPage(message: string): Promise<void> {
    const returnUrl = this.returnUrl?.trim() ?? '';
    const params = new URLSearchParams();
    params.set('title', 'Patient not found');
    params.set('message', message);
    params.set('mobile', '1');

    persistMobileLaunchContext(this.patientId, returnUrl || null);

    await this.cleanup();
    this.captureSession.clearActiveSession();
    await this.mindsetSdkRuntime.ensureCleanCaptureStart();

    if (returnUrl && isAllowedReturnUrl(returnUrl)) {
      params.set('returnUrl', returnUrl);
    }

    window.location.replace(`/capture-error?${params.toString()}`);
  }

  private async handleSessionExpired(): Promise<void> {
    if (this.sessionExpiredHandled || this.isSubmitting) {
      return;
    }

    this.sessionExpiredHandled = true;
    this.captureInactivity.stop();

    if (this.patientId) {
      try {
        await firstValueFrom(this.mindsetVitalsService.invalidateVitalsSession(this.patientId));
      } catch {
      }
    }

    const returnUrl = this.returnUrl?.trim() ?? '';
    const params = new URLSearchParams();
    params.set('title', 'Session expired');
    params.set('message', SESSION_EXPIRED_MESSAGE);
    params.set('mobile', this.isMobileLaunch ? '1' : '0');

    if (returnUrl && isAllowedReturnUrl(returnUrl)) {
      params.set('returnUrl', returnUrl);
    }

    await this.cleanup();
    this.captureSession.clearAll();

    window.location.replace(`/capture-error?${params.toString()}`);
  }

  private async startCamera(): Promise<void> {
    const video = this.videoEl?.nativeElement;
    if (!video) {
      throw new Error('Video element not available.');
    }

    const warmedStream = this.mindsetSdkRuntime.takeWarmCameraStream();
    if (warmedStream) {
      this.mediaStream = warmedStream;
      video.srcObject = this.mediaStream;
      await video.play();
      await this.waitForVideoMetadata(video);
      logMindsetCameraSettings(this.mediaStream.getVideoTracks()[0], 'active (warmed)');
      this.updateVideoStageLayout();
      this.cameraInfo = this.buildCameraInfo();
      this.attachVideoLayoutObserver();
      return;
    }

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({
        video: buildMindsetCameraVideoConstraints(),
        audio: false,
      });
    } catch (error) {
      throw error instanceof Error ? error : new Error('Camera access denied.');
    }

    if (!this.mediaStream) {
      throw new Error('Camera access denied.');
    }

    video.srcObject = this.mediaStream;
    await video.play();
    await this.waitForVideoMetadata(video);
    logMindsetCameraSettings(this.mediaStream.getVideoTracks()[0], 'active');
    this.updateVideoStageLayout();
    this.cameraInfo = this.buildCameraInfo();
    this.attachVideoLayoutObserver();
  }

  private async waitForVideoMetadata(video: HTMLVideoElement): Promise<void> {
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      return;
    }

    await new Promise<void>((resolve) => {
      const onReady = (): void => {
        video.removeEventListener('loadedmetadata', onReady);
        resolve();
      };
      video.addEventListener('loadedmetadata', onReady);
    });
  }

  private buildCameraInfo(): string | null {
    const video = this.videoEl?.nativeElement;
    const track = this.mediaStream?.getVideoTracks()[0];
    if (!video || !track) {
      return null;
    }

    const settings = track.getSettings();
    const width = settings.width ?? video.videoWidth;
    const height = settings.height ?? video.videoHeight;
    const fps = settings.frameRate ? Math.round(settings.frameRate) : null;
    if (!width || !height) {
      return null;
    }

    return fps ? `${width}x${height} @ ${fps}fps` : `${width}x${height}`;
  }

  private async attachSharedSdk(): Promise<void> {
    const video = this.videoEl.nativeElement;
    this.mindsetSdkRuntime.setPatientId(this.patientId);
    this.vitalClient = await this.mindsetSdkRuntime.prepareForNewCapture();
    this.authorizedVitals.clear();
    this.authorizationFlags = { pr: false, rr: false, bp: false, spo2: false };
    this.bindSdkSessionHandlers();
    await this.mindsetSdkRuntime.startPreview(video);
    this.vitalClient = this.mindsetSdkRuntime.getClient();
    await this.mindsetSdkRuntime.captureVitalCoreVersion();
  }

  private bindSdkSessionHandlers(): void {
    this.mindsetSdkRuntime.bindSession({
      onAuthorizedVitals: (vitals) => {
        this.onSdkAuthorizedVitals(vitals ?? []);
      },
      onMaxSessionTime: (duration) => {
        if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
          this.maxSessionTime = duration;
        }
      },
      onTimeLeft: (data) => {
        if (this.scanState === 'scanning_in_progress' && !this.scanFinalizing) {
          this.captureInactivity.recordActivity();
        }

        if (
          !this.retryLoopActive ||
          this.scanState !== 'scanning_in_progress' ||
          this.scanFinalizing
        ) {
          return;
        }

        if (typeof data?.maxTime === 'number' && data.maxTime > 0) {
          this.maxSessionTime = data.maxTime;
        }

        const timeLeft = data?.timeLeft;
        const nextProgress = this.toProgressPercent(data?.percentComplete);
        this.progressPercent = nextProgress;
        this.scanSecondsRemaining =
          timeLeft != null && Number.isFinite(timeLeft) ? Math.max(0, Math.ceil(timeLeft)) : 0;

        if (this.faceNotDetectedWarningMessage && nextProgress > 0) {
          this.clearFaceNotDetectedWarning();
        }

        const measurementComplete =
          nextProgress >= 100 ||
          (timeLeft != null && Number.isFinite(timeLeft) && timeLeft <= 0);

        if (measurementComplete) {
          this.scheduleFinalizeAtCompletion();
        }
        this.cdr.markForCheck();
      },
      onStop: (data) => {
        void this.handleMeasurementStop(data);
      },
      onReady: () => {
        if (this.scanState === 'initializing_scan') {
          this.statusMessage = '';
          this.cdr.markForCheck();
        }
      },
      onStart: (data) => {
        console.info('[Vitals SDK] Measurement started', data);
      },
      onPreviewModeStart: () => {
        console.info('[Vitals SDK] Preview mode started');
      },
      onGuideCoordinates: (coords) => {
        this.lastGuideCoords = coords;
        this.refreshFaceGuideOverlay();
      },
      onSignsMessage: (message) => {
        this.processSignsMessage(message);
      },
      onFaceLost: (info) => {
        this.handleSdkFaceLost(info);
      },
      onRestart: () => {
        this.handleSdkMeasurementRestart();
      },
      onFaceLostTimeout: (info) => {
        this.handleSdkFaceLostTimeout(info);
      },
      onCriticalError: (error) => {
        this.handleSdkCriticalError(error);
      },
      onLog: (msg) => {
        if (msg?.['wasmEnvReport']) {
          const report = msg['wasmEnvReport'] as {
            wasmSupported?: boolean;
            wasmThreads?: boolean;
            likelyJITDisabled?: boolean;
          };
          if (report.wasmSupported === false) {
            this.setFailedState('WebAssembly is not supported in this browser.');
          } else if (report.wasmThreads === false) {
            this.setFailedState(
              'Cross-origin isolation is not active in the vitals worker (SharedArrayBuffer unavailable). ' +
              'Confirm COOP/COEP headers on the HTML page, update wwwroot/web.config, then hard-refresh.',
            );
          } else if (report.likelyJITDisabled) {
            this.setFailedState('WebAssembly performance is degraded. Disable Lockdown Mode or use Chrome on desktop.');
          }
        }
        if (typeof msg?.['error'] === 'string' && msg['error'].includes('Out of memory')) {
          this.setFailedState('Unable to allocate memory for vitals processing.');
        }
      },
      onError: (error) => {
        console.error('Vitals SDK error:', error);
        this.setFailedState(this.resolveSdkErrorMessage(error));
      },
    });
  }

  private async startScan(): Promise<void> {
    if (this.startScanDisabled || !this.vitalClient || this.awaitingRetry) {
      return;
    }

    try {
      await this.runMeasurementSession();
    } catch (error) {
      console.error('Vitals scan failed:', error);
      if (this.criticalErrorActive) {
        this.criticalErrorActive = false;
        return;
      }
      this.returnToReadyScan(this.resolveErrorMessage(error));
    }
  }

  private async runMeasurementSession(): Promise<void> {
    if (!this.vitalClient || this.measurementInFlight) {
      return;
    }

    this.measurementInFlight = true;
    this.retryLoopActive = true;
    this.criticalErrorActive = false;
    this.progressPercent = 0;
    this.scanSecondsRemaining = 0;
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.scanState = 'initializing_scan';
    this.resultRows = [];
    this.pendingCaptureMapped = null;
    this.vitalsCaptureSubmitted = false;
    this.cdr.markForCheck();

    try {
      await this.ensureCameraReadyForMeasurement();

      const video = this.videoEl?.nativeElement;
      if (!video) {
        throw new Error('Video element not available.');
      }

      await this.authorizeAndSyncVitals();

      if (this.hasMeasuredOnce) {
        await this.createNewProSubmissionOrThrow(this.patientId);
      }

      const wantedVitals = this.getSelectedVitals();
      if (!wantedVitals.length) {
        throw new Error('No vitals authorized. Check authorization.');
      }

      const sdkResult = await measureWithRetries(this.vitalClient, video, wantedVitals, {
        maxAttempts: MINDSET_VITALS_MAX_ATTEMPTS,
        onAttemptStarted: (attempt, maxAttempts, vitals) => {
          if (this.criticalErrorActive) {
            return;
          }
          this.beginRetryAttempt(attempt, maxAttempts, vitals);
        },
        waitForRetry: (stillNeeded, attempt, partialEnvelope) => {
          if (this.criticalErrorActive) {
            return Promise.resolve(false);
          }
          return this.waitForRetryPrompt(stillNeeded, attempt, partialEnvelope);
        },
        onAttemptComplete: () => this.endRetryAttempt(),
      });

      if (this.criticalErrorActive) {
        return;
      }

      const vitalCoreVersion = this.mindsetSdkRuntime.getVitalCoreVersion();
      let mapped = mapSdkStopResultToCaptureRequest(
        sdkResult,
        vitalCoreVersion,
        wantedVitals,
      );
      mapped = this.applyPendingVitalReadings(mapped, sdkResult, wantedVitals, wantedVitals);

      const emptyScanMessage =
        (sdkResult as Record<string, unknown> | null)?.['endReason'] === 'face-lost'
          ? VitalsCaptureComponent.FACE_NOT_DETECTED_GIVE_UP_MESSAGE
          : 'We could not measure your vitals. Tap Start Scan to try again.';

      if (this.userChoseSubmitDuringWait) {
        this.userChoseSubmitDuringWait = false;
        const reviewRows = buildVitalResultRowsForCapture(mapped, this.captureCards);
        if (!hasSubmittableResults(reviewRows)) {
          this.resumeReadyScanAfterNoMeasurements(emptyScanMessage);
        } else {
          await this.submitAndShowResults(mapped);
        }
      } else {
        const reviewRows = buildVitalResultRowsForCapture(mapped, this.captureCards);
        if (!hasSubmittableResults(reviewRows)) {
          this.resumeReadyScanAfterNoMeasurements(emptyScanMessage);
        } else {
          this.showSessionReviewBeforeSubmit(mapped);
        }
      }
    } finally {
      this.retryLoopActive = false;
      this.awaitingRetry = false;
      this.waitForRetryResolver = null;
      this.measurementInFlight = false;
      if (!this.awaitingSessionReview && !this.criticalErrorActive) {
        this.retryAttemptNumber = 0;
        this.retryStillNeeded = [];
      }
      this.cdr.markForCheck();
    }
  }

  private getSelectedVitals(): string[] {
    return Array.from(this.authorizedVitals);
  }

  private async waitForAuthorizedVitals(timeoutMs = 5000): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const vitals = this.getSelectedVitals();
      if (vitals.length > 0) {
        return vitals;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.getSelectedVitals();
  }

  private clearScanTimers(): void {
    if (this.scanFinalizeTimer) {
      clearTimeout(this.scanFinalizeTimer);
      this.scanFinalizeTimer = null;
    }
  }

  private scheduleFinalizeAtCompletion(): void {
    if (
      !this.retryLoopActive ||
      this.scanFinalizeTimer ||
      this.scanFinalizing ||
      this.scanState !== 'scanning_in_progress'
    ) {
      return;
    }

    this.scanFinalizeTimer = setTimeout(() => {
      this.scanFinalizeTimer = null;
      void this.finalizeActiveScan();
    }, 400);
  }

  private async finalizeActiveScan(): Promise<void> {
    if (this.scanFinalizing || !this.vitalClient || this.scanState !== 'scanning_in_progress') {
      return;
    }

    this.scanFinalizing = true;
    this.clearScanTimers();
    this.statusMessage = 'Finalizing your results…';
    this.cdr.markForCheck();

    try {
      if (this.progressPercent < 100) {
        await this.animateProgressToComplete();
      } else {
        this.progressPercent = 100;
        this.scanSecondsRemaining = 0;
      }

      const stopPayload = await this.mindsetSdkRuntime.stopMeasurement();
      if (stopPayload) {
        await this.handleMeasurementStop(stopPayload);
      }
    } catch (error) {
      console.error('Vitals finalize failed:', error);
      const message =
        this.resolveSdkErrorMessage(error) || 'Unable to finalize vitals scan. Please try again.';
      this.returnToReadyScan(message);
    } finally {
      this.scanFinalizing = false;
      this.progressAnimatingToComplete = false;
    }
  }

  private animateProgressToComplete(): Promise<void> {
    this.progressAnimatingToComplete = true;
    const startProgress = this.progressPercent;
    const durationMs = 800;

    return new Promise((resolve) => {
      const startedAt = performance.now();

      const step = (now: number): void => {
        const elapsed = now - startedAt;
        const ratio = Math.min(1, elapsed / durationMs);
        this.progressPercent = Math.round(startProgress + (100 - startProgress) * ratio);
        this.scanSecondsRemaining = Math.max(
          0,
          Math.ceil((1 - ratio) * (this.scanSecondsRemaining || this.maxSessionTime)),
        );
        this.cdr.markForCheck();

        if (ratio < 1) {
          requestAnimationFrame(step);
          return;
        }

        this.progressPercent = 100;
        this.scanSecondsRemaining = 0;
        resolve();
      };

      requestAnimationFrame(step);
    });
  }

  private async handleMeasurementStop(data: unknown): Promise<void> {
    if (this.retryLoopActive) {
      return;
    }

    if (
      this.handlingMeasurementStop ||
      this.destroyPending ||
      this.isSubmitting ||
      this.scanState === 'scan_completed' ||
      this.criticalErrorActive
    ) {
      return;
    }

    if (this.scanState !== 'scanning_in_progress' && !this.scanFinalizing) {
      return;
    }

    this.handlingMeasurementStop = true;
    this.clearScanTimers();
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.measurementInFlight = false;
    this.mindsetSdkRuntime.resetMeasurementState();
    this.clearFaceNotDetectedWarning();

    try {
      const result = this.resolveStopResult(data);
      if (!result) {
        this.returnToReadyScan('We could not complete the scan. Please try again.');
      }
    } finally {
      this.handlingMeasurementStop = false;
    }
  }

  private resolveStopResult(data: unknown): unknown {
    if (!data || typeof data !== 'object') {
      return null;
    }

    const record = data as Record<string, unknown>;
    if (
      'finalVitalsMeasurementValues' in record ||
      'signsMsgs' in record ||
      'noValidMeasurements' in record ||
      ('vitals' in record && 'timestamp' in record)
    ) {
      return data;
    }

    if ('result' in record) {
      return record['result'];
    }

    return null;
  }

  private get isMeasurementCompleting(): boolean {
    return this.scanFinalizing || this.progressAnimatingToComplete;
  }

  private toProgressPercent(value?: number): number {
    if (value == null || !Number.isFinite(value)) {
      return 0;
    }
    const normalized = value <= 1 ? value * 100 : value;
    return Math.min(100, Math.max(0, Math.round(normalized)));
  }

  private async submitAndShowResults(mapped: MappedVitalsCaptureResult): Promise<void> {
    this.pendingCaptureMapped = mapped;
    this.isSubmitting = true;
    this.submitErrorMessage = '';
    this.statusMessage = 'Submitting vitals…';

    const previewRows = buildVitalResultRowsForCapture(mapped, this.captureCards);
    this.resultRows = previewRows;
    this.awaitingSessionReview = false;
    this.sessionReviewRows = [];
    this.scanState = 'scan_completed';
    this.vitalsCaptureSubmitted = false;
    void this.stopCameraPreview();
    this.cdr.markForCheck();

    const authorizedTags = this.getSelectedVitals();
    const submitMapped = filterMappedCaptureRequestForAuthorizedTags(mapped, authorizedTags);

    try {
      await this.captureVitalsWithRetry(this.patientId, {
        pulseRate: submitMapped.pulseRate,
        breathingRate: submitMapped.breathingRate,
        bloodPressureSystolic: submitMapped.bloodPressureSystolic,
        bloodPressureDiastolic: submitMapped.bloodPressureDiastolic,
        oxygenSaturation: submitMapped.oxygenSaturation,
        sdkVitalsPayload: mapped.sdkVitalsPayload,
        clientUserAgent: this.resolveClientUserAgent(),
      });

      this.vitalsCaptureSubmitted = true;
      this.statusMessage = this.successMessage;
      this.hasMeasuredOnce = true;
      await this.mindsetSdkRuntime.releaseAfterCapture(this.captureEpoch);
      this.vitalClient = null;
      if (this.isMobileLaunch) {
        void this.completeCaptureExit('completed');
      }
    } catch (err) {
      const apiMessage = extractMindsetVitalsApiErrorMessage(err) || this.failureMessage;
      console.error('[Vitals Capture] Submit failed:', apiMessage, err);
      if (!hasSubmittableResults(previewRows)) {
        this.resumeReadyScanAfterNoMeasurements(apiMessage);
      } else {
        this.submitErrorMessage = apiMessage;
        this.statusMessage = apiMessage;
        this.vitalsCaptureSubmitted = false;
      }
    } finally {
      this.isSubmitting = false;
      this.resultsMeasurementActive = false;
      this.cdr.markForCheck();
    }
  }

  private resumeReadyScanAfterNoMeasurements(message: string): void {
    this.returnToReadyScan(message);
    const video = this.videoEl?.nativeElement;
    if (video) {
      void this.mindsetSdkRuntime.startPreview(video);
    }
    this.cdr.markForCheck();
  }

  private resolveClientUserAgent(): string | undefined {
    if (typeof navigator === 'undefined') {
      return undefined;
    }

    const agent = navigator.userAgent?.trim();
    return agent || undefined;
  }

  private async captureVitalsWithRetry(
    patientId: string,
    request: MindsetVitalsCaptureRequest,
    maxAttempts = 3,
  ): Promise<void> {
    let lastError: unknown;
    let proRecoveryAttempted = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await firstValueFrom(this.mindsetVitalsService.captureVitals(patientId, request));
        return;
      } catch (err) {
        lastError = err;

        if (!proRecoveryAttempted && isMissingProSubmissionCaptureError(err)) {
          proRecoveryAttempted = true;
          await this.createNewProSubmissionOrThrow(patientId);
          continue;
        }

        const canRetry = attempt < maxAttempts && this.isRetriableCaptureError(err);
        if (!canRetry) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }

    throw lastError;
  }

  private async createNewProSubmissionOrThrow(patientId: string): Promise<void> {
    const newPro = await firstValueFrom(this.mindsetVitalsService.createNewProSubmission(patientId));
    if (!newPro?.success) {
      throw new Error(newPro?.message || 'Failed to create a new PRO submission for this session.');
    }
    this.captureInactivity.enableBackendTouch();
  }

  private isRetriableCaptureError(error: unknown): boolean {
    if (!(error instanceof HttpErrorResponse)) {
      return true;
    }

    if (error.status === 0) {
      return true;
    }

    return isGatewayHttpStatus(error.status);
  }

  private resolveErrorMessage(error: unknown): string {
    const apiMessage = extractMindsetVitalsApiErrorMessage(error);
    if (apiMessage) {
      return apiMessage;
    }

    const sdkMessage = this.resolveSdkErrorMessage(error);
    if (sdkMessage) {
      return sdkMessage;
    }

    const message = error instanceof Error ? error.message : '';
    if (message.trim()) {
      return message;
    }
    return this.failureMessage;
  }

  private mapSdkErrorText(message: string): string {
    const trimmed = message.trim();
    if (trimmed.toLowerCase().includes('session has expired')) {
      return SESSION_EXPIRED_MESSAGE;
    }
    if (trimmed.includes('No remaining session attempts')) {
      return 'This scan session has ended. Close the scan window, then tap Capture Vitals again to start a new session.';
    }
    if (trimmed.includes('Worker initialization timeout')) {
      return 'The vitals engine did not finish loading in time.';
    }
    return trimmed;
  }

  private resolveSdkErrorMessage(error: unknown): string | undefined {
    if (error == null) {
      return undefined;
    }

    if (typeof error === 'string' && error.trim()) {
      return this.mapSdkErrorText(error);
    }

    if (error instanceof Error && error.message.trim()) {
      return this.mapSdkErrorText(error.message);
    }

    if (typeof error === 'object') {
      const record = error as Record<string, unknown>;
      const message = record['message'] ?? record['error'] ?? record['reason'];
      if (typeof message === 'string' && message.trim()) {
        return message.trim();
      }
    }

    return undefined;
  }

  private readonly onVideoMetadata = (): void => {
    this.updateVideoStageLayout();
    this.refreshFaceGuideOverlay();
  };

  private updateVideoStageLayout(): void {
    const video = this.videoEl?.nativeElement;
    if (!video) {
      return;
    }

    if (video.videoWidth && video.videoHeight) {
      this.videoStageStyle = {
        aspectRatio: `${video.videoWidth} / ${video.videoHeight}`,
      };
    } else {
      this.videoStageStyle = null;
    }

    this.updateScanOverlayLayout();
  }

  private updateScanOverlayLayout(): void {
    const video = this.videoEl?.nativeElement;
    if (!video?.clientWidth || !video.clientHeight) {
      return;
    }

    this.scanOverlay = computeScanOverlayForStage(video.clientWidth, video.clientHeight);
    this.cdr.markForCheck();
  }

  private attachVideoLayoutObserver(): void {
    const video = this.videoEl?.nativeElement;
    if (!video) {
      return;
    }
    this.detachVideoLayoutObserver();
    this.videoResizeObserver = new ResizeObserver(() => {
      this.ngZone.run(() => {
        this.updateVideoStageLayout();
        this.refreshFaceGuideOverlay();
      });
    });
    this.videoResizeObserver.observe(video);
    video.addEventListener('loadedmetadata', this.onVideoMetadata);
  }

  private detachVideoLayoutObserver(): void {
    const video = this.videoEl?.nativeElement;
    if (video) {
      video.removeEventListener('loadedmetadata', this.onVideoMetadata);
    }
    this.videoResizeObserver?.disconnect();
    this.videoResizeObserver = null;
  }

  private clearFaceGuide(): void {
    this.lastGuideCoords = null;
    this.faceGuideStyle = null;
  }

  private refreshFaceGuideOverlay(): void {
    if (!this.showFaceFrame) {
      this.clearFaceGuide();
      return;
    }

    const video = this.videoEl?.nativeElement;
    if (!video?.videoWidth || !video.clientWidth || !this.lastGuideCoords) {
      this.faceGuideStyle = null;
      this.cdr.markForCheck();
      return;
    }

    const mapped = this.mapVideoRectToDisplay(this.lastGuideCoords, video);
    const cw = video.clientWidth;
    const ch = video.clientHeight;
    this.faceGuideStyle = {
      left: `${(mapped.left / cw) * 100}%`,
      top: `${(mapped.top / ch) * 100}%`,
      width: `${(mapped.width / cw) * 100}%`,
      height: `${(mapped.height / ch) * 100}%`,
    };
    this.cdr.markForCheck();
  }

  private processSignsMessage(message: {
    dataStatus?: Array<string | { message?: string; severity?: string; code?: string }>;
  }): void {
    const statuses = extractSdkWarningStatuses(message?.dataStatus).filter(
      (status) => status.code !== VitalsCaptureComponent.FACE_NOT_DETECTED_CODE,
    );

    if (!statuses.length) {
      return;
    }

    let newWarnings = false;
    for (const status of statuses) {
      if (this.activeQualityWarnings.includes(status.message)) {
        continue;
      }

      newWarnings = true;
      this.addQualityWarning(status.message);
    }

    if (newWarnings) {
      this.cdr.markForCheck();
    }
  }

  private handleSdkFaceLost(info: { message?: string; restart?: number; maxRestarts?: number }): void {
    if (this.scanState !== 'scanning_in_progress' || this.scanFinalizing) {
      return;
    }
    const message =
      info?.message?.trim() ||
      VitalsCaptureComponent.FACE_NOT_DETECTED_RESTARTING_MESSAGE;

    this.setFaceNotDetectedWarning(
      message.includes('restart')
        ? VitalsCaptureComponent.FACE_NOT_DETECTED_RESTARTING_MESSAGE
        : VitalsCaptureComponent.FACE_NOT_DETECTED_MESSAGE,
    );
    console.info('[Vitals FaceLost] SDK restarting measurement', {
      restart: info?.restart,
      maxRestarts: info?.maxRestarts,
    });
    this.cdr.markForCheck();
  }

  private handleSdkMeasurementRestart(): void {
    if (this.scanState !== 'scanning_in_progress') {
      return;
    }

    // Mid-attempt SDK restart — reset progress/countdown only; do not count as app retry.
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.clearScanTimers();
    this.progressPercent = 0;
    this.scanSecondsRemaining =
      this.maxSessionTime > 0 ? Math.ceil(this.maxSessionTime) : 0;
    this.setFaceNotDetectedWarning(VitalsCaptureComponent.FACE_NOT_DETECTED_RESTARTING_MESSAGE);
    this.cdr.markForCheck();
  }

  private handleSdkFaceLostTimeout(info: { message?: string; restarts?: number }): void {
    this.setFaceNotDetectedWarning(VitalsCaptureComponent.FACE_NOT_DETECTED_GIVE_UP_MESSAGE);
    console.warn('[Vitals FaceLost] Gave up after repeated restarts', {
      restarts: info?.restarts,
      message: info?.message,
    });
    this.cdr.markForCheck();
  }

  private handleSdkCriticalError(error: unknown): void {
    this.criticalErrorActive = true;
    this.clearFaceNotDetectedWarning();
    this.clearScanTimers();
    this.scanFinalizing = false;
    this.progressAnimatingToComplete = false;
    this.mindsetSdkRuntime.resetMeasurementState();

    if (this.waitForRetryResolver) {
      this.resolveRetryPrompt(false);
    }

    const message =
      this.resolveSdkCriticalErrorMessage(error) ||
      'A critical vitals error occurred. Please try again.';
    console.error('[Vitals CriticalError]', error);
    this.setFailedState(message);
  }

  private resolveSdkCriticalErrorMessage(error: unknown): string | undefined {
    if (error == null) {
      return undefined;
    }

    if (typeof error === 'string' && error.trim()) {
      return this.mapSdkErrorText(error);
    }

    if (typeof error === 'object') {
      const record = error as Record<string, unknown>;
      const code = typeof record['code'] === 'string' ? record['code'].trim() : '';
      const message =
        typeof record['message'] === 'string'
          ? record['message'].trim()
          : typeof record['error'] === 'string'
            ? record['error'].trim()
            : '';

      if (code && message) {
        return this.mapSdkErrorText(`${code}: ${message}`);
      }
      if (message) {
        return this.mapSdkErrorText(message);
      }
      if (code) {
        return this.mapSdkErrorText(code);
      }
    }

    return this.resolveSdkErrorMessage(error);
  }

  private setFaceNotDetectedWarning(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) {
      return;
    }

    if (
      this.faceNotDetectedWarningMessage &&
      this.faceNotDetectedWarningMessage !== trimmed
    ) {
      this.removeQualityWarning(this.faceNotDetectedWarningMessage);
    }

    this.faceNotDetectedWarningMessage = trimmed;
    this.addQualityWarning(trimmed, { persist: true });
  }

  private clearFaceNotDetectedWarning(): void {
    if (!this.faceNotDetectedWarningMessage) {
      return;
    }
    this.removeQualityWarning(this.faceNotDetectedWarningMessage);
    this.faceNotDetectedWarningMessage = null;
  }

  private get primaryGuidanceTip(): string | null {
    if (this.activeQualityWarnings.length === 0) {
      return null;
    }
    return this.pickPrimaryWarning();
  }

  private pickPrimaryWarning(): string {
    return this.activeQualityWarnings[0];
  }

  private addQualityWarning(message: string, options?: { persist?: boolean }): void {
    const trimmed = message.trim();
    if (!trimmed) {
      return;
    }

    if (!this.activeQualityWarnings.includes(trimmed)) {
      this.activeQualityWarnings = [...this.activeQualityWarnings, trimmed];
    }
    this.showScanWarning = true;

    const existingTimer = this.qualityWarningTimers.get(trimmed);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.qualityWarningTimers.delete(trimmed);
    }

    if (!options?.persist) {
      this.qualityWarningTimers.set(
        trimmed,
        setTimeout(() => this.removeQualityWarning(trimmed), 3000),
      );
    }
  }

  private removeQualityWarning(message: string): void {
    this.qualityWarningTimers.delete(message);
    this.activeQualityWarnings = this.activeQualityWarnings.filter((item) => item !== message);
    if (this.faceNotDetectedWarningMessage === message) {
      this.faceNotDetectedWarningMessage = null;
    }
    if (this.activeQualityWarnings.length === 0) {
      this.showScanWarning = false;
    }
    this.cdr.markForCheck();
  }

  private clearQualityWarnings(): void {
    for (const timer of this.qualityWarningTimers.values()) {
      clearTimeout(timer);
    }
    this.qualityWarningTimers.clear();
    this.activeQualityWarnings = [];
  }

  private mapVideoRectToDisplay(
    rect: { x: number; y: number; width: number; height: number },
    video: HTMLVideoElement,
  ): { left: number; top: number; width: number; height: number } {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const cw = video.clientWidth;
    const ch = video.clientHeight;
    if (!vw || !vh || !cw || !ch) {
      return { left: 0, top: 0, width: 0, height: 0 };
    }

    const scale = Math.min(cw / vw, ch / vh);
    const displayedW = vw * scale;
    const displayedH = vh * scale;
    const offsetX = (cw - displayedW) / 2;
    const offsetY = (ch - displayedH) / 2;
    const mirrorX = vw - rect.x - rect.width;
    return {
      left: mirrorX * scale + offsetX,
      top: rect.y * scale + offsetY,
      width: rect.width * scale,
      height: rect.height * scale,
    };
  }

  private setFailedState(message?: string, _notifyUser = false, keepResults = false): void {
    const resolved = this.mapSdkErrorText((message ?? '').trim() || this.failureMessage);
    if (this.scanState === 'scan_failed' && this.statusMessage === resolved) {
      return;
    }

    this.resultsMeasurementActive = false;
    this.clearQualityWarnings();
    this.faceNotDetectedWarningMessage = null;
    void this.stopCameraPreview();
    this.scanState = 'scan_failed';
    if (!keepResults) {
      this.resultRows = [];
    }
    this.statusMessage = resolved;
    this.cdr.markForCheck();
  }

  private async stopCameraPreview(): Promise<void> {
    this.clearFaceGuide();
    this.detachVideoLayoutObserver();

    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }

    const video = this.videoEl?.nativeElement;
    if (video) {
      video.srcObject = null;
    }

    this.cdr.markForCheck();
  }

  private isCameraStreamActive(): boolean {
    const track = this.mediaStream?.getVideoTracks()[0];
    return !!track && track.readyState === 'live';
  }

  private async ensureCameraReadyForMeasurement(): Promise<void> {
    await this.waitForVideoElement();

    const video = this.videoEl?.nativeElement;
    if (!video) {
      throw new Error('Video element not available.');
    }

    if (!this.isCameraStreamActive() || !video.srcObject) {
      await this.startCamera();
    }

    if (!this.vitalClient) {
      await this.attachSharedSdk();
      return;
    }

    await this.mindsetSdkRuntime.startPreview(video);
    this.refreshFaceGuideOverlay();
  }

  private async cleanup(): Promise<void> {
    this.destroyPending = true;
    this.detachVideoLayoutObserver();
    this.clearFaceGuide();
    this.clearQualityWarnings();
    this.faceNotDetectedWarningMessage = null;
    this.clearScanTimers();

    await this.mindsetSdkRuntime.forceReleaseClient();
    this.vitalClient = null;

    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((track) => track.stop());
      this.mediaStream = null;
    }

    const video = this.videoEl?.nativeElement;
    if (video) {
      video.srcObject = null;
    }

    this.destroyPending = false;
  }
}
