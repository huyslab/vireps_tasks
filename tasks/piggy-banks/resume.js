import { furthestReached, lastPlaceReached, singleUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the piggy-bank games (plan, phase C): vigour, PIT, the vigour test and grip
 * vigour each run a fixed list of trials, numbered 1-n in `trial_number`. Each is a
 * single-block task: back within 30 s it carries on at the trial after the furthest one
 * reached (finished, or cut off now or earlier); otherwise the rest of it is skipped. Once
 * its last trial finished (`n_trials` says how many there are) it is done, whatever the gap.
 * Numbering by place, not by stimulus, because PIT repeats trials exactly. Pure, so
 * node --test covers it.
 */
export function planPiggyBankResume(mainPhases, numberField = 'trial_number') {
    const phases = new Set([].concat(mainPhases));
    return ({ rows, inProgress, skipped, gapMs }) => singleUnitPlan({
        rows,
        inProgress,
        skipped,
        gapMs,
        isMain: (row) => phases.has(row.trialphase),
        isOver: lastPlaceReached(numberField, 'n_trials'),
        from: (...reached) => ({ next_trial: (furthestReached(numberField)(...reached) ?? 0) + 1 })
    });
}

export const planVigourResume = planPiggyBankResume('vigour_trial');
// PIT numbers its trials in pit_trial_number; with the grip, its trials are dynamometer_pit_trial.
export const planPITResume = planPiggyBankResume(['pit_trial', 'dynamometer_pit_trial'], 'pit_trial_number');
export const planVigourTestResume = planPiggyBankResume('vigour_test');
export const planGripVigourResume = planPiggyBankResume('dynamometer_vigour_trial');
