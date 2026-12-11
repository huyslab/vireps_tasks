import { expect, test } from '@playwright/test';

/**
 * The comprehension quiz after go/no-go practice, and the screen that follows it.
 *
 * Regression for a bug the other go/no-go tests could not see: the "Not quite" screen
 * carried conditional_function on a bare trial, which jsPsych 8 ignores, so it showed
 * after every attempt - including a fully correct one - and the run then went on to
 * the task. Those tests only wait for the main trials to start, which happened either
 * way. Here the order of the screens themselves is checked.
 *
 * Simulate mode answers every question correctly, so wrong answers are forced by
 * redirecting the simulated click to "False" on chosen questions of chosen attempts.
 */

const URL = '/examples/go-no-go.html?participant_id=simulate_quiz';

/**
 * Logs each distinct screen as it appears: Q1..Qn for quiz questions, `retry` for
 * "Not quite", `start` for the task-start screen. Installed before any page script
 * runs, so no screen can come and go unrecorded.
 */
async function recordScreens(page) {
  await page.addInitScript(() => {
    window.__screens = [];
    const label = (text) => {
      const q = text.match(/Question (\d+) of/);
      if (q) return `Q${q[1]}`;
      if (/Not quite/.test(text)) return 'retry';
      if (/Now the game starts/.test(text)) return 'start';
      return null;
    };
    const observe = () =>
      new MutationObserver(() => {
        const l = label(document.body.innerText);
        if (l && window.__screens.at(-1) !== l) window.__screens.push(l);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    if (document.body) observe();
    else document.addEventListener('DOMContentLoaded', observe);
  });
}

/**
 * Makes the simulated participant answer "False" (wrong: every statement is true) on
 * the given 1-based question of the given 0-based attempt. Patches jsPsych's simulated
 * click, which the button plugin uses to answer each quiz question.
 */
async function forceWrongAnswers(page, wrong) {
  await page.waitForFunction(() => window.jsPsych?.pluginAPI?.clickTarget);
  await page.evaluate((wrongAnswers) => {
    const original = jsPsych.pluginAPI.clickTarget.bind(jsPsych.pluginAPI);
    jsPsych.pluginAPI.clickTarget = (target, delay) => {
      const group = target?.closest?.('#jspsych-html-button-response-btngroup');
      const question = document.body.innerText.match(/Question (\d+) of/);
      if (group && question) {
        const attempt = jsPsych.data.get().filter({ trialphase: 'go_no_go_instruction_quiz' }).count();
        if (wrongAnswers.some((w) => w.attempt === attempt && w.question === Number(question[1]))) {
          target = group.querySelector('[data-choice="1"]');
        }
      }
      return original(target, delay);
    };
  }, wrong);
}

/** Runs until the main trials have started, then returns the screens and quiz data. */
async function runToMainTrials(page) {
  await expect
    .poll(
      () => page.evaluate(() => window.jsPsych?.data?.get()?.filter({ trialphase: 'go_no_go' })?.count() ?? 0),
      { timeout: 150000, intervals: [500] }
    )
    .toBeGreaterThan(0);

  await expect(page.locator('#rlm-task-progress'), 'progress bar shows once the main trials begin').toBeVisible();

  return page.evaluate(() => ({
    screens: window.__screens,
    attempts: jsPsych.data
      .get()
      .filter({ trialphase: 'go_no_go_instruction_quiz' })
      .values()
      .map((t) => t.quiz_passed),
    retryScreens: jsPsych.data.get().filter({ trialphase: 'go_no_go_instruction_quiz_review' }).count(),
  }));
}

/** The question labels of one full attempt, Q1..Qn. */
const attempt = (n) => Array.from({ length: n }, (_, i) => `Q${i + 1}`);

test('a correct quiz goes straight to the start screen', async ({ page }) => {
  test.setTimeout(180000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await recordScreens(page);

  await page.goto(URL);
  const { screens, attempts, retryScreens } = await runToMainTrials(page);

  const n = screens.filter((s) => s.startsWith('Q')).length;
  expect(n, 'the quiz asked some questions').toBeGreaterThan(0);
  expect(screens).toEqual([...attempt(n), 'start']);
  expect(attempts).toEqual([true]);
  expect(retryScreens, 'no "Not quite" after a correct attempt').toBe(0);
  expect(errors).toEqual([]);
});

test('a wrong answer shows "Not quite" and repeats the quiz from question one', async ({ page }) => {
  test.setTimeout(180000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await recordScreens(page);

  await page.goto(URL);
  // Two failed attempts, at different questions, so the loop is shown to run more
  // than once and not to depend on which question was missed.
  await forceWrongAnswers(page, [
    { attempt: 0, question: 1 },
    { attempt: 1, question: 3 },
  ]);
  const { screens, attempts, retryScreens } = await runToMainTrials(page);

  const n = screens.indexOf('retry');
  expect(n, 'a full attempt ran before "Not quite"').toBeGreaterThan(0);
  expect(screens).toEqual([
    ...attempt(n), 'retry',
    ...attempt(n), 'retry',
    ...attempt(n), 'start',
  ]);
  expect(attempts).toEqual([false, false, true]);
  expect(retryScreens).toBe(2);
  expect(errors).toEqual([]);
});
