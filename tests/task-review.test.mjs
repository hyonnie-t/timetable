// 📬 확인할 것(wait.state 'review', 2026-11-30) — Claude나 다른 사람이 끝냈고 효니가 확인할 차례. `npm test`
// 기다림 칸을 같이 쓰므로 저장·되돌리기는 task-wait 시험과 같고, 여기서는 «내 차례»와 갈라지는 곳·오늘 묶음 자리를 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../engine/task-engine.js';

const TODAY = '2026-11-30';
const R = { state: 'review', who: 'Claude', since: '2026-11-25' };
const mk = (id, f = {}) => ({ id, title: `일 ${id}`, area: '학교', kind: 'once', status: 'open', createdAt: `2026-11-01 0${id.length}:00:00`, ...f });

test('저장 모양: review 는 기다림 칸에 그대로, 지켜보기에는 안 붙음', () => {
  assert.deepEqual(T.normalizeTask({ title: 'a', wait: R }).wait, R);
  assert.equal(T.normalizeTask({ title: 'a', kind: 'watch', wait: R }).wait, undefined);
  assert.equal(T.waitState(mk('a', { wait: R })), 'review');
  assert.deepEqual(T.nextWait(null, 'review', 'Claude', TODAY), { state: 'review', who: 'Claude', since: TODAY });
  assert.equal(T.nextWait(R, 'review', 'Claude 초안', TODAY).since, '2026-11-25');   // 같은 상태면 «언제부터» 지킴
  assert.equal(T.nextWait({ ...R, state: 'waiting' }, 'review', '', TODAY).since, TODAY);
});

test('거르기·칩: «내 차례»와 따로 센다', () => {
  const ts = [mk('a'), mk('b', { wait: R }), mk('c', { wait: { state: 'waiting' } }), mk('d', { wait: R, status: 'done' }), mk('e', { kind: 'watch' })];
  assert.deepEqual(T.waitCounts(ts), { all: 4, mine: 1, waiting: 1, blocked: 0, review: 1 });
  assert.deepEqual(ts.filter(t => T.matchesWait(t, 'review')).map(t => t.id), ['b']);
  assert.deepEqual(ts.filter(t => T.matchesWait(t, 'mine')).map(t => t.id), ['a']);
});

test('표시: 📬 who · N일째, 3일 넘으면 long, 끝낸 일은 없음', () => {
  assert.deepEqual(T.waitMark(mk('a', { wait: R }), TODAY), { state: 'review', icon: '📬', who: 'Claude', days: 5, long: true, text: '📬 Claude · 5일째' });
  assert.equal(T.waitMark(mk('a', { wait: { state: 'review' } }), TODAY).text, '📬 확인할 것');
  assert.equal(T.waitMark(mk('a', { wait: R, status: 'done' }), TODAY), null);
  assert.equal(T.isReview(mk('a', { wait: R })), true);
  assert.equal(T.isReview(mk('a', { wait: R, status: 'archived' })), false);
});

test('오늘 묶음: 날짜가 아직이거나 없어도 오늘 맨 위, 지났으면 마감 지남 맨 위', () => {
  const ts = [
    mk('t1', { due: TODAY }),
    mk('r1', { wait: R }),                                  // 날짜 없음 → 오늘
    mk('r2', { due: '2026-12-10', wait: R }),               // 다음 주 → 오늘
    mk('o1', { due: '2026-11-20' }),
    mk('r3', { due: '2026-11-28', wait: R }),               // 지남 → 마감 지남 맨 위
    mk('w1', { wait: { state: 'waiting' } }),               // 남 기다림은 그대로 날짜 없음
  ];
  const c = T.classify(ts, TODAY);
  assert.deepEqual(c.today.map(t => t.id), ['r2', 'r1', 't1']);   // 확인할 것끼리는 마감 순(없음은 뒤)
  assert.deepEqual(c.overdue.map(t => t.id), ['r3', 'o1']);
  assert.deepEqual(c.undated.map(t => t.id), ['w1']);
  assert.equal(c.week.length + c.later.length, 0);
  // 작은 창·위젯도 같은 자리 (칸 없는 일 중에서 맨 위)
  assert.deepEqual(T.todayItems(ts, TODAY).map(t => t.id), ['r2', 'r1', 't1']);
  assert.deepEqual(T.widgetTodoItems(ts, TODAY).map(t => t.id), ['r3', 'o1', 'r2', 'r1', 't1']);
  assert.equal(T.todayItems(ts, TODAY)[0].wait.icon, '📬');
  // 이번 주 화면도 오늘 칸, 상한(고른 일)에는 안 셈
  assert.equal(T.taskDay(ts[1], TODAY), TODAY);
  assert.equal(T.taskDay(ts[4], TODAY), '2026-11-28');
  assert.equal(T.chosenFor(ts, TODAY).length, 0);
});

test('확인을 마치면: «↩ 더 할래요»는 원래 날짜 묶음으로, 완료는 끝낸 것으로', () => {
  const t = mk('r2', { due: '2026-12-10', wait: R });
  const back = { ...t, wait: undefined };
  assert.equal(T.classify([back], TODAY).later[0].id, 'r2');
  const p = T.planComplete(t, { now: `${TODAY} 09:00:00` });
  assert.equal(p['tasks/r2/status'], 'done');
  assert.equal(T.classify([{ ...t, status: 'done' }], TODAY).today.length, 0);
});

test('이번 주 화면: 확인할 것도 효니 손에 있는 일이라 오래 두면 «손 안 댄 영역»', () => {
  const b = T.weekBoard([mk('r1', { wait: R })], TODAY);
  const row = b.rows.find(r => r.area === '학교');
  assert.equal(row.mineN, 1);
  assert.equal(row.stale, true);
  const b2 = T.weekBoard([mk('w1', { wait: { state: 'waiting' } })], TODAY);
  assert.equal(b2.rows.find(r => r.area === '학교').stale, false);
});

test('작은 창도 확인할 것이 칸 있는 일보다 위, 미루기·칸 놓기를 해도 확인할 차례인 동안은 오늘 (2026-11-30 검토)', () => {
  const a = mk('a', { slot: { date: TODAY, start: '09:00', min: 30 } });
  const rv = mk('rv', { wait: R });
  assert.deepEqual(T.todayItems([a, rv], TODAY).map(t => t.id), ['rv', 'a']);
  assert.deepEqual(T.widgetTodoItems([a, rv], TODAY).map(t => t.id), ['rv', 'a']);
  const late = mk('late', { due: '2026-11-27', wait: R });
  const p = T.planReviewAction(late, 'postpone', { today: TODAY, date: '2026-12-04', now: 'n' });
  const moved = { ...late, due: p['tasks/late/due'] };
  assert.equal(moved.due, '2026-12-04');
  assert.deepEqual(T.classify([moved], TODAY).today.map(t => t.id), ['late']);
  assert.equal(T.classify([moved], TODAY).overdue.length, 0);
});
