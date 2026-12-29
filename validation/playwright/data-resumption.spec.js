import { expect, test } from '@playwright/test';
import {
    backdateLastAlive,
    contentOf,
    count,
    expectNoRepeats,
    expectOneSitting,
    expectRowsKept,
    interrupt as interruptModule,
    prepare,
    readHeartbeat,
    resume as resumeModule,
    showAfter
} from './support/resumption.js';

/**
 * Resuming Module 1 after an interruption (docs/connectivity-robustness-plan.md, phase C):
 *
 *   - a sitting whose page stopped mid-module is offered for resuming when the same
 *     participant, session and module is opened again on the tablet;
 *   - the squirrel game (one continuous task) carries on at the next trial if resumed within
 *     30 s, and is skipped otherwise, along with its ratings; once all its trials are done it
 *     counts as finished, whatever the gap;
 *   - the people game carries on at its next block whatever the gap, and an interruption in
 *     its last block ends it, skipping its ratings;
 *   - no trial is shown twice, every trial keeps a distinct index, and the whole sitting goes
 *     to REDCap as one record with a resumption log;
 *   - a trial the interruption cut off is never shown again, in any later segment;
 *   - interrupted again as it starts up, before the game comes up, it still carries on;
 *   - the people game interrupted on its instruction pages starts again, practice included;
 *   - a long hide during the people game skips the rest of the block it happened in, which
 *     is nothing if it was on the block's last trial;
 *   - the launcher shows the interrupted session, and closing it ends it.
 *
 * Module 1 runs in jsPsych's data-only simulation, interrupted through the hooks of
 * support/resumption.js.
 */

const MODULE_1 = '/experiment.html?participant_id=simulate_resume&session_number=1&module=module_1';
const interrupt = (context, options) => interruptModule(context, MODULE_1, options);
const resume = (context, relay, expected) => resumeModule(context, relay, expected, MODULE_1);

function expectOneSittingWithoutRepeats(result, recordId) {
    expectOneSitting(result, recordId);
    // No reversal or people-game trial is shown twice.
    expectNoRepeats(result.rows, 'reversal', (row) => `${row.block}:${row.trial}`);
    expectNoRepeats(result.rows, 'go_no_go', (row) => `${row.block}:${row.trial}`);
}

/** Runs Module 1 with a hide hook, shows the page again after 31 s, and lets it finish. */
async function hideAndFinish(context, relay) {
    const page = await context.newPage();
    await page.goto(`${MODULE_1}&test_stop=1`);
    await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
    await showAfter(page, 31000);
    await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
    await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
    await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
    return {
        rows: await page.evaluate(() => jsPsych.data.get().values()),
        final: contentOf(relay.received.filter((record) => record.module_completed === true).at(-1))
    };
}

const reversalKeys = (rows) => rows.filter((row) => row.trialphase === 'reversal').map((row) => `${row.block}:${row.trial}`);

test.describe('resuming Module 1', () => {
    test.setTimeout(6 * 60 * 1000);

    test('a squirrel game back within 30 s carries on at its next trial, under the same record', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'reversal' && count('reversal') === 20;`);
        const { recordId, before, firstSegment } = await interrupt(context);
        const result = await resume(context, relay, 'the squirrel game carries on from the next trial');
        const { rows, final } = result;

        expect(result.countdown).toMatch(/Resume within \d+ s/);
        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'reversal', segment: 1 })).toBe(20);
        expect(count(rows, { trialphase: 'reversal', segment: 2 })).toBeGreaterThan(0);
        // The earlier rows come back exactly as they were, ahead of this segment's.
        expect(rows.slice(0, firstSegment).every((row) => row.segment !== 2)).toBe(true);
        expectRowsKept(before, final.rows);
        // The participant is welcomed back once; the instructions are not shown again.
        expect(count(rows, { trialphase: 'resume_reminder', segment: 2, module_element: 1 })).toBe(1);
        expect(count(rows, { trialphase: 'reversal_instruction', segment: 2 })).toBe(0);
        // The game ran to its end, so it is rated, and the module goes on.
        expect(count(rows, { trialphase: 'acceptability_reversal' })).toBe(3);
        expect(count(rows, { trialphase: 'go_no_go' })).toBe(240);
        const [, second] = final.resumption_log.segments;
        expect(second.gap_ms).toBeLessThan(30000);
        expect(second.interrupted_element).toBe(1);
        expect(second.plan[1]).toBe('continue');
    });

    test('a squirrel game interrupted again before it came back up still carries on at its next trial', async ({ context }) => {
        // The resumed page dies after its first row, a startup screen outside any element.
        const relay = await prepare(context, `return location.search.includes('later') || (row.trialphase === 'reversal' && count('reversal') === 20);`);
        const { recordId } = await interrupt(context);
        await interrupt(context, { resuming: true });
        const result = await resume(context, relay, 'the squirrel game carries on from the next trial');
        const { rows, final } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        const between = rows.filter((row) => row.segment === 2);
        expect(between.length).toBeGreaterThan(0);
        expect(between.every((row) => row.module_element === undefined)).toBe(true);
        expect(count(rows, { trialphase: 'reversal', segment: 1 })).toBe(20);
        expect(count(rows, { trialphase: 'reversal', segment: 3 })).toBeGreaterThan(0);
        expect(count(rows, { trialphase: 'reversal_instruction', segment: 3 })).toBe(0);
        expect(final.resumption_log.segments.map((segment) => segment.interrupted_element)).toEqual([undefined, 1, 1]);
    });

    test('a squirrel game back after 30 s is skipped with its ratings', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'reversal' && count('reversal') === 20;`);
        const { recordId } = await interrupt(context);
        await backdateLastAlive(context, recordId, 40000);
        const result = await resume(context, relay, 'the rest of the squirrel game is skipped, and the session goes on with the people game');
        const { rows, final } = result;

        expect(result.countdown).toBe('');
        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'reversal' })).toBe(20);
        expect(count(rows, { trialphase: 'acceptability_reversal' })).toBe(0);
        expect(count(rows, { trialphase: 'go_no_go' })).toBe(240);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 1, reason: 'gap_over_30s' }),
            expect.objectContaining({ module_element: 2, reason: 'rated_task_not_completed' })
        ]));
    });

    test('a people game interrupted in block 1 carries on at block 2 whatever the gap', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'go_no_go' && count('go_no_go') === 30;`);
        const { recordId } = await interrupt(context);
        await backdateLastAlive(context, recordId, 10 * 60 * 1000);
        const result = await resume(context, relay, 'the people game carries on from block 2');
        const { rows } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'go_no_go', block: 1 })).toBe(30);
        expect(count(rows, { trialphase: 'go_no_go', block: 2, segment: 2 })).toBe(120);
        // No practice or quiz again; the reminder stands in for them.
        expect(count(rows, { trialphase: 'go_no_go_training', segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 3 })).toBe(1);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
    });

    test('a people game interrupted in its last block ends there, without its ratings', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'go_no_go' && row.block === 2 && count('go_no_go') === 130;`);
        const { recordId } = await interrupt(context);
        const result = await resume(context, relay, 'the rest of the people game is skipped, and the session goes on with the end screen');
        const { rows, final } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'go_no_go', block: 2 })).toBe(10);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(0);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({ module_element: 3, what: 'rest_of_element', reason: 'last_block_interrupted' }),
            // The block is named, as an earlier one would be.
            expect.objectContaining({ module_element: 3, what: 'rest_of_block', block: 2, reason: 'interrupted' }),
            expect.objectContaining({ module_element: 4, reason: 'rated_task_not_completed' })
        ]));
    });

    test('a squirrel game interrupted after its last trial counts as done, whatever the gap', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'reversal' && count('reversal') === row.n_trials;`);
        const { recordId } = await interrupt(context);
        await backdateLastAlive(context, recordId, 40000);
        const result = await resume(context, relay, 'the squirrel game had already finished, so the session goes on with the questions about the squirrel game');
        const { rows, final } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'reversal' })).toBe(150);
        expect(count(rows, { trialphase: 'reversal', segment: 2 })).toBe(0);
        expect(count(rows, { trialphase: 'acceptability_reversal' })).toBe(3);
        expect(final.resumption_log.skips).toEqual([
            expect.objectContaining({ module_element: 1, what: 'rest_of_element', reason: 'last_trial_finished' })
        ]);
    });

    test('a long hide in the people game\'s last block ends the game and names the block', async ({ context }) => {
        const relay = await prepare(context, { hide: `return trial.data?.trialphase === 'go_no_go' && count('go_no_go') === 130;` });
        const { rows, final } = await hideAndFinish(context, relay);

        expect(count(rows, { trialphase: 'go_no_go', block: 2 })).toBe(11);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(0);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 3, action: 'skipped_rest_of_game' })
        ]);
        expect(final.resumption_log.skips).toEqual([
            expect.objectContaining({ module_element: 3, what: 'rest_of_block', block: 2, reason: 'hidden_over_30s' }),
            expect.objectContaining({ module_element: 3, what: 'rest_of_element', reason: 'hidden_over_30s' }),
            expect.objectContaining({ module_element: 4, what: 'element', reason: 'rated_task_not_completed' })
        ]);
    });

    test('a long hide during the people game\'s last trial skips nothing', async ({ context }) => {
        const relay = await prepare(context, { hide: `return trial.data?.trialphase === 'go_no_go' && count('go_no_go') === 239;` });
        const { rows, final } = await hideAndFinish(context, relay);

        expect(count(rows, { trialphase: 'go_no_go' })).toBe(240);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 3, action: 'logged', unit: { kind: 'block', block: 2 } })
        ]);
        expect(final.resumption_log.skips).toEqual([]);
    });

    test('a squirrel-game trial cut off before its response is not shown again', async ({ context }) => {
        // The page dies during the very first trial, 1:1, before it produced a row.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'reversal' && count('reversal') === 0;` });
        const { recordId } = await interrupt(context);
        const result = await resume(context, relay, 'the squirrel game carries on from the next trial');
        const { rows, final } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        expect(reversalKeys(rows)).not.toContain('1:1');
        expect(reversalKeys(rows)[0]).toBe('1:2');
        expect(count(rows, { trialphase: 'reversal_instruction', segment: 2 })).toBe(0);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({
                module_element: 1,
                what: 'trial_in_progress',
                trial: expect.objectContaining({ block: 1, trial: 1, trialphase: 'reversal' })
            })
        ]));
    });

    test('a trial cut off in one segment stays unseen after a second interruption', async ({ context }) => {
        // Segment 1 dies during the sixth trial; segment 2 stops after three more.
        const relay = await prepare(context, {
            hold: `return trial.data?.trialphase === 'reversal' && count('reversal') === 5 && !location.search.includes('later');`,
            stop: `return row.trialphase === 'reversal' && count('reversal') === 3 && location.search.includes('later');`
        });
        const { recordId } = await interrupt(context);
        const second = await context.newPage();
        await second.goto(`${MODULE_1}&test_stop=1&later=1`);
        await second.getByRole('button', { name: 'Resume' }).click();
        await second.waitForFunction(() => window.__stoppedAt !== undefined, null, { timeout: 120000 });
        const stoppedAt = await second.evaluate(() => window.__stoppedAt);
        await expect.poll(() => second.evaluate(async ({ id, index }) => {
            const journal = await import('/core/utils/sitting-journal.js');
            return (await journal.readJournal(id)).trials.some((row) => row.trial_index === index);
        }, { id: recordId, index: stoppedAt })).toBe(true);
        await second.close();

        const result = await resume(context, relay, 'the squirrel game carries on from the next trial');
        const { rows, final } = result;
        expectOneSittingWithoutRepeats(result, recordId);
        const [cutOff] = final.resumption_log.skips.filter((skip) => skip.what === 'trial_in_progress');
        const key = `${cutOff.trial.block}:${cutOff.trial.trial}`;
        expect(reversalKeys(rows)).not.toContain(key);
        expect(count(rows, { trialphase: 'reversal', segment: 1 })).toBe(5);
        expect(count(rows, { trialphase: 'reversal', segment: 2 })).toBe(3);
        expect(count(rows, { trialphase: 'reversal', segment: 3 })).toBeGreaterThan(0);
    });

    test('a people game interrupted on its instruction pages starts again, practice included', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'go_no_go_instruction' && count('go_no_go_instruction') === 1;`);
        const { recordId } = await interrupt(context);
        const result = await resume(context, relay, 'the people game starts again from its first page');
        const { rows } = result;

        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'go_no_go_training', segment: 1 })).toBe(0);
        expect(count(rows, { trialphase: 'go_no_go_training', segment: 2 })).toBeGreaterThan(0);
        expect(count(rows, { trialphase: 'go_no_go_instruction_quiz', segment: 2 })).toBeGreaterThan(0);
        expect(count(rows, { trialphase: 'go_no_go' })).toBe(240);
    });

    test('a long hide during the last trial of a block skips nothing of the next block', async ({ context }) => {
        // Hidden as the 120th trial of block 1 starts; back after 31 s.
        const relay = await prepare(context, { hide: `return trial.data?.trialphase === 'go_no_go' && count('go_no_go') === 119;` });
        const page = await context.newPage();
        await page.goto(`${MODULE_1}&test_stop=1`);
        await page.waitForFunction(() => window.__hiddenAt !== undefined, null, { timeout: 120000 });
        // The trial running when the page hid finishes; nothing after it starts.
        await expect.poll(() => page.evaluate(() => jsPsych.data.get().filter({ trialphase: 'go_no_go' }).count())).toBe(120);
        await page.waitForTimeout(500);
        expect(await page.evaluate(() => jsPsych.data.get().filter({ trialphase: 'go_no_go' }).count())).toBe(120);
        await page.evaluate(() => {
            const realNow = Date.now;
            Date.now = () => realNow() + 31000;
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
            document.dispatchEvent(new Event('visibilitychange'));
            Date.now = realNow;
        });
        await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
        await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
        await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
        const rows = await page.evaluate(() => jsPsych.data.get().values());
        const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));

        expect(count(rows, { trialphase: 'go_no_go', block: 1 })).toBe(120);
        expect(count(rows, { trialphase: 'go_no_go', block: 2 })).toBe(120);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 3 })).toBe(1);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 3, action: 'logged', unit: { kind: 'block', block: 1 } })
        ]);
        expect(final.resumption_log.skips).toEqual([]);
    });

    test('a long hide on the next block\'s reminder skips nothing of that block', async ({ context }) => {
        // Hidden during block 1's 20th trial, then again on block 2's reminder; 31 s each.
        const relay = await prepare(context, {
            hide: `return (trial.data?.trialphase === 'go_no_go' && count('go_no_go') === 19) || trial.data?.trialphase === 'resume_reminder';`
        });
        const page = await context.newPage();
        await page.goto(`${MODULE_1}&test_stop=1`);
        await page.waitForFunction(() => window.__hides === 1, null, { timeout: 120000 });
        await expect.poll(() => page.evaluate(() => jsPsych.data.get().filter({ trialphase: 'go_no_go' }).count())).toBe(20);
        await showAfter(page, 31000);
        await page.waitForFunction(() => window.__hides === 2, null, { timeout: 60000 });
        await showAfter(page, 31000);
        await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
        await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
        await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
        const rows = await page.evaluate(() => jsPsych.data.get().values());
        const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));

        expect(count(rows, { trialphase: 'go_no_go', block: 1 })).toBe(20);
        expect(count(rows, { trialphase: 'go_no_go', block: 2 })).toBe(120);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 3 })).toBe(1);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 3, action: 'skipped_rest_of_block', unit: { kind: 'block', block: 1 } }),
            expect.objectContaining({ module_element: 3, action: 'logged', unit: { kind: 'block', block: 2 } })
        ]);
    });

    test('a people game whose practice had begun goes on to block 1 after a second interruption', async ({ context }) => {
        // Segment 1 dies during the first practice trial, before it wrote a row; segment 2
        // dies on block 1's reminder.
        const relay = await prepare(context, {
            hold: `return location.search.includes('later') ? trial.data?.trialphase === 'resume_reminder' : trial.data?.trialphase === 'go_no_go_training';`
        });
        const { recordId } = await interrupt(context);
        const second = await context.newPage();
        await second.goto(`${MODULE_1}&test_stop=1&later=1`);
        await expect(second.locator('#resume-message')).toContainText('the people game carries on from block 1');
        await second.getByRole('button', { name: 'Resume' }).click();
        await second.waitForFunction(() => window.__stoppedAt !== undefined, null, { timeout: 120000 });
        const stoppedAt = await second.evaluate(() => window.__stoppedAt);
        await expect.poll(async () => (await readHeartbeat(second, recordId))?.progress?.trial?.index).toBe(stoppedAt);
        await second.close();

        const result = await resume(context, relay, 'the people game carries on from block 1');
        const { rows, final } = result;
        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'go_no_go_training' })).toBe(0);
        expect(count(rows, { trialphase: 'go_no_go_instruction_quiz' })).toBe(0);
        expect(count(rows, { trialphase: 'go_no_go', block: 1, segment: 3 })).toBe(120);
        expect(count(rows, { trialphase: 'go_no_go', block: 2, segment: 3 })).toBe(120);
        expect(final.resumption_log.skips).toEqual(expect.arrayContaining([
            expect.objectContaining({
                module_element: 3,
                what: 'trial_in_progress',
                trial: expect.objectContaining({ trialphase: 'go_no_go_training' })
            })
        ]));
    });

    test('a long hide in the people game skips the rest of the block', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'go_no_go' && count('go_no_go') === 20;`);
        const page = await context.newPage();
        await page.goto(`${MODULE_1}&test_stop=1`);
        await page.waitForFunction(() => window.__stoppedAt !== undefined, null, { timeout: 120000 });
        await page.evaluate(() => {
            const realNow = Date.now;
            const setVisibility = (state) => {
                Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
                document.dispatchEvent(new Event('visibilitychange'));
            };
            setVisibility('hidden');
            Date.now = () => realNow() + 31000;
            setVisibility('visible');
            Date.now = realNow;
            jsPsych.resumeExperiment();
        });
        await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
        await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
        await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
        const rows = await page.evaluate(() => jsPsych.data.get().values());
        const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));

        // The trial running when the page came back finishes; the rest of block 1 is skipped.
        expect(count(rows, { trialphase: 'go_no_go', block: 1 })).toBeLessThanOrEqual(21);
        expect(count(rows, { trialphase: 'go_no_go', block: 2 })).toBe(120);
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 3 })).toBe(1);
        expect(count(rows, { trialphase: 'acceptability_go_no_go' })).toBe(3);
        expect(final.resumption_log.hides).toEqual([
            expect.objectContaining({ module_element: 3, action: 'skipped_rest_of_block', unit: { kind: 'block', block: 1 } })
        ]);
    });

    test('the launcher shows an interrupted session, holds back another, and closes it', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'reversal' && count('reversal') === 5;`);
        const { recordId } = await interrupt(context);
        const page = await context.newPage();
        await page.goto('/index.html');
        const section = page.locator('#interruptedSession');
        await expect(section).toBeVisible();
        await expect(page.locator('#interruptedMessage')).toContainText('simulate_resume, Module 1, session 1');

        // Another participant cannot start while it is open.
        await page.locator('#participantId').fill('DEMO');
        await page.locator('#sessionNumber').selectOption('1');
        await page.locator('#module').selectOption('module_1');
        await page.locator('#startButton').click();
        await expect(page.locator('#errorMessage')).toContainText('Resume it or close it');
        expect(new URL(page.url()).pathname).toBe('/index.html');

        // Closing takes two taps, which a double tap is not, then sends what it recorded and
        // ends it.
        const stored = () => page.evaluate(async (id) => {
            const journal = await import('/core/utils/sitting-journal.js');
            return (await journal.listSittings()).find((entry) => entry.record_id === id);
        }, recordId);
        const close = page.locator('#interruptedClose');
        // Sent to the button itself: its longer label can move it from under a real second tap.
        await close.evaluate((button) => { button.click(); button.click(); });
        await expect(close).toContainText('Tap again');
        await page.waitForTimeout(300);
        expect(await stored()).toMatchObject({ status: 'open', resumable: true });
        await close.click();
        await expect(section).toBeHidden();
        expect((await stored()).status).toBe('abandoned');
        await expect.poll(() => relay.received.some((record) => (
            record.record_id === recordId && count(contentOf(record).rows, { trialphase: 'reversal' }) === 5
        ))).toBe(true);
    });
});
