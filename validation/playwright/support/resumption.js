import { expect } from '@playwright/test';
import { gunzipSync } from 'node:zlib';
import { addDeviceRoutes, REDCAP_ENDPOINT } from './device-relay.js';

/**
 * The harness for resuming a module after an interruption (docs/connectivity-robustness-plan.md,
 * phase C), shared by data-resumption*.spec.js and data-offline-modules.spec.js. A module runs
 * through experiment.html in jsPsych's data-only simulation unless prepare() is told otherwise,
 * with the real journal and outbox against a mocked relay. On a page opened with test_stop=1,
 * the hooks given to prepare() act: `stop` pauses after a trial's row is written, `hold`
 * leaves a starting trial unfinished, `hide` hides the page as a trial starts, and `tamper`
 * changes a row before the app records it. Closing a stopped or held page is the interruption.
 */

/**
 * A collecting tablet with a working relay. On pages with test_stop=1, each hook is the body
 * of a function of (row, count) for stop and tamper and (trial, count) for the others, where
 * count(phase) is how many rows of that phase this page wrote before: `stop` pauses after
 * the first row it accepts; `hold` leaves the first trial it accepts unfinished, as if the
 * page died during it; `hide` hides the page as a trial it accepts starts, unless the page is
 * hidden already; `tamper` may change every row before the app records it. __stoppedAt is
 * the trial index where stop or hold acted; __hides counts the hides. Set the returned
 * relay's `connection` to 'down' to refuse uploads, or 'stalled' to leave them unanswered.
 *
 * Everything a page is told before it loads is set by this one script: Playwright does not
 * promise the order in which several run, so a second one must not set the same thing.
 * @param {Object} [options]
 * @param {'data-only'|'visual'} [options.simulationMode] - 'visual' draws every screen.
 * @param {boolean} [options.realDevice] - Leaves out the stand-ins for device approval and
 *   signing: the tablet must enrol (enrolTablet), and the relay checks its signatures
 *   (device-relay.js).
 */
export async function prepare(context, hooks, { simulationMode = 'data-only', realDevice = false } = {}) {
    const bodies = typeof hooks === 'string' ? { stop: hooks } : hooks;
    await context.addInitScript(({ bodies, simulationMode, realDevice }) => {
        if (!realDevice) {
            window.__redcapDeviceStatusForTesting = { approved: true, verified: true };
            window.__redcapDeviceSignerForTesting = async () => ({});
        }
        window.__forceOnlineRedcapForTesting = true;
        // A page closed mid-send leaves its upload lease behind; short ones keep tests quick.
        window.__redcapRetryDelayMsForTesting = 500;
        window.__redcapInFlightLeaseMsForTesting = 1000;
        window.__simulationModeForTesting = simulationMode;
        if (!window.location.search.includes('test_stop=1')) return;
        const hook = (subject, body) => (body ? new Function(subject, 'count', body) : () => false);
        const stop = hook('row', bodies.stop);
        const hold = hook('trial', bodies.hold);
        const hide = hook('trial', bodies.hide);
        const tamper = hook('row', bodies.tamper);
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
                    // The row jsPsych keeps: changed here, it is as if the trial had produced it.
                    tamper(row, count);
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
    }, { bodies, simulationMode, realDevice });
    const relay = { received: [], connection: 'up' };
    if (realDevice) await addDeviceRoutes(context, relay);
    await context.route(REDCAP_ENDPOINT, async (route) => {
        if (relay.connection === 'stalled') return;
        if (relay.connection === 'down') {
            await route.abort('internetdisconnected');
            return;
        }
        if (await relay.refuses?.(route.request())) {
            await route.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"Unauthorized"}' });
            return;
        }
        relay.received.push(route.request().postDataJSON()[0]);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    return relay;
}

/** The sitting's heartbeat: when it was last alive, and the progress it carried. */
export function readHeartbeat(page, recordId) {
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
export function showAfter(page, ms) {
    return page.evaluate((ms) => {
        const realNow = Date.now;
        Date.now = () => realNow() + ms;
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        Date.now = realNow;
    }, ms);
}

/** The record's data, decompressed when the outbox sent it compressed. */
export function contentOf(record) {
    const data = typeof record.data === 'string'
        ? record.data
        : gunzipSync(Buffer.from(record.data.content, 'base64')).toString('utf8');
    const [content] = JSON.parse(data);
    return { ...content, rows: JSON.parse(content.jspsych_data) };
}

/**
 * Waits until a hook has stopped or held the page and the journal holds where it got to: a
 * simulated module does minutes of trials in a moment, so its last writes may still be on
 * their way. Returns the sitting's record and the trial it stopped at.
 */
export async function waitUntilStopped(page) {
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
    return { recordId, stoppedAt };
}

/**
 * Runs the first segment of the module at `moduleUrl` until a hook stops or holds it, waits
 * until the journal holds where it got to, and closes it. With `resuming`, it does so to a
 * later segment: it resumes the sitting first, on a page whose URL has later=1 for the hooks.
 * Returns the sitting's record, the rows the page held (`before`, `firstSegment` of them) and
 * the trial it stopped at.
 */
export async function interrupt(context, moduleUrl, { resuming = false } = {}) {
    const page = await context.newPage();
    await page.goto(`${moduleUrl}&test_stop=1${resuming ? '&later=1' : ''}`);
    if (resuming) await page.getByRole('button', { name: 'Resume' }).click();
    const { recordId, stoppedAt } = await waitUntilStopped(page);
    const before = await page.evaluate(() => jsPsych.data.get().values());
    await page.close();
    return { recordId, before, firstSegment: before.length, stoppedAt };
}

/** Moves the sitting's last sign of life `ms` into the past (the page is already closed). */
export async function backdateLastAlive(context, recordId, ms) {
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

/**
 * Opens the module at `moduleUrl` again, checks the resume screen says `expected`, and
 * resumes to the end.
 */
export async function resume(context, relay, expected, moduleUrl) {
    const page = await context.newPage();
    await page.goto(moduleUrl);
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

/** How many rows have every one of `fields`. */
export const count = (rows, fields) => rows.filter((row) => Object.entries(fields).every(([key, value]) => row[key] === value)).length;

/** Rows as a record holds them: without the screens' HTML (data-handling.js), and as JSON. */
const asSaved = (rows) => JSON.parse(JSON.stringify(rows.map(({ stimulus, ...row }) => row)));

/**
 * Expects the uploaded rows to be the rows in memory, field by field: every response, reward,
 * trial number and segment. The end screen's own row, written after the final save, may be
 * missing.
 */
export function expectSameRows(uploaded, rows) {
    const lastSaved = uploaded.at(-1).trial_index;
    expect(uploaded).toEqual(asSaved(rows.filter((row) => row.trial_index <= lastSaved)));
    expect(rows.length - uploaded.length).toBeLessThanOrEqual(1);
}

// jsPsych writes these to every row of the sitting each time they change.
const SITTING_WIDE = /(^|_)(n_warnings|warned)$/;

/** Expects the rows a page held when it was interrupted to be in the record, unchanged. */
export function expectRowsKept(before, uploaded) {
    const own = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !SITTING_WIDE.test(key)));
    const kept = new Map(uploaded.map((row) => [row.trial_index, own(row)]));
    expect(before.map((row) => kept.get(row.trial_index))).toEqual(asSaved(before).map(own));
}

/**
 * The invariants of every resumed sitting: one REDCap record whose final snapshot holds every
 * row in memory, field by field, a distinct index for every trial, and a resumption log naming
 * each segment, which every row names.
 */
export function expectOneSitting({ rows, final, records }, recordId) {
    expect(new Set(records.map((record) => record.record_id))).toEqual(new Set([recordId]));
    expectSameRows(final.rows, rows);
    expect(new Set(rows.map((row) => row.trial_index)).size).toBe(rows.length);
    const segments = final.resumption_log.segments.map((segment) => segment.segment);
    expect(segments).toEqual(segments.map((_, k) => k + 1));
    expect(segments.length).toBeGreaterThanOrEqual(2);
    const tagged = rows.filter((row) => row.module_element !== undefined);
    expect(tagged.every((row) => segments.includes(row.segment))).toBe(true);
}

/** Expects no two rows of `trialphase` to share a key: no trial was shown twice. */
export function expectNoRepeats(rows, trialphase, keyOf) {
    const keys = rows.filter((row) => row.trialphase === trialphase).map(keyOf);
    expect(new Set(keys).size).toBe(keys.length);
}
