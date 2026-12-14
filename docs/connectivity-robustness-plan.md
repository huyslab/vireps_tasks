# Plan: robustness to spotty connections

Status: in progress. Done: A2, A3, A5 and A7 (huyslab/vireps_tasks#29, released as
1.0.0); B1-B7 (branch `claude/phase-b-data-durability`, notes under each item; B6 takes
effect once the relay is deployed).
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
| `reversal` | Up to 150 trials. 30 criterion-based reversal episodes (`block`), no breaks | **single** (open decision 7) | criterion count and trial total, both rebuildable from data | saves every 40 trials; resume code reads `window.last_state`, which nothing sets |
| `go_no_go` | Practice loops, an unbounded quiz loop, then **2 blocks × 120** with no break | **block** (2); see open decision 8 | none; face assignment is seeded by participant ID | stimulus manifest `fetch`ed at build; faces and sounds preloaded at task start; the `block_N_start` checkpoint is set via a timeline-level `on_start`, which trials with their own `on_start` (the main trial) do not inherit, so it never fires for them |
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
| `self_report` | 4 questionnaires (STAI 20, ARI 7, BIS 30, STAXI-2 57) with a Back button | **block** (4), but see open decision 2 | cursor position and `superseded` answers, rebuildable from data | saves every 5 items |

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
  because it would repeat trials. Another device cannot know about it while offline; the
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

Then a field drill on a study tablet: toggle Wi-Fi during each task, force-stop the app
mid-block, relaunch from the icon.

## Order of work

1. **A2 + A3 + A5** (service worker, start gate, no silent fallbacks). The biggest
   real-world risk, and independent of everything else.
2. **A1 + A6 + A7** (manifest, no-network test, launcher panel).
3. **B5 + B7** (react to reconnection, end-screen status). Small and independent.
4. **B1-B4** (journal), then **C** on top of it, one task at a time, starting with the
   module 1 tasks.
5. **B6** once there are real payload sizes.

## Open decisions

1. **Practice, quizzes and in-task instructions.** Repeating a practice trial breaks
   rule 1; skipping it may leave the participant unsure of the task. Recommendation:
   re-show instruction pages (no responses), never re-run practice or quiz items; if
   interrupted inside practice, go to the first main block with the reminder screen.
2. **Questionnaires.** Rule 3 would skip the rest of STAXI-2 after a 31 s gap. Items
   have no learning dynamics. Recommendation: for `self_report` resume at the next
   unanswered item whatever the gap.
3. **Where the 30 s is measured.** Recommendation: last heartbeat to the staff's Resume
   tap. The alternative (to page load) lets a participant sit on the resume screen.
4. **Screen lock or app switch mid-task.** The page survives but timing does not. Should
   a hidden page for more than 30 s count as an interruption under the same rules?
   Recommendation: yes for timed tasks (go/no-go, vigour, PIT), log only for the rest.
5. **Acceptability ratings after a skipped task.** Ask anyway, or skip them too?
6. **Offline cache scope.** All study modules and sessions (one preparation per
   tablet), or only the module and session being launched (smaller, but needs a
   connection at every launch). Recommendation: all.
7. **Is `reversal` multi-block?** Its 30 "blocks" are reversal episodes of 3-8 correct
   choices, with no break between them. Treating each episode as a block means an
   interruption costs only the rest of one short episode, but the participant comes
   back to a contingency flip they never earned. Recommendation: treat it as single
   (30 s rule), because the episodes are a learning sequence, not separable blocks.
8. **Go/no-go's 120-trial blocks.** With two blocks and no break, an interruption early
   in block 1 skips 115 trials, and any interruption in block 2 ends the task.
   Alternatives: apply the 30 s rule within a block first and fall back to "next block"
   after it, or split each block into sub-blocks of 40 for resumption only. 40 matches
   the existing save cadence and changes nothing the participant sees.
9. **Calibration tasks** (`dynamometer_calibration`, `max_press_test`). These measure
   rather than teach, and calibration already repeats until it succeeds. If calibration
   is interrupted before a value is stored, rule 1 would skip it and, through the
   dependency, grip vigour too. Recommendation: allow calibration to restart from its
   connect screen, as an explicit exception to rule 1.

## Fixes worth making now, regardless of the plan

These surfaced during the survey. Each is small and stands on its own:

- `pavlovian_lottery` and `acceptability_judgment` save nothing while they run. Add a
  snapshot at task end, as the break screen already does.
- The `go_no_go_block_N_start` checkpoint is on a timeline-level `on_start` that the
  main trial overrides with its own, so it does not fire for it. Move it to
  `on_timeline_start`.
- `createPreloadTrial` posts `load_successful` in `on_start`, before anything has
  loaded.
- `PIT` and `vigour_test` show images that nothing preloads, and PILT's per-block card
  preloads fetch mid-task. All are covered by A1-A3, but `vigour_test`'s two images can
  go into a preload today.
