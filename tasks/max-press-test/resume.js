/**
 * Resuming the tapping warm-up (plan, phase C; decision 9). It measures rather than teaches,
 * so an interrupted run starts again from its first screen, an exception to never showing a
 * trial twice. Once an attempt was final (fast enough, or the second), the measurement is
 * done: an interruption on the feedback screen after it leaves nothing to run. Pure, so
 * node --test covers it.
 */
export function planMaxPressResume({ rows }) {
    return rows.some((row) => row.trialphase === 'max_press_rate' && row.final_attempt === true)
        ? { action: 'complete', reason: 'measured' }
        : { action: 'restart' };
}
