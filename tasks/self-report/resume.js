import { blockUnitPlan } from '../../core/utils/resume-plan.js';

/**
 * Resuming the questionnaires (plan, phase C; decision 2). Each questionnaire is a block: an
 * interruption inside one skips its remaining items and carries on at the next, whatever the
 * gap, and one inside the last ends the task. A questionnaire has begun once its first item
 * was shown, so one interrupted on its opening instructions still runs. Its items are over
 * once its completion screen was reached, even if the participant then stepped back to
 * change an answer: every item holds one. Pure, so node --test covers it.
 */
const isItem = (row) => Boolean(row.item_id) && Number.isInteger(row.questionnaire_number);

export function planSelfReportResume({ rows, inProgress, skipped = [], unit = null }) {
    const seen = [...rows, ...skipped, ...(inProgress ? [inProgress] : [])];
    const counts = seen.filter(isItem).map((row) => row.n_questionnaires).filter(Number.isInteger);
    return blockUnitPlan({
        rows,
        inProgress,
        skipped,
        unit,
        blockCount: counts.length > 0 ? Math.max(...counts) : Infinity,
        blockOf: (row) => (isItem(row) ? row.questionnaire_number : null),
        isPreparation: () => false
    });
}
