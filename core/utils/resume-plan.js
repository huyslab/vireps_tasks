/**
 * Where a module interrupted mid-sitting carries on (docs/connectivity-robustness-plan.md,
 * phase C). Pure: no browser APIs, so the rules are unit-tested with node --test.
 *
 * The ground rules decide everything here:
 *   1. A trial that produced data, or started and was cut off, is never shown again.
 *   2. A multi-block task carries on at the start of the next block.
 *   3. A single-block task carries on at the next trial if the session is back within
 *      30 s, measured from its last sign of life to the staff's Resume tap; otherwise the
 *      rest of the task is skipped.
 * Instruction pages collect no responses, so an element interrupted on them starts again
 * from its first page. Practice and quizzes are never re-run: a task interrupted inside
 * them carries on at its first main block, after a reminder screen.
 *
 * Each task says how its own trials map onto those rules with a resume contract (see
 * api/task-registry.js): a `plan` function, given the element's rows, returns one of
 *   { action: 'restart' }                     - nothing but instructions yet
 *   { action: 'continue', from, cutOff? }     - build the element with settings.resume_from;
 *                                               cutOff is the trial skipped because the
 *                                               interruption cut it off
 *   { action: 'skip', reason, cutOff? }       - the rest of the element is skipped
 *   { action: 'complete', reason, cutOff? }   - the element's work is done (a calibration
 *                                               stored its value): what is left of it is
 *                                               not shown, and it counts as completed
 *
 * A trial cut off in one segment never produced a row, so the resumption log keeps it
 * (module-run.js, what: 'trial_in_progress'), and every later plan counts it as done.
 */

export const RESUME_GAP_MS = 30 * 1000;

/** How a module element ended. Ratings run only after an element that COMPLETED. */
export const OUTCOME = Object.freeze({
    COMPLETED: 'completed',
    CUT_SHORT: 'cut_short',
    SKIPPED: 'skipped'
});

/**
 * The trial that had started but not finished when the page stopped, if any.
 * @param {Array<Object>} rows - The sitting's rows.
 * @param {Object|null} started - The journal's record of the last trial to start:
 *   { index, module_element, ...its data fields }.
 */
export function trialInProgress(rows, started) {
    if (!started || !Number.isInteger(started.index)) return null;
    const lastFinished = rows.reduce((max, row) => Math.max(max, row.trial_index ?? -1), -1);
    return started.index > lastFinished ? started : null;
}

/**
 * Plans the rest of a module.
 * @param {Object} input
 * @param {Array<Object>} input.elements - The module's elements (api/module-registry.js).
 * @param {(element: Object) => Object|null} input.contractOf - The element's task resume
 *   contract, or null.
 * @param {Array<Object>} input.rows - Every trial row of the sitting so far.
 * @param {Object} input.progress - What the journal recorded: { outcomes: {index: outcome},
 *   element: index of the element running (started, not finished) or null, unit: the block
 *   running inside it or null, trial: the last trial to start or null, log: the
 *   resumption log so far }.
 * @param {number} input.gapMs - From the last sign of life to the Resume tap.
 * @returns {{ interrupted: number|null, elements: Array<{action: string, from?: Object,
 *   reason?: string, outcome?: string}> }} One entry per element:
 *   done (it ended earlier; outcome says how), run (not reached yet), restart, continue,
 *   skip or complete (the interrupted element).
 */
export function planResume({ elements, contractOf, rows, progress, gapMs }) {
    const outcomes = progress?.outcomes ?? {};
    const running = Number.isInteger(progress?.element) && !(progress.element in outcomes)
        ? progress.element
        : null;
    const inProgress = trialInProgress(rows, progress?.trial ?? null);

    const plan = elements.map((element, index) => {
        if (index in outcomes) return { action: 'done', outcome: outcomes[index] };
        if (running === null || index > running) return { action: 'run' };
        if (index < running) {
            // Every element before the running one ended, so it has an outcome; one without
            // is not run again, since it may have shown trials.
            return { action: 'skip', reason: 'not_recorded' };
        }
        return planElement(element, {
            contract: contractOf(element),
            rows: rows.filter((row) => row.module_element === index),
            inProgress: inProgress?.module_element === index ? inProgress : null,
            skipped: skippedTrials(progress?.log, index),
            unit: progress?.unit ?? null,
            gapMs
        });
    });
    return { interrupted: running, elements: plan };
}

/** The trials of element `index` that earlier segments skipped because they were cut off. */
function skippedTrials(log, index) {
    return (log?.skips ?? [])
        .filter((skip) => skip.module_element === index && skip.what === 'trial_in_progress' && skip.trial)
        .map((skip) => skip.trial);
}

function planElement(element, { contract, rows, inProgress, skipped, unit, gapMs }) {
    // Instruction and bonus screens collect no responses: shown again from the first page.
    if (element.type !== 'task') return { action: 'restart' };
    if (!contract) return { action: 'skip', reason: 'not_resumable' };
    const decision = contract.plan({ rows, inProgress, skipped, unit, gapMs, config: element.config ?? {} });
    if (!['restart', 'continue', 'skip', 'complete'].includes(decision?.action)) {
        throw new Error(`Resume plan for ${element.name} returned no action`);
    }
    return decision;
}

/**
 * The rule for a single-block task: carry on after the last finished trial within 30 s,
 * otherwise skip the rest. A task with no main trial begun yet starts again from its first
 * page.
 * @param {Object} input
 * @param {Array<Object>} [input.skipped] - Trials earlier segments skipped as cut off. Only
 *   main trials count: one cut off on an instruction page leaves the task to start again.
 * @param {(row: Object) => boolean} input.isMain - Whether a row (or the trial in
 *   progress) is one of the task's main trials.
 * @param {(finished: Array<Object>, cutOff: Object|null, skipped: Array<Object>) => Object}
 *   input.from - Where to carry on: given the finished main trials, the main trial cut off
 *   now, if any, and those cut off earlier.
 */
export function singleUnitPlan({ rows, inProgress, skipped = [], gapMs, isMain, from }) {
    const finished = rows.filter(isMain);
    const cutOff = inProgress && isMain(inProgress) ? inProgress : null;
    const earlier = skipped.filter(isMain);
    if (finished.length === 0 && !cutOff && earlier.length === 0) return { action: 'restart' };
    const named = cutOff ? { cutOff } : {};
    if (gapMs > RESUME_GAP_MS) return { action: 'skip', reason: 'gap_over_30s', ...named };
    return { action: 'continue', from: from(finished, cutOff, earlier), ...named };
}

/**
 * For a single-block task whose main trials run in a fixed order, each carrying its place
 * in it: the furthest place reached, finished or cut off (now or in an earlier segment).
 * Use it in singleUnitPlan's `from`, to carry on at the place after it.
 * @param {string} field - The data field holding a trial's place.
 * @returns {(finished: Array<Object>, cutOff: Object|null, earlier: Array<Object>) => number|null}
 */
export function furthestReached(field) {
    return (finished, cutOff, earlier) => {
        const reached = [...finished, ...earlier, ...(cutOff ? [cutOff] : [])]
            .map((row) => row[field])
            .filter(Number.isInteger);
        return reached.length > 0 ? Math.max(...reached) : null;
    };
}

/**
 * The rule for a multi-block task: carry on at the start of the block after the last one
 * begun, whatever the gap. A task interrupted in practice or a quiz carries on at its first
 * block; one interrupted on instruction pages starts again.
 *
 * Interrupted inside a block, the rest of it is skipped (`blockCutShort` names it, for the
 * log), and inside the last block the task ends there. A block whose trials were over (on
 * the summary screen after them, say) is not cut short, and the last one leaves the task
 * done. Tasks under this rule report their blocks (unitStarted, and unitFinished as a
 * block's trials end, in module-run.js): the last block begun is unfinished only while it
 * is still the running unit.
 *
 * A block has begun once its first main trial has started, and practice once a practice or
 * quiz trial has: a row, the trial cut off now, or one cut off in an earlier segment. The
 * screens before them (the instruction pages, a block's reminder or prompts) show none of
 * the block's stimuli, so an interruption on them leaves the block to come.
 * @param {Object} input
 * @param {Array<Object>} [input.skipped] - Trials earlier segments skipped as cut off.
 * @param {Object|null} [input.unit] - The unit running when the page stopped.
 * @param {number} input.blockCount
 * @param {(row: Object) => number|null} input.blockOf - The main-task block of a row, or null.
 * @param {(row: Object) => boolean} input.isPreparation - Practice and quiz rows.
 */
export function blockUnitPlan({ rows, inProgress, skipped = [], unit = null, blockCount, blockOf, isPreparation }) {
    const counts = (row) => Number.isInteger(blockOf(row)) || isPreparation(row);
    const cutOff = inProgress && counts(inProgress) ? inProgress : null;
    const seen = [...rows, ...skipped, ...(cutOff ? [cutOff] : [])];
    const named = cutOff ? { cutOff } : {};
    const carryOn = (from, more = {}) => ({ action: 'continue', from, ...more, ...named });
    const begun = seen.map(blockOf).filter(Number.isInteger);
    if (begun.length > 0) {
        const last = Math.max(...begun);
        const finished = !(unit?.kind === 'block' && unit.block === last);
        if (last >= blockCount) {
            return finished
                ? { action: 'complete', reason: 'last_block_finished', ...named }
                : { action: 'skip', reason: 'last_block_interrupted', ...named };
        }
        return carryOn({ block: last + 1 }, finished ? {} : { blockCutShort: last });
    }
    if (seen.some(isPreparation)) return carryOn({ block: 1 });
    return { action: 'restart' };
}

/**
 * The element a rating element rates: the last task before it with the rated name. Its
 * ratings are asked only if that task ran to its end.
 * @param {Array<Object>} elements
 * @param {number} index
 * @returns {number|null}
 */
export function ratedElementOf(elements, index) {
    const element = elements[index];
    if (element?.name !== 'acceptability_judgment') return null;
    const rated = element.config?.task_name;
    for (let i = index - 1; i >= 0; i--) {
        if (elements[i].type === 'task' && elements[i].name === rated) return i;
    }
    return null;
}

/**
 * The elements an element needs to have run to their end before it runs: the task a
 * rating element rates (decision 5), and each task its `requires` names, the last one
 * before it with that name (api/module-registry.js). After an interruption cuts one of
 * them short or skips it, the element is skipped too.
 * @param {Array<Object>} elements
 * @param {number} index
 * @returns {Array<number>}
 */
export function prerequisitesOf(elements, index) {
    const found = new Set();
    const rated = ratedElementOf(elements, index);
    if (rated !== null) found.add(rated);
    for (const name of elements[index]?.requires ?? []) {
        for (let i = index - 1; i >= 0; i--) {
            if (elements[i].type === 'task' && elements[i].name === name) {
                found.add(i);
                break;
            }
        }
    }
    return [...found].sort((a, b) => a - b);
}

/**
 * Whether element `index` will run, as far as a resume plan can tell: it is still to come,
 * and each element it needs ended (or, if still to come or carried on, may end) having run
 * to its end.
 * @param {Array<Object>} elements
 * @param {Array<Object>} decisions - planResume's elements.
 * @param {number} index
 */
export function willRunAfterResume(elements, decisions, index) {
    if (decisions[index]?.action !== 'run') return false;
    return prerequisitesOf(elements, index).every((needed) => {
        const decision = decisions[needed];
        if (decision.action === 'done') return decision.outcome === OUTCOME.COMPLETED;
        if (decision.action === 'run') return willRunAfterResume(elements, decisions, needed);
        return decision.action !== 'skip';
    });
}

/**
 * A stable fingerprint of a timeline's trial structure: its nesting, plugin names and
 * timeline variables. A rebuilt element with another fingerprint would run a different
 * sequence, so it is not resumed (plan, C4). Functions are left out: they are code, which
 * the app version covers.
 * @param {*} timeline - A timeline description, or an array of them.
 * @returns {string} 8 hex digits.
 */
export function structureFingerprint(timeline) {
    const seen = new WeakSet();
    const describe = (node) => {
        if (Array.isArray(node)) return `[${node.map(describe).join(',')}]`;
        if (!node || typeof node !== 'object') return '';
        if (seen.has(node)) return '<repeat>';
        seen.add(node);
        const parts = [];
        const plugin = node.type?.info?.name;
        if (plugin) parts.push(`type=${plugin}`);
        if (node.timeline_variables) parts.push(`vars=${stableJson(node.timeline_variables)}`);
        if (node.timeline) parts.push(`timeline=${describe(node.timeline)}`);
        return `{${parts.join(';')}}`;
    };
    return fnv1a(describe(timeline));
}

function stableJson(value) {
    return JSON.stringify(value, (key, inner) => {
        if (typeof inner === 'function') return undefined;
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
            return Object.fromEntries(Object.keys(inner).sort().map((name) => [name, inner[name]]));
        }
        return inner;
    });
}

function fnv1a(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}
