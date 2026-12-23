import {
    createDynVigourCoreTimeline,
    GRIP_VIGOUR_MAIN,
    removePersistentCoinContainer,
    VIGOUR_PRELOAD_IMAGES
} from './vigour-utils.js';
import { createDynamometerVigourInstructions } from './vigour-instructions.js';
import { cleanUpGripTask } from '@utils/dynamometer.js';
import { gateGripGame } from '@utils/grip-session.js';
import { createPreloadTrial } from '@utils/index.js';
import { cutShortOnLongHide } from '@utils/module-run.js';
import { planGripVigourResume } from '@tasks/piggy-banks/resume.js';

/** Resuming grip vigour after an interruption (plan, phase C): a timed single block. */
export const GRIP_VIGOUR_RESUME = {
    unit: 'single',
    plan: planGripVigourResume,
    game: 'piggy-bank game with the grip',
    reminder: () => 'Squeeze the grip quickly to shake coins out of the piggy bank.',
    timed: true,
    onLongHide: cutShortOnLongHide({
        timelineName: GRIP_VIGOUR_MAIN,
        isMain: (row) => row.trialphase === 'dynamometer_vigour_trial'
    })
};

export function createDynamometerVigourTimeline(settings) {
    return gateGripGame({
        preloadTrial: createPreloadTrial(VIGOUR_PRELOAD_IMAGES, settings.task_name),
        game: [
            // Not when resumed (resume.js)
            { timeline: [createDynamometerVigourInstructions(settings)], conditional_function: () => !settings.resume_from },
            createDynVigourCoreTimeline(settings)
        ],
        trialphasePrefix: 'dynamometer_vigour'
    });
}

export function cleanUpDynamometerVigourDemo(settings = {}) {
    cleanUpGripTask(settings);
    removePersistentCoinContainer();
}
