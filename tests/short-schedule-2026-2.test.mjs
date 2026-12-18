// 2학기말 단축 시정(쿨메신저 일과표, 2026-12-18 받음)이 그날만 걸리는지
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as PE from '../engine/progress-engine.js';

const base = { periods: { 1: { start: '09:00', end: '09:45' }, 5: { start: '13:20', end: '14:05' } } };

test('12-18(금) 대토론회: 5·6교시 30분, 4교시 12:10 끝', () => {
  const p = PE.periodsOn(base, '2026-12-18');
  assert.deepEqual(p[4], { start: '11:30', end: '12:10' });
  assert.deepEqual(p[5], { start: '13:00', end: '13:30' });
  assert.deepEqual(p[6], { start: '13:40', end: '14:10' });
  assert.equal(PE.periodAt(p, 13 * 60 + 15), 5);
});

test('12-21~12-31 40분 시정, 화·목만 7교시', () => {
  assert.deepEqual(PE.periodsOn(base, '2026-12-22')[7], { start: '14:40', end: '15:20' });
  assert.equal(PE.periodsOn(base, '2026-12-21')[7], undefined);   // 월요일은 6교시까지
  assert.deepEqual(PE.periodsOn(base, '2026-12-31')[1], { start: '09:00', end: '09:40' });
});

test('2027-01-04~07 35분 시정, 5교시가 점심 전', () => {
  const p = PE.periodsOn(base, '2027-01-05');
  assert.deepEqual(p[5], { start: '12:00', end: '12:35' });
  assert.deepEqual(p[6], { start: '13:25', end: '14:00' });
});

test('다른 날은 평소 시간', () => {
  assert.deepEqual(PE.periodsOn(base, '2026-12-17'), base.periods);
  assert.deepEqual(PE.periodsOn(base, '2027-01-08'), base.periods);
});
