// 할 일 엔진 — 화면·DB와 상관없는 순수 함수만 모았다 (테스트: tests/task-engine.test.mjs)
//
// 저장 위치는 users/{uid}/planner/ — 진도 데이터(v2)와 따로 둔다.
//   tasks/{id}   할 일 한 건 (기다림 표시: wait = { state: 'waiting'|'blocked'|'review', who, since } — 없으면 «내 차례»)
//   rules/{id}   반복 규칙 (날짜가 되면 tasks 로 펼친다)
//   settings     { todayCap, dayStart, dayEnd, reviewedOn }
//   log/{id}     변경 이력
//
// plan*() 은 "planner 뿌리 기준 경로 → 값" patch 를 돌려준다 (null = 삭제).
// patch 는 progress-engine 의 applyPatch 로 메모리에도 같은 방식으로 반영할 수 있고,
// 실제로 DB에 쓰기 전에 assertPlannerPatch() 로 planner 밖을 건드리지 않는지 검사한다.
import { isDateStr, addDays, weekdayKey, timeToMin, periodsOn, scheduleOn, calendarEvent, isInSchoolEvent, cellKey, DOW_KEY, allKeys, buildLedger, gradeOf } from './progress-engine.js';

export const AREAS = ['수업', '학생회', '학교', '대학원', '독서', '연수', '투자', '기타'];
export const KINDS = ['once', 'watch'];
export const LATE_LIMIT = 1440;   // 늦은 밤 예외 — 칸은 자정까지 놓을 수 있다
export const DEFAULT_SETTINGS = { todayCap: 5, dayStart: '07:00', dayEnd: '22:00' };

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TITLE = 200;
const MAX_NOTE = 6000;
const MAX_LINK = 500;
const MAX_DUETEXT = 20;
const MAX_WHO = 30;

// 기다림 — 내 손을 떠나 남의 답(결재·회신)을 기다리거나 막혀 있는 일. 보통 할 일(once)에만 붙는다
// 'review'(📬 확인할 것, 2026-11-30): Claude나 다른 사람이 일을 끝냈고 이제 효니가 확인할 차례(학생 기록 등록 미리보기·Claude 초안).
//   효니 손에 있는 일이지만 «내 차례»(직접 할 일)와 섞지 않으려고 따로 둔다. who 는 누가 끝냈나(예: Claude), since 는 넘겨받은 날.
//   확인은 금방 끝나고 남이 그 뒤를 기다리므로, 날짜가 아직 안 된 일도 «오늘» 묶음 맨 위에 올린다(classify·taskDay).
//   출처: 효니 말 2026-11-30 «세 묶음 다 넣어»(소울스트림 카드 상태 9개에서 빠진 «검토»)
export const WAIT_STATES = ['waiting', 'blocked', 'review'];
export const isReview = t => t?.status === 'open' && t.kind !== 'watch' && t.wait?.state === 'review';
export const WAIT_LONG_DAYS = 3;   // 이 날수를 넘기면 «오래 기다림»으로 진하게 보인다 (아침 브리핑도 같은 기준)

export function isTimeStr(s) { return typeof s === 'string' && TIME_RE.test(s); }

export function minToTime(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// ------------------------------------------------------------
// 설정
// ------------------------------------------------------------
export function resolveSettings(raw = {}) {
  const cap = Number(raw?.todayCap);
  const s = {
    todayCap: Number.isInteger(cap) && cap >= 1 && cap <= 20 ? cap : DEFAULT_SETTINGS.todayCap,
    dayStart: isTimeStr(raw?.dayStart) ? raw.dayStart : DEFAULT_SETTINGS.dayStart,
    dayEnd: isTimeStr(raw?.dayEnd) ? raw.dayEnd : DEFAULT_SETTINGS.dayEnd,
    reviewedOn: isDateStr(raw?.reviewedOn) ? raw.reviewedOn : null,
  };
  // 시작이 끝보다 늦으면 기본값으로
  if (timeToMin(s.dayStart) >= timeToMin(s.dayEnd)) { s.dayStart = DEFAULT_SETTINGS.dayStart; s.dayEnd = DEFAULT_SETTINGS.dayEnd; }
  return s;
}

// ------------------------------------------------------------
// 할 일 한 건 — 검사와 정리. 잘못된 값은 조용히 고치지 않고 오류를 던진다 (area만 모르는 값이면 '기타')
// ------------------------------------------------------------
export function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }

// 새 id — 시각 + 무작위. 같은 기기에서 연달아 만들어도 겹치지 않게 무작위 꼬리를 붙인다
export function newTaskId(nowMs = Date.now(), rand = Math.random) {
  return `t${nowMs.toString(36)}${Math.floor(rand() * 36 ** 3).toString(36).padStart(3, '0')}`;
}

// 저장된 값이 어긋나도(옛 기기·손으로 고친 DB) 할 일 전체를 막지 않게, 틀린 기다림은 «내 차례»(null)로 본다
function cleanWait_(w) {
  if (!w || typeof w !== 'object' || !WAIT_STATES.includes(w.state)) return null;
  const out = { state: w.state };
  const who = String(w.who ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, MAX_WHO);
  if (who) out.who = who;
  if (isDateStr(w.since)) out.since = w.since;
  return out;
}

function cleanSlot_(slot) {
  if (slot == null) return null;
  if (!isDateStr(slot.date)) throw new Error('칸에 놓을 날짜가 올바르지 않습니다');
  if (!isTimeStr(slot.start)) throw new Error('칸 시작 시각이 올바르지 않습니다 (예: 10:50)');
  const min = Number(slot.min);
  if (!Number.isInteger(min) || min < 5 || min > 600) throw new Error('걸리는 시간은 5분~10시간 사이의 정수(분)여야 합니다');
  if (timeToMin(slot.start) + min > 24 * 60) throw new Error('칸이 자정을 넘습니다');
  return { date: slot.date, start: slot.start, min };
}

export function normalizeTask(raw, { now = '' } = {}) {
  const title = String(raw?.title ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('할 일 제목이 필요합니다');
  if (title.length > MAX_TITLE) throw new Error(`제목은 ${MAX_TITLE}자까지입니다`);
  const kind = raw.kind ?? 'once';
  if (!KINDS.includes(kind)) throw new Error(`종류는 ${KINDS.join('/')} 중 하나여야 합니다`);
  for (const k of ['due', 'today']) if (raw[k] != null && !isDateStr(raw[k])) throw new Error(`${k === 'due' ? '마감일' : '오늘 날짜'}이 올바르지 않습니다`);
  const t = {
    title,
    area: AREAS.includes(raw.area) ? raw.area : '기타',
    kind,
    due: raw.due ?? null,
    today: raw.today ?? null,
    slot: cleanSlot_(raw.slot),
    status: 'open',
    createdAt: raw.createdAt || now,
    updatedAt: now,
    src: raw.src || 'app',
  };
  const link = String(raw.link ?? '').trim();
  if (link) {
    if (!/^https?:\/\//i.test(link)) throw new Error('링크는 http:// 또는 https:// 로 시작해야 합니다');
    t.link = link.slice(0, MAX_LINK);
  }
  const note = String(raw.note ?? '').trim();
  if (note) t.note = note.slice(0, MAX_NOTE);
  // «이번만 초과» — 오늘 표시나 칸 날짜와 같은 날일 때만 뜻이 있다
  if (isDateStr(raw.extra) && (raw.extra === t.today || raw.extra === t.slot?.date)) t.extra = raw.extra;
  if (raw.ruleId) t.ruleId = String(raw.ruleId);
  if (isDateStr(raw.prepDue)) t.prepDue = raw.prepDue;   // 수업 준비가 자동으로 정한 마감 (효니가 고쳤는지 가려내는 용도)
  // 애매한 기간("한 달 내")으로 정한 마감 — due 는 그 기간의 끝날짜, dueText 는 화면에 보일 말
  const dueText = String(raw.dueText ?? '').trim();
  if (dueText && t.due) t.dueText = dueText.slice(0, MAX_DUETEXT);
  // 매일 하는 일 — 마감(없으면 끝낼 때까지) 날마다 오늘 할 일에 뜬다. dailyDone 은 "오늘 몫 끝"을 누른 마지막 날짜
  if (raw.daily === true && kind === 'once') {
    t.daily = true;
    if (isDateStr(raw.dailyDone)) t.dailyDone = raw.dailyDone;
  }
  const wait = kind === 'once' ? cleanWait_(raw.wait) : null;
  if (wait) t.wait = wait;
  return t;
}

// 기다림 상태: 'mine'(내 차례) | 'waiting'(남 기다림) | 'blocked'(막힘) | 'review'(확인할 것). 지켜보기는 기다림이 없다
export function waitState(t) {
  return t?.kind !== 'watch' && WAIT_STATES.includes(t?.wait?.state) ? t.wait.state : 'mine';
}

// 기다린 날수 (since 가 오늘이면 0). since 가 없으면 null
export function waitDays(t, today) {
  if (waitState(t) === 'mine' || !isDateStr(t.wait.since) || !isDateStr(today)) return null;
  const u = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.max(0, Math.round((u(today) - u(t.wait.since)) / 86400000));
}

export function isWaitLong(t, today) {
  const d = waitDays(t, today);
  return d != null && d > WAIT_LONG_DAYS;
}

// 고친 기다림 값 — 상태가 그대로면 «언제부터»를 지키고, 새로 기다리기 시작하거나 상태가 바뀌면 오늘로 둔다
export function nextWait(prev, state, who, today) {
  if (!WAIT_STATES.includes(state)) return null;
  const old = cleanWait_(prev);
  const since = old && old.state === state && old.since ? old.since : today;
  if (!isDateStr(since)) throw new Error('기다림 시작 날짜가 올바르지 않습니다');
  return cleanWait_({ state, who, since });
}

// 기다림 거르기 칩 건수 — 열린 일만 센다. 지켜보기는 «전체»에만 들고 «내 차례»에는 넣지 않는다
export function waitCounts(tasks) {
  const out = { all: 0, mine: 0, waiting: 0, blocked: 0, review: 0 };
  for (const t of tasks || []) {
    if (t.status !== 'open') continue;
    out.all++;
    if (t.kind === 'watch') continue;
    out[waitState(t)]++;
  }
  return out;
}

// 기다림 거르기 — 거를 때는 열린 일만 본다(끝낸 일·보관에 남은 옛 기다림 값이 «⏳ 남 기다림»에 섞이지 않게, 2026-11-15)
export function matchesWait(t, filter) {
  if (!filter) return true;
  if (t.status !== 'open') return false;
  if (filter === 'mine') return t.kind !== 'watch' && waitState(t) === 'mine';
  return waitState(t) === filter;
}

// 기다림 작은 표시 — 목록 밖 화면(작은 창·위젯·달력·마감 지남 정리)이 목록과 같은 말을 쓰게 한 곳에서 만든다.
// 열린 일이 아니거나 «내 차례»면 null. text 는 «⏳ 부장님 결재 · 4일째» 같은 한 줄(툴팁·읽어 주기용)
// 📬: 👀 는 history26 대시보드의 «지켜볼 일» 묶음 머리라 겹치지 않게 다른 그림을 쓴다
export const WAIT_ICONS = { waiting: '⏳', blocked: '🚧', review: '📬' };
export const WAIT_NAMES = { waiting: '남 기다림', blocked: '막힘', review: '확인할 것' };
export function waitMark(t, today) {
  const state = t?.status === 'open' ? waitState(t) : 'mine';
  if (state === 'mine') return null;
  const who = t.wait.who || '';
  const days = waitDays(t, today);
  const when = days == null ? '' : days === 0 ? ' · 오늘부터' : ` · ${days}일째`;
  return { state, icon: WAIT_ICONS[state], who, days, long: isWaitLong(t, today), text: `${WAIT_ICONS[state]} ${who || WAIT_NAMES[state]}${when}` };
}

// 매일 하는 일인가 (열린 «할 일»만) — 목록의 동그라미가 «오늘 몫 끝»이 되는 기준. 작은 창도 같은 기준을 쓴다
export function isDailyTask(t) {
  return t?.status === 'open' && t.daily === true && t.kind !== 'watch';
}

// date 에 "오늘 몫"이 남은 매일 할 일인가 (마감이 지났으면 아님 — 마감 지남 묶음으로 간다)
export function isDailyDue(t, date) {
  return t.status === 'open' && t.daily === true && t.kind !== 'watch' && (!t.due || t.due >= date) && t.dailyDone !== date;
}

// 칸 없이 null 필드는 DB에 남지 않으므로(Firebase), 화면용으로 항상 같은 모양을 얻는다
export function shapeTask(id, v) {
  return {
    id, title: '', area: '기타', kind: 'once', due: null, today: null, slot: null,
    status: 'open', createdAt: '', updatedAt: '', ...v,
  };
}

export function listTasks(planner) {
  return Object.entries(planner?.tasks || {}).map(([id, v]) => shapeTask(id, v));
}

// 제목이 같은 열린 할 일을 찾는다 (없으면 null). 앞뒤·중복 공백과 한글 조합 방식(NFC/NFD) 차이는 무시한다
export function findOpenTaskByTitle(tasks, title) {
  const norm = s => String(s ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  const want = norm(title);
  if (!want) return null;
  return (tasks || []).find(t => t.status === 'open' && norm(t.title) === want) || null;
}

// ------------------------------------------------------------
// 쓰기 계획 — 한 번에 한 건, 필드 단위 (여러 기기가 서로 다른 필드를 고쳐도 덮어쓰지 않게)
// ------------------------------------------------------------
function taskPatch_(id, fields, now) {
  if (!isValidId(id)) throw new Error('할 일 id가 올바르지 않습니다');
  const out = {};
  for (const [k, v] of Object.entries({ ...fields, updatedAt: now })) out[`tasks/${id}/${k}`] = v ?? null;
  return out;
}

export function planAddTask(input, { id, now }) {
  if (!isValidId(id)) throw new Error('할 일 id가 올바르지 않습니다');
  return { [`tasks/${id}`]: normalizeTask(input, { now }) };
}

// 제목·영역·마감·메모 같은 고칠 수 있는 필드만 받아 같은 검사를 거친다
export function planEditTask(task, changes, { now }) {
  const merged = normalizeTask({ ...task, ...changes }, { now });
  const fields = {};
  for (const k of ['title', 'area', 'kind', 'due', 'dueText', 'today', 'slot', 'link', 'note', 'daily', 'wait']) {
    if (!(k in changes)) continue;
    fields[k] = merged[k] ?? null;
  }
  if (merged.kind === 'watch' && task.wait) fields.wait = null;   // 지켜보기로 바꾸면 기다림 표시도 지운다
  // 지켜보기는 오늘 할 일·시간 칸에 들지 않는다 — 남은 칸·오늘 표시가 달력·작은 창·상한 셈에 남지 않게 비운다 (2026-11-15)
  if (merged.kind === 'watch' && task.kind !== 'watch') {
    if (task.slot || 'slot' in changes) fields.slot = null;
    if (task.today || 'today' in changes) fields.today = null;
    if (task.extra) fields.extra = null;
  }
  if ('daily' in changes) fields.dailyDone = merged.dailyDone ?? null;   // 매일을 끄면 "오늘 몫 끝" 기록도 지운다
  return taskPatch_(task.id, fields, now);
}

// 매일 하는 일의 "오늘 몫 끝" — 그날만 오늘 묶음에서 빠지고 다음 날 다시 뜬다 (끝낸 게 아니다)
// 기다림 표시 바꾸기 — state 가 null 이면 «내 차례»로 돌린다(«받았음»). today 는 기다리기 시작한 날로 쓴다
export function planSetWait(task, state, { who = task?.wait?.who ?? '', today, now }) {
  if (task.kind === 'watch' && state) throw new Error('지켜보기에는 기다림을 붙일 수 없습니다');
  return taskPatch_(task.id, { wait: nextWait(task.wait, state, who, today) }, now);
}

// 되돌리기용 — 예전 기다림 값을 그대로 다시 쓴다
export function planRestoreWait(task, prevWait, { now }) {
  return taskPatch_(task.id, { wait: task.kind === 'watch' ? null : cleanWait_(prevWait) }, now);
}

export function planDailyDone(task, date, { now }) {
  if (!isDateStr(date)) throw new Error('날짜가 올바르지 않습니다');
  if (task.daily !== true) throw new Error('매일 하는 일이 아닙니다');
  return taskPatch_(task.id, { dailyDone: date }, now);
}

export function planDailyUndo(task, date, { now }) {
  if (task.dailyDone !== date) return {};
  return taskPatch_(task.id, { dailyDone: null }, now);
}

// 오늘 칸에 놓은 일을 칸이 끝나기 전에 끝냈으면 칸을 끝낸 시각까지로 줄인다 (5분 단위 올림, 최소 5분)
export function earlyEndSlot(task, now) {
  const s = task.slot;
  if (!s || !isDateStr(s.date) || String(now).slice(0, 10) !== s.date) return null;
  const used = timeToMin(String(now).slice(11, 16)) - timeToMin(s.start);
  const min = Math.max(5, Math.ceil(used / 5) * 5);
  return min < s.min ? { date: s.date, start: s.start, min } : null;
}

// 칸을 줄이면 원래 칸을 slotWas 에 남긴다({date, start, min, cut}: cut 은 줄인 길이).
// 6초 되돌리기 줄이 지나도 «완료 되돌리기»(목록·고치기 창·주간 보기·대시보드)가 원래 길이로 돌린다 (2026-11-25)
export function planComplete(task, { now }) {
  if (task.status === 'done') return {};
  const fields = { status: 'done', doneAt: now };
  const trimmed = earlyEndSlot(task, now);
  if (trimmed) {
    fields.slot = trimmed;
    fields.slotWas = { ...trimmed, min: task.slot.min, cut: trimmed.min };
  } else if (task.slotWas) fields.slotWas = null;
  return taskPatch_(task.id, fields, now);
}

// 줄인 칸이 그대로일 때만(끝낸 뒤 칸을 다른 데로 옮기거나 고쳤으면 그쪽을 따른다) 원래 길이로 돌린다
function slotBeforeCut_(task) {
  const w = task.slotWas, s = task.slot;
  if (!w || !s || s.date !== w.date || s.start !== w.start || s.min !== w.cut) return null;
  try { return cleanSlot_(w); } catch { return null; }
}

export function planUndoComplete(task, { now }) {
  if (task.status !== 'done') return {};
  const fields = { status: 'open', doneAt: null };
  if (task.slotWas) {
    const back = slotBeforeCut_(task);
    if (back) fields.slot = back;
    fields.slotWas = null;
  }
  return taskPatch_(task.id, fields, now);
}

export function planArchive(task, { now }) {
  return taskPatch_(task.id, { status: 'archived', archivedAt: now }, now);
}

export function planRestore(task, { now }) {
  return taskPatch_(task.id, { status: 'open', archivedAt: null }, now);
}

export function planDelete(task) {
  if (!isValidId(task.id)) throw new Error('할 일 id가 올바르지 않습니다');
  return { [`tasks/${task.id}`]: null };
}

// 반복 규칙으로 만든 건의 원래 날짜 — id(r_규칙_YYYYMMDD)에서 읽는다. 마감을 옮겨도 규칙이 다시 만드는 날짜는 이것이다
export function ruleDateOf(task) {
  if (!task?.ruleId) return null;
  const m = String(task.id || '').match(/^r_(.+)_(\d{4})(\d{2})(\d{2})$/);
  if (!m || m[1] !== String(task.ruleId)) return null;
  const date = `${m[2]}-${m[3]}-${m[4]}`;
  return isDateStr(date) ? date : null;
}

// 할 일 지우기 + 되돌리기 — 반복 건은 원래 날짜를 건너뛰게(다시 만들지 않게), 수업 준비는 prepSkip 에 남긴다.
// undo 는 지운 건 전체와 건너뛰기 표시를 지우기 전 값으로 되돌린다 (planner 는 지금 저장된 값, 2026-11-15)
export function planDeleteTask(task, planner = {}) {
  const patch = planDelete(task);
  const { id, ...value } = task;
  const undo = { [`tasks/${id}`]: value };
  const rd = ruleDateOf(task);
  if (rd && isValidId(task.ruleId)) {
    Object.assign(patch, planSkipRuleDate(task.ruleId, rd));
    undo[`rules/${task.ruleId}/skip/${rd}`] = planner?.rules?.[task.ruleId]?.skip?.[rd] ?? null;
  }
  if (task.src === 'prep') {
    patch[`prepSkip/${id}`] = true;
    undo[`prepSkip/${id}`] = planner?.prepSkip?.[id] ?? null;
  }
  return { patch, undo };
}

// 여러 개 한 번에 — 고른 할 일들을 완료(done)·보관(archive)·지우기(delete) (2026-12-04, 효니 «다중 선택 기능 있으면 좋겠구»)
// 한 건씩 쓰는 함수(planComplete·planArchive·planDeleteTask)를 그대로 모아 한 번에 저장하고,
// undo 는 바뀐 칸을 모두 바꾸기 전 값으로 되돌린다 → 되돌리면 처음과 같다(tests/roundtrip.test.mjs).
// 이미 그 상태인 건(끝낸 일 완료, 보관한 일 보관)은 건드리지 않고 n 에 세지 않는다.
export const BULK_ACTIONS = ['done', 'archive', 'delete'];
export function planBulk(list, action, planner = {}, { now }) {
  if (!BULK_ACTIONS.includes(action)) throw new Error('할 수 없는 동작입니다');
  const patch = {}, undo = {};
  let n = 0;
  for (const t of list) {
    if (!t || !isValidId(t.id)) continue;
    if (action === 'delete') {
      const r = planDeleteTask(t, planner);
      Object.assign(patch, r.patch); Object.assign(undo, r.undo); n++;
      continue;
    }
    if (t.status !== 'open') continue;   // 끝낸·보관한 일은 그대로
    const p = action === 'done' ? planComplete(t, { now }) : planArchive(t, { now });
    for (const k of Object.keys(p)) {
      const field = k.slice(`tasks/${t.id}/`.length);
      undo[k] = t[field] ?? null;
    }
    Object.assign(patch, p); n++;
  }
  return { patch, undo, n };
}

// 되돌리기용 — 고른 칸들을 task(바꾸기 전 모습)의 값으로 다시 쓴다
export function planRestoreFields(task, keys, { now }) {
  const fields = {};
  for (const k of keys) fields[k] = task[k] ?? null;
  return taskPatch_(task.id, fields, now);
}

// 날짜를 미룬다 — 마감을 옮기고 지난 칸·오늘 표시는 비운다
export function planPostpone(task, newDate, { now }) {
  if (!isDateStr(newDate)) throw new Error('미룰 날짜가 올바르지 않습니다');
  return taskPatch_(task.id, { due: newDate, dueText: null, today: null, slot: null, extra: null }, now);   // «이번만 초과»도 그날 것이라 비운다
}

// 한 건을 둘로 나눈다 — 새 건은 마감·기간·오늘·영역·매일·링크·메모를 원래 건 그대로 따르고, 시간 칸만 비운다.
// 칸에 놓인 일이면 firstMin(분)만 원래 칸에 남기고 나머지는 새 건이 나중에 칸에 놓을 몫이 된다.
// 제목은 «논문 읽기 (1)» / «논문 읽기 (2)» — 이미 번호가 있으면 그 다음 번호를 붙인다.
const SPLIT_NO_RE = /\s*\((\d{1,3})\)$/;
export function splitTitles(title) {
  const m = String(title).match(SPLIT_NO_RE);
  if (!m) return { first: `${title} (1)`, second: `${title} (2)` };
  return { first: title, second: `${title.replace(SPLIT_NO_RE, '')} (${Number(m[1]) + 1})` };
}

// keepToday / keepDaily: false 면 새 건은 «오늘 표시» / «매일 하기»를 따르지 않는다 (오늘 할 일 상한을 넘기지 않으려고 화면이 정한다)
export function planSplitTask(task, { id, now, firstMin = null, keepToday = true, keepDaily = true }) {
  if (!isValidId(id)) throw new Error('할 일 id가 올바르지 않습니다');
  if (task.status !== 'open') throw new Error('끝내지 않은 일만 나눌 수 있습니다');
  if (task.kind === 'watch') throw new Error('지켜보기는 나눌 수 없습니다');
  const titles = splitTitles(task.title);
  if (titles.first.length > MAX_TITLE || titles.second.length > MAX_TITLE) throw new Error(`제목은 ${MAX_TITLE}자까지라 나눌 수 없습니다`);
  const fields = { title: titles.first };
  if (task.slot) {
    const min = Number(firstMin);
    if (!Number.isInteger(min) || min < 5 || min % 5 !== 0 || min > task.slot.min - 5) throw new Error('원래 칸에 남길 시간은 5분 단위로, 칸보다 짧아야 합니다');
    fields.slot = { date: task.slot.date, start: task.slot.start, min };
  }
  const copy = { ...task, title: titles.second, slot: null, createdAt: now, src: 'app' };
  if (!keepToday) copy.today = null;
  if (!keepDaily) delete copy.daily;
  // 기다림은 원래 건에만 남긴다 — 나눈 뒷부분은 «내 차례»로 시작한다(효니에게 물을 것 2의 기본값, 2026-11-15)
  for (const k of ['id', 'status', 'doneAt', 'archivedAt', 'order', 'extra', 'dailyDone', 'ruleId', 'prepDue', 'wait']) delete copy[k];
  const patch = { ...taskPatch_(task.id, fields, now), [`tasks/${id}`]: normalizeTask(copy, { now }) };
  return { patch, newId: id, undo: { ...taskPatch_(task.id, { title: task.title, slot: task.slot ?? null }, now), [`tasks/${id}`]: null } };
}

// 칸 놓기/빼기 (검사는 slotConflict 로 먼저 한다)
// extra 를 주면(true/false) «이번만 초과» 표시도 같이 정한다. 안 주면 그대로 둔다
export function planSetSlot(task, slot, { now, extra }) {
  const clean = cleanSlot_(slot);
  const fields = { slot: clean, today: clean ? null : task.today ?? null };
  if (extra !== undefined) fields.extra = extra && clean ? clean.date : null;
  // 안 정했으면 «이번만 초과»는 바뀐 뒤에도 그날(칸 날짜·오늘 표시)에 남을 때만 지킨다 — 칸을 빼거나 다른 날로 옮기면 비운다 (2026-11-15)
  else if (task.extra && task.extra !== clean?.date && task.extra !== fields.today) fields.extra = null;
  return taskPatch_(task.id, fields, now);
}

// 이미 고친 내용(고치기 창)에 «이번만 초과» 표시만 더할 때
export function planSetExtra(task, date, { now }) {
  if (date != null && !isDateStr(date)) throw new Error('날짜가 올바르지 않습니다');
  return taskPatch_(task.id, { extra: date }, now);
}

// ------------------------------------------------------------
// 오늘 할 일 — 상한
// ------------------------------------------------------------
// 오늘 하려고 "골라 둔" 건수 (마감만 오늘인 것은 고른 게 아니라 세지 않는다)
export function chosenFor(tasks, date) {
  // 매일 하는 일은 오늘 몫을 안 끝냈으면 고른 것으로 센다 (하루 분량이 상한을 넘지 않게)
  // «이번만 초과»로 넣은 일(extra)은 상한 밖이라 여기서 세지 않는다 — extraFor 가 따로 센다
  return tasks.filter(t => t.status === 'open' && t.kind !== 'watch' && t.extra !== date && (t.today === date || t.slot?.date === date || isDailyDue(t, date)));
}

// 상한을 넘겨 «이번만 초과»로 넣은 일 (그날만 유효하다)
export function extraFor(tasks, date) {
  return tasks.filter(t => t.status === 'open' && t.kind !== 'watch' && t.extra === date && (t.today === date || t.slot?.date === date));
}

// task 를 date 의 오늘 할 일로 고를 수 있나. 상한을 넘으면 빼야 할 후보(chosen)를 같이 돌려준다
export function checkTodayAdd(tasks, task, date, settings = DEFAULT_SETTINGS) {
  const cap = resolveSettings(settings).todayCap;
  const chosen = chosenFor(tasks, date).filter(t => t.id !== task.id);
  if (chosen.length >= cap) return { ok: false, reason: 'cap', cap, chosen };
  return { ok: true, cap, chosen };
}

// extra: true 면 상한 밖 «이번만 초과»로 넣는다. 오늘에서 빼거나 상한 안으로 넣을 때는 extra 를 지운다
export function planSetToday(task, date, { now, extra = false }) {
  if (date != null && !isDateStr(date)) throw new Error('날짜가 올바르지 않습니다');
  return taskPatch_(task.id, { today: date, extra: extra && date ? date : null }, now);
}

// ------------------------------------------------------------
// 분류 — 할 일 목록의 묶음
//   watch   지켜보기(기한 없이 두고 보는 것) — 다른 묶음에 섞지 않는다
//   today   오늘 고른 것 + 오늘 칸에 놓은 것 + 마감이 오늘인 것
//   overdue 마감·칸·오늘 표시가 지났는데 안 끝난 것  ← 매일 결정해야 하는 것
//   week    앞으로 7일 안
//   later   그 뒤
//   undated 날짜 없음 (방치되기 쉬운 것)
// ------------------------------------------------------------
function byDue_(a, b) {
  return (a.due || a.slot?.date || '9999').localeCompare(b.due || b.slot?.date || '9999')
    || (a.slot?.start || '').localeCompare(b.slot?.start || '')
    || (a.createdAt || '').localeCompare(b.createdAt || '');
}

// 날짜 없음·지켜보기는 효니가 끌어서 정한 순서(order)가 먼저, 순서를 안 정한 건 그 뒤에 만든 순서로
function byOrder_(a, b) {
  const x = Number.isFinite(a.order) ? a.order : Infinity, y = Number.isFinite(b.order) ? b.order : Infinity;
  return x === y ? byDue_(a, b) : x < y ? -1 : 1;
}

// 한 묶음을 끌어서 바꾼 새 순서(tasks 배열 순서 그대로)를 저장하는 patch — 값이 달라진 것만 쓴다
export function planReorder(tasks, { now }) {
  const patch = {};
  tasks.forEach((t, i) => {
    const order = (i + 1) * 1000;
    if (t.order !== order) Object.assign(patch, taskPatch_(t.id, { order }, now));
  });
  return patch;
}

export function classify(tasks, today) {
  const out = { watch: [], today: [], overdue: [], week: [], later: [], undated: [], done: [], archived: [] };
  const weekEnd = addDays(today, 7);
  for (const t of tasks) {
    if (t.status === 'archived') { out.archived.push(t); continue; }
    if (t.status === 'done') { out.done.push(t); continue; }
    if (t.kind === 'watch') { out.watch.push(t); continue; }
    if (isDailyDue(t, today)) { out.today.push(t); continue; }   // 매일 하는 일: 마감 전이고 오늘 몫이 남았으면 오늘
    if (t.today === today || t.slot?.date === today || t.due === today) { out.today.push(t); continue; }
    const when = t.slot?.date || t.due || null;
    const past = (t.due && t.due < today) || (t.slot && t.slot.date < today) || (t.today && t.today < today);
    if (!past && isReview(t)) { out.today.push(t); continue; }   // 📬 확인할 것: 날짜가 아직이거나 없어도 오늘 (지났으면 아래 ⚠ 마감 지남)
    if (past) { out.overdue.push(t); continue; }
    if (!when) { out.undated.push(t); continue; }
    if (when <= weekEnd) out.week.push(t); else out.later.push(t);
  }
  // 오늘·마감 지남 묶음은 📬 확인할 것을 맨 위로 (확인은 금방 끝나고 그 뒤를 남이 기다린다). 나머지 순서는 그대로
  const reviewFirst = (a, b) => (isReview(b) ? 1 : 0) - (isReview(a) ? 1 : 0) || byDue_(a, b);
  for (const k of ['today', 'overdue']) out[k].sort(reviewFirst);
  for (const k of ['week', 'later']) out[k].sort(byDue_);
  for (const k of ['watch', 'undated']) out[k].sort(byOrder_);
  out.done.sort((a, b) => (b.doneAt || '').localeCompare(a.doneAt || ''));
  return out;
}

// 작은 창·위젯용 오늘 할 일 — 목록의 «오늘» 묶음과 같은 일을, 칸에 놓은 건 시각 순(나머지는 그 뒤)으로.
// 매일 하는 일은 오늘 몫을 끝냈으면 뺀다(작은 창은 «지금 할 일»만 보여 주고, ✓는 목록 동그라미처럼 «오늘 몫 끝»이라
// 마감 당일에 한 번 더 누르면 일 전체가 끝나 버리던 어긋남을 막는다, 2026-11-15). wait 는 waitMark 모양(없으면 null)
export function todayItems(tasks, today) {
  return classify(tasks, today).today
    .filter(t => !(isDailyTask(t) && t.dailyDone === today))
    // 📬 확인할 것은 목록·위젯처럼 맨 위, 그다음 칸 시각 순 (2026-11-30 검토)
    .sort((a, b) => (isReview(b) ? 1 : 0) - (isReview(a) ? 1 : 0) || (a.slot?.date === today ? a.slot.start : '99:99').localeCompare(b.slot?.date === today ? b.slot.start : '99:99'))
    .map(t => ({ id: t.id, title: t.title, area: t.area, start: t.slot?.date === today ? t.slot.start : '', daily: isDailyTask(t), wait: waitMark(t, today) }));
}

// 바탕화면 위젯 «오늘 할 일» 묶음 (2026-11-17) — 할 일 탭과 같은 기준·같은 순서: «⚠ 마감 지남» 묶음 다음 «오늘» 묶음.
// 두 묶음 모두 classify 그대로(마감·칸·만든 순). 매일 하는 일은 오늘 몫을 끝냈으면 뺀다(todayItems 와 같은 기준).
// over: 마감 지남 묶음이면 true, overDate: 그 일의 원래 날짜(마감·칸·오늘 표시 중 있는 것, 'YYYY-MM-DD')
export function widgetTodoItems(tasks, today) {
  const c = classify(tasks, today);
  const shape = (t, over) => ({
    id: t.id, title: t.title, area: t.area,
    start: !over && t.slot?.date === today ? t.slot.start : '',
    daily: isDailyTask(t), wait: waitMark(t, today),
    over, overDate: over ? (t.due || t.slot?.date || t.today || '') : '',
  });
  const notDoneToday = t => !(isDailyTask(t) && t.dailyDone === today);
  return [
    ...c.overdue.filter(notDoneToday).map(t => shape(t, true)),
    ...c.today.filter(notDoneToday).map(t => shape(t, false)),
  ];
}

// 바탕화면 펫 «dn» (2026-11-17): 오늘 끝낸 할 일 수 — 완료(doneAt 이 오늘)한 일 + 매일 하는 일의 «오늘 몫 끝».
// 지우기·미루기·보관은 끝낸 게 아니라 세지 않는다. 완료를 되돌리면 다시 줄어든다.
export function doneTodayCount(tasks, today) {
  let n = 0;
  for (const t of tasks) {
    if (t.status === 'done' && String(t.doneAt || '').startsWith(today)) n++;
    else if (isDailyTask(t) && t.dailyDone === today) n++;
  }
  return n;
}

// ------------------------------------------------------------
// «이번 주 한 화면» (2026-11-17) — 영역마다 한 줄, 월~일 칸에 그날 할 일·한 일, 줄 머리에 마지막 기록.
// 새 저장 칸 없음: «기록»은 완료한 일(doneAt 날짜)과 매일 하는 일의 «오늘 몫 끝»(dailyDone)으로 센다.
//   칸에 드는 날: 열린 일은 classify 와 같은 기준(오늘 표시·칸·마감 중 오늘이 있으면 오늘, 아니면 칸 → 마감 → 오늘 표시),
//                 끝낸 일은 끝낸 날, 매일 하는 일은 오늘(마감이 지났으면 마감 날).
//   item.state: 'open' | 'over'(날짜가 지났는데 안 끝남) | 'done'(완료) | 'daily-done'(오늘 몫 끝) | 'rec'(지난 날의 오늘 몫 기록, 누를 것 없음)
//   row: { area, cells[7], last(마지막 기록 날짜|null), lastDays, stale(«내 차례»인 열린 일이 있는데 STALE 일 넘게 기록 없음 — 기다림뿐이면 재촉 안 함),
//          openN(열린 할 일), mineN(그중 내 차례), carryN(이 주 전부터 밀린 일), undatedN(날짜 없음), weekDone(이 주 기록 수) }
// 지켜보기·보관은 칸에 넣지 않는다(보관한 일도 끝낸 적이 있으면 마지막 기록에는 센다).
// ------------------------------------------------------------
export const WEEK_STALE_DAYS = 7;
const dayDiff_ = (a, b) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000);

export function weekStartOf(date) { return mondayOf_(date); }

// 열린 할 일이 놓이는 날(없으면 null) — classify 의 오늘/마감 지남/이번 주 가르기와 같은 값
export function taskDay(t, today) {
  // 매일 하는 일은 마감 전이면 늘 오늘 칸(오늘 몫을 끝냈어도 ✓로 오늘 칸에 남는다). 마감이 지났으면 아래 보통 일과 같은 기준
  if (isDailyTask(t) && (!t.due || t.due >= today)) return today;
  if (t.today === today || t.slot?.date === today || t.due === today) return today;
  // classify 는 마감·칸·오늘 표시 중 하나라도 지났으면 «마감 지남» — 그때는 지난 날짜 중 가장 최근 날 칸에 둔다
  // (어제 오늘 표시를 해 두고 마감은 다음 주인 일이 다음 주 칸으로 숨지 않게, 2026-11-17 검토)
  const past = [t.due, t.slot?.date, t.today].filter(d => d && d < today).sort();
  if (past.length) return past[past.length - 1];
  if (isReview(t)) return today;   // 📬 확인할 것은 classify 처럼 오늘 칸 (2026-11-30)
  return t.slot?.date || t.due || t.today || null;
}

export function weekBoard(tasks, today, weekStart = weekStartOf(today)) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const weekEnd = days[6];
  const rows = new Map(AREAS.map(a => [a, { area: a, cells: days.map(() => []), last: null, lastDays: null, stale: false, openN: 0, mineN: 0, carryN: 0, undatedN: 0, weekDone: 0, any: false }]));
  const put = (row, date, item) => { const i = dayDiff_(weekStart, date); if (i >= 0 && i < 7) row.cells[i].push(item); };
  const record = (row, date) => {
    if (!isDateStr(date)) return;
    if (!row.last || date > row.last) row.last = date;
    if (date >= weekStart && date <= weekEnd) row.weekDone++;
  };
  for (const t of tasks || []) {
    const row = rows.get(t.area) || rows.get('기타');
    const doneDay = String(t.doneAt || '').slice(0, 10);
    if (t.status === 'archived') { record(row, doneDay); continue; }
    if (t.kind === 'watch') continue;
    row.any = true;
    const base = { id: t.id, title: t.title, daily: false, start: '', wait: null };
    if (t.status === 'done') {
      record(row, doneDay);
      if (isDateStr(doneDay)) put(row, doneDay, { ...base, state: 'done' });
      continue;
    }
    row.openN++;
    if (waitState(t) === 'mine' || waitState(t) === 'review') row.mineN++;   // 📬 확인할 것도 효니 손에 있는 일 — 오래 두면 «손 안 댄 영역»
    const daily = isDailyTask(t);
    if (daily && isDateStr(t.dailyDone)) record(row, t.dailyDone);
    const day = taskDay(t, today);
    if (daily && isDateStr(t.dailyDone) && t.dailyDone !== day) put(row, t.dailyDone, { ...base, daily: true, state: 'rec' });
    if (!day) { row.undatedN++; continue; }
    const over = day < today;
    if (over && day < weekStart) row.carryN++;
    put(row, day, {
      ...base, daily, wait: waitMark(t, today),
      start: t.slot?.date === day ? t.slot.start : '',
      // «오늘 몫 끝» ✓는 오늘 칸에서만 — 마감이 지난 매일 일은 마지막 날 몫을 끝냈어도 목록처럼 «마감 지남»
      state: over ? 'over' : daily && t.dailyDone === day ? 'daily-done' : 'open',
      // 마감 지난 매일 일도 오늘 몫을 끝냈으면 동그라미는 목록처럼 ✓(누르면 되돌리기) — 칸·⚠는 그대로
      ...(daily && over && t.dailyDone === today ? { doneToday: true } : {}),
    });
  }
  const rank = { over: 0, open: 1, 'daily-done': 2, done: 3, rec: 4 };
  const out = [];
  for (const row of rows.values()) {
    if (!row.any && !row.last) continue;   // 한 번도 쓴 적 없는 영역은 줄을 만들지 않는다
    for (const c of row.cells) c.sort((a, b) => rank[a.state] - rank[b.state] || (a.start || '99:99').localeCompare(b.start || '99:99'));
    row.lastDays = row.last ? Math.max(0, dayDiff_(row.last, today)) : null;
    row.stale = row.mineN > 0 && (row.lastDays == null || row.lastDays >= WEEK_STALE_DAYS);
    delete row.any;
    out.push(row);
  }
  return { weekStart, days, today, rows: out };
}

// 줄 머리에 쓰는 말 — «오늘 기록» / «1일 전 마지막 기록» / «기록 없음»
export function lastRecordText(lastDays) {
  return lastDays == null ? '기록 없음' : lastDays === 0 ? '오늘 기록' : `${lastDays}일 전 마지막 기록`;
}

// 오늘 처음 열었을 때 결정해야 하는 것 — 마감 지난 일이 있고 오늘 정리를 아직 안 했으면 그 목록
export function reviewList(tasks, today, settings = {}) {
  if (resolveSettings(settings).reviewedOn === today) return [];
  return classify(tasks, today).overdue;
}

// 정리 창에서 고른 결정 → patch.  action: 'today' | 'postpone' | 'archive'
export function planReviewAction(task, action, { today, date, now, extra = false }) {
  if (action === 'today') return taskPatch_(task.id, { today, slot: null, extra: extra ? today : null }, now);
  if (action === 'postpone') return planPostpone(task, date, { now });
  if (action === 'archive') return planArchive(task, { now });
  throw new Error(`알 수 없는 결정: ${action}`);
}

export function planMarkReviewed(today) {
  if (!isDateStr(today)) throw new Error('날짜가 올바르지 않습니다');
  return { 'settings/reviewedOn': today };
}

// ------------------------------------------------------------
// 하루 칸 — 수업이 이미 차지한 시간과 빈 시간
// ------------------------------------------------------------
// date 의 수업·학사일정 블록 [{ p, start, end, kind: 'class'|'event', label }] (분 단위, 시각 순)
// 휴업일(holiday)·수업없음(noclass)은 수업이 빠진 빈 시간이라 블록을 만들지 않는다. 그 밖의 행사는 그 교시를 막는다.
export function busyBlocks(data, date) {
  const periods = periodsOn(data, date);
  const sched = scheduleOn(data, date);
  const blocks = [];
  for (const p of Object.keys(periods).map(Number).filter(n => n > 0).sort((a, b) => a - b)) {
    const t = periods[p];
    if (!t?.start || !t?.end) continue;
    const cell = sched[p];
    const ev = calendarEvent(data, date, p, cell?.class);
    let kind = null, label = '';
    if (ev) {
      if (ev.type === 'holiday' || ev.type === 'noclass') continue;
      kind = 'event'; label = ev.label || '';
      // 교내 행사는 그 반 임장 지도라 학급을 앞에 붙인다
      if (cell?.class && isInSchoolEvent(ev)) label = `${cell.class} ${label}`;
    } else if (cellKey(cell)) {
      kind = 'class'; label = `${cell.class} ${cell.subject}`;
    }
    if (kind) blocks.push({ p, start: timeToMin(t.start), end: timeToMin(t.end), kind, label, ...(kind === 'class' ? { cls: cell.class, subject: cell.subject } : {}) });
  }
  return blocks;
}

const overlap_ = (aS, aE, bS, bE) => aS < bE && bS < aE;

// task 를 date 의 start(HH:MM)부터 min 분 놓으면 어떤가
//   { ok:true } | { ok:false, reason:'range'|'class'|'task', with }
export function slotConflict(data, tasks, date, start, min, { ignoreId = null, settings = DEFAULT_SETTINGS } = {}) {
  const s = resolveSettings(settings);
  const a = timeToMin(start), b = a + min;
  // 하루 칸 끝(dayEnd) 너머는 예외로 허용 — 자정(24:00)까지. 그날 안에서 끝나야 한다
  if (a < timeToMin(s.dayStart) || b > LATE_LIMIT) return { ok: false, reason: 'range' };
  for (const blk of busyBlocks(data, date)) {
    if (overlap_(a, b, blk.start, blk.end)) return { ok: false, reason: 'class', with: blk };
  }
  for (const t of tasks) {
    if (t.id === ignoreId || t.status !== 'open' || t.slot?.date !== date) continue;
    const ts = timeToMin(t.slot.start);
    if (overlap_(a, b, ts, ts + t.slot.min)) return { ok: false, reason: 'task', with: t };
  }
  return { ok: true };
}

// date 에서 아직 비어 있는 시간 [{ start, end }] (분). minLen 보다 짧은 틈은 뺀다
export function freeIntervals(data, tasks, date, { settings = DEFAULT_SETTINGS, ignoreId = null, minLen = 15 } = {}) {
  const s = resolveSettings(settings);
  const taken = busyBlocks(data, date).map(b => [b.start, b.end]);
  for (const t of tasks) {
    if (t.id === ignoreId || t.status !== 'open' || t.slot?.date !== date) continue;
    const a = timeToMin(t.slot.start);
    taken.push([a, a + t.slot.min]);
  }
  taken.sort((x, y) => x[0] - y[0]);
  const free = [];
  let cur = timeToMin(s.dayStart);
  const end = timeToMin(s.dayEnd);
  for (const [a, b] of taken) {
    if (a > cur) free.push({ start: cur, end: Math.min(a, end) });
    cur = Math.max(cur, b);
    if (cur >= end) break;
  }
  if (cur < end) free.push({ start: cur, end });
  return free.filter(f => f.end - f.start >= minLen);
}

// ------------------------------------------------------------
// 반복 규칙
//   { title, area, every: 'weekly', dow: 'mon' }                 매주 월요일
//   { title, area, every: 'monthly', dow: 'mon', nth: 1 }        매월 첫째 월요일 (nth 5 = 마지막 주)
//   { title, area, every: 'monthly', day: 15 }                   매월 15일 (없는 날이면 그 달 마지막 날)
// 펼친 할 일의 id 는 규칙+날짜로 정해져(r_규칙_날짜) 여러 기기가 동시에 펼쳐도 한 건만 생긴다.
// ------------------------------------------------------------
export function normalizeRule(raw) {
  const title = String(raw?.title ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('반복 할 일 제목이 필요합니다');
  const every = raw.every;
  const r = { title: title.slice(0, MAX_TITLE), area: AREAS.includes(raw.area) ? raw.area : '기타', every, active: raw.active !== false };
  if (every === 'weekly') {
    if (!DOW_KEY.includes(raw.dow)) throw new Error('요일이 올바르지 않습니다 (mon~sun)');
    r.dow = raw.dow;
    const iv = Number(raw.interval ?? 1);
    if (!Number.isInteger(iv) || iv < 1 || iv > 8) throw new Error('몇 주마다인지는 1~8 이어야 합니다');
    if (iv > 1) {
      if (!isDateStr(raw.start)) throw new Error('격주 이상은 기준이 되는 첫 날짜가 필요합니다');
      r.interval = iv; r.start = raw.start;
    }
  } else if (every === 'monthly') {
    if (raw.day != null) {
      const d = Number(raw.day);
      if (!Number.isInteger(d) || d < 1 || d > 31) throw new Error('날짜는 1~31 이어야 합니다');
      r.day = d;
    } else {
      const n = Number(raw.nth);
      if (!DOW_KEY.includes(raw.dow) || !Number.isInteger(n) || n < 1 || n > 5) throw new Error('매월 몇째 무슨 요일인지 정해야 합니다');
      r.dow = raw.dow; r.nth = n;
    }
  } else {
    throw new Error('반복은 weekly 또는 monthly 입니다');
  }
  if (raw.until != null) {
    if (!isDateStr(raw.until)) throw new Error('반복 끝날이 올바르지 않습니다');
    r.until = raw.until;
  }
  return r;
}

function daysInMonth_(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

function ruleHits_(rule, date) {
  if (rule.until && date > rule.until) return false;
  if (rule.every === 'weekly') {
    if (weekdayKey(date) !== rule.dow) return false;
    if (!(rule.interval > 1)) return true;
    const days = Math.round((Date.parse(`${mondayOf_(date)}T00:00:00Z`) - Date.parse(`${mondayOf_(rule.start)}T00:00:00Z`)) / 86400000);
    return days >= 0 && (days / 7) % rule.interval === 0;   // 기준 주부터 N주마다
  }
  const [y, m, d] = date.split('-').map(Number);
  if (rule.day != null) return d === Math.min(rule.day, daysInMonth_(y, m));
  if (weekdayKey(date) !== rule.dow) return false;
  const nth = Math.ceil(d / 7);
  if (rule.nth === 5) return d + 7 > daysInMonth_(y, m);   // 마지막 주
  return nth === rule.nth;
}

export function ruleTaskId(ruleId, date) { return `r_${ruleId}_${date.replace(/-/g, '')}`; }

// from~to(포함) 에 규칙이 해당하는 날짜들
export function expandRules(rules, from, to) {
  const out = [];
  for (const [ruleId, rule] of Object.entries(rules || {})) {
    if (rule.active === false) continue;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (ruleHits_(rule, d)) out.push({ ruleId, date: d, title: rule.title, area: rule.area });
    }
  }
  return out;
}

// 오늘부터 horizonDays 일 안에서 아직 할 일로 안 만들어진 반복 건의 patch.
// 사용자가 지운 건 다시 만들지 않도록, 지운 날짜를 skipped/ 에 남기는 건 planner.js 의 몫이 아니라
// 여기서 처리한다: 규칙 쪽 skip 목록(rule.skip)에 든 날짜는 펼치지 않는다.
export function planMaterialize(planner, today, { horizonDays = 14, now }) {
  const patch = {};
  for (const o of expandRules(planner?.rules, today, addDays(today, horizonDays))) {
    if (planner.rules[o.ruleId].skip?.[o.date]) continue;
    const id = ruleTaskId(o.ruleId, o.date);
    if (planner?.tasks?.[id]) continue;
    patch[`tasks/${id}`] = normalizeTask({ title: o.title, area: o.area, due: o.date, ruleId: o.ruleId, src: 'rule' }, { now });
  }
  return patch;
}

export function planAddRule(input, { id }) {
  if (!isValidId(id)) throw new Error('규칙 id가 올바르지 않습니다');
  return { [`rules/${id}`]: normalizeRule(input) };
}

const RULE_FIELDS = ['title', 'area', 'every', 'dow', 'nth', 'day', 'until', 'interval', 'start', 'active'];

// 규칙 고치기 — 칸마다 써서 skip(지운 날짜 목록)은 그대로 남긴다. 이미 만들어진 앞날의 열린 반복 건은 새 규칙에 안 맞으면 지운다.
export function planEditRule(planner, ruleId, input, { today }) {
  const old = planner?.rules?.[ruleId];
  if (!old || !isValidId(ruleId)) throw new Error('규칙을 찾을 수 없습니다');
  const next = normalizeRule({ ...input, active: input.active ?? old.active });
  const patch = {};
  for (const k of RULE_FIELDS) patch[`rules/${ruleId}/${k}`] = next[k] ?? null;
  const stale = new Set(expandRules({ [ruleId]: next }, today, addDays(today, 400)).map(o => o.date));
  for (const [id, t] of Object.entries(planner.tasks || {})) {
    if (t.ruleId === ruleId && t.status === 'open' && t.due >= today && !stale.has(t.due)) patch[`tasks/${id}`] = null;
  }
  return patch;
}

// 규칙 지우기 — 앞날의 열린 반복 건도 함께 지운다 (끝낸 건·지난 건은 기록으로 남는다)
export function planDeleteRule(planner, ruleId, { today }) {
  if (!isValidId(ruleId)) throw new Error('규칙 id가 올바르지 않습니다');
  const patch = { [`rules/${ruleId}`]: null };
  for (const [id, t] of Object.entries(planner?.tasks || {})) {
    if (t.ruleId === ruleId && t.status === 'open' && t.due >= today) patch[`tasks/${id}`] = null;
  }
  return patch;
}

// 반복에서 생긴 할 일을 지울 때: 같은 날짜로 다시 만들어지지 않게 skip 에 적는다
export function planSkipRuleDate(ruleId, date) {
  if (!isValidId(ruleId) || !isDateStr(date)) throw new Error('규칙 id 또는 날짜가 올바르지 않습니다');
  return { [`rules/${ruleId}/skip/${date}`]: true };
}

// ------------------------------------------------------------
// 수업 준비 — 진도표에서 자동으로 만든다
//   같은 과목·학년 반들을 한 묶음으로 보고, 묶음 안에서 그 차시를 가장 먼저 가르치는 날의
//   전날(주말이면 금요일)을 마감으로 한 할 일을 첫 수업 7일 전부터 만든다.
//   id 는 묶음+차시로 정해져(p{묶음}_{차시}) 여러 기기가 동시에 돌려도 한 건이다.
//   지운 건 prepSkip/{id} 에 남겨 다시 만들지 않고, 끝낸·보관한 건 건드리지 않는다.
//   마감을 효니가 직접 고친 건(prepDue 와 다른 due) 진도가 밀려도 그대로 둔다.
//   2026-12-04: 전에는 «주제 목록이 똑같은 반»끼리만 묶어서, 한 반의 주제를 하나만 고쳐도 묶음이 갈라지고
//   묶음 id(첫 반 이름으로 만든 해시)가 바뀌어 같은 차시가 두 번 생겼다(효니 «중복으로 들어오는 일들이 많아»).
//   이제 과목·학년으로만 묶고, 그 차시 주제는 가장 먼저 가르치는 반 것을 쓴다.
//   예전 방식 id(묶음 안 아무 반 이름 해시)로 이미 있거나 지운 건도 같은 일로 보고 다시 만들지 않는다.
// ------------------------------------------------------------
export const PREP_EXCLUDE = /글쓰기|복습|마지막 정리|독서/;
const DOW_KO = { sun: '일', mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토' };

function hash_(s) {
  let h = 5381;
  for (const ch of s) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
  return h.toString(36);
}

export function prepTaskId(groupId, step) { return `p${groupId}_${step}`; }

function prevSchoolDay_(date) {
  let d = addDays(date, -1);
  while (['sat', 'sun'].includes(weekdayKey(d))) d = addDays(d, -1);
  return d;
}

const dateLabel_ = d => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}(${DOW_KO[weekdayKey(d)]})`;

// 진도표 묶음 [{ id, subject, keys, legacyIds }] — 과목·학년마다 하나, curriculum 이 비어 있는 반은 뺀다.
// id 는 묶음 첫 반 이름의 해시라 예전 방식에서 첫 묶음과 id 가 같다(이미 만든 할 일이 그대로 이어짐).
// legacyIds 는 예전 방식이 만들 수 있었던 묶음 id 전부(반마다 하나) — 중복·지운 기록을 찾는 데 쓴다.
export function prepGroups(data) {
  const groups = new Map();
  for (const key of allKeys(data)) {
    const topics = data.curriculum?.[key];
    if (!topics || !Object.values(topics).some(Boolean)) continue;
    const i = key.indexOf('_');
    const cls = key.slice(0, i), subject = key.slice(i + 1);
    const sig = `${subject}|${gradeOf(cls)}`;
    if (!groups.has(sig)) groups.set(sig, { subject, keys: [] });
    groups.get(sig).keys.push(key);
  }
  return [...groups.values()].map(g => {
    const legacyIds = [...new Set(g.keys.map(k => hash_(`${g.subject}|${k}`)))];
    return { ...g, id: legacyIds[0], legacyIds };
  });
}

export function planPrepSync(planner, data, today, { horizonDays = 7, now } = {}) {
  const patch = {};
  if (!data?.semester || !isDateStr(today)) return patch;
  const limit = addDays(today, horizonDays);
  const clsOf = k => k.slice(0, k.indexOf('_'));
  for (const g of prepGroups(data)) {
    // 반별로 각 차시를 처음 가르치는 날 (그 반 진도표에 주제가 있는 차시만)
    const firsts = new Map();   // step → [{ key, date, p }] (반마다 가장 이른 정규 수업)
    for (const key of g.keys) {
      let rows;
      try { rows = buildLedger(data, key); } catch (_) { continue; }
      const seen = new Map();
      for (const r of rows) {
        if (r.kind === 'regular' && !seen.has(r.step)) seen.set(r.step, { key, date: r.date, p: r.p });
      }
      for (const [step, v] of seen) {
        if (!String(data.curriculum?.[key]?.[step] ?? '').trim()) continue;
        if (!firsts.has(step)) firsts.set(step, []);
        firsts.get(step).push(v);
      }
    }
    for (const [step, all] of firsts) {
      // 반마다 그 차시 주제 — 같은 학년에서 진도표가 다른 반(복습·글쓰기 차시인 반)은 빼고, 남은 반 중 가장 먼저 가르치는 반 기준
      const topicOf = v => String(data.curriculum[v.key][step]).trim();
      const list = all.filter(v => !PREP_EXCLUDE.test(topicOf(v)))
        .sort((a, b) => a.date.localeCompare(b.date) || a.p - b.p);
      if (!list.length) continue;
      const first = list[0];
      const topic = topicOf(first);
      if (first.date <= today) continue;
      const due = prevSchoolDay_(first.date) < today ? today : prevSchoolDay_(first.date);
      const id = prepTaskId(g.id, step);
      const sameIds = g.legacyIds.map(gid => prepTaskId(gid, step));
      const haveId = sameIds.find(x => planner?.tasks?.[x]);
      // 지운 기록이 있어도 남은 건이 있으면 그 건은 계속 마감을 따라간다 (겹친 것 하나만 지운 경우)
      if (!haveId && sameIds.some(x => planner?.prepSkip?.[x])) continue;
      // 주제가 다른 반은 그 반 주제를 붙여 보인다 (한 차시에 한 건이라 제목에는 첫 반 주제만)
      const note = `첫 수업 ${dateLabel_(first.date)} ${first.p}교시 ${clsOf(first.key)}\n` +
        list.slice(1).map(v => `· ${clsOf(v.key)} ${dateLabel_(v.date)} ${v.p}교시${topicOf(v) !== topic ? ` — ${topicOf(v)}` : ''}`).join('\n');
      if (!haveId) {
        if (first.date > limit) continue;   // 아직 먼 수업은 7일 안으로 들어올 때 만든다
        patch[`tasks/${id}`] = normalizeTask({
          title: `수업 준비 · ${g.subject} ${step}차시 ${topic}`, area: '수업', due, prepDue: due, note: note.trim(), src: 'prep',
        }, { now });
      } else {
        // 이미 있는 건(예전 방식으로 여러 건 생겼으면 그중 첫 건만) 자동 마감을 따라가게 한다
        const old = planner.tasks[haveId];
        if (old.status === 'open' && old.prepDue && old.due === old.prepDue && old.due !== due) {
          Object.assign(patch, taskPatch_(haveId, { due, prepDue: due, note: note.trim() }, now));
        }
      }
    }
  }
  return patch;
}

// 예전 방식으로 같은 차시가 두 건 이상 생긴 수업 준비 — 하나만 남기고 지워도 되는 열린 건의 id 목록.
// 남길 건: 끝낸·보관한 게 있으면 그것(열린 건은 모두 중복), 아니면 효니가 손댄 것(마감 고침·오늘·칸) → 새 id → 먼저 만든 것.
// 지울 건은 손대지 않은(마감 그대로, 오늘·칸 없음) 열린 건만. 화면의 «중복 정리»가 지운다(prepSkip 에 남아 다시 안 생김)
export function prepDuplicates(planner, data) {
  const out = [];
  const touched = t => t.due !== t.prepDue || t.today || t.slot;
  for (const g of prepGroups(data)) {
    const steps = new Map();
    for (const [tid, t] of Object.entries(planner?.tasks || {})) {
      const m = tid.match(/^p(.+)_(\d+)$/);
      if (!m || t?.src !== 'prep' || !g.legacyIds.includes(m[1])) continue;
      if (!steps.has(m[2])) steps.set(m[2], []);
      steps.get(m[2]).push([tid, t]);
    }
    for (const [step, list] of steps) {
      const open = list.filter(([, t]) => t.status === 'open');
      if (list.length < 2 || !open.length) continue;
      const keep = list.find(([, t]) => t.status !== 'open')
        || open.find(([, t]) => touched(t))
        || open.find(([tid]) => tid === prepTaskId(g.id, step))
        || [...open].sort((a, b) => String(a[1].createdAt || '').localeCompare(String(b[1].createdAt || '')) || a[0].localeCompare(b[0]))[0];
      for (const [tid, t] of open) if (tid !== keep[0] && !touched(t)) out.push(tid);
    }
  }
  return out;
}

// ------------------------------------------------------------
// 애매한 기간 — "한 달 내", "이번 주 중", "10월 중" 처럼 날짜를 못 박지 않은 마감
//   그 기간의 끝날짜를 due 로, 말 그대로를 dueText 로 저장한다 → 마감 지남·이번 주 같은 묶음 계산은 그대로 쓴다.
// ------------------------------------------------------------
export const FUZZY_PRESETS = ['오늘', '내일', '이번 주 중', '다음 주 중', '2주 내', '이번 달 중', '다음 달 중', '한 달 내', '3개월 내', '올해 안'];

function monthEnd_(y, m) { return `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth_(y, m)).padStart(2, '0')}`; }

// n개월 뒤 같은 날 (그 달에 없는 날이면 말일)
function addMonths_(date, n) {
  const [y0, m0, d0] = date.split('-').map(Number);
  const idx = y0 * 12 + (m0 - 1) + n;
  const y = Math.floor(idx / 12), m = idx % 12 + 1;
  return `${y}-${String(m).padStart(2, '0')}-${String(Math.min(d0, daysInMonth_(y, m))).padStart(2, '0')}`;
}

// 말("한 달 내", "3개월 내", "2주 내", "10월 중", FUZZY_PRESETS) → { due, dueText } | null
export function resolveFuzzy(label, today) {
  const t = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (!isDateStr(today)) return null;
  const [y, m] = today.split('-').map(Number);
  let due = null, k;
  if (t === '오늘') due = today;
  else if (t === '내일') due = addDays(today, 1);
  else if (t === '이번 주 중') { const fri = addDays(mondayOf_(today), 4); due = fri >= today ? fri : addDays(mondayOf_(today), 6); }
  else if (t === '다음 주 중') due = addDays(mondayOf_(today), 7 + 4);
  else if (t === '이번 달 중') due = monthEnd_(y, m);
  else if (t === '다음 달 중') due = monthEnd_(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1);
  else if (t === '올해 안') due = `${y}-12-31`;
  else if (t === '한 달 내') due = addMonths_(today, 1);
  else if ((k = /^(\d{1,2}) ?주 내$/.exec(t)) && Number(k[1]) >= 1) due = addDays(today, 7 * Number(k[1]));
  else if ((k = /^(\d{1,2}) ?개월 내$/.exec(t)) && Number(k[1]) >= 1) due = addMonths_(today, Number(k[1]));
  else if ((k = /^(\d{1,2})월 중$/.exec(t)) && Number(k[1]) >= 1 && Number(k[1]) <= 12) {
    due = monthEnd_(y, Number(k[1]));
    if (due < today) due = monthEnd_(y + 1, Number(k[1]));
  }
  return due ? { due, dueText: t } : null;
}

// ------------------------------------------------------------
// 한 줄 입력 해석 — "내일 15시 학생회 회의 1시간", "논문 읽기 10/30까지", "다음주 금요일 보고서"
//   날짜만 있으면 마감일, 시각이 있으면 그날 그 시각의 칸(기본 60분, 마감도 그날)
//   "까지"가 붙으면 시각이 있어도 마감일만. 해석 못 한 부분은 제목에 그대로 남는다.
// ------------------------------------------------------------
const DOW_KO_IDX = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 };

function dowIndex_(dateStr) { return DOW_KEY.indexOf(weekdayKey(dateStr)); }

// 월요일 시작 주의 월요일
function mondayOf_(dateStr) {
  const i = dowIndex_(dateStr);
  return addDays(dateStr, i === 0 ? -6 : 1 - i);
}

function mdToDate_(m, d, today) {
  if (m < 1 || m > 12 || d < 1) return null;
  const y = Number(today.slice(0, 4));
  for (const yy of [y, y + 1]) {
    if (d > daysInMonth_(yy, m)) return null;
    const s = `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (s >= today) return s;   // 이미 지난 날짜면 내년
  }
  return null;
}

export function parseQuickInput(text, today) {
  let s = ` ${String(text ?? '').normalize('NFC').trim()} `;
  let date = null, startMin = null, dur = null, until = false, daily = false;
  // 패턴에 맞고 fn 이 false 를 돌려주지 않으면 그 부분을 제목에서 떼어 낸다 (해석 못 한 값은 제목에 남긴다)
  const eat = (re, fn) => { const m = re.exec(s); if (!m || fn(m) === false) return false; s = s.replace(re, ' '); return true; };

  until = eat(/까지/, () => true);
  daily = eat(/(?<![가-힣])매일(?![가-힣])/, () => true);   // "매일" 만 단독으로 쓴 말 ("매일같이"·"매일경제"는 그대로 둔다)

  // 걸리는 시간: 1시간 30분 / 2시간 / 45분
  eat(/(\d+)\s*시간(?:\s*(\d+)\s*분)?/, m => { dur = Number(m[1]) * 60 + Number(m[2] || 0); });
  // 시각: 오후 3시 30분 / 15시 / 15:30
  const setTime = (h, mi, marker) => {
    if (marker === '오후' && h < 12) h += 12;
    else if (marker === '오전' && h === 12) h = 0;
    else if (!marker && h >= 1 && h <= 6) h += 12;    // "3시"는 보통 오후
    if (h > 23 || mi > 59) return false;
    startMin = h * 60 + mi;
    return true;
  };
  // 시간 범위: 15:30~18:20 / 15:30-18:20 / 오후 3시 30분~6시 20분 — 시작 시각과 걸리는 시간을 한꺼번에 읽는다
  // 양쪽 모두 "시"나 ":"가 붙어야 범위로 본다 ("11/4-5" 같은 날짜 범위와 안 섞이게). 끝이 시작보다 늦지 않으면 그대로 둔다.
  const TIME = '(\\d{1,2})(?::(\\d{2})(?!\\d)|시(?:\\s*(\\d{1,2})\\s*분)?)';
  eat(new RegExp(`(?<![\\d/])(오전|오후)?\\s*${TIME}\\s*[~\\-–—]\\s*(오전|오후)?\\s*${TIME}`), m => {
    const prev = startMin, prevDur = dur;
    if (!setTime(Number(m[2]), Number(m[3] ?? m[4] ?? 0), m[1])) return false;
    const a = startMin;
    if (!setTime(Number(m[6]), Number(m[7] ?? m[8] ?? 0), m[5] || (m[1] === '오후' && Number(m[6]) < 12 ? '오후' : null)) || startMin <= a) {
      startMin = prev; dur = prevDur; return false;
    }
    dur = startMin - a; startMin = a;
  });
  // 숫자와 "시" 사이는 붙여 쓴 것만 시각으로 읽는다 ("1/5 시험"의 "5 시"는 시각이 아니다)
  if (startMin == null) eat(/(오전|오후)?\s*(\d{1,2})시(?![간험])(?:\s*(\d{1,2})\s*분)?/, m => setTime(Number(m[2]), Number(m[3] || 0), m[1]));
  if (startMin == null) eat(/(?<![\d/])(\d{1,2}):(\d{2})(?!\d)/, m => setTime(Number(m[1]), Number(m[2]), null));
  if (dur == null) eat(/(\d+)\s*분/, m => { dur = Number(m[1]); });

  // 날짜 (한 가지만 읽는다)
  const setDate = d => { date = d; return d != null; };
  const found =
    eat(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/, m => setDate(mdToDate_(Number(m[1]), Number(m[2]), today)))
    || eat(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/, m => setDate(mdToDate_(Number(m[1]), Number(m[2]), today)))
    || eat(/모레/, () => setDate(addDays(today, 2)))
    || eat(/내일/, () => setDate(addDays(today, 1)))
    || eat(/오늘/, () => setDate(today));
  if (!found) {
    eat(/(다음\s*주|이번\s*주)?\s*([월화수목금토일])요일/, m => {
      const want = DOW_KO_IDX[m[2]];
      if (m[1]) {
        const off = want === 0 ? 6 : want - 1;
        return setDate(addDays(mondayOf_(today), off + (m[1].startsWith('다음') ? 7 : 0)));
      }
      return setDate(addDays(today, (want - dowIndex_(today) + 7) % 7 || 7));   // 오늘 요일이면 다음 주
    });
  }

  // 애매한 기간 — 날짜를 못 읽었을 때만. 끝말(중/내/안에)이 꼭 있어야 읽는다 ("다음주 금요일"과 안 섞이게)
  let fuzzy = null;
  if (!date) {
    const END = '\\s*(?:중|안에?|내|이내)(?:에|으로)?';
    const tryF = (re, mk) => eat(re, m => { const f = resolveFuzzy(mk(m), today); if (f) fuzzy = f; return !!f; });
    tryF(new RegExp(`(이번|다음)\\s*(주|달)${END}`), m => `${m[1]} ${m[2]} 중`)
      || tryF(new RegExp(`(한|\\d{1,2})\\s*(주|달|개월)${END}`), m => (m[1] === '한' ? (m[2] === '주' ? '1주 내' : '한 달 내') : `${m[1]}${m[2] === '주' ? '주' : '개월'} 내`))
      || tryF(new RegExp(`(\\d{1,2})\\s*월${END}`), m => `${m[1]}월 중`)
      || tryF(new RegExp(`올해${END}|연말`), () => '올해 안');
  }

  const title = s.replace(/\s+/g, ' ').trim();
  const out = { title, due: null, slot: null };
  if (fuzzy) { out.due = fuzzy.due; out.dueText = fuzzy.dueText; }
  if (daily) out.daily = true;   // 매일 하는 일은 하루짜리 칸을 만들지 않는다 (날짜는 마감일)
  if (date) {
    out.due = date;
    if (startMin != null && !until && !daily) {
      const min = dur || 60;
      if (startMin + min <= 24 * 60) out.slot = { date, start: minToTime(startMin), min };
    }
  }
  if (dur && !out.slot) out.durationMin = dur;   // 칸 없이 걸리는 시간만 말한 경우 — 나중에 칸에 놓을 때 쓴다
  return out;
}

// 제목에서 영역 짐작 — 맞는 말이 없으면 null (그때는 고른 영역을 그대로 쓴다)
// 앞에 있는 영역이 먼저다: "대학원 수업 과제"는 수업이 아니라 대학원.
const AREA_HINTS = [
  ['학생회', /학생회|학생자치|자치회|임원|부회장|전교회장/],
  ['대학원', /대학원|논문|학회|학위|지도교수|리포트|보고서\s*제출|발표\s*자료|녹화\s*강의|원우/],
  ['독서', /독서|서평|책\s*읽|도서/],
  ['연수', /연수|워크숍|워크샵|직무연수|이수/],
  ['투자', /투자|주식|ETF|매수|매도|코인|종목/i],
  ['수업', /수업|차시|수행평가|활동지|학습지|채점|주제\s*\d+|시험|출제|평가|학급|단원|교과|진도|결시/],
  ['학교', /공문|기안|품의|출장|결재|업무계획|회의|담임|생기부|생활기록부|나이스|NEIS|성적|학부모|상담|행정/i],
];

// 오늘 직접 적어 넣은 할 일 — 목록 맨 위 "방금 추가"에 모은다 (반복·수업 준비처럼 저절로 생긴 건 뺀다)
export function isFresh(t, today) {
  return t.status === 'open' && t.kind !== 'watch' && !t.ruleId && !t.prepDue && (t.src || 'app') === 'app'
    && String(t.createdAt || '').startsWith(today);
}

export function guessArea(title) {
  const s = String(title ?? '').normalize('NFC');
  const hit = AREA_HINTS.find(([, re]) => re.test(s));
  return hit ? hit[0] : null;
}

// 여러 줄 붙여넣기 — 줄마다 할 일 하나. 글머리표(-, •, *)·번호(1. / 1))·체크박스([ ], ☐)는 떼고 빈 줄은 버린다(최대 max줄).
// Claude·노션·공문에서 뽑은 목록을 입력칸에 통째로 붙일 때 쓴다. 각 줄의 날짜·영역 해석은 parseQuickInput 그대로.
// 여러 줄 붙여넣기 검사 — 한 줄 입력(addByText)과 같은 규칙을 줄마다, 위에서부터 차례로 적용한다 (2026-11-15).
// rows: [{ p: parseQuickInput 결과, area, picked }] — picked 가 false 인 줄은 검사만 하고 다음 줄 계산에 넣지 않는다.
// 앞 줄에서 놓은 칸·오늘 상한·제목은 뒷줄 검사에 들어간다(줄끼리 겹침). 돌려주는 줄마다:
//   dup: 'open'(같은 제목의 열린 일이 이미 있음) | 'line'(위 줄과 같은 제목) | null
//   slot: 실제로 저장할 칸(겹치거나 오늘 상한이면 null), slotNote: 칸을 비운 까닭(없으면 '')
export function checkBulkRows(rows, { tasks = [], data = {}, today, settings = DEFAULT_SETTINGS } = {}) {
  const virtual = [...tasks];
  const seen = new Set();
  const norm = s => String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  return rows.map((r, i) => {
    const title = norm(r.p?.title);
    const out = { dup: null, slot: null, slotNote: '' };
    if (!title) return out;
    if (findOpenTaskByTitle(tasks, title)) out.dup = 'open';
    else if (seen.has(title)) out.dup = 'line';
    let slot = r.p.slot || null;
    if (slot) {
      const c = slotConflict(data, virtual, slot.date, slot.start, slot.min, { settings });
      if (!c.ok) {
        out.slotNote = c.reason === 'class' ? `수업(${c.with.label})과 겹쳐요` : c.reason === 'task' ? `할 일(${c.with.title})과 겹쳐요` : '하루 칸 밖이에요';
        slot = null;
      } else if (slot.date === today && !checkTodayAdd(virtual, { id: '' }, today, settings).ok) {
        out.slotNote = `오늘 할 일이 ${resolveSettings(settings).todayCap}개라서`;
        slot = null;
      }
    }
    out.slot = slot;
    if (r.picked !== false) {
      seen.add(title);
      virtual.push({ id: `bulk${i}`, title, kind: 'once', status: 'open', slot, today: null, daily: r.p.daily === true, due: r.p.due ?? null });
    }
    return out;
  });
}

export function splitBulkLines(text, max = 50) {
  const LEAD = /^\s*(?:[-*•·▪■□☐✓✔]|\[[ xX]?\]|\d{1,2}[.)]|\(\d{1,2}\))\s+/;
  return String(text ?? '').normalize('NFC').split(/\r?\n/)
    .map(s => s.replace(LEAD, '').replace(LEAD, '').trim())
    .filter(Boolean)
    .slice(0, max);
}

// ------------------------------------------------------------
// 쓰기 경로 검사 — planner 밖(v2 진도 데이터 등)을 건드리는 patch 는 DB에 보내지 않는다
// ------------------------------------------------------------
const PATCH_PATH_RE = /^(?:tasks\/[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z]{1,20})?|rules\/[A-Za-z0-9_-]{1,64}(?:\/(?:[A-Za-z]{1,20}|skip\/\d{4}-\d{2}-\d{2}))?|settings(?:\/[A-Za-z]{1,20})?|prepSkip\/[A-Za-z0-9_-]{1,64}|inbox\/[A-Za-z0-9_-]{1,64}|log\/[A-Za-z0-9_-]{1,64})$/;

// ------------------------------------------------------------
// 쿨메신저 받은편지함 — 예약 작업이 후보를 inbox 에 넣고, 효니가 «담기»를 누르면 정상 할 일로 등록한다
// ------------------------------------------------------------
const INVISIBLE_RE = /[\u0000-\u001f\u007f​-‏‪-‮⁠-⁤﻿]/g;
const cleanText_ = s => String(s ?? '').normalize('NFC').replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
const isRealDate_ = s => isDateStr(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

// 같은 후보를 두 기기에서 담아도 같은 키에 쓰도록 할 일 id 를 후보 id 에서 정한다
export const inboxTaskId = item => `c_${item.id}`.slice(0, 64);

export function listInbox(planner) {
  return Object.entries(planner?.inbox || {})
    .filter(([id, v]) => ID_RE.test(id) && v && typeof v.title === 'string' && cleanText_(v.title))
    .map(([id, v]) => ({
      id,
      title: cleanText_(v.title).slice(0, MAX_TITLE),
      from: cleanText_(v.from).slice(0, 30),
      due: isRealDate_(v.due) ? v.due : null,
      dueText: cleanText_(v.dueText).slice(0, MAX_DUETEXT),
      at: String(v.at ?? ''),
    }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export function planInboxAccept(item, { now, existing = [] }) {
  const id = inboxTaskId(item);
  // 이미 담긴 후보(다른 기기에서 먼저 담음)는 할 일을 다시 만들지 않고 후보만 지운다
  if (existing.some(t => t.id === id)) return planInboxDismiss(item);
  const patch = planAddTask({
    title: item.title, area: '학교', due: item.due, dueText: item.dueText,
    note: item.from ? `쿨메신저 · ${item.from}` : '쿨메신저', src: 'coolmessenger',
  }, { id, now });
  patch[`inbox/${item.id}`] = null;
  return patch;
}

export function planInboxDismiss(item) {
  if (!ID_RE.test(item?.id || '')) throw new Error('후보 id가 올바르지 않습니다');
  return { [`inbox/${item.id}`]: null };
}

export function assertPlannerPatch(patch) {
  for (const path of Object.keys(patch)) {
    if (!PATCH_PATH_RE.test(path)) throw new Error(`planner 밖이거나 올바르지 않은 경로입니다: ${path}`);
  }
  return patch;
}
