// 할 일 탭 — 관리자 전용. app.js 가 로그인 뒤에 따로 불러온다(import() ) → 이 파일에 문제가 생겨도 시간표는 그대로 뜬다.
// 저장은 users/{uid}/planner/ 아래만 (진도 데이터 v2 와 분리). 계산은 모두 engine/task-engine.js 가 한다.
// 데이터가 바뀌는 길은 commit() 하나뿐이고, 그 안에서 assertPlannerPatch 로 planner 밖 경로 쓰기를 막는다.
import { db, ref, update, onValue } from './firebase.js';
import { applyPatch, addDays, timeToMin, DOW_KEY } from './engine/progress-engine.js';
import * as T from './engine/task-engine.js';
import { createCalendar, reasonText } from './planner-cal.js';
// 움직이는 아이콘(Lucian Icons, MIT) — 프로젝트 안에 복사해 쓴다 (외부 로드 없음)
import './icons/lucian/calendar.js';
import './icons/lucian/list.js';
import './icons/lucian/flag.js';
import './icons/lucian/clock.js';
import './icons/lucian/plus.js';

const DOW_KO = ['일', '월', '화', '수', '목', '금', '토'];
const LOG_MAX = 80;
const UNDO_MS = 6000;
const BULK_UNDO_MS = 12000;   // 여러 개를 한 번에 바꾼 뒤에는 되돌리기 줄을 더 오래 둔다
const SECTIONS = [
  ['fresh', '방금 추가', '오늘 적어 넣은 일 · 맨 위에 모아 둬요'],
  ['overdue', '⚠ 마감 지남', '오늘 결정해야 하는 일'],
  ['today', '오늘', ''],
  ['week', '이번 주', '앞으로 7일 안'],
  ['later', '나중', ''],
  ['undated', '날짜 없음', '⋮⋮ 를 끌어서 우선순위를 정하세요'],
  ['watch', '지켜보기', '기한 없이 두고 보는 것 · ⋮⋮ 로 순서 변경'],
];

// 긴 묶음은 처음에 이만큼만 보여 주고 "더 보기"로 펼친다 (없는 묶음은 전부 보인다)
const SEC_LIMIT = { later: 5 };
const FRESH_MAX = 6;
// 효니가 끌어서 순서를 정하는 묶음 (나머지는 마감순이라 끌 수 없다)
const DRAGGABLE = ['undated', 'watch'];

// ------------------------------------------------------------
// 날짜·문자열 도구
// ------------------------------------------------------------
const pad = n => String(n).padStart(2, '0');
function todayStr() { const n = new Date(); return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`; }
function nowStamp() { const n = new Date(); return `${todayStr()} ${pad(n.getHours())}:${pad(n.getMinutes())}:${pad(n.getSeconds())}`; }
function parts(s) { return s.split('-').map(Number); }
function dowOf(s) { const [y, m, d] = parts(s); return new Date(y, m - 1, d).getDay(); }
function fmtMD(s) { const [, m, d] = parts(s); return `${m}/${d}(${DOW_KO[dowOf(s)]})`; }
function daysBetween(a, b) { const u = s => { const [y, m, d] = parts(s); return Date.UTC(y, m - 1, d); }; return Math.round((u(b) - u(a)) / 86400000); }
function nextWorkday(s) { let d = addDays(s, 1); while ([0, 6].includes(dowOf(d))) d = addDays(d, 1); return d; }
function esc(v) { return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function dueLabel(t, today) {
  const d = t.slot?.date || t.due;
  if (!d) return '';
  const n = daysBetween(today, d);
  let s;
  if (n === 0) s = '오늘';
  else if (n === 1) s = '내일';
  else if (n === -1) s = '어제';
  else if (n < 0) s = `${-n}일 지남`;
  else if (n <= 14) s = `D-${n} ${fmtMD(d)}`;
  else s = fmtMD(d);
  if (t.slot) s += ` ${t.slot.start} (${t.slot.min}분)`;
  else if (t.dueText) s = `${t.dueText} (${s})`;   // 애매한 기간으로 정한 마감: "한 달 내 (D-31 11/23(월))"
  return s;
}

// 할 일 검색 — 띄어 쓴 낱말이 제목이나 메모에 모두 들어 있으면 맞는 것으로 본다 (대소문자 무시)
// 열린 일의 «누구를·무엇을 기다림»(⏳ 부장님 결재)도 줄에 보이므로 같이 찾는다 (2026-11-15)
function searchWords(q) { return String(q || '').toLowerCase().split(/\s+/).filter(Boolean); }
function matchesSearch(t, words) {
  const who = T.waitMark(t, '')?.who || '';
  const hay = `${t.title || ''} ${t.note || ''} ${who}`.toLowerCase();
  return words.every(w => hay.includes(w));
}

// 기다림 거르기 칩 — [값, 이름]. 값 '' 은 전체
// 📬 확인할 것(2026-11-30)은 «내 차례» 바로 뒤 — 효니 손에 있지만 직접 할 일과 섞지 않는다
const WAIT_FILTERS = [['', '전체'], ['mine', '내 차례'], ['review', '📬 확인할 것'], ['waiting', '⏳ 남 기다림'], ['blocked', '🚧 막힘']];
const WAIT_ICON = T.WAIT_ICONS;
const WAIT_NAME = T.WAIT_NAMES;
// 목록 줄·마감 지남 정리 창이 같이 쓰는 기다림 표시 «⏳ 부장님 결재 · 4일째» (3일 넘으면 진하게). 내 차례·끝낸 일은 빈 글
function waitBadgeHtml(t, today) {
  const m = T.waitMark(t, today);
  if (!m) return '';
  return `<span class="pl-wait pl-wait-${m.state}${m.long ? ' pl-wait-long' : ''}" title="${WAIT_NAME[m.state]}${t.wait.since ? ` · ${esc(fmtMD(t.wait.since))}부터` : ''}">${esc(m.text)}</span>`;
}

function store_(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { /* 저장소가 막힌 환경 */ } return null; }

// 화면 확인용 — 데모에서만 쓰는 예시 (오늘 날짜 기준)
function demoSeed(today) {
  const d = n => addDays(today, n);
  const mk = (title, area, f = {}) => ({ title, area, kind: 'once', status: 'open', createdAt: `${d(-20)} 09:00:00`, updatedAt: `${d(-20)} 09:00:00`, ...f });
  return {
    tasks: {
      d1: mk('고사원안 검토', '수업', { due: d(5), wait: { state: 'waiting', who: '부장님 결재', since: d(-4) } }),
      d11: mk('체험학습 결과 보고', '학교', { due: d(3), wait: { state: 'waiting', who: '교육청 회신', since: d(-1) } }),
      d12: mk('학생회 예산 집행', '학생회', { due: d(7), wait: { state: 'blocked', who: '행정실 품의 반려', since: d(-2) } }),
      // 오늘·마감 지남인 기다림 — 작은 창·위젯·달력·마감 지남 정리 창의 ⏳/🚧 표시 확인용 (2026-11-15)
      d13: mk('방과후 강사 계약서', '학교', { due: today, wait: { state: 'waiting', who: '강사 서명', since: d(-1) } }),
      d14: mk('동아리 물품 구입', '학교', { due: d(-2), wait: { state: 'blocked', who: '예산 미배정', since: d(-5) } }),
      // 📬 확인할 것 — 날짜 없어도 오늘 맨 위 (2026-11-30)
      d17: mk('3-7 세특 등록 미리보기 확인', '수업', { wait: { state: 'review', who: 'Claude', since: d(-1) } }),
      d2: mk('학생회 안건 정리', '학생회', { today }),
      d3: mk('ESG 경영 녹화 강의 듣기', '대학원', { due: today }),
      d4: mk('도서관 서평 쓰기 대회 제출', '독서', { due: d(9), link: 'https://example.com' }),
      d5: mk('임승휘 논문 읽기', '대학원', { due: d(-3) }),
      d6: mk('2학년 수행 결시자 응시 기회', '수업', { due: d(-1) }),
      d7: mk('학생회 포스터 정리', '학생회'),
      d8: mk('투자 종목 점검', '투자', { kind: 'watch' }),
      d9: mk('자치 활동 기재록', '학생회', { due: d(30) }),
      d10: mk('법정의무연수 수강', '연수', { status: 'done', doneAt: `${today} 08:00:00`, due: d(-2) }),
      // 이번 주 한 화면 확인용 (2026-11-17) — 어제 끝낸 일, 어제 몫을 끝낸 매일 일
      d15: mk('3학년 활동지 인쇄', '수업', { status: 'done', doneAt: `${d(-1)} 15:00:00` }),
      d16: mk('책 30쪽 읽기', '독서', { daily: true, dailyDone: d(-1) }),
    },
    rules: {},
    settings: {},
    inbox: {
      i1: { title: '부담임 11/4 외부 체험 일정 회신', from: '김데모', due: d(2), at: `${today} 10:49:00` },
      i2: { title: '12월 학생의견급식 자료 준비', from: '이데모', dueText: '12월 전', due: d(30), at: `${today} 11:04:00` },
    },
  };
}

// ------------------------------------------------------------
// 만들기 — app.js 가 부른다
//   uid, demo, getSchoolData()(시간표 데이터: 수업과 겹침 검사용), toast(msg, isErr)
// ------------------------------------------------------------
export function createPlanner({ uid, demo = false, getSchoolData = () => null, getLessonInfo = null, toast = () => {}, portalUrl = '' }) {
  let store = demo ? demoSeed(todayStr()) : { tasks: {}, rules: {}, settings: {} };
  let loaded = demo;
  let loadError = '';
  let unsub = null;
  let filterArea = store_('plannerArea') || '';
  let filterWait = WAIT_FILTERS.some(([k]) => k === store_('plannerWait')) ? store_('plannerWait') : '';   // '' | mine | review | waiting | blocked
  let waitAnim = false;          // 기다림 칩을 바꾼 직후 한 번만 목록을 살짝 띄워 보인다
  let addArea = store_('plannerAddArea') || '수업';
  let undo = null;               // { id, timer }
  let reviewDismissed = false;   // 이번 화면(새로고침 전)에서 "나중에"를 누름
  let reviewHeldOn = '';   // 아이폰 위젯에서 온 날 — 그날은 새로고침 전까지 정리 창을 접어 둔다 (자동으로 다시 그려도 안 뜨게)
  let searchQ = '';              // 할 일 검색어 (저장하지 않는다)
  let materializedOn = '';
  let prepOn = '';
  let showClosed = false;
  const expanded = new Set();    // "더 보기"를 누른 묶음
  // 여러 개 고르기 (2026-12-04, 효니 «한 번에 정리하고 싶은데 다중 선택 기능 있으면 좋겠구») — 화면 상태라 저장하지 않는다
  let selecting = false;
  const picked = new Set();
  let secIds = {};               // 묶음 → 그 묶음 할 일 id (모두 고르기용, 그릴 때마다 새로)

  // 좁은 화면에서 목록/달력 중 보이는 쪽 (넓으면 둘 다 보인다). 'week' 는 «이번 주 한 화면»(영역×요일 칸) — 어느 폭에서나 혼자 보인다
  let view = ['cal', 'week'].includes(store_('plannerView')) ? store_('plannerView') : 'list';
  let weekOff = 0;               // 이번 주 한 화면에서 보고 있는 주 (0 = 이번 주, -1 = 지난 주). 저장하지 않는다
  let weekAnim = false;          // 보기·주를 바꾼 직후 한 번만 살짝 띄워 보인다
  let cal = null;

  const subs = new Set();        // 미니창처럼 바깥에서 데이터가 바뀌면 알려 달라는 곳
  const notify = () => subs.forEach(f => { try { f(); } catch (_) { /* 구독자 오류가 저장을 막지 않게 */ } });

  const inboxBusy = new Set();
  const root = () => document.getElementById('tab-tasks');
  const settings = () => T.resolveSettings(store.settings);
  const tasks = () => T.listTasks(store);
  const byId = id => tasks().find(t => t.id === id);

  // ---------- 저장: 이 함수 하나만 DB에 쓴다 ----------
  async function commit(patch, action) {
    const full = { ...patch };
    if (!Object.keys(full).length) return false;
    full[`log/${Date.now()}_${Math.random().toString(36).slice(2, 5)}`] = { t: nowStamp(), a: action };
    const logIds = Object.keys(store.log || {});
    if (logIds.length > LOG_MAX) {
      logIds.sort((a, b) => (store.log[a].t || '').localeCompare(store.log[b].t || ''))
        .slice(0, logIds.length - LOG_MAX).forEach(id => { full[`log/${id}`] = null; });
    }
    T.assertPlannerPatch(full);
    if (demo) { store = applyPatch(store, full); renderAll(); notify(); return true; }
    const abs = {};
    for (const [k, v] of Object.entries(full)) abs[`users/${uid}/planner/${k}`] = v;
    await update(ref(db), abs);      // 내 기기에는 바로 반영되고(onValue), 다른 기기로도 퍼진다
    return true;
  }

  async function run(fn, action, okMsg) {
    try {
      const patch = fn();
      const saved = await commit(patch, action);
      if (saved && okMsg) toast(okMsg);
      return saved;
    } catch (e) {
      console.error(e);
      toast(`저장하지 못했어요: ${e.message}`, true);
      cal?.render();      // 끌다 만 블록을 원래 자리로
      return false;
    }
  }

  // ---------- 틀(한 번만 만든다 — 입력 중인 글이 다시 그리다 사라지지 않게 목록만 갈아 끼운다) ----------
  function ensureShell() {
    const el = root();
    if (!el || el.querySelector('.pl-shell')) return;
    el.innerHTML = `
      <div class="pl-shell" data-view="${view}">
        <div class="pl-view-switch" role="group" aria-label="보기">
          <button type="button" data-act="view" data-v="list" class="${view === 'list' ? 'on' : ''}"><lucian-list size="20"></lucian-list> 목록</button>
          <button type="button" data-act="view" data-v="cal" class="${view === 'cal' ? 'on' : ''}"><lucian-calendar size="20"></lucian-calendar> 시간표</button>
          <button type="button" data-act="view" data-v="week" class="${view === 'week' ? 'on' : ''}" title="영역마다 한 줄 — 이번 주 할 일과 마지막 기록을 한 화면에"><span class="pw-ico" aria-hidden="true">▦</span> 이번 주</button>
        </div>
        <div class="pl-layout">
          <div class="pl-left">
            <div class="pl-head">
              <div><div class="pl-title-main">할 일</div><div class="pl-date" id="pl-date"></div></div>
              <div class="pl-head-r">
                <div class="pl-counter" id="pl-counter"></div>
                <button type="button" class="btn-secondary pl-rules-btn pl-select-btn" data-act="select-toggle" aria-pressed="false" title="여러 할 일을 골라 한 번에 완료·보관·지우기">☑ 여러 개</button>
                <button type="button" class="btn-secondary pl-rules-btn" data-act="rules" title="매주·격주·매월 반복되는 할 일">🔁 반복</button>
                ${portalUrl ? `<button type="button" class="btn-secondary pl-rules-btn pl-portal-btn" data-url="${esc(portalUrl)}" onclick="window.open(this.dataset.url, 'history26App')" title="history26 교사 대시보드 «📅 오늘» 탭 — 여기 할 일이 그대로 보이고 ✓도 눌러요">📘 포털</button>` : ''}
              </div>
            </div>
            <form class="pl-add" id="pl-add" autocomplete="off">
              <input class="pl-add-input" id="pl-add-input" type="text" maxlength="200"
                     placeholder="할 일을 적고 Enter" />
              <select class="pl-add-area" id="pl-add-area" aria-label="영역">
                ${T.AREAS.map(a => `<option value="${a}"${a === addArea ? ' selected' : ''}>${a}</option>`).join('')}
              </select>
              <button class="btn-primary pl-add-btn" type="submit"><lucian-plus size="18" tone="line"></lucian-plus> 추가</button>
            </form>
            <div class="pl-hint" id="pl-hint"></div>
            <div class="pl-search">
              <input class="pl-search-input" id="pl-search" type="search" maxlength="100" autocomplete="off"
                     placeholder="🔍 할 일 검색 (제목·메모, 끝낸 일 포함)" aria-label="할 일 검색" />
              <button type="button" class="pl-search-clear" data-act="search-clear" aria-label="검색 지우기" hidden>✕</button>
            </div>
            <div class="pl-filter pl-wait-filter" id="pl-wait-filter" role="group" aria-label="내 차례·기다림으로 거르기"></div>
            <div class="pl-filter" id="pl-filter"></div>
            <div class="pl-lists" id="pl-lists"></div>
            <div class="pl-selbar" id="pl-selbar" role="toolbar" aria-label="고른 할 일 한 번에" hidden></div>
          </div>
          <aside class="pl-cal" id="pl-cal" aria-label="시간표 달력"></aside>
          <section class="pl-week" id="pl-week" aria-label="이번 주 한 화면"></section>
        </div>
      </div>`;
    cal = createCalendar({
      root: el.querySelector('#pl-cal'),
      getTasks: tasks,
      getData: getSchoolData,
      getLessonInfo,
      getSettings: () => store.settings,
      today: todayStr,
      onSetSlot: setSlot,
      onOpen: openEdit,
      onUnplace: unplaceTask,
      onDone: t => completeTask(t.id),
      onEmpty: (date, start) => openPlaceModal({ date, start }),
      toast,
    });
    el.querySelector('#pl-add').addEventListener('submit', e => { e.preventDefault(); addFromInput(); });
    el.querySelector('#pl-add-input').addEventListener('input', updateHint);
    updateHint();
    el.querySelector('#pl-add-input').addEventListener('paste', onPasteBulk);
    el.querySelector('#pl-add-area').addEventListener('change', e => { addArea = e.target.value; store_('plannerAddArea', addArea); });
    const searchInput = el.querySelector('#pl-search');
    searchInput.addEventListener('input', () => { searchQ = searchInput.value; renderLists(); });
    searchInput.addEventListener('keydown', e => { if (e.key === 'Escape' && searchInput.value) { e.preventDefault(); setSearch(''); } });
    el.addEventListener('click', onClick);
    el.addEventListener('pointerdown', e => {
      const g = e.target.closest('.pl-grip');
      if (g) { startDrag(e, g.closest('li')); return; }
      const pb = e.target.closest('.pl-place');
      if (pb) {
        const t = byId(pb.closest('[data-id]')?.dataset.id);
        if (t) cal.startPlaceDrag(e, t, t.slot?.min || 60, () => openPlaceModal({ task: t }), pb);
        return;
      }
      // 줄 본문(제목 쪽)을 마우스로 끌어도 시간표에 놓을 수 있다. 터치는 목록 스크롤과 겹쳐서 달력 버튼으로만 끈다
      const main = e.target.closest('.pl-main');
      if (main && e.pointerType !== 'touch' && !e.target.closest('a, button, input')) {
        const li = main.closest('[data-id]');
        const t = li?.querySelector('.pl-place') && byId(li.dataset.id);
        if (t) cal.startPlaceDrag(e, t, t.slot?.min || 60, null, main, { row: true });
      }
    });
    el.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('.pl-main[data-act], .pw-t[data-act]')) e.target.click(); });
  }

  function updateHint() {
    const input = root()?.querySelector('#pl-add-input');
    const hint = root()?.querySelector('#pl-hint');
    if (!input || !hint) return;
    const p = T.parseQuickInput(input.value, todayStr());
    hint.classList.toggle('pl-hint-tip', !input.value.trim());
    if (!input.value.trim()) { hint.textContent = '예) 내일 15시 회의 1시간 · 논문 읽기 10/30까지 · 매일 스트레칭'; return; }
    const bits = [];
    if (p.daily) bits.push(p.dueText ? `${p.dueText} → ${fmtMD(p.due)}까지 매일` : p.due ? `${fmtMD(p.due)}까지 매일` : '끝낼 때까지 매일');
    else if (p.slot) bits.push(`${fmtMD(p.slot.date)} ${p.slot.start}부터 ${p.slot.min}분`);
    else if (p.dueText) bits.push(`${p.dueText} → ${fmtMD(p.due)}까지`);
    else if (p.due) bits.push(`마감 ${fmtMD(p.due)}`);
    else bits.push('날짜 없음');
    const guess = T.guessArea(p.title);
    if (guess) bits.push(`영역 ${guess}`);
    hint.textContent = `→ ${p.title || '(제목을 적어 주세요)'} · ${bits.join(' · ')}`;
  }

  // ---------- 추가 ----------
  function addFromInput() {
    const input = root()?.querySelector('#pl-add-input');
    if (!input) return;
    if (addByText(input.value, { ask: true }).ok) {
      input.value = '';
      releaseWaitFilter();
    }
    updateHint();
  }

  // 새 일은 «내 차례»라 기다림으로 거르는 중이면 안 보인다 — 추가한 일이 사라진 것처럼 보이지 않게 거르기를 푼다.
  // 한 줄 입력·여러 줄 붙여넣기·놓기 창 새 일·브리핑 바로 저장이 같이 쓴다 (2026-11-15)
  function releaseWaitFilter() {
    if (filterWait && filterWait !== 'mine') { filterWait = ''; store_('plannerWait', ''); renderLists(); }
  }

  // 한 줄 입력으로 추가 — 목록의 입력칸과 미니창이 같이 쓴다. { ok, msg } 를 돌려 준다
  // ask: 오늘 칸이 상한에 막히면 «하나 빼고 / 이번만 초과» 창으로 묻는다 (미니창은 창을 띄울 수 없어 칸 없이 저장)
  // area: 영역을 정해 준다(브리핑 버튼) / quiet: 안내는 부른 쪽이 띄운다. saved 는 저장 결과(true/false)를 주는 Promise
  function addByText(text, { ask = false, area: wantArea = null, quiet = false } = {}) {
    const today = todayStr();
    const p = T.parseQuickInput(text, today);
    if (!p.title) { toast('할 일 제목을 적어 주세요', true); return { ok: false, msg: '할 일 제목을 적어 주세요' }; }
    const id = T.newTaskId();
    const area = (T.AREAS.includes(wantArea) && wantArea) || T.guessArea(p.title) || root()?.querySelector('#pl-add-area')?.value || '기타';
    const add = (slot, { now, extra } = {}) => T.planAddTask({ title: p.title, area, due: p.due, dueText: p.dueText, slot, daily: p.daily, extra: extra && slot ? slot.date : null }, { id, now: now || nowStamp() });
    let slot = p.slot, note = '';
    if (slot) {
      const c = T.slotConflict(getSchoolData() || {}, tasks(), slot.date, slot.start, slot.min, { settings: store.settings });
      if (!c.ok) {
        note = c.reason === 'class' ? `수업(${c.with.label})과 겹쳐서`
          : c.reason === 'task' ? `다른 할 일(${c.with.title})과 겹쳐서`
            : '하루 칸(범위) 밖이라서';
        slot = null;
      } else if (slot.date === today) {
        const chk = T.checkTodayAdd(tasks(), { id: '' }, today, store.settings);
        if (!chk.ok && ask) {
          // 고르지 않고 닫으면 지금처럼 칸만 비우고 저장한다 (적은 일이 사라지지 않게)
          const s = slot;
          openCapModal({ id, title: p.title }, chk, {
            apply: opts => add(s, opts),
            onCancel: () => run(() => add(null), 'add', `오늘 할 일이 ${chk.cap}개라서 칸은 비우고 저장했어요`),
          });
          return { ok: true, msg: '' };
        }
        if (!chk.ok) { note = `오늘 할 일이 ${chk.cap}개라서`; slot = null; }
      }
    }
    const msg = note ? `${note} 칸은 비우고 저장했어요` : p.daily ? '매일 할 일로 추가했어요' : '추가했어요';
    const saved = run(() => add(slot), 'add', quiet ? null : msg);
    return { ok: true, msg, id, title: p.title, area, saved };
  }

  // 입력칸에 글만 미리 적는다 (저장은 Enter)
  function prefillInput(text) {
    const input = root()?.querySelector('#pl-add-input');
    if (!input) return;
    if (view !== 'list') setView('list');   // 입력칸은 목록 보기에 있다 — «이번 주»·«시간표» 보기로 저장돼 있어도 적은 글이 보이게
    input.value = String(text || '').slice(0, 200);
    updateHint();
    input.focus();
    input.scrollIntoView({ block: 'center' });
  }

  // 아침 브리핑 «할 일로 등록» → ?tab=tasks&add=글&save=1 : 누르면 바로 저장한다.
  // 같은 제목의 열린 할 일이 있으면 또 넣지 않고(두 번 눌러도 안전), 저장에 실패하면 글을 입력칸에 남긴다.
  // 묻는 창을 띄우지 않는다(ask 끔) — 오늘 칸이 차 있으면 칸만 비우고 저장하고 안내에 적는다.
  // due(YYYY-MM-DD)가 오면 글을 해석하지 않고 제목 그대로 저장한다 — 제목 속 «내일»·«3시»가 날짜·시각으로 읽히지 않게.
  // 돌려주는 값 { status: 'added'|'dup'|'fail', id, title, area } — 브리핑 «받는 창»(close=1)이 결과를 브리핑에 알려 주는 데 쓴다.
  // note: 브리핑의 «💬 무슨 일이에요?» 설명 — 같이 넘어오면 할 일 메모로 넣어 시간표에서도 같은 설명을 본다(due가 있을 때만)
  async function quickSave(text, { area = null, due = null, note = null } = {}) {
    const s = String(text || '').slice(0, 200).trim();
    const exact = /^\d{4}-\d{2}-\d{2}$/.test(due || '');
    const title = exact ? s : T.parseQuickInput(s, todayStr()).title;
    const same = title && T.findOpenTaskByTitle(tasks(), title);
    if (same) { toast('이미 할 일에 있어요'); return { status: 'dup', id: same.id, title: same.title, area: same.area }; }
    let r;
    if (exact && title) {
      const id = T.newTaskId();
      const a = (T.AREAS.includes(area) && area) || T.guessArea(title) || root()?.querySelector('#pl-add-area')?.value || '기타';
      r = { ok: true, msg: '추가했어요', id, title, area: a, saved: run(() => T.planAddTask({ title, area: a, due, note: note ? String(note) : '' }, { id, now: nowStamp() }), 'add') };
    } else {
      r = addByText(s, { area, quiet: true });
    }
    if (!r.ok || !(await r.saved)) { prefillInput(s); return { status: 'fail', title: title || s }; }
    releaseWaitFilter();
    showUndo({ title: r.title }, { label: `${r.msg} · ${r.area}`, undo: () => T.planDelete({ id: r.id }) });
    return { status: 'added', id: r.id, title: r.title, area: r.area };
  }

  // 아침 브리핑 «↺ 등록 취소» → ?tab=tasks&del=ID&close=1 : 브리핑이 방금 넣은 그 할 일만 지운다.
  // 이미 끝냈거나 고친 일은 지우지 않는다(브리핑이 넣은 뒤 효니가 손댄 일이라서) — 'kept'
  async function removeById(id) {
    const t = tasks().find(x => x.id === id);
    if (!t) return { status: 'gone' };
    if (t.status !== 'open' || (t.updatedAt && t.createdAt && t.updatedAt !== t.createdAt)) return { status: 'kept', title: t.title };
    const ok = await run(() => T.planDelete(t), 'delete', '등록을 취소했어요');
    return ok ? { status: 'removed', title: t.title } : { status: 'fail', title: t.title };
  }

  // ---------- 여러 줄 붙여넣기 → 한 번에 추가 ----------
  // Claude·노션·공문에서 뽑은 목록을 입력칸에 통째로 붙이면 줄마다 하나씩 미리 보여 주고, 체크한 것만 저장한다.
  // 한 줄짜리 붙여넣기는 평소대로 입력칸에 들어간다. 날짜·영역 해석은 한 줄 입력과 같은 규칙(parseQuickInput·guessArea).
  function onPasteBulk(e) {
    const lines = T.splitBulkLines(e.clipboardData?.getData('text') || '');
    if (lines.length < 2) return;
    e.preventDefault();
    openBulkModal(lines);
  }

  function openBulkModal(lines) {
    const today = todayStr();
    const defArea = root()?.querySelector('#pl-add-area')?.value;
    const rows = lines.map(line => {
      const p = T.parseQuickInput(line, today);
      const area = T.guessArea(p.title) || defArea;
      const when = p.daily ? (p.due ? `${fmtMD(p.due)}까지 매일` : '끝낼 때까지 매일')
        : p.slot ? `${fmtMD(p.slot.date)} ${p.slot.start}부터 ${p.slot.min}분`
        : p.due ? `${p.dueText ? `${p.dueText} → ` : '마감 '}${fmtMD(p.due)}` : '날짜 없음';
      return { line, p, area, when, ok: !!p.title, picked: !!p.title };
    });
    // 검사: 처음엔 모두 고른 셈으로 돌려 같은 제목(열린 일·위 줄)은 체크를 빼 두고, 체크가 바뀔 때마다 다시 돌린다
    const ctx = () => ({ tasks: tasks(), data: getSchoolData() || {}, today, settings: store.settings });
    let checks = T.checkBulkRows(rows, ctx());
    rows.forEach((r, i) => { if (checks[i].dup) r.picked = false; });
    checks = T.checkBulkRows(rows, ctx());
    const noteOf = (r, c) => {
      const bits = [];
      if (c.dup === 'open') bits.push('같은 제목의 할 일이 이미 있어요');
      else if (c.dup === 'line') bits.push('위 줄과 제목이 같아요');
      if (r.p.slot && !c.slot) bits.push(`${c.slotNote} — 칸은 비우고 넣어요`);
      return bits.join(' · ');
    };
    const ov = openModal('pl-modal-bulk', `
      <div class="modal-header"><h2>여러 줄 붙여넣기</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <p class="modal-hint">${rows.length}줄을 할 일로 나눴어요. 넣을 것만 체크하고 추가를 누르세요. 날짜·영역은 한 줄 입력과 같은 규칙으로 읽었어요.</p>
        <ul class="pl-bulk">
          ${rows.map((r, i) => `
            <li class="pl-bulk-row${r.ok ? '' : ' pl-bulk-bad'}">
              <label><input type="checkbox" data-i="${i}" ${!r.ok ? 'disabled' : r.picked ? 'checked' : ''}>
                <span class="pl-bulk-title">${esc(r.p.title || r.line)}</span>
                <span class="pl-bulk-meta"><span class="pl-area pl-a-${esc(r.area)}">${esc(r.area)}</span><span>${esc(r.when)}</span></span>
                <span class="pl-bulk-note" data-note="${i}" aria-live="polite">${esc(noteOf(r, checks[i]))}</span>
              </label>
            </li>`).join('')}
        </ul>
      </div>
      <div class="modal-footer pl-e-foot">
        <button class="btn-secondary" data-close>취소</button>
        <button class="btn-primary" data-bulk-add>추가</button>
      </div>`, { small: false });
    const syncBtn = () => {
      ov.querySelectorAll('input[data-i]').forEach(c => { rows[+c.dataset.i].picked = c.checked; });
      checks = T.checkBulkRows(rows, ctx());
      ov.querySelectorAll('[data-note]').forEach(el => { const i = +el.dataset.note; el.textContent = noteOf(rows[i], checks[i]); });
      const n = ov.querySelectorAll('input[data-i]:checked').length;
      const b = ov.querySelector('[data-bulk-add]');
      b.textContent = `${n}개 추가`; b.disabled = n === 0;
    };
    syncBtn();
    ov.addEventListener('change', syncBtn);
    ov.addEventListener('click', e => {
      if (!e.target.closest('[data-bulk-add]')) return;
      syncBtn();   // 저장 직전 상태로 한 번 더 검사 (그사이 다른 기기에서 바뀐 것까지)
      const picked = rows.map((r, i) => [r, checks[i]]).filter(([r]) => r.ok && r.picked);
      if (!picked.length) return;
      const now = nowStamp();
      const patch = {};
      let dropped = 0;
      for (const [r, c] of picked) {
        if (r.p.slot && !c.slot) dropped++;
        Object.assign(patch, T.planAddTask({ title: r.p.title, area: r.area, due: r.p.due, dueText: r.p.dueText, slot: c.slot, daily: r.p.daily }, { id: T.newTaskId(), now }));
      }
      closeModal('pl-modal-bulk');
      releaseWaitFilter();
      run(() => patch, 'bulk-add', `${picked.length}개 추가했어요${dropped ? ` (${dropped}개는 시간 칸을 비웠어요)` : ''}`);
      const input = root()?.querySelector('#pl-add-input');
      if (input) { input.value = ''; updateHint(); }
    });
  }

  // ---------- 그리기 ----------
  // 고르는 중의 줄 — 동그라미 대신 고르기 네모, 줄 어디를 눌러도 고르기/풀기 (완료·오늘·칸 단추는 숨김)
  function pickRowHtml(t, today, section) {
    const on = picked.has(t.id);
    const label = dueLabel(t, today);
    const note = (t.note || '').replace(/\s+/g, ' ').trim();
    return `
      <li class="pl-row pl-r-${esc(t.area)} pl-picking${on ? ' pl-picked' : ''}${section === 'overdue' ? ' pl-over' : ''}${t.status === 'done' ? ' pl-done' : ''}" data-id="${esc(t.id)}">
        <button type="button" class="pl-pick" data-act="pick" aria-pressed="${on}" aria-label="${on ? '고름, 누르면 풀기' : '고르기'}"></button>
        <div class="pl-main" data-act="pick" role="button" tabindex="0">
          <span class="pl-title">${esc(t.title)}</span>
          ${note ? `<span class="pl-note">${esc(note)}</span>` : ''}
          <span class="pl-meta">
            <span class="pl-area pl-a-${esc(t.area)}">${esc(t.area)}</span>
            ${label ? `<span class="pl-due">${esc(label)}</span>` : ''}
            ${t.status !== 'open' ? `<span class="pl-tag">${t.status === 'done' ? '끝냄' : '보관'}</span>` : ''}
          </span>
        </div>
      </li>`;
  }

  // 아래 고정 줄: «N개 골랐어요 · 완료 · 보관 · 지우기 · 그만»
  function renderSelectBar() {
    const el = root();
    const bar = el?.querySelector('#pl-selbar');
    const btn = el?.querySelector('.pl-select-btn');
    if (btn) { btn.classList.toggle('on', selecting); btn.setAttribute('aria-pressed', String(selecting)); btn.textContent = selecting ? '☑ 고르는 중' : '☑ 여러 개'; }
    el?.querySelector('.pl-shell')?.classList.toggle('pl-selecting', selecting);
    if (!bar) return;
    bar.hidden = !selecting;
    if (!selecting) { bar.innerHTML = ''; return; }
    const n = picked.size;
    bar.innerHTML = `
      <span class="pl-selbar-n" aria-live="polite">${n ? `<b>${n}</b>개 골랐어요` : '할 일을 눌러 고르세요'}</span>
      <button type="button" class="btn-secondary" data-act="bulk" data-op="done"${n ? '' : ' disabled'}>✓ 완료</button>
      <button type="button" class="btn-secondary" data-act="bulk" data-op="archive"${n ? '' : ' disabled'}>보관</button>
      <button type="button" class="btn-secondary pl-selbar-del" data-act="bulk" data-op="delete"${n ? '' : ' disabled'}>지우기</button>
      <button type="button" class="pl-selbar-end" data-act="select-toggle">그만</button>`;
  }

  function setSelecting(on, ids = []) {
    selecting = on;
    picked.clear();
    if (on) ids.forEach(id => picked.add(id));
    renderLists();
  }

  function runBulk(op) {
    const list = [...picked].map(byId).filter(Boolean);
    let r;
    try { r = T.planBulk(list, op, store, { now: nowStamp() }); } catch (e) { toast(e.message, true); return; }
    if (!r.n) { toast(op === 'done' ? '고른 일이 이미 끝났어요' : '고른 일이 이미 보관돼 있어요'); return; }
    const word = { done: '완료했어요', archive: '보관했어요', delete: '지웠어요' }[op];
    run(() => r.patch, `bulk-${op}`).then(saved => {
      if (!saved) return;   // 저장이 안 됐으면 고른 것을 그대로 두고 되돌리기 줄도 띄우지 않는다
      setSelecting(false);
      showUndo({ title: `할 일 ${r.n}개` }, { label: word, undo: () => r.undo, ms: BULK_UNDO_MS });
    });
  }

  function rowHtml(t, today, section) {
    if (selecting) return pickRowHtml(t, today, section);
    const label = dueLabel(t, today);
    const pinned = t.today === today || t.slot?.date === today;
    const over = section === 'overdue';
    const note = (t.note || '').replace(/\s+/g, ' ').trim();
    // 매일 하는 일: 동그라미는 «오늘 몫 끝»(내일 다시 뜸), 완전히 끝내는 건 «다 끝냄» 버튼
    const isDaily = t.status === 'open' && t.daily === true && t.kind !== 'watch';
    const dailyDoneToday = isDaily && t.dailyDone === today;
    // 기다림 표시: «⏳ 부장님 결재 · 4일째» — 3일 넘으면 진하게. 끝낸 일에는 보이지 않는다
    const ws = t.status === 'open' ? T.waitState(t) : 'mine';
    const waitBadge = waitBadgeHtml(t, today);
    return `
      <li class="pl-row pl-r-${esc(t.area)}${over ? ' pl-over' : ''}${t.status === 'done' ? ' pl-done' : ''}" data-id="${esc(t.id)}">
        ${t.status === 'open' && DRAGGABLE.includes(section)
        ? `<span class="pl-grip" title="끌어서 순서 바꾸기" aria-label="끌어서 순서 바꾸기">⋮⋮</span>` : ''}
        ${isDaily
        ? `<button class="pl-check${dailyDoneToday ? ' on' : ''}" data-act="${dailyDoneToday ? 'daily-undo' : 'daily-done'}" aria-label="${dailyDoneToday ? '오늘 몫 끝냄, 누르면 되돌리기' : '오늘 몫 끝'}" title="${dailyDoneToday ? '오늘 몫 끝냈어요 · 누르면 되돌리기' : '오늘 몫 끝 (내일 다시 떠요)'}"></button>`
        : t.status === 'open'
        ? `<button class="pl-check" data-act="done" aria-label="완료로 표시" title="완료"></button>`
        : `<span class="pl-check pl-check-off" aria-hidden="true">${t.status === 'done' ? '✓' : '▣'}</span>`}
        <div class="pl-main" data-act="edit" role="button" tabindex="0">
          <span class="pl-title">${esc(t.title)}</span>
          ${note ? `<span class="pl-note">${esc(note)}</span>` : ''}
          <span class="pl-meta">
            ${waitBadge}${ws !== 'mine' ? `<button type="button" class="pl-got" data-act="wait-clear" title="${ws === 'review' ? '확인해 보니 더 할 게 있어요 — 다시 «내 차례»로 (다 됐으면 동그라미로 완료)' : '답을 받았거나 풀렸어요 — 다시 «내 차례»로'}">${ws === 'review' ? '↩ 더 할래요' : `✓ ${ws === 'blocked' ? '풀림' : '받았음'}`}</button>` : ''}
            <span class="pl-area pl-a-${esc(t.area)}">${esc(t.area)}</span>
            ${label ? `<span class="pl-due${over ? ' pl-due-over' : ''}${label === '오늘' ? ' pl-due-today' : ''}${t.dueText && !t.slot ? ' pl-due-fuzzy' : ''}">${t.dueText && !t.slot ? '<lucian-clock size="14" tone="line"></lucian-clock> ' : ''}${esc(label)}</span>` : ''}
            ${t.ruleId ? '<span class="pl-tag">반복</span>' : ''}
            ${isDaily ? `<span class="pl-tag pl-tag-daily">${dailyDoneToday ? '매일 · 오늘 몫 끝' : '매일'}</span>` : ''}
            ${t.link ? `<a class="pl-link" href="${esc(t.link)}" target="_blank" rel="noopener" title="원본 열기">원본 ↗</a>` : ''}
          </span>
        </div>
        ${t.status === 'open' && t.kind !== 'watch'
        ? `<button class="pl-place${t.slot ? ' on' : ''}" data-act="place" aria-label="시간 칸에 놓기" title="누르면 시간 칸을 고르고, 끌어서 시간표에 놓을 수도 있어요"><lucian-calendar size="20"></lucian-calendar><span class="pl-bl">${t.slot ? '시간 칸' : '시간 정하기'}</span></button>` : ''}
        ${t.status === 'open' && t.kind !== 'watch' && !isDaily
        ? `<button class="pl-pin${pinned ? ' on' : ''}" data-act="pin" aria-label="오늘 할 일로" title="${pinned ? '오늘 할 일에서 빼기' : '오늘 할 일로'}">${pinned ? '★' : '☆'}<span class="pl-bl">${pinned ? '오늘 빼기' : '오늘 하기'}</span></button>`
        : ''}
        ${isDaily ? `<button class="pl-finish btn-secondary" data-act="done" title="끝까지 다 했을 때 — 목록에서 완전히 빠져요">다 끝냄</button>` : ''}
        ${t.status !== 'open' ? `<button class="pl-restore btn-secondary" data-act="${t.status === 'done' ? 'undo' : 'restore'}">${t.status === 'done' ? '되돌리기' : '복원'}</button>` : ''}
      </li>`;
  }

  function renderLists() {
    const lists = root()?.querySelector('#pl-lists');
    if (!lists) return;
    if (loadError) { lists.innerHTML = `<div class="pl-empty pl-error">할 일을 불러오지 못했어요: ${esc(loadError)}</div>`; return; }
    if (!loaded) { lists.innerHTML = `<div class="pl-empty">불러오는 중…</div>`; return; }

    const today = todayStr();
    const all = tasks();
    secIds = {};
    const pickAll = key => selecting && secIds[key]?.length
      ? `<button type="button" class="pl-sec-pickall" data-act="pick-sec" data-sec="${key}">${secIds[key].every(id => picked.has(id)) ? '모두 풀기' : '모두 고르기'}</button>` : '';
    // 고른 것 중 지금 화면에 안 보이는 일(거르기·검색으로 숨음, 다른 기기에서 지움, 접은 «끝낸 일»)은 빼고 아래 고정 줄을 맞춘다 —
    // 안 보이는 일까지 한꺼번에 지워지지 않게 (검토 2026-12-04)
    const syncPicked = () => {
      const vis = new Set(Object.values(secIds).flat());
      for (const id of [...picked]) if (!vis.has(id)) picked.delete(id);
      renderSelectBar();
    };
    const inArea = filterArea ? all.filter(t => t.area === filterArea) : all;
    const visible = filterWait ? inArea.filter(t => T.matchesWait(t, filterWait)) : inArea;
    const c = T.classify(visible, today);
    // 오늘 적어 넣은 일은 날짜가 있든 없든 맨 위(최근 것이 먼저)로 — 원래 묶음에서는 뺀다
    c.fresh = visible.filter(t => T.isFresh(t, today)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.id.localeCompare(a.id)).slice(0, FRESH_MAX);
    const freshIds = new Set(c.fresh.map(t => t.id));
    for (const k of ['overdue', 'today', 'week', 'later', 'undated']) c[k] = c[k].filter(t => !freshIds.has(t.id));
    const cap = settings().todayCap;
    const chosen = T.chosenFor(all, today).length;

    root().querySelector('#pl-date').textContent = `${fmtMD(today).replace('(', ' · ').replace(')', '요일')}`;
    const extraN = T.extraFor(all, today).length;
    const chosenIds = new Set(T.chosenFor(all, today).map(t => t.id));
    const autoAll = T.classify(all, today).today.filter(t => !chosenIds.has(t.id) && t.extra !== today);
    const reviewN = autoAll.filter(t => t.due !== today && T.isReview(t)).length;   // 📬 확인할 것이라 저절로 올라온 일 (상한에 안 셈, 2026-11-30)
    const autoN = autoAll.length - reviewN;   // 마감이 오늘이라 저절로 들어온 일
    root().querySelector('#pl-counter').innerHTML =
      `<span class="pl-count${chosen >= cap ? ' full' : ''}">오늘 ${chosen}/${cap}</span>`
      + (extraN ? ` <span class="pl-count extra" title="상한을 넘겨 이번만 넣은 일">초과 +${extraN}</span>` : '')
      + (autoN ? ` <span class="pl-count auto" title="마감이 오늘이라 자동으로 들어온 일 (상한에 안 세요)">마감 오늘 ${autoN}</span>` : '')
      + (reviewN ? ` <span class="pl-count auto" title="남이 끝내서 확인할 차례라 자동으로 맨 위에 올라온 일 (상한에 안 세요)">📬 확인 ${reviewN}</span>` : '')
      + (c.overdue.length ? ` <span class="pl-count over"><lucian-flag size="14" tone="line"></lucian-flag> 마감 지남 ${T.classify(all, today).overdue.length}</span>` : '');

    // 영역 필터 (건수는 필터와 상관없이 열린 할 일 기준)
    const open = all.filter(t => t.status === 'open');
    root().querySelector('#pl-filter').innerHTML =
      [['', '전체', open.length], ...T.AREAS.map(a => [a, a, open.filter(t => t.area === a).length])]
        .filter(([a, , n]) => a === '' || n > 0 || a === filterArea)
        .map(([a, name, n]) => `<button class="pl-chip${filterArea === a ? ' on' : ''}" data-act="filter" data-area="${esc(a)}">${esc(name)} <b>${n}</b></button>`)
        .join('');
    // 기다림 칩 (건수는 고른 영역 안의 열린 일 기준 — 지켜보기는 «전체»에만 센다)
    const wc = T.waitCounts(inArea);
    const wn = { '': wc.all, mine: wc.mine, review: wc.review, waiting: wc.waiting, blocked: wc.blocked };
    // 3일 넘은 일은 그 상태의 칩에만 작은 수로 단다 (막힘만 오래됐는데 «남 기다림»에 뜨지 않게)
    const longOf = k => T.WAIT_STATES.includes(k) ? inArea.filter(t => t.status === 'open' && T.waitState(t) === k && T.isWaitLong(t, today)).length : 0;
    root().querySelector('#pl-wait-filter').innerHTML = WAIT_FILTERS
      .map(([k, name]) => {
        const longN = longOf(k);
        return `<button type="button" class="pl-chip pl-wchip${k ? ` pl-wchip-${k}` : ''}${filterWait === k ? ' on' : ''}" data-act="wait-filter" data-w="${k}" aria-pressed="${filterWait === k}"${longN ? ` title="${T.WAIT_LONG_DAYS}일 넘은 일 ${longN}건"` : ''}>${name} <b>${wn[k]}</b>${longN ? `<i class="pl-wchip-long" aria-label="${T.WAIT_LONG_DAYS}일 넘음 ${longN}건">${longN}</i>` : ''}</button>`;
      })
      .join('');
    if (waitAnim) { lists.classList.remove('pl-lists-swap'); void lists.offsetWidth; lists.classList.add('pl-lists-swap'); waitAnim = false; }

    // 검색 중에는 묶음 대신 맞는 일만 한 목록으로 (열린 일 → 끝낸 일 → 보관 순)
    const words = searchWords(searchQ);
    root().querySelector('.pl-search-clear').hidden = !searchQ;
    if (words.length) {
      const rank = { open: 0, done: 1, archived: 2 };
      const hits = visible.filter(t => matchesSearch(t, words))
        .sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || (a.due || '9999').localeCompare(b.due || '9999'));
      secIds.search = hits.map(t => t.id);
      lists.innerHTML = hits.length
        ? `<section class="pl-sec pl-sec-search">
            <h3 class="pl-sec-title">검색 결과 <span class="pl-sec-n">${hits.length}</span>${filterArea ? `<small>${esc(filterArea)} 영역에서</small>` : ''}${pickAll('search')}</h3>
            <ul class="pl-ul">${hits.map(t => rowHtml(t, today, 'search')).join('')}</ul>
          </section>`
        : `<div class="pl-empty">“${esc(searchQ.trim())}”에 맞는 할 일이 없어요${filterArea ? ` (${esc(filterArea)} 영역)` : ''}</div>`;
      syncPicked();
      return;
    }

    const inboxItems = T.WAIT_STATES.includes(filterWait) ? [] : T.listInbox(store);   // 새 후보는 «기다림»과 상관없다
    let html = inboxItems.length ? `<section class="pl-sec pl-sec-inbox">
        <h3 class="pl-sec-title">쿨메신저 후보 <span class="pl-sec-n">${inboxItems.length}</span><small>담으면 할 일에 들어가요</small></h3>
        <ul class="pl-ul">${inboxItems.map(i => `<li class="pl-inbox-row" data-inbox="${esc(i.id)}">
          <div class="pl-inbox-main"><span class="pl-inbox-title">${esc(i.title)}</span>
            <small>${esc(i.from)}${i.due ? ` · 마감 ${esc(fmtMD(i.due))}` : ''}${i.dueText ? ` (${esc(i.dueText)})` : ''}</small></div>
          <button type="button" class="btn-primary" data-act="inbox-add">담기</button>
          <button type="button" class="btn-secondary" data-act="inbox-skip">무시</button>
        </li>`).join('')}</ul>
      </section>` : '';
    // 예전에 같은 «수업 준비»가 반마다 겹쳐 생긴 것 — 찾아서 골라 보이고, 효니가 보고 지운다 (2026-12-04)
    let dups = [];
    try { const sd = getSchoolData(); if (sd) dups = T.prepDuplicates(store, sd).filter(id => byId(id)?.status === 'open'); } catch (_) { /* 진도 데이터가 아직 없음 */ }
    if (dups.length && !(selecting && dups.every(id => picked.has(id)))) {
      html += `<div class="pl-dup-note" role="status"><span>같은 «수업 준비»가 반마다 겹쳐 생긴 게 <b>${dups.length}</b>건 있어요</span><button type="button" class="btn-secondary" data-act="pick-dups" data-ids="${esc(dups.join(' '))}">골라 보기</button></div>`;
    }
    const inboxLen = html.length;
    for (const [key, name, sub0] of SECTIONS) {
      const items = c[key];
      if (!items.length && (key !== 'today' || filterWait)) continue;   // 기다림으로 거를 때는 빈 «오늘» 안내도 숨긴다
      // 오늘 묶음에는 마감이 오늘이라 저절로 들어온 일도 있어서, 위 "오늘 N/5"(내가 고른 것)와 건수가 다를 수 있다
      const forced = key === 'today' ? items.filter(t => t.today !== today && t.slot?.date !== today && !(T.isReview(t) && t.due !== today)).length : 0;   // 📬 확인할 것으로 올라온 일은 «마감 오늘»이 아니다 (2026-11-30)
      const reviewed = key === 'today' ? items.filter(t => t.today !== today && t.slot?.date !== today && t.due !== today && T.isReview(t)).length : 0;
      const extras = key === 'today' ? items.filter(t => t.extra === today).length : 0;
      secIds[key] = items.map(t => t.id);
      const sub = [reviewed ? `📬 확인할 것 ${reviewed}건 포함` : '', forced ? `마감이 오늘인 ${forced}건 포함` : '', extras ? `이번만 초과 ${extras}건 포함` : ''].filter(Boolean).join(' · ') || sub0;
      html += `<section class="pl-sec pl-sec-${key}">
        <h3 class="pl-sec-title">${name} <span class="pl-sec-n">${items.length}</span>${sub ? `<small>${sub}</small>` : ''}${pickAll(key)}</h3>
        ${items.length
          ? `<ul class="pl-ul">${(expanded.has(key) || selecting ? items : items.slice(0, SEC_LIMIT[key] ?? items.length)).map(t => rowHtml(t, today, key)).join('')}</ul>`
          + (!expanded.has(key) && !selecting && items.length > (SEC_LIMIT[key] ?? Infinity)
            ? `<button class="pl-more" data-act="more" data-sec="${key}">${items.length - SEC_LIMIT[key]}개 더 보기</button>` : '')
          : `<div class="pl-empty-sec">☆를 눌러 오늘 할 일을 골라 보세요 (최대 ${cap}개)</div>`}
      </section>`;
    }
    const closed = [...c.done.slice(0, 10), ...c.archived.slice(0, 5)];
    if (closed.length) {
      if (showClosed) secIds.closed = closed.map(t => t.id);
      html += `<section class="pl-sec pl-sec-closed">
        <button class="pl-closed-toggle" data-act="toggle-closed">${showClosed ? '▾' : '▸'} 끝낸 일·보관 <span class="pl-sec-n">${c.done.length + c.archived.length}</span></button>
        ${showClosed ? pickAll('closed') : ''}
        ${showClosed ? `<ul class="pl-ul">${closed.map(t => rowHtml(t, today, 'closed')).join('')}</ul>` : ''}
      </section>`;
    }
    if (!visible.length) html = html.slice(0, inboxLen) + `<div class="pl-empty pl-empty-art"><img src="images/planner_empty.webp" alt="" width="140" height="140"><div>${!all.length ? '할 일이 없어요. 위에서 추가해 보세요' : filterWait && inArea.length ? `«${esc(WAIT_FILTERS.find(([k]) => k === filterWait)[1])}»인 할 일이 없어요` : '이 영역에는 할 일이 없어요'}</div></div>`;
    lists.innerHTML = html;
    syncPicked();
  }

  function setSearch(q) {
    searchQ = q;
    const input = root()?.querySelector('#pl-search');
    if (input) { input.value = q; input.focus(); }
    renderLists();
  }

  // ---------- 이번 주 한 화면 (영역×요일 칸 + 마지막 기록) — 계산은 task-engine weekBoard ----------
  // 칸 안의 동그라미·제목은 목록 줄과 같은 data-act(done·daily-done·daily-undo·undo·edit)라 onClick 이 그대로 처리한다
  function weekItemHtml(it) {
    const chk = it.state === 'done'
      ? `<button type="button" class="pw-chk on" data-act="undo" aria-label="완료함, 누르면 되돌리기" title="완료했어요 · 누르면 되돌리기">✓</button>`
      : it.state === 'daily-done' || it.doneToday
      ? `<button type="button" class="pw-chk on" data-act="daily-undo" aria-label="오늘 몫 끝냄, 누르면 되돌리기" title="오늘 몫 끝냈어요 · 누르면 되돌리기">✓</button>`
      : it.state === 'rec'
      ? `<span class="pw-dot" aria-hidden="true"></span>`
      : `<button type="button" class="pw-chk" data-act="${it.daily ? 'daily-done' : 'done'}" aria-label="${it.daily ? '오늘 몫 끝' : '완료로 표시'}" title="${it.daily ? '오늘 몫 끝 (내일 다시 떠요)' : '완료'}"></button>`;
    const tip = [it.state === 'over' ? '날짜가 지났어요' : it.state === 'rec' ? '이 날 몫을 끝낸 기록' : '', it.wait?.text || ''].filter(Boolean).join(' · ');
    return `<li class="pw-item pw-s-${it.state}" data-id="${esc(it.id)}">${chk}<span class="pw-t" data-act="edit" role="button" tabindex="0"${tip ? ` title="${esc(tip)}"` : ''}>${
      it.state === 'over' ? '<b class="pw-warn" aria-label="날짜 지남">⚠</b> ' : ''}${it.start ? `<i class="pw-time">${esc(it.start)}</i> ` : ''}${esc(it.title)}${
      it.daily ? ' <i class="pw-daily" aria-label="매일">↻</i>' : ''}${it.wait ? ` <i class="pw-wait${it.wait.long ? ' long' : ''}">${it.wait.icon}</i>` : ''}</span></li>`;
  }

  function renderWeek() {
    const box = root()?.querySelector('#pl-week');
    if (!box || view !== 'week') return;
    if (loadError) { box.innerHTML = `<div class="pl-empty pl-error">할 일을 불러오지 못했어요: ${esc(loadError)}</div>`; return; }
    if (!loaded) { box.innerHTML = `<div class="pl-empty">불러오는 중…</div>`; return; }
    const today = todayStr();
    const b = T.weekBoard(tasks(), today, addDays(T.weekStartOf(today), weekOff * 7));
    const name = weekOff === 0 ? '이번 주' : weekOff === -1 ? '지난 주' : weekOff === 1 ? '다음 주' : `${Math.abs(weekOff)}주 ${weekOff < 0 ? '전' : '뒤'}`;
    const weekDone = b.rows.reduce((n, r) => n + r.weekDone, 0);
    const stale = b.rows.filter(r => r.stale);
    const dayHead = b.days.map(d => `<div class="pw-dh${d === today ? ' pw-today' : ''}${[0, 6].includes(dowOf(d)) ? ' pw-we' : ''}" role="columnheader">${DOW_KO[dowOf(d)]}<b>${parts(d)[2]}</b></div>`).join('');
    const rowsHtml = b.rows.map(r => {
      const subs = [
        r.carryN ? `<button type="button" class="pw-sub pw-sub-over" data-act="week-area" data-area="${esc(r.area)}" title="이 주 전부터 밀린 일 — 누르면 목록에서 이 영역만 보여요">⚠ 밀림 ${r.carryN}</button>` : '',
        r.undatedN ? `<button type="button" class="pw-sub" data-act="week-area" data-area="${esc(r.area)}" title="날짜를 안 정한 일 — 누르면 목록에서 이 영역만 보여요">날짜 없음 ${r.undatedN}</button>` : '',
      ].join('');
      return `<div class="pw-row pl-r-${esc(r.area)}${r.stale ? ' pw-stale' : ''}" role="row">
        <div class="pw-area" role="rowheader">
          <span class="pl-area pl-a-${esc(r.area)}">${esc(r.area)}</span>
          <span class="pw-last${r.lastDays === 0 ? ' pw-last-today' : ''}">${esc(T.lastRecordText(r.lastDays))}</span>
          ${subs ? `<span class="pw-subs">${subs}</span>` : ''}
        </div>
        ${r.cells.map((cell, i) => `<div class="pw-cell${b.days[i] === today ? ' pw-today' : ''}${cell.length ? '' : ' pw-empty'}" role="cell">
          <span class="pw-dl">${DOW_KO[dowOf(b.days[i])]} <b>${parts(b.days[i])[2]}</b></span>
          ${cell.length ? `<ul class="pw-ul">${cell.map(weekItemHtml).join('')}</ul>` : '<span class="pw-none" aria-hidden="true">·</span>'}
        </div>`).join('')}
      </div>`;
    }).join('');
    box.innerHTML = `
      <div class="pw-head">
        <button type="button" class="pw-nav" data-act="week-nav" data-d="-1" aria-label="앞 주">‹</button>
        <div class="pw-range"><b>${esc(name)}</b><span>${esc(fmtMD(b.days[0]))} ~ ${esc(fmtMD(b.days[6]))}</span></div>
        <button type="button" class="pw-nav" data-act="week-nav" data-d="1" aria-label="다음 주">›</button>
        ${weekOff ? `<button type="button" class="btn-secondary pw-back" data-act="week-nav" data-d="0">이번 주로</button>` : ''}
        <span class="pw-count">${esc(name)} 기록 <b>${weekDone}</b></span>
        <button type="button" class="btn-secondary pw-add" data-act="week-add" title="목록 보기의 입력칸으로 가요">+ 할 일</button>
      </div>
      ${weekOff === 0 && stale.length ? `<div class="pw-nudge"><b>오래 손 안 댄 영역</b>${stale.map(r => `<button type="button" class="pw-nudge-chip" data-act="week-area" data-area="${esc(r.area)}" title="누르면 목록에서 이 영역만 보여요">${esc(r.area)} <small>${r.lastDays == null ? '기록 없음' : `${r.lastDays}일 전`}</small></button>`).join('')}</div>` : ''}
      ${b.rows.length
        ? `<div class="pw-grid" role="table" aria-label="${esc(name)} 영역별 할 일"><div class="pw-row pw-hrow" role="row"><div class="pw-corner" role="columnheader">영역 · 마지막 기록</div>${dayHead}</div>${rowsHtml}</div>`
        : `<div class="pl-empty">할 일이 없어요. «목록»에서 추가해 보세요</div>`}`;
    if (weekAnim) { box.classList.remove('pl-lists-swap'); void box.offsetWidth; box.classList.add('pl-lists-swap'); weekAnim = false; }
  }

  function renderAll() {
    ensureShell();
    renderLists();
    renderWeek();
    if (loaded && !loadError) cal.render();
    syncReview();
  }

  function setView(v) {
    const was = view;
    view = v;
    if (view !== 'list' && selecting) setSelecting(false);   // 고르기는 목록 보기에서만
    store_('plannerView', view);
    root().querySelector('.pl-shell').dataset.view = view;
    root().querySelectorAll('[data-act=view]').forEach(b => b.classList.toggle('on', b.dataset.v === view));
    if (view === 'week') { weekAnim = true; renderWeek(); }
    else if (view === 'cal' || was === 'week') cal.setDate(cal.date);   // 숨겨져 있던 달력은 보일 때 다시 그려 맞는 시각으로 스크롤
  }

  // ---------- 클릭 한 곳에서 처리 ----------
  function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || e.target.closest('a.pl-link')) return;
    const act = btn.dataset.act;
    const row = btn.closest('[data-id]');
    const t = row ? byId(row.dataset.id) : null;
    const now = nowStamp();
    const today = todayStr();

    if (act === 'view') {
      setView(['cal', 'week'].includes(btn.dataset.v) ? btn.dataset.v : 'list');
    } else if (act === 'week-nav') {
      const d = Number(btn.dataset.d);
      weekOff = d ? weekOff + d : 0;
      weekAnim = true;
      renderWeek();
    } else if (act === 'week-add') {
      setView('list');   // 입력칸(한 줄 입력·붙여넣기·영역 고르기)은 목록 보기 하나만 둔다
      const input = root().querySelector('#pl-add-input');
      if (input) { input.focus(); input.scrollIntoView({ block: 'center' }); }
    } else if (act === 'week-area') {
      // 줄 머리의 «밀림·날짜 없음»·오래 손 안 댄 영역 칩 → 목록에서 그 영역만 (거르기 칩을 누른 것과 같다)
      filterArea = btn.dataset.area || ''; store_('plannerArea', filterArea);
      if (searchQ) { searchQ = ''; const si = root().querySelector('#pl-search'); if (si) si.value = ''; }
      setView('list');
      renderLists();
    } else if (act === 'place') { if (e.detail === 0 && t) openPlaceModal({ task: t }); }   // 마우스·터치는 pointerdown 쪽에서 처리, 키보드만 여기
    else if (act === 'filter') { filterArea = btn.dataset.area || ''; store_('plannerArea', filterArea); renderLists(); }
    else if (act === 'wait-filter') { filterWait = btn.dataset.w || ''; store_('plannerWait', filterWait); waitAnim = true; renderLists(); }
    else if (act === 'search-clear') setSearch('');
    else if (act === 'toggle-closed') { showClosed = !showClosed; renderLists(); }
    else if (act === 'more') { expanded.add(btn.dataset.sec); renderLists(); }
    else if (act === 'rules') openRules();
    else if (act === 'select-toggle') { hideUndo(); setSelecting(!selecting); }
    else if (act === 'pick-dups') {
      // 거르기·검색에 숨은 겹친 건도 다 보이게 풀고 고른다
      filterArea = ''; store_('plannerArea', ''); filterWait = ''; store_('plannerWait', '');
      if (searchQ) { searchQ = ''; const si = root().querySelector('#pl-search'); if (si) si.value = ''; }
      setSelecting(true, (btn.dataset.ids || '').split(' ').filter(Boolean)); toast('겹친 수업 준비를 골라 두었어요 · 확인하고 «지우기»'); }
    else if (act === 'pick-sec') {
      const ids = secIds[btn.dataset.sec] || [];
      const all = ids.length && ids.every(id => picked.has(id));
      ids.forEach(id => all ? picked.delete(id) : picked.add(id));
      renderLists();
    }
    else if (act === 'bulk') runBulk(btn.dataset.op);
    else if (act === 'inbox-add' || act === 'inbox-skip') {
      const item = T.listInbox(store).find(i => i.id === btn.closest('[data-inbox]')?.dataset.inbox);
      if (!item || inboxBusy.has(item.id)) return;
      inboxBusy.add(item.id);   // 빠른 더블클릭이 저장 끝나기 전에 두 번 처리되지 않게
      const done = () => inboxBusy.delete(item.id);
      if (act === 'inbox-add') run(() => T.planInboxAccept(item, { now, existing: tasks() }), 'inbox-add', '할 일에 담았어요').finally(done);
      else run(() => T.planInboxDismiss(item), 'inbox-skip', '후보를 지웠어요').finally(done);
    }
    else if (!t) return;
    else if (act === 'pick') { picked.has(t.id) ? picked.delete(t.id) : picked.add(t.id); renderLists(); }
    else if (act === 'done') {
      run(() => T.planComplete(t, { now }), 'done');
      showUndo(t, doneUndoOpts(t, now));
    } else if (act === 'daily-done') {
      run(() => T.planDailyDone(t, today, { now }), 'daily-done');
      showUndo(t, { label: '오늘 몫 끝 · 내일 다시 떠요', undo: () => T.planDailyUndo({ ...t, dailyDone: today }, today, { now: nowStamp() }) });
    } else if (act === 'daily-undo') run(() => T.planDailyUndo(t, today, { now }), 'daily-undo', '오늘 몫을 되돌렸어요');
    else if (act === 'undo') run(() => T.planUndoComplete(t, { now }), 'undo', '되돌렸어요');
    else if (act === 'restore') run(() => T.planRestore(t, { now }), 'restore', '복원했어요');
    else if (act === 'wait-clear') {
      const prev = t.wait;
      run(() => T.planSetWait(t, null, { today, now }), 'wait-clear');
      showUndo(t, { label: '내 차례로 돌렸어요', undo: () => T.planRestoreWait(t, prev, { now: nowStamp() }) });
    }
    else if (act === 'edit') openEdit(t);
    else if (act === 'pin') togglePin(t, today, now);
  }

  // 날짜 없음·지켜보기: ⋮⋮ 를 잡아 끌어서 순서를 정한다 (마우스·손가락 모두). 놓으면 묶음 전체의 새 순서를 저장한다.
  function startDrag(e, li) {
    const ul = li?.parentElement;
    if (!ul || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    // 줄을 옮기면 손잡이가 DOM 에서 떨어져 캡처가 풀리므로, 안 움직이는 목록(ul)이 포인터를 붙든다
    const grip = ul;
    try { grip.setPointerCapture(e.pointerId); } catch (_) { /* 캡처가 안 돼도 창 이벤트로 이어진다 */ }
    li.classList.add('pl-dragging');
    const move = ev => {
      const y = ev.clientY;
      if (y < 70) window.scrollBy(0, -14); else if (y > window.innerHeight - 70) window.scrollBy(0, 14);
      const others = [...ul.children].filter(x => x !== li);
      const next = others.find(x => { const r = x.getBoundingClientRect(); return y < r.top + r.height / 2; });
      if (next) { if (li.nextElementSibling !== next) ul.insertBefore(li, next); } else if (ul.lastElementChild !== li) ul.appendChild(li);
    };
    const end = ev => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      li.classList.remove('pl-dragging');
      if (ev.type === 'pointercancel') { renderLists(); return; }
      const ordered = [...ul.children].map(x => byId(x.dataset.id)).filter(Boolean);
      run(() => T.planReorder(ordered, { now: nowStamp() }), 'reorder');
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }

  // 오늘 할 일에서 뺀다 — 칸에 놓았으면 칸도 비운다. (칸 비우기가 today 를 그대로 두므로 today 지우기를 나중에 합친다)
  function unpinPatch(t, today, now) {
    return {
      ...(t.slot?.date === today ? T.planSetSlot(t, null, { now }) : {}),
      ...(t.today === today ? T.planSetToday(t, null, { now }) : {}),
    };
  }

  function togglePin(t, today, now) {
    const pinned = t.today === today || t.slot?.date === today;
    if (pinned) { run(() => unpinPatch(t, today, now), 'unpin'); return; }
    const chk = T.checkTodayAdd(tasks(), t, today, store.settings);
    if (chk.ok) run(() => T.planSetToday(t, today, { now }), 'pin');
    else openCapModal(t, chk);
  }

  // ---------- 되돌리기 줄 ----------
  // opts.label 은 제목 뒤에 붙는 말(기본 «완료»), opts.undo 는 되돌리기 patch 를 만드는 함수(기본 완료 취소)
  function showUndo(t, opts = {}) {
    hideUndo();
    const bar = document.createElement('div');
    bar.className = 'pl-undo';
    bar.id = 'pl-undo';
    bar.innerHTML = `<span>“${esc(t.title.length > 24 ? t.title.slice(0, 24) + '…' : t.title)}” ${esc(opts.label || '완료')}</span><button type="button">되돌리기</button>`;
    bar.querySelector('button').addEventListener('click', () => {
      run(opts.undo || (() => T.planUndoComplete({ ...t, status: 'done' }, { now: nowStamp() })), 'undo');
      hideUndo();
    });
    document.body.appendChild(bar);
    undo = { timer: setTimeout(hideUndo, opts.ms || UNDO_MS) };
  }
  // 일찍 끝내 칸이 줄었으면 안내 문구에 알리고, 되돌리면 칸도 원래 길이로
  function doneUndoOpts(t, now) {
    const cut = T.earlyEndSlot(t, now);
    if (!cut) return {};
    return {
      label: `완료 · 칸을 ${cut.min}분으로 줄였어요`,
      // 칸·오늘 표시·이번만 초과를 끝내기 전 그대로 (planSetSlot 으로 되돌리면 오늘 표시가 지워졌다, 2026-11-15)
      undo: () => ({ ...T.planUndoComplete({ ...t, status: 'done' }, { now: nowStamp() }), ...T.planRestoreFields(t, ['slot', 'today', 'extra'], { now: nowStamp() }) }),
    };
  }
  function hideUndo() {
    if (undo) { clearTimeout(undo.timer); undo = null; }
    document.getElementById('pl-undo')?.remove();
  }

  // ---------- 모달 ----------
  function openModal(id, html, { small = true } = {}) {
    document.getElementById(id)?.remove();
    const ov = document.createElement('div');
    ov.className = 'modal-overlay';
    ov.id = id;
    ov.innerHTML = `<div class="modal${small ? ' modal-sm' : ''}" role="dialog" aria-modal="true">${html}</div>`;
    ov.addEventListener('mousedown', e => { if (e.target === ov) ov.dataset.down = '1'; else delete ov.dataset.down; });
    ov.addEventListener('click', e => { if (e.target === ov && ov.dataset.down) closeModal(id); });
    ov.addEventListener('click', e => { if (e.target.closest('[data-close]')) closeModal(id); });
    document.body.appendChild(ov);
    return ov;
  }
  function closeModal(id) { document.getElementById(id)?.remove(); }
  // Esc 는 맨 위 창 하나만 닫는다 (고치기·놓기 창 위에 상한 창이 겹쳐 뜨므로)
  const ESC_MODALS = ['pl-modal-edit', 'pl-modal-cap', 'pl-modal-place', 'pl-modal-rules', 'pl-modal-bulk', 'pl-modal-done'];
  const onKey = e => {
    if (e.key !== 'Escape') return;
    const open = [...document.querySelectorAll('.modal-overlay')].filter(o => ESC_MODALS.includes(o.id));
    if (open.length) closeModal(open[open.length - 1].id);
    else if (selecting && !document.querySelector('.modal-overlay') && !e.target.closest?.('input, textarea, select')) setSelecting(false);   // 고르는 중이면 Esc 로 그만
  };
  document.addEventListener('keydown', onKey);

  // 오늘 할 일이 상한일 때 — 하나 빼고 넣기 / 이번만 초과해서 넣기를 고르는 창
  //   apply({ now, extra }) → t 를 오늘에 넣는 patch (기본: 오늘 표시). 칸 놓기·고치기·새 일 추가도 이 창을 같이 쓴다
  //   onCancel: 고르지 않고 닫았을 때, closeAlso: 골랐을 때 같이 닫을 아래 창
  function openCapModal(t, chk, { apply, onCancel, closeAlso = [] } = {}) {
    const setToday = apply || (opts => T.planSetToday(t, todayStr(), opts));
    let picked = false;
    const finish = () => { picked = true; closeModal('pl-modal-cap'); closeAlso.forEach(closeModal); };
    const ov = openModal('pl-modal-cap', `
      <div class="modal-header"><h2>오늘 할 일이 ${chk.cap}개예요</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <p class="modal-hint">“${esc(t.title)}”를 오늘 하려면 아래에서 하나를 빼 주세요. 뺀 일은 사라지지 않고 원래 마감일 목록으로 돌아가요.</p>
        <ul class="pl-ul">
          ${chk.chosen.map(c => `<li class="pl-row" data-id="${esc(c.id)}"><div class="pl-main"><span class="pl-title">${esc(c.title)}</span><span class="pl-meta"><span class="pl-area pl-a-${esc(c.area)}">${esc(c.area)}</span></span></div><button class="btn-secondary" data-swap="${esc(c.id)}">${T.isDailyDue(c, todayStr()) ? '오늘은 쉬고 넣기' : '이걸 빼고 넣기'}</button></li>`).join('')}
        </ul>
        <p class="modal-hint">또는 하나도 빼지 않고 이번만 더 하기</p>
        <button class="btn-secondary" data-extra>이번만 초과해서 넣기 (오늘 +${T.extraFor(tasks(), todayStr()).length + 1})</button>
      </div>`);
    // ✕·바깥·Esc 로 닫히면 onCancel (끌어 놓은 블록을 제자리로 돌리거나, 칸 없이 저장하는 등)
    new MutationObserver((_, obs) => {
      if (ov.isConnected) return;
      obs.disconnect();
      if (!picked) onCancel?.();
    }).observe(document.body, { childList: true });
    ov.addEventListener('click', e => {
      if (e.target.closest('[data-extra]')) {
        finish();
        run(() => setToday({ now: nowStamp(), extra: true }), 'pin-extra', '이번만 초과로 넣었어요');
        return;
      }
      const b = e.target.closest('[data-swap]');
      if (!b) return;
      const out = byId(b.dataset.swap);
      const now = nowStamp(), today = todayStr();
      finish();
      // 매일 하는 일은 «오늘 몫 끝»으로 오늘만 비켜 준다 (내일은 다시 뜬다)
      run(() => ({ ...unpinPatch(out, today, now), ...(T.isDailyDue(out, today) ? T.planDailyDone(out, today, { now }) : {}), ...setToday({ now }) }), 'swap');
    });
  }

  // ---------- 반복 규칙 ----------
  const DOW_LABEL = { sun: '일', mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토' };
  const NTH_LABEL = { 1: '첫째', 2: '둘째', 3: '셋째', 4: '넷째', 5: '마지막' };
  function ruleText(r) {
    if (r.every === 'weekly') return r.interval > 1 ? `${r.interval}주마다 ${DOW_LABEL[r.dow]}요일 (${fmtMD(r.start)}부터)` : `매주 ${DOW_LABEL[r.dow]}요일`;
    return r.day != null ? `매월 ${r.day}일` : `매월 ${NTH_LABEL[r.nth]} ${DOW_LABEL[r.dow]}요일`;
  }

  // editId 가 있으면 그 규칙을 고치는 양식, 없으면 새 규칙 양식을 아래에 둔다
  function openRules(editId = null) {
    const rules = Object.entries(store.rules || {}).filter(([, r]) => r && r.title);
    const cur = editId ? store.rules?.[editId] : null;
    const kindOf = r => !r ? 'weekly' : r.every === 'weekly' ? (r.interval > 1 ? 'biweekly' : 'weekly') : (r.day != null ? 'day' : 'nth');
    const kind0 = kindOf(cur);
    const ov = openModal('pl-modal-rules', `
      <div class="modal-header"><h2>반복 할 일</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <p class="modal-hint">정해 두면 앞으로 2주 치가 자동으로 할 일에 들어와요. 끝내거나 지워도 같은 날짜로 다시 생기지 않아요.</p>
        ${rules.length ? `<ul class="pl-ul pl-rule-list">${rules.map(([id, r]) => `
          <li class="pl-row pl-r-${esc(r.area)}${r.active === false ? ' pl-done' : ''}">
            <div class="pl-main"><span class="pl-title">${esc(r.title)}</span>
              <span class="pl-meta"><span class="pl-area pl-a-${esc(r.area)}">${esc(r.area)}</span><span class="pl-due">${esc(ruleText(r))}</span>${r.until ? `<span class="pl-tag">~${esc(fmtMD(r.until))}</span>` : ''}${r.active === false ? '<span class="pl-tag">꺼 둠</span>' : ''}</span></div>
            <button class="btn-secondary" data-rule-act="edit" data-id="${esc(id)}">고치기</button>
            <button class="btn-secondary" data-rule-act="toggle" data-id="${esc(id)}">${r.active === false ? '켜기' : '끄기'}</button>
            <button class="btn-del" data-rule-act="del" data-id="${esc(id)}">삭제</button>
          </li>`).join('')}</ul>` : '<div class="pl-empty-sec">아직 반복 할 일이 없어요</div>'}
        <h3 class="pl-rule-h">${cur ? '반복 고치기' : '새 반복 만들기'}</h3>
        <label class="pl-f">제목<input id="pl-r-title" type="text" maxlength="200" value="${esc(cur?.title || '')}" placeholder="예) 블로그 글쓰기 · 수업 준비 · 상설동아리 출결"></label>
        <div class="pl-f-row">
          <label class="pl-f">영역<select id="pl-r-area">${T.AREAS.map(a => `<option${a === (cur?.area || addArea) ? ' selected' : ''}>${a}</option>`).join('')}</select></label>
          <label class="pl-f">주기<select id="pl-r-kind">
            <option value="weekly"${kind0 === 'weekly' ? ' selected' : ''}>매주</option>
            <option value="biweekly"${kind0 === 'biweekly' ? ' selected' : ''}>격주 (2주마다)</option>
            <option value="nth"${kind0 === 'nth' ? ' selected' : ''}>매월 몇째 주 무슨 요일</option>
            <option value="day"${kind0 === 'day' ? ' selected' : ''}>매월 며칠</option>
          </select></label>
        </div>
        <div class="pl-f-row">
          <label class="pl-f" data-k="dow">요일<select id="pl-r-dow">${Object.entries(DOW_LABEL).map(([k, v]) => `<option value="${k}"${k === (cur?.dow || 'mon') ? ' selected' : ''}>${v}요일</option>`).join('')}</select></label>
          <label class="pl-f" data-k="nth">몇째<select id="pl-r-nth">${Object.entries(NTH_LABEL).map(([k, v]) => `<option value="${k}"${Number(k) === (cur?.nth || 1) ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="pl-f" data-k="day">날짜(일)<input id="pl-r-day" type="number" min="1" max="31" value="${cur?.day ?? 1}"></label>
          <label class="pl-f" data-k="start">첫 날짜<input id="pl-r-start" type="date" value="${esc(cur?.start || '')}"></label>
          <label class="pl-f">끝나는 날 (선택)<input id="pl-r-until" type="date" value="${esc(cur?.until || '')}"></label>
        </div>
        <div class="pl-e-err" id="pl-r-err"></div>
      </div>
      <div class="modal-footer pl-e-foot">
        ${cur ? '<button class="btn-secondary" id="pl-r-cancel" type="button">고치기 취소</button>' : ''}
        <span class="pl-spacer"></span>
        <button class="btn-primary" id="pl-r-save" type="button">${cur ? '저장' : '반복 추가'}</button>
      </div>`, { small: false });
    const $ = s => ov.querySelector(s);
    const sync = () => {
      const k = $('#pl-r-kind').value;
      const show = { dow: k === 'weekly' || k === 'nth', nth: k === 'nth', day: k === 'day', start: k === 'biweekly' };
      Object.entries(show).forEach(([n, v]) => { ov.querySelector(`[data-k=${n}]`).style.display = v ? '' : 'none'; });
    };
    $('#pl-r-kind').addEventListener('change', sync);
    sync();
    const after = async fn => { await run(fn, 'rule'); materializedOn = ''; maybeMaterialize(); closeModal('pl-modal-rules'); openRules(); };
    $('#pl-r-cancel')?.addEventListener('click', () => { closeModal('pl-modal-rules'); openRules(); });
    $('#pl-r-save').addEventListener('click', () => {
      const k = $('#pl-r-kind').value, today = todayStr();
      const input = { title: $('#pl-r-title').value, area: $('#pl-r-area').value, until: $('#pl-r-until').value || null };
      if (k === 'weekly') Object.assign(input, { every: 'weekly', dow: $('#pl-r-dow').value });
      else if (k === 'biweekly') {
        const st = $('#pl-r-start').value;
        Object.assign(input, { every: 'weekly', interval: 2, start: st, dow: st ? DOW_KEY[new Date(`${st}T00:00:00Z`).getUTCDay()] : 'mon' });
      } else if (k === 'nth') Object.assign(input, { every: 'monthly', dow: $('#pl-r-dow').value, nth: Number($('#pl-r-nth').value) });
      else Object.assign(input, { every: 'monthly', day: Number($('#pl-r-day').value) });
      let patchFn;
      try {
        const patch = cur ? T.planEditRule(store, editId, input, { today }) : T.planAddRule(input, { id: T.newTaskId() });
        patchFn = () => patch;
      } catch (e) { $('#pl-r-err').textContent = e.message; return; }
      after(patchFn);
    });
    ov.addEventListener('click', e => {
      const b = e.target.closest('[data-rule-act]');
      if (!b) return;
      const id = b.dataset.id, r = store.rules?.[id];
      if (!r) return;
      if (b.dataset.ruleAct === 'edit') { closeModal('pl-modal-rules'); openRules(id); }
      else if (b.dataset.ruleAct === 'toggle') after(() => (r.active === false
        ? T.planEditRule(store, id, { ...r, active: true }, { today: todayStr() })
        : { [`rules/${id}/active`]: false }));
      else if (b.dataset.ruleAct === 'del') {
        if (!confirm(`“${r.title}” 반복을 지울까요? 앞으로 예정된 반복 건도 함께 지워져요. (끝낸 건은 남아요)`)) return;
        after(() => T.planDeleteRule(store, id, { today: todayStr() }));
      }
    });
  }

  function openEdit(t) {
    const ov = openModal('pl-modal-edit', `
      <div class="modal-header"><h2>할 일 고치기</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <label class="pl-f">제목<input id="pl-e-title" type="text" maxlength="200" value="${esc(t.title)}"></label>
        <div class="pl-f-row pl-f-row2">
          <label class="pl-f">영역<select id="pl-e-area">${T.AREAS.map(a => `<option${a === t.area ? ' selected' : ''}>${a}</option>`).join('')}</select></label>
          <label class="pl-f">종류<select id="pl-e-kind"><option value="once"${t.kind === 'once' ? ' selected' : ''}>할 일</option><option value="watch"${t.kind === 'watch' ? ' selected' : ''}>지켜보기</option></select></label>
        </div>
        <div class="pl-f-row pl-f-row2 pl-e-waitrow"${t.kind === 'watch' || t.status !== 'open' ? ' hidden' : ''}>
          <label class="pl-f">차례<select id="pl-e-wait">
            <option value="">내 차례</option>
            <option value="waiting"${T.waitState(t) === 'waiting' ? ' selected' : ''}>⏳ 남 기다림</option>
            <option value="blocked"${T.waitState(t) === 'blocked' ? ' selected' : ''}>🚧 막힘</option>
            <option value="review"${T.waitState(t) === 'review' ? ' selected' : ''}>📬 확인할 것 (남이 끝냄)</option>
          </select></label>
          <label class="pl-f">누구를·무엇을<input id="pl-e-who" type="text" maxlength="30" placeholder="예: 부장님 결재, Claude 초안" value="${esc(t.wait?.who || '')}"${T.waitState(t) === 'mine' ? ' disabled' : ''}></label>
        </div>
        ${t.status === 'open' && T.waitState(t) !== 'mine' && t.wait?.since ? `<div class="pl-hint pl-e-since">${esc(fmtMD(t.wait.since))}부터 ${WAIT_NAME[T.waitState(t)]} · 상태를 바꾸면 오늘부터 다시 세요</div>` : ''}
        <div class="pl-f-row pl-f-row2">
          <label class="pl-f">마감일<input id="pl-e-due" type="date" value="${esc(t.due || '')}"></label>
          <label class="pl-f">또는 기간으로
            <select id="pl-e-fuzzy">
              <option value="">날짜를 직접 고름</option>
              ${[...new Set([...(t.dueText ? [t.dueText] : []), ...T.FUZZY_PRESETS])].map(p => `<option${p === t.dueText ? ' selected' : ''}>${esc(p)}</option>`).join('')}
            </select>
          </label>
        </div>
        <label class="pl-f pl-f-check"><input id="pl-e-daily" type="checkbox"${t.daily ? ' checked' : ''}> 매일 하기 <span class="pl-hint">마감 전까지 날마다 오늘 할 일에 떠요 (마감이 없으면 끝낼 때까지). 오늘 몫을 끝내면 내일 다시 떠요</span></label>
        <details class="pl-f pl-slot-edit"${t.slot ? ' open' : ''}><summary>시간 칸 <span class="pl-hint">${t.slot ? `${t.slot.date.slice(5).replace('-', '/')} ${t.slot.start} · ${t.slot.min}분` : '정하지 않음 · 눌러서 정하기'}</span></summary>
          <div class="pl-f-row pl-f-row3">
            <label class="pl-f">날짜<input id="pl-e-sdate" type="date" value="${esc(t.slot?.date || '')}"></label>
            <label class="pl-f">시작<input id="pl-e-sstart" type="time" step="900" value="${esc(t.slot?.start || '')}"></label>
            <label class="pl-f">걸리는 시간<select id="pl-e-smin">${(() => { const m0 = t.slot?.min || 60; return [...new Set([...MIN_CHOICES, m0])].sort((a, b) => a - b).map(m => `<option value="${m}"${m === m0 ? ' selected' : ''}>${m % 60 === 0 ? `${m / 60}시간` : m > 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}분`}</option>`).join(''); })()}</select></label>
          </div>
          <div class="pl-p-nudge" role="group" aria-label="시작 시각 조금씩 옮기기">
            <button type="button" class="btn-secondary" data-enudge="-60">−1시간</button>
            <button type="button" class="btn-secondary" data-enudge="-15">−15분</button>
            <button type="button" class="btn-secondary" data-enudge="15">+15분</button>
            <button type="button" class="btn-secondary" data-enudge="60">+1시간</button>
            ${t.slot ? '<button type="button" class="btn-secondary" id="pl-e-clearslot">칸 비우기</button>' : ''}
          </div>
        </details>
        <label class="pl-f">링크${t.link ? ` <a class="pl-open-link" href="${esc(t.link)}" target="_blank" rel="noopener">원본 열기 ↗</a>` : ''}<input id="pl-e-link" type="url" placeholder="https://" value="${esc(t.link || '')}"></label>
        <label class="pl-f">메모<textarea id="pl-e-note" rows="3" maxlength="6000" placeholder="진행 상황, 해야 할 세부 내용을 적어 두세요">${esc(t.note || '')}</textarea></label>
        <div class="pl-e-err" id="pl-e-err"></div>
      </div>
      <div class="modal-footer pl-e-foot">
        <button class="btn-del" id="pl-e-del" type="button">삭제</button>
        <span class="pl-spacer"></span>
        ${t.status === 'open' && t.kind !== 'watch' ? `<button class="btn-secondary" id="pl-e-split" type="button" title="이 일을 둘로 나눠요 · 마감·기간은 그대로 따라가요">나누기</button>` : ''}
        ${t.status === 'open' ? `<button class="btn-secondary" id="pl-e-arch" type="button">보관</button>` : ''}
        ${t.status === 'done' ? '<button class="btn-secondary" id="pl-e-undone" type="button">완료 취소</button>'
          : t.status === 'open' ? `<button class="btn-done" id="pl-e-done" type="button" title="이 일을 다 했어요 — 고친 내용도 같이 저장하고 목록에서 빠져요">${T.isDailyDue(t, todayStr()) ? '✓ 오늘 몫 끝' : '✓ 다 했어요'}</button>` : ''}
        <button class="btn-primary" id="pl-e-save" type="button" title="고친 내용만 저장해요 — 할 일은 그대로 남아요">고친 내용 저장</button>
      </div>`);
    const $ = s => ov.querySelector(s);
    // 기간을 고르면 그 끝날짜가 마감일 칸에 들어가고, 마감일을 직접 고치면 기간 선택은 풀린다
    $('#pl-e-fuzzy').addEventListener('change', e => {
      const f = e.target.value && T.resolveFuzzy(e.target.value, todayStr());
      if (f) $('#pl-e-due').value = f.due;
    });
    $('#pl-e-due').addEventListener('input', () => { $('#pl-e-fuzzy').value = ''; });
    // 기다림은 보통 할 일에만 — 지켜보기로 바꾸면 줄을 숨기고, «내 차례»면 누구를 칸을 잠근다
    // 끝낸 일·보관은 «차례»를 보이지 않는다(목록에서도 기다림 표시가 사라지므로, 2026-11-15)
    $('#pl-e-kind').addEventListener('change', e => { $('.pl-e-waitrow').hidden = e.target.value === 'watch' || t.status !== 'open'; });
    $('#pl-e-wait').addEventListener('change', e => { $('#pl-e-who').disabled = !e.target.value; if (e.target.value) $('#pl-e-who').focus(); });
    // 입력값을 검사해 patch 로 만든다 (틀리면 창 안에 이유를 띄우고 null)
    const collect = () => {
      const due = $('#pl-e-due').value || null;
      const changes = {
        title: $('#pl-e-title').value, area: $('#pl-e-area').value, kind: $('#pl-e-kind').value,
        due, dueText: due ? ($('#pl-e-fuzzy').value || null) : null, link: $('#pl-e-link').value.trim(), note: $('#pl-e-note').value.trim(),
        daily: $('#pl-e-daily').checked && $('#pl-e-kind').value === 'once',
      };
      // 기다림: 상태나 누구를이 바뀌었을 때만 쓴다 (같은 상태면 «언제부터»를 지킨다)
      const ws = $('#pl-e-kind').value === 'watch' ? '' : $('#pl-e-wait').value;
      const who = $('#pl-e-who').value.trim();
      const ws0 = T.waitState(t);
      if ((ws || 'mine') !== ws0 || (ws && who !== (t.wait?.who || ''))) {
        try { changes.wait = T.nextWait(t.wait, ws || null, who, todayStr()); }
        catch (e) { $('#pl-e-err').textContent = e.message; return; }
      }
      const sd = $('#pl-e-sdate').value, ss = $('#pl-e-sstart').value, sm = Number($('#pl-e-smin').value);
      let capChk = null;   // 오늘 칸에 새로 놓는데 상한이 찼으면 저장할 때 고르는 창을 띄운다
      if (sd && ss) {
        const changed = !t.slot || t.slot.date !== sd || t.slot.start !== ss || t.slot.min !== sm;
        if (changed) {
          const c = T.slotConflict(getSchoolData() || {}, tasks(), sd, ss, sm, { ignoreId: t.id, settings: store.settings });
          if (!c.ok) { $('#pl-e-err').textContent = reasonText(c); return; }
          if (sd === todayStr() && $('#pl-e-kind').value !== 'watch' && !(t.today === sd || t.slot?.date === sd)) {   // 지켜보기는 칸·오늘에 들지 않아 상한을 묻지 않는다
            const chk = T.checkTodayAdd(tasks(), t, sd, store.settings);
            if (!chk.ok) capChk = chk;
          }
          changes.slot = { date: sd, start: ss, min: sm };
        }
      } else if (sd || ss) { $('#pl-e-err').textContent = '날짜와 시작 시각을 둘 다 정해 주세요'; return; }
      else if (t.slot) changes.slot = null;
      try { return { changes, capChk, patch: T.planEditTask(t, changes, { now: nowStamp() }) }; }
      catch (e) { $('#pl-e-err').textContent = e.message; return null; }
    };
    $('#pl-e-save').addEventListener('click', () => {
      const r = collect();
      if (!r) return;
      if (r.capChk) {
        // 고치기 창은 열어 둔 채 위에 띄운다 — 고르지 않고 닫으면 고치던 내용이 그대로 남는다
        const day = r.changes.slot.date;
        openCapModal(t, r.capChk, {
          closeAlso: ['pl-modal-edit'],
          apply: ({ now, extra }) => ({ ...r.patch, ...(extra ? T.planSetExtra(t, day, { now }) : {}) }),
        });
        return;
      }
      closeModal('pl-modal-edit');
      run(() => r.patch, 'edit', '저장했어요');
    });
    // 고친 내용이 있으면 같이 저장하면서 끝낸다 (일찍 끝내면 칸이 줄어드는 규칙도 고친 칸 기준)
    $('#pl-e-done')?.addEventListener('click', () => {
      const r = collect();
      if (!r) return;
      const today = todayStr(), now = nowStamp();
      const merged = { ...t, ...r.changes };
      closeModal('pl-modal-edit');
      if (T.isDailyDue(merged, today)) {
        run(() => ({ ...r.patch, ...T.planDailyDone(merged, today, { now }) }), 'daily-done');
        showUndo(t, { label: '오늘 몫 끝 · 내일 다시 떠요', undo: () => T.planDailyUndo({ ...merged, dailyDone: today }, today, { now: nowStamp() }) });
      } else {
        run(() => ({ ...r.patch, ...T.planComplete(merged, { now }) }), 'done');
        showUndo(t, doneUndoOpts(merged, now));
      }
    });
    $('#pl-e-undone')?.addEventListener('click', () => { closeModal('pl-modal-edit'); run(() => T.planUndoComplete(t, { now: nowStamp() }), 'undo', '완료를 취소했어요'); });
    ov.querySelectorAll('[data-enudge]').forEach(b => b.addEventListener('click', () => {
      const cur = $('#pl-e-sstart').value;
      if (!cur) { if (!$('#pl-e-sdate').value) $('#pl-e-sdate').value = todayStr(); $('#pl-e-sstart').value = T.minToTime(Math.max(0, Math.min(9 * 60 + Number(b.dataset.enudge), 1440 - Number($('#pl-e-smin').value)))); return; }
      $('#pl-e-sstart').value = T.minToTime(Math.min(Math.max(timeToMin(cur) + Number(b.dataset.enudge), 0), 1440 - Number($('#pl-e-smin').value)));
    }));
    // 둘로 나누기 — 새 건이 마감·기간·오늘을 그대로 따르고 제목에 (1)(2)가 붙는다. 칸에 놓인 일은 원래 칸에 남길 시간만 묻는다
    $('#pl-e-split')?.addEventListener('click', () => {
      let firstMin = null;
      if (t.slot) {
        if (t.slot.min < 10) { $('#pl-e-err').textContent = '칸이 10분보다 짧아서 나눌 수 없어요'; return; }
        const def = Math.max(5, Math.floor(t.slot.min / 2 / 5) * 5);
        const ans = prompt(`지금 칸(${t.slot.min}분)에 남길 시간을 분으로 적어 주세요. 나머지는 새 일(2)로 목록에 들어가요.`, String(def));
        if (ans == null) return;
        firstMin = Number(ans);
      }
      // 새 건이 «오늘 할 일»로 세어질 날(오늘 표시·오늘 몫)에 상한이 차 있으면 그 표시는 따르지 않는다 — 상한을 슬쩍 넘지 않게
      const day = todayStr(), probe = { ...t, id: '', slot: null, extra: null, dailyDone: null };
      const full = d => !T.checkTodayAdd(tasks(), probe, d, store.settings).ok;
      const keepToday = !(t.today && full(t.today));
      const keepDaily = !(t.daily && T.isDailyDue(probe, day) && full(day));
      let r;
      try { r = T.planSplitTask(t, { id: T.newTaskId(), now: nowStamp(), firstMin, keepToday, keepDaily }); }
      catch (e) { $('#pl-e-err').textContent = e.message; return; }
      closeModal('pl-modal-edit');
      if (!keepToday || !keepDaily) toast('오늘 할 일이 가득 차서 새 일은 오늘 표시 없이 목록에 넣었어요');
      run(() => r.patch, 'split');
      showUndo(t, { label: '둘로 나눴어요', undo: () => r.undo });
    });
    $('#pl-e-arch')?.addEventListener('click', () => { closeModal('pl-modal-edit'); run(() => T.planArchive(t, { now: nowStamp() }), 'archive', '보관했어요'); });
    $('#pl-e-clearslot')?.addEventListener('click', () => { closeModal('pl-modal-edit'); run(() => T.planSetSlot(t, null, { now: nowStamp() }), 'clearslot', '칸을 비웠어요'); });
    // 지우기 — 확인 창 없이 지우고 6초 되돌리기 줄 (효니 답 2026-11-15 «바꿔»). 반복 건은 원래 날짜를 건너뛰고,
    // 수업 준비는 다시 만들지 않게 남긴다. 되돌리면 할 일과 건너뛰기 표시가 지우기 전 그대로 돌아온다 (task-engine planDeleteTask)
    $('#pl-e-del').addEventListener('click', () => {
      let r;
      try { r = T.planDeleteTask(t, store); } catch (e) { $('#pl-e-err').textContent = e.message; return; }
      closeModal('pl-modal-edit');
      run(() => r.patch, 'delete').then(saved => {
        if (!saved) return;   // 저장이 안 됐으면 되돌리기 줄을 띄우지 않는다
        showUndo(t, { label: '지웠어요', undo: () => r.undo });
      });
    });
  }

  // ---------- 시간 칸 놓기 ----------
  // 달력에서 끌어 놓거나 놓기 창에서 정한 칸을 저장한다. 오늘 칸에 새로 놓으면 "오늘 할 일"이 하나 늘어나므로 상한을 먼저 본다.
  // 상한이 차 있으면 막지 않고 «하나 빼고 넣기 / 이번만 초과» 창을 띄운다 (끌던 블록은 고를 때까지 제자리)
  function setSlot(t, slot, okMsg = '시간 칸에 놓았어요') {
    const today = todayStr();
    if (slot.date === today && !(t.today === today || t.slot?.date === today)) {
      const chk = T.checkTodayAdd(tasks(), t, today, store.settings);
      if (!chk.ok) { cal?.render(); openCapModal(t, chk, { apply: opts => T.planSetSlot(t, slot, opts) }); return; }
    }
    run(() => T.planSetSlot(t, slot, { now: nowStamp() }), 'slot', okMsg);
  }

  // 시간 칸에서 빼 목록으로 되돌린다 (마감·영역은 그대로) — 되돌리기 줄로 원래 칸을 살릴 수 있다
  function unplaceTask(t) {
    if (!t?.slot) return;
    const prev = t.slot, now = nowStamp();
    run(() => T.planSetSlot(t, null, { now }), 'unplace').then(() => {
      if (byId(t.id)?.slot) return;   // 저장이 안 됐으면 되돌리기 줄을 띄우지 않는다
      showUndo(t, { label: '목록으로 되돌렸어요', undo: () => T.planRestoreFields({ ...t, slot: prev }, ['slot', 'today', 'extra'], { now: nowStamp() }) });
    });
  }

  const MIN_CHOICES = [15, 30, 45, 60, 90, 120, 180];
  const fmtRange = f => `${T.minToTime(f.start)}–${T.minToTime(f.end)}`;

  // 그날 첫 빈 시간 (오늘이면 지금 이후) — 놓기 창의 처음 값
  function suggestStart(date, min, ignoreId) {
    const free = T.freeIntervals(getSchoolData() || {}, tasks(), date, { settings: store.settings, ignoreId });
    const n = new Date();
    const floor = date === todayStr() ? Math.ceil((n.getHours() * 60 + n.getMinutes()) / 15) * 15 : 0;
    for (const f of free) {
      const s = Math.max(f.start, floor);
      if (f.end - s >= min) return s;
    }
    return null;
  }

  // opts: { task } 목록에서 / { date, start } 달력의 빈 칸에서
  function openPlaceModal(opts = {}) {
    const today = todayStr();
    const fixed = opts.task || null;
    const pool = tasks().filter(t => t.status === 'open' && t.kind !== 'watch')
      .sort((a, b) => (a.slot ? 1 : 0) - (b.slot ? 1 : 0) || (a.due || '9999').localeCompare(b.due || '9999'));
    const first = fixed || null;
    const min0 = first?.slot?.min || 60;
    const date0 = opts.date || first?.slot?.date || (first?.due && first.due >= today ? first.due : today);
    let start0 = opts.start ?? (first?.slot ? timeToMin(first.slot.start) : suggestStart(date0, min0, first?.id));
    if (start0 == null) start0 = 9 * 60;
    const mins = MIN_CHOICES.includes(min0) ? MIN_CHOICES : [...MIN_CHOICES, min0].sort((a, b) => a - b);
    const minLabel = m => (m % 60 === 0 ? `${m / 60}시간` : m > 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}분`);

    const ov = openModal('pl-modal-place', `
      <div class="modal-header"><h2><lucian-calendar size="22"></lucian-calendar> 시간 칸에 놓기</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <label class="pl-f">할 일
          <select id="pl-p-task">
            ${fixed ? '' : '<option value="__new">＋ 새 할 일 만들기</option>'}
            ${pool.map(t => `<option value="${esc(t.id)}"${first && first.id === t.id ? ' selected' : ''}>${esc(t.title)}${t.slot ? ` · 지금 ${fmtMD(t.slot.date)} ${t.slot.start}` : t.due ? ` · ${t.dueText || fmtMD(t.due)}` : ''}</option>`).join('')}
          </select>
        </label>
        <label class="pl-f" id="pl-p-newwrap"${fixed ? ' hidden' : ''}>새 할 일 이름<input id="pl-p-new" type="text" maxlength="200" placeholder="예) 학생회 회의 준비"></label>
        <div class="pl-f-row">
          <label class="pl-f">날짜<input id="pl-p-date" type="date" value="${date0}"></label>
          <label class="pl-f">시작<input id="pl-p-start" type="time" step="900" value="${T.minToTime(start0)}"></label>
          <label class="pl-f">걸리는 시간<select id="pl-p-min">${mins.map(m => `<option value="${m}"${m === min0 ? ' selected' : ''}>${minLabel(m)}</option>`).join('')}</select></label>
        </div>
        <div class="pl-p-nudge" role="group" aria-label="시작 시각 조금씩 옮기기">
          <button type="button" class="btn-secondary" data-nudge="-60">−1시간</button>
          <button type="button" class="btn-secondary" data-nudge="-15">−15분</button>
          <button type="button" class="btn-secondary" data-nudge="15">+15분</button>
          <button type="button" class="btn-secondary" data-nudge="60">+1시간</button>
        </div>
        <div class="pl-p-free" id="pl-p-free"></div>
        <div class="pl-e-err" id="pl-p-msg"></div>
      </div>
      <div class="modal-footer pl-e-foot">
        <button class="btn-secondary" id="pl-p-clear" type="button" hidden>칸 비우기</button>
        <span class="pl-spacer"></span>
        <button class="btn-primary" id="pl-p-save" type="button">놓기</button>
      </div>`);
    const $ = s => ov.querySelector(s);
    const picked = () => { const v = $('#pl-p-task').value; return v === '__new' ? null : byId(v); };
    const slotNow = () => ({ date: $('#pl-p-date').value, start: $('#pl-p-start').value, min: Number($('#pl-p-min').value) });

    function refresh() {
      const t = picked();
      $('#pl-p-newwrap').hidden = !!t;
      $('#pl-p-clear').hidden = !t?.slot;
      const s = slotNow();
      const msg = $('#pl-p-msg');
      msg.textContent = '';
      if (!s.date || !s.start) { msg.textContent = '날짜와 시작 시각을 정해 주세요'; return false; }
      const free = T.freeIntervals(getSchoolData() || {}, tasks(), s.date, { settings: store.settings, ignoreId: t?.id });
      $('#pl-p-free').textContent = free.length ? `이날 빈 시간: ${free.slice(0, 5).map(fmtRange).join(' · ')}` : '이날은 빈 시간이 없어요';
      const c = T.slotConflict(getSchoolData() || {}, tasks(), s.date, s.start, s.min, { ignoreId: t?.id, settings: store.settings });
      if (!c.ok) { msg.textContent = reasonText(c); return false; }
      if (timeToMin(s.start) + s.min > timeToMin(T.resolveSettings(store.settings).dayEnd)) msg.textContent = '하루 칸 끝 시간을 넘겨요 — 늦은 밤 예외로 놓아요';
      return true;
    }
    ov.querySelectorAll('[data-nudge]').forEach(b => b.addEventListener('click', () => {
      const cur = $('#pl-p-start').value;
      if (!cur) return;
      const m = Math.min(Math.max(timeToMin(cur) +Number(b.dataset.nudge), 0), 1440 - Number($('#pl-p-min').value));
      $('#pl-p-start').value = T.minToTime(m);
      refresh();
    }));
    ['#pl-p-task', '#pl-p-date', '#pl-p-start', '#pl-p-min'].forEach(sel => $(sel).addEventListener('change', () => {
      if (sel === '#pl-p-task' && picked()?.slot) { const sl = picked().slot; $('#pl-p-date').value = sl.date; $('#pl-p-start').value = sl.start; $('#pl-p-min').value = String(sl.min); }
      refresh();
    }));
    refresh();

    $('#pl-p-clear').addEventListener('click', () => { const t = picked(); closeModal('pl-modal-place'); if (t) run(() => T.planSetSlot(t, null, { now: nowStamp() }), 'clearslot', '칸을 비웠어요'); });
    $('#pl-p-save').addEventListener('click', () => {
      if (!refresh()) return;
      const s = slotNow();
      const t = picked();
      if (t) { closeModal('pl-modal-place'); setSlot(t, s); return; }
      const title = $('#pl-p-new').value.trim();
      if (!title) { $('#pl-p-msg').textContent = '새 할 일 이름을 적어 주세요'; return; }
      const id = T.newTaskId();
      releaseWaitFilter();
      const add = ({ now, extra }) => T.planAddTask({ title, area: addArea, due: s.date, slot: s, extra: extra ? s.date : null }, { id, now });
      const chk = s.date === today ? T.checkTodayAdd(tasks(), { id: '' }, today, store.settings) : { ok: true };
      // 상한이 찼으면 놓기 창 위에 고르는 창을 띄운다 (고르지 않고 닫으면 놓기 창으로 돌아온다)
      if (!chk.ok) { openCapModal({ id, title }, chk, { apply: add, closeAlso: ['pl-modal-place'] }); return; }
      closeModal('pl-modal-place');
      run(() => add({ now: nowStamp() }), 'add', '추가하고 칸에 놓았어요');
    });
  }

  // ---------- 매일 정리 — 마감 지난 일을 하나씩 결정해야 닫힌다 ----------
  function skippedCount(today) {
    try { const v = JSON.parse(store_('plannerSkip') || 'null'); return v && v.date === today ? v.n : 0; } catch (e) { return 0; }
  }

  function reviewBody(list, today) {
    const cap = settings().todayCap;
    const chosen = T.chosenFor(tasks(), today).length;
    const tomorrow = nextWorkday(today);
    return `
      <p class="modal-hint">마감이 지난 일이 ${list.length}건 있어요. 하나씩 이미 했어요 / 오늘 하기 / 날짜 미루기 / 보관 중에서 정해 주세요. (오늘 할 일 ${chosen}/${cap})</p>
      <ul class="pl-ul pl-review">
        ${list.map(t => `
          <li class="pl-row pl-over" data-id="${esc(t.id)}">
            <div class="pl-main">
              <span class="pl-title">${esc(t.title)}</span>
              <span class="pl-meta">${waitBadgeHtml(t, today)}<span class="pl-area pl-a-${esc(t.area)}">${esc(t.area)}</span><span class="pl-due pl-due-over">${esc(dueLabel(t, today))}</span></span>
              <div class="pl-rv-actions">
                <button class="btn-done" data-rv="done">✓ 이미 했어요</button>
                <button class="btn-primary" data-rv="today">오늘 하기</button>
                <span class="pl-rv-postpone"><input type="date" value="${tomorrow}" min="${addDays(today, 1)}"><button class="btn-secondary" data-rv="postpone">이 날로 미루기</button></span>
                <button class="btn-secondary" data-rv="archive">보관</button>
              </div>
            </div>
          </li>`).join('')}
      </ul>`;
  }

  function syncReview() {
    const today = todayStr();
    const existing = document.getElementById('pl-modal-review');
    if (!loaded || loadError) return;
    const list = T.reviewList(tasks(), today, store.settings);
    if (!list.length) {
      if (existing) closeModal('pl-modal-review');
      // 끝까지 정리했으면 오늘은 다시 묻지 않는다 (이미 비어 있던 날도 한 번 적어 둔다)
      if (store.settings?.reviewedOn !== today && !demo) run(() => T.planMarkReviewed(today), 'reviewed');
      else if (store.settings?.reviewedOn !== today && demo) store = applyPatch(store, T.planMarkReviewed(today));
      return;
    }
    if (existing) { existing.querySelector('.modal-body').innerHTML = reviewBody(list, today); return; }
    if (reviewDismissed || reviewHeldOn === today || document.querySelector('#pl-modal-edit, #pl-modal-cap, #pl-modal-place, #pl-modal-done')) return;
    if (document.getElementById('tab-tasks')?.style.display === 'none') return;   // 할 일 탭이 아닐 땐 띄우지 않는다
    // "나중에"는 횟수 제한 없이 언제나 보인다 (누른 횟수는 이번 화면을 다시 띄울지 정하는 데만 쓴다)
    const ov = openModal('pl-modal-review', `
      <div class="modal-header"><h2>오늘 먼저 정리해요</h2><button class="modal-close pl-skip" data-skip aria-label="나중에">나중에</button></div>
      <div class="modal-body">${reviewBody(list, today)}</div>`, { small: false });
    // 바깥을 눌러 닫으면 다음 저장 때 다시 떠서 작업을 가린다 — 닫는 길은 "나중에"나 정리뿐이다
    ov.addEventListener('click', e => { if (e.target === ov) e.stopImmediatePropagation(); }, true);
    ov.addEventListener('click', e => {
      if (e.target.closest('[data-skip]')) {
        reviewDismissed = true;
        store_('plannerSkip', JSON.stringify({ date: today, n: skippedCount(today) + 1 }));
        closeModal('pl-modal-review');
        return;
      }
      const b = e.target.closest('[data-rv]');
      if (!b) return;
      const row = b.closest('[data-id]');
      const t = byId(row.dataset.id);
      const now = nowStamp();
      if (!t) return;
      if (b.dataset.rv === 'done') {
        run(() => T.planComplete(t, { now }), 'done');
        showUndo(t);
      } else if (b.dataset.rv === 'today') {
        const chk = T.checkTodayAdd(tasks(), t, today, store.settings);
        // 정리 창에서 넣을 때는 놓아 둔 칸(slot)도 같이 비운다
        if (!chk.ok) { openCapModal(t, chk, { apply: opts => T.planReviewAction(t, 'today', { today, ...opts }) }); return; }
        run(() => T.planReviewAction(t, 'today', { today, now }), 'review-today');
      } else if (b.dataset.rv === 'postpone') {
        const date = row.querySelector('input[type=date]').value;
        if (!date || date <= today) { toast('내일 이후 날짜를 골라 주세요', true); return; }
        run(() => T.planReviewAction(t, 'postpone', { today, date, now }), 'review-postpone');
      } else if (b.dataset.rv === 'archive') {
        run(() => T.planReviewAction(t, 'archive', { today, now }), 'review-archive');
      }
    });
  }

  // ---------- 반복 규칙 펼치기 (하루 한 번) ----------
  // 같은 규칙·날짜는 같은 id 라 여러 기기가 동시에 해도 한 건이다. 이미 있는 건은 건드리지 않는다.
  function maybeMaterialize() {
    const today = todayStr();
    if (!loaded) return;
    const patch = {};
    if (materializedOn !== today) {
      materializedOn = today;
      Object.assign(patch, T.planMaterialize(store, today, { now: nowStamp() }));
    }
    // 수업 준비는 진도 데이터가 도착한 뒤에야 만들 수 있어서, 도착할 때까지 하루 안에 다시 시도한다
    const sd = getSchoolData();
    if (sd?.semester && prepOn !== today) {
      prepOn = today;
      try { Object.assign(patch, T.planPrepSync(store, sd, today, { now: nowStamp() })); }
      catch (e) { console.error('수업 준비를 만들지 못했어요', e); }
    }
    if (Object.keys(patch).length) run(() => patch, 'materialize');
  }

  // ---------- 바깥에 내놓는 것 ----------
  if (!demo) {
    unsub = onValue(ref(db, `users/${uid}/planner`), snap => {
      store = snap.val() || { tasks: {}, rules: {}, settings: {} };
      loaded = true; loadError = '';
      maybeMaterialize();
      if (root()?.querySelector('.pl-shell')) renderAll();
      notify();
    }, err => {
      loadError = err?.message || String(err);
      if (root()?.querySelector('.pl-shell')) { renderLists(); renderWeek(); }
    });
  }

  // 작은 창·바탕화면 위젯의 ✕ — 고치기 창 «지우기»와 같은 planDeleteTask(반복 건은 그 날짜만 건너뜀, 수업 준비는 다시 안 만듦).
  // 저장이 되면 { title, undo }, 이미 없거나 저장 실패면 null (2026-12-24)
  const deleting = new Set();
  async function deleteTask(id) {
    const t = byId(id);
    if (!t || deleting.has(id)) return null;
    deleting.add(id);
    try {
      let r;
      const saved = await run(() => { r = T.planDeleteTask(t, store); return r.patch; }, 'delete');
      return saved ? { title: t.title, undo: () => run(() => r.undo, 'undo') } : null;
    } finally { deleting.delete(id); }
  }

  // 미니창·달력 블록의 완료 버튼 — 매일 하는 일은 «오늘 몫 끝»(끝낸 게 아니다), 나머지는 완료
  // silent 면 이 창의 되돌리기 줄은 띄우지 않고, 호출한 쪽(미니창)이 쓸 { title, label, undo } 를 돌려 준다
  function completeTask(id, { silent = false } = {}) {
    const t = byId(id);
    if (!t) return null;
    const today = todayStr(), now = nowStamp();
    let opts;
    // 목록의 동그라미와 같은 기준 — 매일 하는 일은 마감 당일에도 «오늘 몫 끝»이고, 이미 끝냈으면 아무것도 하지 않는다
    if (T.isDailyTask(t)) {
      if (t.dailyDone === today) return null;
      run(() => T.planDailyDone(t, today, { now }), 'daily-done');
      opts = { label: '오늘 몫 끝 · 내일 다시 떠요', undo: () => T.planDailyUndo({ ...t, dailyDone: today }, today, { now: nowStamp() }) };
    } else {
      run(() => T.planComplete(t, { now }), 'done');
      opts = doneUndoOpts(t, now);
    }
    if (!silent) showUndo(t, opts);
    return {
      title: t.title,
      label: opts.label || '완료',
      undo: () => run(opts.undo || (() => T.planUndoComplete({ ...t, status: 'done' }, { now: nowStamp() })), 'undo'),
    };
  }

  // 아이폰 위젯의 동그라미 → ?tab=tasks&done=ID : 그 할 일 제목을 크게 보여 주고 «완료»를 눌러야 끝낸다.
  // 바로 완료하면 목록에서 사라져 무엇이 끝났는지 헷갈렸다 (2026-12-25, 효니 말 «오히려 헷갈릴 거 같은데» → «그게 나을듯»)
  // 위젯 자료는 하루 한 번이라 이미 끝낸 일이 또 눌릴 수 있다 — 그때는 «이미 완료했어요»만 보여 주고 건드리지 않는다
  function confirmDoneById(id) {
    const find = () => tasks().find(x => x.id === id);
    const isDone = t => t.status !== 'open' || (T.isDailyTask(t) && t.dailyDone === todayStr());
    const t = find();
    if (!t) return false;
    // 마감 지난 일 정리 창과 겹치면 무엇을 누르는지 헷갈린다 — 위젯에서 온 이번엔 접어 두고, 앱을 다시 열거나 새로고침하면 뜬다
    reviewHeldOn = todayStr();
    closeModal('pl-modal-review');
    const daily = T.isDailyTask(t), done = isDone(t), kept = t.status === 'archived';
    const hint = done ? '위젯에는 다음 자료가 올라갈 때까지 남아 있어요.' : daily ? '매일 하는 일이라 내일 다시 떠요.' : t.due ? `마감 ${fmtMD(t.due)}` : '';
    const ov = openModal('pl-modal-done', `
      <div class="modal-header"><h2>${kept ? '보관한 할 일이에요' : done ? '이미 완료했어요' : daily ? '오늘 몫을 끝낼까요?' : '이 할 일을 완료할까요?'}</h2><button class="modal-close" data-close aria-label="닫기">✕</button></div>
      <div class="modal-body">
        <p class="pl-done-title">${esc(t.title)}</p>
        <p class="modal-hint"><span class="pl-area pl-a-${esc(t.area)}">${esc(t.area)}</span> ${esc(hint)}</p>
      </div>
      <div class="modal-footer">${done ? '<button class="btn-primary" data-close>닫기</button>' : `<button class="btn-secondary" data-close>아직이에요</button><button class="btn-primary" data-done>${daily ? '오늘 몫 끝' : '완료'}</button>`}</div>`);
    ov.addEventListener('click', e => {
      if (!e.target.closest('[data-done]')) return;
      closeModal('pl-modal-done');
      const cur = find();   // 창을 띄워 둔 사이 다른 기기에서 끝내거나 지웠을 수 있다
      if (!cur) toast('그 할 일을 찾지 못했어요 (지워졌을 수 있어요)', true);
      else if (isDone(cur) || !completeTask(id)) toast('이미 끝낸 할 일이에요');
    });
    return true;
  }

  return {
    // 할 일 탭이 보일 때마다 app.js 가 부른다
    render() {
      reviewDismissed = reviewDismissed && skippedCount(todayStr()) > 0;
      renderAll();
      maybeMaterialize();
    },
    // 오늘 수업 탭 맨 위 한 줄용 (4단계에서 사용)
    summary() {
      const today = todayStr();
      maybeMaterialize();   // 오늘 수업 탭이 그려질 때 진도 데이터가 이미 와 있으므로 수업 준비도 여기서 챙긴다
      const c = T.classify(tasks(), today);
      return { chosen: T.chosenFor(tasks(), today).length, cap: settings().todayCap, overdue: c.overdue.length, loaded };
    },
    // 미니창용: 오늘 고른 일(칸에 놓은 건 시각 순, 나머지는 그 뒤). 끝낸 일은 빠진다.
    // 목록의 «오늘» 묶음과 같게 — 고른 일뿐 아니라 «이번만 초과»·마감이 오늘인 일도 미니창에서 끝낼 수 있게.
    // 기다림 표시(wait: { state, icon, who, text } | null)도 같이 넘긴다 (계산은 task-engine todayItems)
    todayItems() { return T.todayItems(tasks(), todayStr()); },
    // 미니창용: 마감이 지난 채 남은 일 수
    overdueCount() { return T.classify(tasks(), todayStr()).overdue.length; },
    // 바탕화면 위젯용: 마감 지남 + 오늘 (할 일 탭과 같은 기준·순서, 2026-11-17)
    widgetItems() { return T.widgetTodoItems(tasks(), todayStr()); },
    // 바탕화면 펫 dn: 오늘 끝낸 할 일 수
    doneTodayCount() { return T.doneTodayCount(tasks(), todayStr()); },
    // 미니창 입력칸 — 목록의 한 줄 입력과 같은 규칙
    addByText,
    // 미니창의 동그라미 — 매일 하는 일은 «오늘 몫 끝»(끝낸 게 아니다), 나머지는 완료
    completeTask,
    // 아이폰 위젯의 동그라미 (?done=ID)
    confirmDoneById,
    // 미니창·위젯의 ✕ (되돌리기는 돌려준 undo)
    deleteTask,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    isLoaded() { return loaded; },
    // history26 대시보드 «✏️» → ?tab=tasks&task=ID : 그 할 일(끝낸 일·보관도) 고치기 창을 연다. 없으면 false
    openById(id) {
      const t = tasks().find(x => x.id === id);
      if (!t) return false;
      openEdit(t);
      return true;
    },
    // history26 대시보드 «+ 할 일» → ?tab=tasks&add=글 : 빠른 입력칸에 미리 적어 두고(저장은 Enter 로) 풀이 힌트를 보여 준다
    prefill: prefillInput,
    // 아침 브리핑 «할 일로 등록» → ?tab=tasks&add=글&save=1 : 바로 저장 (되돌리기 줄을 띄운다)
    quickSave,
    // 아침 브리핑 «↺ 등록 취소» → ?tab=tasks&del=ID&close=1
    removeById,
    destroy() {
      subs.clear();
      if (unsub) unsub();
      document.removeEventListener('keydown', onKey);
      hideUndo();
      ['pl-modal-edit', 'pl-modal-cap', 'pl-modal-place', 'pl-modal-review', 'pl-modal-rules', 'pl-modal-done'].forEach(closeModal);
      if (root()) root().innerHTML = '';
    },
  };
}
