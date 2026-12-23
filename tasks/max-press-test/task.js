import { updateState, pressVerb, setupTapListener, cleanupTapListener, simulateTap } from '@utils/index.js';

// Other forms of pressVerb(): adding "ed" or "ing" to "tap" would give "taped" / "taping".
const pressedVerb = () => (pressVerb() === 'tap' ? 'tapped' : 'clicked');
const pressingVerb = () => (pressVerb() === 'tap' ? 'tapping' : 'clicking');

// Function to get each key press RT
function getDifferences(array) {
    return array.map((currentValue, index, arr) => {
        if (index === 0) return 0; // or null, or any default for last element
        return currentValue - arr[index - 1];
    }).slice(1); // remove first element if you don't want the 0/null
}

// The attempts of this run of the test. A run restarted after an interruption (plan, phase
// C; decision 9) gets its own attempts, whatever an earlier segment recorded.
let runStartIndex = -1;
const attemptsThisRun = () => jsPsych.data.get()
    .filterCustom((row) => row.trialphase === 'max_press_rate' && row.trial_index > runStartIndex)
    .values();
const lastAttempt = () => attemptsThisRun().at(-1);

// Handles for whatever the live trial started, so on_finish can release them
// however the trial ends (countdown expiry, or the trial being cut short).
let maxPressTapListener = null;
let countdownInterval = null;
let animationFrameId = null;

// Trial to measure maximum press rate
const maxPressRateTrial = (settings) => {
    return {
        type: jsPsychHtmlKeyboardResponse,
        stimulus: function() {
            return `
            <div id="instruction-container">
                <div id="instruction-text" class="max-press-live">
                    <h3 id="countdown">${pressVerb(true)} the circle to start.<br>Then keep ${pressingVerb()}, as fast as you can!</h3>
                    <div id="press-counter">Presses: 0</div>
                    <div id="speed-display">Speed: 0.00 presses/sec</div>
                    <div id="speed-track">
                        <div id="speed-bar"></div>
                    </div>
                    <div id="max-press-pad" role="button" tabindex="-1" aria-label="${pressVerb(true)} as fast as you can">
                        <span id="max-press-pad-label">${pressVerb(true)}</span>
                    </div>
                </div>
            </div>
            `;
        },
        choices: 'NO_KEYS',
        data: {trialphase: 'max_press_rate'},
        on_start: function (trial) {
            if (window.simulating) {
                trial.trial_duration = 1000;
            }
        },
        on_load: function () {
            // Shared state for the run
            let pressCount = 0;
            let isStarted = false;
            let startTime;
            let timeLeft;
            let RTs = [];
            const trialStart = performance.now();
            const pad = document.getElementById('max-press-pad');

            const updateSpeed = () => {
                if (!isStarted) return;
                const currentTime = performance.now();
                const elapsedSeconds = (currentTime - startTime) / 1000;
                const speed = (pressCount - 1) / Math.min(elapsedSeconds, settings.duration/1000); // Subtract initial press
                const speedDisplay = document.getElementById('speed-display');
                const speedBar = document.getElementById('speed-bar');
                if (speedDisplay) {
                    speedDisplay.textContent = `Speed: ${speed.toFixed(2)} presses/sec`;
                    // Assume max speed is 10 presses/sec for 100% bar width
                    const barWidth = Math.min(speed * 10, 110);
                    speedBar.style.width = `${barWidth}%`;
                }
            };

            const handleTap = function () {
                if (!isStarted) {
                    // First press - start the countdown
                    isStarted = true;
                    startTime = performance.now();
                    timeLeft = settings.duration/1000;
                    updateState('max_press_rate_start');

                    // Start animation loop
                    animationFrameId = requestAnimationFrame(updateSpeed);

                    // Set trial duration from first press
                    jsPsych.pluginAPI.setTimeout(function() {
                        jsPsych.finishTrial({responseTime: getDifferences(RTs), trialPresses: pressCount - 1, avgSpeed: (pressCount - 1) / (settings.duration / 1000)});
                    }, settings.duration + 1000);

                    // Start countdown
                    countdownInterval = setInterval(() => {
                        timeLeft = timeLeft - 0.1;
                        const countdownElement = document.getElementById('countdown');
                        if (countdownElement) {
                            if (timeLeft >= 0) {
                                countdownElement.textContent = `${timeLeft.toFixed(1)} s left`;
                                updateSpeed();
                            } else {
                                clearInterval(countdownInterval);
                                countdownInterval = null;
                                cancelAnimationFrame(animationFrameId);
                                updateSpeed();
                                countdownElement.textContent = 'Time\'s up!';
                                cleanupTapListener(maxPressTapListener);
                                maxPressTapListener = null;
                                if (pad) pad.classList.add('max-press-pad-done');
                            }
                        }
                    }, 100);
                }

                pressCount++;
                // Time from trial onset, matching what the keyboard listener recorded;
                // getDifferences turns these into inter-press intervals.
                RTs.push(performance.now() - trialStart);
                if (pad) {
                    // Restart the press animation even on rapid repeat taps
                    pad.classList.remove('max-press-pad-hit');
                    void pad.offsetWidth;
                    pad.classList.add('max-press-pad-hit');
                }
                const pressCounter = document.getElementById('press-counter');
                if (pressCounter) {
                    pressCounter.textContent = `Presses: ${pressCount-1}`;
                }
            };

            maxPressTapListener = setupTapListener(pad, handleTap);

            if (window.simulating) {
                for (let i = 0; i < 5; i++) {
                    simulateTap(pad, 20 * i + 1);
                }
            }
        },
        on_finish: function (data) {
            cleanupTapListener(maxPressTapListener);
            maxPressTapListener = null;
            if (countdownInterval) {
                clearInterval(countdownInterval);
                countdownInterval = null;
            }
            if (animationFrameId) {
                cancelAnimationFrame(animationFrameId);
                animationFrameId = null;
            }
            if (window.simulating) {
                data.avgSpeed = 5.0;
            }
            // The final attempt is the one the test keeps: fast enough, or the second
            // (resume.js reads it). jsPsych stores this row before on_finish, so it is left
            // out of the count.
            const earlier = attemptsThisRun().filter((row) => row !== data && row.trial_index !== data.trial_index);
            data.attempt = earlier.length + 1;
            data.final_attempt = data.avgSpeed >= settings.minSpeed || data.attempt >= 2;
        }
    };
}

// Instructions: two short screens
const maxPressInstructions = {
    timeline: [
        {
            type: jsPsychHtmlButtonResponse,
            css_classes: ["instructions"],
            stimulus: () => `
            <div id="instruction-container">
                <div id="instruction-text">
                    <p><b>First, a quick warm-up.</b></p>
                    <p>How fast can you ${pressVerb()}?</p>
                </div>
            </div>
            `,
            choices: ['Next']
        },
        {
            type: jsPsychHtmlButtonResponse,
            css_classes: ["instructions"],
            stimulus: () => `
            <div id="instruction-container">
                <div id="instruction-text">
                    <p>Next you will see a circle.</p>
                    <p><span class="highlight-txt">${pressVerb(true)} it over and over, as fast as you can.</span></p>
                    <p>Keep going until the time runs out.</p>
                </div>
            </div>
            `,
            choices: ['Start']
        }
    ]
};

const maxPressFeedback = {
    type: jsPsychHtmlButtonResponse,
    stimulus: function() {
        const avgSpeed = lastAttempt().avgSpeed;
        return `
        <div id="instruction-container">
            <div id="instruction-text">
                <h2><span class="highlight-txt">Well done!</span></h2>
                <p>You ${pressedVerb()} <strong>${avgSpeed.toFixed(2)} times a second</strong>.</p>
                <p>${pressVerb(true)} <strong>Continue</strong> to go on.</p>
            </div>
        </div>
        `;
    },
    post_trial_gap: 800,
    choices: ['Continue']
};

const maxPressRetakeMessage = (settings) => {
    return {
        timeline: [{
            type: jsPsychHtmlButtonResponse,
            stimulus: function () {
                const avgSpeed = lastAttempt().avgSpeed;
                return `
            <div id="instruction-container">
                <div id="instruction-text">
                    <p>You ${pressedVerb()} <strong>${avgSpeed.toFixed(2)} times a second</strong>.</p>
                    <p>Let's try once more.</p>
                    <p><span class="highlight-txt">Go as fast as you can.</span></p>
                    <p>${pressVerb(true)} <strong>Continue</strong> to try again.</p>
                </div>
            </div>
            `;
            },
            post_trial_gap: 800,
            choices: ['Continue']
        }],
        conditional_function: () => !lastAttempt().final_attempt
    };
}

const maxPressRetakeLoop = (settings) => {
    return {
        timeline: [maxPressRateTrial(settings), maxPressRetakeMessage(settings)],
        loop_function: () => {
            if (!lastAttempt().final_attempt) return true;
            updateState('max_press_rate_end');
            return false;
        }
    };
}

// Define the timeline
export const createMaxPressTimeline = (settings) => {
    return [{
        timeline: [
            maxPressInstructions,
            maxPressRetakeLoop(settings),
            maxPressFeedback
        ],
        on_timeline_start: () => {
            runStartIndex = jsPsych.data.get().last(1).values()[0]?.trial_index ?? -1;
        }
    }];
};
