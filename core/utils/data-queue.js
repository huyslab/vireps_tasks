import {
    REDCAP_ENDPOINT,
    createSignedRequestHeaders,
    getDeviceAuthorizationStatus,
    hasDeviceIdentity,
    refreshClockCalibration
} from './device-auth.js';
import { ensureSingleTab } from './single-tab.js';

/**
 * Durable local outbox for REDCap submissions.
 *
 * The study runs on tablets with a potentially unreliable connection, so saving and sending
 * are deliberately separate jobs:
 *
 *   - submitRecord() only writes the newest snapshot to IndexedDB. It never touches the
 *     network, so no failure on the sending side can ever cost data. Before writing it
 *     checks that this is the active tab and collection is allowed (isCollectionSuppressed).
 *   - flushQueue() is the only code that sends. It runs one pass at a time in the tab
 *     holding the shared lifetime lock, and deletes an entry only after confirmed receipt.
 *
 * Because every save is a cumulative snapshot targeting one REDCap row (the relay imports
 * with overwriteBehavior "normal"), only the newest snapshot per record is ever worth
 * sending. Two guards keep an older snapshot from winning:
 *
 *   - A compare-and-delete on `version` stops a completed send from deleting a snapshot that
 *     was written while it was in flight.
 *   - An in-flight lease per record, kept in IndexedDB so it outlives the page, stops any
 *     page from sending a record while an earlier request for it may still be running on the
 *     relay. The browser abandoning a request (timeout, closed tab) does not stop the Lambda,
 *     and a late checkpoint write would otherwise overwrite a final snapshot already marked
 *     Complete.
 *
 * IndexedDB rather than localStorage: payloads are full per-module jsPsych trial data
 * (potentially several hundred KB), and localStorage is synchronous (blocks the main thread
 * on every read/write of a large string) with a small, easy-to-exhaust quota. IndexedDB is a
 * native browser API - no new dependency, consistent with this repo having zero runtime
 * dependencies and no build step.
 */

const DB_NAME = 'redcap_pending_queue';
const DB_VERSION = 2;
const STORE_NAME = 'records';
const METADATA_STORE_NAME = 'metadata';
const VERSION_COUNTER_KEY = 'snapshot_version';
const STORAGE_PROBE_KEY = '__storage_probe__';
const REDCAP_REQUEST_TIMEOUT_MS = 30000;
const FLUSH_CONCURRENCY = 4;
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 30000;
// How long a request for a record may still be running on the relay after the browser has
// lost track of it (a timeout, a dropped connection, a closed tab). It must exceed the relay
// Lambda's Timeout in infrastructure/redcap-relay/template.yaml (30 s), with margin for the
// REDCap calls that invocation already made. See markInFlight().
const IN_FLIGHT_LEASE_MS = 45000;
// Snapshots whose data is larger than this are sent gzip-compressed (plan, B6). Trial data
// compresses about 25-fold, and on a weak connection a module's 400-500 KB body may never
// get through before the request times out. Smaller ones gain nothing from it.
const COMPRESS_DATA_ABOVE_CHARS = 16 * 1024;
const COMPRESSED_ENCODING = 'gzip-base64';
// What a relay deployed before compression existed answers a compressed snapshot with.
const RELAY_WANTS_PLAIN_DATA = 'Record data must be a string';
const IN_FLIGHT_KEY_PREFIX = 'in_flight:';
// accepted:<record_id> -> { version, completed }: the newest snapshot this outbox accepted for
// a record, kept after it is sent. Written in the same transaction as the snapshot itself.
const ACCEPTED_KEY_PREFIX = 'accepted:';

let dbPromise = null;
let activeFlush = null;
let flushRequested = false;
let retryTimer = null;
let retryAttempt = 0;
let deviceVerdict = null;
// Set once the relay has turned down a compressed snapshot as one it does not understand:
// the rest of this page sends plain.
let relaySendsPlainOnly = false;
const storageFailureHandlers = new Set();

/**
 * Adds the locally assigned snapshot version to every REDCap record in the request. Keeping
 * it beside the data makes the rare ambiguous/out-of-order network case easy to diagnose in
 * REDCap's record history without making the server responsible for version enforcement.
 * @param {string} payload
 * @param {number} version
 * @returns {string}
 */
function addSnapshotVersion(payload, version) {
    const records = JSON.parse(payload);
    if (!Array.isArray(records) || records.length === 0) {
        throw new Error('REDCap payload must be a non-empty array');
    }
    return JSON.stringify(records.map((record) => ({
        ...record,
        snapshot_version: version
    })));
}

/**
 * Whether this page is running against a development host (localhost/127.0.0.1), where
 * saves are neither sent nor kept. The window.__forceOnlineRedcapForTesting escape hatch
 * lets a dedicated Playwright spec exercise the real store/send logic while still served
 * from 127.0.0.1.
 * @returns {boolean}
 */
function isDevHost() {
    if (window.__forceOnlineRedcapForTesting === true) {
        return false;
    }
    return window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
}

/**
 * Opens (creating if necessary) the IndexedDB database backing the outbox. Cached so
 * repeated calls share one connection.
 * @returns {Promise<IDBDatabase>}
 */
function openDB() {
    if (dbPromise) {
        return dbPromise;
    }
    if (!('indexedDB' in window)) {
        dbPromise = Promise.reject(new Error('IndexedDB unavailable in this browser context'));
        return dbPromise;
    }
    dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(STORE_NAME)) {
                request.result.createObjectStore(STORE_NAME, { keyPath: 'record_id' });
            }
            if (!request.result.objectStoreNames.contains(METADATA_STORE_NAME)) {
                request.result.createObjectStore(METADATA_STORE_NAME, { keyPath: 'key' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => {
        // A failed open must not be cached as a permanent verdict; the next call retries.
        dbPromise = null;
    });
    return dbPromise;
}

/**
 * Whether this browser can store the outbox at all. Checked once before a session starts:
 * a tablet that cannot durably hold data should not be collecting it (see experiment.html).
 *
 * Opening the database proves too little to gate a session on. A browser with an exhausted
 * quota, or one restricted to read-only site data, hands back a connection quite happily and
 * then rejects every write. So this commits a real readwrite transaction with the same store
 * scope and write footprint as enqueueRecord(), and removes the probe in that same
 * transaction: IndexedDB transactions are atomic, so either both operations commit - leaving
 * nothing for listQueuedRecords()/getPendingCount() to find, whatever happens to the page
 * afterwards - or the transaction aborts and this reports false.
 *
 * What it still cannot promise is that a particular several-hundred-KB snapshot will fit
 * later in the session. That is why an enqueue failure mid-session is announced separately
 * rather than left to the caller (see onStorageFailure).
 * @returns {Promise<boolean>}
 */
async function isQueueAvailable() {
    try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, METADATA_STORE_NAME], 'readwrite');
            const queueStore = tx.objectStore(STORE_NAME);
            const metadataStore = tx.objectStore(METADATA_STORE_NAME);
            queueStore.put({
                record_id: STORAGE_PROBE_KEY,
                payload: '[]',
                queued_at: new Date().toISOString(),
                version: 0
            });
            queueStore.delete(STORAGE_PROBE_KEY);
            metadataStore.put({ key: STORAGE_PROBE_KEY });
            metadataStore.delete(STORAGE_PROBE_KEY);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Storage probe transaction aborted'));
        });
        return true;
    } catch (error) {
        console.error('data-queue: local storage for unsent data is unavailable:', error);
        return false;
    }
}

/**
 * Asks the browser to exempt the outbox from best-effort eviction under storage pressure.
 * Best-effort itself: a refusal is not an error, it just leaves the default policy in place.
 */
async function requestPersistentStorage() {
    try {
        if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
            await navigator.storage.persist();
        }
    } catch (error) {
        console.warn('data-queue: could not request persistent storage:', error);
    }
}

/**
 * Writes a record to the outbox, replacing any existing entry with the same record_id (a
 * later cumulative save supersedes the previous one rather than piling up). Version
 * allocation and the replacement share one transaction, making the single origin-wide
 * counter monotonic across records, reloads, and tabs.
 *
 * The same transaction records the snapshot as the record's accepted one (see
 * readAcceptedRecord), so there is never a moment where the outbox holds or has sent a
 * snapshot it has no note of.
 * @param {string} record_id
 * @param {string} payload - Already-serialized JSON body to POST.
 * @param {{completed?: boolean, expectedVersion?: number|null}} [options] - completed: the
 *   snapshot requests the completion email. expectedVersion: write only if the record's
 *   accepted snapshot is still this version (null: none yet), checked in this transaction.
 * @returns {Promise<Object|null>} The versioned entry that was stored, or null when
 *   expectedVersion no longer held and nothing was written.
 * @throws If the record could not be stored, so the caller never mistakes an unstored
 *   snapshot for a safe one.
 */
async function enqueueRecord(record_id, payload, { completed = false, expectedVersion } = {}) {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_NAME, METADATA_STORE_NAME], 'readwrite');
        const queueStore = tx.objectStore(STORE_NAME);
        const metadataStore = tx.objectStore(METADATA_STORE_NAME);
        const versionRequest = metadataStore.get(VERSION_COUNTER_KEY);
        const acceptedRequest = metadataStore.get(ACCEPTED_KEY_PREFIX + record_id);
        let entry = null;

        // Requests in one transaction succeed in the order they were made, so the version
        // counter has been read by the time this runs.
        acceptedRequest.onsuccess = () => {
            const accepted = acceptedRequest.result;
            if (expectedVersion !== undefined && (accepted?.version ?? null) !== expectedVersion) {
                return;
            }
            const storedVersion = Number.isSafeInteger(versionRequest.result?.last_version)
                ? versionRequest.result.last_version
                : 0;
            const version = storedVersion + 1;
            entry = {
                record_id,
                payload: addSnapshotVersion(payload, version),
                queued_at: new Date().toISOString(),
                version
            };
            metadataStore.put({ key: VERSION_COUNTER_KEY, last_version: version });
            metadataStore.put({
                key: ACCEPTED_KEY_PREFIX + record_id,
                version,
                // Sticky, as the completion request is on later snapshots (saveDataREDCap).
                completed: Boolean(completed || accepted?.completed)
            });
            queueStore.put(entry);
        };

        tx.oncomplete = () => resolve(entry);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Snapshot transaction aborted'));
    });
}

/**
 * Removes a confirmed entry, unless a newer snapshot replaced it while the send was in
 * flight. The comparison and the delete share one transaction, so a newer snapshot can never
 * be dropped by an older request's success. This is the only concurrency guard the outbox
 * needs, because flushQueue() is the only sender.
 *
 * The same transaction keeps the sent payload with the record's accepted note, so what
 * REDCap last received can be rebuilt from (readAcceptedRecord) until the note is forgotten
 * with its sitting. Without it, a snapshot queued as a page closed and sent by the next page
 * leaves nothing to resume the sitting from (plan, phase C).
 * @param {{record_id: string, version: number}} entry
 * @returns {Promise<void>}
 */
async function dequeueIfUnchanged(entry) {
    try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, METADATA_STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const metadataStore = tx.objectStore(METADATA_STORE_NAME);
            const request = store.get(entry.record_id);
            const acceptedRequest = metadataStore.get(ACCEPTED_KEY_PREFIX + entry.record_id);
            acceptedRequest.onsuccess = () => {
                if (request.result?.version !== entry.version) return;
                store.delete(entry.record_id);
                const accepted = acceptedRequest.result;
                if (accepted?.version === entry.version) {
                    metadataStore.put({ ...accepted, sent_payload: request.result.payload });
                }
            };
            request.onerror = () => reject(request.error);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
    } catch (error) {
        console.warn(`data-queue: could not remove ${entry.record_id} from the outbox after a successful send:`, error);
    }
}

function inFlightLeaseMs() {
    const testingLease = Number(window.__redcapInFlightLeaseMsForTesting);
    return Number.isFinite(testingLease) && testingLease >= 0 ? testingLease : IN_FLIGHT_LEASE_MS;
}

/**
 * Whether an earlier request for this record may still be running on the relay. A lease
 * stamped in the future (the device clock moved back) is ignored rather than trusted, so a
 * clock change can delay a record by at most one lease. Unreadable storage reports false:
 * this guard must never hold data back indefinitely.
 * @param {string} record_id
 * @returns {Promise<boolean>}
 */
async function isInFlightElsewhere(record_id) {
    try {
        const db = await openDB();
        const lease = await new Promise((resolve, reject) => {
            const request = db.transaction(METADATA_STORE_NAME, 'readonly')
                .objectStore(METADATA_STORE_NAME)
                .get(IN_FLIGHT_KEY_PREFIX + record_id);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const elapsed = Date.now() - lease?.started_at;
        return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < inFlightLeaseMs();
    } catch (error) {
        return false;
    }
}

/**
 * Records that a request for this record is about to leave, or clears that mark once the
 * relay has definitely finished with it. Failures only log: the lease narrows a race, and
 * an unwritable lease must not stop delivery.
 * @param {string} record_id
 * @param {boolean} inFlight
 * @returns {Promise<void>}
 */
async function markInFlight(record_id, inFlight) {
    try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(METADATA_STORE_NAME, 'readwrite');
            const store = tx.objectStore(METADATA_STORE_NAME);
            if (inFlight) {
                store.put({ key: IN_FLIGHT_KEY_PREFIX + record_id, started_at: Date.now() });
            } else {
                store.delete(IN_FLIGHT_KEY_PREFIX + record_id);
            }
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
    } catch (error) {
        console.warn(`data-queue: could not update the in-flight mark for ${record_id}:`, error);
    }
}

/**
 * Lists every record currently waiting to be sent. Never throws: returns an empty array if
 * IndexedDB is unavailable or the read fails.
 * @returns {Promise<Array<{record_id: string, payload: string, queued_at: string, version: number}>>}
 */
async function listQueuedRecords() {
    try {
        const db = await openDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const request = tx.objectStore(STORE_NAME).getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    } catch (error) {
        return [];
    }
}

/**
 * The snapshot of one record waiting to be sent, or null once REDCap has confirmed the
 * newest snapshot for it (or nothing was ever queued). A queued record is always the
 * newest snapshot written for it: each save replaces the one before.
 * @param {string} record_id
 * @returns {Promise<{record_id: string, payload: string, queued_at: string, version: number}|null>}
 * @throws If the outbox cannot be read, so "not queued" is never mistaken for "sent".
 */
async function readQueuedRecord(record_id) {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
        const request = db.transaction(STORE_NAME, 'readonly')
            .objectStore(STORE_NAME)
            .get(record_id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
    });
}

/**
 * The newest snapshot this outbox accepted for a record, whether it is still queued or
 * already sent: its version, whether it requested the completion email, and, once it has
 * been sent, its payload (null while it is queued, and for notes written before 1.2). Null
 * if no snapshot was ever stored for the record (or the note was purged with its sitting).
 *
 * Rebuilding a record from elsewhere (sitting-journal.js) needs this: a sent snapshot is
 * no longer in the queue, and a rebuild that replaced it in REDCap with less must never
 * be sent.
 * @param {string} record_id
 * @returns {Promise<{version: number, completed: boolean, sent_payload: string|null}|null>}
 * @throws If the outbox cannot be read, so "never stored" is never mistaken for "sent".
 */
async function readAcceptedRecord(record_id) {
    const db = await openDB();
    const accepted = await new Promise((resolve, reject) => {
        const request = db.transaction(METADATA_STORE_NAME, 'readonly')
            .objectStore(METADATA_STORE_NAME)
            .get(ACCEPTED_KEY_PREFIX + record_id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
    });
    return accepted && {
        version: accepted.version,
        completed: Boolean(accepted.completed),
        sent_payload: accepted.sent_payload ?? null
    };
}

/**
 * Drops the note of a record's accepted snapshot once nothing of it is left to send.
 * Checked and deleted in one transaction.
 * @param {string} record_id
 * @returns {Promise<boolean>} False, with nothing deleted, while the record is still queued.
 * @throws If the outbox cannot be read or written.
 */
async function forgetSentRecord(record_id) {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_NAME, METADATA_STORE_NAME], 'readwrite');
        let forgotten = false;
        const queued = tx.objectStore(STORE_NAME).count(record_id);
        queued.onsuccess = () => {
            if (queued.result > 0) return;
            tx.objectStore(METADATA_STORE_NAME).delete(ACCEPTED_KEY_PREFIX + record_id);
            forgotten = true;
        };
        tx.oncomplete = () => resolve(forgotten);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Outbox transaction aborted'));
    });
}

/**
 * Number of submissions currently in the outbox, unconfirmed by REDCap.
 * @returns {Promise<number>}
 * @throws If the outbox cannot be read. Use this wherever "none" would be taken as a
 *   promise that everything was delivered (the launcher's status panel): an unreadable
 *   outbox may well hold unsent sessions.
 */
async function readPendingCount() {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
        const request = db.transaction(STORE_NAME, 'readonly')
            .objectStore(STORE_NAME)
            .count();
        request.onsuccess = () => resolve(request.result || 0);
        request.onerror = () => reject(request.error);
    });
}

/**
 * Like readPendingCount(), but reports 0 when the outbox cannot be read. Only for callers
 * where a missed backlog costs nothing more than a skipped notice.
 * @returns {Promise<number>}
 */
async function getPendingCount() {
    try {
        return await readPendingCount();
    } catch (error) {
        return 0;
    }
}

// Exposed for a quick devtools check on a tablet ("is this device carrying a backlog?"),
// independent of the one-time on-page notice in experiment.html.
if (typeof window !== 'undefined') {
    window.getPendingSubmissionsCount = getPendingCount;
}

function toBase64(bytes) {
    let binary = '';
    for (let start = 0; start < bytes.length; start += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    }
    return btoa(binary);
}

/**
 * The request body with the record's data gzip-compressed and base64-encoded, as
 * { encoding: 'gzip-base64', content }, which the relay unpacks before anything reaches
 * REDCap (infrastructure/redcap-relay). Null when the snapshot goes as stored: small data,
 * a browser without CompressionStream, a relay that only takes plain data, or compression
 * that failed. Best effort: it never stops a snapshot from being sent. Done at sending time,
 * so the outbox, the journal and every reader of them keep the plain payload.
 * @param {string} payload
 * @returns {Promise<string|null>}
 */
async function compressedBody(payload) {
    if (relaySendsPlainOnly || typeof CompressionStream !== 'function') return null;
    try {
        const records = JSON.parse(payload);
        const data = records?.[0]?.data;
        if (typeof data !== 'string' || data.length <= COMPRESS_DATA_ABOVE_CHARS) return null;
        const gzipped = new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'));
        const bytes = new Uint8Array(await new Response(gzipped).arrayBuffer());
        records[0].data = { encoding: COMPRESSED_ENCODING, content: toBase64(bytes) };
        return JSON.stringify(records);
    } catch (error) {
        console.warn('data-queue: could not compress a snapshot; sending it plain:', error);
        return null;
    }
}

/** Whether a failed response is a relay saying it takes only plain data. */
async function relayWantsPlainData(response) {
    if (response.status !== 400) return false;
    const body = await response.clone().json().catch(() => null);
    return body?.error === RELAY_WANTS_PLAIN_DATA;
}

/**
 * Performs a single delivery of a snapshot to the REDCap Lambda endpoint, compressed when
 * it is large (compressedBody). A relay that does not take compressed data yet gets the
 * plain snapshot straight away, so the relay and the app can be deployed in either order.
 * Treats a non-2xx response as a failure so an HTTP-level error is retried. The request is
 * bounded so a half-open connection cannot hold the outbox indefinitely.
 * @param {string} record_id
 * @param {string} payload
 * @returns {Promise<*>} Parsed JSON response body, or null if the body wasn't JSON.
 */
async function sendOnce(record_id, payload) {
    const testingTimeout = Number(window.__redcapRequestTimeoutMsForTesting);
    const timeoutMs = Number.isFinite(testingTimeout) && testingTimeout > 0
        ? testingTimeout
        : REDCAP_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);

    // Each attempt is signed afresh: the relay accepts a signature's nonce only once.
    const post = async (body) => fetch(REDCAP_ENDPOINT, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(await createSignedRequestHeaders(record_id))
        },
        body,
        signal: controller.signal
    });

    try {
        const compressed = await compressedBody(payload);
        let response = await post(compressed ?? payload);
        if (compressed && await relayWantsPlainData(response)) {
            relaySendsPlainOnly = true;
            console.warn('data-queue: the relay does not take compressed snapshots yet; sending them plain');
            // The lease drainOnce took dates from before the first request. Renewed, it
            // keeps every page from sending this record again for the whole life of the
            // plain request's relay invocation, however long the refusal took to arrive.
            await markInFlight(record_id, true);
            response = await post(payload);
        }
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) {
                // The credential this sender is producing is not being accepted. The
                // commonest reason a previously fine tablet starts seeing this is a drifted
                // clock, so take a fresh measurement before the next retry - a tablet that
                // booted offline has no measurement at all yet, and would otherwise keep
                // signing with the bad local clock for the rest of the page session.
                // Calibration only: this never reconsiders whether the device is approved,
                // so a background retry cannot flip a running session into demo mode.
                await refreshClockCalibration();
            }
            const error = new Error(`REDCap endpoint responded with HTTP ${response.status}`);
            // API Gateway answers 504 when it stops waiting, while the Lambda may run on. Any
            // other response means the relay has finished with this request.
            error.relayFinished = response.status !== 504;
            throw error;
        }
        // Awaited inside the try so the timeout still covers reading the body: a stalled
        // body would otherwise hold this pass open indefinitely.
        return await response.json().catch(() => null);
    } catch (error) {
        if (timedOut) {
            throw new Error(`REDCap request timed out after ${timeoutMs} ms`);
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Whether this session must not put participant data on this device at all.
 *
 * Storing is otherwise unconditional, because the outbox exists precisely so that a problem
 * on the sending side never costs data. These two cases are not sending problems, though;
 * they are sessions whose data is never going to leave the device, so writing it would only
 * build a backlog that nothing can drain:
 *
 *   - Development hosts, where canSend() refuses permanently. Repeated local runs would
 *     otherwise accumulate records for good and raise the pending-data notice on later runs.
 *   - Confirmed demo mode, where the browser is definitively unapproved: never enrolled, or
 *     revoked. The study's contract is that such a browser collects nothing, so keeping the
 *     session would leave participant data on an unapproved device, to be uploaded whenever
 *     that device is next enrolled.
 *
 * "Confirmed" is the load-bearing word for demo mode. experiment.html sets the flag from
 * getDeviceAuthorizationStatus(), which reports approved whenever the verdict is merely
 * unavailable - an unreachable or failing status service, a 5xx - so a transient outage
 * still stores and queues normally (see device-auth.js).
 * @returns {boolean}
 */
function isCollectionSuppressed() {
    return isDevHost() || window.__redcapDemoMode === true;
}

/**
 * Whether the relay may receive this device's data, on a page that checks the device
 * itself: the setup page, which opts in with <body data-verify-device-before-upload>.
 * Experiment pages decide demo mode themselves (isCollectionSuppressed) and always get
 * true here. Asked once per page load. Only a confirmed verdict refuses: an unavailable one
 * reports approved (see getDeviceAuthorizationStatus), so an offline or briefly unreachable
 * relay never holds back a legitimate upload.
 * @returns {Promise<boolean>}
 */
function deviceAllowsUploads() {
    if (!document.body?.hasAttribute('data-verify-device-before-upload')) {
        return Promise.resolve(true);
    }
    deviceVerdict ??= getDeviceAuthorizationStatus().then(
        (status) => status.approved,
        () => true
    );
    return deviceVerdict;
}

/**
 * Whether sending is currently possible. Only ever suppresses transmission - anything this
 * rejects stays in the outbox and is retried later.
 * @returns {Promise<boolean>}
 */
async function canSend() {
    if (!(await ensureSingleTab())) return false;
    // A suppressed session stores nothing, but a backlog from an earlier one may still be
    // here - and must stay here while the device is unapproved.
    if (isCollectionSuppressed()) {
        return false;
    }
    // Every send goes through here, whatever asked for it: the first pass on page load, a
    // record queued later (a recovered sitting, say), a retry, the connection returning.
    if (!(await deviceAllowsUploads())) {
        return false;
    }
    return await hasDeviceIdentity();
}

/**
 * One delivery pass over everything currently in the outbox. Independent record IDs use a
 * small worker pool so one slow request does not hold up the backlog. Records that fail are
 * left in place, never deleted.
 * @returns {Promise<boolean>} Whether every attempted record was confirmed.
 */
async function drainOnce() {
    if (!(await canSend())) {
        return true;
    }
    const records = await listQueuedRecords();
    if (records.length === 0) {
        return true;
    }
    console.log(`data-queue: attempting to send ${records.length} pending record(s)`);

    let nextRecordIndex = 0;
    let allConfirmed = true;
    const sendNextRecord = async () => {
        while (nextRecordIndex < records.length) {
            const entry = records[nextRecordIndex];
            nextRecordIndex += 1;
            if (await isInFlightElsewhere(entry.record_id)) {
                allConfirmed = false;
                console.log(`data-queue: waiting for an earlier request for ${entry.record_id} to finish`);
                continue;
            }
            await markInFlight(entry.record_id, true);
            try {
                await sendOnce(entry.record_id, entry.payload);
                await dequeueIfUnchanged(entry);
                await markInFlight(entry.record_id, false);
                console.log(`data-queue: sent pending record ${entry.record_id}`);
            } catch (error) {
                if (error.relayFinished) await markInFlight(entry.record_id, false);
                allConfirmed = false;
                console.warn(`data-queue: still unable to send ${entry.record_id}; will retry later:`, error);
            }
        }
    };

    const workerCount = Math.min(FLUSH_CONCURRENCY, records.length);
    await Promise.all(Array.from({ length: workerCount }, () => sendNextRecord()));
    return allConfirmed;
}

/**
 * Attempts delivery of everything in the outbox and resolves when the sender is idle. A call
 * made while a pass is running joins that pass rather than forcing another one.
 * @returns {Promise<void>}
 */
function flushQueue() {
    return activeFlush || startFlushing();
}

/**
 * Like flushQueue(), but guarantees a pass that starts after this call - the pass already
 * running may have listed the outbox before the caller's record was written to it. Used by
 * submitRecord() so a save made mid-flush is never left waiting for the next page load.
 * @returns {Promise<void>}
 */
function requestFlush() {
    if (activeFlush) {
        flushRequested = true;
        return activeFlush;
    }
    return startFlushing();
}

/**
 * Runs delivery passes until no further pass has been requested.
 * @returns {Promise<void>}
 */
function startFlushing() {
    activeFlush = (async () => {
        try {
            let allConfirmed = true;
            do {
                flushRequested = false;
                allConfirmed = await drainOnce();
            } while (flushRequested);
            scheduleRetry(allConfirmed);
        } finally {
            activeFlush = null;
        }
    })();
    return activeFlush;
}

/**
 * Retries automatically after a failed pass with a bounded exponential backoff, so a
 * transient outage resolves within the session instead of waiting for the next page load.
 * This is what replaces the old per-call immediate retry count: it matters most for the
 * final save of a session, after which no further save will poke the sender. Records are
 * safe on disk either way - this only affects how soon they leave.
 * @param {boolean} allConfirmed
 */
function scheduleRetry(allConfirmed) {
    if (allConfirmed) {
        retryAttempt = 0;
        return;
    }
    if (retryTimer !== null) {
        return;
    }
    const testingDelay = Number(window.__redcapRetryDelayMsForTesting);
    const base = Number.isFinite(testingDelay) && testingDelay > 0
        ? testingDelay
        : RETRY_BASE_DELAY_MS;
    const delay = Math.min(base * (2 ** retryAttempt), RETRY_MAX_DELAY_MS);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        flushQueue();
    }, delay);
}

/**
 * Sends at once when the connection is likely back: the browser reports it is online again,
 * or the page becomes visible (a tablet waking, staff switching back to the app). Without
 * this the sender could sit out up to RETRY_MAX_DELAY_MS of backoff after the link returned.
 * The backoff starts again from its shortest step, since the outage it measured is over.
 */
function retryNow() {
    if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
    retryAttempt = 0;
    requestFlush();
}

/**
 * Registers a listener for a snapshot that could not be stored, and returns a function that
 * unregisters it.
 *
 * A rejected save reaches nobody on its own: interim saves go through updateState(), which
 * does not await them, and the final save runs from a jsPsych callback that is not awaited
 * either - so the completion screen appears whether or not anything was written. Storage
 * failures therefore have to announce themselves, loudly enough for staff to act on before
 * the tablet moves to the next participant (experiment.html renders the notice).
 * @param {(failure: {record_id: string, error: Error}) => void} handler
 * @returns {() => void}
 */
function onStorageFailure(handler) {
    storageFailureHandlers.add(handler);
    return () => storageFailureHandlers.delete(handler);
}

/**
 * @param {string} record_id
 * @param {Error} error
 */
function reportStorageFailure(record_id, error) {
    console.error(`data-queue: could not store a snapshot for ${record_id}:`, error);
    for (const handler of storageFailureHandlers) {
        try {
            handler({ record_id, error });
        } catch (handlerError) {
            // One broken listener must not stop the others, nor mask the original failure.
            console.error('data-queue: a storage-failure listener threw:', handlerError);
        }
    }
}

/**
 * Records a snapshot for later delivery and pokes the sender.
 *
 * Resolves once the snapshot is durably stored, which is what makes it safe to navigate
 * away - delivery happens independently and is retried until REDCap confirms it. Rejects
 * only if the snapshot could not be stored at all, having first announced that failure to
 * onStorageFailure() listeners.
 *
 * Resolves with stored:false, having written nothing, for a session that must not hold data
 * at all (see isCollectionSuppressed), and with stored:false and superseded:true when
 * options.expectedVersion no longer held.
 * @param {string} record_id
 * @param {string} payload - Already-serialized JSON body to POST.
 * @param {{completed?: boolean, expectedVersion?: number|null}} [options] - See enqueueRecord.
 * @returns {Promise<{stored: boolean, version: number|null, superseded?: boolean}>}
 */
async function submitRecord(record_id, payload, options = {}) {
    if (!(await ensureSingleTab())) {
        throw new Error('Another VIREPS tab is already open, or this browser cannot safely run the tasks.');
    }
    if (isCollectionSuppressed()) {
        return { stored: false, version: null };
    }
    let entry;
    try {
        entry = await enqueueRecord(record_id, payload, options);
    } catch (error) {
        reportStorageFailure(record_id, error);
        throw error;
    }
    if (!entry) {
        return { stored: false, version: null, superseded: true };
    }
    requestFlush();
    return { stored: true, version: entry.version };
}

// Retry anything left by an earlier session as soon as this page loads. On the setup page
// the relay is asked about the device first (deviceAllowsUploads), and canSend() holds
// every send until it answers: a backlog stays put on a device the relay has confirmed is
// unapproved, rather than being sent only to be rejected.
if (typeof window !== 'undefined') {
    ensureSingleTab().then(async (allowed) => {
        if (!allowed) return;
        requestPersistentStorage();
        window.addEventListener('online', retryNow);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') retryNow();
        });
        if (!(await deviceAllowsUploads())) {
            console.warn('data-queue: this device is not approved; leaving queued records in place');
            return;
        }
        flushQueue();
    });
}

export {
    submitRecord,
    flushQueue,
    getPendingCount,
    readPendingCount,
    readQueuedRecord,
    readAcceptedRecord,
    forgetSentRecord,
    deviceAllowsUploads,
    listQueuedRecords,
    isCollectionSuppressed,
    isQueueAvailable,
    isDevHost,
    onStorageFailure
};
