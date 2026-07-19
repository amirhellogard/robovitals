import { inject } from '@angular/core';
import { CanActivateFn, RedirectCommand, Router } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { CaptureSessionService } from './capture-session.service';
import { MindsetVitalsService } from './mindset-vitals.service';
import { isAllowedReturnUrl, persistMobileLaunchContext } from './mobile-launch.helper';
import { normalizePatientLookupMessage } from './mindset-vitals-http-errors';

const PATIENT_NOT_FOUND_MESSAGE =
  'We could not find a patient record for this ID. Return to the app, verify the patient ID, and try again.';

function buildCaptureErrorCommand(
  router: Router,
  options: { title: string; message: string; returnUrl?: string | null },
) {
  const queryParams: Record<string, string> = {
    title: options.title,
    message: options.message,
    mobile: '1',
  };
  if (options.returnUrl) {
    queryParams['returnUrl'] = options.returnUrl;
  }
  return new RedirectCommand(router.createUrlTree(['/capture-error'], { queryParams }), {
    replaceUrl: true,
  });
}

export const captureSessionGuard: CanActivateFn = (route) => {
  const session = inject(CaptureSessionService);
  const router = inject(Router);
  const mindsetVitals = inject(MindsetVitalsService);

  const patientId = (
    route.queryParamMap.get('patientId') ||
    route.queryParamMap.get('patient_id') ||
    ''
  ).trim();

  const explicitReturn = (
    route.queryParamMap.get('returnUrl') ||
    route.queryParamMap.get('return_url') ||
    ''
  ).trim();
  const returnUrl = explicitReturn && isAllowedReturnUrl(explicitReturn) ? explicitReturn : null;

  if (patientId) {
    if (session.hasActiveSession() && session.getSession().patientId === patientId) {
      return true;
    }

    return mindsetVitals.lookupPatient(patientId).pipe(
      map((status) => {
        if (status?.found) {
          persistMobileLaunchContext(patientId, returnUrl);
          session.setSession({
            patientId,
            registration: { memberId: patientId },
            mindsetPatientAlreadyRegistered: true,
            mobilePreRegistered: true,
            returnUrl,
            mobileLaunch: true,
          });
          return true;
        }

        const lookupMessage = normalizePatientLookupMessage(status?.message);
        return buildCaptureErrorCommand(router, {
          title: 'Patient not found',
          message:
            lookupMessage.toLowerCase().includes('no patient record found') ||
            lookupMessage.toLowerCase().includes('not found')
              ? PATIENT_NOT_FOUND_MESSAGE
              : lookupMessage || PATIENT_NOT_FOUND_MESSAGE,
          returnUrl,
        });
      }),
      catchError(() =>
        of(
          buildCaptureErrorCommand(router, {
            title: 'Patient not found',
            message:
              'We could not verify this patient ID. Check that the backend is running and try again.',
            returnUrl,
          }),
        ),
      ),
    );
  }

  if (session.hasActiveSession()) {
    return true;
  }

  return router.createUrlTree(['/']);
};
