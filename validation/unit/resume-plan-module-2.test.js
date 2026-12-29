import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTCOME, planResume, willRunAfterResume } from '../../core/utils/resume-plan.js';
import { ModuleRegistry } from '../../api/module-registry.js';
import { planAcceptabilityResume } from '../../tasks/acceptability-judgment/resume.js';
import { planMaxPressResume } from '../../tasks/max-press-test/resume.js';
import { planLotteryResume } from '../../tasks/pavlovian-lottery/resume.js';
import { planPILTResume, planPostLearningTestResume } from '../../tasks/card-choosing/resume.js';
import { planGripVigourResume, planPITResume, planVigourResume, planVigourTestResume } from '../../tasks/piggy-banks/resume.js';
import { planCalibrationResume, planMaxStrengthResume } from '../../tasks/dynamometer-calibration/resume.js';

// Module 2 with the grip (api/module-registry.js), and the plans its tasks register.
const ELEMENTS = ModuleRegistry.module_2.elements;
const CONTRACTS = {
    max_press_test: planMaxPressResume,
    pavlovian_lottery: planLotteryResume,
    PILT: planPILTResume,
    acceptability_judgment: planAcceptabilityResume,
    vigour: planVigourResume,
    dynamometer_calibration: planCalibrationResume,
    dynamometer_vigour: planGripVigourResume,
    PIT: planPITResume,
    vigour_test: planVigourTestResume,
    post_PILT_test: planPostLearningTestResume,
    dynamometer_max_strength: planMaxStrengthResume
};
const contractOf = (element) => (CONTRACTS[element.name] ? { plan: CONTRACTS[element.name] } : null);
const at = (name) => ELEMENTS.findIndex((element) => element.name === name);

let index = 0;
const row = (module_element, fields) => ({ trial_index: index++, module_element, ...fields });
// Every element before `element` ran to its end.
const doneBefore = (element) => Object.fromEntries(Array.from({ length: element }, (_, i) => [i, OUTCOME.COMPLETED]));

function planAt(name, { rows = [], trial = null, unit = null, log = null, gapMs = 10_000 }) {
    const element = at(name);
    const progress = { outcomes: doneBefore(element), element, trial, unit, log };
    return planResume({ elements: ELEMENTS, contractOf, rows, progress, gapMs });
}
const decisionAt = (name, input) => planAt(name, input).elements[at(name)];

test('every Module 2 task can be resumed', () => {
    const missing = ELEMENTS.filter((element) => element.type === 'task' && !CONTRACTS[element.name]);
    assert.deepEqual(missing, []);
});

test('the tapping warm-up starts again until an attempt was final, then counts as done', () => {
    index = 0;
    const slow = row(at('max_press_test'), { trialphase: 'max_press_rate', avgSpeed: 2, attempt: 1, final_attempt: false });
    assert.deepEqual(decisionAt('max_press_test', { rows: [slow] }), { action: 'restart' });
    const second = row(at('max_press_test'), { trialphase: 'max_press_rate', avgSpeed: 2, attempt: 2, final_attempt: true });
    assert.deepEqual(decisionAt('max_press_test', { rows: [slow, second], gapMs: 600_000 }), { action: 'complete', reason: 'measured' });
});

test('the lottery carries on at the spin after the furthest reached within 30 s, and is skipped after', () => {
    index = 0;
    const lottery = at('pavlovian_lottery');
    const rows = [
        row(lottery, { trialphase: 'prepilt_instruction' }),
        ...Array.from({ length: 4 }, (_, k) => row(lottery, { trialphase: 'prepilt_conditioning', prepilt_trial: k + 1 }))
    ];
    // Spin 5's reel was turning (its row is not recorded).
    const reel = { index: index, module_element: lottery, trialphase: 'prepilt_spin', prepilt_trial: 5 };
    assert.deepEqual(decisionAt('pavlovian_lottery', { rows, trial: reel }), { action: 'continue', from: { next_spin: 6 }, cutOff: reel });
    assert.deepEqual(decisionAt('pavlovian_lottery', { rows }), { action: 'continue', from: { next_spin: 5 } });
    assert.deepEqual(decisionAt('pavlovian_lottery', { rows, gapMs: 31_000 }), { action: 'skip', reason: 'gap_over_30s' });
    assert.deepEqual(decisionAt('pavlovian_lottery', { rows: rows.slice(0, 1) }), { action: 'restart' });
});

test('a single-block game cut off on an instruction page twice still starts again', () => {
    index = 0;
    const vigour = at('vigour');
    const page = { index: 7, module_element: vigour, trialphase: 'vigour_instructions' };
    const log = { skips: [{ module_element: vigour, what: 'trial_in_progress', trial: page }] };
    assert.deepEqual(decisionAt('vigour', { rows: [], log }), { action: 'restart' });
});

test('the card game carries on at the next block whatever the gap, and ends if its last block was interrupted', () => {
    index = 0;
    const pilt = at('PILT');
    const practice = row(pilt, { trialphase: 'pilt', block: 'practice2', trial: 0 });
    const block = (b) => Array.from({ length: 3 }, (_, k) => row(pilt, { trialphase: 'pilt', block: b, trial: k + 1, n_blocks: 15 }));
    const rows = [practice, ...block(1), ...block(2)];
    // Inside block 2: the rest of it is named, for the log.
    assert.deepEqual(
        decisionAt('PILT', { rows, unit: { kind: 'block', block: 2 }, gapMs: 3_600_000 }),
        { action: 'continue', from: { block: 3 }, blockCutShort: 2 }
    );
    // On block 2's summary, its choices over: nothing of it is cut short.
    const summary = { index: index, module_element: pilt, trialphase: 'card_choosing_inter_block' };
    assert.deepEqual(decisionAt('PILT', { rows, trial: summary }), { action: 'continue', from: { block: 3 } });
    // On block 3's screen before its first choice: block 3 runs.
    assert.deepEqual(decisionAt('PILT', { rows, unit: { kind: 'block', block: 3 } }), { action: 'continue', from: { block: 3 } });

    const all = [practice, ...Array.from({ length: 15 }, (_, b) => block(b + 1)).flat()];
    assert.deepEqual(decisionAt('PILT', { rows: all, unit: { kind: 'block', block: 15 } }), { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 15 });
    // On the last summary, the game is done, and its ratings follow.
    const done = planAt('PILT', { rows: all, trial: summary });
    assert.deepEqual(done.elements[pilt], { action: 'complete', reason: 'last_block_finished' });
    assert.equal(willRunAfterResume(ELEMENTS, done.elements, pilt + 1), true);
    // In the practice or quiz: carry on at block 1; on the pages before them: start again.
    assert.deepEqual(decisionAt('PILT', { rows: [practice] }), { action: 'continue', from: { block: 1 } });
    const quiz = row(pilt, { trialphase: 'instruction_quiz' });
    assert.deepEqual(decisionAt('PILT', { rows: [quiz] }), { action: 'continue', from: { block: 1 } });
    const pages = row(pilt, { trialphase: 'pilt_instruction' });
    assert.deepEqual(decisionAt('PILT', { rows: [pages] }), { action: 'restart' });
});

test('the post-learning test carries on at its next block, the Pavlovian block counting as the first', () => {
    index = 0;
    const test = at('post_PILT_test');
    const pavlovian = Array.from({ length: 3 }, (_, k) => row(test, { trialphase: 'pilt_test', block: 'pavlovian', trial: k, test_block: 1, n_test_blocks: 5 }));
    // Confidence ratings carry the block's place too, but no trial of their own.
    const confidence = row(test, { trialphase: 'test-confidence', test_block: 1, n_test_blocks: 5 });
    assert.deepEqual(decisionAt('post_PILT_test', { rows: [...pavlovian, confidence], gapMs: 3_600_000 }), { action: 'continue', from: { block: 2 } });
    const inBlock1 = { kind: 'block', block: 1 };
    assert.deepEqual(
        decisionAt('post_PILT_test', { rows: [...pavlovian, confidence], unit: inBlock1 }),
        { action: 'continue', from: { block: 2 }, blockCutShort: 1 }
    );
    const last = row(test, { trialphase: 'pilt_test', block: 4, trial: 1, test_block: 5, n_test_blocks: 5 });
    assert.deepEqual(
        decisionAt('post_PILT_test', { rows: [...pavlovian, last], unit: { kind: 'block', block: 5 } }),
        { action: 'skip', reason: 'last_block_interrupted', blockCutShort: 5 }
    );
    const instructions = row(test, { trialphase: 'post-pilt_test_test_instructions' });
    assert.deepEqual(decisionAt('post_PILT_test', { rows: [instructions] }), { action: 'restart' });
});

test('the piggy-bank games carry on at the trial after the furthest reached, numbered by place', () => {
    index = 0;
    const pit = at('PIT');
    // PIT repeats trials exactly: trials 4 and 5 could be the same piggy bank and cue.
    const rows = [1, 2, 3, 4].map((n) => row(pit, { trialphase: 'pit_trial', pit_trial_number: n, magnitude: 2, ratio: 8 }));
    const cutOff = { index: index, module_element: pit, trialphase: 'pit_trial', pit_trial_number: 5, magnitude: 2, ratio: 8 };
    assert.deepEqual(decisionAt('PIT', { rows, trial: cutOff }), { action: 'continue', from: { next_trial: 6 }, cutOff });
    assert.deepEqual(decisionAt('PIT', { rows, gapMs: 31_000 }), { action: 'skip', reason: 'gap_over_30s' });

    const vigourTest = at('vigour_test');
    const choices = [1, 2].map((n) => row(vigourTest, { trialphase: 'vigour_test', trial_number: n }));
    assert.deepEqual(decisionAt('vigour_test', { rows: choices }), { action: 'continue', from: { next_trial: 3 } });

    const grip = at('dynamometer_vigour');
    const squeezes = [1, 2, 3].map((n) => row(grip, { trialphase: 'dynamometer_vigour_trial', trial_number: n }));
    assert.deepEqual(decisionAt('dynamometer_vigour', { rows: squeezes }), { action: 'continue', from: { next_trial: 4 } });
});

test('the grip tests start again until measured, then count as done', () => {
    index = 0;
    const calibration = at('dynamometer_calibration');
    const retry = row(calibration, { trialphase: 'dynamometer_speed_calibration', calibration_retry: true, median_squeeze_force_n: null });
    assert.deepEqual(decisionAt('dynamometer_calibration', { rows: [retry] }), { action: 'restart' });
    const measured = row(calibration, { trialphase: 'dynamometer_speed_calibration', calibration_retry: false, median_squeeze_force_n: 22.5 });
    assert.deepEqual(decisionAt('dynamometer_calibration', { rows: [retry, measured] }), { action: 'complete', reason: 'measured' });

    const strength = at('dynamometer_max_strength');
    const squeezes = Array.from({ length: 6 }, (_, k) => row(strength, { trialphase: 'dynamometer_max_strength_trial', trial_number: k + 1 }));
    assert.deepEqual(decisionAt('dynamometer_max_strength', { rows: squeezes }), { action: 'restart' });
    const results = row(strength, { trialphase: 'dynamometer_max_strength_results', calibration_retry: false });
    assert.deepEqual(decisionAt('dynamometer_max_strength', { rows: [...squeezes, results] }), { action: 'complete', reason: 'measured' });
});

test('a grip game runs after its calibration counts as done, and not after one cut short', () => {
    index = 0;
    const calibration = at('dynamometer_calibration');
    const grip = at('dynamometer_vigour');
    const measured = row(calibration, { trialphase: 'dynamometer_speed_calibration', calibration_retry: false, median_squeeze_force_n: 22.5 });
    const done = planAt('dynamometer_calibration', { rows: [measured] });
    assert.equal(willRunAfterResume(ELEMENTS, done.elements, grip), true);

    const vigour = at('vigour');
    const trials = [1, 2].map((n) => row(vigour, { trialphase: 'vigour_trial', trial_number: n }));
    const cutShort = planAt('vigour', { rows: trials, gapMs: 31_000 });
    assert.deepEqual(cutShort.elements[vigour], { action: 'skip', reason: 'gap_over_30s' });
    // Its ratings and the vigour test need vigour to have run to its end.
    assert.equal(willRunAfterResume(ELEMENTS, cutShort.elements, vigour + 1), false);
    assert.equal(willRunAfterResume(ELEMENTS, cutShort.elements, at('vigour_test')), false);
    assert.equal(willRunAfterResume(ELEMENTS, cutShort.elements, at('PIT')), true);
});

// Each single-block task's main trials, numbered 1-n, every row carrying n.
const NUMBERED = [
    ['pavlovian_lottery', 'prepilt_conditioning', 'prepilt_trial', 30],
    ['vigour', 'vigour_trial', 'trial_number', 36],
    ['dynamometer_vigour', 'dynamometer_vigour_trial', 'trial_number', 27],
    ['PIT', 'pit_trial', 'pit_trial_number', 72],
    ['vigour_test', 'vigour_test', 'trial_number', 9]
];

test('a single-block task whose last trial finished is done, whatever the gap, and what needs it runs', () => {
    for (const [name, trialphase, field, n] of NUMBERED) {
        index = 0;
        const element = at(name);
        const rows = Array.from({ length: n }, (_, k) => row(element, { trialphase, [field]: k + 1, n_trials: n }));
        // On the task's closing screen, or between its last trial and its end.
        const closing = { index, module_element: element, trialphase: 'closing_screen' };
        for (const trial of [closing, { index: index - 1, module_element: element, ...rows.at(-1) }]) {
            for (const gapMs of [5_000, 3_600_000]) {
                assert.deepEqual(decisionAt(name, { rows, trial, gapMs }), { action: 'complete', reason: 'last_trial_finished' }, name);
            }
        }
        // Its last trial still on screen when the page closed: the 30 s rule holds.
        const cutOff = { index: index - 1, module_element: element, trialphase, [field]: n, n_trials: n };
        const unfinished = rows.slice(0, -1);
        assert.deepEqual(decisionAt(name, { rows: unfinished, trial: cutOff, gapMs: 31_000 }), { action: 'skip', reason: 'gap_over_30s', cutOff }, name);
        assert.equal(decisionAt(name, { rows: unfinished, trial: cutOff }).action, 'continue', name);
        // Cut off in an earlier segment, which had no trial left to run: done.
        const log = { skips: [{ module_element: element, what: 'trial_in_progress', trial: cutOff }] };
        assert.deepEqual(decisionAt(name, { rows: unfinished, log, gapMs: 31_000 }), { action: 'complete', reason: 'last_trial_finished' }, name);
        // One trial short: not done.
        assert.deepEqual(decisionAt(name, { rows: unfinished, gapMs: 31_000 }), { action: 'skip', reason: 'gap_over_30s' }, name);
    }
    const vigour = at('vigour');
    index = 0;
    const trials = Array.from({ length: 36 }, (_, k) => row(vigour, { trialphase: 'vigour_trial', trial_number: k + 1, n_trials: 36 }));
    const done = planAt('vigour', { rows: trials, gapMs: 3_600_000 });
    assert.equal(willRunAfterResume(ELEMENTS, done.elements, vigour + 1), true);
    assert.equal(willRunAfterResume(ELEMENTS, done.elements, at('vigour_test')), true);
});

test('the lottery\'s last spin is finished by its result, not by its reel', () => {
    index = 0;
    const lottery = at('pavlovian_lottery');
    const spins = Array.from({ length: 29 }, (_, k) => row(lottery, { trialphase: 'prepilt_conditioning', prepilt_trial: k + 1, n_trials: 30 }));
    const reel = row(lottery, { trialphase: 'prepilt_spin', prepilt_trial: 30, n_trials: 30 });
    assert.deepEqual(decisionAt('pavlovian_lottery', { rows: [...spins, reel], gapMs: 31_000 }), { action: 'skip', reason: 'gap_over_30s' });
});

test('a game skipped by a long hide stays skipped when the page closes before it ends, however short the gap', () => {
    for (const [name, trialphase, field, n] of NUMBERED.filter(([task]) => ['vigour', 'PIT', 'dynamometer_vigour'].includes(task))) {
        index = 0;
        const element = at(name);
        const rows = [1, 2, 3].map((k) => row(element, { trialphase, [field]: k, n_trials: n }));
        const log = { skips: [{ module_element: element, what: 'rest_of_element', reason: 'hidden_over_30s' }] };
        assert.deepEqual(decisionAt(name, { rows, log, gapMs: 2_000 }), { action: 'skip', reason: 'already_skipped' }, name);
        // The trial that was finishing when the page closed is still named, for the log.
        const cutOff = { index, module_element: element, trialphase, [field]: 4, n_trials: n };
        assert.deepEqual(decisionAt(name, { rows, trial: cutOff, log, gapMs: 2_000 }), { action: 'skip', reason: 'already_skipped', cutOff }, name);
        // A skip logged for another element says nothing about this one.
        const other = { skips: [{ ...log.skips[0], module_element: element - 1 }] };
        assert.equal(decisionAt(name, { rows, log: other, gapMs: 2_000 }).action, 'continue', name);
    }
});
