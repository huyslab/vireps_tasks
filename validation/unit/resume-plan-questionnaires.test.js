import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTCOME, planResume } from '../../core/utils/resume-plan.js';
import { ModuleRegistry } from '../../api/module-registry.js';
import { planSelfReportResume } from '../../tasks/self-report/resume.js';

// The Questionnaires module: 0 start, 1 the questionnaires (STAI, ARI, BIS, STAXI-2), 2 end.
const ELEMENTS = ModuleRegistry.questionnaires.elements;
const SETS = ELEMENTS[1].config.questionnaires;
const contractOf = (element) => (element.name === 'self_report' ? { plan: planSelfReportResume } : null);

const screen = (trial_index, set, item_id) => ({
    trial_index,
    module_element: 1,
    questionnaire: SETS[set - 1],
    questionnaire_number: set,
    n_questionnaires: SETS.length,
    item_id
});
/** The last trial to start, as the heartbeat records it. */
const started = (trial_index, set, item_id) => {
    const { trial_index: index, questionnaire, ...trial } = screen(trial_index, set, item_id);
    return { index, ...trial };
};
const running = (set) => ({ kind: 'block', block: set });

function decide({ rows = [], trial = null, unit = null, log = null, gapMs = 3_600_000 }) {
    const progress = { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial, unit, log };
    return planResume({ elements: ELEMENTS, contractOf, rows, progress, gapMs }).elements[1];
}

test('a questionnaire interrupted partway is left for the next one, whatever the gap', () => {
    assert.equal(SETS.length, 4);
    const rows = [screen(1, 1, null), screen(2, 1, 'stai_calm'), screen(3, 1, 'stai_secure')];
    for (const gapMs of [5_000, 3_600_000]) {
        assert.deepEqual(
            decide({ rows, unit: running(1), gapMs }),
            { action: 'continue', from: { block: 2 }, blockCutShort: 1 }
        );
    }
    // The item on screen when the page closed was seen, so it is named, for the log.
    const trial = started(4, 1, 'stai_tense');
    assert.deepEqual(
        decide({ rows, trial, unit: running(1) }),
        { action: 'continue', from: { block: 2 }, blockCutShort: 1, cutOff: trial }
    );
});

test('a questionnaire begins at its first item, not at its instructions', () => {
    // On the first questionnaire's instructions, the task starts again.
    assert.deepEqual(decide({ trial: started(1, 1, null), unit: running(1) }), { action: 'restart' });
    // On the second's, the second runs, and nothing was cut short.
    const rows = [screen(1, 1, null), screen(2, 1, 'stai_calm'), screen(3, 1, null)];
    assert.deepEqual(
        decide({ rows, trial: started(4, 2, null), unit: running(2) }),
        { action: 'continue', from: { block: 2 } }
    );
    // Its first item cut off, before any answer: it had begun.
    const first = started(5, 2, 'ari_annoyed');
    assert.deepEqual(
        decide({ rows: [...rows, screen(4, 2, null)], trial: first, unit: running(2) }),
        { action: 'continue', from: { block: 3 }, blockCutShort: 2, cutOff: first }
    );
});

test('a questionnaire whose items were all answered is not cut short', () => {
    // On its completion screen, the block had ended.
    const rows = [screen(1, 1, null), screen(2, 1, 'stai_pleasant')];
    assert.deepEqual(decide({ rows, trial: started(3, 1, null) }), { action: 'continue', from: { block: 2 } });
    // Stepped back from it to change the last answer: that answer stands, and the next follows.
    const revisit = started(4, 1, 'stai_pleasant');
    assert.deepEqual(
        decide({ rows: [...rows, screen(3, 1, null)], trial: revisit }),
        { action: 'continue', from: { block: 2 }, cutOff: revisit }
    );
    // The last one's: the task is done.
    const last = [...rows, screen(3, 4, 'staxi_more_irritated')];
    assert.deepEqual(decide({ rows: last, trial: started(4, 4, null) }), { action: 'complete', reason: 'last_block_finished' });
});

test('the last questionnaire interrupted partway ends the task', () => {
    const rows = [screen(1, 4, null), screen(2, 4, 'staxi_furious')];
    // It is named, as any other interrupted questionnaire is.
    assert.deepEqual(decide({ rows, unit: running(4) }), { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 4 });
    // The item on screen is named here too.
    const trial = started(3, 4, 'staxi_irritated');
    assert.deepEqual(
        decide({ rows, trial, unit: running(4) }),
        { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 4, cutOff: trial }
    );
});

test('an item cut off in an earlier segment still counts its questionnaire as begun', () => {
    // Segment 1 closed on set 2's first item; segment 2 closed on the reminder before set 3.
    const log = { skips: [{ module_element: 1, what: 'trial_in_progress', trial: started(5, 2, 'ari_annoyed') }] };
    const rows = [screen(2, 1, 'stai_calm')];
    assert.deepEqual(
        decide({ rows, log, trial: { index: 6, module_element: 1, trialphase: 'resume_reminder' } }),
        { action: 'continue', from: { block: 3 } }
    );
});
