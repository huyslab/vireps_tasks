import {
  createInstructionQuiz,
  updateState,
  kickOut,
  fullscreen_prompt,
    isTouchDevice } from '@utils/index.js';

const COIN_IMAGES = {
  pound: './assets/images/card-choosing/outcomes/1pound.png',
  penny: './assets/images/card-choosing/outcomes/1penny.png',
  brokenPound: './assets/images/card-choosing/outcomes/1poundbroken.png',
  brokenPenny: './assets/images/card-choosing/outcomes/1pennybroken.png',
};

const TRAINING_MIN_TRIALS = 4;
const TRAINING_STREAK = 3;
const TRAINING_MAX_TOTAL = 60;

/**
 * Final practice: all four faces interleaved, in blocks of 8 (2 appearances each).
 *
 * One fixed order per block, so every participant meets the same sequence, but a
 * different one each time a block repeats. Each was generated under three
 * constraints, all of which matter for what a participant can anticipate:
 *   - no face repeats back to back, which would let the second appearance be
 *     answered without looking;
 *   - the second half of a block is not a repeat of the first, so finishing a
 *     block is not a matter of replaying its opening;
 *   - no ABAB run, which is the same problem locally.
 * The first draft failed the middle two - one block was a 4-cycle repeated
 * verbatim, another alternated in pairs - which is why they are checked rather
 * than assumed.
 *
 * There are exactly as many orders as FINAL_PRACTICE_MAX_BLOCKS, so no
 * participant ever sees the same order twice.
 */
const FINAL_PRACTICE_ORDERS = [
  [0, 3, 2, 3, 1, 2, 0, 1],
  [2, 0, 3, 1, 0, 2, 1, 3],
  [1, 0, 2, 1, 3, 0, 2, 3],
  [0, 2, 1, 0, 2, 3, 1, 3],
];
const FINAL_PRACTICE_BLOCK_LENGTH = 8;
/** Correct responses required PER FACE, counted across the whole final practice. */
const FINAL_PRACTICE_CORRECT_PER_ITEM = 2;
/** Safety cap, so a participant who cannot reach criterion is not stuck here. */
const FINAL_PRACTICE_MAX_BLOCKS = 4;

const isTouch = isTouchDevice;

const actionText = () => (isTouch() ? 'touch the picture' : 'press the space bar');

function coinInline(src, alt) {
  return `<img src="${src}" alt="${alt}" style="width:68px; height:68px; vertical-align:middle; margin-left:8px;">`;
}

/**
 * How outcomes are named, in coins or in Sam Zorowitz's point values.
 *
 * Points mode replaces £1 with 10 points and 1p with 1 point, and drops the coin
 * images entirely - a picture of a coin next to "10 points" would be telling the
 * participant two different things about the same outcome.
 */
function outcomeLabels(settings) {
  const points = settings.outcome_display === 'points';
  return {
    points,
    big: points ? '10 points' : '£1',
    small: points ? '1 point' : '1p',
    /** Inline coin image, or nothing at all in points mode. */
    icon: (key, alt) => (points ? '' : coinInline(COIN_IMAGES[key], alt)),
    /** What a bad outcome looks like, for the comprehension check. */
    lossCue: points ? 'A minus number means I have lost points.' : 'A broken coin means I have lost money.',
    /** What is at stake, as a noun phrase - "money" reads oddly next to points.
     *  Includes the verb, because the number changes with it. */
    stakeWin: points ? 'there are <b>points to win</b>' : 'there is <b>money to win</b>',
    stakeLose: points ? 'there are <b>points to lose</b>' : 'there is <b>money to lose</b>',
  };
}

function getStageAccuracy(stageId) {
  return jsPsych.data
    .get()
    .filter({ trialphase: 'go_no_go_training', practice_stage: stageId })
    .select('correct')
    .values;
}

function getTotalTrainingTrials() {
  return jsPsych.data.get().filter({ trialphase: 'go_no_go_training' }).count();
}

/** Correct responses so far in the final practice, keyed by face/stage id. */
function finalPracticeCorrectByItem() {
  const counts = {};
  jsPsych.data
    .get()
    .filter({ trialphase: 'go_no_go_training', practice_stage: 'combined' })
    .values()
    .forEach((t) => {
      if (t.correct) counts[t.practice_item] = (counts[t.practice_item] || 0) + 1;
    });
  return counts;
}

function finalPracticeTrialCount() {
  return jsPsych.data
    .get()
    .filter({ trialphase: 'go_no_go_training', practice_stage: 'combined' })
    .count();
}

/**
 * Criterion is per FACE, not overall: someone can be at chance on one contingency
 * while getting the other three right, and an aggregate score would hide that.
 */
function passedFinalPractice(stageIds) {
  const counts = finalPracticeCorrectByItem();
  return stageIds.every((id) => (counts[id] || 0) >= FINAL_PRACTICE_CORRECT_PER_ITEM);
}

/**
 * The final practice: four faces interleaved, repeating in blocks until every face
 * has been answered correctly FINAL_PRACTICE_CORRECT_PER_ITEM times.
 *
 * Uses timeline_variables with a custom sample rather than eight hard-coded
 * trials, because the order now differs per block: jsPsych calls sample.fn once
 * per loop iteration, so it can hand back that block's order.
 *
 * Simulated answers come from the plugin's simulate_correct parameter, not from
 * simulation_options: jsPsych does not resolve jsPsych.timelineVariable() inside
 * simulation_options.data, so a per-face answer passed that way was silently
 * ignored and every no-go trial simulated as a go.
 */
function buildFinalPracticeLoop(settings, trainingFaces, stages) {
  const stageIds = stages.map((stage) => stage.id);

  const variables = stages.map((stage, index) => ({
    stimulus: trainingFaces[index % trainingFaces.length],
    correct_response: stage.correct_response,
    outcome_correct: stage.outcome_correct,
    outcome_incorrect: stage.outcome_incorrect,
    valence: stage.valence,
    item: stage.id,
    label: stage.label,
  }));

  return {
    timeline: [
      {
        timeline: [
          kickOut(settings),
          fullscreen_prompt,
          {
            type: jsPsychGoNoGo,
            stimulus: jsPsych.timelineVariable('stimulus'),
            correct_response: jsPsych.timelineVariable('correct_response'),
            outcome_correct: jsPsych.timelineVariable('outcome_correct'),
            outcome_incorrect: jsPsych.timelineVariable('outcome_incorrect'),
            valence: jsPsych.timelineVariable('valence'),
            signal_valence: settings.signal_valence,
            response_window: settings.response_window,
            resize_duration: settings.resize_duration,
            feedback_duration: settings.feedback_duration,
            iti: settings.iti,
            feedback_tint: settings.feedback_tint,
            play_sounds: settings.play_sounds,
            outcome_display: settings.outcome_display,
            simulate_correct: true,
            data: {
              trialphase: 'go_no_go_training',
              practice_stage: 'combined',
              valence: jsPsych.timelineVariable('valence'),
              practice_item: jsPsych.timelineVariable('item'),
              practice_label: jsPsych.timelineVariable('label'),
              practice_block: () =>
                Math.floor(finalPracticeTrialCount() / FINAL_PRACTICE_BLOCK_LENGTH) + 1,
            },
          },
        ],
      },
    ],
    timeline_variables: variables,
    sample: {
      type: 'custom',
      // Called once per loop iteration, before the block runs, so the completed
      // trial count identifies which block this is about to be.
      fn: () => {
        const blockIndex = Math.floor(finalPracticeTrialCount() / FINAL_PRACTICE_BLOCK_LENGTH);
        return FINAL_PRACTICE_ORDERS[blockIndex % FINAL_PRACTICE_ORDERS.length];
      },
    },
    loop_function: () => {
      if (finalPracticeTrialCount() >= FINAL_PRACTICE_MAX_BLOCKS * FINAL_PRACTICE_BLOCK_LENGTH) {
        return false;
      }
      return !passedFinalPractice(stageIds);
    },
  };
}

function passedStage(stageId) {
  const acc = getStageAccuracy(stageId);
  if (acc.length < TRAINING_MIN_TRIALS) return false;
  const recent = acc.slice(-TRAINING_STREAK);
  return recent.length === TRAINING_STREAK && recent.every(Boolean);
}

function buildPracticeLoop(settings, facePath, stage) {
  return {
    timeline: [
      {
        timeline: [
          kickOut(settings),
          fullscreen_prompt,
          {
            type: jsPsychGoNoGo,
            stimulus: facePath,
            correct_response: stage.correct_response,
            outcome_correct: stage.outcome_correct,
            outcome_incorrect: stage.outcome_incorrect,
            valence: stage.valence,
            signal_valence: settings.signal_valence,
            response_window: settings.response_window,
            resize_duration: settings.resize_duration,
            feedback_duration: settings.feedback_duration,
            iti: settings.iti,
            feedback_tint: settings.feedback_tint,
            play_sounds: settings.play_sounds,
            outcome_display: settings.outcome_display,
            coin_images: {
              10: COIN_IMAGES.pound,
              1: COIN_IMAGES.penny,
              '-1': COIN_IMAGES.brokenPenny,
              '-10': COIN_IMAGES.brokenPound,
            },
            // Keep simulate-mode tests deterministic so training exits quickly.
            simulate_correct: true,
            data: {
              trialphase: 'go_no_go_training',
              practice_stage: stage.id,
              practice_label: stage.label,
              valence: stage.valence,
            },
          },
        ],
      },
    ],
    loop_function: () => {
      // Safety cap mirrors RobotFactory-style practice safeguards.
      if (getTotalTrainingTrials() >= TRAINING_MAX_TOTAL) return false;
      return !passedStage(stage.id);
    },
  };
}

function checkQuizFailed() {
  const last = jsPsych.data.get().filter({ trialphase: 'go_no_go_instruction_quiz' }).last(1).values()[0];
  return !(last && last.quiz_passed);
}

export function prepareGoNoGoInstructions(settings, trainingFaces) {
  const L = outcomeLabels(settings);
  const frameSample = (valence) => `<span class="gng-frame-sample gng-domain-${valence}" aria-hidden="true"></span>`;

  const mainInstructions = {
    type: jsPsychInstructions,
    css_classes: ['instructions'],
    show_clickable_nav: true,
    data: { trialphase: 'go_no_go_instruction' },
    on_start: () => updateState('go_no_go_instructions_start'),
    pages: [
      `<p><b>The people game</b></p>
       <p>You will see pictures of people, one at a time.</p>
       <p>For each person, choose: tap or not.</p>`,

      `<p>Each picture shows for a moment.</p>
       <p><b>To tap:</b> ${actionText()}.</p>
       <p><b>Not to tap:</b> just wait. The picture goes away by itself.</p>
       <p>Choose fast.</p>`,

      ...(settings.signal_valence ? [
        `<p>Look at the frame around the screen.</p>
         <p>${frameSample('win')} A solid blue frame means ${L.stakeWin}.</p>
         <p>${frameSample('avoid_loss')} A double amber frame means ${L.stakeLose}.</p>`,
      ] : []),

      `<p>With some people, ${L.stakeWin}.</p>
       <p>The better choice often wins <b>${L.big}</b>. ${L.icon('pound', '1 pound coin')}</p>
       <p>The other choice often wins only <b>${L.small}</b>. ${L.icon('penny', '1 penny coin')}</p>`,

      `<p>With other people, ${L.stakeLose}.</p>
       <p>The better choice often loses only <b>${L.small}</b>. ${L.icon('brokenPenny', 'broken 1 penny coin')}</p>
       <p>The other choice often loses <b>${L.big}</b>. ${L.icon('brokenPound', 'broken 1 pound coin')}</p>`,

      ...(L.points ? [
        `<p>A plus number means you win points: <b>+10</b> or <b>+1</b>.</p>
         <p>A minus number means you lose points: <b>−1</b> or <b>−10</b>.</p>`,
      ] : []),

      `<p>The same people come back again and again.</p>
       <p>For some, tapping is best. For others, waiting is best.</p>`,

      `<p>How do you find the best choice?</p>
       <p>Try both and watch what happens.</p>`,

      `<p>Try to remember what works for each person.</p>`,

      ...(settings.feedback_tint ? [
        `<p>The screen turns <b>green</b> when you get it right.</p>
         <p>It turns <b>red</b> when you get it wrong.</p>`,
      ] : []),

      // Feedback is only 80% valid, so a participant will make the better choice and
      // still see the worse outcome. This names that exception without telling anyone
      // what to do about it, and without implying a win person can cost money.
      `<p>Even the better choice sometimes gives the worse result.</p>`,
    ],
  };

  const stages = [
    {
      id: 'press_win',
      valence: 'win',
      label: `press for ${L.big}`,
      correct_response: 'go',
      outcome_correct: 10,
      outcome_incorrect: 1,
    },
    {
      id: 'wait_win',
      valence: 'win',
      label: `wait for ${L.big}`,
      correct_response: 'nogo',
      outcome_correct: 10,
      outcome_incorrect: 1,
    },
    {
      id: 'press_lose_less',
      valence: 'avoid_loss',
      label: 'press to lose less',
      correct_response: 'go',
      outcome_correct: -1,
      outcome_incorrect: -10,
    },
    {
      id: 'wait_lose_less',
      valence: 'avoid_loss',
      label: 'wait to lose less',
      correct_response: 'nogo',
      outcome_correct: -1,
      outcome_incorrect: -10,
    },
  ];

  // All four practice intros use one template, so they stay exactly parallel.
  const practiceIntro = (stage, index) => {
    const win = stage.valence === 'win';
    const action = stage.correct_response === 'go' ? 'tapping' : 'waiting';
    return `<p><b>Practice ${index + 1} of ${stages.length}</b></p>
       <p>${settings.signal_valence ? frameSample(stage.valence) : ''}With this person, ${win ? L.stakeWin : L.stakeLose}.</p>
       <p>Here, <b>${action}</b> is the better choice.</p>
       <p>Get it right and you ${win ? `win <b>${L.big}</b>` : `lose only <b>${L.small}</b>`}.</p>
       <p>Get it wrong and you ${win ? `win only <b>${L.small}</b>` : `lose <b>${L.big}</b>`}.</p>`;
  };

  const trainingBlocks = [];
  stages.forEach((stage, index) => {
    trainingBlocks.push({
      type: jsPsychInstructions,
      css_classes: ['instructions'],
      show_clickable_nav: true,
      data: { trialphase: 'go_no_go_instruction' },
      pages: [practiceIntro(stage, index)],
    });

    trainingBlocks.push(buildPracticeLoop(settings, trainingFaces[index % trainingFaces.length], stage));
  });

  trainingBlocks.push({
    type: jsPsychInstructions,
    css_classes: ['instructions'],
    show_clickable_nav: true,
    data: { trialphase: 'go_no_go_instruction' },
    pages: [
      `<p><b>Now all four together.</b></p>
       <p>You will see the same four people, mixed up.</p>
       <p>Each one works the same as before.</p>`,
    ],
  });
  trainingBlocks.push(buildFinalPracticeLoop(settings, trainingFaces, stages));

  const quizQuestions = [
    {
      prompt: `For each person, I choose to tap or not to tap.`,
      correct: 'True',
    },
    {
      prompt: L.lossCue,
      correct: 'True',
    },
    ...(settings.signal_valence ? [
      {
        prompt: `A solid blue frame means there ${L.points ? 'are points' : 'is money'} to win.`,
        correct: 'True',
      },
      {
        prompt: `A double amber frame means there ${L.points ? 'are points' : 'is money'} to lose.`,
        correct: 'True',
      },
    ] : []),
    {
      prompt: `The same people come back, so I can learn what works for each one.`,
      correct: 'True',
    },
  ];

  const quizIntro = {
    type: jsPsychInstructions,
    css_classes: ['instructions'],
    show_clickable_nav: true,
    data: { trialphase: 'go_no_go_instruction' },
    pages: [
      `<p>Well done.</p>
       <p>Now a few quick questions.</p>
       <p>Get them all right to go on.</p>`,
    ],
  };

  // Wrapped in its own timeline because jsPsych 8 honours conditional_function only
  // on timelines: on a bare trial it is silently ignored, so this screen showed after
  // every attempt, passed or not.
  const quizRetryPrompt = {
    timeline: [
      {
        type: jsPsychInstructions,
        css_classes: ['instructions'],
        show_clickable_nav: true,
        data: { trialphase: 'go_no_go_instruction_quiz_review' },
        pages: [
          `<p>Not quite. Have another go.</p>`,
        ],
      },
    ],
    conditional_function: checkQuizFailed,
  };

  const quizLoop = {
    timeline: [
      ...createInstructionQuiz(quizQuestions, {
        trialphase: 'go_no_go_instruction_quiz',
        preamble:
          `<div class="instructions"><p>Is each sentence true or false?</p></div>`,
      }),
      quizRetryPrompt,
    ],
    loop_function: () => checkQuizFailed(),
  };

  const taskStart = {
    type: jsPsychInstructions,
    css_classes: ['instructions'],
    show_clickable_nav: true,
    data: { trialphase: 'go_no_go_instruction' },
    pages: [
      `<p>All correct. Now the game starts.</p>
       <p>It takes about <b>15 minutes</b>.</p>
       <p>A bar at the bottom of the screen will show how far you have got.</p>`,
    ],
  };

  return [mainInstructions, ...trainingBlocks, quizIntro, quizLoop, taskStart];
}
