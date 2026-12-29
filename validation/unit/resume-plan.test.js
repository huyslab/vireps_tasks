import test from 'node:test';
import assert from 'node:assert/strict';
import {
    OUTCOME,
    planResume,
    prerequisitesOf,
    ratedElementOf,
    structureFingerprint,
    trialInProgress,
    willRunAfterResume
} from '../../core/utils/resume-plan.js';
import { ModuleRegistry } from '../../api/module-registry.js';
import { planReversalResume } from '../../tasks/reversal/resume.js';
import { GO_NO_GO_BLOCK_COUNT, planGoNoGoResume } from '../../tasks/go-no-go/resume.js';
import { planAcceptabilityResume } from '../../tasks/acceptability-judgment/resume.js';

// Module 1 (api/module-registry.js).
const MODULE_1 = [
    { type: 'instructions', config: { text: 'start_message' } },
    { type: 'task', name: 'reversal' },
    { type: 'task', name: 'acceptability_judgment', config: { task_name: 'reversal', game_description: 'squirrel game' } },
    { type: 'task', name: 'go_no_go' },
    { type: 'task', name: 'acceptability_judgment', config: { task_name: 'go_no_go', game_description: 'people game' } },
    { type: 'instructions', config: { text: 'end_message' } }
];
const CONTRACTS = {
    reversal: { plan: planReversalResume },
    go_no_go: { plan: planGoNoGoResume },
    acceptability_judgment: { plan: planAcceptabilityResume }
};
const contractOf = (element) => CONTRACTS[element.name] ?? null;

let index = 0;
const row = (module_element, fields) => ({ trial_index: index++, module_element, ...fields });
const reversalRows = (n) => Array.from({ length: n }, (_, k) => row(1, { trialphase: 'reversal', block: 1 + Math.floor(k / 5), trial: k % 5 }));

function plan({ rows, progress, gapMs = 10_000 }) {
    return planResume({ elements: MODULE_1, contractOf, rows, progress, gapMs });
}

test('a reversal interrupted for under 30 s carries on after the last trial, skipping the one cut off', () => {
    index = 0;
    const rows = [row(0, { trialphase: 'instruction' }), row(1, { trialphase: 'reversal_instruction' }), ...reversalRows(7)];
    const cutOff = { index: index, module_element: 1, trialphase: 'reversal', block: 2, trial: 2 };
    const result = plan({
        rows,
        progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: cutOff }
    });
    assert.equal(result.interrupted, 1);
    assert.deepEqual(result.elements.map((e) => e.action), ['done', 'continue', 'run', 'run', 'run', 'run']);
    assert.deepEqual(result.elements[1].from.done, ['1:0', '1:1', '1:2', '1:3', '1:4', '2:0', '2:1', '2:2']);
    // Named, so the run logs it and later segments skip it too.
    assert.deepEqual(result.elements[1].cutOff, cutOff);
});

test('a trial cut off in an earlier segment stays skipped after a second interruption', () => {
    index = 0;
    // Segment 1 cut off 1:3; segment 2 answered 1:4 and was cut off during 2:0.
    const earlier = { index: 50, module_element: 1, trialphase: 'reversal', block: 1, trial: 3 };
    const rows = [...reversalRows(3), row(1, { trialphase: 'reversal', block: 1, trial: 4, segment: 2 })];
    const cutOff = { index: index + 10, module_element: 1, trialphase: 'reversal', block: 2, trial: 0 };
    const log = { skips: [{ module_element: 1, what: 'trial_in_progress', trial: earlier }] };
    const result = plan({ rows, progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: cutOff, log } });
    assert.deepEqual(result.elements[1].from.done, ['1:0', '1:1', '1:2', '1:4', '1:3', '2:0']);
});

test('a game whose only trial so far was cut off carries on rather than starting again', () => {
    index = 0;
    // Segment 1 cut off the very first trial; segment 2 was interrupted on its reminder.
    const earlier = { index: 3, module_element: 1, trialphase: 'reversal', block: 1, trial: 0 };
    const log = { skips: [{ module_element: 1, what: 'trial_in_progress', trial: earlier }] };
    const result = plan({ rows: [], progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: null, log } });
    assert.deepEqual(result.elements[1], { action: 'continue', from: { done: ['1:0'] } });
});

test('a trial that started and finished is not mistaken for one cut off', () => {
    index = 0;
    const rows = reversalRows(3);
    assert.equal(trialInProgress(rows, { index: 2, module_element: 1, trialphase: 'reversal' }), null);
    const result = plan({ rows, progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: { index: 2, module_element: 1, trialphase: 'reversal', block: 1, trial: 2 } } });
    assert.deepEqual(result.elements[1].from.done, ['1:0', '1:1', '1:2']);
});

test('a reversal interrupted for over 30 s skips the rest of the game', () => {
    index = 0;
    const result = plan({
        rows: reversalRows(40),
        progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: null },
        gapMs: 30_001
    });
    assert.deepEqual(result.elements[1], { action: 'skip', reason: 'gap_over_30s' });
    assert.equal(result.elements[2].action, 'run');
});

test('a task interrupted before its first response starts again from its first page, whatever the gap', () => {
    index = 0;
    const rows = [row(0, { trialphase: 'instruction' }), row(1, { trialphase: 'reversal_instruction' })];
    const result = plan({ rows, progress: { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: null }, gapMs: 600_000 });
    assert.deepEqual(result.elements[1], { action: 'restart' });
});

test('an instruction screen interrupted is shown again', () => {
    const result = plan({ rows: [], progress: { outcomes: {}, element: 0, trial: null } });
    assert.deepEqual(result.elements.map((e) => e.action), ['restart', 'run', 'run', 'run', 'run', 'run']);
});

test('between elements, everything not yet ended runs', () => {
    const result = plan({
        rows: [],
        progress: { outcomes: { 0: OUTCOME.COMPLETED, 1: OUTCOME.COMPLETED, 2: OUTCOME.COMPLETED }, element: null }
    });
    assert.deepEqual(result.elements.map((e) => e.action), ['done', 'done', 'done', 'run', 'run', 'run']);
    assert.equal(result.interrupted, null);
});

test('go/no-go carries on at the next block whatever the gap, and ends if the last block was interrupted', () => {
    assert.equal(GO_NO_GO_BLOCK_COUNT, 2);
    index = 0;
    const block1 = Array.from({ length: 30 }, (_, k) => row(3, { trialphase: 'go_no_go', block: 1, trial: k + 1 }));
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const inBlock1 = plan({ rows: block1, progress: { outcomes, element: 3, unit: { kind: 'block', block: 1 } }, gapMs: 3_600_000 });
    // The rest of block 1 is named, for the log.
    assert.deepEqual(inBlock1.elements[3], { action: 'continue', from: { block: 2 }, blockCutShort: 1 });

    const block2 = [...block1, row(3, { trialphase: 'go_no_go', block: 2, trial: 1 })];
    const inBlock2 = plan({ rows: block2, progress: { outcomes, element: 3, unit: { kind: 'block', block: 2 } } });
    // Block 2 is named too, though the game ends there.
    assert.deepEqual(inBlock2.elements[3], { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 2 });

    // Once block 2's trials were over (its unit finished), the game was done.
    const afterBlock2 = plan({ rows: block2, progress: { outcomes, element: 3, unit: null } });
    assert.deepEqual(afterBlock2.elements[3], { action: 'complete', reason: 'last_block_finished' });
});

test('go/no-go counts a block as begun at its first trial, not at the screens before it', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const block1 = Array.from({ length: 120 }, (_, k) => row(3, { trialphase: 'go_no_go', block: 1, trial: k + 1 }));
    // Block 2 had opened, but only its reminder (or a fullscreen prompt) was on screen.
    const reminder = { index: index, module_element: 3, trialphase: 'resume_reminder' };
    const onReminder = plan({ rows: block1, progress: { outcomes, element: 3, unit: { kind: 'block', block: 2 }, trial: reminder } });
    assert.deepEqual(onReminder.elements[3], { action: 'continue', from: { block: 2 } });

    // Its first trial had started, though it never finished.
    const firstTrial = { index: index, module_element: 3, trialphase: 'go_no_go', block: 2, trial: 1 };
    const inFirstTrial = plan({ rows: block1, progress: { outcomes, element: 3, unit: { kind: 'block', block: 2 }, trial: firstTrial } });
    // The trial cut off is named, for the log, though the game ends there.
    assert.deepEqual(inFirstTrial.elements[3], { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 2, cutOff: firstTrial });
});

test('go/no-go interrupted in practice or the quiz goes to its first block; on instruction pages it starts again', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const pages = [row(3, { trialphase: 'go_no_go_instruction' })];
    // The instructions, practice and quiz unit had started, but no practice trial had.
    const inPages = { outcomes, element: 3, unit: { kind: 'preparation' } };
    assert.deepEqual(plan({ rows: pages, progress: inPages }).elements[3], { action: 'restart' });

    const practice = [...pages, row(3, { trialphase: 'go_no_go_training' })];
    assert.deepEqual(plan({ rows: practice, progress: { outcomes, element: 3 } }).elements[3], { action: 'continue', from: { block: 1 } });

    const quizCutOff = { index: index + 5, module_element: 3, trialphase: 'go_no_go_instruction_quiz' };
    assert.deepEqual(
        plan({ rows: pages, progress: { outcomes, element: 3, trial: quizCutOff } }).elements[3],
        { action: 'continue', from: { block: 1 }, cutOff: quizCutOff }
    );
    const firstPracticeCutOff = { index: index + 5, module_element: 3, trialphase: 'go_no_go_training' };
    assert.deepEqual(
        plan({ rows: pages, progress: { ...inPages, trial: firstPracticeCutOff } }).elements[3],
        { action: 'continue', from: { block: 1 }, cutOff: firstPracticeCutOff }
    );
});

test('go/no-go remembers practice begun in an earlier segment through a second interruption', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const pages = [row(3, { trialphase: 'go_no_go_instruction' })];
    // Segment 1 was cut off in the first practice trial, before it wrote a row. Segment 2
    // was interrupted on block 1's reminder.
    const firstPractice = { index: 40, module_element: 3, trialphase: 'go_no_go_training' };
    const log = { skips: [{ module_element: 3, what: 'trial_in_progress', trial: firstPractice }] };
    const reminder = { index: 41, module_element: 3, trialphase: 'resume_reminder' };
    const result = plan({ rows: pages, progress: { outcomes, element: 3, unit: { kind: 'block', block: 1 }, trial: reminder, log } });
    assert.deepEqual(result.elements[3], { action: 'continue', from: { block: 1 } });

    // The same goes for a block: its first trial cut off in segment 1 counts as begun.
    const block1 = Array.from({ length: 3 }, (_, k) => row(3, { trialphase: 'go_no_go', block: 1, trial: k + 1 }));
    const block2Start = { index: 42, module_element: 3, trialphase: 'go_no_go', block: 2, trial: 1 };
    const later = { skips: [{ module_element: 3, what: 'trial_in_progress', trial: block2Start }] };
    const afterBlock2 = plan({ rows: block1, progress: { outcomes, element: 3, unit: { kind: 'block', block: 2 }, log: later } });
    assert.deepEqual(afterBlock2.elements[3], { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 2 });
});

test('ratings carry on at the next item within 30 s and are skipped after', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed' };
    const rows = [row(2, { trialphase: 'pre_debrief_instructions' }), row(2, { trialphase: 'acceptability_reversal', item_index: 0 })];
    const cutOff = { index: index, module_element: 2, trialphase: 'acceptability_reversal', item_index: 1 };
    assert.deepEqual(
        plan({ rows, progress: { outcomes, element: 2, trial: cutOff } }).elements[2],
        { action: 'continue', from: { next_item: 2 }, cutOff }
    );
    assert.deepEqual(plan({ rows, progress: { outcomes, element: 2 } }).elements[2], { action: 'continue', from: { next_item: 1 } });
    assert.deepEqual(plan({ rows, progress: { outcomes, element: 2 }, gapMs: 31_000 }).elements[2], { action: 'skip', reason: 'gap_over_30s' });
    assert.deepEqual(plan({ rows: rows.slice(0, 1), progress: { outcomes, element: 2 }, gapMs: 31_000 }).elements[2], { action: 'restart' });
});

test('ratings interrupted between items after an earlier cut-off carry on past both', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed' };
    // Item 0 answered, item 1 cut off in segment 1; interrupted before item 2 in segment 2.
    const rows = [row(2, { trialphase: 'acceptability_reversal', item_index: 0 })];
    const earlier = { index: 9, module_element: 2, trialphase: 'acceptability_reversal', item_index: 1 };
    const log = { skips: [{ module_element: 2, what: 'trial_in_progress', trial: earlier }] };
    assert.deepEqual(plan({ rows, progress: { outcomes, element: 2, log } }).elements[2], { action: 'continue', from: { next_item: 2 } });
});

test('each rating element rates the task named in its configuration', () => {
    assert.equal(ratedElementOf(MODULE_1, 2), 1);
    assert.equal(ratedElementOf(MODULE_1, 4), 3);
    assert.equal(ratedElementOf(MODULE_1, 3), null);
});

test('Module 2 tasks need the tasks they rate or depend on', () => {
    const elements = ModuleRegistry.module_2.elements;
    const at = (name, n = 0) => elements.map((e, i) => [e, i]).filter(([e]) => e.name === name)[n][1];
    const ratings = (task) => elements.findIndex((e) => e.config?.task_name === task);
    assert.deepEqual(prerequisitesOf(elements, at('dynamometer_vigour')), [at('dynamometer_calibration')]);
    assert.deepEqual(prerequisitesOf(elements, at('vigour_test')), [at('vigour')]);
    assert.deepEqual(prerequisitesOf(elements, ratings('vigour')), [at('vigour')]);
    assert.deepEqual(prerequisitesOf(elements, at('post_PILT_test')), []);
    // Without the grip, nothing is left needing the calibration.
    const withoutGrip = ModuleRegistry.module_2_without_dynamometer.elements;
    assert.equal(withoutGrip.some((e) => e.requires?.includes('dynamometer_calibration')), false);
});

test('after a resume, what needs a task cut short is not expected to run', () => {
    const elements = [
        { type: 'task', name: 'vigour' },
        { type: 'task', name: 'acceptability_judgment', config: { task_name: 'vigour' } },
        { type: 'task', name: 'vigour_test', requires: ['vigour'] },
        { type: 'task', name: 'post_PILT_test' }
    ];
    const run = { action: 'run' };
    const cutShort = [{ action: 'done', outcome: OUTCOME.CUT_SHORT }, run, run, run];
    assert.deepEqual([0, 1, 2, 3].map((i) => willRunAfterResume(elements, cutShort, i)), [false, false, false, true]);
    const skipping = [{ action: 'skip', reason: 'gap_over_30s' }, run, run, run];
    assert.deepEqual([0, 1, 2, 3].map((i) => willRunAfterResume(elements, skipping, i)), [false, false, false, true]);
    const carryingOn = [{ action: 'continue', from: {} }, run, run, run];
    assert.deepEqual([0, 1, 2, 3].map((i) => willRunAfterResume(elements, carryingOn, i)), [false, true, true, true]);
    // A prerequisite still to come is expected to run, unless what it needs was cut short.
    const chain = [
        { type: 'task', name: 'dynamometer_calibration' },
        { type: 'task', name: 'dynamometer_vigour', requires: ['dynamometer_calibration'] },
        { type: 'task', name: 'acceptability_judgment', config: { task_name: 'dynamometer_vigour' } }
    ];
    assert.equal(willRunAfterResume(chain, [{ action: 'done', outcome: OUTCOME.COMPLETED }, run, run], 2), true);
    assert.equal(willRunAfterResume(chain, [{ action: 'done', outcome: OUTCOME.SKIPPED }, run, run], 2), false);
});

test('a task with no resume rule is skipped rather than run again', () => {
    const elements = [{ type: 'task', name: 'vigour' }];
    const result = planResume({ elements, contractOf: () => null, rows: [], progress: { outcomes: {}, element: 0 }, gapMs: 0 });
    assert.deepEqual(result.elements[0], { action: 'skip', reason: 'not_resumable' });
});

test('the structure fingerprint follows the trial sequence and ignores code', () => {
    const plugin = { info: { name: 'reversal' } };
    const build = (vars, onFinish) => [{ timeline: [{ type: plugin, on_finish: onFinish }], timeline_variables: vars }];
    const a = structureFingerprint(build([{ block: 1, trial: 0, feedback_right: 1 }], () => 1));
    assert.equal(a, structureFingerprint(build([{ trial: 0, feedback_right: 1, block: 1 }], () => 2)));
    assert.notEqual(a, structureFingerprint(build([{ block: 1, trial: 0, feedback_right: 0.01 }], () => 1)));
    assert.match(a, /^[0-9a-f]{8}$/);
});

test('a squirrel game with all its trials done counts as finished, whatever the gap', () => {
    index = 0;
    // The game ends at its limit (n_trials, on every row) or when its blocks run out.
    const rows = reversalRows(40).map((trial) => ({ ...trial, n_trials: 40 }));
    const progress = { outcomes: { 0: OUTCOME.COMPLETED }, element: 1, trial: null };
    for (const gapMs of [5_000, 3_600_000]) {
        const result = plan({ rows, progress, gapMs });
        assert.deepEqual(result.elements[1], { action: 'complete', reason: 'last_trial_finished' });
        // So its ratings follow.
        assert.equal(willRunAfterResume(MODULE_1, result.elements, 2), true);
    }
    // One trial short of the limit, it is not.
    const short = plan({ rows: rows.slice(0, 39), progress, gapMs: 31_000 });
    assert.deepEqual(short.elements[1], { action: 'skip', reason: 'gap_over_30s' });
    // A trial cut off earlier does not bring the limit nearer: the game counts finished ones.
    const earlier = { index: 90, module_element: 1, trialphase: 'reversal', block: 9, trial: 0, n_trials: 40 };
    const log = { skips: [{ module_element: 1, what: 'trial_in_progress', trial: earlier }] };
    assert.equal(plan({ rows: rows.slice(0, 39), progress: { ...progress, log } }).elements[1].action, 'continue');
});

test('go/no-go interrupted after a block\'s last trial, its block still open, has nothing cut short', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const block = (b) => Array.from({ length: 4 }, (_, k) => row(3, { trialphase: 'go_no_go', block: b, trial: k + 1, n_block_trials: 4 }));
    const open = (b) => ({ outcomes, element: 3, unit: { kind: 'block', block: b } });
    const block1 = block(1);
    // The game pauses when the page hides, so the block is not closed once its last trial ends.
    assert.deepEqual(plan({ rows: block1, progress: open(1) }).elements[3], { action: 'continue', from: { block: 2 } });
    const both = [...block1, ...block(2)];
    assert.deepEqual(plan({ rows: both, progress: open(2) }).elements[3], { action: 'complete', reason: 'last_block_finished' });
    // Its last trial cut off before it finished: that block was cut short.
    const cutOff = { index, module_element: 3, trialphase: 'go_no_go', block: 2, trial: 4, n_block_trials: 4 };
    assert.deepEqual(
        plan({ rows: both.slice(0, -1), progress: { ...open(2), trial: cutOff } }).elements[3],
        { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 2, cutOff }
    );
});

test('a people game skipped by a long hide stays skipped when the page closes before it ends', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed', 2: 'completed' };
    const rows = [1, 2].flatMap((b) => [1, 2, 3].map((n) => row(3, { trialphase: 'go_no_go', block: b, trial: n, n_block_trials: 120 })));
    const log = { skips: [
        { module_element: 3, what: 'rest_of_block', block: 2, reason: 'hidden_over_30s' },
        { module_element: 3, what: 'rest_of_element', reason: 'hidden_over_30s' }
    ] };
    const result = plan({ rows, progress: { outcomes, element: 3, unit: { kind: 'block', block: 2 }, log }, gapMs: 2_000 });
    assert.deepEqual(result.elements[3], { action: 'skip', reason: 'already_skipped', blockCutShort: 2 });
    assert.equal(willRunAfterResume(MODULE_1, result.elements, 4), false);
});

test('ratings all answered count as done, whatever the gap', () => {
    index = 0;
    const outcomes = { 0: 'completed', 1: 'completed' };
    const rows = [0, 1, 2].map((n) => row(2, { trialphase: 'acceptability_reversal', item_index: n, n_items: 3 }));
    assert.deepEqual(plan({ rows, progress: { outcomes, element: 2 }, gapMs: 31_000 }).elements[2], { action: 'complete', reason: 'last_trial_finished' });
    assert.deepEqual(plan({ rows: rows.slice(0, 2), progress: { outcomes, element: 2 }, gapMs: 31_000 }).elements[2], { action: 'skip', reason: 'gap_over_30s' });
});
