import {
    createVigourCoreTimeline,
    removePersistentCoinContainer,
    VIGOUR_MAIN,
    VIGOUR_PRELOAD_IMAGES
} from './vigour-utils.js';
import { vigour_instructions } from './vigour-instructions.js';
import { createPreloadTrial, pressVerb } from '../../core/utils/index.js';
import { cutShortOnLongHide } from '../../core/utils/module-run.js';
import { planVigourResume } from './resume.js';

/** Resuming the vigour task after an interruption (plan, phase C): a timed single block. */
export const VIGOUR_RESUME = {
    unit: 'single',
    plan: planVigourResume,
    game: 'piggy-bank game',
    reminder: () => `${pressVerb(true)} the piggy bank to shake coins out of it.`,
    timed: true,
    onLongHide: cutShortOnLongHide({ timelineName: VIGOUR_MAIN, isMain: (row) => row.trialphase === 'vigour_trial' })
};

/**
 * Creates the complete timeline for the vigour task (piggy bank shaking)
 * @param {Object} settings - Configuration object containing task parameters
 * @returns {Array} Array of jsPsych timeline objects for the vigour task
 */
export function createVigourTimeline(settings) {
    const vigourTimeline = [
        // Preload all images required for the vigour task
        createPreloadTrial(VIGOUR_PRELOAD_IMAGES, settings.task_name),
        // Show interactive instructions with practice demo; not when resumed (resume.js)
        { timeline: [vigour_instructions], conditional_function: () => !settings.resume_from },
        // Run the main vigour task trials (spread to flatten the array)
        ...createVigourCoreTimeline(settings),
    ];
    
    return vigourTimeline;
}

export function cleanUpVigourDemo() {
    removePersistentCoinContainer();
}
