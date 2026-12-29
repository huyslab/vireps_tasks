import { blockUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the people game (plan, phase C; decision 8). Block 2 shows 12 faces never seen
 * in block 1, so each block is a fresh start: an interruption in block 1 carries on at
 * block 2, and one in block 2 ends the game. An interruption in practice or the quiz
 * carries on at block 1 (decision 1); one on the instruction pages starts them again. A
 * trial carries its place in the block (`trial`, from 1) and `n_block_trials`.
 * Pure, so node --test covers it.
 */

export const GO_NO_GO_BLOCK_COUNT = 2;

export const GO_NO_GO_PREPARATION = new Set([
    'go_no_go_training',
    'go_no_go_instruction_quiz',
    'go_no_go_instruction_quiz_review'
]);

/** Whether a main trial is its block's last. */
export const endsGoNoGoBlock = (row) => Number.isInteger(row.trial) && row.trial >= row.n_block_trials;

export function planGoNoGoResume({ rows, inProgress, skipped, unit }) {
    return blockUnitPlan({
        rows,
        inProgress,
        skipped,
        unit,
        blockCount: GO_NO_GO_BLOCK_COUNT,
        blockOf: (row) => (row.trialphase === 'go_no_go' && Number.isInteger(row.block) ? row.block : null),
        isPreparation: (row) => GO_NO_GO_PREPARATION.has(row.trialphase),
        endsBlock: endsGoNoGoBlock
    });
}
