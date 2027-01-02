/**
 * Bonus calculation utilities for experimental tasks
 * Handles bonus computation and payment tracking across different experimental modules
 */

import { endExperiment, saveDataREDCap } from "./data-handling.js";

/**
 * Computes the total bonus payment for the current task
 * Scales performance between minimum and maximum bonus amounts
 * @returns {number} Total bonus amount in GBP
 */

function computeTotalBonus(module) {

    // Maximum bonus amounts for each task type
    const min_bonus = module.max_bonus * module.min_prop_bonus;

    // Initialize cumulative bonus values
    let totalEarned = 0;
    let totalMin = 0;
    let totalMax = 0;

    // Iterate over module elements
    for (const element of module.elements) {
        // Check if element is a task
        if (element.type === "task") {
            // Get the task object
            const task = element.__task;
            
            // Call the computeBonus function if it exists
            if (task.computeBonus && typeof task.computeBonus === 'function') {
                const bonusResult = task.computeBonus();
                
                // Handle the result (could be 0, object, or array)
                if (bonusResult && typeof bonusResult === 'object') {
                    totalEarned += bonusResult.earned || 0;
                    totalMin += bonusResult.min || 0;
                    totalMax += bonusResult.max || 0;
                }
            }
        }
    }

    // Calculate proportion of performance between min and max possible scores
    const prop = Math.max(0, Math.min(1, (totalEarned - totalMin) / (totalMax - totalMin)));
    const totalBonus = prop * (module.max_bonus - min_bonus) + min_bonus;

    // Add insurance to ensure bonus is never below minimum or NaN
    return Number.isNaN(totalBonus) ? min_bonus : totalBonus;
}

/**
 * jsPsych trial configuration for displaying bonus payment information
 * Shows the final bonus and adds it to the data
 */
function bonusTrial(module) {
    return {
        type: jsPsychHtmlKeyboardResponse,
        css_classes: ['instructions'],
        stimulus: function (trial) {
            // Determine context-appropriate terminology
            let stimulus =  `<p>Thank you for completing this session!</p>`
            const total_bonus = computeTotalBonus(module);
            stimulus += `
                    <p>It is time to reveal your total bonus payment for this module.</p>
                    <p>Altogether, you will earn an extra ${total_bonus.toLocaleString('en-GB', { style: 'currency', currency: 'GBP' })}.</p>
                `;
            return stimulus;
    },
    choices: ['p'],
    data: { trialphase: 'bonus_trial' },
    on_start: () => {
      const bonus = computeTotalBonus(module).toFixed(2);
      
      jsPsych.data.addProperties({
          bonus: bonus
      });

      saveDataREDCap();
    },
    on_finish: endExperiment,
    simulation_options: {
      simulate: window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' // Simulate the bonus trial in development mode
    }
  };
}

// Export functions for use in other modules
export {
    computeTotalBonus,
    bonusTrial
};
