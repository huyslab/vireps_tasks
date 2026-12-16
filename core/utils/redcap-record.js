/**
 * The REDCap record a sitting is saved as. One shape for every snapshot: the live ones
 * saveDataREDCap() takes from jsPsych's memory, and the one the sitting journal rebuilds
 * for a sitting whose page closed unexpectedly (sitting-journal.js). Each snapshot carries
 * the whole sitting, because the relay replaces the record's data file on every import.
 *
 * Only fields that exist in the REDCap project may appear at the top level: REDCap rejects
 * an import naming an unknown field. Anything else goes inside `data`.
 */

/**
 * @param {Object} sitting
 * @param {string} sitting.record_id
 * @param {string} sitting.participant_id
 * @param {string} sitting.sitting_start_time
 * @param {string} sitting.session
 * @param {string} sitting.module
 * @param {string} [sitting.clinician_email]
 * @param {Object} content
 * @param {string} content.jspsych_data - JSON array of trial rows, without `stimulus`.
 * @param {string} content.interaction_data - JSON array of jsPsych interaction events.
 * @param {Object|null} content.device_info
 * @param {Object} [content.recovery] - Set only on a snapshot rebuilt by the journal.
 * @param {Object} [content.resumption_log] - Segments, skips and long hides of a module run
 *   (module-run.js): how an interrupted sitting carried on.
 * @param {boolean} [moduleCompleted] - Requests the completion email; see endExperiment().
 * @returns {string} The request body for the relay.
 */
function buildRedcapPayload(sitting, content, moduleCompleted = false) {
    const combined = {
        interaction_data: content.interaction_data,
        jspsych_data: content.jspsych_data,
        device_info: content.device_info || null,
        ...(content.recovery ? { recovery: content.recovery } : {}),
        ...(content.resumption_log ? { resumption_log: content.resumption_log } : {})
    };
    return JSON.stringify([{
        record_id: sitting.record_id,
        participant_id: sitting.participant_id,
        sitting_start_time: sitting.sitting_start_time,
        session: sitting.session,
        module: sitting.module,
        ...(sitting.clinician_email ? { clinician_email: sitting.clinician_email } : {}),
        ...(moduleCompleted ? { module_completed: true } : {}),
        data: JSON.stringify([combined])
    }]);
}

export { buildRedcapPayload };
