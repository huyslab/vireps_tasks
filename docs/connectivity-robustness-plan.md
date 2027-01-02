# Plan: robustness to spotty connections

Status: in progress. Done: A2, A3, A5, A6 and A7 (huyslab/vireps_tasks#29, released as
1.0.0); B1-B7 (huyslab/vireps_tasks#30, released as 1.1.0, relay deployed 2026-12-14;
notes under each item). Phase C: Modules 1 and 2 and the Questionnaires module are
resumable (notes in "Module 1, as built", "Module 2, as built" and "Questionnaires module,
as built", at the end of phase C), the old RELMED path is gone (C8), and phase D's tests
exist. A1 and A4 were not built, because A2 and A3 cover them: the offline copy holds every
file of the site, and a data-collecting session does not start until the copy is complete.
Left: the drill on a study tablet (`docs/tablet-drill.md`).
Written 2026-12-11 against branch `claude/task-progress-bar` (`ecb1c46`).

## Ground rules

These come from the brief and decide every design choice below.

1. **Never repeat a trial.** A trial that produced data, or started and was cut off, is
   never shown again in the same sitting.
2. **Multi-block task interrupted:** continue at the start of the next block. The rest of
   the interrupted block is skipped and logged.
3. **Single-block task interrupted:** continue at the next trial if the session is back
   within 30 s. Otherwise skip the rest of the task and go on to the next module element.

Two more follow from them:

4. **Never start a task that is not fully loaded and checked.** A task that fails halfway
   because an image did not arrive can only be skipped, never rerun.
5. **Never lose a completed trial's data.** Under rule 1 a lost trial cannot be collected
   again.

## Where things stand

### Already robust

- **The outbox** (`core/utils/data-queue.js`). Saves go to IndexedDB first. A separate
  sender delivers them with backoff, a version guard and an in-flight lease. A dropped
  connection after a save costs nothing.
- **Startup checks** (`experiment.html`): device approval (an unreachable status service
  counts as approved), a real write probe of IndexedDB, and the unsent-data notice.
- **Module build before the first trial.** `createModuleTimeline` loads every task's CSS
  and sequence script up front (`api/utils.js`, `Promise.all`).
- Single-tab lock, screen wake lock, `beforeunload` guard.

### Gaps

| # | Gap | Where | Effect on a spotty connection |
|---|---|---|---|
| G1 | No offline copy of the app. No service worker; GitHub Pages' HTTP cache lasts about 10 minutes. | site-wide | A reload, crash or relaunch while offline shows the browser's offline page. The sitting is lost. |
| G2 | Images and audio are preloaded per task, when the task starts. | `createPreloadTrial` in `core/utils/setup.js`, card-choosing `utils.js` | Go/no-go faces are fetched after the reversal task, often 10+ minutes into the module, whatever the connection is like by then. |
| G3 | Preload failures are silent. Every preload sets `continue_after_error: true` and no `max_load_time`. | `core/utils/setup.js:158`, `tasks/card-choosing/utils.js:434,557` | A stalled connection hangs on a loading bar indefinitely. A failed image becomes a broken image in a trial. |
| G4 | Silent build fallbacks. | `api/utils.js:51` (CSS), `api/utils.js:68-71` (sequence: "continuing without it") | A task can run unstyled or without its trial sequence. |
| G5 | Trials between saves exist only in memory. Trial-level `updateState(…, false)` calls do not save. | e.g. `tasks/reversal/task.js:109`, `tasks/control/utils.js` | A crash loses every trial since the last block or task start. Under rule 1 those trials are gone for good. |
| G6 | No resumption. A reload gets a new `module_start_time`, so a new `record_id`, and the module restarts at element 0. | `enterExperiment` in `core/utils/setup.js` | Every trial already done is repeated. |
| G7 | The existing resumption code is RELMED legacy and nothing drives it. It expects a parent window to post state back, or a `?state=` URL parameter. | `core/utils/resumption.js`, `window.last_state` in reversal, control and pavlovian lottery | Looks like a safety net, but is not one. |
| G8 | The outbox deletes a snapshot once REDCap confirms it. | `dequeueIfUnchanged` | After an upload the device holds no copy of the sitting to continue from. |
| G9 | Randomisation at build time is unseeded, and tasks build concurrently. | `Math.random`, `Promise.all` in `createModuleTimeline` | A rebuilt timeline differs from the original, so "the next block" would be a different block. |
| G10 | Staff cannot see whether the module's data has left the device. | end screen in `experiment.html` | Tablets are handed on, or put away offline, with data still queued. |

## Per-task resumption profile

How each task in the study modules falls under the rules. "Unit" is the proposed
classification. Where it is not obvious, it is an open decision (see the end).

| Task | Structure today | Unit | State to restore on resume | Loading and saving issues found |
|---|---|---|---|---|
| `reversal` | Up to 150 trials. 30 criterion-based reversal episodes (`block`), no breaks | **single** (decision 7) | criterion count and trial total, both rebuildable from data | saves every 40 trials; resume code reads `window.last_state`, which nothing sets |
| `go_no_go` | Practice loops, an unbounded quiz loop, then **2 blocks × 120** with no break | **block** (2; decision 8) | none; face assignment is seeded by participant ID | stimulus manifest `fetch`ed at build; faces and sounds preloaded at task start; the `block_N_start` checkpoint is set via a timeline-level `on_start`, which trials with their own `on_start` (the main trial) do not inherit, so it never fires for them |
| `PILT` | Quiz loop, then 15 blocks × 10 | **block** (15) | early-stop flag (`skipThisBlock`, last 5 choices), warnings, bonus; all rebuildable | **card images are preloaded per block, mid-task**; demo-practice images not preloaded |
| `post_PILT_test` | 15-trial Pavlovian block, then 4 × 15, back to back | **block** (5) | confidence-every-4th counter, rebuildable | saves only at instructions and test start |
| `pavlovian_lottery` | 30 trials | single | none (reel shuffle is display-only) | **no save after the first trial**: all 30 trials live only in memory until PILT starts |
| `max_press_test` | Instructions, up to 2 attempts, feedback | single | `avgSpeed` (used only inside the task) | none |
| `vigour` | 36 trials × ~7 s | single | `total_reward`, `total_presses`, `trial_number` (module-level counters, also in data); the task's own `rng_seed` | **calls `setSeed` itself** with a fresh seed, replacing `Math.random` for the rest of the module |
| `PIT` | 72 trials | single | same counters as vigour | relies on `piggy-bank.png` and the tail image having been cached by vigour |
| `vigour_test` | 9 trials | single | none | **no preload**: two images load lazily |
| `dynamometer_calibration` | Connect, instructions, 7 s trial, repeat until success | single | calibration value (in `sessionStorage`, so it survives a reload) | **`clearGripCalibration()` runs at timeline build**, so rebuilding to resume would wipe it; Bluetooth must reconnect after any reload |
| `dynamometer_vigour` | 27 trials | single | as vigour, plus the calibration | `setSeed` as vigour; `gateGripGame` **sends the page to `index.html`** if no calibration is found |
| `dynamometer_max_strength` | 10 squeezes, retry loop | single | none | saves only at the end |
| `acceptability_judgment` | 3 Likert items | single | none | **no saves at all** (the break-save test exists for this reason) |
| `self_report` | 4 questionnaires (STAI 20, ARI 7, BIS 30, STAXI-2 57) with a Back button | **block** (4; decision 2) | cursor position and `superseded` answers, rebuildable from data | saves every 5 items |

Points from this inventory that change the plan:

- **Designed loops are not interruptions.** Quizzes, practice-to-criterion, retakes and
  the questionnaire Back button repeat screens on purpose. Rule 1 governs what happens
  after an interruption, not these loops. `trial_uid` must include the loop iteration,
  so that a designed repeat is not mistaken for a duplicate.
- **Dependencies between elements.** `dynamometer_vigour` cannot run without a
  calibration, and `vigour_test` tests what `vigour` taught. Skipping an element must
  also skip the elements that need it. Elements gain `requires: [...]`.
- **The grip tasks need a reconnect step on resume.** The Bluetooth handle does not
  survive a reload. `clearGripCalibration()` must move from build time to the start of
  the calibration trial, and `gateGripGame` must fall back to "skip this element"
  instead of navigating away.
- **Two tasks already call `setSeed`** (`vigour`, `dynamometer_vigour`). C4's seeding
  has to wrap them: the task's `rng_seed` is derived from the sitting seed rather than
  drawn fresh, and the next element reseeds as usual.
- The existing `resumptionRules` in `api/task-registry.js` have effect only for PILT and
  WM, through the unused `?state=` path. They are replaced, not extended (C8).

## Phase A: load everything before the participant starts

**A1. One asset manifest per task.** Each registry entry gains
`getAssets(settings) → { images, audio, video, css, scripts, data }`. The lists come out
of the preload trials and instruction HTML that hold them today. `data` covers fetched
JSON such as go/no-go's stimulus manifest. `createModuleTimeline` takes the union for
the module. The per-task and per-block preload trials (PILT has one per block) are
deleted: one gate replaces them (A3). Known gaps the manifest must close: PILT
demo-practice images, `vigour_test`'s two images, and the piggy-bank images `PIT`
assumes are already cached.

**A2. A service worker for an offline copy of the app** (`sw.js` at the site root,
scope `./`).

- *Precache the app shell*: entry HTML, `api/`, `core/utils/`, the jsPsych files the
  entry pages load, `tasks/**/*.js|css`, manifest and icons.
- *Cache study assets*: every asset any study module uses, across all five sessions,
  so one preparation covers every participant the tablet will see. Card-choosing stimuli
  are 69 MB in total, but a module and session uses a subset. The manifest will give the
  real figure; it is expected to be tens of MB, which Cache Storage holds comfortably
  with `navigator.storage.persist()` (already requested for the outbox).
- *Strategy*: cache-first for static files. Network-only for the relay and device-auth
  endpoints, which are never cached.
- *Versioning*: `scripts/build-offline-manifest.mjs` writes `offline-manifest.js`: the
  release version, a SHA-256 fingerprint per file, and one version hash over the lot.
  It is not committed. The Pages deploy workflow (`.github/workflows/pages.yml`)
  generates it from exactly the files it publishes, so it cannot drift from them and
  does not depend on the Release workflow succeeding. Files GitHub Pages' Jekyll build
  never publishes (names starting with `_` or `.`) are left out.

This one change fixes G1. The installed app can then start, reload and resume with no
network at all.

**How a code update reaches a tablet.** The offline copy is versioned as a whole.

1. *Detection.* Whenever the app is opened online, the browser rechecks `sw.js` and the
   `offline-manifest.js` it imports, bypassing the HTTP cache
   (`updateViaCache: 'none'`). Every release changes the manifest, so every release is
   seen.
2. *Background download.* The new version installs into its own cache
   (`vireps-offline-<hash>`) while the tablet keeps running from the current one. Files
   whose fingerprint is unchanged are copied from the current cache, so a code release
   downloads a few MB and the images come down once.
3. *All or nothing.* Every downloaded file is checked against its fingerprint. A failed
   download, or a file fetched while GitHub Pages is halfway through a deploy, fails the
   install, and the current version stays intact. Files already fetched stay in the new
   cache, so the next attempt continues rather than starting again.
4. *Switching only at a safe moment.* The new version waits. It takes over only on the
   launcher, when no experiment page is open; once the sitting journal exists (B1), also
   only when no sitting is open (C6). A sitting therefore always finishes, or resumes, on
   the version it started with. The journal records `app_version`; resuming on a
   different version skips the in-progress task rather than risk a different trial
   sequence. The old cache is deleted only after the switch.
5. *Visible to staff.* The launcher panel (A7) shows the running version and whether an
   update is downloading or ready. Every snapshot records `app_version` and the offline
   copy's version hash, so sessions run on an old version can be found afterwards.

Consequences to plan for:

- A tablet only updates when it is opened online. One kept offline runs its old version
  indefinitely; "Prepare this device" at the start of the day also picks up updates.
- Rolling back means releasing the reverted code as a new version. In an emergency, a
  release of `sw.js` that deletes its caches and unregisters itself returns every tablet
  to loading from the network the next time it is opened online.
- A fix never reaches a session already running. That is by design.
- The offline copy is off on `localhost` and `127.0.0.1`, so development and the
  existing Playwright suites always see current code. A dedicated spec switches it on.
- The release stamp in `.releaserc.json` currently edits a `version: "..."` string that
  no longer exists in `experiment.html`, so no version is recorded anywhere. It moves to
  `core/utils/app-version.js`.

**A3. A start gate in `experiment.html`, before `enterExperiment`.** A staff-facing
"Preparing session" screen with an n/N progress bar. For every asset in the module
manifest:

- fetch it (served by the service worker when cached);
- verify it: `img.decode()` for images, decode to an `AudioBuffer` for audio (jsPsych
  plays through Web Audio), load success for scripts and CSS;
- on failure, retry with backoff (3 tries, 15 s timeout each).

If anything still fails, stop. Name the missing files and offer **Retry**. Never start
partly loaded. This replaces `continue_after_error: true` (G3).

**A4. Hold assets for the whole sitting.** Keep the decoded `Image` objects and audio
buffers referenced from one module-level map, so memory pressure cannot evict them. With
A2 in place, an eviction would be a cache hit anyway.

**A5. Turn the silent fallbacks into failures** (G4). A missing sequence or stylesheet
stops the gate with a named error, just as a missing image does.

**A6. No-network invariant test.** In Playwright, record every request, pass the gate,
take the context offline, and run each study module in simulation. The test fails on any
request after the gate other than the relay or device-auth endpoints. It catches assets
that tasks fetch lazily, such as images inside instruction HTML or `new Audio()`, which
the manifest would otherwise miss.

*Done* (`validation/playwright/data-offline-modules.spec.js`), with the site's server
stopped before the module opens rather than after the gate, and in jsPsych's visual
simulation, which draws every screen (the data-only one never asks for a picture). It found
one: the squirrel game preloaded its pictures from `assets/images//reversal/`. The site
serves that address, so nothing showed online, but it is not in the offline copy. With no
connection the preload failed and the game went on, its trials using the right address. On a
connection that stalled, the module stuck on the loading screen before the game, since
preloads have no time limit of their own. Screens that a simulated participant never
reaches, such as warnings, are not covered.

Each run is checked task by task, against the study's design written out in
`support/full-run.js`: every module element ran to its end, and every task has all its
trials, numbered in order, with their responses and rewards. A changed design has to be
changed there too. Once the connection is back, the uploaded record must equal the page's
rows field by field. So must the record of every resumed sitting (`expectOneSitting`).

**A7. "Offline ready" panel on the launcher.** It shows the app version cached, assets
cached per module (sessions 1-5), and the unsent-data count. A **Prepare this device**
button fills the cache. Staff run it at the start of the day on good Wi-Fi; the SOP
gains that step.

## Phase B: never lose a completed trial

**B1. A sitting journal** (`core/utils/sitting-journal.js`): an IndexedDB store kept
apart from the outbox. One entry per sitting:

```
record_id, participant_id, session, module, module_start_time, app_version, seed,
status: open | completed | abandoned,
last_alive,                       // heartbeat
position: { element, block, trial_uid },
elements: [ { index, status, started_at, ended_at } ],
segments: [ { n, started_at, ended_at, end_reason, resumed_at, gap_ms } ],
skipped:  [ { element, block, trial_uids, reason } ],
carried:  { …task state needed to continue, see C5 },
trials:   [ …jsPsych data rows ]  // appended per trial
```

Each finished trial is appended through jsPsych's `on_data_update`: one small write
per trial. A crash then costs at most the trial in progress (G5). The heartbeat updates
`last_alive` every 2 s and at every trial end.

*Done.* Stored as four IndexedDB stores rather than one entry with arrays, so a
per-trial write never rewrites the sitting: `sittings` (who and what, written at open and
close), `entries` (one row per trial or interaction event, keyed
`[record_id, kind, index]`), `snapshots` (the last full snapshot) and `heartbeats`.
`seed`, `position`, `elements`, `segments`, `skipped` and `carried` wait for phase C,
which is what uses them.

**B2. Snapshots are built from the journal.** `saveDataREDCap` sends every segment's
trials, not only what is in jsPsych's memory. The `record_id` stays
`participant_moduleStartTime` across resumes. REDCap therefore keeps one row per
sitting, its data file is always complete (the relay overwrites it on every import), and
the completion email still fires once. The outbox is unchanged and stays the only sender.

*Done, for the one-segment case.* Rows cannot come from the journal alone: tasks call
`jsPsych.data.addProperties` (warning counters and the like), which rewrites a field on
every earlier row in memory but not in the journal. So during a sitting snapshots are
still taken from jsPsych's memory, and the journal keeps each one after the outbox has
sent and deleted it (G8). When a page closes before its module ends, the next VIREPS page
(launcher or session) rebuilds the sitting and queues that under the same `record_id`,
with a `recovery` note inside `data`. Until phase C, that ends the sitting. Phase C
extends the same rebuild to several segments.

A rebuild only ever adds to what REDCap holds:

- It starts from the snapshot the outbox last accepted for the record. That is the
  outbox's own copy while queued, or once sent, the journal's copy of that same version.
  The outbox notes each accepted snapshot (version, and whether it was the final one) in
  the same transaction that stores it. Trials and interaction events journalled after it
  are added.
- If the journal has no copy of that version (its write failed), nothing is rebuilt:
  rows REDCap holds would be replaced with older versions of them, a final score among
  them.
- If the outbox cannot be read, the sitting waits for the next try, and the launcher
  says *Unknown* until it has been checked.
- The rebuild keeps the completion request only if the outbox accepted a final snapshot.
- The queue is written conditionally: only if the note is still the version read.
- On the launcher, nothing is queued or sent from a device the relay has confirmed is
  not approved; the panel says the data is held on the device.

**B3. Snapshot cadence.** Keep outbox snapshots at block and task boundaries, which
suits the network. Also snapshot on `pagehide` and `visibilitychange → hidden`, the last
moment Android reliably gives a page. Per-trial durability comes from the journal, not
from more uploads.

*Done.* One snapshot per hide (pagehide usually follows `visibilitychange`), none after
the module's final save.

**B4. Retention.** A journal entry is kept until the completed snapshot for its
`record_id` is confirmed sent, then for 7 days, then purged. Abandoned sittings follow
the same rule. Cap at 20 sittings per device.

*Done,* with the 7 days counted from when the sitting ended. A sitting still in the
outbox, or whose upload state cannot be read, is never purged. Runs after recovery, on
every launch.

**B5. React to the network coming back.** Call `flushQueue()` on the `online` event and
on `visibilitychange → visible`, and reset the backoff. Today the sender can sit out up
to 30 s of backoff after the link returns.

*Done.*

**B6. Measure snapshot size before changing anything.** A full Module 2 snapshot is
resent whole on every save, with a 30 s request timeout. On a weak link a large body may
never get through. Measure the final Module 2 payload. If it is over roughly 300 KB,
gzip it in the browser (`CompressionStream`, base64 in the `data` field) and decompress
in the relay, with relay tests. Otherwise leave it.

*Measured* (2026-12-12, full modules in jsPsych simulation, final snapshot as sent):

| Module | Trials | Request body | Trial data gzipped |
|---|---|---|---|
| Questionnaires | 127 | 80 KB | 5 KB |
| Module 1 | 443 | 382 KB | 10 KB |
| Module 2 without grip device | 481 | 474 KB | 18 KB |
| Module 2 | 532 | 496 KB | 20 KB |

Modules 1 and 2 are over the line, and gzip shrinks the trial data about 25-fold, so
compression is worth doing.

*Done.* `sendOnce` in `core/utils/data-queue.js` sends any snapshot whose `data` is over
16 KB as `{ encoding: 'gzip-base64', content }`. The relay unpacks it (`unpack_data` in
`infrastructure/redcap-relay/lambda_function.py`), so REDCap's file is unchanged.
Compression happens at sending time: the outbox, the journal and recovery keep the plain
payload. Module 1's final upload goes from 318 KB to 12 KB (measured 2026-12-14);
Module 2's, by the measurement above, to about 25 KB.

The two can be deployed in either order. A relay from before this change answers a
compressed snapshot with 400 `Record data must be a string`; the app then resends it
plain at once and stays plain for the rest of the page. Compression starts once the new
relay is deployed.

**B7. Upload status on the end screen** (G10). A staff line under the participant
message: *Saved on this device ✓ · Uploaded ✓*, or *Waiting for a connection: keep the
app open on Wi-Fi, or reopen it later*. It polls the outbox for this `record_id`.

*Done* (`core/utils/upload-status.js`). It also says when the final save failed, and when
the upload queue cannot be read, rather than implying the data is safe.

## Phase C: interruptions and resumption

**C1. What counts as an interruption.** The page stopped running the timeline: a reload,
the app killed by Android, a crash, a reboot, or the app closed. It is detected at the
next launch by an `open` entry in the journal. The gap is the resume time minus
`last_alive`.

**C2. Trial identity.** Every data-producing trial gets a stable
`trial_uid = element_index:task:block:trial`. The journal's set of completed `trial_uid`s
is the single source of truth for what not to show again. The final data must contain no
duplicate `trial_uid`: a Playwright invariant and an analysis check.

**C3. The rules, applied per module element.**

| Interrupted during | Resume at | Logged as skipped |
|---|---|---|
| A completed element | next element | nothing |
| Instructions or a break screen (no responses) | the same element, from its first page | nothing |
| Multi-block task, between blocks | next block | nothing |
| Multi-block task, inside block *k* | block *k*+1, or the next element if *k* was last | rest of block *k* |
| Single-block task, gap ≤ 30 s | the trial after the last completed one | the trial in progress, if any |
| Single-block task, gap > 30 s | next element | rest of the task |
| Practice, quiz, or in-task instructions | see open decision 1 | |

A resumed block opens with a short participant screen: *Welcome back, let's carry on
with the [game name]*, plus a one-line reminder of the task's response rule supplied by
the task (`resumeReminder`).

**C4. Deterministic rebuild** (G9). The journal stores a per-sitting `seed`. Before
each task's `createTimeline`, call
`jsPsych.randomization.setSeed(hash(seed, element_index))`; jsPsych 8 replaces
`Math.random` globally, which covers direct `Math.random` calls in task code. Seeding per
element removes the dependence on the order in which the concurrent builds happen to
finish. Reseed at every block start with `hash(seed, element_index, block)`, so a resumed
block draws the same runtime randomness it would have drawn. The journal also stores a
hash of each task's built trial list. On resume, if the rebuilt hash differs, the task is
treated as unresumable and skipped (logged), never run with a different sequence.

**C5. Carried state.** Each resumable task exports `restoreState(priorTrials, carried)`
to rebuild what later blocks depend on: running earnings, reversal criterion counters,
calibration values. Values that are hard to recompute (for example the dynamometer
calibration) are written to `journal.carried` when they are produced. The per-task
profile above lists what each task needs.

**C6. Resume flow.**

- The installed app always starts at `index.html`, so after a crash staff relaunch from
  the icon, not from the experiment URL. **The launcher must find the open sitting
  itself** and offer to resume it.
- Resume screen (staff): *Session for ABC123, Module 1, interrupted 18 s ago during the
  squirrel game, block 3. Tap Resume: the game continues from block 4.* For a
  single-block task it counts down: *Resume within 12 s to continue this game; after
  that it will be skipped.* The 30 s is checked at the tap, not at page load, so time
  spent on this screen counts.
- Launching another participant while a sitting is open warns first: *Resume*, or
  *Close it* (marks it abandoned, sends what it has, remaining elements skipped).
- Starting the same participant, session and module again on this device is refused,
  because it would repeat trials, unless staff insist (decision 12). Another device cannot know about it while offline; the
  SOP covers that, and REDCap can flag a second `record_id` for the same participant,
  session and module after upload.
- The resumed segment keeps the original `record_id` and `module_start_time`, re-arms
  the wake lock and refresh guard, and continues the progress bar from the right place.

**C7. Logging for analysis.** The payload gains a `resumption_log` field (segments,
gaps, end reasons, skips with reasons). Every trial row gets `segment`. Analysts can then
drop or model resumed blocks without reconstructing anything.

**C8. Remove the legacy path** (G7): `core/utils/resumption.js`, the
`window.last_state` parsing in reversal, control and pavlovian lottery, the `?state=`
parameter, and the RELMED `postToParent` state messages. They are replaced by one
contract in the task registry:

```js
resume: {
  unit: 'block' | 'single',
  blockOf: (trialData) => number,   // single-block tasks omit this
  restoreState: (priorTrials, carried) => object,
  resumeReminder: (settings) => string
}
```

### Module 1, as built

Module 1 (squirrel game, people game, their ratings, instruction screens) is resumable.
Other modules still run as before: the page offers to resume only a module whose every
task has a resume contract (`isModuleResumable`). Where the build departs from C1-C8:

- **Contract.** Each resumable task's registry entry has
  `resume: {unit, plan, game, reminder, timed?, onLongHide?}`. `plan` decides, from the
  element's rows, the trial in progress and the gap, whether the interrupted element
  restarts, continues (and from where) or is skipped. Plans are pure functions
  (`core/utils/resume-plan.js`, `tasks/*/resume.js`), unit-tested in
  `validation/unit/resume-plan.test.js`.
- **Trial identity (C2).** No `trial_uid` column: rows carry `module_element`, and each
  task's plan keys its own trials (`block:trial` for the squirrel and people games,
  `item_index` for the ratings). Trial indices carry on across segments, so every row of a
  sitting keeps a distinct `trial_index`, which the journal is keyed on.
  - A trial cut off by the interruption never wrote a row. As each trial starts, its data
    is read from jsPsych's trial node, as its row will carry it, with timeline variables
    resolved; the copy jsPsych passes to `on_trial_start` has them unresolved. The
    heartbeat carries it.
  - On resume, the cut-off trial is logged as a `trial_in_progress` skip with that
    identity, so every later segment's plan counts it as done too.
- **Rebuild (C4).** No seeding was needed: the squirrel game and the ratings have fixed
  sequences, and the people game seeds its face shuffle on the participant. Each
  element's structure fingerprint is stored when the sitting opens
  (`element_fingerprints`); if the interrupted element's rebuilt fingerprint differs
  (another app version), its rest is skipped as `changed_since_interruption`. Later
  modules with unseeded randomness still need C4's seeding.
- **Carried state (C5).** The earlier rows go back into jsPsych's memory ahead of the new
  segment's, so tasks that count from their own data (the squirrel game's trial count and
  warnings) carry on as they were. The `addProperties` values (warning counts and the
  like) travel in the heartbeat and are reapplied to every restored row, as
  `addProperties` would have done in memory. No Module 1 task needed `restoreState`.
- **Practice and quizzes (decision 1).** The people game's practice and quiz never run
  again: a resumed people game goes to its next main block behind the reminder screen.
  Practice counts as begun once a practice or quiz trial has started, and a block once its
  first trial has, even if that trial was cut off in an earlier segment. Interrupted on the
  instruction pages before practice, the game starts again from its first page.
  Interrupted on a block's reminder or prompts, before its first trial, that block runs.
- **Screen lock (decision 4).** In Module 1 only the people game is timed.
  - A timed task pauses the moment the page hides: the trial running then finishes, and
    nothing more starts, so no block moves on or ends unseen. Back within 30 s, it carries
    on.
  - After longer, the block that was running when the page hid is resolved before the
    task goes on. Inside block 1, the rest of the block is skipped and block 2 starts
    behind the reminder. Inside block 2, the task ends there and its ratings are skipped.
    During practice that has begun, practice ends and block 1 starts behind the reminder.
  - On instruction pages, on a block's reminder or prompts before its first trial, and in
    untimed tasks, a long hide is only logged.
- **Resume flow (C6).**
  - The launcher shows an interrupted session with **Resume** and **Close it**, and
    refuses to start a different participant, session or module until it is dealt with.
    Starting the same one goes to the experiment page, which offers to resume it.
  - The experiment page's staff screen names the participant, module, gap and element,
    says what Resume will do, and counts down to the 30 s while a single-block task can
    still carry on. The plan is decided again at the tap.
  - **Close it** takes a second tap. It queues what the sitting recorded and closes it as
    abandoned.
  - A sitting can be resumed for 12 hours after its last sign of life
    (`RESUME_WINDOW_MS`). After that the next recovery sends it and closes it.
  - A sitting whose final snapshot the outbox accepted is finished, even if the journal's
    record of that failed to save. It is never offered for resuming, and recovery sends
    what came after that snapshot and closes it as completed.
  - **Running a module again** (decision 12). The experiment page refuses a module this
    tablet has already run for the participant and session, finished or closed, and says
    when. *Run it again* takes a second tap (as *Close it* does), at least a second after the
    first, so a double tap never confirms (`second-tap.js`). A finished run is named even if
    a later repeat was left unfinished. The new record's first segment in the
    resumption log then has `repeat_of`, the earlier runs' `record_id`, module, status and
    end. Checked on the experiment page, so reloading the end screen is caught too.
    - A module that shares a game counts as the same one (`modulesSharingTrials`): Module 2
      with and without the grip. Ratings and calibrations may repeat.
    - A run that never reached a task (`task_started` in the journal's progress) repeats
      nothing and is not counted. One journalled before that was recorded counts.
    - When a run's data is purged (B4), a note of its code, session, module, times and
      status stays for a year.
    - Tests: `data-repeat-run.spec.js`, and the note in `data-sitting-journal.spec.js`.
  - Until it is resumed or closed, an interrupted sitting stays open. Recovery still
    queues what it recorded, so its data goes to REDCap either way.
  - **Version.** A sitting resumes on the version it started with.
    - While one can be resumed, no update installs: `sw.js` reads the journal and defers
      it, and the launcher says so. `sw.js` uses the journal's rule for what can be
      resumed (open, resumable, alive within 12 hours, not finished), so a sitting the
      launcher no longer shows never holds an update back.
    - An update whose download finished after a session started is refused too.
      Otherwise the browser would activate it by itself once that session's page was
      killed.
    - Neither page switches to a version already waiting (`keepCurrentVersion`).
- **Outbox (B).** Resuming needs what REDCap last received. A snapshot queued as a page
  closed (the hide-time save), then sent by the next page, used to leave the journal
  "behind" and the sitting unresumable. Now, when a snapshot is sent, the outbox moves its
  payload into the record's accepted note, in the same transaction that removes it from
  the queue. The note is forgotten with its sitting. Notes written by 1.1 lack the
  payload and fall back to the journal's copy.
- **Logging (C7).** `resumption_log` has `segments` (start time, app and offline-copy
  versions, gap, interrupted element, the plan's actions, a later segment's device
  info), `skips` (element, reason, what) and `hides`. Every row of a module run has
  `segment`. The record's top-level `device_info` stays the first segment's. In `skips`,
  `what` is one of:
  - `rest_of_block`, with `block`: a block cut short. Every such block has one, the last
    included, in every multi-block task, whether an interruption or a long hide did it.
    (Releases up to 1.4.1 gave an interrupted last block a `rest_of_element` entry only,
    with reason `last_block_interrupted`, or `hidden_over_30s` in the people game.)
  - `rest_of_element`: what was left of a task was not run. `reason` says whether the task
    was cut short (`gap_over_30s`, `hidden_over_30s`, `last_block_interrupted`,
    `changed_since_interruption`) or already done (`measured`, `last_block_finished`,
    `last_trial_finished`).
  - `rest_of_practice`: a long hide in the people game's practice or quiz, which goes on
    to block 1.
  - `trial_in_progress`, with `trial`: the trial on screen when the page closed.
  - `element`: a later element left out, because what it rates or needs was cut short.
- **Legacy (C8).** The squirrel game's `window.last_state` slicing is gone. `resumption.js`
  went with Module 2 (below).
- **Tests (D4-D6).** `validation/playwright/data-resumption.spec.js` interrupts Module 1
  in data-only simulation:
  - the squirrel game back within 30 s continues at the next trial; after 30 s it is
    skipped along with its ratings;
  - the people game continues at block 2 whatever the gap, and ends if block 2 was
    interrupted;
  - a trial cut off before its response is never shown again, after one interruption or
    two;
  - the people game interrupted on its instruction pages starts again, practice included;
  - a squirrel game interrupted after its last trial counts as done, whatever the gap, and
    is rated;
  - a long hide skips the rest of the people-game block it happened in, and only that
    block: nothing if it came during the block's last trial or on the next block's
    reminder;
  - a people game whose practice had begun goes on to block 1 after a second
    interruption;
  - the launcher's Resume and Close it.

  `data-offline-copy.spec.js` checks that no update installs while a sitting can be
  resumed, that one past its 12 hours holds none back, and that an update finishing its
  download during a session is refused. `data-sitting-journal.spec.js` checks that a
  finished module whose journal copy failed to save is closed, not offered for resuming.

  Each checks that there is one record, no trial is repeated, indices are distinct and
  `segment` is set.

### Module 2, as built

Module 2, with the grip and without it, is resumable, as is the grip-only `dynamometer`
module. Where the build departs from C1-C8, or from Module 1:

- **Units.**
  - Block tasks carry on at their next block whatever the gap: the card game (`PILT`, 15
    blocks) and its last round (`post_PILT_test`, 5 blocks: the Pavlovian block, then the
    four learned ones). Each block is a node of its own, skipped on resume by a
    `conditional_function`. Rows carry `n_blocks` (PILT), or `test_block` and
    `n_test_blocks` (the test, whose own `block` ids are mixed: "pavlovian", then 1-4), so
    a plan knows the last block without the sequence.
  - A block reports itself as it begins and as its trials end (`unitStarted`,
    `unitFinished`), before the card game's summary screen. Interrupted inside a block,
    the rest of it is logged as a `rest_of_block` skip. Interrupted after a block's trials
    (on its summary, say), nothing is cut short, and after the last block the task counts
    as done (`complete`, reason `last_block_finished`), so its ratings follow. The people
    game (Module 1) follows the same rule.
  - Single-block tasks follow the 30 s rule: the lottery, the piggy-bank games (vigour,
    PIT, and both with the grip) and the piggy-bank choices (`vigour_test`). Each trial
    carries its place in the task's fixed list (`prepilt_trial`, `trial_number`,
    `pit_trial_number`) and how many there are (`n_trials`; the ratings, `n_items`). A
    resumed task carries on after the furthest place reached, by place and not by stimulus,
    because PIT repeats trials exactly. One whose last trial had finished, on its closing
    screen say, counts as done whatever the gap (`complete`, reason `last_trial_finished`),
    so what needs it follows. The squirrel game (Module 1) follows the same rule, by its
    number of finished trials. The module-level counters these numbers came from are gone.
    So are the counts of rows across the whole store that drove the vigour test's save, the
    test's confidence schedule and the warm-up's retakes.
  - Restart-or-done (decisions 9 and 10): the tapping warm-up, the grip speed test and
    the grip strength test start again from their first screen. If they already had their
    measurement, a new plan action, `complete`, marks them done (a `rest_of_element` skip,
    reason `measured`) and the session goes on.
- **Instructions (decision 1).** The card game's instructions, practice and quiz are one
  node, skipped on resume. Interrupted on its instruction pages, the game starts again; in
  its practice or quiz, it goes on to block 1. The other tasks skip their instructions
  whenever they carry on. Vigour's instructions call `setSeed`, so on resume `Math.random`
  is not reseeded. Only simulated taps depend on it.
- **Carried state (C5).**
  - The piggy-bank games' running totals (`total_presses`, `total_reward`) carry on from
    the task's last row in the earlier segments, as its main trials begin.
  - The grip calibration lives in `sessionStorage`, which a new tab does not have. A
    contract may now have `restore({rows, config})`, run as a resumed sitting starts; the
    speed test's puts the value back from its result row.
  - `clearGripCalibration()` moved from build time to the start of the speed test, since
    a resume builds every element again.
- **Dependencies.** An element may name in `requires` the elements it needs
  (`api/module-registry.js`): the grip games need the speed test, and the piggy-bank
  choices need vigour (decision 11). As with a ratings element's task (decision 5), each
  must have run to its end, or the element is skipped as `required_task_not_completed`.
  The resume screen uses the same rule to say what comes next. `gateGripGame` still sends
  the page to setup when no calibration is stored. A resumed sitting never reaches that:
  a grip game runs only after a speed test that ran to its end, whose value `restore` put
  back.
- **Screen lock (decision 4).** The piggy-bank games are timed; the card game, its test,
  the lottery, the choices and the grip tests are not. Once a piggy-bank game's main
  trials have begun, a hide over 30 s skips the rest of it, and so what needs it (its
  ratings; after vigour, the choices). Before that a long hide is only logged
  (`cutShortOnLongHide`, `core/utils/module-run.js`), as it is on a resumed game's
  reminder and during or after its last trial: only a game with trials left to start is
  cut short. The skip is final. If the page closes before the game has ended, the next
  page finds it in the log and does not carry the game on, however short the gap.
- **Simulation.** Module 2 now completes in jsPsych's data-only simulation, which it could
  not before. `on_load` handlers that draw return early when nothing is displayed
  (`simulatingWithoutDisplay`), and the grip tests return fixed simulated measurements.
- **Fixes on the way.**
  - PIT preloads the piggy bank's images itself instead of relying on vigour, which may
    have been skipped or loaded before a reload.
  - The post-learning test set its warning count under the wrong key
    (`pilt_test_test_n_warnings`), so the count it kept went to NaN. It now starts at 0.
  - Its confidence schedule counted every `*_test` row, the vigour test's included. It
    now counts its own, so it no longer depends on what ran before. In Module 2 the
    questions move from after trials 2, 6, 10, ... to after 3, 7, 11, ...; still 19 in
    all (kept on 2026-12-21).
  - A trial cut off on an instruction page in an earlier segment no longer counts as a
    main trial begun (`singleUnitPlan`). A game interrupted there twice starts again
    instead of skipping its instructions.
- **Legacy (C8).** `core/utils/resumption.js` is gone, with every registry
  `resumptionRules` and the `window.last_state` slicing in the lottery and the shipping
  game (`control`). The RELMED `postToParent` messages went last: the state and
  `load_successful` messages, the `no_resume` markers, and the bonus sums that existed only
  to be sent. `updateState(name)` stays: it saves a snapshot at a checkpoint.
- **Tests.** `validation/unit/resume-plan-module-2.test.js` covers each Module 2 plan and
  dependency. `validation/playwright/data-resumption-module-2.spec.js` interrupts Module 2
  in data-only simulation:
  - the lottery and vigour back within 30 s carry on at their next trial, vigour with its
    totals intact; vigour after 30 s is skipped with its ratings and the choices;
  - a PIT trial cut off is not shown again, though an identical later trial is;
  - vigour and the lottery interrupted after their last trial count as done, whatever the
    gap, and vigour is rated;
  - a long hide in vigour skips the rest of it, still so if the page then closes, and
    nothing if it came during the last trial;
  - the card game and its last round carry on at their next block;
  - the tapping warm-up starts again until measured and counts as done after;
  - the grip games run after a speed test measured before the interruption, in a new
    tab; the strength test interrupted mid-way starts again.

  The harness is shared with Module 1's spec (`validation/playwright/support/resumption.js`).
  Its new `tamper` hook changes a row before the app records it; the simulation taps
  nothing, so it gives vigour's first segment the presses its totals must carry.

### Questionnaires module, as built

The Questionnaires module is resumable (decision 2). It is one element, `self_report`,
whose four questionnaires are its blocks.

- **Units.**
  - Interrupted partway through a questionnaire, its remaining items are skipped (a
    `rest_of_block` skip) and the next one follows, whatever the gap. Interrupted partway
    through STAXI-2, the last, the task ends there, with the same `rest_of_block` skip.
  - A questionnaire begins at its first item. Interrupted on its opening instructions, it
    still runs in full.
  - It ends when its completion screen is first reached. Interrupted there, or after
    stepping back from there to change an answer, nothing is cut short; after STAXI-2 the
    task counts as done.
  - A resumed task never goes back into an earlier questionnaire, as in an uninterrupted
    run.
- **Trial identity.** Rows carry `questionnaire_number` and `n_questionnaires`. An item on
  screen but unanswered at the interruption is logged as a `trial_in_progress` skip with
  its `item_id`.
- **Corrected answers.** A correction marks the earlier answer `superseded`, but only in
  memory: the journal, and any snapshot taken before, still held it unmarked. A sitting
  rebuilt after a crash could therefore show two live answers to one item, whether it was
  resumed or only recovered (since 1.1.0). A rebuild now marks them again by the rule the
  task itself uses: the latest forward answer to an item is the live one
  (`markSupersededAnswers`, `core/utils/superseded-answers.js`). It needs only the rows, so
  it also repairs a sitting an older release left on the tablet, if this one rebuilds it.
- **Interrupted while starting up (all modules).** A resumed page runs its startup screens
  before the interrupted element comes back up. It wrote a heartbeat with no element
  running, so a page that stopped there lost its place: the next resume ran the whole task
  again, repeating trials (since 1.2.0, Module 1 included). The heartbeat now names the
  interrupted element until it comes back up (`pending`, `core/utils/module-run.js`).
- **The trial cut off is always named (all modules).** It was logged as a
  `trial_in_progress` skip only when the task carried on. It is now logged too when the
  rest of the task is skipped, or the task counts as done.
- **Resume screen.** A contract may now say that its `game` is a plural (`plural`) and what
  its blocks are called (`blockName`): "the questions carry on from set 3". The ratings,
  also "questions", use the plural too.
- **Screen lock (decision 4).** Nothing here is timed, so a long hide is only logged.
- **Tests.** `validation/unit/resume-plan-questionnaires.test.js` covers the plan.
  `validation/playwright/data-resumption-questionnaires.spec.js` interrupts the module on
  each kind of screen and while a resumed page starts up, and crashes it after two
  corrections made by hand. `validation/unit/superseded-answers.test.js` covers the
  latest-answer rule, and `data-sitting-journal.spec.js` a recovery of rows as older
  releases stored them.

## Phase D: tests

Playwright, using `context.setOffline()`, `page.route()` to fail or stall assets, and
`page.clock` to control the gap:

1. The gate refuses to start when an asset returns 404 or stalls, and starts after
   **Retry** once it is served.
2. With the network cut after the gate, each study module completes in simulation, and
   no request goes anywhere except the relay and device-auth endpoints (A6).
3. A reload while offline loads from the service worker and offers to resume.
4. A multi-block task interrupted inside block 2 resumes at block 3: no duplicate
   `trial_uid`, the skipped trials are logged, and the carried state matches an
   uninterrupted run.
5. A single-block task with a 20 s gap resumes at the next trial; with a 40 s gap it
   moves to the next element.
6. After reconnecting, a mock relay receives one `record_id` containing both segments.
7. A seeded rebuild produces the same structure hash as the original build.

*Done.* 1 is in `data-offline-copy.spec.js`; 2 is A6; 3 and 6 are in
`data-offline-modules.spec.js`, for the connection down and stalled; 4 and 5 are in the
`data-resumption*.spec.js` files, one per module. 7 has unit tests
(`validation/unit/resume-plan.test.js`), and every resumption test depends on it, because a
task whose rebuild differs is skipped. Outages are simulated by stopping or freezing the
site's server, because `context.setOffline()` does not reach a service worker's requests.

Most of these tests use simulated participants and stand-ins for the device's approval and
signatures. One uses neither: a tablet enrols, fills its copy, and then its relay stops
answering. A participant with a study code plays the squirrel game by tapping, and the page
is reloaded mid-game. Each start waits its 5 s for the relay, then goes on without it, so
the resume is offered about 5 s into the 30. When the relay answers again, what was
collected uploads, and the mock relay checks every signature as the real one does
(`support/device-relay.js`).

Then a drill on a study tablet, for what a computer cannot show: the installed app, the lock
screen, Android closing apps, and the grip's Bluetooth. `docs/tablet-drill.md` has the steps,
what should happen at each, and what the records should hold.

## Order of work

1. **A2 + A3 + A5** (service worker, start gate, no silent fallbacks). The biggest
   real-world risk, and independent of everything else.
2. **A1 + A6 + A7** (manifest, no-network test, launcher panel).
3. **B5 + B7** (react to reconnection, end-screen status). Small and independent.
4. **B1-B4** (journal), then **C** on top of it, one task at a time, starting with the
   module 1 tasks.
5. **B6** once there are real payload sizes.

## Open decisions

Decided on 2026-12-15 (the six Module 1 needs, plus 6, which A2 settled):

1. **Practice, quizzes and in-task instructions.** *Decided:* re-show instruction pages
   (no responses), never re-run practice or quiz items. If interrupted inside practice
   or a quiz, go to the first main block with the reminder screen.
3. **Where the 30 s is measured.** *Decided:* from the last heartbeat to the staff's
   Resume tap. Time on the resume screen counts, so it shows a countdown.
4. **Screen lock or app switch mid-task.** *Decided:* a page hidden for more than 30 s
   counts as an interruption for the timed tasks (go/no-go, vigour, PIT), under the same
   rules. For every other task it is only logged.
5. **Acceptability ratings after a skipped task.** *Decided:* skip them too. Ratings
   are asked only about a task that ran to its end.
6. **Offline cache scope.** *Decided by A2:* everything, so one preparation covers every
   module and session.
7. **Is `reversal` multi-block?** *Decided:* no. It is one continuous task under the
   30 s rule, because the episodes are a learning sequence, not separable blocks.
8. **Go/no-go's 120-trial blocks.** *Decided:* two blocks. Block 2 uses 12 faces never
   shown in block 1 (24 per session, none reused), so it is a fresh start: an
   interruption in block 1 resumes at block 2, and one in block 2 ends the task.

Decided on 2026-12-16, for Module 2 and the Questionnaires module:

2. **Questionnaires.** *Decided:* each questionnaire is a block. An interruption inside
   one skips its remaining items and resumes at the next questionnaire, whatever the
   gap; one inside STAXI-2, the last, ends the task.
9. **Calibration tasks** (`dynamometer_calibration`, `max_press_test`). *Decided:*
   restart. A calibration interrupted before it stored a value runs again from its
   first screen (the grip's connect screen), an explicit exception to rule 1: it
   measures rather than teaches, and already repeats until it succeeds. One that stored
   its value counts as done.

Decided by default on 2026-12-21, while building Module 2; each is one line to change:

10. **Max strength** (`dynamometer_max_strength`). *Decided:* as decision 9. Interrupted
    before its result, it starts again from its connect screen; once its ten squeezes
    gave a result, it counts as done (`tasks/dynamometer-calibration/resume.js`).
11. **The piggy-bank choices after vigour was cut short** (`vigour_test`). *Decided:*
    skip them, as with ratings (decision 5). They ask which piggy bank the participant
    would rather play next time, which presumes they played them all
    (`requires: ["vigour"]` in `api/module-registry.js`).

Decided on 2026-12-29:

12. **Running a module again.** *Decided:* refused, with an override. The tablet says when
    the module was run; staff can still start it with a second tap, and the data records
    that it is a repeat.

## Fixes worth making now, regardless of the plan

These surfaced during the survey. Each is small and stands on its own. All four are
done (with phase C's Module 1):

- `pavlovian_lottery` and `acceptability_judgment` save nothing while they run. Add a
  snapshot at task end, as the break screen already does. *Done:* each saves at its
  end screen or last item.
- The `go_no_go_block_N_start` checkpoint is on a timeline-level `on_start` that the
  main trial overrides with its own, so it does not fire for it. Move it to
  `on_timeline_start`. *Done.*
- `createPreloadTrial` posts `load_successful` in `on_start`, before anything has
  loaded. *Done:* it posts in `on_finish`.
- `PIT` and `vigour_test` show images that nothing preloads, and PILT's per-block card
  preloads fetch mid-task. All are covered by A1-A3, but `vigour_test`'s two images can
  go into a preload today. *Done:* `vigour_test` preloads them.
