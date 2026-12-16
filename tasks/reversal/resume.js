import { singleUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the squirrel game (plan, phase C; decision 7). Its reversal episodes are one
 * learning sequence, so it is a single-block task: back within 30 s it carries on at the
 * trial after the last one finished, skipping the one cut off; otherwise the rest of the
 * game is skipped. Pure, so node --test covers it.
 */

/** A reversal trial's place in the sequence. */
export const reversalTrialKey = (row) => `${row.block}:${row.trial}`;

export function planReversalResume({ rows, inProgress, skipped, gapMs }) {
    return singleUnitPlan({
        rows,
        inProgress,
        skipped,
        gapMs,
        isMain: (row) => row.trialphase === 'reversal',
        from: (finished, cutOff, earlier) => ({
            done: [...finished, ...earlier, ...(cutOff ? [cutOff] : [])].map(reversalTrialKey)
        })
    });
}
