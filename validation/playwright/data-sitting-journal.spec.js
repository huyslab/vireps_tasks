import { expect, test } from '@playwright/test';

/**
 * The sitting journal (core/utils/sitting-journal.js) and the saving around it
 * (docs/connectivity-robustness-plan.md, phase B):
 *
 *   - every finished trial is written to the device as it ends (B1);
 *   - a page that closes mid-module is uploaded on the next launch, rebuilt from its last
 *     snapshot plus the trials after it, under the same REDCap record (B2), and never in a
 *     way that would replace what REDCap holds with less;
 *   - old sittings are purged once sent (B4);
 *   - a snapshot is taken when the page is hidden (B3);
 *   - the end screen tells staff whether the module has been uploaded (B7).
 *
 * Runs on 127.0.0.1, where saving is normally off; __forceOnlineRedcapForTesting turns the
 * real store-and-send path on against a mocked relay, as data-queue.spec.js does.
 * Timelines run in jsPsych's data-only simulation: every trial is a call-function trial.
 */

const REDCAP_ENDPOINT = 'https://7vv2kgkas9.execute-api.eu-north-1.amazonaws.com/Prod/redcap';
const START = '2026-12-12T10:00:00Z';

/**
 * Opens the experiment page as a blank harness, with a relay that fails until told otherwise.
 * With `launcherApproved: false`, the launcher finds the device confirmed unapproved.
 */
async function openHarness(context, page, { url = '/experiment.html?participant_id=invalid', collect = true, launcherApproved = true } = {}) {
    await context.addInitScript(({ forceOnline, launcherApproved }) => {
        window.__redcapDeviceStatusForTesting = launcherApproved || !location.pathname.endsWith('/index.html')
            ? { approved: true, verified: true }
            : { approved: false, reason: 'not-approved' };
        window.__forceOnlineRedcapForTesting = forceOnline;
        window.__redcapRetryDelayMsForTesting = 60000;
        window.__redcapDeviceSignerForTesting = async () => ({});
    }, { forceOnline: collect, launcherApproved });
    const relay = { failing: true, received: [] };
    await context.route(REDCAP_ENDPOINT, async (route) => {
        if (!relay.failing) relay.received.push(route.request().postDataJSON()[0]);
        await route.fulfill({ status: relay.failing ? 503 : 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto(url);
    await page.waitForFunction(() => typeof window.jsPsych?.simulate === 'function');
    return relay;
}

/**
 * Runs a sitting in the harness page. `plan` lists steps: 'trial', 'mark' (adds a property
 * to every row, as tasks' addProperties counters do), 'checkpoint' (saveDataREDCap),
 * 'answer' (an answer to the same questionnaire item each time) and 'end' (endExperiment). Resolves after the timeline, and the final save if any. With
 * `resumable`, the sitting is opened as a module run that can be resumed (plan, phase C).
 * @returns {Promise<string>} The sitting's record_id.
 */
async function runSitting(page, plan, participant = 'debug_journal', { resumable = false } = {}) {
    return page.evaluate(async ({ plan, participant, start, resumable }) => {
        window.participantID = participant;
        window.session = 'wk0';
        window.module = 'module_1';
        if (resumable) {
            window.__moduleRunInfo = {
                resumable: true,
                fingerprints: {},
                launchQuery: `participant_id=${participant}&session_number=1&module=module_1`
            };
        }
        jsPsych.getStartTime = () => new Date(start);
        const { enterExperiment } = await import('/core/utils/setup.js');
        const { saveDataREDCap, endExperiment, finalSave } = await import('/core/utils/data-handling.js');
        const steps = {
            trial: (n) => ({ type: jsPsychCallFunction, func: () => {}, data: { label: `trial_${n}` } }),
            mark: () => ({ type: jsPsychCallFunction, func: () => jsPsych.data.addProperties({ marked: true }) }),
            checkpoint: () => ({ type: jsPsychCallFunction, func: () => { saveDataREDCap(); } }),
            end: () => ({ type: jsPsychCallFunction, func: () => { endExperiment(); } }),
            // A questionnaire answer as releases up to 1.3.0 stored it, never marked superseded.
            answer: (n) => ({
                type: jsPsychCallFunction,
                func: () => {},
                on_finish: (data) => Object.assign(data, {
                    trial_type: 'self-report-item', questionnaire: 'STAI', item_id: 'stai_calm', navigation: 'forward', response: n
                })
            })
        };
        await jsPsych.simulate([enterExperiment, ...plan.map((step, n) => steps[step](n))], 'data-only');
        await finalSave();
        const { createREDCapRecordId } = await import('/core/utils/participant-id.js');
        return createREDCapRecordId(window.participantID, window.module_start_time);
    }, { plan, participant, start: START, resumable });
}

function readJournal(page, recordId) {
    return page.evaluate(async (id) => {
        const journal = await import('/core/utils/sitting-journal.js');
        const sitting = (await journal.listSittings()).find((entry) => entry.record_id === id) || null;
        return { sitting, ...(await journal.readJournal(id)) };
    }, recordId);
}

function queuedRecords(page) {
    return page.evaluate(async () => {
        const { listQueuedRecords } = await import('/core/utils/data-queue.js');
        return (await listQueuedRecords()).map((entry) => JSON.parse(entry.payload)[0]);
    });
}

function trialsOf(record) {
    const data = JSON.parse(record.data)[0];
    return { ...data, rows: JSON.parse(data.jspsych_data) };
}

test('every finished trial is journalled the moment it ends', async ({ context, page }) => {
    await openHarness(context, page);
    const recordId = await runSitting(page, ['trial', 'trial', 'trial']);

    await expect.poll(async () => (await readJournal(page, recordId)).trials.length).toBe(4);
    const journal = await readJournal(page, recordId);
    expect(journal.sitting).toMatchObject({ status: 'open', participant_id: 'debug_journal', module: 'module_1' });
    expect(journal.trials.map((row) => row.trial_index)).toEqual([0, 1, 2, 3]);
    expect(journal.trials.slice(1).map((row) => row.label)).toEqual(['trial_0', 'trial_1', 'trial_2']);
    expect(journal.last_alive).toBeGreaterThan(Date.now() - 60_000);
});

test('a page closed mid-module is uploaded on the next launch, from its last snapshot plus the trials after it', async ({ context, page }) => {
    const relay = await openHarness(context, page);
    // The mark comes before the checkpoint: jsPsych then adds `marked` to every earlier row
    // in memory, but the journal's copies of those rows were written without it.
    const recordId = await runSitting(page, ['trial', 'trial', 'mark', 'checkpoint', 'trial', 'trial', 'trial']);
    await expect.poll(async () => (await readJournal(page, recordId)).trials.length).toBe(8);
    await expect.poll(async () => Boolean((await readJournal(page, recordId)).snapshot)).toBe(true);
    const journal = await readJournal(page, recordId);
    expect(journal.trials[1].marked).toBeUndefined();

    // The page closes without the module ending, and the launcher opens next.
    await page.goto('/index.html');
    await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('abandoned');

    const [record] = await queuedRecords(page);
    expect(record.record_id).toBe(recordId);
    expect(record.module_completed).toBeUndefined();
    const recovered = trialsOf(record);
    expect(recovered.rows.map((row) => row.trial_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Rows up to the snapshot are jsPsych's own, later edits included; the rest came from
    // the journal.
    expect(recovered.rows.slice(0, 4).every((row) => row.marked === true)).toBe(true);
    expect(recovered.recovery).toMatchObject({ reason: 'page_closed_before_module_end', trials_after_last_snapshot: 4 });
    expect(recovered.device_info).toBeTruthy();

    // Once the relay answers, the recovered sitting is sent under its original record.
    relay.failing = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => relay.received.map((entry) => entry.record_id)).toContain(recordId);
    await expect.poll(async () => (await queuedRecords(page)).length).toBe(0);
});

test('a rebuild marks the questionnaire answers that later ones replaced, saved already or not', async ({ context, page }) => {
    await openHarness(context, page);
    const recordId = await runSitting(page, ['answer', 'checkpoint', 'answer', 'answer']);
    await expect.poll(async () => (await readJournal(page, recordId)).trials.length).toBe(5);
    await expect.poll(async () => Boolean((await readJournal(page, recordId)).snapshot)).toBe(true);
    await page.goto('/index.html');
    await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('abandoned');

    const [record] = await queuedRecords(page);
    const answers = trialsOf(record).rows.filter((row) => row.item_id === 'stai_calm');
    expect(answers.map((row) => [row.trial_index, row.superseded === true])).toEqual([[1, true], [3, true], [4, false]]);
});

test('a finished module is left as it is, with its completion request', async ({ context, page }) => {
    await openHarness(context, page);
    const recordId = await runSitting(page, ['trial', 'trial', 'end']);
    await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('completed');

    await page.goto('/index.html');
    await page.waitForFunction(() => document.getElementById('unsentDataStatus')?.textContent.includes('waiting'));
    const records = await queuedRecords(page);
    expect(records).toHaveLength(1);
    expect(records[0].module_completed).toBe(true);
    expect(trialsOf(records[0]).recovery).toBeUndefined();
    expect((await readJournal(page, recordId)).sitting.status).toBe('completed');
});

test('nothing is journalled where data must not be kept', async ({ context, page }) => {
    // Without the testing switch, 127.0.0.1 is a development host: nothing is stored.
    await openHarness(context, page, { collect: false });
    await runSitting(page, ['trial', 'trial']);
    expect(await page.evaluate(async () => (await import('/core/utils/sitting-journal.js')).listSittings())).toEqual([]);
});

test('nothing is journalled on a device confirmed unapproved', async ({ context, page }) => {
    await openHarness(context, page);
    await page.evaluate(() => { window.__redcapDemoMode = true; });
    await runSitting(page, ['trial', 'trial']);
    expect(await page.evaluate(async () => (await import('/core/utils/sitting-journal.js')).listSittings())).toEqual([]);
});

test('closed sittings are purged once sent and expired, or beyond the newest 20', async ({ context, page }) => {
    await openHarness(context, page);
    const day = 24 * 60 * 60 * 1000;
    const kept = await page.evaluate(async (day) => {
        const now = Date.now();
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('vireps_sitting_journal', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const sittings = [
            { record_id: 'old_sent', status: 'completed', opened_at: now - 9 * day, ended_at: now - 8 * day },
            { record_id: 'old_unsent', status: 'abandoned', opened_at: now - 9 * day, ended_at: now - 8 * day },
            ...Array.from({ length: 22 }, (_, n) => ({
                record_id: `recent_${String(n).padStart(2, '0')}`,
                status: 'completed',
                opened_at: now - (n + 2) * 60_000,
                ended_at: now - (n + 1) * 60_000
            }))
        ];
        await new Promise((resolve, reject) => {
            const tx = db.transaction(['sittings', 'entries'], 'readwrite');
            for (const sitting of sittings) {
                tx.objectStore('sittings').put(sitting);
                tx.objectStore('entries').put({ record_id: sitting.record_id, kind: 'trial', index: 0, row: {} });
            }
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        // One expired sitting has not reached REDCap yet: it must stay.
        const { submitRecord } = await import('/core/utils/data-queue.js');
        await submitRecord('old_unsent', JSON.stringify([{ record_id: 'old_unsent' }]));

        const journal = await import('/core/utils/sitting-journal.js');
        await journal.recoverInterruptedSittings();
        const left = (await journal.listSittings()).map((sitting) => sitting.record_id).sort();
        const orphanRows = (await journal.readJournal('recent_21')).trials.length;
        return { left, orphanRows };
    }, day);

    const expected = ['old_unsent', ...Array.from({ length: 20 }, (_, n) => `recent_${String(n).padStart(2, '0')}`)].sort();
    expect(kept.left).toEqual(expected);
    expect(kept.orphanRows).toBe(0);
});

test('a purged module run leaves a note that it was run, without its data, for a year', async ({ context, page }) => {
    await openHarness(context, page);
    const day = 24 * 60 * 60 * 1000;
    const { left, rows, runs } = await page.evaluate(async (day) => {
        const now = Date.now();
        const journal = await import('/core/utils/sitting-journal.js');
        await journal.listSittings();
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('vireps_sitting_journal', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const run = (record_id, days, more = {}) => ({
            record_id, participant_id: 'K2A64K', session: 'wk0', module: 'module_1', status: 'completed', resumable: true,
            opened_at: now - days * day, ended_at: now - days * day, device_info: { userAgent: 'x' },
            clinician_email: 'someone@example.org', launch_query: 'participant_id=K2A64K', ...more
        });
        const progress = (task_started) => ({ element: null, outcomes: {}, task_started });
        await new Promise((resolve, reject) => {
            const tx = db.transaction(['sittings', 'entries', 'heartbeats'], 'readwrite');
            const add = (sitting, progress) => {
                tx.objectStore('sittings').put(sitting);
                tx.objectStore('entries').put({ record_id: sitting.record_id, kind: 'trial', index: 0, row: { response: 'secret' } });
                tx.objectStore('heartbeats').put({ record_id: sitting.record_id, last_alive: sitting.ended_at, progress });
            };
            add(run('ran', 8), progress(true));
            add(run('ran_before_1_5', 9), null);
            add(run('welcome_only', 8, { status: 'abandoned' }), progress(false));
            add(run('single_task', 8, { resumable: undefined }), null);
            tx.objectStore('sittings').put(run('old_note', 366, { purged_at: now - 359 * day }));
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        await journal.recoverInterruptedSittings();
        return {
            left: await journal.listSittings(),
            rows: (await journal.readJournal('ran')).trials.length,
            runs: await journal.findEarlierRuns({ participant_id: 'K2A64K', session: 'wk0', modules: ['module_1'] })
        };
    }, day);

    const kept = ['ended_at', 'module', 'opened_at', 'participant_id', 'purged_at', 'record_id', 'session', 'status'];
    expect(left.map((sitting) => sitting.record_id).sort()).toEqual(['ran', 'ran_before_1_5']);
    for (const note of left) expect(Object.keys(note).sort()).toEqual(kept);
    expect(rows).toBe(0);
    expect(runs.map((run) => [run.record_id, run.status])).toEqual([['ran', 'completed'], ['ran_before_1_5', 'completed']]);
});

test('hiding the page takes one snapshot per hide, none after the module ended', async ({ context, page }) => {
    await openHarness(context, page);
    const recordId = await runSitting(page, ['trial', 'trial']);
    expect(await queuedRecords(page)).toEqual([]);

    const hide = () => page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pagehide'));
    });
    const show = () => page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
    });
    const version = async () => (await queuedRecords(page))[0]?.snapshot_version;

    await hide();
    await expect.poll(version).toBeTruthy();
    const first = await version();
    expect((await queuedRecords(page))[0].record_id).toBe(recordId);
    expect(trialsOf((await queuedRecords(page))[0]).rows).toHaveLength(3);

    // pagehide right after the hide, and hiding again without being shown: no new snapshot.
    await hide();
    await page.waitForTimeout(300);
    expect(await version()).toBe(first);

    await show();
    await hide();
    await expect.poll(version).toBeGreaterThan(first);
});

/** Makes every journal snapshot write fail in this page, as a full disk might. */
function failJournalSnapshotWrites(page) {
    return page.evaluate(() => {
        const originalPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function put(...args) {
            if (this.name === 'snapshots') throw new DOMException('Simulated write failure', 'QuotaExceededError');
            return originalPut.apply(this, args);
        };
    });
}

/**
 * Makes one IndexedDB read fail on the launcher while window[flag] is true (it starts true),
 * before any of the page's own scripts run.
 */
function failLauncherReads(context, { flag, store, method }) {
    return context.addInitScript(({ flag, store, method }) => {
        if (!location.pathname.endsWith('/index.html')) return;
        window[flag] = true;
        const original = IDBObjectStore.prototype[method];
        IDBObjectStore.prototype[method] = function patched(...args) {
            if (window[flag] && this.name === store) throw new DOMException('Simulated read failure', 'UnknownError');
            return original.apply(this, args);
        };
    }, { flag, store, method });
}

test.describe('recovery never replaces what REDCap holds', () => {
    test('a final snapshot already sent is the base when its journal copy failed to save', async ({ context, page }) => {
        const relay = await openHarness(context, page);
        relay.failing = false;
        await failJournalSnapshotWrites(page);
        // `mark` stands for a final score: added to every row in memory just before the
        // final save, so the journal's own copies of the earlier rows never had it.
        const recordId = await runSitting(page, ['trial', 'mark', 'end']);
        await expect.poll(() => relay.received.length).toBe(1);
        await expect.poll(async () => (await queuedRecords(page)).length).toBe(0);
        expect((await readJournal(page, recordId)).sitting.status).toBe('open');

        // The outbox kept what it sent, so recovery rebuilds from exactly that, and adds
        // the one row recorded after it (the end call's own).
        await page.goto('/index.html');
        await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('completed');
        await expect.poll(() => relay.received.length).toBe(2);
        // The launcher recounts every 15 s, and at once when the browser is back online.
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(page.locator('#unsentDataStatus')).toContainText('None');
        const [sent, recovered] = relay.received.map(trialsOf);
        expect(recovered.rows.slice(0, sent.rows.length)).toEqual(sent.rows);
        expect(recovered.rows.map((row) => row.trial_index)).toEqual([0, 1, 2, 3]);
        expect(recovered.rows.every((row) => row.marked === true)).toBe(true);
        expect(recovered.recovery).toMatchObject({ trials_after_last_snapshot: 1 });
        expect(relay.received[1].module_completed).toBe(true);
    });

    test('a finished module whose journal copy failed to save is closed, never offered for resuming', async ({ context, page }) => {
        const relay = await openHarness(context, page);
        relay.failing = false;
        await failJournalSnapshotWrites(page);
        const recordId = await runSitting(page, ['trial', 'end'], 'debug_journal', { resumable: true });
        await expect.poll(() => relay.received.length).toBe(1);
        expect(relay.received[0].module_completed).toBe(true);
        expect((await readJournal(page, recordId)).sitting).toMatchObject({ status: 'open', resumable: true });

        // Before anything recovers it, nothing offers to resume it: the outbox holds its
        // final snapshot.
        const other = await context.newPage();
        await other.goto('/experiment.html?participant_id=invalid');
        expect(await other.evaluate(async () => (await import('/core/utils/sitting-journal.js')).listResumableSittings()))
            .toEqual([]);
        await other.close();

        // Recovery sends the row recorded after that snapshot, then closes it as completed.
        await page.goto('/index.html');
        await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('completed');
        await expect.poll(() => relay.received.length).toBe(2);
        expect(relay.received[1].module_completed).toBe(true);
        await expect(page.locator('#interruptedSession')).toBeHidden();
    });

    test('a sent snapshot whose payload the outbox did not keep (1.1.0) is not replaced', async ({ context, page }) => {
        const relay = await openHarness(context, page);
        relay.failing = false;
        await failJournalSnapshotWrites(page);
        const recordId = await runSitting(page, ['trial', 'mark', 'end']);
        await expect.poll(() => relay.received.length).toBe(1);
        await expect.poll(async () => (await queuedRecords(page)).length).toBe(0);
        // As 1.1.0 left it: a note of the accepted version, without the payload.
        await page.evaluate(async (id) => {
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open('redcap_pending_queue');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            await new Promise((resolve, reject) => {
                const tx = db.transaction('metadata', 'readwrite');
                const store = tx.objectStore('metadata');
                store.get(`accepted:${id}`).onsuccess = (event) => {
                    const { sent_payload, ...note } = event.target.result;
                    store.put(note);
                };
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            db.close();
        }, recordId);

        await page.goto('/index.html');
        await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('completed');
        await expect(page.locator('#unsentDataStatus')).toContainText('None');
        expect(await queuedRecords(page)).toEqual([]);
        expect(relay.received).toHaveLength(1);
        expect(relay.received[0].module_completed).toBe(true);
    });

    test('an unreadable upload queue holds recovery back until it can be read', async ({ context, page }) => {
        await openHarness(context, page);
        await failJournalSnapshotWrites(page);
        const recordId = await runSitting(page, ['trial', 'mark', 'end']);
        await expect.poll(async () => (await queuedRecords(page)).length).toBe(1);
        expect((await readJournal(page, recordId)).sitting.status).toBe('open');

        await failLauncherReads(context, { flag: '__failOutboxReads', store: 'records', method: 'get' });
        await page.goto('/index.html');
        const unsent = page.locator('#unsentDataStatus');
        await expect(unsent).toContainText('Unknown');
        await expect(unsent).not.toContainText('None');
        expect((await readJournal(page, recordId)).sitting.status).toBe('open');
        const [held] = await queuedRecords(page);
        expect(held.module_completed).toBe(true);
        expect(trialsOf(held).recovery).toBeUndefined();
        expect(trialsOf(held).rows.every((row) => row.marked === true)).toBe(true);

        // Readable again: the final snapshot is the base, the trial after it is added, and
        // the completion request stays.
        await page.evaluate(() => {
            window.__failOutboxReads = false;
            window.dispatchEvent(new Event('online'));
        });
        await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('completed');
        const [record] = await queuedRecords(page);
        expect(record.module_completed).toBe(true);
        const recovered = trialsOf(record);
        expect(recovered.rows.map((row) => row.trial_index)).toEqual([0, 1, 2, 3]);
        expect(recovered.rows.every((row) => row.marked === true)).toBe(true);
        expect(recovered.recovery).toMatchObject({ trials_after_last_snapshot: 1 });
        await expect(unsent).toContainText('1 session is waiting');
    });

    test('interaction events after the last snapshot are uploaded', async ({ context, page }) => {
        await openHarness(context, page);
        const recordId = await runSitting(page, ['trial', 'trial']);
        // A snapshot with every trial in it (the page was hidden, say), then a blur.
        await page.evaluate(async () => {
            const { saveDataREDCap } = await import('/core/utils/data-handling.js');
            await saveDataREDCap();
            const { recordInteraction } = await import('/core/utils/sitting-journal.js');
            recordInteraction({ event: 'blur', trial: 2, time: 1234 });
        });
        await expect.poll(async () => (await readJournal(page, recordId)).interactions.length).toBe(1);

        await page.goto('/index.html');
        await expect.poll(async () => (await readJournal(page, recordId)).sitting?.status).toBe('abandoned');
        const [record] = await queuedRecords(page);
        const recovered = trialsOf(record);
        expect(recovered.rows).toHaveLength(3);
        expect(JSON.parse(recovered.interaction_data)).toEqual([{ event: 'blur', trial: 2, time: 1234 }]);
        expect(recovered.recovery).toMatchObject({ trials_after_last_snapshot: 0, interactions_after_last_snapshot: 1 });
    });

    test('a device confirmed unapproved uploads nothing from the launcher, recovered or not', async ({ context, page }) => {
        const relay = await openHarness(context, page, { launcherApproved: false });
        const recordId = await runSitting(page, ['trial', 'checkpoint', 'trial']);
        await expect.poll(async () => (await queuedRecords(page)).length).toBe(1);

        relay.failing = false;
        await page.goto('/index.html');
        const unsent = page.locator('#unsentDataStatus');
        await expect(unsent).toContainText('not approved');
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(500);

        expect(relay.received).toEqual([]);
        expect((await readJournal(page, recordId)).sitting.status).toBe('open');
        const [record] = await queuedRecords(page);
        expect(trialsOf(record).recovery).toBeUndefined();
    });

    test('an unreadable journal is reported as unknown, never as nothing waiting', async ({ context, page }) => {
        await openHarness(context, page);
        // No checkpoint: this sitting is in the journal and nowhere else.
        const recordId = await runSitting(page, ['trial', 'trial']);
        await expect.poll(async () => (await readJournal(page, recordId)).trials.length).toBe(3);

        await failLauncherReads(context, { flag: '__failJournalReads', store: 'sittings', method: 'getAll' });
        await page.goto('/index.html');
        const unsent = page.locator('#unsentDataStatus');
        await expect(unsent).toContainText('Unknown');
        await expect(unsent).toContainText('interrupted');
        await expect(unsent).not.toContainText('None');
        await expect(unsent).toHaveAttribute('data-tone', 'problem');

        await page.evaluate(() => {
            window.__failJournalReads = false;
            window.dispatchEvent(new Event('online'));
        });
        await expect(unsent).toContainText('1 session is waiting');
    });
});

test.describe('end-screen upload status', () => {
    test('shows waiting until the relay confirms, then uploaded', async ({ context, page }) => {
        const relay = await openHarness(context, page, {
            url: '/experiment.html?participant_id=debug&module=no_such_module&session_number=1'
        });
        await runSitting(page, ['trial', 'end'], 'debug_endscreen');
        const status = page.locator('#upload-status');
        await expect(status).toContainText('Not uploaded yet');
        await expect(status).toHaveAttribute('data-tone', 'waiting');

        relay.failing = false;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(status).toHaveText('Saved on this device ✓ · Uploaded ✓');
        await expect(status).toHaveAttribute('data-tone', 'ok');
    });

    test('reports a save that failed, an unreadable queue, and nothing for data not kept', async ({ context, page }) => {
        await openHarness(context, page);
        const outcomes = await page.evaluate(async () => {
            const { showUploadStatus } = await import('/core/utils/upload-status.js');
            const { submitRecord } = await import('/core/utils/data-queue.js');
            const render = async (options) => {
                const element = document.createElement('p');
                document.body.append(element);
                await showUploadStatus(element, options);
                return element.isConnected ? element.textContent : null;
            };
            const failed = await render({ save: Promise.reject(new Error('disk full')), recordId: 'debug_status' });
            const notKept = await render({ save: Promise.resolve({ stored: false }), recordId: 'debug_status' });

            const stored = await submitRecord('debug_status', JSON.stringify([{ record_id: 'debug_status' }]));
            const originalGet = IDBObjectStore.prototype.get;
            IDBObjectStore.prototype.get = function get(key) {
                if (this.name === 'records') throw new DOMException('Simulated read failure', 'UnknownError');
                return originalGet.call(this, key);
            };
            const unknown = await render({ save: Promise.resolve(stored), recordId: 'debug_status' });
            IDBObjectStore.prototype.get = originalGet;
            return { failed, notKept, unknown };
        });
        expect(outcomes.failed).toContain('Not saved on this device');
        expect(outcomes.notKept).toBeNull();
        expect(outcomes.unknown).toContain('Upload status unknown');
    });
});
