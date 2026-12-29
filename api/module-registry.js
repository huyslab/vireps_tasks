// A module is a collection of tasks to be completed in a single sitting.
// Each module can contain one or more tasks, and each task can have its own configuration settings.

const MODULE_2_CONFIG = {
    session: "wk0",
    sequence: "wk0"
};

// Module 2. Steps marked `grip: true` need the hand grip; module_2_without_dynamometer
// is this same list with those steps removed.
//
// `requires` names tasks earlier in the module that a task needs to have run to its end:
// the grip game needs the grip calibration, and vigour_test tests what vigour taught.
// After an interruption cuts one short or skips it, the tasks that need it are skipped too
// (docs/connectivity-robustness-plan.md, phase C). Ratings need the task they rate
// without saying so.
const MODULE_2_ELEMENTS = [
    { type: "instructions", config: { text: "start_message" } },
    { type: "task", name: "max_press_test" },
    { type: "task", name: "pavlovian_lottery", config: { preferredOrientation: "landscape" } },
    { type: "task", name: "PILT" },
    { type: "task", name: "acceptability_judgment", config: { task_name: "PILT", game_description: "card choosing game" } },
    { type: "task", name: "vigour" },
    { type: "task", name: "acceptability_judgment", config: { task_name: "vigour", game_description: "piggy-bank game" } },
    { type: "instructions", config: { text: "break_message" }, grip: true },
    { type: "task", name: "dynamometer_calibration", config: { disconnectOnFinish: false }, grip: true },
    { type: "task", name: "dynamometer_vigour", requires: ["dynamometer_calibration"], grip: true },
    { type: "task", name: "acceptability_judgment", config: { task_name: "dynamometer_vigour", game_description: "piggy-bank game" }, grip: true },
    { type: "instructions", config: { text: "grip_down_message" }, grip: true },
    { type: "task", name: "PIT" },
    { type: "task", name: "acceptability_judgment", config: { task_name: "PIT", game_description: "piggy-bank game in the clouds" } },
    { type: "task", name: "vigour_test", requires: ["vigour"] },
    { type: "task", name: "post_PILT_test" },
    { type: "task", name: "dynamometer_max_strength", grip: true },
    { type: "instructions", config: { text: "end_message" } }
];

export const ModuleRegistry = {
    module_1: {
        // Participants are never shown these names. To them this module is the
        // squirrel game and the people game; "Faces Go/No-Go" is the paradigm.
        name: "Module 1: Reversal and Faces Go/No-Go",
        moduleConfig: {
            session: "wk0",
            sequence: "wk0",
            stimulus_session: 1
        },
        elements: [
            { type: "instructions", config: { text: "start_message" } },
            { type: "task", name: "reversal" },
            { type: "task", name: "acceptability_judgment", config: { task_name: "reversal", game_description: "squirrel game" } },
            { type: "task", name: "go_no_go" },
            { type: "task", name: "acceptability_judgment", config: { task_name: "go_no_go", game_description: "people game" } },
            { type: "instructions", config: { text: "end_message" } }
        ]
    },
    module_2: {
        name: "Module 2: Learning and Effort Tasks",
        moduleConfig: { ...MODULE_2_CONFIG },
        elements: MODULE_2_ELEMENTS.map(({ grip, ...element }) => element)
    },
    // Exactly Module 2 with every grip step left out, so the two cannot drift apart.
    module_2_without_dynamometer: {
        name: "Module 2: Learning and Effort Tasks (No Dynamometer)",
        moduleConfig: { ...MODULE_2_CONFIG },
        elements: MODULE_2_ELEMENTS.filter(element => !element.grip).map(({ grip, ...element }) => element)
    },
    questionnaires: {
        name: "Questionnaires",
        moduleConfig: {
            session: "wk0",
            sequence: "wk0"
        },
        elements: [
            { type: "instructions", config: { text: "start_message" } },
            // State anxiety is asked first, before the longer and more emotionally loaded
            // measures can influence it. STAXI-2 is last because it is the longest measure.
            { type: "task", name: "self_report", config: { questionnaires: ["STAI", "ARI", "BIS", "STAXI2"] } },
            { type: "instructions", config: { text: "end_message" } }
        ]
    },
    dynamometer: {
        name: "Dynamometer Calibration and Vigour",
        moduleConfig: {
            session: "wk0",
            sequence: "wk0"
        },
        elements: [
            // Keep the grip connected between these adjacent tasks. Standalone
            // calibration still disconnects when it finishes.
            { type: "task", name: "dynamometer_calibration", config: { disconnectOnFinish: false } },
            { type: "task", name: "dynamometer_vigour", requires: ["dynamometer_calibration"] }
        ]
    },
    dynamometer_pit: {
        name: "Dynamometer Calibration and PIT",
        moduleConfig: {
            session: "wk0",
            sequence: "wk0"
        },
        elements: [
            { type: "task", name: "dynamometer_calibration", config: { disconnectOnFinish: false } },
            { type: "task", name: "dynamometer_PIT", requires: ["dynamometer_calibration"] }
        ]
    },
    full_battery: {
        name: "Full RELEMD Task Battery",
        moduleConfig: { // Settings that apply to all tasks in the module unless overridden
            session: "wk0",
            sequence: "wk0"
        }, 
        elements: [
            { type: "instructions", config: { text: "start_message" } },
            { type: "task", name: "reversal"},
            { type: "task", name: "acceptability_judgment", config: { task_name: "reversal", game_description: "squirrel game" } },
            { type: "task", name: "max_press_test" },
            { type: "task", name: "pavlovian_lottery" },
            { type: "task", name: "PILT" },
            { type: "task", name: "acceptability_judgment", config: { task_name: "PILT", game_description: "card choosing game" } },
            { type: "task", name: "vigour" },
            { type: "task", name: "acceptability_judgment", config: { task_name: "vigour", game_description: "piggy-bank game" } },
            { type: "task", name: "PIT"},
            { type: "task", name: "acceptability_judgment", config: { task_name: "PIT", game_description: "piggy-bank game in the clouds" } },
            { type: "task", name: "vigour_test"},
            { type: "task", name: "post_PILT_test"},
            { type: "instructions", config: { text: "break_message" } },
            { type: "task", name: "control"},
            { type: "task", name: "acceptability_judgment", config: { task_name: "control", game_description: "shipping game" } },
            { type: "instructions", config: { text: "break_message" } },
            { type: "task", name: "WM" },
            { type: "task", name: "post_WM_test"},
            { type: "task", name: "acceptability_judgment", config: { task_name: "wm", game_description: "one-card game you just completed" } },
            { type: "task", name: "open_text" },
            { type: "task", name: "delay_discounting" },
            { type: "bonus" },
            { type: "instructions", config: { text: "end_message" } },
        ],
        max_bonus: 5.0,
        min_prop_bonus: 0.6
    },
    screening: {
        name: "Screening Module",
        moduleConfig: { // Settings that apply to all tasks in the module unless overridden
            session: "screening",
            sequence: "screening"
        }, 
        elements: [
            { type: "instructions", config: { text: "start_message" } },
            { type: "task", name: "max_press_test" },
            { type: "task", name: "PILT", config: {present_pavlovian: false} },
            { type: "task", name: "acceptability_judgment", config: { task_name: "PILT", game_description: "card choosing game" } },
            { type: "task", name: "control" },
            { type: "task", name: "acceptability_judgment", config: { task_name: "control", game_description: "shipping game" } },
            { type: "task", name: "reversal", config: { n_trials: 50 } },
            { type: "task", name: "acceptability_judgment", config: { task_name: "reversal", game_description: "squirrel game" } },
            { type: "instructions", config: { text: "end_message" } }
        ]
    }
};

// Ratings, and tasks that measure rather than teach, may be done more than once.
const REPEATABLE_TASKS = new Set([
    "acceptability_judgment",
    "max_press_test",
    "dynamometer_calibration",
    "dynamometer_max_strength"
]);

/**
 * The modules whose trials `moduleName` would show again: itself, and any that shares one of
 * its games, as Module 2 does with and without the hand grip.
 * @param {string} moduleName
 * @returns {Array<string>}
 */
export function modulesSharingTrials(moduleName) {
    const gamesOf = (name) => ModuleRegistry[name].elements
        .filter((element) => element.type === "task" && !REPEATABLE_TASKS.has(element.name))
        .map((element) => element.name);
    const games = new Set(gamesOf(moduleName));
    return Object.keys(ModuleRegistry)
        .filter((name) => name === moduleName || gamesOf(name).some((game) => games.has(game)));
}
