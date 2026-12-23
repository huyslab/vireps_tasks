import test from 'node:test';
import assert from 'node:assert/strict';
import { markSupersededAnswers } from '../../core/utils/superseded-answers.js';

const answer = (questionnaire, item_id, response, more = {}) => ({
    trial_type: 'self-report-item', questionnaire, item_id, response, navigation: 'forward', ...more
});
const marked = (rows) => {
    markSupersededAnswers(rows);
    return rows.map((row) => row.superseded === true);
};

test('only the latest forward answer to an item is live', () => {
    const rows = [
        answer('STAI', 'stai_calm', 1),
        answer('STAI', 'stai_secure', 1),
        answer('STAI', 'stai_calm', 2),
        answer('STAI', 'stai_calm', 3)
    ];
    assert.deepEqual(marked(rows), [true, false, true, false]);
    // Marking again changes nothing.
    assert.deepEqual(marked(rows), [true, false, true, false]);
});

test('stepping back replaces nothing until the item is answered again', () => {
    const back = answer('STAI', 'stai_calm', null, { navigation: 'back' });
    assert.deepEqual(marked([answer('STAI', 'stai_calm', 1), back]), [false, false]);
});

test('message screens, other questionnaires and other trials are left alone', () => {
    const rows = [
        answer('STAI', null, null),
        answer('STAI', null, null),
        answer('acceptability_vigour', 'item', 1),
        answer('acceptability_PIT', 'item', 1),
        { trial_type: 'card-choosing', item_id: 'item', navigation: 'forward' },
        { trial_type: 'card-choosing', item_id: 'item', navigation: 'forward' }
    ];
    assert.deepEqual(marked(rows), [false, false, false, false, false, false]);
});
