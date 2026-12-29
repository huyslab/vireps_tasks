import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildManifest, renderManifest } from '../../../scripts/build-offline-manifest.mjs';

/**
 * A copy of the site that a test can take off the network, for the specs that need the
 * offline copy (sw.js): data-offline-copy.spec.js and data-offline-modules.spec.js.
 *
 * Outages are simulated by stopping the mirror's server rather than with
 * context.setOffline(): Playwright's offline switch does not reach a service worker's own
 * requests, so the copy would quietly fill anyway and prove nothing.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// Filling the copy hashes ~87 MB of files; generous, because CI machines are slow.
export const FILL_TIMEOUT_MS = 180_000;

/**
 * Serves a mirror of the repository on its own port: symlinks to everything except the
 * two files a release changes (the app version and the manifest), which are real copies
 * the test can rewrite to publish a new version. Records every path requested.
 */
export async function startMirrorSite() {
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
        // SIGKILL also ends a stalled server, which would never act on SIGTERM.
        server.kill('SIGKILL');
    });
    const port = await serve(0);

    return {
        origin: `http://127.0.0.1:${port}`,
        requests,
        /** Takes the site off the network, as a dropped connection would. */
        goOffline: stopServing,
        goOnline: () => serve(port),
        /** Leaves requests unanswered rather than refused, as a very weak connection does. */
        stall: () => server.kill('SIGSTOP'),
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

/** Waits for the launcher to report a complete copy, and returns its version. */
export async function prepareOnLauncher(page, site) {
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
