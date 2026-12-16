/**
 * Page side of the offline copy (see sw.js and docs/connectivity-robustness-plan.md, A2).
 *
 * The launcher and the experiment page use this to register the service worker, report
 * how complete the copy is, and switch to a new version at a safe moment. The rule for
 * switching: only before a session starts. The launcher switches whenever an update is
 * ready; the experiment page's start gate does so only before the first trial, and the
 * service worker will not even download an update while a session runs on a complete copy.
 *
 * Off on development hosts, so local work and the Playwright suites always see current
 * files; window.__enableOfflineCopyForTesting turns it on for the spec that tests it.
 */

const CHANNEL_NAME = 'vireps-offline';
const STATUS_TIMEOUT_MS = 5000;
// The browser stops a service worker event after about five minutes, so a long fill is
// cut short and has to be asked for again; this only bounds the wait for an answer.
const FILL_TIMEOUT_MS = 6 * 60 * 1000;
const ACTIVATION_TIMEOUT_MS = 10000;

/**
 * Whether a service worker answered this page's own navigation. A controller alone does
 * not show that: a worker that finishes its first install while the page loads claims it
 * at once, after the page and some of its scripts came from the network. Only a navigation
 * the worker handled has a non-zero workerStart. A browser that does not report
 * workerStart at all is taken at its controller's word.
 * @returns {boolean}
 */
function workerServedNavigation() {
    const navigation = typeof performance !== 'undefined' && performance.getEntriesByType
        ? performance.getEntriesByType('navigation')[0]
        : undefined;
    if (!navigation || typeof navigation.workerStart !== 'number') return true;
    return navigation.workerStart > 0;
}

// The worker, if any, that served this page. Captured when this module is first evaluated,
// before page code can register, update or claim anything.
const controllerAtLoad = typeof navigator !== 'undefined' && navigator.serviceWorker?.controller
    && workerServedNavigation()
    ? navigator.serviceWorker.controller
    : null;

/**
 * Whether this page should use the offline copy at all.
 * @returns {boolean}
 */
export function isOfflineCopySupported() {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) {
        return false;
    }
    if (window.__enableOfflineCopyForTesting === true) return true;
    const host = window.location.hostname;
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
}

/**
 * Registers the service worker (idempotent). updateViaCache 'none' makes every update
 * check go past the HTTP cache, so a release is seen as soon as the app is opened online
 * rather than up to ten minutes later (GitHub Pages' cache lifetime).
 * @returns {Promise<ServiceWorkerRegistration|null>}
 */
export async function registerOfflineCopy() {
    if (!isOfflineCopySupported()) return null;
    // register() waits in the registration's job queue behind any install in progress, so
    // it would not settle until a running (or stalled) download did. An existing
    // registration is returned at once instead; the launcher asks for updates itself.
    // Its scope is checked, because getRegistration() also matches a site's root worker.
    const scope = new URL('./', window.location.href).href;
    const existing = await navigator.serviceWorker.getRegistration(scope);
    if (existing?.scope === scope) return existing;
    return navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends a message to a worker and waits for its reply on a private channel.
 * @param {ServiceWorker} worker
 * @param {Object} message
 * @param {number} timeoutMs
 */
function askWorker(worker, message, timeoutMs) {
    return new Promise((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        const timer = setTimeout(() => {
            port1.close();
            reject(new Error('The offline copy did not answer in time.'));
        }, timeoutMs);
        port1.onmessage = (event) => {
            clearTimeout(timer);
            port1.close();
            resolve(event.data);
        };
        worker.postMessage(message, [port2]);
    });
}

/**
 * Calls handler with every message the service worker broadcasts: progress while a copy
 * is being filled, and its outcome. Returns a function that stops listening.
 * @param {(message: Object) => void} handler
 * @returns {() => void}
 */
export function onOfflineCopyMessage(handler) {
    if (typeof BroadcastChannel !== 'function') return () => {};
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => handler(event.data || {});
    return () => channel.close();
}

/**
 * Resolves once the worker has finished installing: activated, waiting, or discarded.
 * @param {ServiceWorker} worker
 */
function settled(worker) {
    const done = () => ['installed', 'activated', 'redundant'].includes(worker.state);
    return new Promise((resolve) => {
        if (done()) {
            resolve();
            return;
        }
        const timer = setTimeout(finish, FILL_TIMEOUT_MS);
        function finish() {
            clearTimeout(timer);
            worker.removeEventListener('statechange', onChange);
            resolve();
        }
        function onChange() {
            if (done()) finish();
        }
        worker.addEventListener('statechange', onChange);
    });
}

/**
 * Waits for a first install to become active (installed -> activating -> activated).
 * @param {ServiceWorker|null} worker
 */
async function untilActivated(worker) {
    if (!worker || worker.state === 'activated' || worker.state === 'redundant') return;
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, ACTIVATION_TIMEOUT_MS);
        worker.addEventListener('statechange', () => {
            if (worker.state === 'activated' || worker.state === 'redundant') {
                clearTimeout(timer);
                resolve();
            }
        });
    });
}

/**
 * The version of the offline copy this page and all its files were loaded from, or null
 * when some of them may have come from the network instead: the page was not controlled
 * when it loaded (a first install), or the copy controlling it was still incomplete
 * (missing files fall through to the network). Call it before anything can complete the
 * copy, which is to say before prepareOfflineCopy().
 * @returns {Promise<string|null>}
 */
export async function versionPageLoadedFrom() {
    if (!controllerAtLoad) return null;
    const status = await askWorker(controllerAtLoad, { type: 'status' }, STATUS_TIMEOUT_MS).catch(() => null);
    return status?.complete ? status.version : null;
}

/**
 * Brings the offline copy to a complete state as far as one pass can: waits for a first
 * install (or, with checkForUpdate, any install) already running, or refills whatever the
 * active version's cache is missing. Progress
 * arrives through onOfflineCopyMessage.
 *
 * Outcomes:
 *   { state: 'ready', status }      - the active version is complete.
 *   { state: 'update-ready' }       - a newer version is installed and waiting; call
 *                                     switchToWaitingVersion() and reload before starting.
 *   { state: 'failed', reason, failed } - not complete; the caller offers a retry.
 *   { state: 'unsupported' }        - no service worker on this page (see above).
 *
 * @param {{checkForUpdate?: boolean, keepCurrentVersion?: boolean}} options - checkForUpdate
 *   asks the server for a newer version first. The launcher does; the experiment page's
 *   start gate does not. keepCurrentVersion ignores a version waiting to take over and
 *   readies the active one: a session interrupted on this tablet must resume on the
 *   version it started with (plan, phase C).
 */
export async function prepareOfflineCopy({ checkForUpdate = false, keepCurrentVersion = false } = {}) {
    if (!isOfflineCopySupported()) return { state: 'unsupported' };

    let lastFailure = null;
    const stopListening = onOfflineCopyMessage((message) => {
        if (message.type === 'fill-failed') lastFailure = message;
    });

    try {
        let registration;
        try {
            registration = await registerOfflineCopy();
        } catch (error) {
            return { state: 'failed', reason: `The offline copy could not be set up: ${error.message}`, failed: [] };
        }

        if (checkForUpdate) {
            // Rejects when offline; the copy already held is then the one to check.
            await registration.update().catch(() => {});
        }

        // Wait for a first install, which is all there is to run on. An update still
        // downloading is only worth waiting for on the launcher: the experiment page runs
        // on the copy it has, so a slow or stalled download cannot hold up a session that
        // is ready to run. An update that has already finished still takes over (below).
        if (registration.installing && (checkForUpdate || !registration.active)) {
            await settled(registration.installing);
        }
        // A first install passes briefly through "waiting" on its way to active; only a
        // version waiting behind an active one is an update.
        if (registration.waiting && !registration.active) await untilActivated(registration.waiting);
        if (registration.waiting && registration.active && !keepCurrentVersion) return { state: 'update-ready' };
        if (!registration.active) {
            return {
                state: 'failed',
                reason: lastFailure?.reason || 'The offline copy could not be downloaded.',
                failed: lastFailure?.failed || []
            };
        }
        await untilActivated(registration.active);

        const status = await askWorker(registration.active, { type: 'status' }, STATUS_TIMEOUT_MS);
        if (status.complete) return { state: 'ready', status };

        const repaired = await askWorker(registration.active, { type: 'repair' }, FILL_TIMEOUT_MS)
            .catch((error) => ({ complete: false, error: error.message, failed: [] }));
        if (repaired.complete) return { state: 'ready', status: repaired };
        return {
            state: 'failed',
            reason: repaired.error || lastFailure?.reason || 'The offline copy is incomplete.',
            failed: repaired.failed || lastFailure?.failed || []
        };
    } finally {
        stopListening();
    }
}

/**
 * Makes the waiting version take over. Resolves once it controls this page (or after a
 * short timeout); the caller then reloads or navigates, so every file comes from it.
 * @returns {Promise<boolean>} whether there was a waiting version.
 */
export async function switchToWaitingVersion() {
    const registration = await registerOfflineCopy().catch(() => null);
    const waiting = registration?.waiting;
    if (!waiting) return false;
    const takenOver = new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    });
    waiting.postMessage({ type: 'skip-waiting' });
    await Promise.race([takenOver, delay(ACTIVATION_TIMEOUT_MS)]);
    return true;
}

/**
 * "37 of 87 MB" style progress text for a fill-progress message.
 * @param {{doneBytes: number, totalBytes: number, doneFiles: number, totalFiles: number}} progress
 * @returns {string}
 */
export function describeProgress(progress) {
    const mb = (bytes) => (bytes / 1e6).toFixed(bytes >= 1e7 ? 0 : 1);
    return `${progress.doneFiles.toLocaleString()} of ${progress.totalFiles.toLocaleString()} files `
        + `(${mb(progress.doneBytes)} of ${mb(progress.totalBytes)} MB)`;
}
