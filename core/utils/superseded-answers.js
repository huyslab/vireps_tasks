/**
 * Marks the questionnaire answers that later ones replaced, so exactly one row per item is
 * live: its latest forward answer. A participant can step back and answer an item again
 * (tasks/self-report/timeline.js); both rows are kept, and the earlier gets
 * `superseded: true`.
 *
 * The questionnaires apply this to the rows in memory after each answer. The sitting journal
 * applies it to rebuilt rows (sitting-journal.js), because a row it stored before the
 * correction does not have the mark. It needs nothing but the rows, so it also repairs those
 * an earlier release stored. Pure, so node --test covers it.
 * @param {Array<Object>} rows - A sitting's rows in trial order, changed in place.
 */
export function markSupersededAnswers(rows) {
    const live = new Map();
    for (const row of rows) {
        if (row.trial_type !== 'self-report-item' || !row.item_id || row.navigation !== 'forward') continue;
        const item = `${row.questionnaire}:${row.item_id}`;
        const earlier = live.get(item);
        if (earlier) earlier.superseded = true;
        live.set(item, row);
    }
}
