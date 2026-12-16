/**
 * VIREPS offline copy (service worker).
 *
 * Keeps a complete, verified copy of every file a session can load, so the installed app
 * starts, reloads and runs with no network at all. See docs/connectivity-robustness-plan.md
 * (A2) for the design and core/utils/offline-copy.js for the page side.
 *
 * - The copy is versioned as a whole. offline-manifest.js lists every file with a content
 *   fingerprint, and each manifest version gets its own cache, vireps-offline-<version>.
 * - Installing fills that cache. Each downloaded file is checked against its fingerprint,
 *   and any failure fails the install, so a tablet never ends up with a mixed copy. Files
 *   already in the new cache, or unchanged in the previous one, are not downloaded again,
 *   so an interrupted install resumes where it stopped.
 * - A new version waits. The launcher switches to it (core/utils/offline-copy.js), and an
 *   update is not even downloaded while a session is running on a complete copy, or while
 *   a session interrupted on this tablet can still be resumed, so a session always
 *   finishes on the version it started with.
 * - Only files in the manifest are served from the copy. Everything else, including the
 *   REDCap relay and device-auth endpoints, goes to the network untouched.
 */

importScripts('./offline-manifest.js');

const MANIFEST = self.VIREPS_OFFLINE_MANIFEST;
const CACHE_PREFIX = 'vireps-offline-';
const CACHE_NAME = `${CACHE_PREFIX}${MANIFEST.version}`;
// Written last, once every file is in place: the cheap test for a complete copy. Browsers
// evict an origin's storage as a whole, never single cache entries, so the marker cannot
// outlive the files it vouches for.
const COMPLETE_MARKER = '__vireps_offline_complete__';
const FINGERPRINT_HEADER = 'X-Vireps-Fingerprint';
const CHANNEL_NAME = 'vireps-offline';

const FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 30000;
const FETCH_ATTEMPTS = 3;
// Consecutive failures after which the connection is taken to be down. Without this an
// offline tablet would spend many minutes retrying every file before saying so.
const GIVE_UP_AFTER_CONSECUTIVE_FAILURES = FETCH_CONCURRENCY * 2;
const PROGRESS_INTERVAL_MS = 250;
const MAX_REPORTED_FAILURES = 10;

const scope = new URL(self.registration.scope);
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
const totalFiles = Object.keys(MANIFEST.files).length;
const totalBytes = Object.values(MANIFEST.files).reduce((sum, [, size]) => sum + size, 0);

let cachePromise = null;
let activeFill = null;

function openCache() {
    if (!cachePromise) cachePromise = caches.open(CACHE_NAME);
    return cachePromise;
}

function urlFor(path) {
    return new URL(path, scope).href;
}

function broadcast(message) {
    channel?.postMessage({ ...message, version: MANIFEST.version, appVersion: MANIFEST.appVersion });
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The manifest path a request is for, or null when the URL is not part of the copy.
 * Query strings are ignored: experiment.html is always opened with its parameters.
 * @param {URL} url
 * @returns {string|null}
 */
function manifestPath(url) {
    if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return null;
    let path;
    try {
        path = decodeURIComponent(url.pathname.slice(scope.pathname.length));
    } catch {
        return null;
    }
    if (path === '') path = 'index.html';
    return Object.prototype.hasOwnProperty.call(MANIFEST.files, path) ? path : null;
}

async function fingerprint(buffer) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 16);
}

async function holdsCurrentFile(cache, url, expected) {
    const response = await cache.match(url);
    return response?.headers.get(FINGERPRINT_HEADER) === expected;
}

/**
 * An identical file from another version's cache, so an update downloads only what
 * changed. Copied rather than moved: the other version may still be the active one.
 */
async function fromOtherVersion(url, expected) {
    for (const name of await caches.keys()) {
        if (!name.startsWith(CACHE_PREFIX) || name === CACHE_NAME) continue;
        const response = await (await caches.open(name)).match(url);
        if (response?.headers.get(FINGERPRINT_HEADER) === expected) return response;
    }
    return null;
}

/**
 * Downloads one file, bypassing the HTTP cache, and accepts it only if it matches the
 * manifest. A mismatch means the manifest and the deployed file disagree (a stale
 * manifest, or a deploy in progress), which must fail the install, not slip into the copy.
 */
async function fetchVerified(path, [expected]) {
    let lastError = null;
    for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
            const response = await fetch(urlFor(path), {
                cache: 'reload',
                credentials: 'same-origin',
                signal: controller.signal
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.arrayBuffer();
            const actual = await fingerprint(body);
            if (actual !== expected) {
                throw new Error(`content does not match this version (expected ${expected}, got ${actual})`);
            }
            // Only the type is kept: length and encoding headers describe the transfer,
            // not the decoded body stored here.
            const headers = new Headers({ [FINGERPRINT_HEADER]: expected });
            const type = response.headers.get('Content-Type');
            if (type) headers.set('Content-Type', type);
            return new Response(body, { status: 200, statusText: 'OK', headers });
        } catch (error) {
            lastError = controller.signal.aborted
                ? new Error(`timed out after ${FETCH_TIMEOUT_MS / 1000} s`)
                : error;
            if (attempt < FETCH_ATTEMPTS) await delay(1000 * attempt);
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastError;
}

async function isComplete() {
    return Boolean(await (await openCache()).match(urlFor(COMPLETE_MARKER)));
}

/**
 * Fills this version's cache. Resolves once every file is present and verified; rejects,
 * naming what failed, otherwise. Concurrent callers share one pass.
 */
function fill() {
    if (!activeFill) {
        activeFill = runFill().finally(() => {
            activeFill = null;
        });
    }
    return activeFill;
}

async function runFill() {
    const cache = await openCache();
    if (await isComplete()) return;

    const queue = Object.entries(MANIFEST.files);
    const failed = [];
    let doneFiles = 0;
    let doneBytes = 0;
    let consecutiveFailures = 0;
    let gaveUp = false;
    let lastReport = 0;

    const report = (force = false) => {
        const now = Date.now();
        if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
        lastReport = now;
        broadcast({ type: 'progress', doneFiles, totalFiles, doneBytes, totalBytes, failedFiles: failed.length });
    };

    const worker = async () => {
        while (queue.length > 0) {
            const [path, entry] = queue.shift();
            const url = urlFor(path);
            try {
                if (!(await holdsCurrentFile(cache, url, entry[0]))) {
                    const response = (await fromOtherVersion(url, entry[0])) || (await fetchVerified(path, entry));
                    await cache.put(url, response);
                }
                doneFiles += 1;
                doneBytes += entry[1];
                consecutiveFailures = 0;
            } catch (error) {
                failed.push({ path, error: String(error?.message || error) });
                consecutiveFailures += 1;
                if (consecutiveFailures >= GIVE_UP_AFTER_CONSECUTIVE_FAILURES) {
                    gaveUp = true;
                    queue.length = 0;
                }
            }
            report();
        }
    };

    report(true);
    await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, () => worker()));
    report(true);

    if (failed.length > 0 || doneFiles < totalFiles) {
        const reason = gaveUp
            ? 'The connection seems to be down: downloads kept failing, so the rest were not tried.'
            : `${failed.length} of ${totalFiles} files could not be downloaded.`;
        broadcast({
            type: 'fill-failed',
            reason,
            missingFiles: totalFiles - doneFiles,
            failed: failed.slice(0, MAX_REPORTED_FAILURES)
        });
        const error = new Error(reason);
        error.failed = failed.slice(0, MAX_REPORTED_FAILURES);
        throw error;
    }

    await cache.put(urlFor(COMPLETE_MARKER), new Response(MANIFEST.version));
    broadcast({ type: 'fill-complete', totalFiles, totalBytes });
}

// Read here only to see whether a sitting can still be resumed, by the rule of
// core/utils/sitting-journal.js (isResumable): the journal's sittings and heartbeats, and the
// outbox's note of a record's newest snapshot (core/utils/data-queue.js).
const JOURNAL_DB_NAME = 'vireps_sitting_journal';
const OUTBOX_DB_NAME = 'redcap_pending_queue';
const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * Reads a store of a page's database: every record, or the one under `key`. Opening never
 * creates the database, which the page creates with its stores. Resolves null if the
 * database or store is missing or cannot be read.
 */
function readPageStore(dbName, storeName, key) {
    return new Promise((resolve) => {
        let request;
        try {
            request = indexedDB.open(dbName);
        } catch {
            resolve(null);
            return;
        }
        // Upgrading from nothing: the database does not exist yet. Aborting leaves it so.
        request.onupgradeneeded = () => request.transaction.abort();
        request.onerror = () => resolve(null);
        request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(storeName)) {
                db.close();
                resolve(null);
                return;
            }
            const store = db.transaction(storeName, 'readonly').objectStore(storeName);
            const read = key === undefined ? store.getAll() : store.get(key);
            read.onsuccess = () => {
                db.close();
                resolve(read.result ?? null);
            };
            read.onerror = () => {
                db.close();
                resolve(null);
            };
        };
    });
}

/**
 * Whether the sitting journal holds a sitting that can still be resumed (plan, phase C):
 * open, marked resumable when it began, alive within the last 12 hours, and with its module
 * not finished. An unreadable journal holds nothing to resume from.
 */
async function resumableSittingExists(now = Date.now()) {
    const sittings = (await readPageStore(JOURNAL_DB_NAME, 'sittings')) ?? [];
    for (const sitting of sittings) {
        if (sitting.status !== 'open' || sitting.resumable !== true) continue;
        const heartbeat = await readPageStore(JOURNAL_DB_NAME, 'heartbeats', sitting.record_id);
        if (now - (heartbeat?.last_alive ?? sitting.opened_at) >= RESUME_WINDOW_MS) continue;
        const accepted = await readPageStore(OUTBOX_DB_NAME, 'metadata', `accepted:${sitting.record_id}`);
        if (accepted?.completed) continue;
        return true;
    }
    return false;
}

/**
 * Whether installing now would download an update in the middle of a session: one running
 * on a complete copy, or one interrupted on this tablet that can still be resumed, which
 * must carry on on the version it started with. Only when there is an active copy: the
 * first install is the way to any copy at all, and a running session's incomplete copy is
 * no use to it.
 */
async function updateWouldDisturbASession() {
    if (!self.registration.active) return false;
    if (await resumableSittingExists()) return true;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const sessionOpen = windows.some((client) => new URL(client.url).pathname.endsWith('/experiment.html'));
    if (!sessionOpen) return false;
    for (const name of await caches.keys()) {
        if (!name.startsWith(CACHE_PREFIX) || name === CACHE_NAME) continue;
        if (await (await caches.open(name)).match(urlFor(COMPLETE_MARKER))) return true;
    }
    return false;
}

async function status() {
    return {
        appVersion: MANIFEST.appVersion,
        version: MANIFEST.version,
        complete: await isComplete(),
        totalFiles,
        totalBytes
    };
}

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        if (await updateWouldDisturbASession()) {
            broadcast({ type: 'update-deferred' });
            // Failing the install discards this worker. The next time the launcher is
            // opened online, the browser finds the update again and installs it then.
            throw new Error('Update deferred: a session is running or can be resumed');
        }
        await fill();
        // A session may have started while the files downloaded. Left waiting, this version
        // would take over by itself if that session's page were killed (the browser
        // activates a waiting version once no page uses the old one), and the session
        // would resume on it. What was downloaded stays in this version's cache, so the
        // next install takes moments.
        if (await updateWouldDisturbASession()) {
            broadcast({ type: 'update-deferred' });
            throw new Error('Update deferred: a session started during the download');
        }
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        // The previous version is no longer needed once this one serves pages. No session
        // needs it: no version installs, so none takes over, while a session is running
        // or can be resumed (updateWouldDisturbASession).
        const names = await caches.keys();
        await Promise.all(names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            .map((name) => caches.delete(name)));
        await self.clients.claim();
        broadcast({ type: 'activated' });
    })());
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;
    let url;
    try {
        url = new URL(request.url);
    } catch {
        return;
    }
    const path = manifestPath(url);
    if (!path) return;

    event.respondWith((async () => {
        const cached = await (await openCache()).match(urlFor(path));
        // Not in the copy yet (the first install is still running, or was interrupted):
        // fall back to the network, exactly as without a service worker.
        return cached || fetch(request);
    })());
});

self.addEventListener('message', (event) => {
    const message = event.data || {};
    const reply = (value) => event.ports?.[0]?.postMessage(value);

    if (message.type === 'status') {
        event.waitUntil(status().then(reply));
    } else if (message.type === 'repair') {
        // Refill whatever this version's cache is missing, for example after an install
        // that the browser cut short.
        event.waitUntil(fill().then(
            async () => reply(await status()),
            async (error) => reply({
                ...(await status()),
                error: String(error?.message || error),
                failed: error?.failed || []
            })
        ));
    } else if (message.type === 'skip-waiting') {
        self.skipWaiting();
    }
});
