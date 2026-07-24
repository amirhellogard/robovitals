export const MINDSET_VITALS_MAX_ATTEMPTS = 3;
/** Max measurement attempts when verifying PR/RR threshold readings (e.g. RR ≤ 8, PR < 40). */
export const MINDSET_VITALS_BOUNDARY_MAX_ATTEMPTS = 2;

export interface MindsetVitalMeasureClient {
  start(vitals: string[], videoEl: HTMLVideoElement): Promise<unknown>;
  on(event: 'stop', handler: (result: unknown) => void): void;
  off(event: 'stop', handler: (result: unknown) => void): void;
}

export interface MeasureWithRetriesOptions {
  maxAttempts?: number;
  onAttemptStarted?: (attempt: number, maxAttempts: number, vitals: string[]) => void;
  onAttemptComplete?: (attempt: number) => void;
  waitForRetry?: (
    stillNeeded: string[],
    attempt: number,
    partialEnvelope: Record<string, unknown>,
  ) => Promise<boolean>;
}

function extractFinalVitalsMap(result: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const finalValues = result['finalVitalsMeasurementValues'];
  if (finalValues && typeof finalValues === 'object') {
    return finalValues as Record<string, Record<string, unknown>>;
  }

  const vitalsWrapper = result['vitals'];
  if (vitalsWrapper && typeof vitalsWrapper === 'object') {
    const inner = (vitalsWrapper as Record<string, unknown>)['vitals'];
    if (inner && typeof inner === 'object') {
      return inner as Record<string, Record<string, unknown>>;
    }
  }

  return {};
}

function readPositiveNumber(value: unknown): number | undefined {
  if (value == null) {
    return undefined;
  }
  const parsed = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function vitalPrefix(tag: string): string {
  return tag.split('_')[0] ?? tag;
}

function isPrOrRrTag(tag: string): boolean {
  return tag.startsWith('PR_') || tag.startsWith('RR_');
}

export function isPrOrRrBoundaryReading(
  tag: string,
  value: Record<string, unknown> | undefined,
): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }

  if (tag.startsWith('PR_')) {
    const hr = readPositiveNumber(value['hr']);
    return hr != null && (hr < 40 || hr > 120);
  }

  if (tag.startsWith('RR_')) {
    const rr = readPositiveNumber(value['rr']);
    return rr != null && (rr < 8 || rr > 30);
  }

  return false;
}

export function gotReading(tag: string, value: Record<string, unknown> | undefined): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }

  if (tag.startsWith('BP_')) {
    const systolic = readPositiveNumber(value['BP_SYS'] ?? value['sbp_mmHg']);
    const diastolic = readPositiveNumber(value['BP_DIA'] ?? value['dbp_mmHg']);
    return systolic != null && diastolic != null;
  }

  if (tag.startsWith('PR_')) {
    const hr = readPositiveNumber(value['hr']);
    return hr != null && hr >= 40 && hr <= 120;
  }

  if (tag.startsWith('RR_')) {
    const rr = readPositiveNumber(value['rr']);
    return rr != null && rr >= 8 && rr <= 30;
  }

  if (tag.startsWith('SPO2_')) {
    return readPositiveNumber(value['spO2']) != null;
  }

  return Object.keys(value).length > 0;
}

function acceptExhaustedBoundaryVitals(
  stillNeeded: string[],
  boundaryVerificationScansByPrefix: Record<string, number>,
  preservedBoundaryReadings: Record<string, Record<string, unknown>>,
  collected: Record<string, Record<string, unknown>>,
): string[] {
  return stillNeeded.filter((tag) => {
    const prefix = vitalPrefix(tag);
    if (
      isPrOrRrTag(tag) &&
      boundaryVerificationScansByPrefix[prefix] >= MINDSET_VITALS_BOUNDARY_MAX_ATTEMPTS &&
      preservedBoundaryReadings[tag]
    ) {
      collected[tag] = preservedBoundaryReadings[tag];
      return false;
    }

    return true;
  });
}

function mergePendingReadings(
  target: Record<string, Record<string, unknown>>,
  preservedBoundaryReadings: Record<string, Record<string, unknown>>,
  collected: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const merged = { ...target };

  for (const [tag, reading] of Object.entries(preservedBoundaryReadings)) {
    if (!collected[tag] && reading) {
      merged[tag] = reading;
    }
  }

  for (const [tag, reading] of Object.entries(collected)) {
    if (reading && !gotReading(tag, reading) && isPrOrRrBoundaryReading(tag, reading)) {
      merged[tag] = reading;
    }
  }

  return merged;
}

export function measureOnce(
  client: MindsetVitalMeasureClient,
  vitals: string[],
  videoEl: HTMLVideoElement,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onStop = (result: unknown): void => {
      client.off('stop', onStop);
      resolve((result ?? {}) as Record<string, unknown>);
    };

    client.on('stop', onStop);
    void client.start(vitals, videoEl).catch((error: unknown) => {
      client.off('stop', onStop);
      reject(error);
    });
  });
}

function mergeCollectedIntoStopEnvelope(
  lastStopEnvelope: Record<string, unknown> | null,
  collected: Record<string, Record<string, unknown>>,
  vitalsByAttempt: Record<string, unknown>[],
  signsByAttempt: Record<string, unknown>[],
  pendingVitalReadings?: Record<string, Record<string, unknown>>,
): Record<string, unknown> {

  const signsMsgs = signsByAttempt[0] || {};
  const prevSignsMsgs = signsByAttempt.slice(1);
  const vitals = vitalsByAttempt[0] || {};
  const prevVitals = vitalsByAttempt.slice(1);

  // Preserve envelope fields from the last real SDK stop (timestamp, versions, etc.).
  const merged: Record<string, unknown> = { ...(lastStopEnvelope ?? {}) };

  merged['vitals'] = vitals;
  merged['prevVitals'] = prevVitals;
  merged['signsMsgs'] = signsMsgs;
  merged['prevSignsMsgs'] = prevSignsMsgs;
  merged['finalVitalsMeasurementValues'] = collected;
  // Caller decides submittability from finalVitalsMeasurementValues (retries example).
  merged['noValidMeasurements'] = false;
  if (pendingVitalReadings && Object.keys(pendingVitalReadings).length > 0) {
    merged['pendingVitalReadings'] = pendingVitalReadings;
  }

  return merged;
}

export async function measureWithRetries(
  client: MindsetVitalMeasureClient,
  videoEl: HTMLVideoElement,
  wantedVitals: string[],
  options?: MeasureWithRetriesOptions,
): Promise<Record<string, unknown>> {
  const maxAttempts = options?.maxAttempts ?? MINDSET_VITALS_MAX_ATTEMPTS;
  const collected: Record<string, Record<string, unknown>> = {};

  const vitalsByAttempt: Record<string, unknown>[] = [];
  const signsByAttempt: Record<string, unknown>[] = [];
  const preservedBoundaryReadings: Record<string, Record<string, unknown>> = {};
  const boundaryVerificationScansByPrefix: Record<string, number> = {};
  let lastStopEnvelope: Record<string, unknown> | null = null;
  let pendingVitalReadings: Record<string, Record<string, unknown>> = {};

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let stillNeeded = wantedVitals.filter((tag) => !gotReading(tag, collected[tag]));
    if (stillNeeded.length === 0) {
      break;
    }

    if (attempt > 1) {
      stillNeeded = acceptExhaustedBoundaryVitals(
        stillNeeded,
        boundaryVerificationScansByPrefix,
        preservedBoundaryReadings,
        collected,
      );
      if (stillNeeded.length === 0) {
        break;
      }

      const partialEnvelope = mergeCollectedIntoStopEnvelope(
        lastStopEnvelope,
        collected,
        vitalsByAttempt,
        signsByAttempt,
        mergePendingReadings(pendingVitalReadings, preservedBoundaryReadings, collected),
      );
      const wantsRetry = await options?.waitForRetry?.(stillNeeded, attempt, partialEnvelope);
      if (!wantsRetry) {
        break;
      }
    }

    for (const tag of stillNeeded) {
      const prefix = vitalPrefix(tag);
      if (isPrOrRrTag(tag)) {
        boundaryVerificationScansByPrefix[prefix] =
          (boundaryVerificationScansByPrefix[prefix] ?? 0) + 1;
      }
    }

    options?.onAttemptStarted?.(attempt, maxAttempts, stillNeeded);

    const attemptResult = await measureOnce(client, stillNeeded, videoEl);
    lastStopEnvelope = attemptResult;


    vitalsByAttempt.unshift(
      attemptResult['vitals'] && typeof attemptResult['vitals'] === 'object'
        ? (attemptResult['vitals'] as Record<string, unknown>)
        : {},
    );
    signsByAttempt.unshift(
      attemptResult['signsMsgs'] && typeof attemptResult['signsMsgs'] === 'object'
        ? (attemptResult['signsMsgs'] as Record<string, unknown>)
        : {},
    );

    const readings = extractFinalVitalsMap(attemptResult);
    pendingVitalReadings = {};
    stillNeeded.forEach((tag) => {
      const reading = readings[tag];
      if (gotReading(tag, reading)) {
        collected[tag] = reading;
        delete preservedBoundaryReadings[tag];
        return;
      }

      if (!reading || typeof reading !== 'object' || Object.keys(reading).length === 0) {
        return;
      }

      pendingVitalReadings[tag] = reading;
      if (isPrOrRrBoundaryReading(tag, reading)) {
        preservedBoundaryReadings[tag] = reading;
      }
    });

    options?.onAttemptComplete?.(attempt);
  }

  acceptExhaustedBoundaryVitals(
    wantedVitals.filter((tag) => !gotReading(tag, collected[tag])),
    boundaryVerificationScansByPrefix,
    preservedBoundaryReadings,
    collected,
  );

  pendingVitalReadings = mergePendingReadings(
    pendingVitalReadings,
    preservedBoundaryReadings,
    collected,
  );

  return mergeCollectedIntoStopEnvelope(
    lastStopEnvelope,
    collected,
    vitalsByAttempt,
    signsByAttempt,
    pendingVitalReadings,
  );
}
