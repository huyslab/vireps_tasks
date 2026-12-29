import test from 'node:test';
import assert from 'node:assert/strict';
import { modulesSharingTrials } from '../../api/module-registry.js';

// The modules the launcher and the grip checks run; the unused batteries share games with most.
const STUDY = ['module_1', 'module_2', 'module_2_without_dynamometer', 'questionnaires', 'dynamometer', 'dynamometer_pit'];
const sharing = (name) => modulesSharingTrials(name).filter((other) => STUDY.includes(other)).sort();

test('Module 2 repeats the same games with and without the grip', () => {
    assert.ok(sharing('module_2').includes('module_2_without_dynamometer'));
    assert.deepEqual(sharing('module_2_without_dynamometer'), ['module_2', 'module_2_without_dynamometer']);
});

test('modules that share only ratings or a calibration repeat nothing', () => {
    assert.deepEqual(sharing('module_1'), ['module_1']);
    assert.deepEqual(sharing('questionnaires'), ['questionnaires']);
    assert.deepEqual(sharing('dynamometer_pit'), ['dynamometer_pit']);
});
