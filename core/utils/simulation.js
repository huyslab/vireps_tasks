/**
 * Whether trials are being simulated without being shown: jsPsych's data-only simulation
 * mode, which the data tests use. Trials still call on_load there, with nothing on the
 * page for it to work on, so on_load callbacks that bind to the page return early.
 * The app's own simulation (simulate_ participants) is visual, and taps what it shows.
 * @returns {boolean}
 */
export function simulatingWithoutDisplay() {
    return window.jsPsych?.simulationMode === 'data-only';
}
