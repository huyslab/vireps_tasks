import { expect } from '@playwright/test';

/**
 * What a full, uninterrupted run of each study module records, task by task, so that a task
 * dropped or cut short cannot hide in the module's total. The task lists and counts are the
 * study's design, written out here rather than read from the app: a change to the design has
 * to be made here too.
 */

const oneTo = (n) => Array.from({ length: n }, (_, k) => k + 1);
const range = (from, to) => oneTo(to).slice(from - 1);

/** One entry per kind of trial: how many rows (or [fewest, most]), and the fields none may lack. */
const trials = (phase, rows, fields, more = {}) => ({ phase, rows, fields, ...more });
/** Trials numbered 1-n in `field`. */
const numbered = (phase, field, n, fields = []) => trials(phase, n, [field, ...fields], { places: (row) => row[field], expected: oneTo(n) });
/** Trials numbered 1-n in each of `blocks`. */
const blocked = (phase, blocks, n, fields) => trials(phase, blocks.length * n, fields, {
    places: (row) => `${row.block}:${row.trial}`,
    expected: blocks.flatMap((block) => oneTo(n).map((trial) => `${block}:${trial}`))
});
const PIGGY_REWARDS = ['trial_presses', 'trial_reward', 'total_presses', 'total_reward'];
const questionnaire = (phase, items) => trials(phase, items, ['item_id', 'response'], { distinct: 'item_id' });

const TASKS = {
    reversal: [trials('reversal', 150, ['block', 'trial', 'response', 'chosen_feedback'])],
    go_no_go: [blocked('go_no_go', [1, 2], 120, ['response', 'outcome'])],
    max_press_test: [trials('max_press_rate', 1, ['avgSpeed'], { some: { final_attempt: true } })],
    pavlovian_lottery: [numbered('prepilt_conditioning', 'prepilt_trial', 30)],
    // A block of ten ends early once learned: after five right choices, at the earliest.
    PILT: [trials('pilt', [15 * 5, 15 * 10], ['response', 'chosen_feedback'], {
        only: (row) => Number.isInteger(row.block),
        blocks: { field: 'block', expected: oneTo(15), each: range(5, 10) }
    })],
    vigour: [numbered('vigour_trial', 'trial_number', 36, PIGGY_REWARDS)],
    PIT: [numbered('pit_trial', 'pit_trial_number', 72, PIGGY_REWARDS)],
    vigour_test: [numbered('vigour_test', 'trial_number', 9)],
    post_PILT_test: [
        trials('pilt_test', 75, ['response', 'chosen_feedback'], { blocks: { field: 'test_block', expected: oneTo(5), each: range(1, 75) } }),
        trials('test-confidence', 19, ['response'])
    ],
    dynamometer_calibration: [trials('dynamometer_speed_calibration', 1, ['median_squeeze_force_n'])],
    dynamometer_vigour: [numbered('dynamometer_vigour_trial', 'trial_number', 27, PIGGY_REWARDS)],
    dynamometer_PIT: [numbered('dynamometer_pit_trial', 'pit_trial_number', 72, PIGGY_REWARDS)],
    dynamometer_max_strength: [
        numbered('dynamometer_max_strength_trial', 'trial_number', 10, ['peak_force_n']),
        trials('dynamometer_max_strength_results', 1, ['maximum_peak_force_n'])
    ],
    self_report: [questionnaire('STAI', 20), questionnaire('ARI', 7), questionnaire('BIS', 30), questionnaire('STAXI2', 57)]
};
const RATINGS = 'ratings:';
const ratings = (task) => `${RATINGS}${task}`;
const expectedOf = (label) => (label.startsWith(RATINGS)
    ? [trials(`acceptability_${label.slice(RATINGS.length)}`, 3, ['item_id', 'response'], { places: (row) => row.item_index, expected: [0, 1, 2] })]
    : TASKS[label]);

/** Each module's tasks, in order. */
export const MODULE_TASKS = {
    module_1: ['reversal', ratings('reversal'), 'go_no_go', ratings('go_no_go')],
    module_2: [
        'max_press_test', 'pavlovian_lottery', 'PILT', ratings('PILT'), 'vigour', ratings('vigour'),
        'dynamometer_calibration', 'dynamometer_vigour', ratings('dynamometer_vigour'),
        'PIT', ratings('PIT'), 'vigour_test', 'post_PILT_test', 'dynamometer_max_strength'
    ],
    module_2_without_dynamometer: [
        'max_press_test', 'pavlovian_lottery', 'PILT', ratings('PILT'), 'vigour', ratings('vigour'),
        'PIT', ratings('PIT'), 'vigour_test', 'post_PILT_test'
    ],
    questionnaires: ['self_report'],
    dynamometer: ['dynamometer_calibration', 'dynamometer_vigour'],
    dynamometer_pit: ['dynamometer_calibration', 'dynamometer_PIT']
};

/** The module as the page ran it: its elements, how each ended, and every row. */
export function readRun(page, module) {
    return page.evaluate(async (module) => {
        const { ModuleRegistry } = await import('/api/module-registry.js');
        const { moduleRunProgress } = await import('/core/utils/module-run.js');
        return {
            elements: ModuleRegistry[module].elements,
            outcomes: moduleRunProgress().outcomes,
            rows: jsPsych.data.get().values()
        };
    }, module);
}

/** Expects every element of `module` to have run to its end, each task with all its trials. */
export function expectFullRun(module, { elements, outcomes, rows }) {
    const labels = elements.map(({ type, name, config }) => {
        if (type !== 'task') return null;
        return name === 'acceptability_judgment' ? ratings(config.task_name) : name;
    });
    expect(labels.filter(Boolean)).toEqual(MODULE_TASKS[module]);

    elements.forEach((element, index) => {
        const name = `${module}, element ${index} (${labels[index] ?? element.config.text})`;
        const own = rows.filter((row) => row.module_element === index);
        expect(own.length, `${name}: rows`).toBeGreaterThan(0);
        expect(outcomes[index], `${name}: outcome`).toBe('completed');
        if (!labels[index]) return;
        for (const { phase, rows: number, fields, only, places, expected, distinct, blocks, some } of expectedOf(labels[index])) {
            const main = own.filter((row) => row.trialphase === phase && (!only || only(row)));
            const what = `${name}: ${phase}`;
            const [fewest, most] = Array.isArray(number) ? number : [number, number];
            expect(main.length, what).toBeGreaterThanOrEqual(fewest);
            expect(main.length, what).toBeLessThanOrEqual(most);
            for (const field of fields) {
                expect(main.filter((row) => row[field] === undefined || row[field] === null), `${what}, without ${field}`).toEqual([]);
            }
            if (places) expect(main.map(places), `${what}, in order`).toEqual(expected);
            if (distinct) expect(new Set(main.map((row) => row[distinct])).size, `${what}, distinct ${distinct}`).toBe(main.length);
            if (some) expect(main, what).toContainEqual(expect.objectContaining(some));
            if (blocks) {
                expect([...new Set(main.map((row) => row[blocks.field]))], `${what}, blocks`).toEqual(blocks.expected);
                for (const block of blocks.expected) {
                    const length = main.filter((row) => row[blocks.field] === block).length;
                    expect(blocks.each, `${what}, trials in block ${block}`).toContain(length);
                }
            }
        }
    });
}
