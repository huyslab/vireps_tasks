import { expect, test } from '@playwright/test';
import { gunzipSync } from 'node:zlib';

/**
 * Resuming Module 1 after an interruption (docs/connectivity-robustness-plan.md, phase C):
 *
 *   - a sitting whose page stopped mid-module is offered for resuming when the same
 *     participant, session and module is opened again on the tablet;
 *   - the squirrel game (one continuous task) carries on at the next trial if resumed within
 *     30 s, and is skipped otherwise, along with its ratings;
 *   - the people game carries on at its next block whatever the gap, and an interruption in
 *     its last block ends it, skipping its ratings;
 *   - no trial is shown twice, every trial keeps a distinct index, and the whole sitting goes
 *     to REDCap as one record with a resumption log;
 *   - a trial the interruption cut off is never shown again, in any later segment;
 *   - the people game interrupted on its instruction pages starts again, practice included;
 *   - a long hide during the people game skips the rest of the block it happened in;
 *   - the launcher shows the interrupted session, and closing it ends it.
 *
 * Module 1 runs through experiment.html in jsPsych's data-only simulation
 * (__simulationModeForTesting), with the real journal and outbox against a mocked relay. On
 * a page opened with test_stop=1, the hooks given to prepare() act: `stop` pauses after a
 * trial's row is written, `hold` leaves a starting trial unfinished, and `hide` hides the
 * page as a trial starts. Closing a stopped or held page is the interruption.
 */

const REDCAP_ENDPOINT = 'https://7vv2kgkas9.execute-api.eu-north-1.amazonaws.com/Prod/redcap';
const MODULE_1 = '/experiment.html?participant_id=simulate_resume&session_number=1&module=module_1';

/**
 * A collecting tablet with a working relay. On pages with test_stop=1, each hook is the body
 * of a function of (row, count) for stop and (trial, count) for the others, where
 * count(phase) is how many rows of that phase
 * this page wrote: `stop` pauses after the first row it accepts; `hold` leaves the first
 * trial it accepts unfinished, as if the page died during it; `hide` hides the page as a
 * trial it accepts starts, unless the page is hidden already. __stoppedAt is the trial index
 * where stop or hold acted; __hides counts the hides.
 */
async function prepare(context, hooks) {
    const bodies = typeof hooks === 'string' ? { stop: hooks } : hooks;
    await context.addInitScript((bodies) => {
        window.__redcapDeviceStatusForTesting = { approved: true, verified: true };
        window.__forceOnlineRedcapForTesting = true;
        // A page closed mid-send leaves its upload lease behind; short ones keep tests quick.
        window.__redcapRetryDelayMsForTesting = 500;
        window.__redcapInFlightLeaseMsForTesting = 1000;
        window.__redcapDeviceSignerForTesting = async () => ({});
        window.__simulationModeForTesting = 'data-only';
        if (!window.location.search.includes('test_stop=1')) return;
        const hook = (subject, body) => (body ? new Function(subject, 'count', body) : () => false);
        const stop = hook('row', bodies.stop);
        const hold = hook('trial', bodies.hold);
        const hide = hook('trial', bodies.hide);
        const counts = {};
        const count = (phase) => counts[phase] ?? 0;
        let holding = false;
        let instance;
        Object.defineProperty(window, 'jsPsych', {
            configurable: true,
            get: () => instance,
            set(value) {
                instance = value;
                // jspsych.js first assigns a stub that explains the v7 migration.
                if (!value?.options) return;
                const onData = value.options.on_data_update;
                value.options.on_data_update = (row) => {
                    onData?.(row);
                    counts[row.trialphase] = count(row.trialphase) + 1;
                    if (window.__stoppedAt === undefined && stop(row, count)) {
                        window.__stoppedAt = row.trial_index;
                        value.pauseExperiment();
                    }
                };
                const onStart = value.options.on_trial_start;
                value.options.on_trial_start = (trial) => {
                    onStart?.(trial);
                    if (window.__stoppedAt === undefined && hold(trial, count)) {
                        window.__stoppedAt = value.getProgress().current_trial_global;
                        holding = true;
                    }
                    if (document.visibilityState !== 'hidden' && hide(trial, count)) {
                        window.__hides = (window.__hides ?? 0) + 1;
                        window.__hiddenAt = value.getProgress().current_trial_global;
                        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
                        document.dispatchEvent(new Event('visibilitychange'));
                    }
                };
                const finishTrial = value.finishTrial.bind(value);
                value.finishTrial = (data) => {
                    if (!holding) finishTrial(data);
                };
            }
        });
    }, bodies);
    const relay = { received: [] };
    await context.route(REDCAP_ENDPOINT, async (route) => {
        relay.received.push(route.request().postDataJSON()[0]);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    return relay;
}

/** The sitting's heartbeat: when it was last alive, and the progress it carried. */
function readHeartbeat(page, recordId) {
    return page.evaluate(async (id) => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('vireps_sitting_journal');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const heartbeat = await new Promise((resolve, reject) => {
            const read = db.transaction('heartbeats').objectStore('heartbeats').get(id);
            read.onsuccess = () => resolve(read.result ?? null);
            read.onerror = () => reject(read.error);
        });
        db.close();
        return heartbeat;
    }, recordId);
}

/** Shows a hidden page again, `ms` after it hid as far as the app can tell. */
function showAfter(page, ms) {
    return page.evaluate((ms) => {
        const realNow = Date.now;
        Date.now = () => realNow() + ms;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        Date.now = realNow;
    }, ms);
}

/** The record's data, decompressed when the outbox sent it compressed. */
function contentOf(record) {
    const data = typeof record.data === 'string'
        ? record.data
        : gunzipSync(Buffer.from(record.data.content, 'base64')).toString('utf8');
    const [content] = JSON.parse(data);
    return { ...content, rows: JSON.parse(content.jspsych_data) };
}

/**
 * Runs the first segment until a hook stops or holds it, waits until the journal holds
 * where it got to, and closes it.
 */
async function interrupt(context) {
    const page = await context.newPage();
    await page.goto(`${MODULE_1}&test_stop=1`);
    await page.waitForFunction(() => window.__stoppedAt !== undefined, null, { timeout: 120000 });
    const recordId = await page.evaluate(async () => {
        const { createREDCapRecordId } = await import('/core/utils/participant-id.js');
        return createREDCapRecordId(window.participantID, window.module_start_time);
    });
    const stoppedAt = await page.evaluate(() => window.__stoppedAt);
    // A finished trial is in the journal's entries; a held one in the heartbeat's progress.
    await expect.poll(async () => {
        const heartbeat = await readHeartbeat(page, recordId);
        if (heartbeat?.progress?.trial?.index === stoppedAt) return true;
        return page.evaluate(async ({ id, index }) => {
            const journal = await import('/core/utils/sitting-journal.js');
            const { trials } = await journal.readJournal(id);
            return trials.some((row) => row.trial_index === index);
        }, { id: recordId, index: stoppedAt });
    }).toBe(true);
    const firstSegment = await page.evaluate(() => jsPsych.data.get().values().length);
    await page.close();
    return { recordId, firstSegment, stoppedAt };
}

/** Moves the sitting's last sign of life `ms` into the past (the page is already closed). */
async function backdateLastAlive(context, recordId, ms) {
    const page = await context.newPage();
    await page.goto('/experiment.html?participant_id=invalid');
    await page.evaluate(async ({ id, ms }) => {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('vireps_sitting_journal');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
            const store = db.transaction('heartbeats', 'readwrite').objectStore('heartbeats');
            store.get(id).onsuccess = (event) => {
                const heartbeat = event.target.result;
                const put = store.put({ ...heartbeat, last_alive: Date.now() - ms });
                put.onsuccess = resolve;
                put.onerror = () => reject(put.error);
            };
        });
        db.close();
    }, { id: recordId, ms });
    await page.close();
}

/** Opens the module again, checks the resume screen says `expected`, and resumes to the end. */
async function resume(context, relay, expected) {
    const page = await context.newPage();
    await page.goto(MODULE_1);
    const overlay = page.locator('#resume-overlay');
    await expect(overlay).toBeVisible();
    await expect(page.locator('#resume-message')).toContainText(expected);
    const countdown = await page.locator('#resume-countdown').textContent();
    await page.getByRole('button', { name: 'Resume' }).click();
    await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 180000 });
    await page.evaluate(async () => (await import('/core/utils/data-handling.js')).finalSave());
    await expect.poll(() => relay.received.some((record) => record.module_completed === true), { timeout: 30000 }).toBe(true);
    const rows = await page.evaluate(() => jsPsych.data.get().values());
    const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));
    return { page, rows, final, countdown, records: relay.received };
}

function expectOneSittingWithoutRepeats({ rows, final, records }, recordId) {
    // One REDCap record for the whole sitting, whose final snapshot holds every row in
    // memory (all but the end screen's own, written after the final save).
    expect(new Set(records.map((record) => record.record_id))).toEqual(new Set([recordId]));
    const lastSaved = final.rows.at(-1).trial_index;
    expect(final.rows.map((row) => row.trial_index))
        .toEqual(rows.filter((row) => row.trial_index <= lastSaved).map((row) => row.trial_index));
    expect(rows.length - final.rows.length).toBeLessThanOrEqual(1);
    // Every trial keeps its own index, and no reversal or people-game trial is shown twice.
    expect(new Set(rows.map((row) => row.trial_index)).size).toBe(rows.length);
    const reversal = rows.filter((row) => row.trialphase === 'reversal').map((row) => `${row.block}:${row.trial}`);
    expect(new Set(reversal).size).toBe(reversal.length);
    const gng = rows.filter((row) => row.trialphase === 'go_no_go').map((row) => `${row.block}:${row.trial}`);
    expect(new Set(gng).size).toBe(gng.length);
    // The log names every segment; every row says which it came from.
    const segments = final.resumption_log.segments.map((segment) => segment.segment);
    expect(segments).toEqual(segments.map((_, k) => k + 1));
    expect(segments.length).toBeGreaterThanOrEqual(2);
    const tagged = rows.filter((row) => row.module_element !== undefined);
    expect(tagged.every((row) => segments.includes(row.segment))).toBe(true);
}

const reversalKeys = (rows) => rows.filter((row) => row.trialphase === 'reversal').map((row) => `${row.block}:${row.trial}`);

const count = (rows, fields) => rows.filter((row) => Object.entries(fields).every(([key, value]) => row[key] === value)).length;

test.describe('resuming Module 1', () => {
    test.setTimeout(6 * 60 * 1000);

    test('a squirrel game back within 30 s carries on at its next trial, under the same record', async ({ context }) => {
        const relay = await prepare(context, `return row.trialphase === 'reversal' && count('reversal') === 20;`);
        const { recordId, firstSegment } = await interrupt(context);
        const result = await resume(context, relay, 'the squirrel game carries on from the next trial');
        const { rows, final } = result;

        expect(result.countdown).toMatch(/Resume within \d+ s/);
        expectOneSittingWithoutRepeats(result, recordId);
        expect(count(rows, { trialphase: 'reversal', segment: 1 })).toBe(20);
        expect(count(rows, { trialphase: 'reversal', segment: 2 })).toBeGreaterThan(0);
        // The earlier rows come back exactly as they were, ahead of this segment's.
        expect(rows.slice(0, firstSegment).every((row) => row.segment !== 2)).toBe(true);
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
            expect.objectContaining({ module_element: 3, reason: 'last_block_interrupted' }),
            expect.objectContaining({ module_element: 4, reason: 'rated_task_not_completed' })
        ]));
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
            expect.objectContaining({ module_element: 3, action: 'skipped_rest_of_block', unit: { kind: 'block', block: 1 } })
        ]);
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

        // Closing takes two taps, then sends what it recorded and ends it.
        const close = page.locator('#interruptedClose');
        await close.click();
        await expect(close).toContainText('Tap again');
        await close.click();
        await expect(section).toBeHidden();
        const sitting = await page.evaluate(async (id) => {
            const journal = await import('/core/utils/sitting-journal.js');
            return (await journal.listSittings()).find((entry) => entry.record_id === id);
        }, recordId);
        expect(sitting.status).toBe('abandoned');
        await expect.poll(() => relay.received.some((record) => (
            record.record_id === recordId && count(contentOf(record).rows, { trialphase: 'reversal' }) === 5
        ))).toBe(true);
    });
});
