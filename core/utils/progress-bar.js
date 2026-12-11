// A thin progress bar near the bottom of the screen during a task's main trials,
// labelled "Progress" on the left and "Done" on the right. It lives on <body>, outside
// the jsPsych display element, so it stays put while each trial clears and redraws the
// screen instead of flickering between trials.
// Styles: .rlm-task-progress in core/styles/theme.css.
//
// Lifecycle: showTaskProgress() at the start of each main trial, updateTaskProgress()
// when a trial finishes, completeTaskProgress() when the task's blocks finish.
// removeTaskProgress() takes it down at once (e.g. when a demo skips the task).

const PROGRESS_ID = 'rlm-task-progress';

// How long the full bar stays up after the last trial, so the participant sees the
// task reach "Done" rather than the bar vanishing one trial short of the end.
const COMPLETE_HOLD_MS = 500;

let removalTimer = null;

function cancelPendingRemoval() {
    clearTimeout(removalTimer);
    removalTimer = null;
}

function render(bar, done, total) {
    const clamped = Math.min(Math.max(done, 0), total);
    const percent = total > 0 ? (clamped / total) * 100 : 0;
    bar.querySelector('.rlm-task-progress-fill').style.width = `${percent}%`;
    // Trial counts rather than a rounded percentage, so the accessible value only
    // reaches the maximum once the last trial is actually done.
    bar.setAttribute('aria-valuenow', String(clamped));
    bar.setAttribute('aria-valuemax', String(total));
    bar.setAttribute('aria-valuetext', `${clamped} of ${total} done`);
}

/**
 * Shows the progress bar (creating it if needed) and sets how full it is.
 * Call at the start of each main trial.
 *
 * @param {number} done - trials completed so far
 * @param {number} total - trials in the task
 */
export function showTaskProgress(done, total) {
    cancelPendingRemoval();
    let bar = document.getElementById(PROGRESS_ID);
    if (!bar) {
        bar = document.createElement('div');
        bar.id = PROGRESS_ID;
        bar.className = 'rlm-task-progress';
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', 'Progress through this game');
        bar.setAttribute('aria-valuemin', '0');
        bar.innerHTML =
            '<span aria-hidden="true">Progress</span>' +
            '<div class="rlm-task-progress-track"><div class="rlm-task-progress-fill"></div></div>' +
            '<span aria-hidden="true">Done</span>';
        document.body.appendChild(bar);
    }
    render(bar, done, total);
}

/**
 * Updates the bar if it is showing; never creates it. Call when a trial finishes:
 * a trial that is cut short (e.g. by a demo skip, which removes the bar first) must
 * not bring the bar back.
 *
 * @param {number} done - trials completed so far
 * @param {number} total - trials in the task
 */
export function updateTaskProgress(done, total) {
    const bar = document.getElementById(PROGRESS_ID);
    if (bar && removalTimer === null) render(bar, done, total);
}

/**
 * Fills the bar, holds it briefly so the full state is seen, then removes it.
 * Call when the task's main blocks finish.
 */
export function completeTaskProgress() {
    const bar = document.getElementById(PROGRESS_ID);
    if (!bar || removalTimer !== null) return;
    const total = Number(bar.getAttribute('aria-valuemax'));
    render(bar, total, total);
    removalTimer = setTimeout(removeTaskProgress, COMPLETE_HOLD_MS);
}

/** Removes the progress bar at once, if it is showing. */
export function removeTaskProgress() {
    cancelPendingRemoval();
    document.getElementById(PROGRESS_ID)?.remove();
}
