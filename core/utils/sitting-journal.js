import {
    deviceAllowsUploads,
    forgetSentRecord,
    isCollectionSuppressed,
    readAcceptedRecord,
    readQueuedRecord,
    submitRecord
} from './data-queue.js';
import { buildRedcapPayload } from './redcap-record.js';
import { ensureSingleTab } from './single-tab.js';
import { markSupersededAnswers } from './superseded-answers.js';

/**
 * Sitting journal (docs/connectivity-robustness-plan.md, B1, B2, B4): every finished trial
 * of a sitting, written to this device the moment the trial ends.
 *
 * The outbox (data-queue.js) receives full snapshots only at checkpoints (block and task
 * boundaries, the end of the module), so a crash, a killed app or a tablet that powers off
 * used to lose every trial since the last checkpoint. Those trials cannot be collected
 * again, because a trial is never repeated. The journal closes that gap:
 *
 *   - Each finished trial and interaction event is one small IndexedDB write (entries).
 *   - Each full snapshot saveDataREDCap() takes from jsPsych's memory is kept here too
 *     (snapshots), and unlike the outbox's copy it is not deleted once uploaded.
 *   - A heartbeat records when the sitting was last alive (heartbeats), for resumption.
 *
 * If a page closes before its module ends, the next VIREPS page on the device rebuilds the
 * sitting and queues that as the newest snapshot for the same REDCap record
 * (recoverInterruptedSittings). The rebuild starts from the snapshot the outbox last
 * accepted for the record, which REDCap holds or is about to: the outbox's own copy while
 * it is queued, or the journal's copy of that same version once sent. The trials and
 * interaction events journalled after it are added. Rows taken from the snapshot are
 * exactly what jsPsych held; only the later ones come from the journal, as they were when
 * each trial ended. (Tasks update some fields on every earlier row with
 * jsPsych.data.addProperties, so journal rows alone would drift from memory.) The one
 * exception is a questionnaire answer corrected after it was stored: the rebuild marks it as
 * superseded (superseded-answers.js).
 *
 * A rebuild only ever adds to what REDCap holds. It is not made when the outbox cannot be
 * read (the sitting waits for the next try), nor when the journal has no copy of the
 * snapshot the outbox last accepted (its write failed): rows REDCap holds would then be
 * replaced with older versions, a final score among them. A rebuild of a module whose final
 * snapshot the outbox accepted keeps that snapshot's completion request.
 *
 * The outbox stays the only sender. Nothing is journalled for a session that must not keep
 * data (isCollectionSuppressed): development hosts and devices confirmed unapproved.
 *
 * Retention: a closed sitting is kept while its record is still queued, and otherwise for
 * RETENTION_MS after it ended, and at most MAX_CLOSED_SITTINGS of them. A module run then
 * leaves a note of who ran what and when, without any data, for RUN_NOTE_RETENTION_MS, so
 * that starting it again can be refused (findEarlierRuns).
 *
 * Resumption (plan, phase C): a sitting opened as resumable stays open after its page
 * closes, for up to RESUME_WINDOW_MS from its last sign of life, so staff can resume it.
 * What it recorded is queued for upload all the same, and the journal's snapshot is moved
 * up to what was queued. The heartbeat carries what resuming needs (module-run.js): the
 * element and block running, the last trial to start, element outcomes, and jsPsych's
 * data properties. Staff closing it, or the window passing, closes it as abandoned.
 */

const DB_NAME = 'vireps_sitting_journal';
const DB_VERSION = 1;
// record_id -> who, what and when; rewritten only when the sitting opens or closes.
const SITTINGS = 'sittings';
// [record_id, kind ('trial' | 'interaction'), index] -> one row.
const ENTRIES = 'entries';
// record_id -> the last full snapshot taken from jsPsych's memory.
const SNAPSHOTS = 'snapshots';
// record_id -> { last_alive }; kept apart so the heartbeat never rewrites anything large.
const HEARTBEATS = 'heartbeats';

const HEARTBEAT_MS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 7 * DAY_MS;
const RUN_NOTE_RETENTION_MS = 365 * DAY_MS;
// How long an interrupted sitting can be resumed, from its last sign of life.
const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;
const MAX_CLOSED_SITTINGS = 20;

let dbPromise = null;
/**
 * The sitting this page is running: { record_id, interactionCount, heartbeat, progress,
 * dataProperties }. progress and dataProperties ride along with every heartbeat.
 */
let current = null;
let warnedAboutWrites = false;

function openDB() {
    if (dbPromise) return dbPromise;
    if (!('indexedDB' in window)) {
        dbPromise = Promise.reject(new Error('IndexedDB unavailable in this browser context'));
        return dbPromise;
    }
    dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(SITTINGS)) db.createObjectStore(SITTINGS, { keyPath: 'record_id' });
            if (!db.objectStoreNames.contains(ENTRIES)) db.createObjectStore(ENTRIES, { keyPath: ['record_id', 'kind', 'index'] });
            if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS, { keyPath: 'record_id' });
            if (!db.objectStoreNames.contains(HEARTBEATS)) db.createObjectStore(HEARTBEATS, { keyPath: 'record_id' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    // A failed open must not be cached as a permanent verdict; the next call retries.
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
}

function completion(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Journal transaction aborted'));
    });
}

function result(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

/** Every key of one sitting in the entries store. */
function entriesOf(record_id) {
    // Arrays sort after every number and string, so [id, []] is above all [id, kind, index].
    return IDBKeyRange.bound([record_id], [record_id, []]);
}

/**
 * Runs a write, and keeps its failure out of the caller: journal writes happen inside
 * jsPsych callbacks, and a full disk must not stop the task. The outbox's own snapshots
 * (and its storage-failure notice) are unaffected.
 */
async function write(storeNames, work) {
    try {
        const db = await openDB();
        const tx = db.transaction(storeNames, 'readwrite');
        work(tx);
        await completion(tx);
    } catch (error) {
        if (!warnedAboutWrites) {
            warnedAboutWrites = true;
            console.error('sitting-journal: could not write to the journal; checkpoint snapshots continue:', error);
        }
    }
}

/** Plain JSON copy, as the row would be uploaded, without the stimulus HTML. */
function plainRow(row) {
    const copy = JSON.parse(JSON.stringify(row));
    delete copy.stimulus;
    return copy;
}

/** The heartbeat document: when the sitting was last alive, and where it had got to. */
function heartbeatOf(now) {
    return {
        record_id: current.record_id,
        last_alive: now,
        progress: current.progress ?? null,
        data_properties: current.dataProperties ?? null
    };
}

function touch() {
    if (!current) return;
    const heartbeat = heartbeatOf(Date.now());
    write([HEARTBEATS], (tx) => tx.objectStore(HEARTBEATS).put(heartbeat));
}

/**
 * Records where the module run has got to (module-run.js). Fire and forget.
 * @param {Object} progress
 */
function recordProgress(progress) {
    if (!current) return;
    current.progress = progress;
    touch();
}

function stopHeartbeat() {
    if (current?.heartbeat) {
        clearInterval(current.heartbeat);
        current.heartbeat = null;
    }
}

/**
 * Starts journalling a sitting. Call once, when the sitting starts (enterExperiment).
 * @param {Object} sitting - record_id, participant_id, sitting_start_time, session, module,
 *   clinician_email (optional) and device_info: what buildRedcapPayload needs.
 * @param {number} [interactionCount] - Interaction events jsPsych has recorded so far, so
 *   each journalled event's index is its position in jsPsych's interaction data.
 *   A module run that can be resumed also gives resumable: true, launch_query (the
 *   experiment page's query string) and element_fingerprints (resume-plan.js).
 * @returns {Promise<boolean>} Whether the sitting is journalled (false when data must not be kept).
 */
async function openSitting(sitting, interactionCount = 0) {
    stopHeartbeat();
    current = null;
    if (isCollectionSuppressed()) return false;
    const now = Date.now();
    current = { record_id: sitting.record_id, interactionCount, heartbeat: null, progress: null, dataProperties: null };
    const heartbeat = heartbeatOf(now);
    await write([SITTINGS, HEARTBEATS], (tx) => {
        tx.objectStore(SITTINGS).put({ ...sitting, status: 'open', opened_at: now, ended_at: null });
        tx.objectStore(HEARTBEATS).put(heartbeat);
    });
    current.heartbeat = setInterval(touch, HEARTBEAT_MS);
    return true;
}

/**
 * Carries on journalling an interrupted sitting in a new segment (plan, C6). Its rows so
 * far are already back in jsPsych's memory (see prepareResume).
 * @param {string} record_id
 * @param {Object} segment - What the resumption log records about the segment.
 * @param {Object} carried
 * @param {number} carried.interactionCount - Interaction events in jsPsych's memory now.
 * @param {Object|null} carried.progress - The progress the journal last recorded.
 * @param {Object|null} carried.dataProperties
 * @returns {Promise<boolean>}
 */
async function resumeSitting(record_id, segment, { interactionCount, progress, dataProperties }) {
    stopHeartbeat();
    current = null;
    if (isCollectionSuppressed()) return false;
    const now = Date.now();
    current = { record_id, interactionCount, heartbeat: null, progress, dataProperties };
    const heartbeat = heartbeatOf(now);
    await write([SITTINGS, HEARTBEATS], (tx) => {
        const sittings = tx.objectStore(SITTINGS);
        sittings.get(record_id).onsuccess = (event) => {
            const sitting = event.target.result;
            if (!sitting) return;
            sittings.put({
                ...sitting,
                status: 'open',
                ended_at: null,
                segments: [...(sitting.segments ?? []), { ...segment, resumed_at: now }]
            });
        };
        tx.objectStore(HEARTBEATS).put(heartbeat);
    });
    current.heartbeat = setInterval(touch, HEARTBEAT_MS);
    return true;
}

/**
 * Journals a finished trial (jsPsych's on_data_update). Fire and forget.
 * @param {Object} row - The trial's data row.
 */
function recordTrial(row) {
    if (!current || !Number.isInteger(row?.trial_index)) return;
    const { record_id } = current;
    const entry = { record_id, kind: 'trial', index: row.trial_index, row: plainRow(row) };
    // The properties tasks set with addProperties (warning counts and the like) as they
    // stand after this trial, so a resumed segment carries them on.
    const properties = window.jsPsych?.data?.dataProperties;
    if (properties) current.dataProperties = JSON.parse(JSON.stringify(properties));
    const heartbeat = heartbeatOf(Date.now());
    write([ENTRIES, HEARTBEATS], (tx) => {
        tx.objectStore(ENTRIES).put(entry);
        tx.objectStore(HEARTBEATS).put(heartbeat);
    });
}

/**
 * Journals an interaction event (jsPsych's on_interaction_data_update): focus, blur and
 * fullscreen changes. Fire and forget.
 * @param {Object} event
 */
function recordInteraction(event) {
    if (!current) return;
    const { record_id } = current;
    const entry = { record_id, kind: 'interaction', index: current.interactionCount++, row: plainRow(event) };
    write([ENTRIES], (tx) => tx.objectStore(ENTRIES).put(entry));
}

/**
 * Keeps the full snapshot just taken from jsPsych's memory, and closes the sitting when
 * it is the final one. Call after the outbox has stored the same snapshot, so a sitting
 * is never marked complete with its final snapshot unsaved.
 * @param {string} record_id
 * @param {{jspsych_data: string, interaction_data: string, device_info: Object|null,
 *   last_trial_index: number, interaction_count: number, version: number}} snapshot -
 *   version: the outbox's version of the same snapshot.
 * @param {boolean} final - The module's final snapshot (endExperiment).
 * @returns {Promise<void>}
 */
async function recordSnapshot(record_id, snapshot, final) {
    if (!current || current.record_id !== record_id) return;
    if (final) stopHeartbeat();
    const now = Date.now();
    const heartbeat = heartbeatOf(now);
    await write([SNAPSHOTS, SITTINGS, HEARTBEATS], (tx) => {
        tx.objectStore(SNAPSHOTS).put({ record_id, ...snapshot, saved_at: now });
        tx.objectStore(HEARTBEATS).put(heartbeat);
        if (final) {
            const sittings = tx.objectStore(SITTINGS);
            sittings.get(record_id).onsuccess = (event) => {
                const sitting = event.target.result;
                if (sitting) sittings.put({ ...sitting, status: 'completed', ended_at: now });
            };
        }
    });
}

async function readAll(storeName, query) {
    const db = await openDB();
    return result(db.transaction(storeName, 'readonly').objectStore(storeName).getAll(query));
}

async function readOne(storeName, key) {
    const db = await openDB();
    return result(db.transaction(storeName, 'readonly').objectStore(storeName).get(key));
}

async function closeSitting(sitting, status, ended_at) {
    const db = await openDB();
    const tx = db.transaction(SITTINGS, 'readwrite');
    tx.objectStore(SITTINGS).put({ ...sitting, status, ended_at });
    await completion(tx);
}

/** Rows, interaction events and device info of a queued payload (redcap-record.js). */
function snapshotOfPayload(payload) {
    const content = JSON.parse(JSON.parse(payload)[0].data)[0];
    return {
        rows: JSON.parse(content.jspsych_data),
        interactions: JSON.parse(content.interaction_data),
        device_info: content.device_info ?? null
    };
}

function snapshotOfJournal(snapshot) {
    return {
        rows: JSON.parse(snapshot.jspsych_data),
        interactions: JSON.parse(snapshot.interaction_data),
        device_info: snapshot.device_info ?? null
    };
}

const NO_SNAPSHOT = { rows: [], interactions: [], device_info: null };

/**
 * Rebuilds what a sitting recorded: the snapshot the outbox last accepted for it plus what
 * the journal recorded after that snapshot.
 * @param {Object} sitting
 * @returns {Promise<Object>} { behind: true } when the outbox sent a snapshot the journal
 *   has no copy of; otherwise { base, laterTrials, laterInteractions, accepted, heartbeat,
 *   lastAlive, completed }.
 * @throws If the outbox or the journal cannot be read.
 */
async function rebuildSitting(sitting) {
    const { record_id } = sitting;
    // A read failure throws here rather than reading as "nothing queued": an unreadable
    // outbox may hold a newer snapshot than the journal (the final one, even), which a
    // rebuild must never replace.
    const [queued, accepted] = await Promise.all([
        readQueuedRecord(record_id),
        readAcceptedRecord(record_id)
    ]);
    const [snapshot, entries, heartbeat] = await Promise.all([
        readOne(SNAPSHOTS, record_id),
        readAll(ENTRIES, entriesOf(record_id)),
        readOne(HEARTBEATS, record_id)
    ]);
    const lastAlive = heartbeat?.last_alive ?? sitting.opened_at;
    const completed = Boolean(accepted?.completed);

    let base;
    if (queued) {
        base = snapshotOfPayload(queued.payload);
    } else if (!accepted) {
        // Nothing reached the outbox for this sitting: the journal is all there is.
        base = snapshot ? snapshotOfJournal(snapshot) : NO_SNAPSHOT;
    } else if (accepted.sent_payload) {
        // What REDCap last received, kept by the outbox since it was sent.
        base = snapshotOfPayload(accepted.sent_payload);
    } else if (snapshot?.version === accepted.version) {
        base = snapshotOfJournal(snapshot);
    } else {
        // The outbox sent a snapshot that neither it (a note from before 1.2) nor the
        // journal has a copy of. A rebuild would replace rows REDCap holds with older
        // versions of them, so REDCap's copy stands. The journal keeps the later trials
        // for the retention period.
        return { behind: true, lastAlive, completed };
    }

    const lastBaseTrial = base.rows.at(-1)?.trial_index ?? -1;
    const laterTrials = entries
        .filter((entry) => entry.kind === 'trial' && entry.index > lastBaseTrial)
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.row);
    const laterInteractions = entries
        .filter((entry) => entry.kind === 'interaction' && entry.index >= base.interactions.length)
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.row);
    markSupersededAnswers([...base.rows, ...laterTrials]);
    return { behind: false, base, laterTrials, laterInteractions, accepted, heartbeat, lastAlive, completed };
}

/**
 * Whether an interrupted sitting can still be resumed: marked resumable when it began, alive
 * within RESUME_WINDOW_MS, and with its module not finished. A module finishes when the
 * outbox accepts its final snapshot (`completed` in its note), even if the journal's own
 * record of that failed to save. sw.js applies the same rule.
 */
function isResumable(sitting, lastAlive, completed, now = Date.now()) {
    return sitting.resumable === true && !completed && now - lastAlive < RESUME_WINDOW_MS;
}

/**
 * Queues a sitting whose page closed before its module ended, rebuilt by rebuildSitting.
 * A sitting that can still be resumed stays open, and the journal's snapshot moves up to
 * what was queued; any other is closed, a finished module's as completed.
 * @param {Object} sitting
 * @param {{keepOpen?: boolean}} [options] - keepOpen: the sitting may still be resumed. One
 *   whose module the rebuild finds finished is closed all the same.
 * @returns {Promise<{record_id: string, outcome: string, trials?: number}>} outcome
 *   'deferred' leaves the sitting open for the next try; 'kept-open' (queued, or nothing
 *   new) leaves it open to resume; every other outcome closes it.
 * @throws If the outbox or the journal cannot be read; the sitting stays open.
 */
async function recoverSitting(sitting, { keepOpen: mayResume = false } = {}) {
    const { record_id } = sitting;
    const rebuilt = await rebuildSitting(sitting);
    const closedStatus = rebuilt.completed ? 'completed' : 'abandoned';
    // Nothing is left to resume of a module whose final snapshot the outbox accepted.
    const keepOpen = mayResume && !rebuilt.completed;
    if (rebuilt.behind) {
        await closeSitting(sitting, closedStatus, rebuilt.lastAlive);
        return { record_id, outcome: 'journal-behind-outbox' };
    }
    const { base, laterTrials, laterInteractions, accepted, heartbeat, lastAlive, completed } = rebuilt;

    // Nothing happened after that snapshot, which the outbox holds or has sent.
    if (laterTrials.length === 0 && laterInteractions.length === 0) {
        if (keepOpen) return { record_id, outcome: 'kept-open' };
        await closeSitting(sitting, closedStatus, lastAlive);
        return { record_id, outcome: 'nothing-new' };
    }

    const trials = [...base.rows, ...laterTrials];
    const content = {
        jspsych_data: JSON.stringify(trials),
        interaction_data: JSON.stringify([...base.interactions, ...laterInteractions]),
        device_info: base.device_info ?? sitting.device_info ?? null,
        recovery: {
            reason: 'page_closed_before_module_end',
            last_alive: new Date(lastAlive).toISOString(),
            recovered_at: new Date().toISOString(),
            trials_after_last_snapshot: laterTrials.length,
            interactions_after_last_snapshot: laterInteractions.length
        },
        ...(heartbeat?.progress?.log ? { resumption_log: heartbeat.progress.log } : {})
    };
    const payload = buildRedcapPayload(sitting, content, completed);
    // Stored only if the outbox has accepted nothing newer since it was read above.
    const stored = await submitRecord(record_id, payload, {
        completed,
        expectedVersion: accepted?.version ?? null
    });
    if (!stored.stored) return { record_id, outcome: 'deferred' };
    if (keepOpen) {
        // The journal's snapshot is now what the outbox accepted, so the next rebuild (or
        // the resumed page) starts from it.
        const db = await openDB();
        const tx = db.transaction(SNAPSHOTS, 'readwrite');
        tx.objectStore(SNAPSHOTS).put({
            record_id,
            ...content,
            last_trial_index: trials.at(-1)?.trial_index ?? -1,
            interaction_count: base.interactions.length + laterInteractions.length,
            version: stored.version,
            saved_at: Date.now()
        });
        await completion(tx);
        return { record_id, outcome: 'kept-open', trials: trials.length };
    }
    await closeSitting(sitting, closedStatus, lastAlive);
    return { record_id, outcome: 'recovered', trials: trials.length };
}

/**
 * What stays of a purged module run: who ran what and when, and none of its data. Null for a
 * sitting that was no module run, or never reached a task. A run journalled before releases
 * noted whether it had (task_started) counts as having done so.
 */
function runNote(sitting, heartbeat, purged_at) {
    const isModuleRun = sitting.resumable !== undefined;
    if (!isModuleRun || heartbeat?.progress?.task_started === false) return null;
    const { record_id, participant_id, session, module, status, opened_at, ended_at } = sitting;
    return { record_id, participant_id, session, module, status, opened_at, ended_at, purged_at };
}

/**
 * Deletes closed sittings that are no longer needed: sent (no longer queued), and either
 * older than RETENTION_MS or beyond the newest MAX_CLOSED_SITTINGS. A sitting still in the
 * outbox, or whose state cannot be read, is kept. A module run that reached a task leaves a
 * note (runNote), itself deleted after RUN_NOTE_RETENTION_MS.
 */
async function purgeClosedSittings() {
    const sittings = await readAll(SITTINGS);
    const now = Date.now();
    const oldNotes = sittings.filter((sitting) => sitting.purged_at
        && now - (sitting.ended_at ?? sitting.opened_at) > RUN_NOTE_RETENTION_MS);
    if (oldNotes.length > 0) {
        const tx = (await openDB()).transaction(SITTINGS, 'readwrite');
        for (const note of oldNotes) tx.objectStore(SITTINGS).delete(note.record_id);
        await completion(tx);
    }
    const closed = sittings
        .filter((sitting) => sitting.status !== 'open' && !sitting.purged_at)
        .sort((a, b) => (b.ended_at ?? b.opened_at) - (a.ended_at ?? a.opened_at));
    for (const [rank, sitting] of closed.entries()) {
        const expired = now - (sitting.ended_at ?? sitting.opened_at) > RETENTION_MS;
        if (!expired && rank < MAX_CLOSED_SITTINGS) continue;
        // Also drops the outbox's note of the record, which nothing needs once its sitting
        // is closed and sent.
        const sent = await forgetSentRecord(sitting.record_id).catch(() => false);
        if (!sent) continue;
        const note = runNote(sitting, await readOne(HEARTBEATS, sitting.record_id), now);
        const db = await openDB();
        const tx = db.transaction([SITTINGS, ENTRIES, SNAPSHOTS, HEARTBEATS], 'readwrite');
        if (note) tx.objectStore(SITTINGS).put(note);
        else tx.objectStore(SITTINGS).delete(sitting.record_id);
        tx.objectStore(ENTRIES).delete(entriesOf(sitting.record_id));
        tx.objectStore(SNAPSHOTS).delete(sitting.record_id);
        tx.objectStore(HEARTBEATS).delete(sitting.record_id);
        await completion(tx);
    }
}

let recovering = null;

/**
 * Recovers every sitting whose page closed before its module ended, then purges old
 * sittings. Safe to call on any VIREPS page: it acts only while this tab holds the
 * single-tab lock, so no other page can still be running one of those sittings. A call
 * made while one is running joins it.
 *
 * A sitting that can still be resumed stays open; any other is closed once queued.
 *
 * Nothing is queued from a device the relay has confirmed is not approved (on the setup
 * page; experiment pages do not journal or recover in demo mode at all): its interrupted
 * sittings stay in the journal until it is approved again.
 * @returns {Promise<{checked: boolean, outcomes: Array<{record_id: string, outcome: string}>}>}
 *   checked: every interrupted sitting is now in the outbox or found to need nothing.
 *   False when the journal could not be read, or a sitting is still held in it alone.
 */
function recoverInterruptedSittings() {
    recovering ??= recoverAll().finally(() => { recovering = null; });
    return recovering;
}

async function recoverAll() {
    if (isCollectionSuppressed()) return { checked: true, outcomes: [] };
    if (!(await ensureSingleTab())) return { checked: false, outcomes: [] };
    let sittings;
    try {
        sittings = await readAll(SITTINGS);
    } catch (error) {
        console.error('sitting-journal: could not read the journal:', error);
        return { checked: false, outcomes: [] };
    }
    const interrupted = sittings.filter(
        (sitting) => sitting.status === 'open' && sitting.record_id !== current?.record_id
    );
    const lastAlive = new Map();
    for (const sitting of interrupted) {
        const heartbeat = await readOne(HEARTBEATS, sitting.record_id).catch(() => null);
        lastAlive.set(sitting.record_id, heartbeat?.last_alive ?? sitting.opened_at);
    }
    if (interrupted.length > 0 && !(await deviceAllowsUploads())) {
        return {
            checked: false,
            outcomes: interrupted.map(({ record_id }) => ({ record_id, outcome: 'device-not-approved' }))
        };
    }
    const outcomes = [];
    for (const sitting of interrupted) {
        try {
            // Whether its module finished is known only once it is rebuilt, which closes it.
            const keepOpen = isResumable(sitting, lastAlive.get(sitting.record_id), false);
            outcomes.push(await recoverSitting(sitting, { keepOpen }));
        } catch (error) {
            console.error(`sitting-journal: could not recover ${sitting.record_id}:`, error);
            outcomes.push({ record_id: sitting.record_id, outcome: 'deferred' });
        }
    }
    await purgeClosedSittings().catch((error) => {
        console.warn('sitting-journal: could not purge old sittings:', error);
    });
    for (const outcome of outcomes) console.log('sitting-journal:', outcome);
    return { checked: outcomes.every(({ outcome }) => outcome !== 'deferred'), outcomes };
}

/**
 * Open sittings that can be resumed, newest first, with when each was last alive.
 * @param {Object} [match] - Only sittings with these participant_id, session and module.
 * @returns {Promise<Array<{sitting: Object, last_alive: number, progress: Object|null}>>}
 */
async function listResumableSittings(match = null) {
    const sittings = await readAll(SITTINGS);
    const found = [];
    for (const sitting of sittings) {
        if (sitting.status !== 'open' || sitting.record_id === current?.record_id) continue;
        if (match && ['participant_id', 'session', 'module'].some((key) => sitting[key] !== match[key])) continue;
        const heartbeat = await readOne(HEARTBEATS, sitting.record_id);
        const last_alive = heartbeat?.last_alive ?? sitting.opened_at;
        const accepted = await readAcceptedRecord(sitting.record_id);
        if (!isResumable(sitting, last_alive, accepted?.completed)) continue;
        found.push({ sitting, last_alive, progress: heartbeat?.progress ?? null });
    }
    return found.sort((a, b) => b.last_alive - a.last_alive);
}

/**
 * The runs of these modules this tablet knows of for a participant and session, newest
 * first, leaving out any that never reached a task: starting again after one of them would
 * repeat trials (plan, C6). Other tablets' runs are not known here.
 * @param {{participant_id: string, session: string, modules: Array<string>}} match
 * @returns {Promise<Array<{record_id: string, module: string, status: string, ended_at: number}>>}
 *   status: 'completed', or 'abandoned' for one that did not finish.
 */
async function findEarlierRuns({ participant_id, session, modules }) {
    const runs = [];
    for (const sitting of await readAll(SITTINGS)) {
        if (sitting.record_id === current?.record_id) continue;
        if (sitting.participant_id !== participant_id || sitting.session !== session) continue;
        if (!modules.includes(sitting.module)) continue;
        const heartbeat = await readOne(HEARTBEATS, sitting.record_id);
        if (heartbeat?.progress?.task_started === false) continue;
        // The outbox's word that the module finished holds even if the journal's save failed.
        const completed = sitting.status === 'completed'
            || Boolean((await readAcceptedRecord(sitting.record_id))?.completed);
        runs.push({
            record_id: sitting.record_id,
            module: sitting.module,
            status: completed ? 'completed' : 'abandoned',
            ended_at: sitting.ended_at ?? heartbeat?.last_alive ?? sitting.opened_at
        });
    }
    return runs.sort((a, b) => b.ended_at - a.ended_at);
}

/**
 * Everything a page needs to carry on an interrupted sitting: its rows and interaction
 * events so far (what REDCap holds plus what the journal recorded after it), and the
 * progress and data properties the heartbeat last carried. Queues what is new first.
 * @param {string} record_id
 * @returns {Promise<{ok: true, sitting, rows, interactions, device_info, progress,
 *   data_properties, last_alive} | {ok: false, reason: string}>}
 */
async function prepareResume(record_id) {
    await recoverInterruptedSittings();
    const sitting = await readOne(SITTINGS, record_id);
    if (!sitting || sitting.status !== 'open') return { ok: false, reason: 'closed' };
    const rebuilt = await rebuildSitting(sitting);
    if (rebuilt.behind) {
        await closeSitting(sitting, rebuilt.completed ? 'completed' : 'abandoned', rebuilt.lastAlive);
        return { ok: false, reason: 'journal-behind-outbox' };
    }
    // Recovery above closes a finished module's sitting once it has queued what it recorded,
    // so this one is still being queued.
    if (rebuilt.completed) return { ok: false, reason: 'completed' };
    if (!isResumable(sitting, rebuilt.lastAlive, false)) return { ok: false, reason: 'expired' };
    return {
        ok: true,
        sitting,
        rows: [...rebuilt.base.rows, ...rebuilt.laterTrials],
        interactions: [...rebuilt.base.interactions, ...rebuilt.laterInteractions],
        device_info: rebuilt.base.device_info ?? sitting.device_info ?? null,
        progress: rebuilt.heartbeat?.progress ?? null,
        data_properties: rebuilt.heartbeat?.data_properties ?? null,
        last_alive: rebuilt.lastAlive
    };
}

/**
 * Closes an interrupted sitting staff chose not to resume: what it recorded is queued, and
 * the rest of its module is not run. If the queue cannot take it yet, the sitting stops
 * being resumable and the next recovery closes it.
 * @param {string} record_id
 * @returns {Promise<string>} The recovery outcome.
 */
async function closeInterruptedSitting(record_id) {
    const db = await openDB();
    const sitting = await readOne(SITTINGS, record_id);
    if (!sitting || sitting.status !== 'open') return 'closed';
    const notResumable = { ...sitting, resumable: false, close_requested_at: Date.now() };
    const tx = db.transaction(SITTINGS, 'readwrite');
    tx.objectStore(SITTINGS).put(notResumable);
    await completion(tx);
    try {
        return (await recoverSitting(notResumable)).outcome;
    } catch (error) {
        console.error(`sitting-journal: could not close ${record_id} yet:`, error);
        return 'deferred';
    }
}

/** Read-only views, for diagnostics on a tablet and for tests. */
function listSittings() {
    return readAll(SITTINGS);
}

async function readJournal(record_id) {
    const [entries, snapshot, heartbeat] = await Promise.all([
        readAll(ENTRIES, entriesOf(record_id)),
        readOne(SNAPSHOTS, record_id),
        readOne(HEARTBEATS, record_id)
    ]);
    return {
        trials: entries.filter((entry) => entry.kind === 'trial').map((entry) => entry.row),
        interactions: entries.filter((entry) => entry.kind === 'interaction').map((entry) => entry.row),
        snapshot: snapshot || null,
        last_alive: heartbeat?.last_alive ?? null
    };
}

export {
    RESUME_WINDOW_MS,
    openSitting,
    resumeSitting,
    recordProgress,
    listResumableSittings,
    findEarlierRuns,
    prepareResume,
    closeInterruptedSitting,
    recordTrial,
    recordInteraction,
    recordSnapshot,
    recoverInterruptedSittings,
    listSittings,
    readJournal
};
