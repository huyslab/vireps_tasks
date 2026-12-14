import { readQueuedRecord } from './data-queue.js';
import { finalSave } from './data-handling.js';
import { createREDCapRecordId } from './participant-id.js';

/**
 * The staff line under the end-of-module message (docs/connectivity-robustness-plan.md,
 * B7): whether the module's data is saved on this device and whether it has reached REDCap,
 * so a tablet is not handed on or put away offline with the module still waiting to upload.
 *
 * "Uploaded" means the outbox no longer holds the record: REDCap confirmed the newest
 * snapshot, which for a finished module is the final one.
 */

const POLL_MS = 2000;

const MESSAGES = {
    saving: ['Saving on this device…', 'waiting'],
    notSaved: ['Not saved on this device. See the warning at the top of the screen.', 'problem'],
    waiting: ['Saved on this device ✓ · Not uploaded yet. Keep the app open on Wi-Fi, '
        + 'or open it again on Wi-Fi later: the upload continues by itself.', 'waiting'],
    uploaded: ['Saved on this device ✓ · Uploaded ✓', 'ok'],
    unknown: ['Saved on this device ✓ · Upload status unknown: the upload queue could not be read.', 'problem']
};

function show(element, key) {
    const [text, tone] = MESSAGES[key];
    element.textContent = text;
    element.dataset.tone = tone;
}

/**
 * Fills `element` with the module's save and upload status, and keeps it current until the
 * upload is confirmed. Removes it for a session that keeps no data (a demo on an unapproved
 * device, a development host) or that never started a final save.
 * @param {HTMLElement} element
 * @param {Object} [options]
 * @param {Promise<{stored: boolean}>|null} [options.save] - The final save; endExperiment's by default.
 * @param {string} [options.recordId] - The sitting's REDCap record; the running sitting's by default.
 * @returns {Promise<void>} Resolves once the status is final (uploaded, unknown, or not kept).
 */
async function showUploadStatus(element, {
    save = finalSave(),
    recordId = createREDCapRecordIdOrNull()
} = {}) {
    if (!save || !recordId) {
        element.remove();
        return;
    }
    show(element, 'saving');
    let outcome;
    try {
        outcome = await save;
    } catch (error) {
        show(element, 'notSaved');
        return;
    }
    if (!outcome?.stored) {
        element.remove();
        return;
    }

    for (;;) {
        let queued;
        try {
            queued = await readQueuedRecord(recordId);
        } catch (error) {
            show(element, 'unknown');
            return;
        }
        if (!queued) {
            show(element, 'uploaded');
            return;
        }
        show(element, 'waiting');
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

function createREDCapRecordIdOrNull() {
    try {
        return createREDCapRecordId(window.participantID, window.module_start_time);
    } catch (error) {
        return null;
    }
}

export { showUploadStatus };
