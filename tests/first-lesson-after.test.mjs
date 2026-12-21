// 위젯 «다음 첫 수업» (2026-12-21, 쪽지 «오늘 수업이 끝나면 수고했어요 말고 다음 첫 수업이 뭔지»)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as PE from '../engine/progress-engine.js';

const periods = { 1: { start: '09:00', end: '09:45' }, 2: { start: '09:55', end: '10:40' }, 3: { start: '10:50', end: '11:35' } };
const base = {
  semester: { id: 't', start: '2026-12-01', end: '2027-01-08' },
  periods,
  timetables: { '2026-12-01': {
    mon: { 2: { class: '301', subject: '역사' } },
    tue: { 1: { class: '205', subject: '역사' }, 3: { class: '302', subject: '역사' } },
    wed: {}, thu: { 3: { class: '206', subject: '역사' } }, fri: { 1: { class: '303', subject: '역사' } },
  } },
  calendar: {},
};

test('월요일 다음은 화요일 1교시', () => {
  const f = PE.firstLessonAfter(base, '2026-12-14');
  assert.equal(f.date, '2026-12-15'); assert.equal(f.p, 1); assert.equal(f.cell.class, '205'); assert.equal(f.ev, null);
});

test('수업 없는 수요일은 건너뛰고 목요일 3교시', () => {
  const f = PE.firstLessonAfter(base, '2026-12-15');
  assert.equal(f.date, '2026-12-17'); assert.equal(f.p, 3);
});

test('금요일 다음은 주말을 넘어 월요일', () => {
  assert.equal(PE.firstLessonAfter(base, '2026-12-18').date, '2026-12-21');
  assert.equal(PE.firstLessonAfter(base, '2026-12-19').date, '2026-12-21');
});

test('휴업일(학사일정 all)은 건너뛰고, 시험이 덮은 교시도 건너뜀', () => {
  const d = { ...base, calendar: { '2026-12-15': { all: { type: 'holiday', label: '재량휴업' } }, '2026-12-17': { 3: { type: 'exam', label: '시험' } } } };
  const f = PE.firstLessonAfter(d, '2026-12-14');
  assert.equal(f.date, '2026-12-18'); assert.equal(f.cell.class, '303');
});

test('교내 행사는 그 반 임장이라 수업처럼 셈(ev 같이)', () => {
  const d = { ...base, calendar: { '2026-12-15': { 1: { type: 'event', label: '학급회의(교내)' } } } };
  const f = PE.firstLessonAfter(d, '2026-12-14');
  assert.equal(f.p, 1); assert.equal(f.ev.label, '학급회의(교내)');
});

test('하루 바꾸기를 따름', () => {
  const d = { ...base, dayOverrides: { '2026-12-15': { 2: { class: '207', subject: '역사' } } } };
  const f = PE.firstLessonAfter(d, '2026-12-14');
  assert.equal(f.p, 2); assert.equal(f.cell.class, '207');
});

test('단축 시정 시작 시각을 돌려줌', () => {
  const f = PE.firstLessonAfter(base, '2026-12-21');   // 12-22(화) 40분 시정
  assert.equal(f.date, '2026-12-22'); assert.equal(f.start, PE.periodsOn(base, '2026-12-22')[1].start);
});

test('학기 끝 뒤(방학)이면 null', () => {
  assert.equal(PE.firstLessonAfter(base, '2027-01-08'), null);
  assert.equal(PE.firstLessonAfter({ ...base, timetables: {} }, '2026-12-14'), null);
});
