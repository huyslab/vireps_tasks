import { createPITCoreTimeline, PITPreloadImages } from '@tasks/piggy-banks/PIT-utils.js';
import { PITInstructions } from '@tasks/piggy-banks/PIT-instructions.js';
import { PIT_RESUME } from '@tasks/piggy-banks/PIT-timeline.js';
import { cleanUpGripTask, listenForSqueezes, releaseGrip } from '@utils/dynamometer.js';
import { gateGripGame } from '@utils/grip-session.js';
import { createPreloadTrial } from '@utils/index.js';
import { renderDebugForceGraph, createDebugForceGraphUpdater } from './debug-graph.js';

// Lets the shared PIT trial take its presses from grip squeezes instead of taps.
function makeDynamometerInputAdapter(settings) {
    return {
        renderFeedback: renderDebugForceGraph,
        bind: onPress => listenForSqueezes(onPress, { onForce: createDebugForceGraphUpdater() }),
        finish: () => releaseGrip(settings)
    };
}

/** Resuming grip PIT after an interruption: as PIT, squeezing instead of tapping. */
export const GRIP_PIT_RESUME = {
    ...PIT_RESUME,
    game: 'piggy-bank game in the clouds, with the grip',
    reminder: () => 'Squeeze the grip quickly to shake the piggy bank. The coins still count, though you will not see them.'
};

export function createDynamometerPITTimeline(settings) {
    const dynamometerSettings = { ...settings, inputMode: 'dynamometer' };
    dynamometerSettings.inputAdapter = makeDynamometerInputAdapter(dynamometerSettings);
    return gateGripGame({
        preloadTrial: createPreloadTrial(PITPreloadImages(dynamometerSettings), settings.task_name),
        game: [
            // Not when resumed (resume.js)
            { timeline: [PITInstructions(dynamometerSettings)], conditional_function: () => !settings.resume_from },
            createPITCoreTimeline(dynamometerSettings)
        ],
        trialphasePrefix: 'dynamometer_pit'
    });
}

export const cleanUpDynamometerPITDemo = cleanUpGripTask;
