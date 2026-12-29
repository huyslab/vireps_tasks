import { hasSkipped, OUTCOME, RESUME_GAP_MS, skippedTrials, trialInProgress } from './resume-plan.js';
import { recordProgress } from './sitting-journal.js';

/**
 * The state of the module this page is running, kept for resumption
 * (docs/connectivity-robustness-plan.md, phase C):
 *
 *   - how each module element ended (OUTCOME), which ratings depend on;
 *   - the element and block running now, and the last trial to start, so a page that
 *     stops can be resumed at the right place;
 *   - the resumption log uploaded with the data (C7): segments, skips and long hides.
 *
 * Everything that resumption needs is written to the sitting journal as it changes
 * (recordProgress), alongside the heartbeat.
 */

const state = {
    segment: 1,
    outcomes: {},
    element: null,
    // The interrupted element of a resumed run, until it comes back up.
    pending: null,
    unit: null,
    trial: null,
    cutShort: new Set(),
    reminderFor: null,
    log: { segments: [], skips: [], hides: [] },
    elements: [],
    contracts: []
};

/**
 * What the journal keeps about the run (resume-plan.js reads it back as `progress`). A
 * resumed page that stops while starting up has no element running yet; it names the pending
 * one, so the next plan carries that on instead of running it from its start again.
 */
function moduleRunProgress() {
    return {
        segment: state.segment,
        outcomes: { ...state.outcomes },
        element: state.element ?? state.pending,
        unit: state.unit,
        trial: state.trial,
        task_started: taskStarted(),
        log: JSON.parse(JSON.stringify(state.log))
    };
}

/** Whether the run has reached a task, in any segment: before that, there is nothing to repeat. */
function taskStarted() {
    const reached = Object.keys(state.outcomes).filter((index) => state.outcomes[index] !== OUTCOME.SKIPPED);
    return [...reached, state.element, state.pending].some((index) => state.elements[index]?.type === 'task');
}

function persist() {
    recordProgress(moduleRunProgress());
}

/**
 * Starts the run: a fresh module, or a resumed one carrying what earlier segments did.
 * @param {Object} run
 * @param {Array<Object>} run.elements - The module's elements.
 * @param {Array<Object|null>} run.contracts - Each element's task resume contract.
 * @param {number} [run.segment] - 1 for a fresh sitting.
 * @param {Object} [run.outcomes] - Outcomes recorded by earlier segments.
 * @param {Object} [run.log] - The resumption log so far.
 */
function startModuleRun({ elements, contracts, segment = 1, outcomes = {}, log = null }) {
    state.elements = elements;
    state.contracts = contracts;
    state.segment = segment;
    state.outcomes = { ...outcomes };
    state.element = null;
    state.pending = null;
    state.unit = null;
    state.trial = null;
    state.cutShort = new Set();
    state.reminderFor = null;
    state.log = log
        ? { segments: [...(log.segments ?? [])], skips: [...(log.skips ?? [])], hides: [...(log.hides ?? [])] }
        : { segments: [], skips: [], hides: [] };
}

function moduleRunSegment() {
    return state.segment;
}

function elementStarted(index) {
    state.element = index;
    state.pending = null;
    state.unit = null;
    persist();
}

function elementFinished(index) {
    state.outcomes[index] = state.cutShort.has(index) ? OUTCOME.CUT_SHORT : OUTCOME.COMPLETED;
    if (state.element === index) {
        state.element = null;
        state.unit = null;
    }
    persist();
}

/** An element not run at all: a later one's plan skipped it, or what it rates did not end. */
function elementSkipped(index, reason) {
    if (state.outcomes[index]) return;
    state.outcomes[index] = OUTCOME.SKIPPED;
    logSkip({ module_element: index, task: state.elements[index]?.name ?? null, what: 'element', reason });
    persist();
}

/**
 * Applies a resume plan (resume-plan.js) to the run: the interrupted element, if skipped,
 * ended CUT_SHORT; if complete, it ended COMPLETED; if carried on, it opens with the
 * reminder screen. A block cut short is logged whether the task carries on after it or
 * ends there, and the trial the interruption cut off in every case, so it is on record and
 * later plans never show it either. What a long hide skipped is in the log already, and is
 * not logged twice. One still to come back up is pending until it does.
 * @param {{interrupted: number|null, elements: Array<Object>}} plan
 */
function applyResumePlan(plan) {
    const ended = { skip: OUTCOME.CUT_SHORT, complete: OUTCOME.COMPLETED };
    plan.elements.forEach((decision, index) => {
        const log = (details) => logSkip({
            module_element: index,
            task: state.elements[index]?.name ?? null,
            ...details
        });
        const logOnce = (skip, reason) => {
            if (!hasSkipped(state.log, { module_element: index, ...skip })) log({ ...skip, reason });
        };
        if (decision.action in ended && !state.outcomes[index]) {
            state.outcomes[index] = ended[decision.action];
            logOnce({ what: 'rest_of_element' }, decision.reason);
        }
        if (Number.isInteger(decision.blockCutShort)) {
            logOnce({ what: 'rest_of_block', block: decision.blockCutShort }, 'interrupted');
        }
        if (decision.action === 'restart' || decision.action === 'continue') state.pending = index;
        if (decision.action === 'continue') state.reminderFor = index;
        if (decision.cutOff) {
            log({ what: 'trial_in_progress', reason: 'cut_off_by_interruption', trial: decision.cutOff });
        }
    });
    persist();
}

/** Part of the running element is skipped (the rest of a block, say); it still runs on. */
function noteSkipped(index, details) {
    logSkip({ module_element: index, task: state.elements[index]?.name ?? null, ...details });
    persist();
}

/** The rest of the running element is skipped; it still ends, but as CUT_SHORT. */
function elementCutShort(index, details) {
    state.cutShort.add(index);
    logSkip({ module_element: index, task: state.elements[index]?.name ?? null, ...details });
    persist();
}

function outcomeOf(index) {
    return state.outcomes[index] ?? null;
}

/** A block (or a task's practice) started; a resumed task carries on after it. */
function unitStarted(unit) {
    state.unit = unit;
    persist();
}

function unitFinished() {
    state.unit = null;
    persist();
}

/**
 * The starting trial's data as its row will carry it: its own data fields and its
 * timelines', with timeline variables resolved. jsPsych hands on_trial_start a deep copy
 * of the trial, in which timeline variables are plain objects, so they are read from the
 * trial node instead. Parent timelines' fields win, as in jsPsych's own merge. Functions
 * are left unevaluated and nothing is cached, so the row itself is unaffected.
 * @param {Object} trialObject - What on_trial_start received.
 * @returns {Object} The fields that are strings, numbers, booleans or null.
 */
function startingTrialData(trialObject) {
    const node = window.jsPsych?.timeline?.getLatestNode?.();
    if (!node || node.trialObject !== trialObject) return {};
    const read = { evaluateFunctions: false, cacheResult: false };
    const data = {};
    for (let current = node; current; current = current.parent) {
        const own = current.getParameterValue?.('data', { ...read, recursive: false });
        if (!own || typeof own !== 'object') continue;
        for (const key of Object.keys(own)) {
            const value = current.getParameterValue(['data', key], read);
            if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) data[key] = value;
        }
    }
    return data;
}

/**
 * Notes the trial starting now (jsPsych's on_trial_start), so one cut off by the page
 * closing is never shown again. Its data fields identify it (block, trial, trialphase).
 * @param {Object} trialObject
 * @param {number} trialIndex - jsPsych's index of the trial starting.
 */
function trialStarted(trialObject, trialIndex) {
    state.trial = { ...startingTrialData(trialObject), index: trialIndex, module_element: state.element };
    persist();
}

function logSkip(entry) {
    state.log.skips.push({ segment: state.segment, at: new Date().toISOString(), ...entry });
}

/** Records the start of a segment in the resumption log. */
function logSegment(entry) {
    state.log.segments.push({ segment: state.segment, ...entry });
    persist();
}

function resumptionLog() {
    return state.log;
}

/** The next resumable unit of `index` opens with a reminder screen. */
function requestReminder(index) {
    state.reminderFor = index;
}

/** Whether a reminder is due before the unit starting now in element `index`; consumes it. */
function takeReminder(index) {
    if (state.reminderFor !== index) return false;
    state.reminderFor = null;
    return true;
}

/**
 * The participant's screen before a task carried on after an interruption: shown when a
 * reminder is due for element `index` (requestReminder, applyResumePlan).
 * @param {number} index
 * @param {{game: string|Function, reminder?: Function}} contract - The task's resume contract.
 * @param {Object} config - The element's configuration.
 */
function reminderTrial(index, contract, config) {
    const game = typeof contract.game === 'function' ? contract.game(config) : contract.game;
    return {
        timeline: [{
            type: jsPsychHtmlButtonResponse,
            css_classes: ['instructions'],
            stimulus: () => {
                const line = contract.reminder?.(config);
                return `<p><strong>Welcome back!</strong></p>
                    <p>Let's carry on with the ${game}.</p>
                    ${line ? `<p>${line}</p>` : ''}`;
            },
            choices: ['Continue'],
            data: { trialphase: 'resume_reminder' },
            simulation_options: { data: { response: 0 } }
        }],
        conditional_function: () => takeReminder(index)
    };
}

// jsPsych's TimelineNodeStatus.PAUSED (not exported by its build).
const TIMELINE_PAUSED = 2;
let hide = null;
let watchingHides = false;

/**
 * Watches for the page being hidden mid-task (a screen lock or an app switch). The page
 * keeps running, but nobody is looking, and timed tasks' timing does not hold.
 *
 * A timed task (its contract says `timed`) is paused the moment the page hides: the trial
 * running then finishes, and no further trial starts, so no block moves on or ends while
 * the page is hidden. Back within 30 s, the task carries on. After longer, it counts as an
 * interruption (decision 4) of the block that was running when the page hid: the task's
 * contract decides what is skipped (onLongHide) before the task goes on, and the
 * participant sees the reminder screen. In untimed tasks a hide over 30 s is only logged.
 * A timeline something else paused (demo navigation, tests) is left to whoever paused it.
 */
function watchLongHides() {
    if (watchingHides) return;
    watchingHides = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            if (hide) return;
            const index = state.element;
            const timed = index !== null && Boolean(state.contracts[index]?.timed);
            const paused = timed && window.jsPsych?.timeline?.status !== TIMELINE_PAUSED;
            if (paused) window.jsPsych.pauseExperiment();
            hide = { since: Date.now(), index, unit: state.unit, trial: state.trial, paused };
            return;
        }
        if (!hide) return;
        const { since, index, unit, trial, paused } = hide;
        hide = null;
        const hiddenMs = Date.now() - since;
        if (hiddenMs > RESUME_GAP_MS && index !== null) {
            const contract = state.contracts[index];
            const action = contract?.timed && typeof contract.onLongHide === 'function'
                ? contract.onLongHide({ unit, index, trial })
                : 'logged';
            state.log.hides.push({
                segment: state.segment,
                module_element: index,
                task: state.elements[index]?.name ?? null,
                hidden_ms: hiddenMs,
                unit,
                trial_index: trial?.index ?? null,
                action
            });
            persist();
        }
        if (paused) window.jsPsych.resumeExperiment();
    });
}

/**
 * What a long hide finds of element `index`: its rows, and the trial still running from when
 * the page hid, if it has not finished meanwhile.
 * @param {number} index
 * @param {Object|null} trial - The last trial to start before the page hid.
 * @returns {{rows: Array<Object>, running: Array<Object>}}
 */
function reachedIn(index, trial) {
    const all = window.jsPsych.data.get().values();
    const started = trial?.module_element === index ? trialInProgress(all, trial) : null;
    return { rows: all.filter((row) => row.module_element === index), running: started ? [started] : [] };
}

/**
 * The long-hide rule for a timed single-block task (decision 4), for its contract's
 * `onLongHide`: once its main trials have begun, a hide over 30 s skips the rest of it,
 * as a gap over 30 s would on resume. It is only logged when there is nothing to skip:
 * before the main trials (instructions, practice, the reminder of a resumed task), and
 * during or after the last of them, since the trial the page hid during always finishes.
 * @param {Object} options
 * @param {string} options.timelineName - The name of the timeline holding the main trials,
 *   aborted to skip the rest of them.
 * @param {Function} options.plan - The task's resume plan, which knows its main trials.
 * @returns {(hide: {index: number, trial: Object|null}) => string}
 */
function cutShortOnLongHide({ timelineName, plan }) {
    return ({ index, trial }) => {
        if (!window.jsPsych.timeline?.getActiveTimelineByName(timelineName)) return 'logged';
        const { rows, running } = reachedIn(index, trial);
        const { action } = plan({
            rows,
            inProgress: null,
            skipped: [...skippedTrials(state.log, index), ...running],
            gapMs: Infinity
        });
        if (action !== 'skip') return 'logged';
        elementCutShort(index, { what: 'rest_of_element', reason: 'hidden_over_30s' });
        window.jsPsych.abortTimelineByName(timelineName);
        return 'skipped_rest_of_game';
    };
}

export {
    cutShortOnLongHide,
    reachedIn,
    moduleRunProgress,
    applyResumePlan,
    noteSkipped,
    reminderTrial,
    startModuleRun,
    moduleRunSegment,
    elementStarted,
    elementFinished,
    elementSkipped,
    elementCutShort,
    outcomeOf,
    unitStarted,
    unitFinished,
    trialStarted,
    logSegment,
    resumptionLog,
    requestReminder,
    takeReminder,
    watchLongHides
};
