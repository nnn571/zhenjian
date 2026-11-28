'use strict';
// 帧间工作台前端（v2.1 界面）。接口与 v2.0 相同，只改展示。
const $ = id => document.getElementById(id);
const token = document.querySelector('meta[name="workbench-token"]').content;

let state, selected = 'S03', runId = null, busy = false, selectedText = '', latestRun = null;

const FIELD_KEYS = ['title', 'script', 'image_prompt', 'video_prompt'];
const TEXT_FIELDS = ['script', 'image_prompt', 'video_prompt'];
const fieldNames = {title: '标题', script: '剧本', image_prompt: '生图提示词', video_prompt: '视频提示词'};
const fieldHints = {script: '', image_prompt: '镜头起点', video_prompt: '镜头里的变化'};
const statusNames = {running: '运行中', draft: '待确认', answered: '已回复', error: '失败', committed: '已采用'};

// ---------- 小工具 ----------
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => $('toast').hidden = true, 4500);
}
async function api(path, body) {
  const r = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'Content-Type': 'application/json', 'X-Workbench-Token': token},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || '请求失败');
  return data;
}
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], {type: 'text/plain;charset=utf-8'}));
  const a = el('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const chars = s => Array.from(s || '').length;
const draftNo = v => '第 ' + v + ' 稿';

// 字符级差异（最长公共子序列）。文本过长时退化为整段替换。
function diff(a, b) {
  const x = Array.from(a || ''), y = Array.from(b || '');
  if (x.length * y.length > 1500000) return [{t: 'del', s: a}, {t: 'ins', s: b}];
  const n = x.length, m = y.length, w = m + 1;
  const L = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const out = [], push = (t, c) => { const last = out[out.length - 1]; if (last && last.t === t) last.s += c; else out.push({t, s: c}); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { push('eq', x[i]); i++; j++; }
    else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) push('del', x[i++]);
    else push('ins', y[j++]);
  }
  while (i < n) push('del', x[i++]);
  while (j < m) push('ins', y[j++]);
  return out;
}
function diffNode(before, after) {
  const p = el('p', undefined, 'rev-text');
  for (const seg of diff(before, after)) p.append(seg.t === 'eq' ? document.createTextNode(seg.s) : el(seg.t, seg.s));
  return p;
}

// ---------- 字段锁定（v2.0） ----------
const lockBoxes = () => Array.from(document.querySelectorAll('#field-locks input'));
function allowedFields() { return lockBoxes().filter(b => b.checked).map(b => b.value); }
function lockedFields() { const a = allowedFields(); return FIELD_KEYS.filter(k => !a.includes(k)); }
function syncLocks(reset) {
  const mode = $('mode').value;
  const forced = {image: ['image_prompt'], video: ['video_prompt'], storyboard: FIELD_KEYS}[mode];
  for (const b of lockBoxes()) {
    if (forced) { b.checked = forced.includes(b.value); b.disabled = true; continue; }
    if (reset) b.checked = true;
    const scriptRequired = mode === 'script' && b.value === 'script';
    if (scriptRequired) b.checked = true;
    b.disabled = busy || scriptRequired;
  }
  const locked = lockedFields();
  let hint = '';
  if (!allowedFields().length) hint = '至少留一项可以改。';
  else if (mode === 'image' || mode === 'video') hint = '只改' + fieldNames[forced[0]] + '，其余内容自动锁定。';
  else if (locked.length && mode !== 'storyboard') hint = locked.map(k => fieldNames[k]).join('、') + '已锁定。助手如果改动，程序会退回让它重写。';
  $('lock-hint').textContent = hint;
  if (state) renderSheet();
}
function setLocks(fields) {
  if (!Array.isArray(fields)) return;
  for (const b of lockBoxes()) b.checked = fields.includes(b.value);
  syncLocks(false);
}

// ---------- 渲染 ----------
async function load() { state = await api('state'); render(); }

function pendingChange(id) {
  if (latestRun?.status !== 'draft') return null;
  return latestRun.draft.changes.find(s => s.id === id) || null;
}

function render() {
  const p = state.project;
  if (!p.shots.some(s => s.id === selected)) selected = p.shots[0]?.id || '';
  $('project-title').textContent = p.title;
  $('version').textContent = draftNo(p.version);
  $('constraints').textContent = p.constraints || '还没有写。';
  $('source').textContent = p.source;
  $('connection-state').textContent = state.configured ? '已连接' : '未连接';
  $('connection-state').classList.toggle('on', state.configured);
  $('connect-notice').hidden = state.configured;
  $('model').value = state.model;

  $('shots').replaceChildren();
  for (const s of p.shots) {
    const b = el('button', undefined, 'shot' + (s.id === selected ? ' active' : ''));
    b.setAttribute('aria-current', s.id === selected ? 'true' : 'false');
    const changed = pendingChange(s.id);
    const mark = el('span', changed ? '*' : '', 'mark');
    if (changed) mark.title = '修订稿里改了这个镜头';
    b.append(mark, el('span', s.id, 'code'), el('span', s.title, 'name'));
    b.onclick = () => { selected = s.id; render(); };
    $('shots').append(b);
  }

  const keepScope = $('scope').value;
  $('scope').replaceChildren();
  for (const s of p.shots) { const o = el('option', s.id + '  ' + s.title); o.value = s.id; $('scope').append(o); }
  const all = el('option', '全部镜头'); all.value = 'all'; $('scope').append(all);
  $('scope').value = busy && keepScope ? keepScope : (selected || 'all');

  renderSheet();

  $('history-list').replaceChildren();
  if (!p.history.length) $('history-list').append(el('p', '还没有在工作台里保存过。信件案例来自已有项目。', 'fine'));
  for (const h of p.history.slice().reverse()) {
    const row = el('div', undefined, 'history-item');
    row.append(el('b', draftNo(h.version)), el('span', h.time), el('p', h.summary));
    $('history-list').append(row);
  }
}

function renderSheet() {
  const s = state.project.shots.find(x => x.id === selected);
  const locked = $('mode').value === 'storyboard' ? [] : lockedFields();
  const change = s ? pendingChange(s.id) : null;
  $('shot-id').textContent = s ? s.id : '';
  $('shot-title').textContent = s ? s.title : '还没有镜头';
  $('title-stamp').hidden = !s || !locked.includes('title');
  const body = $('shot-content');
  body.replaceChildren();
  if (!s) {
    body.append(el('p', '在右侧选择“从原稿规划分镜”，说说想要的风格，生成后先看修订稿，满意再采用。', 'empty-sheet'));
    return;
  }
  for (const k of TEXT_FIELDS) {
    const sec = el('section', undefined, 'field' + (locked.includes(k) ? ' locked' : ''));
    const head = el('div', undefined, 'field-head');
    head.append(el('h3', fieldNames[k], 'field-name'));
    head.append(el('span', (fieldHints[k] ? fieldHints[k] + '，' : '') + chars(s[k]) + ' 字', 'field-meta'));
    if (locked.includes(k)) head.append(el('span', '已锁定', 'stamp'));
    const copy = el('button', '复制', 'link');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(s[k]); toast('已复制' + fieldNames[k]); }
      catch { toast('浏览器不允许复制，请选中文字手动复制。'); }
    };
    head.append(copy);
    sec.append(head, el('p', s[k], 'field-text'));
    if (change && change[k] !== s[k]) { const g = el('span', '*', 'gutter'); g.title = '修订稿里改了这一段'; sec.prepend(g); }
    body.append(sec);
  }
}

function setBusy(value) {
  busy = value;
  ['send', 'new-project', 'commit', 'discard', 'fresh', 'mode', 'scope', 'example'].forEach(id => $(id).disabled = value);
  $('send').textContent = value ? '正在生成…' : '生成修订稿';
  syncLocks(false);
}

function addMessage(who, text) {
  const m = el('div', undefined, 'msg' + (who === 'user' ? ' user' : ''));
  m.append(el('b', who === 'user' ? '你' : '助手'), document.createTextNode(text));
  $('chat').append(m); $('chat').scrollTop = $('chat').scrollHeight;
}

function showRun(run) {
  latestRun = run;
  $('run-status').textContent = statusNames[run.status] || run.status;
  $('events').replaceChildren();
  for (const e of run.events) { const li = el('li'); li.append(el('b', e.time + '  ' + e.title), el('span', e.detail)); $('events').append(li); }
  if (run.status === 'draft') renderDraft(run);
  if (run.status === 'error') { $('draft').className = 'draft-error'; $('draft').textContent = run.error + ' 正式稿没有变化。'; $('draft-actions').hidden = true; }
  if (run.status === 'answered') { $('draft').className = 'draft-empty'; $('draft').textContent = '助手这次没有交修订稿，回复见上方对话。正式稿没有变化。'; $('draft-actions').hidden = true; }
  if (state) render();
}

function renderDraft(run) {
  const d = run.draft, draft = $('draft');
  draft.className = ''; draft.replaceChildren();
  const page = el('div', undefined, 'rev-page');
  page.append(el('p', '蓝色修订页，基于' + draftNo(run.base_version) + '，等你确认', 'rev-label'));
  page.append(el('p', d.summary, 'rev-summary'));

  const locked = d.locked_fields || [];
  for (const change of d.changes) {
    const old = run.base_shots.find(s => s.id === change.id);
    const shot = el('div', undefined, 'rev-shot');
    shot.append(el('h3', change.id + '  ' + change.title + (old ? '' : '（新增镜头）')));
    const kept = [];
    for (const k of FIELD_KEYS) {
      if (old && old[k] === change[k]) { kept.push(k); continue; }
      const f = el('div', undefined, 'rev-field');
      f.append(el('p', fieldNames[k], 'rev-field-name'), old ? diffNode(old[k], change[k]) : el('p', change[k], 'rev-text'));
      shot.append(f);
    }
    if (kept.length) {
      const row = el('p', undefined, 'rev-kept');
      row.append(document.createTextNode('未改动：' + kept.map(k => fieldNames[k]).join('、')));
      if (kept.some(k => locked.includes(k))) row.append(el('span', '已锁定', 'stamp'));
      shot.append(row);
    }
    page.append(shot);
  }

  const prog = el('div', undefined, 'rev-section');
  prog.append(el('h4', '程序已核对'));
  prog.append(el('p', d.unchanged.length ? d.unchanged.join('、') + ' 逐字没变。' : '这次没有保持不变的镜头。'));
  if (locked.length) prog.append(el('p', '锁定的' + locked.map(k => fieldNames[k]).join('、') + '在所有改动镜头里逐字没变。'));
  page.append(prog);

  const merged = new Map(run.base_shots.map(s => [s.id, s]));
  for (const s of d.changes) merged.set(s.id, s);
  const corpus = [state.project.constraints, ...Array.from(merged.values()).flatMap(s => [s.script, s.image_prompt, s.video_prompt])].join('\n');
  const self = el('div', undefined, 'rev-section');
  self.append(el('h4', '助手自检（需要你复核）'));
  for (const c of d.checks) {
    const quoted = Array.from(c.evidence.matchAll(/[「“]([^」”]+)[」”]/g), m => m[1]);
    const missing = quoted.filter(q => !corpus.includes(q));
    const exact = corpus.includes(c.evidence);
    const warn = missing.length > 0 || (!quoted.length && !exact) || c.result !== 'pass';
    const line = el('p', (warn ? '△ ' : '✓ ') + c.item + '：' + c.evidence, 'check' + (warn ? ' warning' : ''));
    if (missing.length) line.append(el('small', '稿件里找不到这些引文，不能当作通过依据：' + missing.join('；')));
    else if (!quoted.length && !exact) line.append(el('small', '这不是能逐字核对的原文，请自己看一下。'));
    self.append(line);
  }
  page.append(self);
  draft.append(page);
  $('draft-actions').hidden = false;
}

async function poll(id) {
  try {
    const run = await api('run/' + id);
    showRun(run);
    if (run.status === 'running') { setTimeout(() => poll(id), 1200); return; }
    setBusy(false);
    if (run.reply) addMessage('assistant', run.reply);
    if (run.status === 'draft') {
      const panel = document.querySelector('.assistant'), smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (panel.scrollHeight > panel.clientHeight + 1 && getComputedStyle(panel).position === 'sticky')
        panel.scrollTo({top: $('draft').offsetTop - panel.offsetTop - 60, behavior: smooth ? 'smooth' : 'auto'});
      else $('draft').scrollIntoView({block: 'start', behavior: smooth ? 'smooth' : 'auto'});
    }
    if (run.status === 'error') toast(run.error);
  } catch (e) { setBusy(false); toast(e.message + '。可以刷新后重新连接。'); }
}

function resetDraft() {
  runId = null; latestRun = null; sessionStorage.removeItem('workbench-run');
  $('draft').className = 'draft-empty'; $('draft').textContent = '还没有修订稿。正式稿不会被自动替换。';
  $('draft-actions').hidden = true; $('chat').replaceChildren();
  $('run-status').textContent = '尚未运行'; $('events').replaceChildren();
  if (state) render();
}

// ---------- 事件 ----------
$('send').onclick = async () => {
  if (busy) return;
  const request = $('request').value.trim();
  if (!request) return toast('先写下你想怎么改。');
  if (!state.configured) { $('config-dialog').showModal(); return; }
  if (!allowedFields().length) return toast('至少留一项可以改。');
  try {
    const allowed_fields = allowedFields();
    setBusy(true); $('draft-actions').hidden = true;
    const result = await api('run', {request, mode: $('mode').value, scope: $('scope').value, allowed_fields, previous_run: runId});
    runId = result.id; sessionStorage.setItem('workbench-run', runId);
    addMessage('user', request); $('request').value = ''; $('trace').open = true;
    $('draft').className = 'draft-running'; $('draft').textContent = '助手正在读稿件和写作方法，进度见下方运行记录。';
    poll(runId);
  } catch (e) { setBusy(false); toast(e.message); if (latestRun?.status === 'draft') renderDraft(latestRun); }
};
$('commit').onclick = async () => {
  try {
    const result = await api('commit', {id: runId});
    state.project = result.project; resetDraft();
    toast('已采用，存为' + draftNo(state.project.version) + '。');
  } catch (e) { toast(e.message); }
};
$('discard').onclick = () => { resetDraft(); toast('已放弃修订稿，正式稿没有变化。'); };
$('fresh').onclick = resetDraft;
$('example').onclick = () => {
  if (busy) return;
  $('mode').value = 'linked';
  if (state.project.shots.some(s => s.id === 'S03')) { selected = 'S03'; render(); }
  $('scope').value = selected || 'all';
  setLocks(['script', 'video_prompt']);
  $('request').value = '只修改S03：女孩抬头望向窗边之后，再安静停留片刻。保留抬头前的停顿、双手和信封原位、信封未拆。同步受影响的剧本和视频提示词；生图仍描述低头捧信的起点，不要改动。S01、S02不动，不增加其他动作或窗外事件。';
  toast('已填入示例，并锁定标题和生图提示词。');
};
$('mode').onchange = () => syncLocks(true);
lockBoxes().forEach(b => b.onchange = () => syncLocks(false));

$('config-open').onclick = () => $('config-dialog').showModal();
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => $(b.dataset.close).close());
$('config-form').onsubmit = async e => {
  e.preventDefault();
  try { await api('config', {key: $('api-key').value, model: $('model').value}); $('api-key').value = ''; $('config-dialog').close(); await load(); toast('连接已保存，第一次生成时会验证密钥。'); }
  catch (err) { toast(err.message); }
};
$('clear-key').onclick = async () => {
  try { await api('config', {clear: true, model: $('model').value}); $('api-key').value = ''; await load(); toast('已清除内存里的密钥。'); }
  catch (e) { toast(e.message); }
};
$('new-project').onclick = () => $('project-dialog').showModal();
$('project-form').onsubmit = async e => {
  e.preventDefault();
  try {
    const r = await api('project', {title: $('new-title').value, source: $('new-source').value, constraints: $('new-constraints').value});
    state.project = r.project; selected = ''; resetDraft();
    $('mode').value = 'storyboard'; syncLocks(true); render(); $('scope').value = 'all';
    $('request').value = '请把原稿规划为3个连续镜头，给出各镜头剧本、生图起点提示词和视频提示词。保留全部锁定项。';
    $('project-dialog').close(); toast('项目已创建，点“生成修订稿”开始规划。');
  } catch (err) { toast(err.message); }
};
$('export').onclick = () => {
  const p = state.project;
  let text = '# ' + p.title + '\n\n' + draftNo(p.version) + '\n\n## 原稿\n' + p.source + '\n\n## 不能改变的设定\n' + p.constraints;
  for (const s of p.shots) text += '\n\n## ' + s.id + ' ' + s.title + '\n\n### 剧本\n' + s.script + '\n\n### 生图提示词\n' + s.image_prompt + '\n\n### 视频提示词\n' + s.video_prompt;
  download(p.title + '-第' + p.version + '稿.txt', text);
  toast('已导出正式稿，修订稿不会混进去。');
};

document.addEventListener('selectionchange', () => {
  const sel = window.getSelection(), node = sel?.anchorNode;
  if (sel && !sel.isCollapsed && node && $('shot-content').contains(node) && $('shot-content').contains(sel.focusNode)) {
    selectedText = sel.toString(); $('selection-tools').hidden = false;
  } else if (!document.activeElement?.closest('#selection-tools')) $('selection-tools').hidden = true;
});
document.querySelectorAll('[data-selection]').forEach(b => {
  b.onpointerdown = e => e.preventDefault();
  b.onclick = () => {
    $('mode').value = b.dataset.selection; syncLocks(true); $('scope').value = selected;
    $('request').value = '请优化 ' + selected + ' 中这段文字，保留原意；其余内容尽量不变：\n「' + selectedText + '」\n修改目标：';
    $('request').focus();
  };
});

let preferencesRevision = 0;
$('preferences-open').onclick = async () => {
  try {
    const v = await api('preferences'); preferencesRevision = v.revision; $('preferences-text').value = v.text;
    $('preferences-status').textContent = v.text ? '已保存在本机，第 ' + v.revision + ' 版。' : '还没有保存偏好，助手不会套用默认风格。';
    $('preferences-dialog').showModal();
  } catch (e) { toast(e.message); }
};
async function updatePreferences(text) {
  try {
    const v = await api('preferences', {text, revision: preferencesRevision}); preferencesRevision = v.revision; resetDraft();
    $('preferences-text').value = v.text;
    $('preferences-status').textContent = v.text ? '已保存，重启后仍在。' : '已删除全部偏好，之后不再加载。';
    toast(v.text ? '偏好已保存，下次生成生效。' : '偏好已删除，下次生成不再加载。');
  } catch (e) { toast(e.message); }
}
$('preferences-form').onsubmit = e => { e.preventDefault(); updatePreferences($('preferences-text').value); };
$('preferences-delete').onclick = () => updatePreferences('');

// ---------- 启动 ----------
load().then(async () => {
  syncLocks(true);
  const saved = sessionStorage.getItem('workbench-run');
  if (!saved) return;
  try {
    const run = await api('run/' + saved);
    if (['draft', 'running', 'answered'].includes(run.status) && run.base_version === state.project.version) {
      runId = saved; $('mode').value = run.mode; setLocks(run.allowed_fields); $('scope').value = run.scope;
      $('trace').open = true; setBusy(run.status === 'running'); poll(saved);
    } else sessionStorage.removeItem('workbench-run');
  } catch { sessionStorage.removeItem('workbench-run'); }
}).catch(e => toast('读取项目失败：' + e.message));
