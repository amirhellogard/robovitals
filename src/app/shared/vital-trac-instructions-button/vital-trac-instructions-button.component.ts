import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { VITAL_TRAC_QUICK_VIEW_PATH } from '../../mindset/instructions-for-use.constants';

@Component({
  selector: 'app-vital-trac-instructions-button',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './vital-trac-instructions-button.component.html',
  styleUrl: './vital-trac-instructions-button.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VitalTracInstructionsButtonComponent {
  @Input() variant: 'light' | 'dark' = 'light';
  @Input() label = 'Scan instructions';
  /** When true, emits `open` instead of opening a new browser tab. */
  @Input() useOverlay = false;

  @Output() readonly open = new EventEmitter<void>();

  protected openInstructions(): void {
    if (this.useOverlay) {
      this.open.emit();
      return;
    }

    window.open(VITAL_TRAC_QUICK_VIEW_PATH, '_blank', 'noopener,noreferrer');
  }
}
