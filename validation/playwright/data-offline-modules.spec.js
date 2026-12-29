import { expect, test } from '@playwright/test';
import { FILL_TIMEOUT_MS, prepareOnLauncher, startMirrorSite } from './support/mirror-site.js';
import { contentOf, expectOneSitting, prepare, waitUntilStopped } from './support/resumption.js';

/**
 * Whole modules with no connection (docs/connectivity-robustness-plan.md, phase D): once a
 * tablet holds the offline copy (sw.js), every study module runs to its end from that copy
 * alone, and an interrupted one reopens, resumes and finishes offline, then uploads as one
 * record when the connection is back.
 *
 * The site is a mirror whose server the test stops or stalls. Every other host is blocked,
 * and the relay is a mock, so nothing here can reach the internet.
 */

// Module 2 without the grip is module 2 minus its grip steps, but it is what a tablet
// without a grip runs, so it is run too. Sessions differ in their pictures.
const RUNS = [
    { module: 'module_1', session: 1, trials: 400 },
    { module: 'module_1', session: 2, trials: 400 },
    { module: 'module_2', session: 1, trials: 450 },
    { module: 'module_2', session: 2, trials: 450 },
    { module: 'module_2_without_dynamometer', session: 1, trials: 400 },
    { module: 'questionnaires', session: 1, trials: 100 },
    { module: 'dynamometer', session: 1, trials: 20 },
    { module: 'dynamometer_pit', session: 1, trials: 40 }
];

const sessionPath = (participant, module, session = 1) =>
    `/experiment.html?participant_id=${participant}&session_number=${session}&module=${module}`;

/** Blocks every host but the mirror; routes added later, like the mock relay's, come first. */
async function blockOtherHosts(context) {
    const outside = [];
    await context.route((url) => url.hostname !== '127.0.0.1', async (route) => {
        outside.push(route.request().url());
        await route.abort('internetdisconnected');
    });
    return outside;
}

/** Fills the tablet's offline copy, then closes the launcher: only one tab may be open. */
async function fillCopy(context, site) {
    await context.addInitScript(() => {
        window.__enableOfflineCopyForTesting = true;
    });
    const launcher = await context.newPage();
    await prepareOnLauncher(launcher, site);
    await launcher.close();
}

test.describe('a study module with no connection', () => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);

    // The modules run in jsPsych's visual simulation, which draws every screen: the data-only
    // one draws nothing, so it would never ask for a picture. Timers and animations run
    // faster, or a module would take many minutes.
    for (const { module, session, trials } of RUNS) {
        test(`${module}, session ${session}, runs to its end from the stored copy alone`, async ({ context }) => {
            const site = await startMirrorSite();
            try {
                const outside = await blockOtherHosts(context);
                const relay = await prepare(context, {});
                await context.addInitScript((speed) => {
                    window.__simulationModeForTesting = 'visual';
                    if (!window.location.search.includes('simulate')) return;
                    const { setTimeout, setInterval } = window;
                    window.setTimeout = (run, ms = 0, ...rest) => setTimeout(run, ms / speed, ...rest);
                    window.setInterval = (run, ms = 0, ...rest) => setInterval(run, ms / speed, ...rest);
                }, 20);
                await fillCopy(context, site);
                await site.goOffline();
                relay.connection = 'down';

                const page = await context.newPage();
                const cdp = await context.newCDPSession(page);
                await cdp.send('Animation.enable');
                await cdp.send('Animation.setPlaybackRate', { playbackRate: 20 });
                const missing = new Set();
                const served = new Set();
                page.on('requestfailed', (request) => {
                    const url = new URL(request.url());
                    if (url.origin === site.origin) missing.add(url.pathname);
                });
                page.on('response', (response) => {
                    const url = new URL(response.url());
                    if (url.origin === site.origin && response.fromServiceWorker() && response.ok()) served.add(url.pathname);
                });
                await page.goto(`${site.origin}${sessionPath('simulate_offline', module, session)}`);
                await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 150_000 });

                // Nothing the module asked for was outside the copy, on this site or elsewhere.
                expect([...missing]).toEqual([]);
                expect(outside).toEqual([]);
                // It really ran and drew: its trials are there, and so are pictures.
                expect(await page.evaluate(() => jsPsych.data.get().count())).toBeGreaterThan(trials);
                if (module !== 'questionnaires') {
                    expect([...served].filter((path) => /\.(png|jpe?g|svg)$/.test(path)).length).toBeGreaterThan(3);
                }
                expect(relay.received).toEqual([]);
            } finally {
                await site.close();
            }
        });
    }
});

test.describe('an interrupted module with no connection', () => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);

    // How each is interrupted, and how staff get back to it: by reloading the page, or from
    // the launcher, where the installed app always starts.
    const INTERRUPTIONS = [
        {
            module: 'module_1', connection: 'stalled', reopen: 'reload',
            stop: `row.trialphase === 'reversal' && count('reversal') === 20`, expected: 'the squirrel game carries on'
        },
        {
            module: 'module_2', connection: 'down', reopen: 'launcher',
            stop: `row.trialphase === 'pilt' && row.block === 2 && count('pilt') > 12`, expected: 'the card choosing game carries on'
        },
        {
            module: 'questionnaires', connection: 'down', reopen: 'reload',
            stop: `row.item_id !== undefined && count(row.trialphase) === 10`, expected: 'the questions carry on'
        }
    ];

    for (const { module, connection, reopen, stop, expected } of INTERRUPTIONS) {
        test(`${module}, connection ${connection}, resumes by ${reopen}, then uploads once reconnected`, async ({ context }) => {
            const site = await startMirrorSite();
            try {
                const outside = await blockOtherHosts(context);
                // Stops once: the resumed page has the same address, so the hook is there too.
                const relay = await prepare(context, `
                    if (localStorage.getItem('test_stopped') || !(${stop})) return false;
                    localStorage.setItem('test_stopped', '1');
                    return true;`);
                await fillCopy(context, site);
                await (connection === 'stalled' ? site.stall() : site.goOffline());
                relay.connection = connection;
                if (connection === 'down') await context.setOffline(true);

                const page = await context.newPage();
                await page.goto(`${site.origin}${sessionPath('simulate_offline', module)}&test_stop=1`);
                const { recordId } = await waitUntilStopped(page);

                if (reopen === 'reload') {
                    await page.reload();
                } else {
                    await page.goto(`${site.origin}/index.html`);
                    await expect(page.locator('#interruptedMessage')).toContainText('interrupted less than a minute ago');
                    await page.locator('#interruptedResume').click();
                }
                await expect(page.locator('#resume-message')).toContainText(expected, { timeout: 15_000 });
                await page.locator('#resume-overlay').getByRole('button', { name: 'Resume' }).click();
                await page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 60_000 });

                // Finished, and all of it still on the tablet, which says so.
                const status = page.locator('#upload-status');
                await expect(status).toContainText('Not uploaded yet');
                expect(relay.received).toEqual([]);

                // Reconnected: it uploads by itself, as one record holding both segments.
                relay.connection = 'up';
                await context.setOffline(false);
                if (connection === 'stalled') await page.evaluate(() => window.dispatchEvent(new Event('online')));
                await expect(status).toContainText('Uploaded ✓', { timeout: 60_000 });
                const final = contentOf(relay.received.filter((record) => record.module_completed === true).at(-1));
                const rows = await page.evaluate(() => jsPsych.data.get().values());
                expectOneSitting({ rows, final, records: relay.received }, recordId);
                expect(new Set(final.rows.map((row) => row.segment))).toEqual(new Set([1, 2]));
                expect(outside).toEqual([]);
            } finally {
                await site.close();
            }
        });
    }

    // Simulated participants skip the check that the copy is complete before a session starts,
    // so this one is answered by hand, as a participant with a study code.
    test('a participant part-way through the questions is offered them again after a reload', async ({ context }) => {
        const site = await startMirrorSite();
        try {
            await blockOtherHosts(context);
            const relay = await prepare(context, {});
            await fillCopy(context, site);
            await site.stall();
            relay.connection = 'stalled';

            const page = await context.newPage();
            // The page asks before it is left mid-module; staff reload anyway.
            page.on('dialog', (dialog) => dialog.accept());
            await page.goto(`${site.origin}${sessionPath('K2A64K', 'questionnaires')}`);
            const prompt = page.locator('.srq-prompt');
            await expect(async () => {
                if (await page.locator('.srq-screen').count() === 0) {
                    await page.getByRole('button', { name: /continue|next|start|begin/i }).first().click({ timeout: 1000 });
                }
                await expect(page.locator('.srq-screen')).toBeVisible({ timeout: 1000 });
            }).toPass({ timeout: 20_000 });
            await page.locator('.srq-btn-primary').click();
            for (const text of ['I feel calm', 'I feel secure']) {
                await expect(prompt).toHaveText(text);
                await page.locator('.srq-option').first().click();
            }
            await expect(prompt).toHaveText('I feel tense');

            await page.reload();
            await expect(page.locator('#resume-message')).toContainText('the questions carry on from set 2', { timeout: 15_000 });
            await expect(page.locator('#offline-gate-overlay')).toBeHidden();
            await page.locator('#resume-overlay').getByRole('button', { name: 'Resume' }).click();
            await expect(page.locator('#resume-overlay')).toBeHidden();
            // The answers given before the reload are back, and the page ran from the copy.
            await expect.poll(() => page.evaluate(() => jsPsych.data.get().values()
                .filter((row) => row.item_id && row.navigation === 'forward').length)).toBe(2);
            expect(await page.evaluate(() => window.offlineCopyVersion)).toMatch(/^[0-9a-f]{12}$/);
        } finally {
            await site.close();
        }
    });
});
