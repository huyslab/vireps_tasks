import { expect, test } from '@playwright/test';
import { FILL_TIMEOUT_MS, prepareOnLauncher, startMirrorSite } from './support/mirror-site.js';
import { enrolTablet } from './support/device-relay.js';
import { expectFullRun, readRun } from './support/full-run.js';
import {
    contentOf,
    expectOneSitting,
    expectRowsKept,
    expectSameRows,
    prepare,
    waitUntilStopped
} from './support/resumption.js';

/**
 * Whole modules with no connection (docs/connectivity-robustness-plan.md, phase D): once a
 * tablet holds the offline copy (sw.js), every study module runs to its end from that copy
 * alone, each task with all its trials, and an interrupted one reopens, resumes and finishes
 * offline. Each then uploads as one record when the connection is back, holding every row
 * exactly as the page did. An enrolled tablet does the same with a relay that never answers.
 *
 * The site is a mirror whose server the test stops or stalls. Every other host is blocked,
 * and the relay is a mock, so nothing here can reach the internet.
 */

// Module 2 without the grip is module 2 minus its grip steps, but it is what a tablet
// without a grip runs, so it is run too. Sessions differ in their pictures.
const RUNS = [
    { module: 'module_1', session: 1 },
    { module: 'module_1', session: 2 },
    { module: 'module_2', session: 1 },
    { module: 'module_2', session: 2 },
    { module: 'module_2_without_dynamometer', session: 1 },
    { module: 'questionnaires', session: 1 },
    { module: 'dynamometer', session: 1 },
    { module: 'dynamometer_pit', session: 1 }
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

/** Hides the page, as leaving it does, which saves what it holds; returns the rows it held. */
const hidePage = (page) => page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    return jsPsych.data.get().values();
});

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
    for (const { module, session } of RUNS) {
        test(`${module}, session ${session}, runs to its end from the stored copy alone`, async ({ context }) => {
            const site = await startMirrorSite();
            try {
                const outside = await blockOtherHosts(context);
                const relay = await prepare(context, {}, { simulationMode: 'visual' });
                await context.addInitScript((speed) => {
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
                // It really ran and drew: every task did all its trials, and showed pictures.
                expectFullRun(module, await readRun(page, module));
                if (module !== 'questionnaires') {
                    expect([...served].filter((path) => /\.(png|jpe?g|svg)$/.test(path)).length).toBeGreaterThan(3);
                }
                expect(relay.received).toEqual([]);

                // Reconnected, it uploads one record, with every row as the page holds it.
                relay.connection = 'up';
                await page.evaluate(() => window.dispatchEvent(new Event('online')));
                if (module.startsWith('dynamometer')) {
                    // The grip-only modules have no end screen, so no final save: the last rows
                    // go up as the page is left.
                    await hidePage(page);
                } else {
                    await expect(page.locator('#upload-status')).toContainText('Uploaded ✓', { timeout: 30_000 });
                    expect(relay.received.at(-1).module_completed).toBe(true);
                }
                const rows = await page.evaluate(() => jsPsych.data.get().values());
                await expect(async () => {
                    expectSameRows(contentOf(relay.received.at(-1)).rows, rows);
                }).toPass({ timeout: 15_000 });
                expect(new Set(relay.received.map((record) => record.record_id)).size).toBe(1);
                expect(rows.filter((row) => row.module_element !== undefined && row.segment !== 1)).toEqual([]);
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
                const before = await page.evaluate(() => jsPsych.data.get().values());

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
                expectRowsKept(before, final.rows);
                expect(new Set(final.rows.map((row) => row.segment))).toEqual(new Set([1, 2]));
                expect(outside).toEqual([]);
            } finally {
                await site.close();
            }
        });
    }
});

test.describe('an enrolled tablet whose relay does not answer', () => {
    test.setTimeout(FILL_TIMEOUT_MS + 180_000);
    // As on the study tablets: the squirrel game is played by tapping.
    test.use({ hasTouch: true, viewport: { width: 1280, height: 800 } });

    // Nothing stands in for the device's approval or signatures here, and the participant has a
    // study code and answers by hand: simulated ones skip the check that the copy is complete.
    // The squirrel game is the test case because it has 30 s to resume, and the page spends up
    // to 5 s of them waiting for the relay's word on the device.
    test('a participant plays, is resumed after a reload within 30 s, and the data uploads signed', async ({ context }) => {
        const site = await startMirrorSite();
        try {
            const outside = await blockOtherHosts(context);
            const relay = await prepare(context, {}, { realDevice: true });
            await enrolTablet(context, site.origin);
            await fillCopy(context, site);
            expect(relay.statusChecks).toContain('up');
            await site.stall();
            relay.connection = 'stalled';
            const stalledChecks = () => relay.statusChecks.filter((connection) => connection === 'stalled').length;

            const page = await context.newPage();
            // The page asks before it is left mid-module; staff reload anyway.
            page.on('dialog', (dialog) => dialog.accept());
            const played = () => page.evaluate(() => jsPsych.data.get().filter({ trialphase: 'reversal' }).values());
            const playUntil = async (trials) => {
                await expect(async () => {
                    // An instruction page's Next, or the resumed game's Continue.
                    const next = page.locator('#jspsych-instructions-next, #jspsych-html-button-response-btngroup button');
                    if (await next.isVisible()) await next.click({ timeout: 500 });
                    else await page.locator('#rev-tap-left').dispatchEvent('pointerdown', { isPrimary: true, button: 0, pointerType: 'touch', bubbles: true }, { timeout: 500 });
                    expect((await played()).length).toBeGreaterThanOrEqual(trials);
                }).toPass({ timeout: 60_000, intervals: [100] });
            };

            // The relay never answers the start-up check, so the session starts without it.
            await page.goto(`${site.origin}${sessionPath('K2A64K', 'module_1')}`);
            await playUntil(3);
            expect(stalledChecks()).toBeGreaterThanOrEqual(1);
            expect(await page.evaluate(() => window.__redcapDemoMode)).toBe(false);
            expect(await page.evaluate(() => window.offlineCopyVersion)).toMatch(/^[0-9a-f]{12}$/);
            const checksBefore = stalledChecks();
            const before = (await played()).slice(0, 3);

            await page.reload();
            await expect(page.locator('#resume-message')).toContainText('the squirrel game carries on from the next trial', { timeout: 15_000 });
            // It asked again, waited in vain, and still offered the resume with time to spare.
            expect(stalledChecks()).toBeGreaterThan(checksBefore);
            const secondsLeft = Number((await page.locator('#resume-countdown').textContent()).match(/within (\d+) s/)[1]);
            expect(secondsLeft).toBeGreaterThanOrEqual(15);
            await page.locator('#resume-overlay').getByRole('button', { name: 'Resume' }).click();
            await expect(page.locator('#resume-overlay')).toBeHidden();
            await playUntil(6);

            // The relay answers again: what was played before and after the reload uploads as
            // one record, and every signature holds.
            relay.connection = 'up';
            await page.evaluate(() => window.dispatchEvent(new Event('online')));
            const held = await hidePage(page);
            await expect(async () => {
                expectRowsKept(held, contentOf(relay.received.at(-1)).rows);
            }).toPass({ timeout: 30_000 });
            const { rows } = contentOf(relay.received.at(-1));
            expectRowsKept(before, rows);
            const reversal = rows.filter((row) => row.trialphase === 'reversal');
            expect(new Set(reversal.map((row) => row.segment))).toEqual(new Set([1, 2]));
            expect(new Set(reversal.map((row) => `${row.block}:${row.trial}`)).size).toBe(reversal.length);
            expect(new Set(relay.received.map((record) => record.record_id)).size).toBe(1);
            expect(relay.refused).toEqual([]);
            expect(outside).toEqual([]);
        } finally {
            await site.close();
        }
    });
});
