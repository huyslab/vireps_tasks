import { expect, test } from '@playwright/test';
import {
    backdateLastAlive,
    contentOf,
    count,
    expectNoRepeats,
    expectOneSitting,
    interrupt,
    prepare,
    readHeartbeat,
    resume,
    showAfter,
    waitUntilStopped
} from './support/resumption.js';

/**
 * Resuming Module 2 after an interruption (docs/connectivity-robustness-plan.md, phase C):
 *
 *   - the lottery, the piggy-bank games and the piggy-bank choices (single blocks) carry on
 *     at the trial after the furthest one reached within 30 s, and are skipped otherwise,
 *     with what needs them to have run to their end;
 *   - the card game and its last round carry on at their next block whatever the gap;
 *   - the piggy-bank games number their trials by place, and carry their running totals on;
 *   - a single-block task whose last trial finished counts as done, whatever the gap;
 *   - a long hide during a piggy-bank game skips the rest of it, for good: closing the page
 *     before the game has ended does not bring it back;
 *   - the tapping warm-up and the grip tests start again, or count as done once measured,
 *     and the grip games run after a calibration measured in an earlier segment.
 *
 * Module 2 runs in jsPsych's data-only simulation, interrupted through the hooks of
 * support/resumption.js. Without the grip, its elements are: 0 start, 1 tapping warm-up,
 * 2 lottery, 3 card game, 4 its ratings, 5 piggy-bank game, 6 its ratings, 7 piggy-bank game
 * in the clouds, 8 its ratings, 9 piggy-bank choices, 10 last round of the card game, 11 end.
 */

const MODULE_2 = '/experiment.html?participant_id=simulate_resume&session_number=1&module=module_2_without_dynamometer';
const MODULE_2_GRIP = '/experiment.html?participant_id=simulate_resume&session_number=1&module=module_2';

const numbers = (rows, trialphase, field) => rows.filter((row) => row.trialphase === trialphase).map((row) => row[field]);
const oneTo = (n) => Array.from({ length: n }, (_, k) => k + 1);

/** Runs a page with test_stop=1 to its end, without an interruption; returns its rows and final record. */
async function runToEnd(page, relay) {
    await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
    await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
    await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
    const rows = await page.evaluate(() => jsPsych.data.get().values());
    const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));
    return { rows, final };
}

test.describe('resuming Module 2', () => {
    test.setTimeout(6 * 60 * 1000);

    test('the lottery back within 30 s carries on at its next spin', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'prepilt_conditioning' && count('prepilt_conditioning') === 10;`);
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the lottery carries on from the next trial', MODULE_2);
        const { rows } = result;

        expectOneSitting(result, recordId);
        expect(numbers(rows, 'prepilt_conditioning', 'prepilt_trial')).toEqual(oneTo(30));
        expect(count(rows, { trialphase: 'prepilt_conditioning', segment: 2 })).toBe(20);
        expect(count(rows, { trialphase: 'prepilt_instruction', segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 2 })).toBe(1);
    });

    test('the card game interrupted in block 3 carries on at block 4 whatever the gap', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'pilt' && row.block === 3;`);
        const { recordId } = await interrupt(context, MODULE_2);
        await backdateLastAlive(context, recordId, 10 * 60 * 1000);
        const result = await resume(context, relay, 'the card choosing game carries on from block 4', MODULE_2);
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expectNoRepeats(rows, 'pilt', (row) => `${row.block}:${row.trial}`);
        expect(count(rows, { trialphase: 'pilt', block: 3 })).toBe(1);
        // The rest of block 3 is logged as skipped.
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 3, what: 'rest_of_block', block: 3, reason: 'interrupted' })
        ]));
        const later = rows.filter((row) => row.trialphase === 'pilt' && row.segment === 2);
        expect(later.every((row) => row.block >= 4)).toBe(true);
        expect(new Set(later.map((row) => row.block))).toEqual(new Set(oneTo(15).slice(3)));
        // No instructions, practice or quiz again; the reminder stands in for them.
        for (const trialphase of ['pilt_instruction', 'instruction_quiz', 'instruction_quiz_item']) {
            expect(count(rows, { trialphase, segment: 2 })).toBe(0);
        }
        expect(count(rows, { trialphase: 'pilt', block: 'practice2', segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'pre_block', segment: 2 })).toBe(12);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 3 })).toBe(1);
        // A block interrupted is not the game cut short: it is rated.
        expect(count(rows, { trialphase: 'acceptability_PILT' })).toBe(3);
    });

    test('the card game interrupted on a summary between blocks cuts nothing short', async ({ context }) => {
        // The page dies on block 3's summary, after its last choice.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'card_choosing_inter_block' && count('card_choosing_inter_block') === 2;` });
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the card choosing game carries on from block 4', MODULE_2);
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'pre_block', segment: 2 })).toBe(12);
        expect(final.resumption_log.skips.filter((skip) => skip.what === 'rest_of_block')).toEqual([]);
        expect(count(rows, { trialphase: 'acceptability_PILT' })).toBe(3);
    });

    test('the card game interrupted on its last summary counts as done, and its ratings follow', async ({ context }) => {
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'card_choosing_inter_block' && count('card_choosing_inter_block') === 14;` });
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the card choosing game had already finished its last block', MODULE_2);
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'pilt', segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'acceptability_PILT' })).toBe(3);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 3, what: 'rest_of_element', reason: 'last_block_finished' })
        ]));
        expect(final.resumption_log.skips.filter((skip) => skip.what === 'rest_of_block')).toEqual([]);
    });

    test('the piggy-bank game back within 30 s carries on at its next trial, its totals intact', async ({ context }) => {
        // The simulation taps nothing, so the first segment's trials are given 3 taps each.
        const relay = await prepare(context, {
            stop: `return row.trialphase === 'vigour_trial' && count('vigour_trial') === 10;`,
            tamper: `if (row.trialphase === 'vigour_trial') {
                row.trial_presses = 3;
                row.total_presses = 3 * (count('vigour_trial') + 1);
            }`
        });
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the piggy-bank game carries on from the next trial', MODULE_2);
        const { rows } = result;

        expectOneSitting(result, recordId);
        const trials = rows.filter((row) => row.trialphase === 'vigour_trial');
        expect(trials.map((row) => row.trial_number)).toEqual(oneTo(36));
        expect(trials.filter((row) => row.segment === 2)).toHaveLength(26);
        // The running totals carry on from the first segment's.
        let presses = 0;
        for (const trial of trials) {
            presses += trial.trial_presses;
            expect(trial.total_presses).toBe(presses);
        }
        expect(presses).toBe(30);
        // (PIT, element 7, shows a screen of vigour's instructions too.)
        expect(count(rows, { trialphase: 'vigour_instructions', module_element: 5, segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(3);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(9);
    });

    test('the piggy-bank game back after 30 s is skipped, with its ratings and the piggy-bank choices', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'vigour_trial' && count('vigour_trial') === 10;`);
        const { recordId } = await interrupt(context, MODULE_2);
        await backdateLastAlive(context, recordId, 40000);
        const result = await resume(
            context, relay, 'the rest of the piggy-bank game is skipped, and the session goes on with the piggy-bank game in the clouds', MODULE_2
        );
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'vigour_trial' })).toBe(10);
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(0);
        expect(count(rows, { trialphase: 'pit_trial' })).toBe(72);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(0);
        expect(count(rows, { trialphase: 'pilt_test' })).toBeGreaterThan(0);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 5, reason: 'gap_over_30s' }),
            expect.objectContaining({ module_element: 6, reason: 'rated_task_not_completed' }),
            expect.objectContaining({ module_element: 9, reason: 'required_task_not_completed' })
        ]));
    });

    test('a piggy-bank trial cut off in the clouds is not shown again, though its twin is', async ({ context }) => {
        // The page dies during trial 21, before it produced a row.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'pit_trial' && count('pit_trial') === 20;` });
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the piggy-bank game in the clouds carries on from the next trial', MODULE_2);
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(numbers(rows, 'pit_trial', 'pit_trial_number')).toEqual(oneTo(72).filter((n) => n !== 21));
        expect(count(rows, { trialphase: 'pit_instructions', segment: 2 })).toBe(0);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({
                module_element: 7,
                what: 'trial_in_progress',
                trial: expect.objectContaining({ trialphase: 'pit_trial', pit_trial_number: 21 })
            })
        ]));
    });

    test('a long hide in the piggy-bank game skips the rest of it', async ({ context }) => {
        const relay = await prepare(context, { hide: `return trial.data?.trialphase === 'vigour_trial' && count('vigour_trial') === 5;` });
        const page = await context.newPage();
        await page.goto(`${MODULE_2}&test_stop=1`);
        await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
        await showAfter(page, 31000);
        const { rows, final } = await runToEnd(page, relay);

        // The trial running when the page came back finishes; the rest of the game is skipped.
        expect(count(rows, { trialphase: 'vigour_trial' })).toBeGreaterThanOrEqual(5);
        expect(count(rows, { trialphase: 'vigour_trial' })).toBeLessThanOrEqual(6);
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(0);
        expect(count(rows, { trialphase: 'pit_trial' })).toBe(72);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(0);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 5, action: 'skipped_rest_of_game' })
        ]);
    });

    test('a long hide during the piggy-bank game\'s last trial skips nothing', async ({ context }) => {
        const relay = await prepare(context, { hide: `return trial.data?.trialphase === 'vigour_trial' && count('vigour_trial') === 35;` });
        const page = await context.newPage();
        await page.goto(`${MODULE_2}&test_stop=1`);
        await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
        await showAfter(page, 31000);
        const { rows, final } = await runToEnd(page, relay);

        expect(numbers(rows, 'vigour_trial', 'trial_number')).toEqual(oneTo(36));
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(3);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(9);
        expect(final.resumption_log.skips).toEqual([]);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 5, action: 'logged' })
        ]);
    });

    test('a piggy-bank game skipped by a long hide stays skipped when the page then closes', async ({ context }) => {
        // Hidden for 31 s during trial 6, then closed before that trial, and so the game, ended.
        const sixth = `return trial.data?.trialphase === 'vigour_trial' && count('vigour_trial') === 5;`;
        const relay = await prepare(context, { hide: sixth, hold: sixth });
        const page = await context.newPage();
        await page.goto(`${MODULE_2}&test_stop=1`);
        await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
        const { recordId } = await waitUntilStopped(page);
        await showAfter(page, 31000);
        const skipped = { module_element: 5, what: 'rest_of_element', reason: 'hidden_over_30s' };
        await expect.poll(async () => (await readHeartbeat(page, recordId)).progress.log.skips)
            .toEqual([expect.objectContaining(skipped)]);
        await page.close();

        const result = await resume(
            context, relay, 'the rest of the piggy-bank game is skipped, and the session goes on with the piggy-bank game in the clouds', MODULE_2
        );
        const { rows, final } = result;
        expectOneSitting(result, recordId);
        // The gap was seconds, but the game was over already.
        expect(final.resumption_log.segments[1].gap_ms).toBeLessThan(30000);
        expect(numbers(rows, 'vigour_trial', 'trial_number')).toEqual(oneTo(5));
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(0);
        expect(count(rows, { trialphase: 'pit_trial' })).toBe(72);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(0);
        // Logged once, as the hide logged it; the trial cut off meanwhile is named.
        const ofVigour = final.resumption_log.skips.filter((skip) => skip.module_element === 5);
        expect(ofVigour).toEqual([
            expect.objectContaining({ ...skipped, segment: 1 }),
            expect.objectContaining({ what: 'trial_in_progress', segment: 2, trial: expect.objectContaining({ trial_number: 6 }) })
        ]);
    });

    test('the piggy-bank game interrupted after its last trial counts as done, whatever the gap', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'vigour_trial' && row.trial_number === 36;`);
        const { recordId } = await interrupt(context, MODULE_2);
        await backdateLastAlive(context, recordId, 40000);
        const result = await resume(
            context, relay, 'the piggy-bank game had already finished, so the session goes on with the questions about the piggy-bank game', MODULE_2
        );
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(numbers(rows, 'vigour_trial', 'trial_number')).toEqual(oneTo(36));
        // What needs it still runs.
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(3);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(9);
        expect(final.resumption_log.skips).toEqual([
            expect.objectContaining({ module_element: 5, what: 'rest_of_element', reason: 'last_trial_finished' })
        ]);
    });

    test('the lottery interrupted on its closing screen counts as done, whatever the gap', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'prepilt_conditioning' && row.prepilt_trial === 30;`);
        const { recordId } = await interrupt(context, MODULE_2);
        await backdateLastAlive(context, recordId, 40000);
        const result = await resume(
            context, relay, 'the lottery had already finished, so the session goes on with the card choosing game', MODULE_2
        );
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(numbers(rows, 'prepilt_conditioning', 'prepilt_trial')).toEqual(oneTo(30));
        expect(final.resumption_log.skips).toEqual([
            expect.objectContaining({ module_element: 2, what: 'rest_of_element', reason: 'last_trial_finished' })
        ]);
    });

    test('a long hide on the resumed piggy-bank game\'s reminder skips nothing of it', async ({ context }) => {
        // Interrupted after trial 10; the resumed page is then hidden for 31 s on the reminder.
        const relay = await prepare(context, {
            stop: `return !location.search.includes('later') && row.trialphase === 'vigour_trial' && count('vigour_trial') === 10;`,
            hide: `return location.search.includes('later') && trial.data?.trialphase === 'resume_reminder';`
        });
        await interrupt(context, MODULE_2);
        const page = await context.newPage();
        await page.goto(`${MODULE_2}&test_stop=1&later=1`);
        await expect(page.locator('#resume-message')).toContainText('the piggy-bank game carries on from the next trial');
        await page.getByRole('button', { name: 'Resume' }).click();
        await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
        await showAfter(page, 31000);
        const { rows, final } = await runToEnd(page, relay);

        expect(numbers(rows, 'vigour_trial', 'trial_number')).toEqual(oneTo(36));
        expect(count(rows, { trialphase: 'acceptability_vigour' })).toBe(3);
        expect(count(rows, { trialphase: 'vigour_test' })).toBe(9);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 5, action: 'logged' })
        ]);
    });

    test('the last round of the card game interrupted in its second block carries on at its third', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'pilt_test' && row.test_block === 2;`);
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(context, relay, 'the last round of the card game carries on from block 3', MODULE_2);
        const { rows } = result;

        expectOneSitting(result, recordId);
        expectNoRepeats(rows, 'pilt_test', (row) => `${row.block}:${row.trial}`);
        expect(count(rows, { trialphase: 'pilt_test', test_block: 2 })).toBe(1);
        const later = rows.filter((row) => row.trialphase === 'pilt_test' && row.segment === 2);
        expect(new Set(later.map((row) => row.test_block))).toEqual(new Set([3, 4, 5]));
        expect(count(rows, { trialphase: 'post-pilt_test_test_instructions', segment: 2 })).toBe(0);
    });

    test('the tapping warm-up gives a slow first attempt its retake, counting this run\'s attempts only', async ({ page }) => {
        // A page that stops before running a timeline, so the rate trial runs in isolation.
        await page.goto('/experiment.html?participant_id=invalid%20participant');
        const attempts = await page.evaluate(async () => {
            const { createMaxPressTimeline } = await import('/tasks/max-press-test/task.js');
            const [run] = createMaxPressTimeline({ minSpeed: 3, duration: 7000 });
            const loop = run.timeline[1];
            const rate = loop.timeline[0];
            const store = jsPsych.data.get();
            // A slow attempt from an earlier segment, before this run of the test began.
            store.push({ trialphase: 'max_press_rate', trial_index: 0, avgSpeed: 0.2, attempt: 1, final_attempt: false });
            run.on_timeline_start();
            const attempt = (trial_index, avgSpeed) => {
                // jsPsych stores a trial's row before calling its on_finish.
                const row = { trialphase: 'max_press_rate', trial_index, avgSpeed };
                store.push(row);
                rate.on_finish(row);
                return { attempt: row.attempt, final: row.final_attempt, retake: loop.loop_function() };
            };
            return [attempt(1, 0.5), attempt(2, 0.5)];
        });
        expect(attempts).toEqual([
            { attempt: 1, final: false, retake: true },
            { attempt: 2, final: true, retake: false }
        ]);
    });

    test('the tapping warm-up starts again until measured, then counts as done', async ({ context }) => {
        // Cut off while tapping: it starts again.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'max_press_rate';` });
        const { recordId } = await interrupt(context, MODULE_2);
        const restarted = await resume(context, relay, 'the tapping warm-up starts again from its first page', MODULE_2);
        expectOneSitting(restarted, recordId);
        expect(count(restarted.rows, { trialphase: 'max_press_rate', segment: 2 })).toBe(1);
        expect(count(restarted.rows, { trialphase: 'max_press_rate' })).toBe(1);
    });

    test('the tapping warm-up interrupted after its measurement counts as done', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'max_press_rate';`);
        const { recordId } = await interrupt(context, MODULE_2);
        const result = await resume(
            context, relay, 'the tapping warm-up had already finished its measurement, so the session goes on with the lottery', MODULE_2
        );
        const { rows, final } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'max_press_rate' })).toBe(1);
        expect(rows.filter((row) => row.module_element === 1 && row.segment === 2)).toEqual([]);
        expect(count(rows, { trialphase: 'prepilt_conditioning' })).toBe(30);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 1, what: 'rest_of_element', reason: 'measured' })
        ]));
    });

    test('the grip games run after a calibration measured before the interruption', async ({ context }) => {
        // Interrupted on the speed test's feedback screen. The page that resumes is a new
        // tab, without the stored calibration: it comes back from the speed test's row.
        const relay = await prepare(context, `return row.trialphase === 'dynamometer_speed_calibration';`);
        const { recordId } = await interrupt(context, MODULE_2_GRIP);
        const result = await resume(
            context, relay,
            'the grip speed test had already finished its measurement, so the session goes on with the piggy-bank game with the grip',
            MODULE_2_GRIP
        );
        const { rows } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'dynamometer_speed_calibration' })).toBe(1);
        expect(count(rows, { trialphase: 'dynamometer_vigour_missing_calibration' })).toBe(0);
        expect(numbers(rows, 'dynamometer_vigour_trial', 'trial_number')).toEqual(oneTo(27));
        expect(count(rows, { trialphase: 'acceptability_dynamometer_vigour' })).toBe(3);
    });

    test('the grip strength test interrupted mid-way starts again', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'dynamometer_max_strength_trial' && count('dynamometer_max_strength_trial') === 4;`);
        const { recordId } = await interrupt(context, MODULE_2_GRIP);
        const result = await resume(context, relay, 'the grip strength test starts again from its first page', MODULE_2_GRIP);
        const { rows } = result;

        expectOneSitting(result, recordId);
        expect(count(rows, { trialphase: 'dynamometer_max_strength_trial', segment: 2 })).toBe(10);
        expect(count(rows, { trialphase: 'dynamometer_max_strength_results', calibration_retry: false })).toBe(1);
    });
});
