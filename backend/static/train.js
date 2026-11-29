// ===== 全局状态 =====
const API = '/api/agent';
// 定向测验：/train?case=12 可指定病案（不传则按难度随机抽取）
const presetCaseId = Number(new URLSearchParams(location.search).get('case')) || null;
let sessionId = null;
let sessionToken = null;
let selectedDiff = '';
let sessionActive = false;
let currentCaseId = null;   // 本次会话的病案，用于"换个难度重练这题"
let progress = {};

// ===== 网络请求封装 =====
// 模型回复慢是常态（一次 20-60 秒），但网络挂起不能无限等。
// 超时统一在这里处理，各调用点不需要各写一遍 AbortController。
const API_TIMEOUT_MS = 180000;

async function apiFetch(url, options = {}, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error('请求超时，请检查网络后重试');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ===== 全局错误兜底 =====
// 页面级异常只弹一条提示，不要让界面卡在半截没有任何反馈
function reportClientError(message) {
  if (window.__clientErrorShown) return;   // 同一个错误只提示一次
  window.__clientErrorShown = true;
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);' +
    'background:#fdf3e7;border:1px solid #d9c4a7;color:#5c3d2e;padding:10px 16px;' +
    'border-radius:8px;font-size:13px;z-index:9999;box-shadow:0 2px 8px rgba(0,0,0,.08)';
  box.textContent = message;
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 6000);
}

window.addEventListener('error', (e) => {
  console.error('页面异常', e.error || e.message);
  reportClientError('页面出现异常，可刷新后重试');
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('未处理的异步异常', e.reason);
  const msg = (e.reason && e.reason.message) ? e.reason.message : '操作失败，请重试';
  reportClientError(msg);
});

// ===== 难度选择 =====
// ===== 学员身份与会话恢复（P2-7） =====
const LS_STUDENT = 'jingui_student_id';
const LS_SESSION = 'jingui_active_session';
let pendingResume = null;
let lastGuidanceStage = null;

function currentStudentId() {
  const el = document.getElementById('studentId');
  return ((el && el.value.trim()) || localStorage.getItem(LS_STUDENT) || '');
}

function rememberStudentId() {
  const el = document.getElementById('studentId');
  const v = el ? el.value.trim() : '';
  if (v) localStorage.setItem(LS_STUDENT, v);
}

function saveActiveSession() {
  try {
    localStorage.setItem(LS_SESSION, JSON.stringify({
      sessionId, sessionToken,
      difficulty: selectedDiff,
      studentId: currentStudentId() || 'anonymous',
      startedAt: Date.now()
    }));
  } catch (e) { /* 隐私模式下 localStorage 不可用时忽略 */ }
}

function clearActiveSession() {
  try { localStorage.removeItem(LS_SESSION); } catch (e) {}
  pendingResume = null;
  const sec = document.getElementById('resumeSection');
  if (sec) sec.style.display = 'none';
}

function loadActiveSession() {
  try { return JSON.parse(localStorage.getItem(LS_SESSION) || 'null'); } catch (e) { return null; }
}

async function fetchSessionDetail(id, token) {
  return fetch(`${API}/session/${id}`, { headers: { 'X-Session-Token': token } });
}

// 页面加载时检查是否有可恢复的会话
async function checkResume() {
  const saved = loadActiveSession();
  if (!saved || !saved.sessionId || !saved.sessionToken) { clearActiveSession(); return; }
  try {
    const resp = await fetchSessionDetail(saved.sessionId, saved.sessionToken);
    if (!resp.ok) { clearActiveSession(); return; }
    const data = await resp.json();
    if (data.status !== 'active') { clearActiveSession(); return; }
    const turns = (data.messages || []).filter(m => m.role === 'student').length;
    document.getElementById('resumeInfo').textContent =
      `难度：${data.difficulty_level} · 已进行 ${turns} 轮问诊`;
    document.getElementById('resumeSection').style.display = 'block';
    pendingResume = saved;
  } catch (e) { /* 网络异常时不阻塞新训练 */ }
}

async function resumeSession() {
  const saved = pendingResume || loadActiveSession();
  if (!saved) return;
  const resp = await fetchSessionDetail(saved.sessionId, saved.sessionToken);
  if (!resp.ok) {
    alert('该会话已结束或凭据失效，请重新开始训练');
    clearActiveSession();
    return;
  }
  const data = await resp.json();
  sessionId = saved.sessionId;
  sessionToken = saved.sessionToken;
  selectedDiff = data.difficulty_level;
  sessionActive = true;

  document.getElementById('welcomeScreen').style.display = 'none';
  document.getElementById('sessionInfo').style.display = 'block';
  document.getElementById('progressSection').style.display = 'block';
  document.getElementById('endSection').style.display = 'block';
  document.getElementById('infoLevel').textContent = data.difficulty_level;
  document.getElementById('infoCase').textContent = '训练结束后揭晓';
  document.getElementById('infoStatus').textContent = '训练中';
  document.getElementById('msgInput').disabled = false;
  document.getElementById('sendBtn').disabled = false;

  const box = document.getElementById('chatMessages');
  box.innerHTML = '';
  (data.messages || []).forEach(m => {
    if (m.role === 'student') addMessage('student', m.content, m.message_type);
    else if (m.role === 'agent') addMessage('agent', m.content, m.message_type);
    else addMessage('system', m.content, m.message_type);
  });
  document.getElementById('resumeSection').style.display = 'none';
  lastGuidanceStage = null;
  addSystemHint('已恢复上次训练，可继续问诊或分析');
  document.getElementById('msgInput').focus();
}

function discardSession() {
  clearActiveSession();
  const sec = document.getElementById('resumeSection');
  if (sec) sec.style.display = 'none';
}

window.addEventListener('DOMContentLoaded', () => {
  const savedStudent = localStorage.getItem(LS_STUDENT);
  const el = document.getElementById('studentId');
  if (savedStudent && el) el.value = savedStudent;
  if (presetCaseId) {
    const sidebar = document.querySelector('.sidebar');
    const tip = document.createElement('div');
    tip.className = 'section';
    tip.innerHTML = '<div class="stud-hint" style="color:#8b5a2b">已指定病案 #' +
      presetCaseId + '，选择难度后开始训练</div>';
    sidebar.insertBefore(tip, sidebar.querySelector('.section'));
  }
  checkResume();
});
function selectDiff(level) {
  selectedDiff = level;
  document.querySelectorAll('.diff-btn').forEach(b => b.classList.toggle('selected', b.dataset.level === level));
  document.getElementById('startBtn').disabled = false;
}

// ===== 开始训练 =====
async function startSession() {
  if (!selectedDiff) return;
  document.getElementById('startBtn').disabled = true;
  document.getElementById('startBtn').textContent = '创建中…';
  
  try {
    const resp = await apiFetch(`${API}/session/start`, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify(Object.assign(
        { difficulty_level: selectedDiff, student_id: currentStudentId() || 'anonymous' },
        (currentCaseId || presetCaseId) ? { case_id: currentCaseId || presetCaseId } : {}
      ))
    });
    if (!resp.ok) throw new Error((await resp.json()).detail || '创建失败');
    
    const data = await resp.json();
    sessionId = data.session_id;
    currentCaseId = data.case_id || currentCaseId;
    sessionToken = data.session_token;
    sessionActive = true;
    rememberStudentId();
    saveActiveSession();
    
    // 更新UI
    document.getElementById('welcomeScreen').style.display = 'none';
    document.getElementById('sessionInfo').style.display = 'block';
    document.getElementById('progressSection').style.display = 'block';
    document.getElementById('endSection').style.display = 'block';
    document.getElementById('infoLevel').textContent = data.difficulty_level;
    document.getElementById('infoCase').textContent = '训练结束后揭晓';
    document.getElementById('infoStatus').textContent = '训练中';
    document.getElementById('msgInput').disabled = false;
    document.getElementById('sendBtn').disabled = false;
    document.getElementById('msgInput').focus();
    
    // 显示开场白
    addMessage('agent', data.agent_message, 'question');
    updateProgress({辨病:false, 平脉:false, 析证:false, 定治:false});
    lastGuidanceStage = null;
    updateGuidance(data.guidance);
    
  } catch(e) {
    alert('启动训练失败: ' + e.message);
    document.getElementById('startBtn').disabled = false;
    document.getElementById('startBtn').textContent = '开始训练';
  }
}

// ===== 发送消息 =====
async function sendMessage() {
  if (!sessionActive) return;
  const input = document.getElementById('msgInput');
  const content = input.value.trim();
  if (!content) return;
  
  input.value = '';
  input.disabled = true;
  document.getElementById('sendBtn').disabled = true;
  
  addMessage('student', content);
  showLoading();
  
  try {
    const resp = await apiFetch(`${API}/session/${sessionId}/message`, {
      method:'POST',
      headers:{'Content-Type':'application/json', 'X-Session-Token': sessionToken || ''},
      body: JSON.stringify({ content })
    });
    if (!resp.ok) throw new Error((await resp.json()).detail || '发送失败');
    
    const data = await resp.json();
    removeLoading();
    addMessage('agent', data.agent_message, data.message_type);
    if (data.progress) {
      updateProgress(data.progress);
      if (data.progress.guidance) updateGuidance(data.progress.guidance);
    }
    
    if (data.session_status === 'completed') {
      sessionActive = false;
      const guide = data.progress && data.progress.guidance;
      const allDone = !!guide && guide.stage === 'done';
      addMessage('system', allDone
        ? '四个阶段都走完了，建议点击左侧「结束训练 & 查看评价」获取报告。'
        : '本次训练已到轮次上限，建议点击左侧「结束训练 & 查看评价」获取报告。');
      document.getElementById('infoStatus').textContent = '建议评价';
    }
    
  } catch(e) {
    removeLoading();
    addMessage('system', '消息发送失败: ' + e.message);
  }
  
  input.disabled = !sessionActive;
  document.getElementById('sendBtn').disabled = !sessionActive;
  if (sessionActive) input.focus();
}

// ===== 评价 =====
async function evaluateSession() {
  if (!sessionId) return;
  
  document.getElementById('startBtn').disabled = true;
  addMessage('system', '⏳ 正在生成评价报告…');
  
  try {
    const resp = await apiFetch(`${API}/session/${sessionId}/evaluate`, {
      method:'POST',
      headers:{'X-Session-Token': sessionToken || ''}
    });
    if (!resp.ok) throw new Error((await resp.json()).detail || '评价失败');
    
    const data = await resp.json();
    sessionActive = false;
    clearActiveSession();
    document.getElementById('infoStatus').textContent = '已评价';
    document.getElementById('msgInput').disabled = true;
    document.getElementById('sendBtn').disabled = true;
    
    // 揭晓病案信息
    if (data.case_title) {
      document.getElementById('infoCase').textContent = data.case_title;
      document.getElementById('infoCase').style.color = '#5c3d2e';
      document.getElementById('infoCase').style.fontStyle = 'normal';
      document.getElementById('caseReveal').style.display = 'block';
      document.getElementById('caseTitle').innerHTML = '<strong>' + escHtml(data.case_title) + '</strong>';
      document.getElementById('caseAnswer').textContent = data.case_correct_answer || '（无参考答案）';
    }
    let evalData;
    try { evalData = JSON.parse(data.evaluation); } catch(e) { evalData = null; }
    
    if (evalData && Object.prototype.hasOwnProperty.call(evalData, '综合评分')) {
      document.getElementById('evalScore').textContent = evalData.综合评分 + '分';
      document.getElementById('evalDetail').innerHTML = `
        <div class="eval-item"><span class="eval-label">辨病准确度</span><span class="eval-value">${escHtml(String(evalData['辨病准确度']||'--'))}分</span></div>
        <div class="eval-item"><span class="eval-label">平脉分析度</span><span class="eval-value">${escHtml(String(evalData['平脉分析度']||'--'))}分</span></div>
        <div class="eval-item"><span class="eval-label">析证清晰度</span><span class="eval-value">${escHtml(String(evalData['析证清晰度']||'--'))}分</span></div>
        <div class="eval-item"><span class="eval-label">定治合理性</span><span class="eval-value">${escHtml(String(evalData['定治合理性']||'--'))}分</span></div>
        <div class="eval-item"><span class="eval-label">框架完整度</span><span class="eval-value">${escHtml(String(evalData['框架完整度']||'--'))}分</span></div>
        <div class="eval-item"><span class="eval-label">思辨能力等级</span><span class="eval-value">${escHtml(String(evalData['思辨能力等级']||'--'))}</span></div>
      `;
      document.getElementById('evalText').innerHTML = `
        <strong>优点：</strong>${escHtml(String(evalData['优点']||'--'))}<br><br>
        <strong>改进建议：</strong>${escHtml(String(evalData['改进建议']||'--'))}
      `;
    } else {
      document.getElementById('evalScore').textContent = data.score || '--';
      document.getElementById('evalDetail').innerHTML = '';
      document.getElementById('evalText').textContent = data.evaluation || '评价生成中…';
    }

    const safety = data.safety_feedback;
    const safetyReview = document.getElementById('safetyReview');
    if (safety) {
      const palette = {
        critical: ['#fff0f0', '#c0392b'],
        warning: ['#fff8e7', '#a66a00'],
        pass: ['#eff8ef', '#2d7a3e'],
        info: ['#f1f5fb', '#40658c']
      };
      const [background, color] = palette[safety.level] || palette.info;
      safetyReview.style.display = 'block';
      safetyReview.style.background = background;
      safetyReview.style.borderColor = color;
      document.getElementById('safetyReviewTitle').textContent = safety.title || '治疗方案复盘';
      document.getElementById('safetyReviewTitle').style.color = color;
      document.getElementById('safetyReviewSummary').textContent = safety.summary || '';
      const details = Array.isArray(safety.details) ? safety.details : [];
      document.getElementById('safetyReviewDetails').innerHTML = details
        .map(item => `<li>${escHtml(String(item))}</li>`).join('');
    } else {
      safetyReview.style.display = 'none';
    }
    
    // 显示相关经典条文
    if (data.related_texts && data.related_texts.length > 0) {
      document.getElementById('relatedTexts').style.display = 'block';
      let html = '';
      data.related_texts.forEach((t, i) => {
        html += `<div style="background:#faf7f0;padding:10px 14px;border-radius:8px;margin-bottom:8px;border-left:3px solid #8b5a2b;">
          <div style="font-size:12px;color:#8a7a6a;margin-bottom:4px;">${escHtml(t.source_book)} · ${escHtml(t.chapter)}</div>
          <div style="font-size:14px;line-height:1.7;color:#3d2b1f;">${escHtml(t.content)}</div>
        </div>`;
      });
      document.getElementById('relatedTextsContent').innerHTML = html;
    } else {
      document.getElementById('relatedTexts').style.display = 'none';
    }
    
    renderScoring(data.scoring);

    // 结束后给出下一步：重来 / 挑战更高难度 / 返回首页（同一份病案）
    renderNextActions(currentCaseId ? (data.difficulty_level || selectedDiff) : null);
    document.getElementById('evalModal').classList.add('show');
    
  } catch(e) {
    addMessage('system', '评价失败: ' + e.message);
  }
}

function renderNextActions(currentLevel) {
  const box = document.getElementById('nextActions');
  if (!currentLevel) { box.style.display = 'none'; return; }
  const labels = { '初级': '只辨病', '中级': '加到析证', '高级': '走到定治' };
  box.innerHTML = ['初级', '中级', '高级'].map(lv => {
    const isCurrent = lv === currentLevel;
    const text = isCurrent ? `重来一遍（${lv}）` : `挑战${lv} · ${labels[lv]}`;
    return `<button class="btn ${isCurrent ? 'btn-primary' : 'btn-outline'}" onclick="retryLevel('${lv}')">${text}</button>`;
  }).join('') + `<button class="btn btn-outline" onclick="goHome()">返回首页</button>`;
  box.style.display = 'flex';
}

function goHome() {
  closeEval();
  location.href = '/train';
}

function retryLevel(level) {
  const cid = currentCaseId;
  if (!cid) { alert('本次会话没有记录病案，无法重练同一题'); return; }
  closeEval();
  resetAll();
  currentCaseId = cid;          // resetAll 会清空，这里恢复
  selectDiff(level);
  startSession();
}

function closeEval() {
  document.getElementById('evalModal').classList.remove('show');
}

// ===== 要点得分明细 =====
function fmtPoint(value) {
  const n = Math.round((Number(value) || 0) * 10) / 10;
  return String(n);
}

function renderScoring(scoring) {
  const panel = document.getElementById('scoringPanel');
  if (!scoring || !scoring.gradable) { panel.style.display = 'none'; return; }
  panel.style.display = 'block';

  document.getElementById('scoringSummary').textContent =
    `${fmtPoint(scoring.percent)} 分（${fmtPoint(scoring.total)}/${fmtPoint(scoring.max)} 要点）· ${scoring.level}`;

  const order = ['辨病', '平脉', '析证', '定治'];
  const groups = {};
  (scoring.points || []).forEach(p => {
    const stage = p.stage || '其他';
    (groups[stage] = groups[stage] || []).push(p);
  });
  const stages = order.concat(Object.keys(groups).filter(s => order.indexOf(s) < 0));

  let html = '';
  stages.forEach(stage => {
    const list = groups[stage];
    if (!list || !list.length) return;
    const sub = (scoring.by_stage || {})[stage];
    const head = sub ? `<span>${fmtPoint(sub.total)}/${fmtPoint(sub.max)}</span>` : '';
    html += `<div class="scoring-stage"><div class="scoring-stage-head">`
      + `<span style="font-weight:600;">${escHtml(stage)}</span>${head}</div>`;
    list.forEach(p => {
      const cls = p.hit === true ? 'hit' : (p.hit === false ? 'miss' : 'skip');
      const mark = p.hit === true ? '✓' : (p.hit === false ? '✗' : '·');
      html += `<div class="scoring-point ${cls}">`
        + `<span class="mark">${mark}</span>`
        + `<span class="txt">${escHtml(p.text || '')}</span>`
        + `<span class="w">${fmtPoint(p.weight)}</span></div>`;
    });
    html += '</div>';
  });
  document.getElementById('scoringStages').innerHTML = html;

  const factsEl = document.getElementById('scoringFacts');
  const facts = scoring.key_facts;
  const lines = [];
  if (facts && facts.total) {
    const revealed = facts.revealed || 0;
    const covered = (facts.asked || 0) + revealed;
    let line = `关键信息 ${covered}/${facts.total}`;
    if (revealed) line += `（其中 ${revealed} 项患者已主动交代）`;
    if (facts.missing && facts.missing.length) {
      line += `；仍缺：${facts.missing.map(escHtml).join('、')}`;
    }
    lines.push(line);
  }
  if (scoring.excluded > 0) {
    lines.push(`另有 ${scoring.excluded} 项要点属于更高难度，本次不计分`);
  }
  factsEl.innerHTML = lines.join('<br>');
  factsEl.style.display = lines.length ? 'block' : 'none';
}

// ===== UI 工具 =====
function addMessage(role, content, type) {
  const msgs = document.getElementById('chatMessages');
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  
  if (type && role === 'agent') {
    const tag = document.createElement('span');
    tag.className = 'type-tag ' + type;
    const labels = { hint:'提示', praise:'肯定', correction:'纠错', evaluation:'评价', question:'提问' };
    tag.textContent = labels[type] || type;
    div.appendChild(tag);
    div.appendChild(document.createElement('br'));
  }
  
  div.appendChild(document.createTextNode(content));
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
}

function showLoading() {
  const msgs = document.getElementById('chatMessages');
  const div = document.createElement('div');
  div.className = 'loading';
  div.id = 'loadingIndicator';
  div.innerHTML = '智能体思考中 <span class="dots"><span></span><span></span><span></span></span>';
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
}

function removeLoading() {
  const el = document.getElementById('loadingIndicator');
  if (el) el.remove();
}

function addSystemHint(text) {
  const msgs = document.getElementById('chatMessages');
  if (!msgs) return;
  const div = document.createElement('div');
  div.className = 'system-hint';
  div.textContent = text;
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
}

function updateGuidance(g) {
  if (!g) return;
  const line = document.getElementById('guidanceLine');
  if (!line) return;
  line.textContent = '';
  const tag = document.createElement('span');
  tag.className = 'tag';
  tag.textContent = g.label || '';
  line.appendChild(tag);
  line.appendChild(document.createTextNode(g.text || ''));
  // 阶段推进时，在聊天流里再留一条痕迹（「问诊」阶段不打扰）
  if (lastGuidanceStage && g.stage !== lastGuidanceStage && g.stage !== 'ask') {
    addSystemHint((g.label || '') + ' · ' + (g.text || ''));
  }
  lastGuidanceStage = g.stage;
}

function updateProgress(p) {
  progress = p;
  const order = [['step1', '辨病'], ['step2', '平脉'], ['step3', '析证'], ['step4', '定治']];
  const level = p.level || (document.getElementById('infoLevel').textContent || '初级');
  // 各档实际参与评定的阶段：初级只评辨病，中级不评定治
  const scope = level === '初级' ? ['辨病']
              : (level === '中级' ? ['辨病', '平脉', '析证'] : ['辨病', '平脉', '析证', '定治']);
  // 当前阶段与引导提示同源，避免两处说法不一致
  const stageToStep = { ask: '辨病', examine: '平脉', patho: '析证', treat: '定治', done: null };
  const activeLabel = p.guidance ? stageToStep[p.guidance.stage] : (p.current_stage || '辨病');

  const revealed = p.revealed_stages || [];
  order.forEach(([id, label]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove('done', 'revealed', 'active', 'todo', 'muted');
    if (p[label]) { el.classList.add(revealed.includes(label) ? 'revealed' : 'done'); return; }
    if (!scope.includes(label)) { el.classList.add('muted'); return; }
    if (label === activeLabel) { el.classList.add('active'); return; }
    el.classList.add('todo');
  });

  const meta = document.getElementById('progressMeta');
  if (meta) {
    const labelMap = { pulse: '脉', tongue: '舌', abdomen: '腹', face: '面', throat: '咽' };
    const exams = (p.examinations_done || []).map(k => labelMap[k] || k);
    const turns = p.student_turns != null ? p.student_turns : 0;
    const wrongs = p.stage_wrong_counts || {};
    const wrongNow = wrongs[activeLabel] || 0;
    let line = `问诊 ${turns} 轮` + (exams.length ? ` · 已取 ${exams.join('、')}` : '');
    if (wrongNow > 0) line += ` · 本关已错 ${wrongNow} 次`;
    meta.textContent = line;
  }
}


function resetAll() {
  sessionId = null;
  sessionToken = null;
  sessionActive = false;
  currentCaseId = null;
  clearActiveSession();
  lastGuidanceStage = null;
  const gl = document.getElementById('guidanceLine');
  if (gl) gl.textContent = '';
  progress = {};
  document.getElementById('welcomeScreen').style.display = 'flex';
  document.getElementById('sessionInfo').style.display = 'none';
  document.getElementById('progressSection').style.display = 'none';
  document.getElementById('endSection').style.display = 'none';
  document.getElementById('chatMessages').innerHTML = `
    <div class="welcome" id="welcomeScreen">
      <div class="icon" aria-hidden="true">辨</div>
      <h2>《金匮要略》临床思辨训练</h2>
      <p>选择训练难度后点击「开始训练」，你将与模拟患者进行多轮对话。请运用"病脉证并治"思维框架，完成辨病→平脉→析证→定治的全过程。</p>
      <div class="welcome-steps" aria-hidden="true"><span>01 辨病</span><span>02 平脉</span><span>03 析证</span><span>04 定治</span></div>
    </div>`;
  document.getElementById('msgInput').disabled = true;
  document.getElementById('sendBtn').disabled = true;
  document.getElementById('startBtn').disabled = false;
  document.getElementById('startBtn').textContent = '开始训练';
  document.getElementById('infoCase').textContent = '训练结束后揭晓';
  document.getElementById('infoCase').style.color = '#b0a090';
  document.getElementById('infoCase').style.fontStyle = 'italic';
  document.getElementById('infoStatus').textContent = '';
  document.querySelectorAll('.progress-step').forEach(s => s.classList.remove('active','done'));
}

function escHtml(s) { if(!s){return''} const d=document.createElement('div'); d.textContent=s; return d.innerHTML; }

// ===== 用户反馈 =====
function openFeedback() {
  document.getElementById('fbContent').value = '';
  document.getElementById('fbContact').value = '';
  document.getElementById('fbCategory').value = '功能建议';
  document.getElementById('feedbackModal').classList.add('show');
}

function closeFeedback() {
  document.getElementById('feedbackModal').classList.remove('show');
}

async function submitFeedback() {
  const category = document.getElementById('fbCategory').value;
  const content = document.getElementById('fbContent').value.trim();
  const contact = document.getElementById('fbContact').value.trim();

  if (!content || content.length < 5) {
    alert('反馈内容不少于5个字');
    return;
  }

  try {
    const body = { category, content };
    if (contact) body.contact = contact;
    if (sessionId) body.session_id = sessionId;

    const resp = await fetch('/api/feedback/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    if (!resp.ok) {
      const err = await resp.json();
      throw new Error(err.detail || '提交失败');
    }

    const result = await resp.json();
    alert(result.message || '感谢你的反馈！');
    closeFeedback();
  } catch (e) {
    alert('提交反馈失败: ' + e.message);
  }
}

