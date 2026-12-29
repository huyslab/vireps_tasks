import { furthestReached, lastPlaceReached, singleUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the ratings after a game (plan, phase C): a single-block task. Back within 30 s
 * the ratings carry on at the item after the last one reached (answered, or cut off now or
 * in an earlier segment); otherwise the rest are skipped. Once the last was answered they are
 * done. Items run in a fixed order, and each carries its `item_index` (from 0) and `n_items`.
 * Pure, so node --test covers it.
 */
export function planAcceptabilityResume({ rows, inProgress, skipped, gapMs, config }) {
    const phase = `acceptability_${config.task_name}`;
    return singleUnitPlan({
        rows,
        inProgress,
        skipped,
        gapMs,
        isMain: (row) => row.trialphase === phase,
        isOver: lastPlaceReached('item_index', 'n_items', 0),
        from: (...reached) => ({ next_item: (furthestReached('item_index')(...reached) ?? -1) + 1 })
    });
}
