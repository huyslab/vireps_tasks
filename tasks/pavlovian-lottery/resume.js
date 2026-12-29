import { furthestReached, lastPlaceReached, singleUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the lottery (plan, phase C): 30 spins, a single-block task. Back within 30 s it
 * carries on at the spin after the furthest one reached (its result shown, or its reel
 * spinning when the page stopped); otherwise the rest of the spins are skipped. Once the last
 * result was shown (on the completion screen, say) it is done. Both of a spin's screens carry
 * its `prepilt_trial` (1-30) and `n_trials`. Pure, so node --test covers it.
 */

/** The spinning reel and the result: a spin has begun once its reel starts. */
export const LOTTERY_SPIN_PHASES = new Set(['prepilt_spin', 'prepilt_conditioning']);

const lastSpinReached = lastPlaceReached('prepilt_trial', 'n_trials');

export function planLotteryResume({ rows, inProgress, skipped, gapMs }) {
    return singleUnitPlan({
        rows,
        inProgress,
        skipped,
        gapMs,
        isMain: (row) => LOTTERY_SPIN_PHASES.has(row.trialphase),
        // A spin is finished by its result, not by its reel.
        isOver: (finished, earlier) => lastSpinReached(
            finished.filter((row) => row.trialphase === 'prepilt_conditioning'), earlier
        ),
        from: (...reached) => ({ next_spin: (furthestReached('prepilt_trial')(...reached) ?? 0) + 1 })
    });
}
