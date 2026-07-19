import { Routes } from '@angular/router';
import { captureSessionGuard } from './mindset/capture-session.guard';
import { HomeComponent } from './pages/home/home.component';

export const routes: Routes = [
  { path: '', component: HomeComponent },
  {
    path: 'capture',
    loadComponent: () => import('./pages/capture/vitals-capture.component').then((m) => m.VitalsCaptureComponent),
    canActivate: [captureSessionGuard],
  },
  {
    path: 'scan-complete',
    loadComponent: () => import('./pages/scan-complete/scan-complete.component').then((m) => m.ScanCompleteComponent),
  },
  {
    path: 'capture-error',
    loadComponent: () =>
      import('./pages/capture-error/capture-error.component').then((m) => m.CaptureErrorComponent),
  },
  { path: '**', redirectTo: '' },
];
