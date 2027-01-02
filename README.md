# RELMED Task Battery

## Overview
This repository provides easy to customize code for the RELMED task battery. It offers a
standardized interface for creating and combining experimental timelines, so complete
experiments can be built from individual task components. It is built on jsPsych and
follows a modular architecture that promotes reuse and consistency across paradigms.

Tasks are increasingly touch-first: several now accept taps as well as keypresses, and
declare a preferred device orientation. See [Input modality and devices](#input-modality-and-devices).

## Available Tasks

The study launcher requires the six-character participant code supplied by VIREPS
registration. Enter the same code for both sessions; lowercase is accepted.
The reserved IDs `debugdemo`, `demo` and `debug` also work in any capitalization. A check
character rejects typing errors before a study module starts. Confirm the person
against the study record too: a valid code does not prove that it belongs to them.
The code is stored as `participant_id` in task data and as `task_code` in clinical
REDCap project 9123. Its numeric `uin` remains an internal record key. See
[`docs/participant-codes.md`](docs/participant-codes.md) for the fixed mapping and checks.

The launcher also accepts an optional clinician email for this module. Once configured in
REDCap, the clinician receives a confirmation after module completion and successful upload,
or a warning if completion/upload is still unconfirmed an hour after registration reaches
REDCap. Checkpoints never send completion confirmations. An offline tablet must reconnect
before REDCap can register the warning; pending snapshots retry when the task site is open.
See [clinician alerts setup](infrastructure/redcap-relay/README.md#clinician-alerts) before
deploying the launcher with this feature.

Only one VIREPS setup or experiment tab can be active in a browser profile. Additional
tabs show **VIREPS is already open** and cannot start a module or upload queued data. Use
the existing tab. If a module is running there, let it finish before closing that tab, since
closing it mid-module can lose answers since the last save; then tap **Try again** in the
blocked tab. The check also
applies to locally queued saves and uploads; it is not only a visual warning. It requires
an up-to-date browser with shared-lock support and HTTPS (localhost works for development).
Separate browsers, profiles and task-site origins do not share this check.

Sixteen tasks are registered in `api/task-registry.js`. Registry keys are what
`createTaskTimeline()` and the launcher take.

### Card choosing (`tasks/card-choosing/`)
- **`PILT`** — Probabilistic Instrumental Learning Task: two-card probabilistic learning
- **`WM`** — Anne Collins's RLWM task: one card, three responses
- **`post_PILT_test`** / **`post_WM_test`** — extinction test phases after each

### Piggy banks (`tasks/piggy-banks/`)
- **`vigour`** — action vigour as a function of reward rate
- **`PIT`** — Pavlovian-Instrumental Transfer: vigour in extinction under Pavlovian cues
- **`vigour_test`** — knowledge test of the stimulus–reward contingencies

### Learning with faces (`tasks/go-no-go/`)
- **`go_no_go`** — orthogonalised go/no-go: 2 (win / avoid loss) × 2 (go / no-go) ×
  2 (positive / negative face affect). See `tasks/go-no-go/README.md`; **its face
  images are not in this repository** and must be generated before use.

### Other
- **`reversal`** — probabilistic reversal learning, two-squirrel cover story
- **`control`** — control-, information- and reward-seeking
- **`delay_discounting`** — smaller-sooner vs larger-later preferences
- **`max_press_test`** — maximum key-press speed, calibrates the effort tasks
- **`pavlovian_lottery`** — conditioning cue–reward associations
- **`open_text`** — open-ended text responses
- **`acceptability_judgment`** — post-task acceptability ratings
- **`self_report`** — touch-friendly BIS, ARI, STAXI-2, and STAI questionnaires
- **`dynamometer_calibration`** — seven-second maximum quick-squeeze rate test using a Vernier GDX-HD; grip vigour and PIT then count squeezes with the same rule, with no strength target
- **`dynamometer_vigour`** — piggy-bank vigour task controlled by calibrated grip squeezes
- **`dynamometer_max_strength`** — ten maximal grip squeezes at the end of Module 2
- **`dynamometer_PIT`** — cloudy-place PIT task controlled by the same calibrated grip squeezes

The experimenter launcher uses three supervised modules from `api/module-registry.js`:
`module_1` (reversal and Faces Go/No-Go), `module_2` (the linked learning and
dynamometer effort tasks), and `questionnaires` (STAI, ARI, BIS, and STAXI-2).
Module 1's games and Module 2's PILT, vigour, and PIT games are followed by acceptability ratings.
Module 2 starts effort testing with the maximum tap rate and tap vigour tasks. After
the grip setup break, a quick-squeeze rate test comes before 27 grip
vigour trials (three repeats of each condition). PIT uses taps. Ten maximal grip
squeezes finish the module after the learning tests.
The focused `dynamometer` and `dynamometer_pit` diagnostic modules, plus the older
`full_battery` and `screening` definitions, remain available by direct URL or through
the API but are not shown in the launcher.

## Input modality and devices

All three launcher modules can be completed without a keyboard. Module 2 uses touch for
navigation, tapping for vigour and PIT, and grip squeezes for the dynamometer vigour task. Two other
input patterns are in use:

**Pointer-driven on every device** - one input path, taps and mouse clicks alike,
with only the wording varying (`pressVerb()` says "tap" or "click"):

| Task | Input |
|---|---|
| `vigour`, `PIT` | tap the piggy bank |
| `dynamometer_vigour`, `dynamometer_PIT` | squeeze the calibrated grip |
| `vigour_test` | tap either piggy bank |
| `max_press_test` | tap the pad as fast as you can |
| `pavlovian_lottery` | Start and Continue buttons |
| `self_report` | tap an answer; Back to correct the previous one |

**Touch or keyboard, decided at runtime** - these keep a deliberate arrow-key path
on desktop so a mouse cannot stand in for an arrow key:

| Task | Touch input |
|---|---|
| `reversal` | tap either squirrel |
| `PILT`, `WM`, `post_*_test` | tap a card; WM taps one of three response buttons |
| `go_no_go` | tap the face |

Still keyboard-only, and not used by the study modules: `control`.
`delay_discounting`, `open_text` and `acceptability_judgment` were already
button- or form-based and work on touch.

Touch is detected by `isTouchDevice()` in `core/utils/touch.js`, which tests
`navigator.maxTouchPoints`, `ontouchstart` and `pointer: coarse`. All three,
because WebKit reports `maxTouchPoints` as 0 on emulated iPhone and iPad. That
module also owns the shared tap listener, whose guards drop secondary touches
(multi-touch double-counting on the press-rate tasks) and non-primary buttons.

`validation/playwright/touch-operability-journey.spec.js` walks every task with
pointer input alone and fails if any screen asks for a key.

Tasks may declare `preferredOrientation`. On a touch device held the wrong way a
rotate overlay blocks the task until it is turned; desktop is exempt. The overlay
markup lives in the entry HTML and is driven by
`<body data-preferred-orientation>`, set per task by `api/utils.js`.

Per-trial `pointer_type` is recorded wherever a task accepts both, so touch and
keyboard sessions can be told apart in analysis.

## Run a session full screen on the tablet

Nothing in the battery calls the Fullscreen API, and Chrome on Android has no
menu item to force it. Full screen comes from **installing the launcher as a web
app** and starting sessions from its home-screen icon: launched that way there is
no address bar, no tabs and no status bar. `manifest.json` sets
`display: fullscreen` and is linked from all three entry pages.

Two separate things, worth not confusing:

- **Installing** removes the browser interface.
- **Pinning** stops the participant leaving the app. Do both.

### 1. Enrol first, then install

Enrol the device (next section) **before** installing. Enrolment stores a P-256
key in IndexedDB against the site's origin, which the installed app shares with
Chrome, so enrolling once covers both. Doing it in this order means you verify
enrolment in a window where you can still see the address bar.

### 2. Install the launcher

On the tablet, in Chrome:

1. Open `https://huyslab.github.io/vireps_tasks/`.
2. **Tap the page once, then leave it open for about 30 seconds.** This step is
   not optional and not about loading. Chrome only offers a real install once the
   page has been tapped at least once *and* viewed for 30 seconds or more; before
   that it offers a plain shortcut instead, however good the manifest is. Filling
   in a participant ID counts as the tap.
3. Chrome menu (three dots) -> **Install app**. If the menu only offers **Add to
   Home screen**, the engagement gate has not been met yet - wait a little longer
   on the page and open the menu again. Do not take the shortcut: it opens in a
   tab, with the address bar.
4. Confirm. A **VIREPS** icon appears on the home screen.

**Check it worked.** Launch from the icon: you should see no address bar at all.

If an address bar is visible, Chrome made a shortcut rather than installing the
app. In order of likelihood:

- **The engagement gate was not met** and step 3 took the shortcut. Delete the
  icon, reopen the site, tap it, wait longer, and try again. This is much the
  most common cause.
- **The app is already installed**, so Chrome stops offering to install it.
  Check the app drawer before concluding anything else.
- **The manifest is genuinely broken** - only worth suspecting once the first two
  are ruled out. `validation/playwright/data-manifest.spec.js` checks the parts
  that break silently, and `chrome://inspect` from a laptop shows what Chrome
  actually parsed.

**Check enrolment survived.** Still in the installed app, start a session. If the
"This device is not approved for data collection" notice appears, the app is not
sharing the enrolment and **the session will not save data** - enrol again from
inside the installed app before running a participant.

### 3. Pin the app

Pinning keeps the participant inside the session; without it, a swipe reaches the
home screen. On One UI (menu names vary slightly by version):

1. **Settings -> Security and privacy -> More security settings -> Pin windows**,
   and turn it on.
2. Turn on **Ask for PIN before unpinning**, so leaving needs a staff PIN.
3. Open the app, then open **Recents**, tap the icon at the top of the app's card,
   and choose **Pin this app**.

To unpin, swipe up and hold (or press Back and Recents together, depending on the
navigation setting), then enter the PIN.

### What this does not do

Pinning does not stop the screen turning off. Set **Settings -> Display -> Screen
timeout** to a value longer than a module, or keep the tablet on charge with
**Settings -> Display -> Screen saver** off. A session interrupted by a locked
screen is recoverable - data is queued in IndexedDB and resent - but the
participant has to be let back in.

## Run without internet: the offline copy

The site keeps a complete copy of itself on the tablet (`sw.js`, a service worker),
so a session can start, reload and run with no connection. The launcher's **This
device** panel shows its state.

- **Prepare each tablet on good Wi-Fi.** Open the launcher and wait for *Offline copy:
  Ready to run without internet*. The first time downloads about 87 MB; later releases
  download only the files that changed.
- **A data-collecting module session will not start without a complete copy.** If the
  copy is missing or incomplete, the session page shows *Preparing this tablet* and
  downloads what is missing. If it cannot, it says so and offers **Try again**: connect
  to Wi-Fi and tap it. Demos and single-task pages never wait for the copy.
- **Updates.** Opening the launcher online picks up a new release. It downloads in the
  background and takes over on the launcher, either at once or just before the next
  session starts, never during a session. A tablet that stays offline keeps the version
  it has. Each snapshot records `app_version` and `offline_copy_version` in
  `device_info`.
- **Developers.** The copy is off on `localhost` and `127.0.0.1`, so local work always
  sees current files. `offline-manifest.js` lists every file in the copy with a
  fingerprint. It is not committed: `.github/workflows/pages.yml` generates it from
  exactly the files it publishes, on every push to `main`. That workflow is how the site
  is deployed, so **Settings -> Pages -> Source must be "GitHub Actions"**; a check on
  every pull request fails until it is. After each deploy, the workflow also checks that
  the live site serves the new manifest. To build the manifest locally, run
  `npm run offline-manifest`.
  `validation/playwright/data-offline-copy.spec.js` tests the copy with it switched on, and
  `data-offline-modules.spec.js` runs every study module from it with no connection, and
  checks each task's trials against `support/full-run.js`: change a task's length, or a
  module's tasks, and that file needs the same change. A picture or sound added to a task
  must be requested by its exact path: `images//x.png` loads online but is not in the copy.

See `docs/connectivity-robustness-plan.md` for the wider plan this is part of, and
`docs/tablet-drill.md` for trying it all on a study tablet before participants depend on it.

## Saving data on a spotty connection

- **Every trial is saved on the tablet the moment it ends**, and uploaded to REDCap
  whenever there is a connection. Uploads restart by themselves as soon as Wi-Fi comes
  back or the screen is switched on again. Large uploads are compressed, so a whole
  module is about 10-30 KB on the wire rather than 300-500 KB (needs the relay deployed:
  `infrastructure/redcap-relay/README.md`, *Compressed data*).
- **The end screen says whether the module has been uploaded.** Under *Thank you. Please
  call the experimenter.*, staff see *Saved on this device ✓ · Uploaded ✓*, or *Not
  uploaded yet*. In that case keep the app open on Wi-Fi, or open it again on Wi-Fi
  later; the launcher's **This device** panel also counts sessions waiting to upload.
- **If the app closes mid-module** (a crash, a force-stop, a flat battery), what was
  done so far is uploaded the next time the app opens, under the same REDCap record. It
  only ever adds to what REDCap already holds. If the launcher cannot check such a
  session, *Unsent data* says *Unknown*: tell the study team.
- **Developers.** `core/utils/sitting-journal.js` keeps each sitting's trials on the
  device; `core/utils/data-queue.js` is the outbox and the only sender.
  `validation/playwright/data-sitting-journal.spec.js` tests both against a mocked relay.

## If a session is interrupted

A module that stopped before its end (a crash, a flat battery, the app closed) can be
carried on, on the same tablet, for 12 hours.

1. **Open the app again.** The launcher shows the interrupted session. Tap **Resume**; the
   next screen says what was interrupted and what will happen.
2. **Be quick if you can.** The squirrel game, the lottery, the piggy-bank games and the
   questions after each game carry on only if you tap **Resume** within 30 seconds of the
   interruption. After that the rest of that part is skipped. The screen counts down.
3. **Tap Resume.** No trial is shown twice. The people game and the card game carry on at
   their next block, and the questionnaires at the next questionnaire. Only the tapping
   warm-up and the grip strength tests start again, unless they had already got their
   measurement.

**Close it** ends the module for that participant: what was done is kept and uploaded, and
the rest is not run. Another session cannot start until the interrupted one is resumed or
closed. A tablet does not know what happened on another one, so resume on the same tablet.

**This module has already been run** appears if the module was finished or closed on this
tablet for the same participant and session. Check the participant code, session and module,
then tap **Back to setup**. If the study team has agreed to a repeat, tap **Run it again**,
then tap again when the button asks: it is saved as a separate record that says it is a
repeat.

## Enrol a data-collection device

Only enrolled browsers save experiment data to REDCap. An unenrolled browser can still run
the experiment, but it runs in demo mode and does not save data. Enrol the same browser
profile that will be used for data collection; private/incognito windows do not retain the
device identity.

First deploy the current [REDCap relay](infrastructure/README.md) and this website. Then,
from the repository root, sign in to the UCL AWS account and install the administrator
dependencies (installation is needed only once):

```bash
aws sso login --profile ucl-sso

cd infrastructure/redcap-relay
python3 -m pip install -r requirements-admin.txt

export AWS_PROFILE=ucl-sso
export AWS_DEFAULT_REGION=eu-north-1
export DEVICE_AUTH_TABLE=$(aws cloudformation describe-stacks \
  --stack-name vireps-redcap-relay \
  --query 'Stacks[0].Outputs[?OutputKey==`DeviceAuthTableName`].OutputValue | [0]' \
  --output text)
```

Generate a single-use code for the device. Codes expire after 15 minutes by default:

```bash
python3 manage_devices.py create-enrollment \
  --label "Tablet 1" \
  --enrollment-page-url "https://huyslab.github.io/vireps_tasks/device-enrollment.html"
```

The command prints a QR code and a 12-character fallback code. On the device:

1. Scan the QR code and open it in the browser that will run the experiments.
2. Tap **Approve device**.
3. Tap **Start data collection** to open the
   [task launcher](https://huyslab.github.io/vireps_tasks/).

If QR scanning is unavailable, open the
[device-enrollment page](https://huyslab.github.io/vireps_tasks/device-enrollment.html) and
type the fallback code. Hyphens, spaces and letter case do not matter. Clearing the site's
browser data removes its device identity, in which case it must be enrolled again.

List enrolled devices or revoke one with:

```bash
python3 manage_devices.py list
python3 manage_devices.py revoke <device-id>
```

See the [relay documentation](infrastructure/redcap-relay/README.md#enrol-a-tablet) for
more detail about enrollment security, expiry and revocation.

## Repository Structure

```
vireps_tasks/
├── index.html                   # Launcher: participant id + task, redirects to experiment.html
├── experiment.html              # Single-task entry used in the field
├── api/                         # Task registry and unified interface
│   ├── index.js                 # Main API entry point
│   ├── task-registry.js         # Task definitions, defaults and config documentation
│   ├── module-registry.js       # Module definitions for multi-task sittings
│   ├── messages.js              # Instruction messages for modules
│   └── utils.js                 # createTaskTimeline, CSS/sequence loading, orientation gate
├── tasks/                       # One directory per task family
│   ├── card-choosing/           # PILT, WM and their test phases
│   ├── control/                 # Control task
│   ├── delay-discounting/
│   ├── go-no-go/                # Faces go/no-go (see its own README)
│   ├── max-press-test/
│   ├── open-text/
│   ├── pavlovian-lottery/
│   ├── acceptability-judgment/  # Post-task acceptability ratings
│   ├── piggy-banks/             # Vigour and PIT
│   └── reversal/
├── core/
│   ├── utils/                   # Shared helpers: data handling, validation, quiz, setup
│   ├── jspsych/                 # jsPsych library and plugins
│   └── styles/                  # Shared participant-facing visual theme
├── assets/
│   ├── images/                  # Task images
│   └── sounds/                  # Task audio
├── examples/                    # One runnable HTML page per task
└── validation/playwright/       # Device-matrix rendering, journey and data-invariant tests
```

## How to Build an Experiment

### Creating Experiments is Simple

**If you don't need to modify task behavior**, creating an experiment is straightforward - you just need to write an HTML file that loads the required dependencies and calls the API functions. The framework handles all the task logic, timing, and data collection automatically.

**You have two main approaches:**
1. **Individual Tasks**: Build experiments by combining individual tasks using `createTaskTimeline()`
2. **Modules**: Use collections of tasks using `createModuleTimeline()` 

### Approach 1: Individual Tasks

This approach gives you maximum flexibility to customize which tasks to include and their order.

#### Steps to Create an HTML Experiment File

1. **Set up HTML structure**: Create a basic HTML page with a display element for jsPsych

2. **Load dependencies in the `<head>`**:
   - jsPsych core library (`jspsych.js`)
   - Required jsPsych plugins (varies by task)
   - Task-specific plugin files (check task requirements)
   - Core utilities as ES6 modules
   - CSS files (jsPsych core, shared theme, then task-specific styles)

3. **Initialize jsPsych** with display settings and completion handlers

4. **Create experiment logic**:
   - Import API functions (`createTaskTimeline`, `getTaskInfo`, etc.)
   - Use `createTaskTimeline()` to generate task timelines with optional configuration
   - Combine multiple tasks by concatenating their timelines
   - Add experiment entry/exit (fullscreen, etc.)

5. **Run the experiment** using `jsPsych.run()`

#### Single vs Multiple Tasks

- **Single Task**: Call `createTaskTimeline()` once with your desired configuration
- **Multiple Tasks**: Call `createTaskTimeline()` for each task and combine the resulting arrays into one timeline
- **Task Order**: Simply arrange the timeline arrays in the order you want tasks to appear

### Approach 2: Predefined Modules

Modules are predefined collections of tasks designed to be completed in a single sitting. They include task sequencing, instruction messages, and standardized configurations. The experimenter selects a session number and module on `index.html`; the modules may be run after an experimenter-determined break or on different days.

#### Available Modules

- **`module_1`**: Reversal, acceptability ratings, Faces Go/No-Go, acceptability ratings
- **`module_2`**: Maximum press rate through the post-PILT test from the original full battery, with acceptability ratings after each task
- **`questionnaires`**: STAI, ARI, BIS, and STAXI-2, in that order
- **`full_battery`** and **`screening`**: Legacy module definitions retained for API compatibility

#### Using Modules

```javascript
// Import module functions
import { createModuleTimeline, getModuleInfo, listModules } from '/api/index.js';

// Get information about available modules
console.log(listModules());
console.log(getModuleInfo('module_1')); // Detailed module information

// Create timeline for a module
const timeline = await createModuleTimeline('module_1', {
    session: 'wk2',
    sequence: 'wk2',
    stimulus_session: 2
});

// Run the experiment
await jsPsych.run([enterExperiment, ...timeline, exitFullscreen]);
```

#### Module Configuration

Modules support three levels of configuration (in order of precedence):
1. **Module-level config**: Applied to all tasks in the module
2. **Element-level config**: Applied to specific tasks within the module 
3. **Runtime config**: Passed to `createModuleTimeline()`, overrides all others

```javascript
// Module definition example (from module-registry.js)
{
    name: "Screening Module",
    moduleConfig: {           // Applied to all tasks
        session: "screening",
        sequence: "screening"
    },
    elements: [
        { type: "task", name: "PILT", config: { present_pavlovian: false } }, // Task-specific config
        { type: "instructions", config: { text: "start_message" } }
    ]
}

// Runtime configuration overrides everything
const timeline = await createModuleTimeline('screening', {
    session: 'custom_session'  // This will override moduleConfig.session
});
```

#### Creating Custom Modules

You can define your own modules in `api/module-registry.js`:

```javascript
export const ModuleRegistry = {
    my_custom_module: {
        name: "My Custom Module",
        moduleConfig: {
            session: "custom",
            sequence: "wk0"
        },
        elements: [
            { type: "instructions", config: { text: "start_message" } },
            { type: "task", name: "PILT" },
            { type: "task", name: "control", config: { max_instruction_fails: 5 } },
            { type: "task", name: "open_text" },
            { type: "instructions", config: { text: "end_message" } }
        ]
    }
};
```

### Required Files and Dependencies

**For every experiment, you must include:**

1. **jsPsych core files**: Always load `jspsych.js` and required plugins
2. **Core utilities**: Load `/core/utils/index.js` as a module
3. **Task-specific files**: Check each task's requirements in the task registry
4. **CSS files**: Include `jspsych.css`, then `/core/styles/theme.css`, then task-specific stylesheets. The shared theme keeps participant-facing typography, instructions, buttons, and feedback consistent; task styles remain responsible for stimuli and task-specific layouts.

**Task-specific requirements** (check `api/task-registry.js` for complete details):
- **PILT/WM**: Requires `plugin-card-choosing.js` and `styles.css`
- **Control**: Requires multiple control plugins and `styles.css`
- **Vigour/PIT**: Requires piggy-banks plugins and `styles.css`
- **Delay Discounting**: Requires only core plugins and `styles.css`

### Task Configuration

Each task accepts a configuration object to customize behavior. If you don't need to change anything, you can use the default settings by passing an empty object `{}` or omitting the configuration entirely.

**Example configurations for different tasks:**

```javascript
// PILT with custom settings
const piltConfig = {
    task_name: "pilt",
    n_choices: 2,
    valence: "mixed",           // "mixed", "reward", "punishment", "both"
    present_pavlovian: true,
    sequence: 'wk0',
    include_instructions: true
};

// Control task with custom timing
const controlConfig = {
    session: "wk0",
    max_instruction_fails: 3,
    default_response_deadline: 4000,
    long_response_deadline: 6000
};

// Delay discounting with default settings (just pass empty object)
const ddConfig = {};
```

### Getting Task Information

Use `getTaskInfo()` to explore available configuration options:

```javascript
const taskInfo = getTaskInfo('PILT');
console.log(taskInfo.configOptions);  // Shows all available config options
console.log(taskInfo.defaultConfig);  // Shows default values
```

## API Reference

### Core Functions

#### Individual Tasks
- `createTaskTimeline(taskName, config)` - Creates a timeline for the specified task
- `getTaskInfo(taskName)` - Returns task information including configuration options
- `listTasks()` - Returns array of all available task names
- `getTask(taskName)` - Returns the complete task object from registry

#### Modules (Multi-Task Collections)
- `createModuleTimeline(moduleName, config)` - Creates a timeline for an entire module
- `getModuleInfo(moduleName)` - Returns module information including task sequence
- `listModules()` - Returns array of all available module names
- `getModule(moduleName)` - Returns the complete module object from registry

#### Messages and Instructions
- `getMessage(moduleName, messageKey, settings)` - Retrieves instruction messages for modules

### Utility Functions

- `enterExperiment` - Standard fullscreen entry point for experiments
- Various bonus calculation, data handling, and resumption utilities in `/core/utils/`

### Task Names

Use these exact strings when calling `createTaskTimeline()`:
- `'PILT'`, `'WM'`, `'post_learning_test'`, `'post_PILT_test'`, `'post_WM_test'`
- `'delay_discounting'`, `'vigour'`, `'vigour_test'`, `'PIT'`
- `'dynamometer_calibration'`, `'dynamometer_vigour'`, `'dynamometer_max_strength'`, `'dynamometer_PIT'`
- `'control'`, `'max_press_test'`, `'pavlovian_lottery'`, `'open_text'`
- `'reversal'`, `'go_no_go'`, `'self_report'`, `'acceptability_judgment'`

### Module Names

Use these exact strings when calling `createModuleTimeline()`:
- `'module_1'` - Reversal and Faces Go/No-Go
- `'module_2'` - Linked learning and effort tasks
- `'questionnaires'` - STAI, ARI, BIS, and STAXI-2
- `'dynamometer'` - Dynamometer calibration followed by vigour
- `'dynamometer_pit'` - Dynamometer calibration followed by PIT
- `'full_battery'` - Complete RELMED task battery 
- `'screening'` - Shortened screening version

## Examples

Complete working examples are available in the `examples/` folder:

### Individual Task Examples
- `PILT.html` - Card choosing learning task
- `control.html` - Control-seeking task  
- `delay-discounting.html` - Intertemporal choice task
- `vigour.html` - Action vigour task
- And more...

Each example demonstrates proper file loading, API usage, and task configuration for that specific task type.

### Module Example
- `experiment.html` - Complete module-based experiment using `createModuleTimeline()`

This entry point shows how to:
- Load all required dependencies for multiple tasks
- Use URL parameters supplied by `index.html` to select `module_1`, `module_2`, or `questionnaires`
- Map Session 1–5 to the week-specific task sequences and face stimulus sets
- Handle module configuration and timeline creation
- Support simulation mode for testing

**Key features demonstrated:**
```javascript
// Module timeline creation
const timeline = await createModuleTimeline(moduleName, settings);

// Complete experiment structure
const fullTimeline = [
    enterExperiment,
    ...timeline,
    exitFullscreen
];
```

## Testing

Cross-device checks live under `validation/playwright/`, in three parts:

- **Rendering matrix** (`*-rendering.spec.js`, `support/render-check.js`): runs each
  covered task from its `examples/` page under jsPsych's simulate mode across all 21
  device projects — common phones, tablets and desktop browsers — asserting it renders
  (no console errors, nothing collapsed or overflowing, the rotate gate showing only
  where expected). Covers vigour, reversal, PILT, WM and go/no-go.
- **Journey checks** (`*-journey.spec.js`, `support/journey-check.js`): a real,
  non-simulate run — actual clicks, taps and keypresses through the instructions — on a
  curated subset of 5 devices, reaching checkpoints simulate mode auto-advances past.
  These are slow by design and carry their own longer timeout.
- **Data invariants** (`data-*.spec.js`, plus `go-no-go-audio.spec.js`), on one
  desktop project: properties that are engine- and viewport-independent, such as the
  go/no-go stimulus manifest's balance guarantees, and that per-trial data columns are
  not clobbered by entry-time device logging.

Both of the first two save a screenshot per device/checkpoint to
`validation/playwright/screenshots/`.

```bash
npm install
npx playwright install        # first time only, downloads browser binaries
npm run test:e2e              # everything
npm run test:e2e:report       # last run's HTML report, including screenshots
```

Run a subset with `npx playwright test --project="iPhone 14"`,
`--project="iPhone 14 (journey)"` or `--project="data invariants"` (see
`playwright.config.js` for the device list).

Run the simulated-data analysis with `npm run sim:data && npm run sim:analyse`.
`SIM_N` and `SIM_ACCURACY` set the participant count and accuracy for data generation
and default to 3 and 0.75. The analysis reads the latest complete run and writes
`validation/analysis/output/sim_report.md`. Use `npm run sim:analyse:local` to run
with local R instead of the RELMED Docker image.

The simulations are seeded, so the same task code always produces the same data and
report. The **Data checks** workflow (`.github/workflows/data-checks.yml`) runs the data
invariants, the simulations and the analysis on every pull request and push to `main`,
and commits the report to [`validation/analysis/report/`](validation/analysis/report/)
whenever it changes. Open that folder on GitHub to see the latest report with its
plots; a changed report means a task's recorded data changed.

Two things worth knowing before trusting a red run:

- The static server is `python3 -m http.server`. Under full parallelism it can be
  starved, and the failure surfaces as an unrelated task timing out. If something fails
  only in a full run, re-run it alone or with `--workers=4` before believing it.
- The go/no-go rendering test passes `skip_instructions=1`, because its instructions and
  practice take ~20 s to auto-advance under simulate. Its journey deliberately walks
  them instead.
