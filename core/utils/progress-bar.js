// A thin progress bar near the bottom of the screen during a task's main trials,
// labelled "Progress" on the left and "Done" on the right. It lives on <body>, outside
// the jsPsych display element, so it stays put while each trial clears and redraws the
// screen instead of flickering between trials.
// Styles: .rlm-task-progress in core/styles/theme.css.

const PROGRESS_ID = 'rlm-task-progress';

/**
 * Shows the progress line (creating it on first call) and sets how full it is.
 *
 * @param {number} done - trials completed so far
 * @param {number} total - trials in the task
 */
export function setTaskProgress(done, total) {
    let bar = document.getElementById(PROGRESS_ID);
    if (!bar) {
        bar = document.createElement('div');
        bar.id = PROGRESS_ID;
        bar.className = 'rlm-task-progress';
        bar.setAttribute('role', 'progressbar');
        bar.setAttribute('aria-label', 'Progress through this game');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        bar.innerHTML =
            '<span aria-hidden="true">Progress</span>' +
            '<div class="rlm-task-progress-track"><div class="rlm-task-progress-fill"></div></div>' +
            '<span aria-hidden="true">Done</span>';
        document.body.appendChild(bar);
    }

    const percent = total > 0 ? Math.min(100, Math.max(0, (done / total) * 100)) : 0;
    bar.querySelector('.rlm-task-progress-fill').style.width = `${percent}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(percent)));
}

/** Removes the progress line, if it is showing. */
export function removeTaskProgress() {
    document.getElementById(PROGRESS_ID)?.remove();
}
