import { preventRefresh} from "./participation-validation.js"
import { submitRecord } from "./data-queue.js"
import { createREDCapRecordId } from "./participant-id.js"
import { buildRedcapPayload } from "./redcap-record.js"
import { recordSnapshot } from "./sitting-journal.js"
import { resumptionLog } from "./module-run.js"
import { stopScreenWakeLock } from "./wake-lock.js"

let finalSaveGeneration = 0;
// The newest final save (endExperiment), for the end screen's upload status.
let latestFinalSave = null;
let snapshotsWhenHiddenStarted = false;

/**
 * Data handling utilities
 * Saves the session's data: checkpoints, snapshots and the module's final save
 */

/**
 * Saves a snapshot at a checkpoint: a task or block starting, or a task ending.
 * @param {string} state - The checkpoint's name, for the console
 */
function updateState(state) {
    console.log(state);
    // Deliberately not awaited - the caller is a jsPsych callback and delivery is the
    // outbox's job either way. The catch is only here so a failed save is not an unhandled
    // rejection: staff are told about it by the storage-failure notice data-queue.js raises,
    // which is visible whether or not anyone awaits this.
    saveDataREDCap().catch(() => {});
}

/**
 * Saves experimental data to REDCap via the AWS Lambda endpoint by writing a cumulative
 * snapshot to the local outbox (see data-queue.js). Delivery is the outbox's job and is
 * retried until REDCap confirms receipt, so a dropped connection never costs data. A session
 * that must not keep data at all stores nothing instead (see isCollectionSuppressed).
 *
 * Async so a malformed participant ID surfaces as a rejected promise rather than a
 * synchronous throw at the call site.
 * @returns {Promise<{stored: boolean, version: number|null}>} Resolves once the snapshot is
 *   durably stored, or immediately with stored:false for a session that must not keep data
 *   (a development host, or a device confirmed unapproved).
 */
async function saveDataREDCap() {

    // Trial rows without the stimulus HTML, to keep the payload small. jsPsych hands back
    // its live collections, so everything about them is read here, before any await:
    // trials that finish while the snapshot is being stored must not count as in it.
    const trials = jsPsych.data.get();
    const jspsych_data = trials.ignore('stimulus').json();
    const last_trial_index = trials.last(1).values()[0]?.trial_index ?? -1;

    // Interaction data (focus changes, fullscreen exits).
    const interactions = jsPsych.data.getInteractionData();
    const interaction_count = interactions.count();

    // Device info (set once by logDeviceInfo) is sent as its own field rather than
    // repeated on every trial via addProperties.
    const content = {
        interaction_data: interactions.json(),
        jspsych_data,
        device_info: window.deviceInfo || null
    };
    // How the module run went, for analysis (module-run.js): only module runs have one.
    const log = resumptionLog();
    if (log.segments.length > 0) content.resumption_log = JSON.parse(JSON.stringify(log));

    const record_id = createREDCapRecordId(window.participantID, window.module_start_time);

    // Only endExperiment arms the completion marker. Checkpoints, breaks, and interrupted
    // modules must never request a completion email. Keep it on later snapshots too, so
    // replacing an offline final snapshot cannot lose the request.
    const final = finalSaveGeneration > 0;
    const payload = buildRedcapPayload(currentSitting(record_id), content, final);

    console.log("Saving REDCap snapshot:", record_id);

    const outcome = await submitRecord(record_id, payload, { completed: final });
    // The journal keeps this snapshot after the outbox has sent and deleted it, so a page
    // that closes later can still be rebuilt from it (sitting-journal.js). Written after
    // the outbox, so the snapshot's safety never depends on the journal, and tagged with
    // the outbox's version: if this write fails, the journal's copy is older than what the
    // outbox accepted, and recovery then never rebuilds from it.
    if (outcome.stored) {
        await recordSnapshot(record_id, {
            ...content,
            last_trial_index,
            interaction_count,
            version: outcome.version
        }, final);
    }
    return outcome;
}

/**
 * Who and what the running sitting is, as its REDCap record names them.
 * @param {string} record_id
 */
function currentSitting(record_id) {
    return {
        record_id,
        participant_id: window.participantID,
        sitting_start_time: window.module_start_time,
        session: window.session,
        module: window.module,
        clinician_email: window.clinicianEmail || undefined
    };
}

/**
 * Takes a snapshot when the page is hidden: a screen lock, a switch to another app, or the
 * page closing. On Android this is the last moment a page can rely on running, and the
 * snapshot starts uploading at once. One snapshot per hide (pagehide usually follows
 * visibilitychange), and none after the module's final save. Every finished trial is in
 * the sitting journal already; this gets it on its way to REDCap. Started once, by
 * enterExperiment.
 */
function startSnapshotsWhenHidden() {
    if (snapshotsWhenHiddenStarted) return;
    snapshotsWhenHiddenStarted = true;
    let takenForThisHide = false;
    const snapshot = () => {
        if (takenForThisHide || finalSaveGeneration > 0 || !window.module_start_time) return;
        takenForThisHide = true;
        saveDataREDCap().catch(() => {});
    };
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') snapshot();
        else takenForThisHide = false;
    });
    window.addEventListener('pagehide', snapshot);
}

/**
 * The module's final save, once endExperiment has started it: resolves like
 * saveDataREDCap(). Null before then, and on pages that never end a module.
 * @returns {Promise<{stored: boolean, version: number|null}>|null}
 */
function finalSave() {
    return latestFinalSave;
}

/**
 * Handles experiment completion and final data submission
 * Removes page refresh prevention and redirects participants appropriately
 */
function endExperiment() {

    // Print end experiment message
    console.log("Experiment finished. Saving final data...");

    // The final screen no longer needs to keep the tablet display awake.
    stopScreenWakeLock();

    // Some module timelines invoke endExperiment more than once near completion (for
    // example, on bonus finish and again on the final message). Re-arm the guard and only
    // let the newest final snapshot release it.
    const saveGeneration = ++finalSaveGeneration;
    window.addEventListener('beforeunload', preventRefresh);

    const persistence = saveDataREDCap();
    latestFinalSave = persistence;

    // The outbox is what makes leaving safe: once the final snapshot is durably stored it
    // will be delivered, so do not make the participant wait for the network. The guard
    // stays armed only if the snapshot could not be stored at all.
    persistence.then(() => {
        if (saveGeneration === finalSaveGeneration) {
            window.removeEventListener('beforeunload', preventRefresh);
        }
    }).catch(() => {
        // Already reported by data-queue.js's storage-failure notice, which staff can act
        // on; the unload guard stays armed so leaving the page still prompts.
    });

    return persistence;
}

// Export functions for use in other modules
export {
    updateState,
    saveDataREDCap,
    startSnapshotsWhenHidden,
    finalSave,
    endExperiment
};
