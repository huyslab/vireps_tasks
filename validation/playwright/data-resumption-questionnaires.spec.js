import { expect, test } from '@playwright/test';
import {
    backdateLastAlive,
    contentOf,
    count,
    expectNoRepeats,
    expectOneSitting,
    interrupt,
    prepare,
    resume
} from './support/resumption.js';

/**
 * Resuming the Questionnaires module after an interruption (docs/connectivity-robustness-plan.md,
 * phase C; decision 2). Each questionnaire is a block, or a "set" on screen:
 *
 *   - interrupted partway, its remaining items are skipped and logged, and the next one
 *     follows whatever the gap; in the last, the task ends there;
 *   - interrupted on its opening instructions it still runs, and on its completion screen
 *     nothing is cut short;
 *   - interrupted again as it starts up, before the questions come up, it still carries on;
 *   - an answer corrected before the interruption stays corrected in the rebuilt data.
 *
 * The module's elements are: 0 start, 1 the questionnaires, 2 end. Its sets are STAI (20
 * items), ARI (7), BIS (30) and STAXI-2 (57).
 */

const QUESTIONNAIRES = '/experiment.html?participant_id=simulate_resume&session_number=1&module=questionnaires';
const ITEMS = { STAI: 20, ARI: 7, BIS: 30, STAXI2: 57 };

/** How many different items of each questionnaire were answered. */
const answered = (rows) => Object.fromEntries(Object.keys(ITEMS).map((key) => [
    key,
    new Set(rows.filter((row) => row.trialphase === key).map((row) => row.item_id)).size
]));
const skipsOf = (final, what) => final.resumption_log.skips.filter((skip) => skip.what === what);

/** Checks what every resumed run shares: one sitting, and no item asked twice. */
function expectSound(result, recordId) {
    expectOneSitting(result, recordId);
    for (const key of Object.keys(ITEMS)) expectNoRepeats(result.rows, key, (row) => row.item_id);
}

test.describe('resuming the Questionnaires module', () => {
    test.setTimeout(4 * 60 * 1000);

    test('interrupted partway through set 2, it carries on at set 3 whatever the gap', async ({ context }) => {
        // The page dies while the fourth ARI item is on screen, unanswered.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'ARI' && count('ARI') === 3;` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        await backdateLastAlive(context, recordId, 10 * 60 * 1000);
        const result = await resume(context, relay, 'during the questions. Tap Resume: the questions carry on from set 3.', QUESTIONNAIRES);
        const { rows, final, countdown } = result;

        expectSound(result, recordId);
        expect(countdown).toBe('');
        expect(answered(rows)).toEqual({ ...ITEMS, ARI: 3 });
        expect(count(rows, { trialphase: 'resume_reminder', module_element: 1 })).toBe(1);
        expect(skipsOf(final, 'rest_of_block')).toEqual([
            expect.objectContaining({ module_element: 1, block: 2, reason: 'interrupted' })
        ]);
        // The item seen but not answered is named.
        expect(skipsOf(final, 'trial_in_progress')).toEqual([
            expect.objectContaining({ trial: expect.objectContaining({ questionnaire_number: 2, trialphase: 'ARI', item_id: 'ari_angry_pervasive' }) })
        ]);
    });

    test('interrupted on set 2\'s opening instructions, it runs set 2 in full', async ({ context }) => {
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'ARI_instructions';` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        const result = await resume(context, relay, 'the questions carry on from set 2.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual(ITEMS);
        expect(skipsOf(result.final, 'rest_of_block')).toEqual([]);
    });

    test('interrupted on set 1\'s completion screen, it carries on at set 2 with nothing cut short', async ({ context }) => {
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'STAI_complete';` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        const result = await resume(context, relay, 'the questions carry on from set 2.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual(ITEMS);
        expect(skipsOf(result.final, 'rest_of_block')).toEqual([]);
    });

    test('interrupted on the first instructions, it starts again', async ({ context }) => {
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'STAI_instructions';` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        const result = await resume(context, relay, 'the questions start again from their first page.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual(ITEMS);
        expect(result.final.resumption_log.skips).toEqual([]);
    });

    test('interrupted again before the questions came back up, it still carries on at set 2', async ({ context }) => {
        // The resumed page dies after its first row, a startup screen outside any element.
        const relay = await prepare(context, `return location.search.includes('later') || (row.trialphase === 'STAI' && count('STAI') === 3);`);
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        await interrupt(context, QUESTIONNAIRES, { resuming: true });
        const result = await resume(context, relay, 'the questions carry on from set 2.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual({ ...ITEMS, STAI: 3 });
        // The rest of set 1 is logged once, by the segment that skipped it.
        expect(skipsOf(result.final, 'rest_of_block')).toEqual([
            expect.objectContaining({ module_element: 1, block: 1, segment: 2 })
        ]);
    });

    test('interrupted partway through the last set, the rest is skipped and the module ends', async ({ context }) => {
        // The page dies while the fourth STAXI-2 item is on screen, unanswered.
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'STAXI2' && count('STAXI2') === 3;` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        const result = await resume(context, relay, 'the rest of the questions are skipped, and the session goes on with the end screen.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual({ ...ITEMS, STAXI2: 3 });
        // The item seen but not answered is named, as when the task carries on.
        const fourth = await result.page.evaluate(async () => (await import('/tasks/self-report/questionnaires.js')).Questionnaires.STAXI2.items[3].id);
        expect(skipsOf(result.final, 'trial_in_progress')).toEqual([
            expect.objectContaining({ module_element: 1, trial: expect.objectContaining({ questionnaire_number: 4, item_id: fourth }) })
        ]);
        expect(skipsOf(result.final, 'rest_of_element')).toEqual([
            expect.objectContaining({ module_element: 1, reason: 'last_block_interrupted' })
        ]);
        // Logged as any other interrupted questionnaire is.
        expect(skipsOf(result.final, 'rest_of_block')).toEqual([
            expect.objectContaining({ module_element: 1, block: 4, reason: 'interrupted' })
        ]);
    });

    test('interrupted on the last completion screen, the questions count as done', async ({ context }) => {
        const relay = await prepare(context, { hold: `return trial.data?.trialphase === 'STAXI2_complete';` });
        const { recordId } = await interrupt(context, QUESTIONNAIRES);
        const result = await resume(context, relay, 'the questions had already finished their last set, so the session goes on with the end screen.', QUESTIONNAIRES);

        expectSound(result, recordId);
        expect(answered(result.rows)).toEqual(ITEMS);
        expect(skipsOf(result.final, 'rest_of_element')).toEqual([
            expect.objectContaining({ module_element: 1, reason: 'last_block_finished' })
        ]);
        expect(skipsOf(result.final, 'rest_of_block')).toEqual([]);
    });

    test('answers corrected before a crash stay corrected, saved already or not', async ({ context }) => {
        // Answered by hand: the simulation never steps back. The code is the last of the range.
        const relay = await prepare(context, {});
        const url = '/experiment.html?participant_id=K2A64K&session_number=1&module=questionnaires';
        const page = await context.newPage();
        // A crash or a power-off: the page never learns it is closing, so it saves nothing then.
        await page.addInitScript(() => {
            for (const type of ['visibilitychange', 'pagehide']) {
                window.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
            }
        });
        await page.goto(url);
        const prompt = page.locator('.srq-prompt');
        await expect(async () => {
            if (await page.locator('.srq-screen').count() === 0) {
                await page.getByRole('button', { name: /continue|next|start|begin/i }).first().click({ timeout: 1000 });
            }
            await expect(page.locator('.srq-screen')).toBeVisible({ timeout: 1000 });
        }).toPass({ timeout: 20000 });
        await page.locator('.srq-btn-primary').click();
        const answer = async (text, option) => {
            await expect(prompt).toHaveText(text);
            await page.locator('.srq-option').nth(option).click();
        };
        const back = async (from) => {
            await expect(prompt).toHaveText(from);
            await page.locator('.srq-btn-back').click();
        };
        await answer('I feel calm', 0);
        await answer('I feel secure', 0);
        await answer('I feel tense', 0);
        await answer('I feel strained', 0);
        // The fifth answer saves a snapshot. The sixth is only journalled when it is corrected;
        // the fourth is in that snapshot when it is, a few steps back.
        await answer('I feel at ease', 0);
        await answer('I feel upset', 0);
        await back('I am presently worrying over possible misfortunes');
        await answer('I feel upset', 3);
        await back('I am presently worrying over possible misfortunes');
        await back('I feel upset');
        await back('I feel at ease');
        await answer('I feel strained', 2);
        await expect(prompt).toHaveText('I feel at ease');
        const answers = (rows) => rows
            .filter((row) => row.item_id && row.navigation === 'forward')
            .map((row) => [row.trial_index, row.item_id, row.response, row.superseded === true]);
        const inMemory = answers(await page.evaluate(() => jsPsych.data.get().values()));
        expect(inMemory.filter(([, , , superseded]) => superseded).map(([, item]) => item)).toEqual(['stai_strained', 'stai_upset']);
        const lastIndex = inMemory.at(-1)[0];
        await expect.poll(() => page.evaluate(async (index) => {
            const journal = await import('/core/utils/sitting-journal.js');
            const [sitting] = await journal.listSittings();
            return (await journal.readJournal(sitting.record_id)).trials.some((row) => row.trial_index === index);
        }, lastIndex)).toBe(true);
        await page.close();

        const second = await context.newPage();
        await second.goto(url);
        await expect(second.locator('#resume-message')).toContainText('the questions carry on from set 2.');
        await second.getByRole('button', { name: 'Resume' }).click();
        await expect(second.locator('.instructions, .srq-screen').first()).toBeVisible();
        // In memory again, and in what was uploaded for the interrupted sitting.
        expect(answers(await second.evaluate(() => jsPsych.data.get().values()))).toEqual(inMemory);
        await expect.poll(() => {
            const recovered = relay.received.map(contentOf).filter((content) => content.recovery);
            return recovered.length > 0 ? answers(recovered.at(-1).rows) : null;
        }, { timeout: 30000 }).toEqual(inMemory);
    });
});
