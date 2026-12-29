import { expect, test } from '@playwright/test';
import { contentOf, interrupt, prepare } from './support/resumption.js';

/**
 * Starting a module again that this tablet has already run for the same participant and
 * session (docs/connectivity-robustness-plan.md, C6): it is refused, because it would repeat
 * trials, unless staff insist with a second tap, and then the data says so. Modules run in
 * jsPsych's data-only simulation (support/resumption.js).
 */

const url = (module, { participant = 'simulate_repeat', session = 1 } = {}) =>
    `/experiment.html?participant_id=${participant}&session_number=${session}&module=${module}`;

const finished = (page) => page.waitForFunction(() => window.__simulationDone === true, null, { timeout: 120_000 });

/** Runs a module to its end and until it is uploaded, on `page` as opened. */
async function finish(page) {
    await finished(page);
    await expect(page.locator('#upload-status')).toContainText('Uploaded ✓', { timeout: 30_000 });
}

/** Opens a module and says whether it starts, or the tablet refuses it. */
async function startsOrRefused(page, address) {
    await page.goto(address);
    const refused = page.locator('#repeat-overlay');
    await expect.poll(async () => (await refused.isVisible())
        || page.evaluate(() => (window.jsPsych?.data?.get().count() ?? 0) > 1), { timeout: 20_000 }).toBe(true);
    return (await refused.isVisible()) ? 'refused' : 'starts';
}

test.describe('running a module again', () => {
    test.setTimeout(3 * 60 * 1000);

    test('a finished module is refused, even on reloading its end screen, unless staff insist', async ({ context, page }) => {
        const relay = await prepare(context, {});
        await page.goto(url('questionnaires'));
        await finish(page);
        const [first] = new Set(relay.received.map((record) => record.record_id));

        await page.reload();
        await expect(page.locator('#repeat-message')).toContainText('simulate_repeat finished Questionnaires, session 1, on this tablet on');
        expect(await page.evaluate(() => jsPsych.data.get().count())).toBe(0);
        await page.locator('#repeat-back').click();
        await expect(page).toHaveURL(/\/index\.html$/);

        // Neither one tap nor a double tap is enough: only a second tap after the button asks
        // for it starts the module, as a record of its own that says so.
        // Record names go by the second, so the second run must start in a later one.
        await page.waitForTimeout(1100);
        await page.goto(url('questionnaires'));
        const again = page.locator('#repeat-continue');
        await again.dblclick();
        await expect(again).toHaveText('Tap again to repeat this module');
        await page.waitForTimeout(300);
        await expect(page.locator('#repeat-overlay')).toBeVisible();
        expect(await page.evaluate(() => jsPsych.data.get().count())).toBe(0);
        await again.click();
        await finish(page);
        const final = relay.received.filter((record) => record.module_completed === true).at(-1);
        expect(final.record_id).not.toBe(first);
        expect(contentOf(final).resumption_log.segments).toEqual([
            expect.objectContaining({
                segment: 1,
                repeat_of: [{ record_id: first, module: 'questionnaires', status: 'completed', ended_at: expect.any(String) }]
            })
        ]);
        // The first run's data does not say it was repeated, or that it was a repeat.
        const original = relay.received.filter((record) => record.record_id === first).at(-1);
        expect(contentOf(original).resumption_log.segments[0]).not.toHaveProperty('repeat_of');
    });

    test('a module closed unfinished is refused too', async ({ context, page }) => {
        await prepare(context, `return row.item_id !== undefined && count(row.trialphase) === 5;`);
        await interrupt(context, url('questionnaires'));
        await page.goto(url('questionnaires'));
        const close = page.locator('#resume-close');
        await close.click();
        await close.click();
        await expect(page).toHaveURL(/\/index\.html$/);

        await page.goto(url('questionnaires'));
        await expect(page.locator('#repeat-message')).toContainText('started Questionnaires, session 1, on this tablet and did not finish it');
    });

    test('a finished run is named even after a repeat was left unfinished', async ({ context, page }) => {
        await prepare(context, `return row.item_id !== undefined && count(row.trialphase) === 5;`);
        await page.goto(url('questionnaires'));
        await finish(page);
        await page.waitForTimeout(1100);
        const again = page.locator('#repeat-continue');
        await page.goto(`${url('questionnaires')}&test_stop=1`);
        await again.click();
        await again.click();
        await page.waitForFunction(() => window.__stoppedAt !== undefined, null, { timeout: 60_000 });

        // A double tap on Close it does not close the session; a later second tap does.
        await page.goto(url('questionnaires'));
        const close = page.locator('#resume-close');
        await expect(page.locator('#resume-message')).toContainText('Tap Resume');
        await close.dblclick();
        await expect(close).toContainText('Tap again to close');
        await page.waitForTimeout(300);
        await expect(page.locator('#resume-overlay')).toBeVisible();
        await close.click();
        await expect(page).toHaveURL(/\/index\.html$/);

        await page.goto(url('questionnaires'));
        const message = page.locator('#repeat-message');
        await expect(message).toContainText('simulate_repeat finished Questionnaires, session 1,');
        await expect(message).toContainText('This tablet has 2 earlier runs of it.');
    });

    test('a module closed before its first task starts again without being asked about', async ({ context, page }) => {
        await prepare(context, { hold: `return trial.data?.trialphase === 'instruction' || trial.type?.info?.name === 'instructions';` });
        await interrupt(context, url('questionnaires'));
        await page.goto(url('questionnaires'));
        const close = page.locator('#resume-close');
        await close.click();
        await close.click();
        await expect(page).toHaveURL(/\/index\.html$/);
        expect(await startsOrRefused(page, url('questionnaires'))).toBe('starts');
    });

    test('Module 2 counts as run with or without the grip, for that participant and session only', async ({ context, page }) => {
        await prepare(context, {});
        await page.goto(url('module_2'));
        await finish(page);
        expect(await startsOrRefused(page, url('module_2_without_dynamometer'))).toBe('refused');
        await expect(page.locator('#repeat-message')).toContainText('finished Module 2, session 1,');
        // Each of these leaves an unfinished sitting of its own, which must not matter here.
        expect(await startsOrRefused(page, url('module_1'))).toBe('starts');
        expect(await startsOrRefused(page, url('module_2_without_dynamometer', { session: 2 }))).toBe('starts');
        expect(await startsOrRefused(page, url('module_2_without_dynamometer', { participant: 'simulate_other' }))).toBe('starts');
    });
});
