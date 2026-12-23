/**
 * Resuming the grip tests (plan, phase C; decision 9). They measure rather than teach, so an
 * interrupted test starts again from its first screen, an exception to never showing a trial
 * twice. Once a test has its measurement, it is done: an interruption after that (on its
 * feedback screen, say) leaves nothing to run. Pure, so node --test covers it.
 */

/** The speed test's successful result row, if it has one. */
export function calibrationResult(rows) {
    return rows.findLast((row) => (
        row.trialphase === 'dynamometer_speed_calibration'
        && row.calibration_retry === false
        && Number(row.median_squeeze_force_n) > 0
    ));
}

export function planCalibrationResume({ rows }) {
    return calibrationResult(rows) ? { action: 'complete', reason: 'measured' } : { action: 'restart' };
}

/** Max strength: done once its ten squeezes gave a result (the results row). */
export function planMaxStrengthResume({ rows }) {
    return rows.some((row) => row.trialphase === 'dynamometer_max_strength_results' && row.calibration_retry === false)
        ? { action: 'complete', reason: 'measured' }
        : { action: 'restart' };
}
