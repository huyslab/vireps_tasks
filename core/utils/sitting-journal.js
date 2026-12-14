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
 * jsPsych.data.addProperties, so journal rows alone would drift from memory.)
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
 * RETENTION_MS after it ended, and at most MAX_CLOSED_SITTINGS of them.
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
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOSED_SITTINGS = 20;

let dbPromise = null;
/** The sitting this page is running: { record_id, interactionCount, heartbeat }. */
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

function touch() {
    if (!current) return;
    const { record_id } = current;
    write([HEARTBEATS], (tx) => tx.objectStore(HEARTBEATS).put({ record_id, last_alive: Date.now() }));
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
 * @returns {Promise<boolean>} Whether the sitting is journalled (false when data must not be kept).
 */
async function openSitting(sitting, interactionCount = 0) {
    stopHeartbeat();
    current = null;
    if (isCollectionSuppressed()) return false;
    const now = Date.now();
    current = { record_id: sitting.record_id, interactionCount, heartbeat: null };
    await write([SITTINGS, HEARTBEATS], (tx) => {
        tx.objectStore(SITTINGS).put({ ...sitting, status: 'open', opened_at: now, ended_at: null });
        tx.objectStore(HEARTBEATS).put({ record_id: sitting.record_id, last_alive: now });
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
    write([ENTRIES, HEARTBEATS], (tx) => {
        tx.objectStore(ENTRIES).put(entry);
        tx.objectStore(HEARTBEATS).put({ record_id, last_alive: Date.now() });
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
    await write([SNAPSHOTS, SITTINGS, HEARTBEATS], (tx) => {
        tx.objectStore(SNAPSHOTS).put({ record_id, ...snapshot, saved_at: now });
        tx.objectStore(HEARTBEATS).put({ record_id, last_alive: now });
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
 * Queues a sitting whose page closed before its module ended, rebuilt from the snapshot
 * the outbox last accepted for it plus what the journal recorded after that snapshot.
 * @param {Object} sitting
 * @returns {Promise<{record_id: string, outcome: string, trials?: number}>} outcome
 *   'deferred' leaves the sitting open for the next try; every other outcome closes it.
 * @throws If the outbox or the journal cannot be read; the sitting stays open.
 */
async function recoverSitting(sitting) {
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
    const closedStatus = completed ? 'completed' : 'abandoned';

    let base;
    if (queued) {
        base = snapshotOfPayload(queued.payload);
    } else if (!accepted) {
        // Nothing reached the outbox for this sitting: the journal is all there is.
        base = snapshot ? snapshotOfJournal(snapshot) : NO_SNAPSHOT;
    } else if (snapshot?.version === accepted.version) {
        base = snapshotOfJournal(snapshot);
    } else {
        // The outbox sent a snapshot the journal has no copy of. A rebuild would replace
        // rows REDCap holds with older versions of them, so REDCap's copy stands. The
        // journal keeps the later trials for the retention period.
        await closeSitting(sitting, closedStatus, lastAlive);
        return { record_id, outcome: 'journal-behind-outbox' };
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

    // Nothing happened after that snapshot, which the outbox holds or has sent.
    if (laterTrials.length === 0 && laterInteractions.length === 0) {
        await closeSitting(sitting, closedStatus, lastAlive);
        return { record_id, outcome: 'nothing-new' };
    }

    const trials = [...base.rows, ...laterTrials];
    const payload = buildRedcapPayload(sitting, {
        jspsych_data: JSON.stringify(trials),
        interaction_data: JSON.stringify([...base.interactions, ...laterInteractions]),
        device_info: base.device_info ?? sitting.device_info ?? null,
        recovery: {
            reason: 'page_closed_before_module_end',
            last_alive: new Date(lastAlive).toISOString(),
            recovered_at: new Date().toISOString(),
            trials_after_last_snapshot: laterTrials.length,
            interactions_after_last_snapshot: laterInteractions.length
        }
    }, completed);
    // Stored only if the outbox has accepted nothing newer since it was read above.
    const stored = await submitRecord(record_id, payload, {
        completed,
        expectedVersion: accepted?.version ?? null
    });
    if (!stored.stored) return { record_id, outcome: 'deferred' };
    await closeSitting(sitting, closedStatus, lastAlive);
    return { record_id, outcome: 'recovered', trials: trials.length };
}

/**
 * Deletes closed sittings that are no longer needed: sent (no longer queued), and either
 * older than RETENTION_MS or beyond the newest MAX_CLOSED_SITTINGS. A sitting still in the
 * outbox, or whose state cannot be read, is kept.
 */
async function purgeClosedSittings() {
    const sittings = await readAll(SITTINGS);
    const closed = sittings
        .filter((sitting) => sitting.status !== 'open')
        .sort((a, b) => (b.ended_at ?? b.opened_at) - (a.ended_at ?? a.opened_at));
    const now = Date.now();
    for (const [rank, sitting] of closed.entries()) {
        const expired = now - (sitting.ended_at ?? sitting.opened_at) > RETENTION_MS;
        if (!expired && rank < MAX_CLOSED_SITTINGS) continue;
        // Also drops the outbox's note of the record, which nothing needs once its sitting
        // is closed and sent.
        const sent = await forgetSentRecord(sitting.record_id).catch(() => false);
        if (!sent) continue;
        const db = await openDB();
        const tx = db.transaction([SITTINGS, ENTRIES, SNAPSHOTS, HEARTBEATS], 'readwrite');
        tx.objectStore(SITTINGS).delete(sitting.record_id);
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
 * Until resumption exists (plan, phase C) a closed page ends its sitting: what it
 * recorded is uploaded, and the next launch starts a new sitting.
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
    if (interrupted.length > 0 && !(await deviceAllowsUploads())) {
        return {
            checked: false,
            outcomes: interrupted.map(({ record_id }) => ({ record_id, outcome: 'device-not-approved' }))
        };
    }
    const outcomes = [];
    for (const sitting of interrupted) {
        try {
            outcomes.push(await recoverSitting(sitting));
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
    openSitting,
    recordTrial,
    recordInteraction,
    recordSnapshot,
    recoverInterruptedSittings,
    listSittings,
    readJournal
};
