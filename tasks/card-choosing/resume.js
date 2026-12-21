import { blockUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the card choosing game, PILT (plan, phase C). Each block is a new pair of cards to
 * learn, so each is a fresh start: an interruption carries on at the next block whatever
 * the gap, and one in the last block ends the game. On the summary after a block's choices,
 * the block is over: after the last block's, the game is done and its ratings follow. An interruption in the practice or quiz
 * carries on at block 1 (decision 1); one on the instruction pages before them starts the
 * game again. Main trials carry `block` (1-n) and `n_blocks`; practice trials carry a
 * string block. Pure, so node --test covers it.
 */

export const PILT_QUIZ_PHASES = new Set(['instruction_quiz_item', 'instruction_quiz', 'pilt_instruction_quiz_review']);

const isMainTrial = (row) => row.trialphase === 'pilt' && Number.isInteger(row.block);

export function planPILTResume({ rows, inProgress, skipped = [], unit = null }) {
    const seen = [...rows, ...skipped, ...(inProgress ? [inProgress] : [])];
    // Unknown only before any main trial, when the game carries on at block 1 anyway.
    const counts = seen.filter(isMainTrial).map((row) => row.n_blocks).filter(Number.isInteger);
    return blockUnitPlan({
        rows,
        inProgress,
        skipped,
        unit,
        blockCount: counts.length > 0 ? Math.max(...counts) : Infinity,
        blockOf: (row) => (isMainTrial(row) ? row.block : null),
        isPreparation: (row) => (row.trialphase === 'pilt' && typeof row.block === 'string') || PILT_QUIZ_PHASES.has(row.trialphase)
    });
}

/**
 * Resuming the last round of the card game, the post-learning test (plan, phase C): its
 * blocks (the Pavlovian block, then the learned pairs) are separate tests without feedback,
 * so it carries on at the next block whatever the gap, and ends if the last block was
 * interrupted. Rows carry `test_block` (1-n) and `n_test_blocks`.
 */
export function planPostLearningTestResume({ rows, inProgress, skipped = [], unit = null }) {
    const isTestTrial = (row) => row.trialphase === 'pilt_test' && Number.isInteger(row.test_block);
    const seen = [...rows, ...skipped, ...(inProgress ? [inProgress] : [])];
    const counts = seen.filter(isTestTrial).map((row) => row.n_test_blocks).filter(Number.isInteger);
    return blockUnitPlan({
        rows,
        inProgress,
        skipped,
        unit,
        blockCount: counts.length > 0 ? Math.max(...counts) : Infinity,
        blockOf: (row) => (isTestTrial(row) ? row.test_block : null),
        isPreparation: () => false
    });
}
