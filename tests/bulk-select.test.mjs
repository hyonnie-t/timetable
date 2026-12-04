// 여러 개 한 번에(planBulk)·수업 준비 중복 막기(planPrepSync·prepDuplicates) 시험 — 2026-12-04. `npm test`
// 효니 «얘네 다 필요없는 거라서 한 번에 정리하고 싶은데 다중 선택 기능 있으면 좋겠구. 그리고 중복으로 들어오는 일들이 많아»
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../engine/task-engine.js';
import * as PE from '../engine/progress-engine.js';

const TODAY = '2026-10-23';
const NOW = '2026-10-23 09:00:00';

function clean(v) {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) { const c = x != null && k !== 'updatedAt' ? clean(x) : undefined; if (c !== undefined) o[k] = c; }
    return Object.keys(o).length ? o : undefined;
  }
  return v;
}
const same = (a, b, msg) => assert.deepEqual(clean(a) ?? {}, clean(b) ?? {}, msg);
const apply = (p, patch) => { T.assertPlannerPatch(patch); return PE.applyPatch(p, patch); };
const list = p => T.listTasks(p);

// 201 A·202 A 같은 역사A(2학년). 201 A 는 월 3교시(10/19 = 12차시), 202 A 는 화 2교시(10/20 = 11차시)
const prepData = () => ({
  semester: { id: 'T', start: '2026-08-18', end: '2027-01-08' },
  periods: { 2: { start: '09:55', end: '10:40' }, 3: { start: '10:50', end: '11:35' } },
  timetables: { '2026-08-18': { mon: { 3: { class: '201 A', subject: '역사A' } }, tue: { 2: { class: '202 A', subject: '역사A' } } } },
  pins: { '201 A_역사A': { '2026-10-19_3': { step: 12 } }, '202 A_역사A': { '2026-10-20_2': { step: 11 } } },
  curriculum: {
    '201 A_역사A': { 12: '프랑스 혁명(1)', 13: '나폴레옹', 14: '글쓰기' },
    '202 A_역사A': { 12: '프랑스 혁명(1)', 13: '나폴레옹', 14: '글쓰기' },
  },
});

describe('수업 준비 중복 막기', () => {
  test('한 반의 주제만 달라도 같은 과목·학년은 한 묶음, 차시마다 한 건', () => {
    const d = prepData();
    d.curriculum['202 A_역사A'][12] = '프랑스 혁명(1) — 고침';   // 예전에는 여기서 묶음이 둘로 갈라졌다
    d.curriculum['202 A_역사A'][13] = '나폴레옹 시대';
    assert.equal(T.prepGroups(d).length, 1);
    const patch = T.planPrepSync({}, d, TODAY, { now: NOW });
    assert.equal(Object.keys(patch).length, 1);
    const t = Object.values(patch)[0];
    assert.equal(t.title, '수업 준비 · 역사A 13차시 나폴레옹');   // 가장 먼저 가르치는 201 A 의 주제
    assert.match(t.note, /202 A 11\/3\(화\) 2교시/);
  });

  test('묶음 id 는 예전 첫 묶음과 같아 이미 만든 건이 그대로 이어진다', () => {
    const d = prepData();
    const g = T.prepGroups(d)[0];
    assert.equal(g.id, g.legacyIds[0]);
    assert.equal(g.legacyIds.length, 2);
  });

  test('예전 방식 id(다른 반 해시)로 이미 있거나 지운 건이면 새로 만들지 않는다', () => {
    const d = prepData();
    const g = T.prepGroups(d)[0];
    const oldId = T.prepTaskId(g.legacyIds[1], 13);
    const made = T.planPrepSync({}, d, TODAY, { now: NOW })[`tasks/${T.prepTaskId(g.id, 13)}`];
    assert.deepEqual(T.planPrepSync({ tasks: { [oldId]: made } }, d, TODAY, { now: NOW }), {});
    assert.deepEqual(T.planPrepSync({ prepSkip: { [oldId]: true } }, d, TODAY, { now: NOW }), {});
  });

  test('예전 id 로 있는 건도 수업일이 밀리면 자동 마감을 따라간다', () => {
    const d = prepData();
    const g = T.prepGroups(d)[0];
    const oldId = T.prepTaskId(g.legacyIds[1], 13);
    const made = T.planPrepSync({}, d, TODAY, { now: NOW })[`tasks/${T.prepTaskId(g.id, 13)}`];
    d.calendar = { '2026-10-26': { all: { type: 'event', label: '행사' } } };
    const moved = T.planPrepSync({ tasks: { [oldId]: made } }, d, TODAY, { now: NOW });
    assert.equal(moved[`tasks/${oldId}/due`], '2026-10-30');
  });

  test('먼저 가르치는 반이 복습 차시여도 다른 반 진짜 주제로 만든다, 주제가 다른 반은 메모에 붙인다', () => {
    const d = prepData();
    d.curriculum['201 A_역사A'][13] = '복습';
    let t = Object.values(T.planPrepSync({}, d, TODAY, { now: NOW, horizonDays: 30 }))[0];
    assert.equal(t.title, '수업 준비 · 역사A 13차시 나폴레옹');
    assert.match(t.note, /첫 수업 11\/3\(화\) 2교시 202 A/);
    const d2 = prepData();
    d2.curriculum['202 A_역사A'][13] = '수능던전(4)';
    t = Object.values(T.planPrepSync({}, d2, TODAY, { now: NOW }))[0];
    assert.equal(t.title, '수업 준비 · 역사A 13차시 나폴레옹');
    assert.match(t.note, /202 A 11\/3\(화\) 2교시 — 수능던전\(4\)/);
  });

  test('겹친 것 하나를 지워도 남은 건은 계속 마감을 따라간다', () => {
    const d = prepData();
    const g = T.prepGroups(d)[0];
    const a = T.prepTaskId(g.id, 13), b = T.prepTaskId(g.legacyIds[1], 13);
    const made = T.planPrepSync({}, d, TODAY, { now: NOW })[`tasks/${a}`];
    d.calendar = { '2026-10-26': { all: { type: 'event', label: '행사' } } };
    const moved = T.planPrepSync({ tasks: { [a]: made }, prepSkip: { [b]: true } }, d, TODAY, { now: NOW });
    assert.equal(moved[`tasks/${a}/due`], '2026-10-30');
    assert.deepEqual(T.planPrepSync({ tasks: {}, prepSkip: { [b]: true } }, d, TODAY, { now: NOW }), {});   // 다 지웠으면 안 만듦
  });

  test('prepDuplicates: 손대지 않은 중복만 고르고, 손댄 건·끝낸 건은 남긴다', () => {
    const d = prepData();
    const g = T.prepGroups(d)[0];
    const a = T.prepTaskId(g.id, 13), b = T.prepTaskId(g.legacyIds[1], 13);
    const base = T.planPrepSync({}, d, TODAY, { now: NOW })[`tasks/${a}`];
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: base } }, d), []);
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: base, [b]: base } }, d), [b]);          // 새 id 를 남김
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: base, [b]: { ...base, today: TODAY } } }, d), [a]);   // 손댄 건을 남김
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: { ...base, status: 'done' }, [b]: base } }, d), [b]);
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: base, [b]: { ...base, due: '2026-10-22' } } }, d), [a]);
    assert.deepEqual(T.prepDuplicates({ tasks: { [a]: base, x1: { ...base, src: 'app' } } }, d), []);    // 직접 적은 일은 안 셈
  });
});

describe('여러 개 한 번에 (planBulk)', () => {
  const p0 = () => ({
    tasks: {
      a: { title: 'A', area: '수업', kind: 'once', status: 'open', due: TODAY, today: TODAY, createdAt: 'c', src: 'app' },
      b: { title: 'B', area: '행정', kind: 'once', status: 'open', slot: { date: TODAY, start: '08:00', min: 120 }, createdAt: 'c', src: 'app' },
      c: { title: 'C', area: '수업', kind: 'once', status: 'done', doneAt: '2026-10-22 10:00:00', createdAt: 'c', src: 'app' },
      pX_13: { title: '수업 준비 · 역사A 13차시', area: '수업', kind: 'once', status: 'open', due: TODAY, prepDue: TODAY, createdAt: 'c', src: 'prep' },
      r_w1_20261023: { title: '주간 회의', area: '행정', kind: 'once', status: 'open', ruleId: 'w1', due: TODAY, createdAt: 'c', src: 'rule' },
    },
    rules: { w1: { title: '주간 회의', area: '행정' } },
    prepSkip: {},
  });

  for (const action of T.BULK_ACTIONS) {
    test(`${action}: 바꾸기 → 되돌리기 = 처음`, () => {
      const p = p0();
      const r = T.planBulk(list(p), action, p, { now: NOW });
      const after = apply(p, r.patch);
      same(apply(after, r.undo), p, action);
    });
  }

  test('완료·보관은 열린 일만 세고, 지우기는 전부', () => {
    const p = p0();
    assert.equal(T.planBulk(list(p), 'done', p, { now: NOW }).n, 4);
    assert.equal(T.planBulk(list(p), 'archive', p, { now: NOW }).n, 4);
    assert.equal(T.planBulk(list(p), 'delete', p, { now: NOW }).n, 5);
  });

  test('지우기: 수업 준비는 prepSkip, 반복 건은 그 날짜 건너뛰기를 남긴다', () => {
    const p = p0();
    const after = apply(p, T.planBulk(list(p), 'delete', p, { now: NOW }).patch);
    assert.deepEqual(after.tasks ?? {}, {});
    assert.equal(after.prepSkip.pX_13, true);
    assert.equal(after.rules.w1.skip['2026-10-23'], true);
  });

  test('완료: 끝낸 일은 그대로, 열린 일은 done', () => {
    const p = p0();
    const after = apply(p, T.planBulk(list(p), 'done', p, { now: NOW }).patch);
    assert.equal(after.tasks.c.doneAt, '2026-10-22 10:00:00');
    for (const id of ['a', 'b', 'pX_13']) assert.equal(after.tasks[id].status, 'done');
  });

  test('없는 동작은 막는다', () => {
    assert.throws(() => T.planBulk([], 'nuke', {}, { now: NOW }));
  });
});
