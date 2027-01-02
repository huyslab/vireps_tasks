# Tablet drill: spotty Wi-Fi and interruptions

A run-through on a real study tablet, before participants depend on it. The automatic tests
cover the same rules on a computer. They cannot show how the tablet itself behaves: the
installed app, the lock screen, Android closing apps, and the grip's Bluetooth.

One person plays the participant and follows the steps. Do the four parts in order. Write
down what the screen said whenever it differs from **What should happen**.

## Before you start

1. Use an enrolled tablet with VIREPS installed, not pinned: you will be closing the app.
2. On good Wi-Fi, open VIREPS from its icon. Under **This device**, wait for *Offline copy:
   Ready to run without internet* and note the version: ________
3. *Unsent data* should say *None*.
4. Have the hand grip charged and close by for part 2.
5. For parts 1-3 enter the participant code `debug`, session 1, and no clinician email.
   `debug` **does save data**: each part makes one REDCap record whose name starts with
   `debug_`. Tell whoever looks after the REDCap project, so that they can remove these
   afterwards.
6. For part 4 you need a participant code registered for testing, not a real participant's.

How to do each kind of interruption:

- **Wi-Fi off:** turn off Wi-Fi, and mobile data if the tablet has it. Do not use aeroplane
  mode: it can also turn off Bluetooth, which the grip needs.
- **Close the app:** open Recents and swipe VIREPS away.
- **Come back quickly:** open VIREPS from its icon, tap **Resume** under *Interrupted
  session*, then tap **Resume** again on the next screen. That second tap is what counts
  against the 30 seconds. Write down the seconds left on the countdown each time: this
  shows whether 30 seconds is realistic for staff.
- **Lock the screen:** press the power button, wait 40 seconds, unlock.

## Part 1: Module 1

| | Do this | What should happen | OK? |
|---|---|---|---|
| 1 | Close the app. Wi-Fi off. Open VIREPS from its icon. | The setup page opens, and *Offline copy* still says *Ready*. | |
| 2 | Start Module 1. In the squirrel game, after about 10 trials, close the app and come back quickly. | The screen counts down and says *the squirrel game carries on from the next trial*. Then *Welcome back!*, and the game goes on. Seconds left: ____ | |
| 3 | After about 10 more trials, close the app. Wait 40 seconds, then resume. | *The rest of the squirrel game is skipped, and the session goes on with the people game.* No questions about the squirrel game. | |
| 4 | Play the people game's practice and quiz. Turn Wi-Fi on, play about 10 trials of the game, and turn it off again. | The game does not pause or stutter. All pictures and sounds are there. | |
| 5 | Close the app and resume, however long it takes. | *The people game carries on from block 2.* No practice again. | |
| 6 | After about 10 trials, lock the screen for 40 seconds. | The game ends. No questions about the people game. The end screen comes up. | |
| 7 | Read the small line on the end screen, then turn Wi-Fi on. | First *Not uploaded yet*; within about a minute, *Uploaded ✓*. | |

## Part 2: Module 2, with the grip

Start with Wi-Fi on. Turn it off once during each game, for a minute or so, and on again.
Nothing should pause.

| | Do this | What should happen | OK? |
|---|---|---|---|
| 1 | During the tapping warm-up, before it shows a result, close the app and resume. | *The tapping warm-up starts again from its first page.* | |
| 2 | After about 5 lottery spins, close the app and come back quickly. | *The lottery carries on from the next trial.* Seconds left: ____ | |
| 3 | In the card game, after the first break screen, make a few choices. Close the app and resume. | *The card choosing game carries on from block 3.* | |
| 4 | Finish the card game and its questions. After about 5 piggy banks, lock the screen for 40 seconds. | The piggy-bank game ends, with no questions about it. The next screen is *Please call the study team*, for the grip. | |
| 5 | Connect the grip. Partway through the squeezing test, close the app and resume. | *The grip speed test starts again from its first page*, and the grip connects again. | |
| 6 | Finish the test. After about 5 piggy banks with the grip, close the app and come back quickly. | *The piggy-bank game with the grip carries on from the next trial.* It asks for the grip again (*Reconnect the grip*), then goes on. Seconds left: ____ | |
| 7 | Play the piggy-bank game in the clouds to its end without interrupting it. | Three questions about it follow. The piggy-bank choices (*pick the one you would rather play with*) do **not** come up, because step 4 cut the piggy-bank game short. | |
| 8 | In the last round of the card game, close the app after about 20 choices, and resume. | *The last round of the card game carries on from block 3.* | |
| 9 | Do the grip strength test and reach the end screen. | *Uploaded ✓* once Wi-Fi is on. | |

## Part 3: Questionnaires, and turning the tablet off

| | Do this | What should happen | OK? |
|---|---|---|---|
| 1 | Wi-Fi off. Start Questionnaires. After about 5 questions, close the app and resume. | *The questions carry on from set 2.* | |
| 2 | Answer to the end. | The end screen says *Not uploaded yet*. | |
| 3 | Turn the tablet off completely, and on again. Open VIREPS, Wi-Fi still off. | *Unsent data: 1 session is waiting to upload.* | |
| 4 | Turn Wi-Fi on and leave the page open. | Within about a minute: *None. Everything collected on this device has reached REDCap.* | |

## Part 4: Closing and repeating a module

Use the test participant code here, not `debug`: debug codes are never refused.

| | Do this | What should happen | OK? |
|---|---|---|---|
| 1 | Start Questionnaires, answer about 3 questions, and close the app. Open VIREPS and double-tap **Close it**. | It does not close. The button now says *Tap again to close*. | |
| 2 | Wait two seconds and tap it again. | The interrupted session disappears from the setup page. | |
| 3 | Start Questionnaires again with the same code and session. | *This module has already been run*. | |
| 4 | Tap **Back to setup**. | The setup page. | |

## If something goes wrong

Do not clear Chrome's data or uninstall the app: that can delete unsent data and the tablet's
enrolment. Note the part and step, what the screen said and the time, and take a
photo. If VIREPS will not come back at all, use **Settings -> Apps -> Chrome -> Force stop**
(the app runs inside Chrome) and open it again.

After a long lock, Android may have closed the app, so that VIREPS opens on the setup page
with *Interrupted session*. That is fine: resume, and the same part should be skipped. Note
that it happened: the record then has one more segment than the table below says.

## Checking the data afterwards

For whoever can open the records in REDCap. There should be one record for each of parts 1-3
(`debug_` and its start time) and one for part 4. In each record's `data` file:

| Part | `resumption_log.segments` | `resumption_log.skips` should include |
|---|---|---|
| 1 | 4 | the squirrel game's `rest_of_element` (`gap_over_30s`); the people game's `rest_of_block` for block 1 (`interrupted`) and block 2 (`hidden_over_30s`); both games' questions as `element` |
| 2 | 7 | the card game's `rest_of_block` for block 2; the piggy-bank game's `rest_of_element` (`hidden_over_30s`); its questions and the piggy-bank choices as `element`; the last round's `rest_of_block` for block 2 |
| 3 | 2 | `rest_of_block` for block 1 |
| 4 | 1 | none |

A `trial_in_progress` entry for a trial that was on screen when the app closed is expected
too. In every record, each row of `jspsych_data` has a different `trial_index`, and no task
trial appears twice, apart from the tapping warm-up and the grip speed test, which start
again on purpose.

## Result

Not carried out yet. Add the date, tablet model, Android and VIREPS versions, and anything
that failed.
