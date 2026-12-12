import { expect, test } from '@playwright/test';

/**
 * The launcher's "This device" panel tells staff whether earlier sessions have reached
 * REDCap. "None waiting" is a promise that nothing is left on the tablet, so it may only
 * be shown when the upload queue was actually read: an unreadable queue may well hold
 * unsent sessions.
 */
test('an unreadable upload queue is reported as unknown, never as nothing waiting', async ({ page }) => {
    await page.addInitScript(() => {
        IDBObjectStore.prototype.count = function count() {
            throw new DOMException('Simulated read failure', 'UnknownError');
        };
    });
    await page.goto('/index.html');
    const unsent = page.locator('#unsentDataStatus');
    await expect(unsent).toContainText('Unknown');
    await expect(unsent).toContainText('could not be read');
    await expect(unsent).not.toContainText('None');
    await expect(unsent).toHaveAttribute('data-tone', 'problem');
});

test('a readable, empty upload queue is reported as nothing waiting', async ({ page }) => {
    await page.goto('/index.html');
    const unsent = page.locator('#unsentDataStatus');
    await expect(unsent).toContainText('None');
    await expect(unsent).toHaveAttribute('data-tone', 'ok');
});
