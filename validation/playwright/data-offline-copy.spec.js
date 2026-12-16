import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildManifest, renderManifest } from '../../scripts/build-offline-manifest.mjs';

/**
 * The offline copy (sw.js, core/utils/offline-copy.js): a data-collecting session starts
 * only from a complete copy, then needs no network; a new version installs beside the
 * current one, downloads only what changed, and takes over only from the launcher.
 *
 * The copy is off on development hosts; __enableOfflineCopyForTesting turns it on here.
 * Each test gets a fresh browser context, so a fresh service worker and empty caches.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SESSION_PATH = '/experiment.html?participant_id=debug&session_number=1&module=module_1';
// Filling the copy hashes ~87 MB of files; generous, because CI machines are slow.
const FILL_TIMEOUT_MS = 180_000;

/**
 * Serves a mirror of the repository on its own port: symlinks to everything except the
 * two files a release changes (the app version and the manifest), which are real copies
 * the test can rewrite to publish a new version. Records every path requested.
 */
async function startMirrorSite() {
    const root = mkdtempSync(join(tmpdir(), 'vireps-offline-'));
    const skip = new Set(['.git', 'node_modules', 'test-results', 'playwright-report', 'core', 'offline-manifest.js']);
    for (const entry of readdirSync(REPO_ROOT)) {
        if (!skip.has(entry)) symlinkSync(join(REPO_ROOT, entry), join(root, entry));
    }
    mkdirSync(join(root, 'core/utils'), { recursive: true });
    for (const entry of readdirSync(join(REPO_ROOT, 'core'))) {
        if (entry !== 'utils') symlinkSync(join(REPO_ROOT, 'core', entry), join(root, 'core', entry));
    }
    for (const entry of readdirSync(join(REPO_ROOT, 'core/utils'))) {
        if (entry !== 'app-version.js') symlinkSync(join(REPO_ROOT, 'core/utils', entry), join(root, 'core/utils', entry));
    }
    writeFileSync(join(root, 'core/utils/app-version.js'), readFileSync(join(REPO_ROOT, 'core/utils/app-version.js')));
    // Generated from the working tree, as the deploy workflow generates it from the
    // published files.
    writeFileSync(join(root, 'offline-manifest.js'), renderManifest(buildManifest()));

    const requests = [];
    let server = null;
    // Port 0 lets the OS choose the first time; restarts reuse it, so the origin (and with
    // it the service worker and its caches) stays the same across a simulated outage.
    const serve = (port) => new Promise((resolvePort, reject) => {
        server = spawn('python3', ['-u', '-m', 'http.server', String(port), '--bind', '127.0.0.1'], { cwd: root });
        const timer = setTimeout(() => reject(new Error('mirror server did not start')), 15_000);
        server.stdout.on('data', (chunk) => {
            const match = String(chunk).match(/port (\d+)/);
            if (match) {
                clearTimeout(timer);
                resolvePort(Number(match[1]));
            }
        });
        server.stderr.on('data', (chunk) => {
            for (const match of String(chunk).matchAll(/"GET ([^ ?]+)[^ ]* HTTP/g)) requests.push(match[1]);
        });
        server.on('error', reject);
    });
    const stopServing = () => new Promise((resolveStop) => {
        if (!server || server.exitCode !== null || server.signalCode !== null) {
            resolveStop();
            return;
        }
        server.once('exit', resolveStop);
        server.kill();
    });
    const port = await serve(0);

    return {
        origin: `http://127.0.0.1:${port}`,
        requests,
        /** Takes the site off the network, as a dropped connection would. */
        goOffline: stopServing,
        goOnline: () => serve(port),
        /** Publishes a release that changes only the app version. */
        publish(appVersion) {
            const source = `export const APP_VERSION = "${appVersion}";\n`;
            writeFileSync(join(root, 'core/utils/app-version.js'), source);
            const sandbox = { self: {} };
            vm.runInNewContext(readFileSync(join(root, 'offline-manifest.js'), 'utf8'), sandbox);
            const manifest = sandbox.self.VIREPS_OFFLINE_MANIFEST;
            const content = Buffer.from(source);
            manifest.files['core/utils/app-version.js'] = [
                createHash('sha256').update(content).digest('hex').slice(0, 16),
                content.length
            ];
            manifest.appVersion = appVersion;
            manifest.version = createHash('sha256').update(appVersion).digest('hex').slice(0, 12);
            writeFileSync(join(root, 'offline-manifest.js'), renderManifest(manifest));
            return manifest;
        },
        async close() {
            await stopServing();
            rmSync(root, { recursive: true, force: true });
        }
    };
}

// Outages are simulated by stopping the mirror's server rather than with
// context.setOffline(): Playwright's offline switch does not reach a service worker's own
// requests, so the copy would quietly fill anyway and prove nothing.
test('a module session waits for a complete offline copy, then runs with no network', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 120_000);
    const site = await startMirrorSite();
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            // Hold each tab's first load at the device check, so the connection can drop
            // just before the offline copy is first asked for. A reload goes straight on.
            window.__redcapDeviceStatusForTesting = () => {
                if (sessionStorage.getItem('__deviceCheckHeld')) return { approved: true };
                sessionStorage.setItem('__deviceCheckHeld', '1');
                return new Promise((resolveStatus) => {
                    window.__approveDevice = () => resolveStatus({ approved: true });
                });
            };
        });

        await page.goto(`${site.origin}${SESSION_PATH}`);
        await page.waitForFunction(() => typeof window.__approveDevice === 'function');
        await site.goOffline();
        await page.evaluate(() => window.__approveDevice());

        // No copy and no connection: the session must not start.
        await expect(page.locator('#offline-gate-retry')).toBeVisible({ timeout: 60_000 });
        await expect(page.locator('#offline-gate-message')).toContainText('not ready to run the session without internet');
        await expect(page.locator('.jspsych-content')).toHaveCount(0);

        // Connection back: Try again fills the copy. This page's scripts came from the
        // network, so the gate reloads it from the copy before the session starts, and the
        // version it records is the one every file really came from.
        await site.goOnline();
        await page.locator('#offline-gate-retry').click();
        await expect(page.locator('.jspsych-content')).toBeVisible({ timeout: FILL_TIMEOUT_MS });
        await expect(page.locator('#offline-gate-overlay')).toBeHidden();
        const loaded = await page.evaluate(async () => {
            const navigation = performance.getEntriesByType('navigation')[0];
            const { port1, port2 } = new MessageChannel();
            const answer = new Promise((resolveAnswer) => { port1.onmessage = (event) => resolveAnswer(event.data); });
            navigator.serviceWorker.controller.postMessage({ type: 'status' }, [port2]);
            return {
                navigationType: navigation.type,
                servedByWorker: navigation.workerStart > 0,
                recorded: window.offlineCopyVersion,
                copy: (await answer).version
            };
        });
        expect(loaded.navigationType).toBe('reload');
        expect(loaded.servedByWorker).toBe(true);
        expect(loaded.recorded).toMatch(/^[0-9a-f]{12}$/);
        expect(loaded.recorded).toBe(loaded.copy);

        // Connection gone again: the session page reopens entirely from the copy.
        await site.goOffline();
        await page.close();
        const reopened = await context.newPage();
        const failures = [];
        reopened.on('requestfailed', (request) => {
            const url = new URL(request.url());
            if (url.origin === site.origin && url.pathname !== '/favicon.ico') failures.push(url.pathname);
        });
        await reopened.goto(`${site.origin}${SESSION_PATH}`);
        await reopened.waitForFunction(() => typeof window.__approveDevice === 'function');
        await reopened.evaluate(() => window.__approveDevice());
        await expect(reopened.locator('.jspsych-content')).toBeVisible({ timeout: 30_000 });
        await expect(reopened.locator('#offline-gate-overlay')).toBeHidden();
        expect(failures).toEqual([]);
    } finally {
        await site.close();
    }
});

test('a new version downloads only what changed and takes over only from the launcher', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);
    const site = await startMirrorSite();
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            window.__redcapDeviceStatusForTesting = { approved: true };
        });

        // The launcher prepares the copy of the current version.
        await page.goto(`${site.origin}/index.html`);
        const launcherStatus = page.locator('#offlineCopyStatus');
        await expect(launcherStatus).toContainText('Ready to run without internet', { timeout: FILL_TIMEOUT_MS });
        const firstVersion = await page.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            const { port1, port2 } = new MessageChannel();
            const answer = new Promise((resolveAnswer) => { port1.onmessage = (event) => resolveAnswer(event.data); });
            registration.active.postMessage({ type: 'status' }, [port2]);
            return (await answer).version;
        });

        // A session starts on it.
        await page.goto(`${site.origin}${SESSION_PATH}`);
        await expect(page.locator('.jspsych-content')).toBeVisible({ timeout: 30_000 });

        // A release lands mid-session. The browser notices, but the update is refused:
        // nothing is downloaded and nothing waits to replace the running copy.
        const release = site.publish('9.9.9-test');
        const requestsBeforeRelease = site.requests.length;
        const midSession = await page.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            await registration.update();
            const installing = registration.installing;
            if (installing && installing.state !== 'redundant') {
                await new Promise((resolveState) => installing.addEventListener('statechange', () => {
                    if (['installed', 'activated', 'redundant'].includes(installing.state)) resolveState();
                }));
            }
            return { waiting: Boolean(registration.waiting), installingState: installing?.state || null };
        });
        expect(midSession).toEqual({ waiting: false, installingState: 'redundant' });
        expect(site.requests.slice(requestsBeforeRelease)).not.toContain('/core/utils/app-version.js');

        // Back on the launcher, the update installs and takes over.
        await page.goto(`${site.origin}/index.html`);
        await expect(launcherStatus).toContainText('Ready to run without internet (version 9.9.9-test', { timeout: FILL_TIMEOUT_MS });

        // Only the changed file was downloaded; everything else came from the old copy.
        const downloaded = site.requests.slice(requestsBeforeRelease)
            .map((path) => path.replace(/^\//, ''))
            .filter((path) => path in release.files && path !== 'index.html');
        expect(new Set(downloaded)).toEqual(new Set(['core/utils/app-version.js']));

        // The old version's cache is gone and the new one is the only copy.
        const cacheNames = await page.evaluate(() => caches.keys());
        expect(cacheNames.filter((name) => name.startsWith('vireps-offline-'))).toEqual([`vireps-offline-${release.version}`]);
        expect(release.version).not.toBe(firstVersion);
    } finally {
        await site.close();
    }
});

/** Asks the worker controlling the page which copy it serves, and how the page was loaded. */
async function describeSessionPage(page) {
    return page.evaluate(async () => {
        const navigation = performance.getEntriesByType('navigation')[0];
        const { port1, port2 } = new MessageChannel();
        const answer = new Promise((resolveAnswer) => { port1.onmessage = (event) => resolveAnswer(event.data); });
        navigator.serviceWorker.controller.postMessage({ type: 'status' }, [port2]);
        return {
            navigationType: navigation.type,
            servedByWorker: navigation.workerStart > 0,
            recorded: window.offlineCopyVersion,
            copy: (await answer).version
        };
    });
}

/** Waits for the launcher to report a complete copy, and returns its version. */
async function prepareOnLauncher(page, site) {
    await page.goto(`${site.origin}/index.html`);
    await expect(page.locator('#offlineCopyStatus')).toContainText('Ready to run without internet', { timeout: FILL_TIMEOUT_MS });
    return page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();
        const { port1, port2 } = new MessageChannel();
        const answer = new Promise((resolveAnswer) => { port1.onmessage = (event) => resolveAnswer(event.data); });
        registration.active.postMessage({ type: 'status' }, [port2]);
        return (await answer).version;
    });
}

// A worker that finishes its first install while a page loads claims that page at once,
// after the page and some of its scripts came from the network. Being controlled by a
// complete copy is then no proof the page ran from it. The race is hard to time, so the
// page is made to report what it would see: a controller, but a navigation no worker
// answered (workerStart 0).
test('a session page the worker did not serve reloads from the copy, even when a complete copy controls it', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 120_000);
    const site = await startMirrorSite();
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            window.__redcapDeviceStatusForTesting = { approved: true };
            if (location.pathname.endsWith('/experiment.html') && !sessionStorage.getItem('__bypassFaked')) {
                sessionStorage.setItem('__bypassFaked', '1');
                const original = performance.getEntriesByType.bind(performance);
                performance.getEntriesByType = (type) => (type === 'navigation'
                    ? original(type).map((entry) => ({ ...entry.toJSON(), workerStart: 0 }))
                    : original(type));
            }
        });
        const version = await prepareOnLauncher(page, site);

        await page.goto(`${site.origin}${SESSION_PATH}`);
        await expect(page.locator('.jspsych-content')).toBeVisible({ timeout: 30_000 });
        expect(await describeSessionPage(page)).toEqual({
            navigationType: 'reload', servedByWorker: true, recorded: version, copy: version
        });
    } finally {
        await site.close();
    }
});

test('an update still downloading does not hold up a session that has a complete copy', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 120_000);
    const site = await startMirrorSite();
    let releaseHeld = () => {};
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            window.__redcapDeviceStatusForTesting = { approved: true };
        });
        const firstVersion = await prepareOnLauncher(page, site);

        // A release lands and the launcher starts downloading it, but the one changed
        // file never arrives (a stalled connection).
        let markHeld;
        const held = new Promise((resolveHeld) => { markHeld = resolveHeld; });
        await context.route('**/core/utils/app-version.js', (route) => {
            markHeld();
            releaseHeld = () => route.continue().catch(() => {});
        });
        site.publish('9.9.9-test');
        await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
        await held;

        // Staff start a session meanwhile: it runs at once on the complete copy it has,
        // well within the stalled download's own timeouts.
        await page.goto(`${site.origin}${SESSION_PATH}`);
        await expect(page.locator('.jspsych-content')).toBeVisible({ timeout: 15_000 });
        const session = await describeSessionPage(page);
        expect(session.recorded).toBe(firstVersion);
        expect(session.copy).toBe(firstVersion);
        expect(await page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).installing)))
            .toBe(true);

        // The download finishes mid-session. Left waiting, the update would take over by
        // itself if the session's page were killed, so it is refused instead.
        releaseHeld();
        const finished = await page.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            const installing = registration.installing;
            if (installing && installing.state !== 'redundant') {
                await new Promise((resolveState) => installing.addEventListener('statechange', () => {
                    if (['installed', 'activated', 'redundant'].includes(installing.state)) resolveState();
                }));
            }
            return { waiting: Boolean(registration.waiting), installingState: installing?.state || null };
        });
        expect(finished).toEqual({ waiting: false, installingState: 'redundant' });
    } finally {
        releaseHeld();
        await site.close();
    }
});

/**
 * Writes an interrupted Module 1 sitting into the journal, marked resumable and last alive
 * at `lastAlive`, as a page that closed mid-module leaves it.
 */
function addInterruptedSitting(page, lastAlive) {
    return page.evaluate(async (lastAlive) => {
        const journal = await import('/core/utils/sitting-journal.js');
        await journal.listSittings();
        const db = await new Promise((resolveDb, reject) => {
            const request = indexedDB.open('vireps_sitting_journal');
            request.onsuccess = () => resolveDb(request.result);
            request.onerror = () => reject(request.error);
        });
        await new Promise((resolveWrite, reject) => {
            const tx = db.transaction(['sittings', 'heartbeats'], 'readwrite');
            const record_id = 'QRYAZA_2026-12-16_09:00:00';
            tx.objectStore('sittings').put({
                record_id,
                participant_id: 'QRYAZA',
                session: 'wk0',
                module: 'module_1',
                status: 'open',
                resumable: true,
                opened_at: lastAlive,
                launch_query: 'participant_id=QRYAZA&session_number=1&module=module_1'
            });
            tx.objectStore('heartbeats').put({ record_id, last_alive: lastAlive });
            tx.oncomplete = resolveWrite;
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    }, lastAlive);
}

test('no update takes over while an interrupted session can be resumed', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);
    const site = await startMirrorSite();
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            window.__redcapDeviceStatusForTesting = { approved: true };
        });
        const firstVersion = await prepareOnLauncher(page, site);

        // A session was interrupted on this tablet and can still be resumed.
        await addInterruptedSitting(page, Date.now());

        // A release lands. The launcher looks for it, but nothing installs or takes over.
        site.publish('9.9.9-test');
        await page.goto(`${site.origin}/index.html`);
        const status = page.locator('#offlineCopyStatus');
        await expect(status).toContainText('once the interrupted session is resumed or closed', { timeout: FILL_TIMEOUT_MS });
        await expect(status).not.toContainText('9.9.9-test');
        const held = await page.evaluate(async () => {
            const registration = await navigator.serviceWorker.getRegistration();
            return {
                waiting: Boolean(registration.waiting),
                caches: (await caches.keys()).filter((name) => name.startsWith('vireps-offline-'))
            };
        });
        expect(held).toEqual({ waiting: false, caches: [`vireps-offline-${firstVersion}`] });

        // Closed, the session no longer holds the update back.
        const close = page.locator('#interruptedClose');
        await close.click();
        await close.click();
        await expect(page.locator('#interruptedSession')).toBeHidden();
        await page.goto(`${site.origin}/index.html`);
        await expect(status).toContainText('Ready to run without internet (version 9.9.9-test', { timeout: FILL_TIMEOUT_MS });
    } finally {
        await site.close();
    }
});

test('an interrupted session past its 12 hours no longer holds an update back', async ({ context, page }) => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);
    const site = await startMirrorSite();
    try {
        await context.addInitScript(() => {
            window.__enableOfflineCopyForTesting = true;
            window.__redcapDeviceStatusForTesting = { approved: true };
        });
        await prepareOnLauncher(page, site);
        // Last alive 13 hours ago. Saving is off on this host, so recovery leaves it open,
        // as it does on a tablet that cannot upload.
        await addInterruptedSitting(page, Date.now() - 13 * 60 * 60 * 1000);

        site.publish('9.9.9-test');
        await page.goto(`${site.origin}/index.html`);
        await expect(page.locator('#offlineCopyStatus'))
            .toContainText('Ready to run without internet (version 9.9.9-test', { timeout: FILL_TIMEOUT_MS });
        await expect(page.locator('#interruptedSession')).toBeHidden();
        expect(await page.evaluate(async () => {
            const journal = await import('/core/utils/sitting-journal.js');
            return (await journal.listSittings()).map((sitting) => sitting.status);
        })).toEqual(['open']);
    } finally {
        await site.close();
    }
});
