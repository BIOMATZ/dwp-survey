{
'use strict';
const CFG = window.SURVEY_CONFIG;
const QS = new URLSearchParams(location.search);
const CODE = (QS.get('c') || '').trim().toUpperCase();
const KEY = (QS.get('k') || '').trim().toLowerCase();
const app = document.getElementById('app');
const bar = document.getElementById('progress-bar');
const stepLabel = document.getElementById('step-label');
const DRAFT_KEY = 'dwp-survey:' + CODE;
const EMPTY = v => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
const todayStr = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();

let S = null;          // {schema, forms, ctx, locked, dog_id}
let vals = {};         // {R:{}, A:{}, B:{}}
let steps = [];        // [{form, sec}] + {done}
let cur = 0;
// 한 문항씩 보기(기본): 설문 표지 → 질문을 한 화면에 하나씩. 주소에 mode=page 를 붙이면 예전처럼 단락 단위로 보여 줌
const ONE = new URLSearchParams(location.search).get('mode') !== 'page';
let secExtra = null;
let qi = 0;                                                     // 단락 안에서 지금 보는 질문 순서(-1이면 마지막 질문)
let cover = null;                                               // 설문 표지 화면 여부(null이면 설문의 첫 단락일 때 표지)
let reg = [];          // 현재 단계 표시·검증 등록부
let serverErrs = {};
let CONSENT_REC = null;   // 동의 화면에서 확정한 항목별 동의 기록

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
}

function cond(c, v, ctx) {
  if (!c) return true;
  if (c.all) return c.all.every(x => cond(x, v, ctx));
  if (c.any) return c.any.some(x => cond(x, v, ctx));
  if ('ctx' in c) return ctx[c.ctx] === c.eq;
  const x = v[c.v];
  if ('eq' in c) return x === c.eq;
  if ('ne' in c) return x !== c.ne;
  if ('in' in c) return c.in.includes(x);
  if ('nin' in c) return !c.nin.includes(x);
  const l = Array.isArray(x) ? x : [];
  if ('has' in c) return l.includes(c.has);
  if ('has_any' in c) return c.has_any.some(y => l.includes(y));
  if ('count_gte' in c) return l.length >= c.count_gte;
  if ('gt' in c) return typeof x === 'number' && x > c.gt;
  if ('truthy' in c) return !!x === c.truthy;
  return true;
}

function isBlank(f, src) {
  if (f.unk && src[f.var + '_unk']) return false;
  if (f.type === 'ym') return EMPTY(src[f.var + '_y']) && EMPTY(src[f.var + '_m']);
  if (f.type === 'likert') return f.rows.some(r => EMPTY(src[r.var]));
  if (f.type === 'bool') return !src[f.var];
  return EMPTY(src[f.var]);
}

function saveDraft() {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ vals, cur, consent: CONSENT_REC, at: Date.now() })); } catch (e) { /* 저장 불가 환경 */ }
  const s = document.getElementById('saved');
  if (s) { s.textContent = '이 기기에 임시 저장됨'; }
}
function loadDraft() {
  try { const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); if (d && d.vals) return d; } catch (e) { }
  return null;
}
function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch (e) { } }

function changed() { refresh(); saveDraft(); }

function refresh() {
  for (const r of reg) {
    if (!r.cond) continue;
    const ok = cond(r.cond, r.src(), S.ctx);
    r.el.hidden = !ok;
  }
  const sumEl = document.getElementById('pct-sum');
  if (sumEl) {
    const v = vals.B || {};
    const ks = ['dry', 'wet', 'semi_moist', 'raw', 'cooked'].filter(k => (v.B04_forms || []).includes(k));
    const s = ks.reduce((a, k) => a + (Number(v['B04_pct_' + k]) || 0), 0);
    sumEl.textContent = `합계 ${s}%`;
    sumEl.className = 'pct-sum' + (Math.abs(s - 100) <= 5 ? ' ok' : '');
  }
}

function visible(el) { for (let e = el; e && e !== app; e = e.parentElement) if (e.hidden) return false; return true; }

// ───────── 필드 만들기 ─────────
let uid = 0;
function field(f, srcFn, key) {
  const id = 'f' + (++uid);
  const src = srcFn();
  const wrap = h('div', { class: 'field t-' + f.type, 'data-key': key });
  const err = h('p', { class: 'err', role: 'alert' });
  const locked = (S.locked || []).includes(f.var);
  const set = (k, v) => { srcFn()[k] = v; wrap.classList.remove('has-err'); err.textContent = ''; changed(); };
  const lab = f.label ? h('label', { class: 'flabel', for: id }, f.label, f.req ? null : null) : null;

  if (f.type === 'note') { wrap.append(h('p', { class: 'fnote', text: f.label }), h('p', { id: 'pct-sum', class: 'pct-sum' })); }
  else if (f.type === 'single' || f.type === 'multi') {
    const multi = f.type === 'multi';
    const grp = h('div', { class: 'opts' + (f.inline ? ' inline' : ''), role: multi ? 'group' : 'radiogroup', 'aria-label': f.label || '' });
    const name = id + 'n';
    const inputs = [];
    for (const o of f.opts) {
      const inp = h('input', { type: multi ? 'checkbox' : 'radio', name, value: o.v });
      inp.checked = multi ? (src[f.var] || []).includes(o.v) : src[f.var] === o.v;
      inputs.push(inp);
      inp.addEventListener('change', () => {
        if (multi) {
          const ex = f.excl || [];
          if (inp.checked && ex.includes(o.v)) inputs.forEach(i => { if (i !== inp) i.checked = false; });
          else if (inp.checked) inputs.forEach(i => { if (ex.includes(i.value)) i.checked = false; });
          set(f.var, inputs.filter(i => i.checked).map(i => i.value));
        } else set(f.var, o.v);
      });
      // 숫자 버튼형 줄에서 글자가 긴 선택지(예: 판단 어려움)는 한 줄 전체를 쓰도록 넓게
      const wide = f.inline && String(o.l).length > 2;
      grp.append(h('label', { class: 'opt' + (wide ? ' wide' : '') }, inp, h('span', { class: 'ol' }, h('b', { text: o.l }), o.d ? h('small', { text: o.d }) : null)));
    }
    if (f.label) wrap.append(h('p', { class: 'flabel', text: f.label }));
    wrap.append(grp);
  } else if (f.type === 'bool') {
    const inp = h('input', { type: 'checkbox', id });
    inp.checked = !!src[f.var];
    inp.addEventListener('change', () => set(f.var, inp.checked));
    wrap.append(h('label', { class: 'opt check' }, inp, h('span', { class: 'ol' }, h('b', { text: f.label }))));
  } else if (f.type === 'likert') {
    const tbl = h('div', { class: 'likert' });
    tbl.append(h('div', { class: 'lk-scale' }, f.scale.map(o => h('span', { text: o.l }))));
    for (const r of f.rows) {
      const name = id + r.var;
      const row = h('div', { class: 'lk-row', role: 'radiogroup', 'aria-label': r.l }, h('p', { text: r.l }));
      const btns = h('div', { class: 'lk-btns' });
      for (const o of f.scale) {
        const inp = h('input', { type: 'radio', name, value: o.v, 'aria-label': o.l });
        inp.checked = src[r.var] === o.v;
        inp.addEventListener('change', () => set(r.var, o.v));
        btns.append(h('label', { class: 'lk', title: o.l }, inp, h('span', { text: o.v })));
      }
      row.append(btns); tbl.append(row);
    }
    wrap.append(tbl);
  } else if (f.type === 'repeat') {
    wrap.append(repeatBlock(f, srcFn, key));
  } else {
    const row = h('div', { class: 'inrow' });
    const inputs = [];
    if (f.type === 'ym') {
      for (const [p, u, mx] of [['_y', '년', 30], ['_m', '개월', 11]]) {
        const inp = h('input', { type: 'number', inputmode: 'numeric', min: 0, max: mx, step: 1, id: p === '_y' ? id : null, 'aria-label': (f.label || '') + ' ' + u });
        inp.value = src[f.var + p] ?? '';
        inp.addEventListener('input', () => set(f.var + p, inp.value === '' ? null : Number(inp.value)));
        inputs.push(inp); row.append(h('span', { class: 'unitwrap' }, inp, h('span', { class: 'unit', text: u })));
      }
    } else {
      let inp;
      if (f.type === 'textarea') inp = h('textarea', { id, rows: 3, placeholder: f.ph || '', maxlength: 2000 });
      else if (f.type === 'number') inp = h('input', { id, type: 'number', inputmode: (f.step || 1) < 1 ? 'decimal' : 'numeric', min: f.min, max: f.max, step: f.step || 1 });
      else if (f.type === 'date') inp = h('input', { id, type: 'date', max: todayStr, min: '1995-01-01' });
      else inp = h('input', { id, type: f.input || 'text', placeholder: f.ph || '', maxlength: 300, autocomplete: f.input === 'tel' ? 'tel' : f.input === 'email' ? 'email' : 'off' });
      inp.value = src[f.var] ?? '';
      if (locked) inp.readOnly = true;
      if (f.input === 'tel') {
        inp.inputMode = 'numeric'; inp.maxLength = 13;
        inp.value = formatPhone(inp.value);
        inp.addEventListener('input', () => {
          const pos = inp.selectionStart ?? inp.value.length;
          const digitsBefore = inp.value.slice(0, pos).replace(/\D/g, '').length;
          inp.value = formatPhone(inp.value);
          let p = 0, n = 0;                                    // 커서를 같은 숫자 뒤로 되돌림
          while (p < inp.value.length && n < digitsBefore) { if (/\d/.test(inp.value[p])) n++; p++; }
          try { inp.setSelectionRange(p, p); } catch (e) { }
          set(f.var, inp.value);
        });
      } else
      inp.addEventListener('input', () => set(f.var, f.type === 'number' ? (inp.value === '' ? null : Number(inp.value)) : inp.value));
      inputs.push(inp);
      row.append(f.unit ? h('span', { class: 'unitwrap' }, inp, h('span', { class: 'unit', text: f.unit })) : inp);
    }
    if (f.est) {
      const c = h('input', { type: 'checkbox' }); c.checked = !!src[f.var + '_est'];
      c.addEventListener('change', () => set(f.var + '_est', c.checked));
      row.append(h('label', { class: 'mini' }, c, '추정'));
    }
    if (f.unk) {
      const c = h('input', { type: 'checkbox' }); c.checked = !!src[f.var + '_unk'];
      const apply = () => inputs.forEach(i => { i.disabled = c.checked; if (c.checked) i.value = ''; });
      c.addEventListener('change', () => {
        apply();
        const s = srcFn();
        if (c.checked) { if (f.type === 'ym') { s[f.var + '_y'] = null; s[f.var + '_m'] = null; } else s[f.var] = null; }
        set(f.var + '_unk', c.checked);
      });
      apply();
      row.append(h('label', { class: 'mini' }, c, f.unk));
    }
    if (lab) wrap.append(lab);
    wrap.append(row);
    if (locked) wrap.append(h('p', { class: 'fnote', text: '연구진이 미리 입력한 값입니다.' }));
  }
  wrap.append(err);
  reg.push({ el: wrap, cond: f.show, src: srcFn, f, key, err });
  return wrap;
}

function repeatBlock(f, srcFn, key) {
  const box = h('div', { class: 'repeat' });
  const draw = () => {
    box.replaceChildren();
    reg = reg.filter(r => !r.key.startsWith(key + '.'));
    const src = srcFn();
    if (!Array.isArray(src[f.var]) || src[f.var].length === 0) src[f.var] = [{}];
    src[f.var].forEach((item, i) => {
      const card = h('div', { class: 'rcard' }, h('div', { class: 'rhead' },
        h('b', { text: `${(f.add || '항목').replace(' 추가', '')} ${i + 1}` }),
        src[f.var].length > 1 ? h('button', { type: 'button', class: 'linkbtn', onclick: () => { srcFn()[f.var].splice(i, 1); draw(); changed(); } }, '삭제') : null));
      for (const sf of f.fields) card.append(field(sf, () => srcFn()[f.var][i], `${key}.${i}.${sf.var}`));
      box.append(card);
    });
    if (src[f.var].length < f.max) box.append(h('button', { type: 'button', class: 'addbtn', onclick: () => { srcFn()[f.var].push({}); draw(); changed(); } }, '+ ' + (f.add || '추가')));
    refresh();
  };
  draw();
  return box;
}

// ───────── 단계 ─────────
const FORM_NAME = { R: '등록 정보', A: '등록 설문', B: '채취별 설문', S: '추가 건강 이력' };

// 한 줄에 나란히 놓을 입력칸 묶음(변수 이름)
const ROW_GROUPS = [['A08_n_dogs', 'A08_n_cats', 'A08_n_other']];

// 설문(R·A·B) 안에서 몇 번째 단락인지 (1부터)
function secNumber(st) { return steps.filter(s => s.form === st.form).indexOf(st) + 1; }

function render() {
  reg = []; uid = 0;
  const st = steps[cur];
  bar.style.width = `${Math.round(100 * cur / (steps.length - 1))}%`;
  if (st.done) stepLabel.textContent = '제출 전 확인';
  else stepLabel.replaceChildren(h('span', { text: FORM_NAME[st.form] }), h('span', { class: 'count', text: `${cur + 1} / ${steps.length - 1}` }));
  app.replaceChildren();
  if (st.done) return renderReview();
  const form = S.schema.forms[st.form];
  const sec = st.sec;
  const firstOfForm = steps.findIndex(s => s.form === st.form) === cur;
  const formHead = (cls) => h('header', { class: 'formhead' + (cls ? ' ' + cls : '') }, h('p', { class: 'kicker', text: form.subtitle }), h('h1', { text: form.title.replace(/^[A-Z]\s+/, '') }), h('p', { class: 'intro', text: form.intro }));
  const secNo = secNumber(st);
  if (ONE) {
    app.classList.add('one');
    if (cover === null) cover = firstOfForm;
    // 표지: 설문 제목과 설명만 따로 보여 주고, 다음을 누르면 질문으로
    if (cover && firstOfForm) { app.classList.add('one-cover'); app.append(coverView(st, form), nav()); window.scrollTo({ top: 0 }); return; }
    app.classList.remove('one-cover');
    // 단락 제목(대분류)은 질문이 바뀌어도 그대로 유지, 높이 고정
    app.append(h('h2', { class: 'sectitle' },
      sec.title === form.title ? null : h('span', { class: 'secno', text: secNo + '.' }), h('span', { text: sec.title }),
      sec.optional ? h('span', { class: 'badge', text: '선택 응답' }) : null));
  } else {
    if (firstOfForm) app.append(formHead());
    // 같은 제목이 겹쳐 보이지 않도록: 설문 제목과 같은 단락 제목은 생략
    if (!(firstOfForm && sec.title === form.title))
      app.append(h('h2', { class: 'sectitle' }, h('span', { class: 'secno', text: secNo + '.' }), h('span', { text: sec.title })));
    if (sec.optional) app.append(h('p', { class: 'badge', text: '선택 응답' }));
    if (sec.intro) app.append(h('p', { class: 'secintro', text: sec.intro }));
    if (sec.img) app.append(figure(sec.img));
  }
  // 한 문항씩 보기에서는 단락 안내·그림을 단락 첫 질문 안(질문 제목 아래)에 넣음
  secExtra = ONE && (sec.intro || sec.img) ? h('div', { class: 'secextra' }, sec.intro ? h('p', { class: 'secintro', text: sec.intro }) : null, sec.img ? figure(sec.img) : null) : null;
  const srcFn = () => (vals[st.form] = vals[st.form] || {});
  const sheet = h('div', { class: 'sheet' });
  sheet.style.counterReset = `qn 0 sn ${secNo}`;            // 질문 번호 앞에 붙일 단락 번호
  for (const q of sec.questions) {
    const card = h('section', { class: 'q' });
    // 단락 제목과 같은 질문 제목(문항이 하나뿐인 단락)은 생략하고 입력칸만 표시
    if (q.title !== sec.title) card.append(h('h3', {}, h('span', { class: 'qid', text: q.id }), h('span', { class: 'qno' }), h('span', { class: 'qt', text: q.title })));
    else card.classList.add('notitle');
    if (q.help) card.append(h('p', { class: 'help', text: q.help }));
    if (q.img) card.append(figure(q.img));
    const rows = new Map();
    for (const f of q.fields) {
      const el = field(f, srcFn, `${st.form}.${f.var}`);
      const g = ROW_GROUPS.find(g => g.includes(f.var));
      if (!g) { card.append(el); continue; }
      if (!rows.has(g)) { const r = h('div', { class: 'frow' }); rows.set(g, r); card.append(r); }   // 묶음의 첫 항목 자리에 한 줄로
      rows.get(g).append(el);
    }
    if (q.note) card.append(h('p', { class: 'qnote', text: q.note }));
    reg.push({ el: card, cond: q.show, src: srcFn, key: 'q.' + q.id });
    sheet.append(card);
  }
  app.append(sheet, nav());
  refresh();
  showServerErrs();
  if (ONE) oneShow();
  window.scrollTo({ top: 0 });
}

// ───────── 설문 표지 ─────────
const COVER_IMG = { R: 'cover_R.jpg', A: 'cover_A.jpg', B: 'cover_B.jpg' };
// 표지: 요약 줄 뒤에 붙는 짧은 안내(chips)와 ✓ 작성 안내 목록(notes). 설명 문단 대신 꼭 필요한 내용만
const COVER_META = {
  R: { chips: ['보호자 작성'], notes: ['이름·연락처는 분석 자료와 분리해 보관합니다', '분석과 연구에는 검체 코드나 가명 번호만 사용합니다'] },
  A: { chips: [], notes: ['처음 참여할 때 한 번 작성합니다', '모르는 내용은 "모름"을 고르세요'] },
  B: { chips: [], notes: ['검체를 채취할 때마다 작성합니다', '기준일은 채취일이며, 기간은 그 전날까지 셉니다', '없으면 0, 모르면 "모름", 대략이면 "추정"을 고르세요'] },
};
function secQCount(sec) {                                       // 항상 보이는 질문 수(질문 하나짜리 단락은 입력 항목 수)
  const qs = sec.questions.filter(q => !q.show);
  if (qs.length === 1 && qs[0].title === sec.title) return qs[0].fields.filter(f => f.type !== 'note' && !f.show).length;
  return qs.length;
}
function coverView(st, form) {
  const formIds = [...new Set(steps.filter(s => !s.done).map(s => s.form))];
  const secs = steps.filter(s => s.form === st.form);
  const total = secs.reduce((n, s) => n + secQCount(s.sec), 0);
  const mins = Math.max(1, Math.ceil(total * 15 / 60));
  const meta = COVER_META[st.form] || { chips: [], notes: [] };
  // 한 줄 요약: 순서 · 질문 수 · 시간 · (짧은 안내)
  const metaLine = [`질문 ${total}개`, `약 ${mins}분`, ...meta.chips];
  return h('section', { class: 'cover' },
    h('img', { class: 'cv-img', src: 'img/' + (COVER_IMG[st.form] || ''), alt: '', onerror: e => e.target.remove() }),
    h('p', { class: 'cv-meta' },
      h('b', { text: `${formIds.indexOf(st.form) + 1} / ${formIds.length}` }),
      ...metaLine.map(t => h('span', { text: t }))),
    h('h1', { text: form.title.replace(/^[A-Z]\s+/, '') }),
    meta.notes.length ? h('ul', { class: 'cv-notes' }, meta.notes.map(t => h('li', { text: t }))) : null,
    secs.length > 1 ? h('ol', { class: 'cv-toc' }, secs.map((s, i) => h('li', {},
      h('span', { class: 'cv-n', text: String(i + 1) }), h('span', { class: 'cv-t', text: s.sec.title }),
      s.sec.optional ? h('span', { class: 'cv-o', text: '선택' }) : null,
      h('span', { class: 'cv-c', text: `${secQCount(s.sec)}문항` })))) : null);
}

// ───────── 한 문항씩 보기 ─────────
function oneCards() { return [...app.querySelectorAll('.sheet > .q')].filter(c => !c.hidden); }
function oneShow() {
  const cs = oneCards();
  if (!cs.length) return;
  if (qi < 0 || qi >= cs.length) qi = qi < 0 ? cs.length - 1 : cs.length - 1;
  app.querySelectorAll('.sheet > .q').forEach(c => c.classList.toggle('q-off', c !== cs[qi]));
  const sn = secNumber(steps[cur]);                            // 질문 번호는 보이는 질문 순서대로 직접 붙임
  cs.filter(c => c.querySelector('.qno')).forEach((c, i) => { c.querySelector('.qno').dataset.n = `${sn}-${i + 1}`; });
  if (secExtra) {
    if (qi === 0) { const c = cs[0], anchor = c.querySelector('h3 + .help') || c.querySelector('h3'); anchor ? anchor.after(secExtra) : c.prepend(secExtra); }
    else secExtra.remove();
  }
  cs[qi].classList.remove('q-in'); void cs[qi].offsetWidth; cs[qi].classList.add('q-in');
  const total = steps.length - 1;
  bar.style.width = `${Math.round(100 * (cur + qi / cs.length) / total)}%`;
  const nv = app.querySelector('.nav'); if (nv) nv.replaceWith(nav());
  window.scrollTo({ top: 0 });
}


// 전화번호 자동 하이픈: 숫자만 입력해도 010-1234-5678, 02-123-4567, 1588-1234 형식으로
function formatPhone(v) {
  const d = String(v || '').replace(/\D/g, '').slice(0, 11);
  if (d.startsWith('02')) {                                   // 서울 지역번호
    if (d.length <= 2) return d;
    if (d.length <= 5) return `${d.slice(0, 2)}-${d.slice(2)}`;
    if (d.length <= 9) return `${d.slice(0, 2)}-${d.slice(2, d.length - 4)}-${d.slice(-4)}`.replace(/-$/, '');
    return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6, 10)}`;
  }
  if (/^1[5-9]/.test(d) && d.length <= 8) {                   // 1588·1644 등 대표번호
    return d.length <= 4 ? d : `${d.slice(0, 4)}-${d.slice(4)}`;
  }
  if (d.length <= 3) return d;                                // 010·031·070 등
  if (d.length <= 6) return `${d.slice(0, 3)}-${d.slice(3)}`;
  if (d.length <= 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
}
const phoneOk = v => { const d = String(v || '').replace(/\D/g, ''); return /^1[5-9]\d{6}$/.test(d) || (d.length >= 9 && d.length <= 11 && d.startsWith('0')); };

function figure(img) {
  return h('figure', { class: 'fig' }, h('img', { src: 'img/' + img.src, alt: img.alt, loading: 'lazy', onerror: e => e.target.closest('figure').remove() }), h('figcaption', { text: img.cap }));
}

function nav() {
  const isCover = ONE && cover && app.classList.contains('one-cover');
  const lastQ = !ONE || (!isCover && qi >= oneCards().length - 1);
  const firstOfForm = steps.findIndex(s => s.form === steps[cur].form) === cur;
  const back = () => {
    if (ONE && !isCover && qi > 0) { qi--; oneShow(); return; }
    if (ONE && !isCover && firstOfForm) { cover = true; render(); return; }   // 첫 질문에서 이전 → 표지
    cur--; qi = -1; cover = false; render(); saveDraft();
  };
  const canBack = cur > 0 || (ONE && !isCover && (qi > 0 || firstOfForm));
  return h('div', { class: 'nav' },
    canBack ? h('button', { type: 'button', class: 'btn ghost', onclick: back }, '이전') : h('span'),
    h('span', { id: 'saved', class: 'saved' }),
    h('button', { type: 'button', class: 'btn', onclick: next }, isCover ? '시작하기' : cur === steps.length - 2 && lastQ ? '확인하고 제출 단계로' : '다음'));
}

function check(scope) {
  let first = null;
  for (const r of reg) {
    if (!r.f || !visible(r.el) || (scope && !scope.contains(r.el))) continue;
    const f = r.f, src = r.src();
    let msg = '';
    const need = f.req || (f.req_if && cond(f.req_if, src, S.ctx));
    if (f.type === 'repeat' || f.type === 'note') continue;
    if (need && isBlank(f, src)) msg = f.type === 'bool' ? '확인란에 체크해 주세요.' : '응답이 필요합니다. 모르면 ‘모름’을 골라 주세요.';
    else if (f.type === 'number' && !EMPTY(src[f.var]) && !(f.unk && src[f.var + '_unk'])) {
      const n = Number(src[f.var]);
      if (Number.isNaN(n) || n < f.min || n > f.max) msg = `${f.min}~${f.max} 범위로 적어 주세요.`;
    } else if (f.type === 'date' && !EMPTY(src[f.var]) && src[f.var] > todayStr) msg = '미래 날짜는 적을 수 없습니다.';
    else if (f.input === 'tel' && !EMPTY(src[f.var]) && !phoneOk(src[f.var])) msg = '전화번호를 끝까지 적어 주세요. 예: 010-1234-5678';
    r.err.textContent = msg;
    r.el.classList.toggle('has-err', !!msg);
    if (msg && !first) first = r.el;
  }
  if (first) first.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return !first;
}

function next() {
  if (ONE) {
    if (cover && app.classList.contains('one-cover')) { cover = false; qi = 0; render(); return; }   // 표지 → 첫 질문
    const cs = oneCards();
    if (cs.length && !check(cs[qi])) return;
    if (qi < cs.length - 1) { qi++; oneShow(); saveDraft(); return; }
    qi = 0; cover = null; cur++; render(); saveDraft(); return;
  }
  if (!check()) return;
  cur++; render(); saveDraft();
}

function showServerErrs() {
  for (const r of reg) {
    const m = serverErrs[r.key];
    if (m && r.err) { r.err.textContent = m; r.el.classList.add('has-err'); }
  }
}

function renderReview() {
  app.append(h('header', { class: 'formhead' }, h('h1', { text: '제출 전 확인' }),
    h('p', { class: 'intro', text: '아래 버튼을 누르면 응답이 연구진에게 전송되며, 이후에는 직접 수정할 수 없습니다. 고칠 부분이 있으면 해당 단계로 돌아가 주세요.' })));
  const list = h('ol', { class: 'review' });
  steps.slice(0, -1).forEach((s, i) => list.append(h('li', {}, h('button', { type: 'button', class: 'linkbtn', onclick: () => { cur = i; qi = 0; cover = false; render(); } }, h('small', { text: FORM_NAME[s.form] }), h('span', { text: (s.sec.title === S.schema.forms[s.form].title ? '' : secNumber(s) + '. ') + s.sec.title })))));
  app.append(list);
  const msg = h('p', { class: 'err big', role: 'alert' });
  const btn = h('button', { type: 'button', class: 'btn big' }, '응답 제출하기');
  btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = '보내는 중…'; msg.textContent = '';
    try {
      const packet = await encryptAnswers();
      const j = await callEndpoint('POST', packet);
      if (j.ok) { clearDraft(); return renderDone(j); }
      msg.textContent = ERR_TEXT[j.error] || '제출하지 못했습니다. 잠시 후 다시 시도해 주세요. 입력한 내용은 이 기기에 남아 있습니다.';
    } catch (e) { msg.textContent = '인터넷 연결을 확인한 뒤 다시 시도해 주세요. 입력한 내용은 이 기기에 남아 있습니다.'; }
    btn.disabled = false; btn.textContent = '응답 제출하기';
  });
  app.append(msg, h('div', { class: 'nav' }, h('button', { type: 'button', class: 'btn ghost', onclick: () => { cur--; render(); } }, '이전'), btn));
}

function renderDone(j) {
  bar.style.width = '100%'; stepLabel.textContent = '제출 완료';
  app.replaceChildren(h('div', { class: 'done' }, h('div', { class: 'tick', 'aria-hidden': 'true' }),
    h('h1', { text: '응답이 접수되었습니다' }),
    h('p', { text: '참여해 주셔서 감사합니다. 검체 발송과 결과 안내는 연구진이 따로 연락드립니다.' }),
    h('dl', { class: 'receipt' }, h('dt', { text: '검체 코드' }), h('dd', { text: S.dog_id }), h('dt', { text: '접수번호' }), h('dd', { text: j.receipt })),
    h('p', { class: 'fnote', text: '이 화면을 캡처해 두시면 문의할 때 도움이 됩니다.' })));
  window.scrollTo({ top: 0 });
}


// ───────── 전송: 브라우저에서 암호화 후 Apps Script로 ─────────
const ERR_TEXT = {
  invalid_link: 'QR 코드 주소가 올바르지 않습니다. 안내서의 QR 코드를 다시 찍어 주세요.',
  too_many: '이 검체 코드로는 더 제출할 수 없습니다. 안내서의 연구진 연락처로 문의해 주세요.',
  closed: '설문 접수가 마감되었습니다.',
  busy: '잠시 요청이 많습니다. 1분 뒤 다시 눌러 주세요.',
};

async function callEndpoint(method, body) {
  // Supabase(기본) 또는 Google Apps Script 중 config.js에 설정된 쪽으로 보냅니다.
  if (CFG.SUPABASE_URL && !CFG.SUPABASE_URL.includes('REPLACE_ME')) {
    const fn = method === 'GET' ? 'kit_status' : 'submit_response';
    const headers = { 'Content-Type': 'application/json', apikey: CFG.SUPABASE_KEY };
    if (CFG.SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + CFG.SUPABASE_KEY;  // 예전 anon 키
    const res = await fetch(CFG.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {
      method: 'POST', headers, body: JSON.stringify(method === 'GET' ? { c: CODE, k: KEY } : body),
    });
    return res.json();
  }
  const url = CFG.ENDPOINT + (method === 'GET' ? `?c=${encodeURIComponent(CODE)}&k=${encodeURIComponent(KEY)}` : '');
  const res = await fetch(url, method === 'GET' ? { method } : {
    method, body: JSON.stringify(body),
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
  });
  return res.json();
}

const b64 = buf => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));

async function encryptAnswers() {
  // 응답 전체(JSON)를 1회용 AES-256-GCM 키로 암호화하고, 그 키를 연구진 RSA 공개키로 감쌉니다.
  // 개인키는 연구진 PC에만 있으므로 Google 시트에는 해독할 수 없는 값만 남습니다.
  // 검체 코드를 AAD로 묶어 다른 행으로 옮겨 붙이면 해독이 실패하게 합니다.
  if (!CONSENT_REC) throw new Error('no consent');   // 필수 동의 기록 없이는 접수하지 않음
  const payload = { kit: CODE, schema_version: S.schema.version, client_time: new Date().toISOString(), consent: CONSENT_REC, answers: vals };
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const pub = await crypto.subtle.importKey('spki', unb64(CFG.PUBLIC_KEY), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(CODE) }, aes, plain);
  const ek = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, await crypto.subtle.exportKey('raw', aes));
  return { c: CODE, k: KEY, v: S.schema.version, alg: 'RSA-OAEP-256+A256GCM', ek: b64(ek), iv: b64(iv), ct: b64(ct) };
}

function confirmResubmit(st) {
  return new Promise(resolve => {
    stepLabel.textContent = '';
    app.replaceChildren(h('div', { class: 'done' },
      h('h1', { text: '이미 제출된 설문입니다' }),
      h('p', { text: `검체 코드 ${CODE}로 ${st.submitted}번 제출되었습니다. 응답을 고쳐야 할 때만 다시 작성해 주세요. 가장 마지막에 제출한 응답이 분석에 쓰입니다.` }),
      h('div', { class: 'nav' },
        h('button', { type: 'button', class: 'btn', onclick: () => resolve(true) }, '다시 작성하기'),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => resolve(false) }, '닫기'))));
  });
}


// ───────── 동의 화면 (동의서 v1.1) ─────────
// 원칙: 처음에는 모두 미선택 / 필수만으로 진행 가능 / 버튼을 누를 때 항목별 값을 확정 기록
//       상세보기를 여는 것만으로는 값이 바뀌지 않음 / 확정 후에는 이 화면으로 되돌아오지 않음
const C = window.CONSENT;
const OPT_IDS = C.opt.items.map(i => i.id);

async function sha256hex(str) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}
function consentTexts() {
  // tools/decrypt.py가 같은 방식으로 해시를 다시 계산해 원문 버전을 확인합니다.
  const t = { req: JSON.stringify(C.req), common: JSON.stringify({ common: C.common, contact: C.CONTACT }) };
  for (const it of C.opt.items) t[it.id] = JSON.stringify({ lead: C.opt.lead, item: it });
  return t;
}

// 화면 맨 아래에 있던 안내 문구는 동의 화면의 안내 상자로 옮김(겹치는 첫 문장은 삭제)
const SECURE_NOTE = '응답은 이 기기에서 암호화되어 연구진만 볼 수 있습니다. 문의는 안내서의 연구진 연락처로 해 주세요.';
document.querySelector('footer.foot')?.remove();

function renderConsent(onDone) {
  bar.style.width = '0%';
  stepLabel.replaceChildren(h('span', { text: '서비스 이용 동의' }));
  const st = { req: false, opt: Object.fromEntries(OPT_IDS.map(id => [id, false])) };
  const how = { req: null, opt: Object.fromEntries(OPT_IDS.map(id => [id, null])) };   // 마지막으로 값을 바꾼 동작
  const opened = { req: false, opt: false, common: false };
  const nOpt = () => OPT_IDS.filter(id => st.opt[id]).length;

  const I = C.intro, K = C.screen;
  const hero = h('img', { class: 'cs-hero', src: I.hero, alt: '', onerror: e => e.target.remove() });
  const head = h('header', { class: 'cs-intro' },
    h('p', { class: 'cs-brand', text: I.brand }),
    I.tagline ? h('p', { class: 'cs-tag', text: I.tagline }) : null,
    h('h1', { text: I.title }),
    hero,
    h('ol', { class: 'cs-steps' }, I.steps.map(t => h('li', { text: t }))),
    // 참여 안내(cheer)와 유의 사항(note)을 한 상자에
    h('div', { class: 'cs-info' },
      h('b', { text: K.cheerTitle }), h('p', { text: K.cheer }),
      h('p', { class: 'cs-info-note', text: I.note + ' ' + SECURE_NOTE })));

  const box = (cls) => h('span', { class: 'cs-box ' + (cls || ''), 'aria-hidden': 'true' });
  const allBtn = h('button', { type: 'button', class: 'cs-row cs-all', role: 'checkbox' },
    box(), h('span', { class: 'cs-txt' }, h('b', { text: K.all }), h('small', { text: K.allSub })));
  const reqBtn = h('button', { type: 'button', class: 'cs-row', role: 'checkbox' }, box(), h('span', { class: 'cs-txt' }, h('b', { text: K.reqLabel })));
  const optBtn = h('button', { type: 'button', class: 'cs-row', role: 'checkbox' }, box(),
    h('span', { class: 'cs-txt' }, h('b', { text: K.optLabel }), h('small', { class: 'cs-count' })));
  const view = (label, fn) => h('button', { type: 'button', class: 'cs-view', 'aria-label': label + ' 상세보기', onclick: fn }, '보기');
  const go = h('button', { type: 'button', class: 'btn big cs-go', disabled: true }, K.button);
  const msg = h('p', { class: 'err big', role: 'alert' });

  function paint() {
    const n = nOpt(), all = st.req && n === OPT_IDS.length;
    const set = (b, on, mixed) => { b.setAttribute('aria-checked', mixed ? 'mixed' : String(on)); b.classList.toggle('on', on); b.classList.toggle('mixed', !!mixed); };
    set(allBtn, all, !all && (st.req || n > 0));
    set(reqBtn, st.req);
    set(optBtn, n === OPT_IDS.length, n > 0 && n < OPT_IDS.length);
    optBtn.querySelector('.cs-count').textContent = n === 0 ? `선택 0/${OPT_IDS.length}`
      : n < OPT_IDS.length ? `일부 동의 ${n}/${OPT_IDS.length} · ` + C.opt.items.filter(i => st.opt[i.id]).map(i => i.short).join(', ')
      : `모두 동의 ${n}/${OPT_IDS.length}`;
    go.disabled = !st.req;
    sheetSync();
  }
  allBtn.addEventListener('click', () => {
    const v = !(st.req && nOpt() === OPT_IDS.length);
    st.req = v; how.req = 'all_agree';
    for (const id of OPT_IDS) { st.opt[id] = v; how.opt[id] = 'all_agree'; }
    paint();
  });
  reqBtn.addEventListener('click', () => { st.req = !st.req; how.req = 'required_group'; paint(); });
  optBtn.addEventListener('click', () => {
    const v = nOpt() !== OPT_IDS.length;
    for (const id of OPT_IDS) { st.opt[id] = v; how.opt[id] = 'optional_group'; }
    paint();
  });

  // 상세보기 시트
  let sheetSync = () => {};
  function sheet(kind) {
    opened[kind] = true;
    const body = h('div', { class: 'sh-body' });
    const blocks = (arr) => arr.map(b => h('section', { class: 'sh-sec' }, h('h3', { text: b.h }),
      (b.p || []).map(t => h('p', { text: t })),
      b.dl ? h('dl', {}, b.dl.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])) : null,
      b.strong ? h('p', { class: 'sh-strong', text: b.strong }) : null));
    let title, foot;
    const close = () => { sheetSync = () => {}; wrap.remove(); document.body.classList.remove('sheet-open'); paint(); (kind === 'req' ? reqBtn : kind === 'opt' ? optBtn : app).focus?.(); };
    if (kind === 'req') {
      title = C.req.title;
      body.append(...blocks(C.req.blocks));
      const b = h('button', { type: 'button', class: 'btn big', onclick: () => { st.req = true; how.req = 'required_group'; close(); } }, '동의하고 닫기');
      foot = [h('button', { type: 'button', class: 'btn ghost', onclick: close }, '닫기'), b];
    } else if (kind === 'opt') {
      title = C.opt.title;
      body.append(h('p', { class: 'sh-lead', text: C.opt.lead }));
      const checks = [];
      for (const it of C.opt.items) {
        const cb = h('button', { type: 'button', class: 'cs-row cs-item', role: 'checkbox' }, box(), h('span', { class: 'cs-txt' }, h('b', { text: it.check })));
        cb.addEventListener('click', () => { st.opt[it.id] = !st.opt[it.id]; how.opt[it.id] = 'individual'; paint(); });
        checks.push([it.id, cb]);
        body.append(...blocks([it]), cb);
      }
      body.append(...blocks(C.common.blocks.slice(0, 1)));
      sheetSync = () => checks.forEach(([id, cb]) => { cb.setAttribute('aria-checked', String(st.opt[id])); cb.classList.toggle('on', st.opt[id]); });
      foot = [h('button', { type: 'button', class: 'btn big', onclick: close }, '확인')];
    } else {
      title = C.common.title;
      body.append(...blocks(C.common.blocks), contactBlock());
      foot = [h('button', { type: 'button', class: 'btn big', onclick: close }, '확인')];
    }
    const wrap = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('div', { class: 'sh-panel' },
        h('div', { class: 'sh-head' }, h('h2', { text: title, tabindex: '-1' }), h('button', { type: 'button', class: 'sh-x', 'aria-label': '닫기', onclick: close })),
        body, h('div', { class: 'sh-foot' }, foot)));
    wrap.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });
    document.body.append(wrap); document.body.classList.add('sheet-open');
    wrap.querySelector('h2').focus();
    paint();
  }
  function contactBlock() {
    const v = x => x || '추후 안내 예정';
    return h('section', { class: 'sh-sec' }, h('h3', { text: C.common.contactTitle }),
      h('dl', {}, h('dt', { text: '담당부서' }), h('dd', { text: v(C.CONTACT.dept) }), h('dt', { text: '전화' }), h('dd', { text: v(C.CONTACT.phone) }),
        h('dt', { text: '이메일' }), h('dd', { text: v(C.CONTACT.email) }), h('dt', { text: '철회 신청 경로' }), h('dd', { text: v(C.CONTACT.withdraw) })));
  }

  go.addEventListener('click', async () => {
    if (!st.req) return;
    go.disabled = true;
    try {
      const texts = consentTexts(), hash = {};
      for (const [k, t] of Object.entries(texts)) hash[k] = await sha256hex(t);
      const now = new Date();
      const rec = {
        version: C.version, confirmed_at_client: now.toISOString(),
        tz: (Intl.DateTimeFormat().resolvedOptions().timeZone || ''), tz_offset_min: -now.getTimezoneOffset(),
        channel: 'qr_mobile_web', detail_opened: opened,
        items: [
          { id: 'svc_sample_analysis', agreed: true, action: how.req, derived_from: 'required_group', text_sha256: hash.req },
          { id: 'svc_privacy', agreed: true, action: how.req, derived_from: 'required_group', text_sha256: hash.req },
          ...C.opt.items.map(it => ({ id: it.id, agreed: st.opt[it.id], action: how.opt[it.id] || 'not_selected', derived_from: null, text_sha256: hash[it.id] })),
        ],
        common_sha256: hash.common,
      };
      onDone(rec);
    } catch (e) { msg.textContent = '동의 내용을 저장하지 못했습니다. 새로고침한 뒤 다시 시도해 주세요.'; go.disabled = false; }
  });

  app.replaceChildren(head,
    h('section', { class: 'cs-box-wrap' },
      h('h2', { class: 'sectitle', text: K.heading }),
      h('div', { class: 'cs-list' }, allBtn,
        h('div', { class: 'cs-line' }, reqBtn, view(K.reqLabel, () => sheet('req'))),
        h('div', { class: 'cs-line' }, optBtn, view(K.optLabel, () => sheet('opt'))))),
    h('p', { class: 'cs-fine', text: K.optNote }),
    h('p', { class: 'cs-fine', text: K.closing }),
    msg,
    h('div', { class: 'nav' }, go),
    h('p', { class: 'cs-foot' }, h('button', { type: 'button', class: 'linkbtn', onclick: () => sheet('common') }, K.footer + ' 보기'), h('br'), K.copyright));
  paint();
  window.scrollTo({ top: 0 });
}

function fail(msg) { app.replaceChildren(h('div', { class: 'done' }, h('h1', { text: '설문을 열 수 없습니다' }), h('p', { text: msg }))); stepLabel.textContent = ''; }

(async () => {
  if (!/^[A-Z0-9]+([-_][A-Z0-9]+)*$/.test(CODE) || !/^[0-9a-f]{10}$/.test(KEY))
    return fail('QR 코드 주소가 올바르지 않습니다. 안내서의 QR 코드를 휴대폰 카메라로 다시 찍어 주세요.');
  if (!window.crypto || !crypto.subtle) return fail('이 브라우저에서는 설문을 안전하게 보낼 수 없습니다. 최신 크롬·사파리·삼성 인터넷으로 열어 주세요.');
  let st;
  try { st = await callEndpoint('GET'); } catch (e) { return fail('인터넷 연결을 확인한 뒤 새로고침해 주세요.'); }
  if (!st.ok) return fail(ERR_TEXT[st.error] || '설문을 열 수 없습니다. 안내서의 연구진 연락처로 문의해 주세요.');
  const data = {
    dog_id: CODE, forms: CFG.FORMS, ctx: { first: true },
    prefill: { B: { B_barcode: CODE } }, locked: ['B_barcode'],
    schema: window.SURVEY_SCHEMA,
  };
  if (st.submitted > 0) {
    const go = await confirmResubmit(st);
    if (!go) return fail('이미 제출된 설문입니다. 수정이 필요하면 안내서의 연구진 연락처로 문의해 주세요.');
  }
  S = data;
  for (const f of S.forms) vals[f] = Object.assign({}, (S.prefill || {})[f] || {});
  const d = loadDraft();
  steps = [];
  for (const f of S.forms) for (const sec of S.schema.forms[f].sections) steps.push({ form: f, sec });
  steps.push({ done: true });
  if (d) {
    for (const f of S.forms) vals[f] = Object.assign({}, d.vals[f] || {}, (S.prefill || {})[f] || {});
    cur = Math.min(d.cur || 0, steps.length - 1);
  }
  document.getElementById('dog-id').replaceChildren(h('small', { text: '검체 코드' }), h('b', { text: S.dog_id }));
  if (d && d.consent && d.consent.version === C.version) { CONSENT_REC = d.consent; render(); }
  else renderConsent(rec => { CONSENT_REC = rec; cur = 0; saveDraft(); render(); });
})();
}
