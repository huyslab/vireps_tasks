import { createPITCoreTimeline, PIT_MAIN, PITPreloadImages } from './PIT-utils.js';
import { PITInstructions } from './PIT-instructions.js';
import { createPreloadTrial, pressVerb } from '../../core/utils/index.js';
import { cutShortOnLongHide } from '../../core/utils/module-run.js';
import { planPITResume } from './resume.js';

/** Resuming PIT after an interruption (plan, phase C): a timed single block. */
export const PIT_RESUME = {
    unit: 'single',
    plan: planPITResume,
    game: 'piggy-bank game in the clouds',
    reminder: () => `${pressVerb(true)} the piggy bank to shake it. The coins still count, though you will not see them.`,
    timed: true,
    onLongHide: cutShortOnLongHide({
        timelineName: PIT_MAIN,
        isMain: (row) => row.trialphase === 'pit_trial' || row.trialphase === 'dynamometer_pit_trial'
    })
};

/**
 * Creates the complete timeline for the PIT (Pavlovian-Instrumental Transfer) task
 * @param {Object} settings - Configuration object containing task parameters and session info
 * @returns {Array} Array of jsPsych timeline objects for the PIT task
 */
export function createPITTimeline(settings) {
    const PIT_timeline = [
        // Preload all images required for the PIT task
        createPreloadTrial(PITPreloadImages(settings), settings.task_name),
        // Show task instructions with option to review; not when resumed (resume.js)
        { timeline: [PITInstructions(settings)], conditional_function: () => !settings.resume_from },
        // Run the main PIT task trials
        createPITCoreTimeline(settings)
    ];

    return PIT_timeline;
}