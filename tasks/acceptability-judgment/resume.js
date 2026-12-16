import { singleUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the ratings after a game (plan, phase C): a single-block task. Back within 30 s
 * the ratings carry on at the item after the last one reached (answered, or cut off now or
 * in an earlier segment); otherwise the rest are skipped. Items run in a fixed order, and
 * each carries its `item_index`. Pure, so node --test covers it.
 */
export function planAcceptabilityResume({ rows, inProgress, skipped, gapMs, config }) {
    const phase = `acceptability_${config.task_name}`;
    return singleUnitPlan({
        rows,
        inProgress,
        skipped,
        gapMs,
        isMain: (row) => row.trialphase === phase,
        from: (finished, cutOff, earlier) => {
            const reached = [...finished, ...earlier, ...(cutOff ? [cutOff] : [])]
                .map((row) => row.item_index)
                .filter(Number.isInteger);
            return { next_item: reached.length > 0 ? Math.max(...reached) + 1 : 0 };
        }
    });
}
