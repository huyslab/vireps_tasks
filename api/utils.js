import { loadSequence, loadCSS, bonusTrial, isTouchDevice } from '@utils/index.js';
import { TaskRegistry, globalConfig, globalConfigOptions } from './task-registry.js';
import { messages } from './messages.js';
import { ModuleRegistry } from './module-registry.js';
import { OUTCOME, prerequisitesOf, ratedElementOf, structureFingerprint } from '@utils/resume-plan.js';
import { elementFinished, elementSkipped, elementStarted, outcomeOf, reminderTrial } from '@utils/module-run.js';

/**
 * Get a task from the registry with global config merged
 * @param {string} taskName - Name of the task to retrieve
 * @returns {Object} Task object with merged global configuration
 */
export function getTask(taskName) {
  if (!(taskName in TaskRegistry)) {
    throw new Error(`Task "${taskName}" not found. Available tasks: ${Object.keys(TaskRegistry).join(', ')}`);
  }

  let task = TaskRegistry[taskName];

  // Add global settings to task
  task.defaultConfig = { ...globalConfig, ...task.defaultConfig };
  task.configOptions = { ...globalConfigOptions, ...task.configOptions };

  return task;
}

/**
 * Create a timeline for a specific task with all required assets loaded
 * @param {string} taskName - Name of the task
 * @param {Object} config - Task configuration object
 * @returns {Promise<Array>} Timeline array for the task
 */
export async function createTaskTimeline(taskName, config = {}) {
    // Get task
    const task = getTask(taskName);

    // Merge configurations with defaults 
    const mergedConfig = { ...globalConfig, ...task.defaultConfig, ...config };

    // Attach task object for internal use
    mergedConfig.__task = task;

    // Load required CSS assets. A stylesheet or sequence that fails to load stops the
    // session before its first trial (experiment.html shows the error): a task that ran
    // unstyled, or without its trial sequence, could only be skipped afterwards, never
    // rerun, since trials are not repeated.
    if (task.requirements?.css) {
        console.log(`Loading CSS assets for task ${taskName}:`, task.requirements.css);
        try {
            await Promise.all(
                task.requirements.css.map(cssPath => loadCSS(cssPath))
            );
        } catch (error) {
            throw new Error(`The styles for the ${task.name || taskName} task could not be loaded (${error.message}). Check the connection and reload.`);
        }
    }

    // Load task-specific sequence if available
    if (task.sequences) {
        const sequenceName = mergedConfig.sequence;
        const sequencePath = task.sequences?.[sequenceName];

        console.log(`Loading sequence for task ${taskName}: ${sequenceName} from ${sequencePath}`);

        if (sequencePath) {
            try {
                await loadSequence(sequencePath);
            } catch (error) {
                throw new Error(`The trial sequence for the ${task.name || taskName} task could not be loaded (${error.message}). Check the connection and reload.`);
            }
        }
    }
    
    // Build the task's timeline
    const timeline = await task.createTimeline(mergedConfig);

    // Gate the task to its preferred device orientation on phones. The overlay markup and CSS
    // live in the experiment entry HTML, keyed off <body data-preferred-orientation="...">;
    // vigour's wrong_orientation logging keys off the overlay's actual visibility.
    const orientation = mergedConfig.preferredOrientation;
    // Only gate orientation on touch-capable devices (phones/tablets); desktop is exempt
    const touchCapable = isTouchDevice();
    if (touchCapable && (orientation === 'portrait' || orientation === 'landscape')) {
        // Phone SVG shapes shared by both orientations
        const shapes = `
            <rect x="2" y="2" width="56" height="96" rx="10" fill="#182b4b"/>
            <rect x="6" y="14" width="48" height="72" rx="5" fill="#e2e8f2"/>
            <circle cx="30" cy="7" r="3" fill="#4a6fa5"/>
            <rect x="20" y="90" width="20" height="4" rx="2" fill="#4a6fa5"/>`;
        // Landscape icon uses an SVG matrix to remap portrait 60×100 space to landscape 100×60
        // (matrix(0,1,-1,0,100,0) maps (x,y)→(100-y, x)), avoiding CSS-rotate layout artefacts
        const phoneIcon = orientation === 'portrait'
            ? `<svg viewBox="0 0 60 100" xmlns="http://www.w3.org/2000/svg" style="width:70px;height:116px;display:block;margin:0 auto 20px;">${shapes}</svg>`
            : `<svg viewBox="0 0 100 60" xmlns="http://www.w3.org/2000/svg" style="width:116px;height:70px;display:block;margin:0 auto 20px;"><g transform="matrix(0,1,-1,0,100,0)">${shapes}</g></svg>`;
        const orientationLabel = orientation === 'portrait' ? 'upright' : 'on its side';

        const preferredOrientationQuery = window.matchMedia(`(orientation: ${orientation})`);
        let continueOnceTurned = () => {};

        // Shown only when the device is held the wrong way, and it cannot be dismissed:
        // it moves on by itself once the device is turned, so the task never starts in
        // the wrong orientation. It also raises the rotate overlay (entry HTML), which
        // covers this message on pages that have one.
        const orientationHintTrial = {
            type: jsPsychHtmlKeyboardResponse,
            choices: 'NO_KEYS',
            stimulus: function() {
                // The gate applies to every touch device, tablets included, so the required
                // orientation is stated the same way on all of them - only the noun differs.
                const isPhone = Math.min(window.innerWidth, window.innerHeight) <= 500;
                const deviceNoun = isPhone ? 'phone' : 'tablet';
                return `<div style="text-align:center;max-width:min(500px,92vw);margin:0 auto;">
                    ${phoneIcon}
                    <p>For this game, please turn your ${deviceNoun} <strong>${orientationLabel}</strong>.</p>
                    <p>The game starts once it is turned.</p>
                </div>`;
            },
            data: { trialphase: 'orientation_hint' },
            on_load: function() {
                document.body.setAttribute('data-preferred-orientation', orientation);
                continueOnceTurned = () => {
                    if (preferredOrientationQuery.matches) jsPsych.finishTrial();
                };
                preferredOrientationQuery.addEventListener('change', continueOnceTurned);
                continueOnceTurned();
            },
            // Also runs when the step is skipped (demo navigation) in the wrong
            // orientation, so a later rotation cannot end some other trial.
            on_finish: function() {
                preferredOrientationQuery.removeEventListener('change', continueOnceTurned);
            }
        };

        const taskTimeline = Array.isArray(timeline) ? timeline : [timeline];
        const preloadTrial = taskTimeline[0]?.type === jsPsychPreload ? taskTimeline[0] : null;
        const gatedTimeline = preloadTrial ? taskTimeline.slice(1) : taskTimeline;

        return [
            ...(preloadTrial ? [preloadTrial] : []),
            { timeline: [orientationHintTrial], conditional_function: () => !preferredOrientationQuery.matches },
            {
                timeline: gatedTimeline,
                on_timeline_start: () => { document.body.setAttribute('data-preferred-orientation', orientation); },
                on_timeline_finish: () => { document.body.removeAttribute('data-preferred-orientation'); }
            }
        ];
    }
    return timeline;
}

/**
 * Get list of all available task names
 * @returns {Array<string>} Array of task names
 */
export function listTasks() {
  return Object.keys(TaskRegistry);
}

/**
 * Get detailed information about a specific task
 * @param {string} taskName - Name of the task
 * @returns {string} Formatted information string about the task
 */
export function getTaskInfo(taskName) {
    const task = TaskRegistry[taskName];
    if (!task) {
        return `Task "${taskName}" not found in registry.`;
    }

    let info = `\n=== ${task.name} ===\n`;
    info += `${task.description}\n\n`;

    // Merged configuration options with descriptions
    const mergedConfigOptions = { ...globalConfigOptions, ...task.configOptions };
    if (Object.keys(mergedConfigOptions).length > 0) {
        info += `Configuration Options:\n`;
        Object.entries(mergedConfigOptions).forEach(([key, description]) => {
            info += `  ${key}: ${description}\n`;
        });
        info += '\n';
    }

    // Requirements
    if (task.requirements) {
        info += `Requirements:\n`;
        if (task.requirements.css) {
            info += `  CSS: ${task.requirements.css.join(', ')}\n`;
        }
        info += '\n';
    }

    // Resuming after an interruption (docs/connectivity-robustness-plan.md, phase C)
    info += `Resumable: ${task.resume ? `yes (${task.resume.unit})` : 'no'}\n`;

    // Sequences (if available)
    if (task.sequences) {
        info += `\nAvailable Sequences: ${Object.keys(task.sequences).join(', ')}\n`;
    }

    return info;
}

/**
 * Create an instruction trial object with base configuration
 * @param {string|Array} message - Instruction message(s) to display
 * @param {...Object} additionalArgs - Additional configuration objects to merge
 * @returns {Object} Instruction trial configuration object
 */
function instructionTrial(message, ...additionalArgs) {
    // Default configuration for instruction trials
    let defaultArgs = {
        css_classes: ['instructions'], // Apply instructions CSS styling
        show_clickable_nav: true,      // Enable navigation buttons
        data: {trialphase: "instruction"} // Mark trial phase for data collection
    }

    // Create the base jsPsych instructions trial object
    let baseObject = {
        type: jsPsychInstructions,     // Use jsPsych instructions plugin
        pages: message,                // Set the instruction pages content
        ...defaultArgs,                // Apply default configuration
        ...additionalArgs[0]           // Override with any additional arguments
    };

    return baseObject;
}

/**
 * Get a message and create an instruction trial from the message registry
 * @param {string} moduleName - Name of the module containing the message
 * @param {string} messageKey - Key of the message to retrieve
 * @param {Object} settings - Settings object to pass to message functions
 * @returns {Object|string} Instruction trial object or empty string if message not found
 */
export function getMessage(moduleName, messageKey, settings={}) {
    if (messages[moduleName] && messages[moduleName][messageKey]) {
        const message = messages[moduleName][messageKey];
        
        let messageContent;
        if (typeof message === 'function') {
            messageContent = message(settings);
        } else {
            messageContent = message;
        }

        // If the message is an object with a 'message' property, extract it and any additional properties
        if (typeof messageContent === 'object' && messageContent !== null && messageContent.hasOwnProperty('message')) {
            const { message: msg, ...additionalArgs } = messageContent;
            return instructionTrial(Array.isArray(msg) ? msg : [msg], additionalArgs);
        }   

        return instructionTrial(Array.isArray(messageContent) ? messageContent : [messageContent]);
    } else {
        console.warn(`Message not found for module: ${moduleName}, key: ${messageKey}`);
        return "";
    }
}

/**
 * Get a module from the registry
 * @param {string} moduleName - Name of the module to retrieve
 * @returns {Object} Module object
 */
export function getModule(moduleName) {
  if (!(moduleName in ModuleRegistry)) {
    throw new Error(`Module "${moduleName}" not found. Available modules: ${Object.keys(ModuleRegistry).join(', ')}`);
  }

  let module = ModuleRegistry[moduleName];

  return module;
}

// Every top-level module element uses the same name in demo mode. Only one is active at
// a time, so the experiment shell can abort the current element without knowing how many
// nested timelines the task itself contains.
export const DEMO_MODULE_ELEMENT_TIMELINE_NAME = 'demo-module-element';

/** Whether every element of a module can be resumed after an interruption (plan, phase C). */
export function isModuleResumable(moduleName) {
    return getModule(moduleName).elements.every(
        (element) => element.type !== 'task' || Boolean(getTask(element.name).resume)
    );
}

/**
 * Builds a module run: one wrapper per module element, which tags its rows with
 * `module_element`, records how it ended (module-run.js), and runs it only if it should:
 *   - in a resumed sitting, the plan (core/utils/resume-plan.js) says which elements ended
 *     earlier, which are skipped, and where the interrupted one carries on (resume_from);
 *   - ratings run only after the task they rate ran to its end.
 * @param {string} moduleName
 * @param {Object} config - Module configuration, plus `resume`: { plan } for a resumed sitting.
 * @returns {Promise<{timeline: Array, elements: Array, contracts: Array, fingerprints: Array<string>,
 *   resumable: boolean}>}
 */
export async function buildModuleRun(moduleName, config) {
    // Get module
    const module = getModule(moduleName);
    const {
        enableDemoNavigation = false,
        onDemoElementStart,
        onDemoElementFinish,
        resume = null,
        ...moduleRunConfig
    } = config || {};

    // Pre-fetch task objects and attach to task elements
    module.elements.forEach(element => {
        if (element.type === "task") {
            element.__task = getTask(element.name);
        }
    });
    const contracts = module.elements.map(element => element.__task?.resume ?? null);
    const plan = resume?.plan?.elements ?? null;

    const elementSettings = module.elements.map((element, index) => ({
        ...module.moduleConfig,
        ...element.config,
        ...moduleRunConfig,
        module_element: index,
        ...(plan?.[index]?.action === 'continue' ? { resume_from: plan[index].from } : {})
    }));

    // Create timeline for each element in the module
    const timelines = module.elements.map((element, index) => {
        if (element.type === "task") {
            return createTaskTimeline(element.name, elementSettings[index]);
        }
        if (element.type === "instructions") {
            return getMessage(moduleName, element.config.text, elementSettings[index]);
        }
        if (element.type === "bonus") {
            return bonusTrial(module);
        }
        return null;
    });

    const result = await Promise.all(timelines);
    const fingerprints = result.map(elementTimeline => structureFingerprint(elementTimeline));

    const timeline = result.map((elementTimeline, index) => {
        const element = module.elements[index];
        const contract = contracts[index];
        const steps = Array.isArray(elementTimeline) ? elementTimeline : [elementTimeline];
        const rated = ratedElementOf(module.elements, index);
        const prerequisites = prerequisitesOf(module.elements, index);
        const wrapper = {
            timeline: [
                // A task carried on after an interruption opens with a reminder screen.
                ...(contract ? [reminderTrial(index, contract, element.config ?? {})] : []),
                ...steps
            ],
            data: { module_element: index },
            conditional_function: () => {
                // Read when the element comes up: the page may still change the plan after
                // building (an element whose trials changed since the interruption).
                const action = plan?.[index]?.action ?? 'run';
                if (['done', 'skip', 'complete'].includes(action)) return false;
                // Ratings, and tasks that need another, run only after it ran to its end.
                const unmet = prerequisites.find((needed) => outcomeOf(needed) !== OUTCOME.COMPLETED);
                if (unmet !== undefined) {
                    elementSkipped(index, unmet === rated ? 'rated_task_not_completed' : 'required_task_not_completed');
                    return false;
                }
                return true;
            },
            on_timeline_start: () => {
                elementStarted(index);
                if (enableDemoNavigation) onDemoElementStart?.(demoInfo(index));
            },
            on_timeline_finish: () => {
                elementFinished(index);
                if (enableDemoNavigation) onDemoElementFinish?.(demoInfo(index));
            }
        };
        if (enableDemoNavigation) wrapper.name = DEMO_MODULE_ELEMENT_TIMELINE_NAME;
        return wrapper;
    });

    function demoInfo(index) {
        const element = module.elements[index];
        return {
            index,
            type: element.type,
            name: element.name || element.config?.text || element.type,
            config: element.config || {},
            onDemoSkip: typeof element.__task?.onDemoSkip === 'function'
                ? () => element.__task.onDemoSkip(elementSettings[index])
                : null
        };
    }

    return {
        timeline,
        elements: module.elements,
        contracts,
        fingerprints,
        resumable: isModuleResumable(moduleName)
    };
}

/**
 * Create a timeline for a module by processing all its elements
 * @param {string} moduleName - Name of the module
 * @param {Object} config - Module configuration object
 * @returns {Promise<Array>} One timeline per module element (see buildModuleRun)
 */
export async function createModuleTimeline(moduleName, config) {
    return (await buildModuleRun(moduleName, config)).timeline;
}

/**
 * Get list of all available module names
 * @returns {Array<string>} Array of module names
 */
export function listModules() {
  return Object.keys(ModuleRegistry);
}

/**
 * Get detailed information about a specific module
 * @param {string} moduleName - Name of the module
 * @returns {string} Formatted information string about the module
 */
export function getModuleInfo(moduleName) {
    const module = ModuleRegistry[moduleName];
    if (!module) {
        return `Module "${moduleName}" not found in registry.`;
    }

    let info = `\n=== ${module.name} ===\n`;
    
    // Add module config if it exists
    if (module.moduleConfig) {
        info += `Module Config:\n`;
        Object.entries(module.moduleConfig).forEach(([key, value]) => {
            info += `  ${key}: ${value}\n`;
        });
        info += '\n';
    }

    // Add elements list
    info += `Sequence: (${module.elements.length} elements total):\n`;
    module.elements.forEach((element, index) => {
        const num = (index + 1).toString().padStart(2, '0');
        if (element.type === 'task') {
            info += `  ${num}. ${element.name}`;
            if (element.config) {
                const configItems = Object.entries(element.config).map(([k, v]) => `${k}: ${v}`);
                info += ` (${configItems.join(', ')})`;
            }
            info += '\n';
        } else if (element.type === 'instructions') {
            info += `  ${num}. [Instructions: ${element.config?.text || 'unknown'}]\n`;
        }
    });

    return info;
}
