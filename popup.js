'use strict';
const $=id=>document.getElementById(id);
let slotsValid=false,saving=false,runStarting=false,running=false;
function syncArm(){
  $('arm').disabled=!slotsValid||saving;
  $('run-now').disabled=!slotsValid||running||runStarting;
}
function updateDates(){
  const now=Date.now();
  $('date').textContent=`定时预约日期：${Seat.bookingDay(Seat.day(now))}（北京时间）`;
  $('run-now').textContent=`再抢一次 · ${Seat.reservationDay(now)}`;
}
function scheduleDates(){
  updateDates();
  const now=Date.now(),today=Seat.day(now),open=Seat.at(today,'19:00');
  const next=now<open?open:Seat.at(Seat.next(today),'00:00');
  setTimeout(scheduleDates,next-now);
}
// 统一消息发送：后台返回 {ok,data}，失败时把错误抛给调用方，由 act 统一展示。
async function send(type,extra={}) {
  const response=await chrome.runtime.sendMessage({type,...extra});
  if(!response?.ok) throw Error(response?.error||'扩展没有响应');
  return response.data;
}
// 拉取后台状态并重绘：每日提醒、目标日期、生产计划和重试入口。
async function refresh() {
  const data=await send('state');
  $('daily').checked=!!data.daily;
  const p=data.plan;
  const jobs=p?.jobs??[];
  const finished=j=>['success','failed','unknown','cancelled'].includes(j.status);
  running=jobs.some(j=>!finished(j)&&!['queued','prepared','retry_queued'].includes(j.status));
  syncArm();
  const savedMinutes=data.preflightMinutes??p?.preflightMinutes??Seat.preflightMinutes;
  showPreflight(!!$('preflight').value&&Number($('preflight').value)!==savedMinutes);
  // 显示本轮结果，状态仅用于记录。
  $('status').textContent=p ? `${p.day} ${p.blocked?`预检未通过：${p.blockReason}`:p.cancelled?'已取消未提交任务':'已确认'}\n`+
    (p.jobs||[]).map(j=>`${j.slot.join('–')}：${j.message||j.status}`).join('\n') : '尚未确认，扩展不会自动预约。';
  $('retries').replaceChildren();
  jobs.forEach((j,index)=>{
    if(!finished(j))return;
    const button=document.createElement('button');
    button.textContent=`重试 ${j.slot.join('–')}`;
    button.disabled=running;
    button.onclick=act(()=>send('retry',{index}));
    $('retries').append(button);
  });
}
// 包装按钮的异步动作：统一清空/显示错误，成功后刷新面板。
function act(fn){return async()=>{try{$('error').textContent='';await fn();await refresh();}catch(e){$('error').textContent=e.message;}};}
const pad=n=>String(n).padStart(2,'0');
const clock=n=>`${pad(Math.floor(n/60))}:${pad(n%60)}`;
const slotBox=$('slots');
const STEP=15;
let slots=[];

function restoreSlots(previous){
  if(previous?.slotRows)return previous.slotRows.filter(row=>row.enabled!==false).map(row=>row.slot);
  const base=previous?.baseSlots??Seat.slotDefaults;
  if(!previous?.enabled)return base;
  const extra=(previous.rows??[]).map(({start,end})=>[start,end].map(t=>`${t.hour}:${t.minute}`));
  return base.concat(extra.length?extra:[['19:00','21:00']]);
}

const saveSlots=()=>chrome.storage.local.set({productionCustomSlots:{
  slotRows:slots.map(slot=>({slot,enabled:true}))
}});

function updateExecutionPlan(){
  const plan=$('execution-plan');
  try{
    if(!slots.length)throw Error('请选择预约时段');
    const jobs=Seat.validateBookingJobs(Seat.normalizeSlots(slots));
    plan.textContent=`${jobs.length} 次预约 · ${jobs.map(j=>j.slot.join('–')).join('、')}`;
    slotsValid=true;
  }catch(e){
    plan.textContent=e.message;
    slotsValid=false;
  }
  plan.classList.toggle('invalid',!slotsValid);
  $('arm').title=slotsValid?'':plan.textContent;
  syncArm();
}

// 将连续方格转成原有表单的时段，每段至多 4 小时，末段留足 1 小时。
function gridSlots(cells){
  const result=[];
  for(let i=0;i<cells.length;){
    if(cells[i].ariaPressed!=='true'){i++;continue;}
    let start=Number(cells[i].value);
    while(i<cells.length&&cells[i].ariaPressed==='true')i++;
    const end=Number(cells[i-1].value)+STEP;
    while(end-start>240){
      const split=Math.min(start+240,end-60);
      result.push([clock(start),clock(split)]);
      start=split;
    }
    result.push([clock(start),clock(end)]);
  }
  return result;
}

function initGrid(previous){
  const [open,close]=Seat.bounds();
  const cells=[];
  for(let t=open;t<close;t+=STEP){
    const button=document.createElement('button');
    button.value=t;
    button.textContent=clock(t);
    button.title=`${clock(t)}–${clock(t+STEP)}`;
    button.setAttribute('aria-label',button.title);
    cells.push(button);
  }
  slotBox.replaceChildren(...cells);

  function paint(ranges){
    for(const cell of cells)
      cell.ariaPressed=String(ranges.some(([a,b])=>a<=cell.textContent&&cell.textContent<b));
  }
  function commit(ranges){
    slots=ranges;
    paint(slots);
    updateExecutionPlan();
    $('save-status').textContent='';
    saveSlots().catch(e=>$('error').textContent=e.message);
  }
  $('slot-defaults').onclick=()=>commit(Seat.slotDefaults);
  $('slot-clear').onclick=()=>commit([]);
  slots=restoreSlots(previous);
  paint(slots);
  updateExecutionPlan();

  // 每次从按下时的选择重画，拖回起点时不会残留选中格。
  let drag=null;
  function preview(cell){
    if(!cell||cell===drag.last)return;
    drag.last=cell;
    const low=Math.min(drag.start,cell.value),high=Math.max(drag.start,cell.value);
    paint(slots);
    for(const item of cells)
      if(low<=item.value&&item.value<=high)item.ariaPressed=drag.value;
  }
  slotBox.onpointerdown=e=>{
    const cell=e.target.closest('button');
    if(!cell||!e.isPrimary||e.button!==0)return;
    slotBox.setPointerCapture(e.pointerId);
    drag={start:cell.value,value:String(cell.ariaPressed!=='true')};
    preview(cell);
  };
  slotBox.onpointermove=e=>{
    if(drag&&e.isPrimary)preview(document.elementFromPoint(e.clientX,e.clientY)?.closest('#slots button'));
  };
  slotBox.onpointerup=e=>{
    if(!drag||!e.isPrimary)return;
    drag=null;
    commit(gridSlots(cells));
  };
  slotBox.onlostpointercapture=()=>{
    if(drag){drag=null;paint(slots);}
  };
  slotBox.onclick=e=>{
    if(e.detail!==0||e.target===slotBox)return;
    e.target.ariaPressed=String(e.target.ariaPressed!=='true');
    commit(gridSlots(cells));
  };
}
// 预检提前量可选值（分钟）。预检时刻始终由开抢时刻推导，不写死绝对时间。
const PREFLIGHT_OPTIONS=[1,2,3,5,10];
let preflightEdited=false;
// 每日提醒和预检共享同一预览时刻。
const showPreflight=changed=>{
  const n=Number($('preflight').value)||Seat.preflightMinutes;
  const {at,clamped}=Seat.preflightTime(Seat.day(),n);
  const time=new Date(at+8*3600000).toISOString().slice(11,16);
  $('preflight-hint').textContent=`将在 ${time} 预检${clamped?'（时间跨日，改为开抢前 1 分钟）':''}`+
    (changed||preflightEdited?'（保存后生效）':'');
  $('daily-label').textContent=`每天 ${time} 弹窗提醒（当天仍需保存预约设置）`;
};
const initialize=(async()=>{
  scheduleDates();
  await Seat.loadConfig();
  // 预检提前量：用户设置优先，否则用 config.json 的 preflightMinutes（默认2分钟）。
  const chosen=await Seat.preflightSetting();
  const options=[...new Set([...PREFLIGHT_OPTIONS,chosen])].sort((a,b)=>a-b);
  $('preflight').replaceChildren(...options.map(v=>new Option(`${v} 分钟`,String(v))));
  $('preflight').value=String(chosen);
  showPreflight(false);
  // 改动立即落盘；已确认的旧计划沿用确认时的值，因此提示需要重新确认。
  $('preflight').onchange=act(async()=>{
    const value=Number($('preflight').value);
    if(!Seat.validPreflightMinutes(value))throw Error('预检提前量须为 1–30 的整数分钟');
    preflightEdited=true;
    $('save-status').textContent='';
    showPreflight(true);
    updateExecutionPlan();
    await chrome.storage.local.set({preflightMinutes:value});
  });
  // 优先恢复 productionCustomSlots，兼容旧版本的 customSlots 结构。
  const stored=await chrome.storage.local.get(['productionCustomSlots','customSlots']);
  initGrid(stored.productionCustomSlots??stored.customSlots);
  // 配置读取完成后重绘一次，确保 openAt 使用配置里的 fireOffsetMs。
  refresh().catch(()=>{});
})();
// 保存设置；当天尚未开始执行时可以更新预约计划。
$('arm').onclick=act(async()=>{
  await initialize;
  const selected=Seat.validate(slots);
  if(saving)return;
  saving=true;syncArm();
  try{
    await saveSlots();
    const {armed}=await send('arm',{slots:selected,preflightMinutes:Number($('preflight').value)});
    preflightEdited=false;
    $('save-status').textContent=armed?'已保存，本次预约已安排。':'设置已保存，可用于下次预约。';
  }finally{saving=false;syncArm();}
});
// 即时预约直接使用面板当前选择。
$('run-now').onclick=act(async()=>{
  runStarting=true;$('run-now').disabled=true;
  try{
    const result=await send('run-now',{slots});
    if(result?.ok)$('save-status').textContent='已开始本轮预约。';
    else if(result?.reason)$('error').textContent=result.reason;
  }finally{runStarting=false;syncArm();}
});
// 取消尚未提交的生产任务：后台标记 cancelled 并清除 fire 闹钟。
$('cancel').onclick=act(()=>send('cancel'));
// 手动模式：打开今天的官网选座页并注入助手，不做定时提交。
$('manual').onclick=act(()=>send('manual'));
// 给当前已打开的官网选座页注入助手。
$('attach').onclick=act(async()=>{
  const {attached}=await send('attach');
  $('attach-status').textContent=attached?'助手已添加。':
    '请先打开指定自习室的官网选座页，或直接点「打开今天并帮选」。';
});
// 每日提醒开关：到点只弹窗提醒，每次仍需手动确认。
$('daily').onchange=act(()=>send('daily',{enabled:$('daily').checked}));
$('refresh').onclick=act(refresh);
// 清理扩展本地的非成功标记；不修改官网预约，所以先要求用户核实。
$('clear-local').onclick=act(async()=>{
  const result=await send('clear-local');
  $('error').textContent=`已清理 ${result.removed} 条页面本地标记。`;
});
// 首次渲染失败时把错误显示在状态区。
refresh().catch(e=>$('error').textContent=e.message);
// 预约状态更新后自动重绘。
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&changes.productionState)refresh().catch(()=>{});
});
