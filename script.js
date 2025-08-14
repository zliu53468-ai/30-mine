/*******************************
 * 百家樂 AI（持久化 + 暖啟動 + 下注建議 + 30分鐘試用）
 * - 保存：模型 JSON、實戰歷史到 localStorage
 * - 啟動：先載入舊模型立即可預測，再做增量訓練
 * - 修正：輸出 0% 問題（sigmoid + 安全正規化）
 * - 建議：只比較莊/閒；差距 ≥7% 才下注，否則觀望
 * - 試用：開頁起算 30 分鐘，逾時自動鎖定並嘗試關閉
 *******************************/

// ==== UI 元素 ====
const loginContainer = document.querySelector('.login-container');
const passwordInput  = document.getElementById('password-input');
const loginBtn       = document.getElementById('login-btn');
const loginStatusEl  = document.getElementById('login-status');
const appContainer   = document.querySelector('.app-container');

const historyEl   = document.getElementById('history');
const probBEl     = document.getElementById('prob-B');
const probPEl     = document.getElementById('prob-P');
const probTEl     = document.getElementById('prob-T');
const suggestionEl= document.getElementById('suggestion');

const btnB    = document.getElementById('btn-B');
const btnP    = document.getElementById('btn-P');
const btnT    = document.getElementById('btn-T');
const btnUndo = document.getElementById('btn-undo');
const btnReset= document.getElementById('btn-reset');

const currentCapitalEl = document.getElementById('current-capital');
const currentStakeEl   = document.getElementById('current-stake');
const lossStreakEl     = document.getElementById('loss-streak');

const setCapital5000Btn  = document.getElementById('set-capital-5000');
const setCapital10000Btn = document.getElementById('set-capital-10000');
const setCapital20000Btn = document.getElementById('set-capital-20000');
const setCapital30000Btn = document.getElementById('set-capital-30000');
const setCapital40000Btn = document.getElementById('set-capital-40000');
const setCapital50000Btn = document.getElementById('set-capital-50000');

const btnWin  = document.getElementById('btn-win');
const btnLose = document.getElementById('btn-lose');

// ==== 全域狀態 ====
let gameHistory = [];               // 實戰歷史（持久化）
let aiPredictor = null;
let initialCapital = 10000;
let currentCapital = initialCapital;
let baseStake = 0;
let lastStake = 0;
let lossStreak = 0;

let isReadyToPredict = false;
let trainingAbort = false;

let isTrialExpired = false;         // 試用到期旗標
let trialTimerId = null;

// ==== 設定常數 ====
const INITIAL_SAMPLES = 5000;  // 首次無模型 → 5k 樣本
const INITIAL_ITERS   = 10000; // 1 萬迭代（分段）
const LATER_ITERS     = 2000;  // 暖啟動後增量訓練
const CHUNK_ITERS     = 250;   // 每段迭代數（避免卡 UI）

// 隨機增強（讓模型別只記住你的實戰）
const AUGMENT_WITH_RANDOM = true;
const AUGMENT_SAMPLES     = 5000;

// 下注建議門檻（只比較莊vs閒，機率差距需 ≥7% 才下注）
const THRESHOLD_BP = 0.07;

// 試用 30 分鐘
const TRIAL_MINUTES = 30;

// ==== localStorage Key ====
const LS = {
  MODEL:   'bacc_ai_model_v1',
  HISTORY: 'bacc_ai_history_v1',
  META:    'bacc_ai_meta_v1',
  TRIAL:   'bacc_ai_trial_start_v1',
  TRIAL_EXPIRED: 'bacc_ai_trial_expired_v1'
};

// ==== 小工具 ====
const setStatus = msg => suggestionEl.innerHTML = msg;
const log = (...a) => console.log('[AI]', ...a);

function debounce(fn, ms=300){
  let t=null; return (...args)=>{ clearTimeout(t); t=setTimeout(()=>fn(...args), ms); };
}

function msToMMSS(ms){
  if (ms < 0) ms = 0;
  const s = Math.floor(ms/1000);
  const mm = String(Math.floor(s/60)).padStart(2,'0');
  const ss = String(s%60).padStart(2,'0');
  return `${mm}:${ss}`;
}

// ==== 試用計時 ====
function startOrResumeTrial(){
  try{
    const expired = localStorage.getItem(LS.TRIAL_EXPIRED) === '1';
    if (expired) { expireTrial(); return; }

    let startAt = Number(localStorage.getItem(LS.TRIAL));
    if (!startAt || !Number.isFinite(startAt)) {
      startAt = Date.now();
      localStorage.setItem(LS.TRIAL, String(startAt));
    }

    const tick = ()=>{
      const now = Date.now();
      const endAt = startAt + TRIAL_MINUTES*60*1000;
      const remaining = endAt - now;
      updateTrialCountdown(remaining);
      if (remaining <= 0){
        localStorage.setItem(LS.TRIAL_EXPIRED, '1');
        expireTrial();
      }
    };

    tick();
    trialTimerId = setInterval(tick, 1000);
  }catch(e){
    log('trial error:', e);
  }
}

function updateTrialCountdown(remainingMs){
  // 在 suggestion 區塊附加倒數顯示，不覆蓋原文
  const badge = `｜試用剩餘 ${msToMMSS(remainingMs)}`;
  // 若當前已顯示建議，嘗試在末尾附加倒數
  if (suggestionEl && suggestionEl.innerHTML) {
    const pure = suggestionEl.textContent || '';
    if (!/試用剩餘/.test(pure)) {
      setStatus((pure || '系統運行中') + badge);
    } else {
      // 已有倒數，由 tick 重新 setStatus 蓋掉即可
      setStatus(pure.replace(/｜試用剩餘 .+$/, '') + badge);
    }
  }
}

function disableAllUI(){
  // 禁用所有互動元件
  const allBtns = document.querySelectorAll('button, input, select, textarea, a');
  allBtns.forEach(el=>{
    el.disabled = true;
    el.style.pointerEvents = 'none';
    el.style.filter = 'grayscale(0.6)';
    el.style.opacity = '0.6';
  });
  // 阻斷頁面互動但仍可看見內容
  appContainer && (appContainer.style.userSelect = 'none');
}

function tryCloseWindow(){
  // 多種方式嘗試關閉；若被攔截，至少留下到期畫面
  setTimeout(()=>{
    window.open('', '_self');
    window.close();
    // 若未關閉，顯示到期遮罩
    setTimeout(()=>{
      document.body.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:center;height:100vh;background:#0b0f1a;color:#e7f9ff;font-family:sans-serif;text-align:center;padding:24px;">
          <div style="max-width:680px;">
            <div style="font-size:28px;font-weight:800;margin-bottom:12px;">試用已到期</div>
            <div style="font-size:16px;opacity:.9;">您的 30 分鐘免費試用已結束。如需繼續使用，請聯繫服務提供者以取得正式授權或續期。</div>
          </div>
        </div>`;
    }, 150);
  }, 50);
}

function expireTrial(){
  if (isTrialExpired) return;
  isTrialExpired = true;

  // 停止計時 / 停止訓練
  try{ trialTimerId && clearInterval(trialTimerId); }catch(_){}
  trainingAbort = true;

  // 鎖定 UI + 顯示訊息
  disableAllUI();
  setStatus('試用已到期，功能已鎖定。');

  // 嘗試關閉視窗（瀏覽器可能會阻擋）
  tryCloseWindow();
}

// ==== 資料產生 / 整理 ====
function buildHistory(n){
  const R = ['B','P','T']; const arr = new Array(n);
  for(let i=0;i<n;i++) arr[i] = R[(Math.random()*3)|0];
  return arr;
}
function makeDataset(history, inputSize=4){
  const ds = [];
  for(let i=0;i<history.length - inputSize; i++){
    const x = history.slice(i, i+inputSize);
    const y = history[i+inputSize];
    const input = x.map(r => r==='B'?1 : r==='P'?0 : 0.5);
    let output;
    if (y==='B') output=[1,0,0];
    else if (y==='P') output=[0,1,0];
    else output=[0,0,1];
    ds.push({input, output});
  }
  return ds;
}

// ==== 分段訓練 ====
function trainInChunks(nn, data, totalIters, chunkIters, onProgress, onDone){
  let done = 0;
  function step(){
    if (trainingAbort || isTrialExpired) return;
    const remain = totalIters - done;
    const iters  = Math.min(remain, chunkIters);
    nn.train(data, {
      iterations: iters,
      errorThresh: 0.005,
      learningRate: 0.03,
      log: false
    });
    done += iters;
    onProgress && onProgress(done, totalIters);
    if (done < totalIters){
      (typeof requestIdleCallback==='function')
        ? requestIdleCallback(step, {timeout:50})
        : setTimeout(step, 0);
    }else{
      onDone && onDone();
    }
  }
  step();
}

// ==== 資本控制 ====
function setInitialCapital(amount){
  if (isTrialExpired) return;
  initialCapital = amount;
  currentCapital = initialCapital;
  baseStake = initialCapital * 0.05;
  lastStake = baseStake;
  lossStreak = 0;
  updateUI();
}
function calculateStake(){
  const stakes = [0.05,0.15,0.3,0.5];
  return lossStreak < stakes.length ? initialCapital * stakes[lossStreak] : 0;
}

// ==== 安全讀取輸出 ====
function readOutputAsArray(out){
  let arr;
  if (Array.isArray(out)) arr = out.slice(0,3);
  else if (out && typeof out==='object') arr = Object.values(out).slice(0,3);
  else arr = [0,0,0];
  arr = arr.map(v => Number.isFinite(+v) ? +v : 0);
  const sum = arr[0]+arr[1]+arr[2];
  if (!(sum>0)) return { probs:[1/3,1/3,1/3], degenerate:true };
  return { probs:[arr[0]/sum, arr[1]/sum, arr[2]/sum], degenerate:false };
}

// ==== 下注建議（只比較莊/閒；差距>=7%下注；否則觀望） ====
function renderAiBetSuggestion(probB, probP, probT, opts = {}) {
  const stake = typeof opts.stake === 'number' ? opts.stake : null;
  const diff = Math.abs(probB - probP);

  const pctB = (probB*100).toFixed(2);
  const pctP = (probP*100).toFixed(2);
  const pctT = (probT*100).toFixed(2);

  if (!(probB + probP + probT > 0)) {
    suggestionEl.innerHTML = '輸出過低，暫以均分（觀望）';
    return;
  }

  if (diff >= THRESHOLD_BP) {
    const side = probB > probP ? '莊' : '閒';
    const gap  = (diff*100).toFixed(2);
    const sidePct = (Math.max(probB, probP)*100).toFixed(2);
    suggestionEl.innerHTML = `
      <div>莊家 ${pctB}% / 閒家 ${pctP}% / 和局 ${pctT}%</div>
      <div style="margin-top:6px;font-weight:700;">
        下注建議：<span style="padding:2px 8px;border-radius:10px;box-shadow:0 0 10px rgba(0,255,231,.55);">${side}</span>
        （優勢 ${gap}%｜${side} 機率 ${sidePct}%）
        ${stake !== null ? `｜建議下注金額：${stake.toFixed(2)}` : ''}
      </div>
    `;
  } else {
    suggestionEl.innerHTML = `
      <div>莊家 ${pctB}% / 閒家 ${pctP}% / 和局 ${pctT}%</div>
      <div style="margin-top:6px;font-weight:700;">下注建議：觀望（莊/閒差距 < 7%）</div>
    `;
  }
}

// ==== 預測 ====
function predictNextResult(){
  if (isTrialExpired) return;

  if (!aiPredictor){
    probBEl.textContent = probPEl.textContent = probTEl.textContent = '—';
    setStatus('AI 模組尚未載入');
    currentStakeEl.textContent = (calculateStake()||0).toFixed(2);
    return;
  }
  if (!isReadyToPredict){
    probBEl.textContent = probPEl.textContent = probTEl.textContent = '—';
    setStatus('AI 訓練中…請稍候');
    currentStakeEl.textContent = (calculateStake()||0).toFixed(2);
    return;
  }
  if (gameHistory.length < 4){
    probBEl.textContent = probPEl.textContent = probTEl.textContent = '—';
    setStatus('請累積至少 4 局紀錄');
    currentStakeEl.textContent = (calculateStake()||0).toFixed(2);
    return;
  }

  lastStake = calculateStake();
  currentStakeEl.textContent = lastStake.toFixed(2);

  if (gameHistory.length <= 15){
    probBEl.textContent = probPEl.textContent = probTEl.textContent = '—';
    setStatus(`累計局數 ${gameHistory.length} 局，建議觀望`);
    return;
  }

  const input = gameHistory.slice(-4).map(r => r==='B'?1 : r==='P'?0 : 0.5);
  let out;
  try{ out = aiPredictor.run(input); }
  catch(e){ log('run() error', e); setStatus('模型輸出異常'); return; }

  const { probs:[probB,probP,probT], degenerate } = readOutputAsArray(out);

  probBEl.textContent = (probB*100).toFixed(2);
  probPEl.textContent = (probP*100).toFixed(2);
  probTEl.textContent = (probT*100).toFixed(2);

  if (degenerate) {
    suggestionEl.innerHTML = '輸出過低，暫以均分（觀望）';
  } else {
    renderAiBetSuggestion(probB, probP, probT, { stake: lastStake });
  }
}

// ==== UI 邏輯 ====
function handleWin(){ if (isTrialExpired) return; currentCapital += lastStake; lossStreak = 0; lastStake = calculateStake(); updateUI(); }
function handleLose(){ if (isTrialExpired) return; currentCapital -= lastStake; lossStreak++;  lastStake = calculateStake(); updateUI(); }
function handleResult(result){
  if (isTrialExpired) return;
  gameHistory.push(result);
  saveHistoryDebounced();
  updateUI();
}
function handleUndo(){ if (isTrialExpired) return; if (gameHistory.length){ gameHistory.pop(); saveHistoryDebounced(); updateUI(); } }
function handleReset(){
  if (isTrialExpired) return;
  gameHistory = []; lossStreak=0; currentCapital=initialCapital; lastStake=baseStake;
  saveHistoryDebounced();
  updateUI();
}
function updateUI(){
  historyEl.textContent = gameHistory.length ? gameHistory.join(' ') : '—';
  currentCapitalEl.textContent = currentCapital.toFixed(2);
  lossStreakEl.textContent     = lossStreak;
  predictNextResult();
}
function handleCapitalButtonClick(e){
  if (isTrialExpired) return;
  document.querySelectorAll('.button-group .neon-btn').forEach(btn => btn.classList.remove('active'));
  e.target.classList.add('active');
  setInitialCapital(parseInt(e.target.textContent.replace(/,/g,''),10));
}

// ==== 持久化（模型 / 歷史） ====
function saveHistory(){
  try{
    localStorage.setItem(LS.HISTORY, JSON.stringify(gameHistory.slice(-10000))); // 最多留 1 萬手，避免太肥
  }catch(e){ log('saveHistory error', e); }
}
const saveHistoryDebounced = debounce(saveHistory, 300);

function saveModel(){
  try{
    if (!aiPredictor) return;
    const json = aiPredictor.toJSON();
    localStorage.setItem(LS.MODEL, JSON.stringify(json));
    localStorage.setItem(LS.META, JSON.stringify({ savedAt: Date.now() }));
  }catch(e){ log('saveModel error', e); }
}
const saveModelDebounced = debounce(saveModel, 600);

function loadHistory(){
  try{
    const raw = localStorage.getItem(LS.HISTORY);
    if (raw){ gameHistory = JSON.parse(raw); }
    else { gameHistory = []; }
  }catch(e){ gameHistory=[]; log('loadHistory error', e); }
}

function loadModelIfAny(){
  try{
    const raw = localStorage.getItem(LS.MODEL);
    if (!raw) return false;
    const json = JSON.parse(raw);
    aiPredictor = new brain.NeuralNetwork({ activation:'sigmoid', hiddenLayers:[8,8] });
    aiPredictor.fromJSON(json);
    isReadyToPredict = true;
    setStatus('已載入舊模型（暖啟動完成）');
    return true;
  }catch(e){
    log('loadModel error', e);
    aiPredictor = null; isReadyToPredict=false;
    return false;
  }
}

// ==== 初始化 / 訓練 ====
function coldStartTrain(){ // 沒有舊模型 → 冷啟動全訓
  if (isTrialExpired) return;
  aiPredictor = new brain.NeuralNetwork({ activation:'sigmoid', hiddenLayers:[8,8] });
  const hist5k = buildHistory(INITIAL_SAMPLES);
  const data   = makeDataset(hist5k);
  setStatus('AI 初始化訓練中（5,000 筆 / 10,000 次迭代）… 0%');

  trainInChunks(
    aiPredictor, data, INITIAL_ITERS, CHUNK_ITERS,
    (done,total)=> setStatus(`AI 初始化訓練中… ${(done/total*100).toFixed(1)}%`),
    ()=>{
      isReadyToPredict = true;
      setStatus('AI 初始訓練完成，可開始預測');
      saveModelDebounced();
      predictNextResult();

      // 再做一次增量：用你的實戰歷史 + 隨機增強（可選）
      incrementalTrainWithSession();
    }
  );
}

function incrementalTrainWithSession(){ // 有無舊模型都可呼叫
  if (isTrialExpired) return;
  const combined = gameHistory.slice();
  if (AUGMENT_WITH_RANDOM) combined.push(...buildHistory(AUGMENT_SAMPLES));
  if (combined.length < 8){
    predictNextResult();
    return;
  }
  const ds = makeDataset(combined);
  setStatus('增量訓練中… 0%');
  trainInChunks(
    aiPredictor, ds, LATER_ITERS, CHUNK_ITERS,
    (done,total)=> setStatus(`增量訓練中… ${(done/total*100).toFixed(1)}%`),
    ()=>{
      setStatus('增量訓練完成 ✅');
      saveModelDebounced();
      predictNextResult();
    }
  );
}

function initializeModel(){
  if (typeof brain === 'undefined'){
    setStatus('AI 模組載入失敗（缺少 brain.js）');
    return;
  }
  setInitialCapital(initialCapital);

  // 先載入歷史
  loadHistory();

  // 若有舊模型：暖啟動 → 立即可預測，再做增量訓練
  const hasOld = loadModelIfAny();
  if (hasOld){
    predictNextResult();
    incrementalTrainWithSession();
  }else{
    coldStartTrain();
  }
}

// ==== 高階操作 ====
function hardResetModel(){
  if (isTrialExpired) return;
  try{
    localStorage.removeItem(LS.MODEL);
    localStorage.removeItem(LS.HISTORY);
    localStorage.removeItem(LS.META);
  }catch(e){ log('hardReset error', e); }
  aiPredictor=null; isReadyToPredict=false;
  gameHistory=[]; updateUI();
  setStatus('已清空模型與歷史，重新訓練中…');
  initializeModel();
}

// ==== 登入（已改為 trial10 / 21 / 32 / 16 / 19）====
const validPasswords = ['trial10','trial21','trial32','trial16','trial19'];
function checkPassword(){
  if (isTrialExpired){
    loginStatusEl.textContent = '試用已到期，無法登入';
    loginStatusEl.style.color = '#ff6347';
    return;
  }
  const entered = passwordInput.value.trim();
  if (validPasswords.includes(entered)){
    loginContainer.style.display = 'none';
    appContainer.style.display   = 'flex';
    initializeModel();
  }else{
    loginStatusEl.textContent = '密碼錯誤，請重新輸入';
    loginStatusEl.style.color = '#ff6347';
  }
}

// ==== 事件 ====
loginBtn.addEventListener('click', checkPassword);
passwordInput.addEventListener('keypress', e=>{ if(e.key==='Enter') checkPassword(); });

btnB.addEventListener('click', ()=>handleResult('B'));
btnP.addEventListener('click', ()=>handleResult('P'));
btnT.addEventListener('click', ()=>handleResult('T'));
btnUndo.addEventListener('click', handleUndo);
btnReset.addEventListener('click', handleReset);
btnWin.addEventListener('click', handleWin);
btnLose.addEventListener('click', handleLose);

[
  setCapital5000Btn,setCapital10000Btn,setCapital20000Btn,
  setCapital30000Btn,setCapital40000Btn,setCapital50000Btn
].forEach(btn => btn && btn.addEventListener('click', handleCapitalButtonClick));

// 頁面載入即啟動「30 分鐘試用」計時
startOrResumeTrial();

// 頁面卸載前保存（保險）
window.addEventListener('beforeunload', ()=>{
  try{ saveHistory(); saveModel(); }catch(_) {}
});