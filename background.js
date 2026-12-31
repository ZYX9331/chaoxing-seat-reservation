// 模块职责：MV3 service worker（后台不保证常驻，随时可能被浏览器回收）。
// 主要负责三件事：状态持久化（chrome.storage.local）、
// chrome.runtime.onMessage 的消息路由，以及 fire/check/remind 三类闹钟驱动的预约流程与开页/注入/关页。
// 由于 service worker 会被回收，所有跨事件的进度都必须及时落盘，不能只留在内存里。
importScripts('common.js','runner.js');
// 串行队列：消息处理和闹钟回调都排进同一条 Promise 链，避免状态读改写交叉。
// 单个任务出错只记录日志，不阻塞后续任务。
let serial=Promise.resolve();
const enqueue=fn=>{const result=serial.then(fn);serial=result.catch(console.error);return result;};
// 读取生产状态：优先用新版 productionState；没有则把旧版 state 迁移过来并一次性写回。
const state=async()=>{
  const stored=await chrome.storage.local.get(['productionState','state']);
  if(stored.productionState)return stored.productionState;
  const {daily=false,plan=null,manualTabs=[],records=[],preflightMinutes}=stored.state||{};
  const legacy={daily,plan,manualTabs,records,preflightMinutes};
  for(const j of legacy.plan?.jobs||[])delete j.timeline;
  await chrome.storage.local.set({productionState:legacy});
  return legacy;
};
// 生产状态的唯一写入口。
const save=s=>chrome.storage.local.set({productionState:s});
// 审计日志先在内存里按 1 秒攒批，再串行写入 storage，减少高频事件带来的写盘次数。
let logSerial=Promise.resolve();
let pendingLogs=[],logTimer;
function audit(event,details={}){
  const entry={at:Date.now(),beijing:new Date(Date.now()+8*3600000).toISOString().replace('Z','+08:00'),event,...details};
  pendingLogs.push(entry);
  logTimer??=setTimeout(flushLogs,1000);
}
// 落盘时合并并保留最近 5000 条，防止审计日志无限增长拖慢 storage。
function flushLogs(){
  clearTimeout(logTimer);logTimer=undefined;
  if(!pendingLogs.length)return logSerial;
  const batch=pendingLogs;
  pendingLogs=[];
  const task=logSerial.then(async()=>{
    const {productionLog=[]}=await chrome.storage.local.get('productionLog');
    await chrome.storage.local.set({productionLog:[...productionLog,...batch].slice(-5000)});
  });
  logSerial=task.catch(console.error);
  return logSerial;
}
// 审计条目里用于定位任务的公共字段：运行日、预约日、时段、tabId。
const jobInfo=(p,j)=>({runDay:p.runDay,bookingDay:p.day,slot:j.slot,tabId:j.tabId});
// waiting：这些状态表示该时段仍占着页面或仍在流水线中，必须等它结束才能开启下一个时段。
const waiting=j=>['navigating','executing','loading','awaiting_manual_submit','submitted','challenge_pending','request_sent','captcha'].includes(j.status);
const queued=j=>j.status==='queued'||j.status==='prepared';
// 记录时段结果：同一预约日、同一时段先删后写只保留最新一条，整体最多 40 条。
// 待核实记录只用于展示和回看。
function remember(s,p,j,status){
  const slot=j.slot;
  s.records=(s.records||[]).filter(r=>!(r.day===p.day&&r.slot[0]===slot[0]&&r.slot[1]===slot[1]));
  s.records.push({day:p.day,slot:[slot[0],slot[1]],status,sent:status==='待核实',token:j.token,at:Date.now()});
  s.records=s.records.slice(-40);
}
// 重建 check 闹钟：取所有仍在等待的时段里最近的 deadline，没有则直接清掉闹钟。
async function scheduleCheck(s){
  const dates=[s.plan,s.quickPlan].filter(Boolean).flatMap(p=>(p.jobs||[]).filter(waiting)
    .map(j=>j.deadline||p.startAt+240000));
  if(dates.length)await chrome.alarms.create('check',{when:Math.max(Date.now()+100,Math.min(...dates))});
  else await chrome.alarms.clear('check');
}
// 统一的通知出口，固定标题与图标，文案由调用方给出。
async function notify(text){
  await chrome.notifications.create({type:'basic',iconUrl:'icon.png',title:'自习室助手',message:text});
}
// 每个时段一个固定 id，重复提醒时复用同一条通知而不是不断堆叠。
const captchaNoticeId=j=>`seat-captcha-${j.token}`;
// 将选座标签页带到前台，不请求改变窗口尺寸或状态。
async function showReservationTab(tab){
  if(!tab.active)await chrome.tabs.update(tab.id,{active:true}).catch(()=>{});
  if(tab.windowId!==undefined)await chrome.windows.update(tab.windowId,{focused:true}).catch(()=>{});
}
async function alertCaptcha(j){
  const tab=j.tabId?await chrome.tabs.get(j.tabId).catch(()=>null):null;
  if(tab)await showReservationTab(tab);
  await chrome.notifications.create(captchaNoticeId(j),{type:'basic',iconUrl:'icon.png',
    title:'需要人工验证码',message:`${j.slot.join('–')}：请在30秒内完成验证`,priority:2,requireInteraction:true});
}
async function stopCaptchaAlert(j){
  await chrome.notifications.clear(captchaNoticeId(j)).catch(()=>{});
}
// 每日提醒复用计划的预检提前量和时刻计算。
async function remindSchedule(s){
  if(!s.daily){await chrome.alarms.clear('remind');return;}
  await Seat.loadConfig();
  const minutes=s.preflightMinutes??s.plan?.preflightMinutes??await Seat.preflightSetting();
  const day=Seat.day(), today=Seat.preflightTime(day,minutes).at;
  const when=Date.now()<today?today:Seat.preflightTime(Seat.next(day),minutes).at;
  await chrome.alarms.create('remind',{when});
}
// 单个时段从开始执行到判超时的上限（300 秒）。超时后按“有无提交证据”区分为待核实或失败。
const SLOT_TIMEOUT=300000;
const seatPriority=Seat.seatPool();
// 统一的进度文案前缀：“第几个时段”，再拼上正在做的动作。
const progress=(p,j)=>`第${p.jobs.indexOf(j)+1}/${p.jobs.length}个时段`;
// terminal：结果已确定、不会再被推进的状态。
const terminal=j=>['success','failed','unknown','cancelled'].includes(j.status);
// 是否已向官网发出过正式请求：有显式布尔标记就直接用，否则回退检查 timeline 里是否有 http_request。
// 这是区分“可能已提交（待核实）”与“确实没提交（失败）”的唯一依据。
const hasSubmissionEvidence=j=>j.submissionEvidence??(j.timeline||[]).some(e=>e.event==='http_request');
// 上一个时段结束后复用标签页并重新加载官网数据。
// ready 消息与派发共用串行队列，等 tabId 和 navigating 状态落盘后才会处理。
async function nextSlot(s,p,previousTab){
  const closeTab=()=>previousTab?chrome.tabs.remove(previousTab).catch(()=>{}):undefined;
  if(!p||p.cancelled||p.blocked){await closeTab();return;}
  if(p.jobs.some(waiting))return;
  // prepared 仅用于兼容旧版本已落盘的计划；当前版本不再产生该状态。
  const j=p.jobs.find(x=>x.status==='queued'||x.status==='prepared')??p.jobs.find(x=>x.status==='retry_queued');
  if(!j){await closeTab();p.done=true;audit('serial_done',{runDay:p.runDay});await flushLogs();await save(s);return;}
  if(j.status==='retry_queued'){
    if(j.afterSeat!=null){
      j.conflictSeats??=[j.afterSeat];
      delete j.afterSeat;
    }
    j.token=crypto.randomUUID();
    delete j.submissionEvidence;
  }
  const url=p.selectionUrl??Seat.url(p.day);
  j.startedAt=Date.now();j.deadline=j.startedAt+SLOT_TIMEOUT;
  let tab;
  try{
    const reused=previousTab?await chrome.tabs.get(previousTab).catch(()=>null):null;
    tab=reused||await chrome.tabs.create({url,active:true});
    void showReservationTab(tab);
    j.tabId=tab.id;j.status='navigating';j.message=`${progress(p,j)}：正在进入 ${p.day} 选座页`;
    audit('serial_dispatch',{...jobInfo(p,j),index:p.jobs.indexOf(j),total:p.jobs.length});
    if(reused)await chrome.tabs.reload(tab.id);
    await save(s);
    void scheduleCheck(s).catch(console.error);
    audit('navigation_requested',jobInfo(p,j));
  }catch(e){
    j.status='failed';j.message=`${progress(p,j)}：标签页打开失败`;
    await save(s);
    audit('navigation_failed',jobInfo(p,j));
    if(tab)await chrome.tabs.remove(tab.id).catch(()=>{});
    await nextSlot(s,p);
  }
}
// 时段收尾：落盘后将标签页移交给下一段，最后一段结束后关闭。
// 若结果不确定但存在提交证据，按“待核实”记入 records，供事后核对。
async function finishSlot(s,p,j,status,message){
  if(j.pipelineDone)return;
  void stopCaptchaAlert(j);
  j.pipelineDone=status!=='retry_queued';
  j.status=status;j.message=message||j.message;
  if(status==='unknown'&&hasSubmissionEvidence(j))remember(s,p,j,'待核实');
  const tab=j.tabId;delete j.tabId;
  const continueInTab=tab&&!p.cancelled&&p.jobs.some(o=>['queued','prepared','retry_queued'].includes(o.status));
  if(tab&&!continueInTab)await chrome.tabs.remove(tab).catch(()=>{});
  audit('slot_finished',{...jobInfo(p,j),tabId:tab,status});
  await save(s);
  if(status==='failed'||status==='unknown')void notify(`${j.slot.join('–')}：${j.message}`).catch(console.error);
  await nextSlot(s,p,continueInTab?tab:undefined);
}
// fire 闹钟入口：只在开抢时刻触发。
// 迟到 60 秒以内仍允许执行；超过则视为错过窗口，整批未提交的时段直接判失败，避免在错误时间点提交。
async function fire(s){
  const p=s.plan;
  if(!p||p.cancelled||p.done||p.blocked||p.jobs?.some(waiting))return;
  const now=Date.now();
  if(p.runDay!==Seat.day(now))return;
  if(now<p.startAt)return;
  if(now>p.startAt+60000){
    for(const j of p.jobs||[])if(['queued','prepared'].includes(j.status)){j.status='failed';j.message=`错过${Seat.fireTime(p.runDay)}执行窗口，未提交`;}
    await save(s);audit('missed_deadline',{runDay:p.runDay,lateMs:now-p.startAt});return;
  }
  if(p.day!==Seat.bookingDay(p.runDay))return blockPlan(s,p,'目标日期已调整，请重新保存预约设置');
  if(!p.officialPreflightPassed)return blockPlan(s,p,'开抢前未完成官网预约预检');
  await startPlan(s,'alarm');
}
async function startPlan(s,trigger,p=s.plan){
  audit('serial_start',{runDay:p.runDay,count:p.jobs.filter(queued).length,scheduledAt:p.startAt,
    lateMs:Date.now()-p.startAt,trigger});
  await nextSlot(s,p);
}
// 只查询官网“查看预约情况”使用的当前预约列表，不创建页面。
async function officialReservations(day){
  const url=new URL('https://office.chaoxing.com/data/apps/seatengine/index');
  url.search=new URLSearchParams({seatId:'105',seatIdEnc:'9dffbb2440d6a600',r:String(Math.random())});
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),5000);
  try{
    const response=await fetch(url,{credentials:'include',cache:'no-store',redirect:'error',signal:controller.signal});
    if(!response.ok)throw Error('官网查询失败');
    const result=await response.json();
    if(result.success!==true||!Array.isArray(result.data?.curReserves))throw Error('官网记录格式异常');
    const clock=value=>{
      if(typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value))return value.slice(0,5);
      const ms=Number(value);
      if(!Number.isSafeInteger(ms)||ms<1e12||ms>=1e13)throw Error('官网记录时间异常');
      return new Date(ms+8*3600000).toISOString().slice(11,16);
    };
    return result.data.curReserves.flatMap(record=>{
      if(typeof record?.today!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(record.today))throw Error('官网记录日期异常');
      if(record.today!==day)return [];
      const span=[clock(record.startTime),clock(record.endTime)];
      if(span[0]>=span[1])throw Error('官网记录时间异常');
      return [span];
    });
  }finally{clearTimeout(timeout);}
}
async function blockPlan(s,p,reason){
  p.blocked=true;p.blockReason=reason;p.blockedAt=Date.now();
  for(const j of (p.jobs||[]).filter(j=>['queued','prepared'].includes(j.status)))
    j.message=`${progress(p,j)}：预检未通过，未提交（${reason}）`;
  await save(s);
  await chrome.alarms.clear('fire');
  await chrome.alarms.clear('preflight');
  audit('preflight_blocked',{runDay:p.runDay,bookingDay:p.day,reason});
  await notify(`预检未通过：${reason}。开抢时不会自动开页，请重新确认计划。`);
  return {ok:false,reason};
}
// 开抢前预检只读取计划和官网数据。落盘仅用于补齐旧计划与记录预检结论。
async function preflight(s){
  const p=s.plan;
  if(!p||p.cancelled||p.done||p.blocked||p.officialPreflightPassed)return;
  if(p.jobs?.some(j=>!queued(j)))return;
  await Seat.loadConfig();
  const today=Seat.day();
  if(p.runDay!==today)return blockPlan(s,p,`计划的运行日不是今天（${p.runDay}）`);
  if(p.day!==Seat.bookingDay(today))return blockPlan(s,p,`预约日期不匹配（${p.day}）`);
  const base=Seat.at(today,'19:00');
  if(!Number.isFinite(p.startAt)||p.startAt<base||p.startAt>base+60000)
    return blockPlan(s,p,'开抢时刻不合理，应在 19:00:00–19:01:00');
  const dayStart=p.dayStart??Seat.dayStart,dayEnd=p.dayEnd??Seat.dayEnd;
  try{
    if(!p.jobs?.length||!p.jobs.every(j=>Array.isArray(j.sourceSlots)&&j.sourceSlots.length)){
      const merged=Seat.normalizeSlots(p.originalSlots?.length?p.originalSlots:p.jobs?.map(j=>j.slot),dayStart,dayEnd);
      p.jobs=merged.map((item,index)=>({...item,token:crypto.randomUUID(),status:'queued',
        message:`第${index+1}/${merged.length}个时段：已确认，等待${Seat.fireTime(p.runDay)}开抢`}));
      p.planVersion=3;
    }else Seat.validate(p.jobs.map(j=>j.slot),dayStart,dayEnd);
    Seat.validateBookingJobs(p.jobs);
  }catch(e){return blockPlan(s,p,e.message);}
  p.dayStart=dayStart;p.dayEnd=dayEnd;
  try{
    const records=await officialReservations(p.day);
    for(const j of p.jobs){
      const overlaps=records.filter(slot=>Seat.overlaps(slot,j.slot));
      if(overlaps.length)audit('preflight_existing_appointments',{...jobInfo(p,j),overlaps});
    }
  }catch{
    audit('preflight_appointments_unavailable',{runDay:p.runDay,bookingDay:p.day});
  }
  p.selectionUrl=Seat.url(p.day);
  for(const job of p.jobs)job.timeCells=Seat.timeCells(job.slot);
  p.officialPreflightPassed=true;
  await save(s);
  audit('preflight_passed',{runDay:p.runDay,bookingDay:p.day,slots:p.jobs.map(j=>j.slot)});
  return {ok:true};
}
// 单独保存即时任务，定时闹钟仍然只读取 s.plan。
function displayedPlan(s){
  const {plan,quickPlan}=s;
  if(!quickPlan||plan?.jobs?.some(waiting))return plan;
  if(quickPlan.jobs.some(waiting))return quickPlan;
  if(plan&&!plan.cancelled&&!plan.done&&!plan.blocked&&plan.jobs?.some(queued))return plan;
  return plan?.startAt>quickPlan.startAt?plan:quickPlan;
}
function planForTab(s,id){
  return id&&s.quickPlan?.jobs.some(j=>j.tabId===id)?s.quickPlan:s.plan;
}
async function runNow(s,slots){
  if([s.plan,s.quickPlan].some(p=>p?.jobs?.some(waiting)))throw Error('已有时段正在预约，请等本轮结束');
  const startAt=Date.now(),day=Seat.reservationDay(startAt);
  await Seat.loadConfig();
  const jobs=Seat.validateBookingJobs(Seat.normalizeSlots(slots));
  const p=s.quickPlan={runDay:Seat.day(startAt),day,startAt,selectionUrl:Seat.url(day),
    originalSlots:slots,jobs:jobs.map(item=>({...item,timeCells:Seat.timeCells(item.slot),
      token:crypto.randomUUID(),status:'queued',message:'等待进入官网选座页'}))};
  audit('run_now_requested',{runDay:p.runDay,bookingDay:day});
  await startPlan(s,'run-now',p);
  return {ok:true};
}
// 启动自检：service worker 被回收后重新拉起时，恢复提醒闹钟并接续当天的计划。
// 兼容旧版本遗留的 captcha 状态；若尚未到开抢时间，则补建 fire 闹钟。
async function boot(){
  audit('background_boot',{version:chrome.runtime.getManifest().version});
  const s=await state();await remindSchedule(s);
  const p=s.plan;
  if(p&&!p.cancelled&&p.runDay===Seat.day()){
    const legacy=p.jobs?.find(j=>j.status==='captcha');
    if(legacy){
      const uncertain=hasSubmissionEvidence(legacy);
      await finishSlot(s,p,legacy,uncertain?'unknown':'failed',uncertain
        ?'该时段可能已提交，请先在官网核实'
        :'验证码未完成，未提交；已继续下一时段');
      return;
    }
    if(Date.now()<p.startAt){
      // 已移除18:59准备阶段：开抢前不打开任何选座页。
      await chrome.alarms.clear('prepare');
      if(p.blocked){
        // 预检已判不可执行：不恢复开抢闹钟。
        await chrome.alarms.clear('fire');
        await chrome.alarms.clear('preflight');
      }else{
        await chrome.alarms.create('fire',{when:p.startAt});
        if(!p.officialPreflightPassed){
          await Seat.loadConfig();
          const minutes=p.preflightMinutes??s.preflightMinutes??await Seat.preflightSetting();
          const at=p.preflightAt??Seat.preflightTime(p.runDay,minutes,p.startAt).at;
          if(at>Date.now())await chrome.alarms.create('preflight',{when:at});
          else await preflight(s);
        }
      }
    }else await fire(s);
  }
}
// 消息总入口：按 message.type 分发。
async function handle(message,sender){
  // 大部分操作只允许扩展面板发起，避免任意网页伪造消息改动计划或清理标记。
  const fromPopup=sender.url===chrome.runtime.getURL('popup.html');
  if(['state','arm','run-now','retry','cancel','daily','manual','scan','attach','clear-local'].includes(message.type)&&!fromPopup)throw Error('此操作仅允许从扩展面板发起');
  const s=await state();
  const p=sender.tab&&!fromPopup?planForTab(s,sender.tab.id):
    ['retry','cancel'].includes(message.type)?displayedPlan(s):s.plan;
  switch(message.type){
    case 'state':return {...s,plan:displayedPlan(s)};
    case 'run-now':return runNow(s,message.slots);
    // 按原日期和时段再走一次官网提交。
    case 'retry':{
      const j=p?.jobs?.[message.index];
      if(!j||!terminal(j))throw Error('只有已结束的时段可以重试');
      if(p.jobs.some(waiting))throw Error('已有时段正在执行，请等它结束后再重试');
      audit('retry_requested',{...jobInfo(p,j),previousStatus:j.status,previousMessage:j.message});
      // 先注销旧任务，旧页面的迟到事件不能被归到新尝试。
      const oldTab=j.tabId;
      j.token=crypto.randomUUID();j.retryCount=(j.retryCount||0)+1;j.retryAt=Date.now();
      j.status='retry_preparing';j.message='正在重新打开原预约日期';
      delete j.tabId;delete j.pipelineDone;delete j.submissionEvidence;p.cancelled=false;await save(s);
      if(oldTab)await chrome.tabs.remove(oldTab).catch(()=>{});
      try{
        const tab=await chrome.tabs.create({url:Seat.url(p.day),active:true});
        void showReservationTab(tab);
        j.tabId=tab.id;j.status='navigating';j.deadline=Date.now()+SLOT_TIMEOUT;
        delete j.afterSeat;
        delete j.conflictSeats;
        await save(s);
        audit('retry_dispatched',jobInfo(p,j));await scheduleCheck(s);
      }catch(e){
        if(j.tabId)await chrome.tabs.remove(j.tabId).catch(()=>{});
        delete j.tabId;
        j.status='failed';j.message='重试页面未能打开：'+e.message;await save(s);throw e;
      }
      return;
    }
    // 确认并锁定当天的生产计划，同时创建开抢时刻的 fire 闹钟。
    case 'arm':{
      await Seat.loadConfig();
      // 用户确认阶段就完成合并，之后派发与提交直接使用 jobs，不再做任何计算。
      const normalized=Seat.validateBookingJobs(Seat.normalizeSlots(message.slots));
      const today=Seat.day(), day=Seat.bookingDay(today), startAt=Seat.openAt(today);
      const minutes=message.preflightMinutes??await Seat.preflightSetting();
      if(!Seat.validPreflightMinutes(minutes))throw Error('预检提前量须为 1–30 的整数分钟');
      s.preflightMinutes=minutes;
      const started=p?.runDay===today&&p.jobs?.some(waiting);
      if(Date.now()>=startAt||started){
        await save(s);
        await remindSchedule(s);
        return {armed:false};
      }
      if(p?.runDay===today&&p.day===day&&!p.cancelled&&!p.blocked&&!p.done&&p.jobs?.every(queued)
          &&p.startAt===startAt&&p.preflightMinutes===minutes
          &&p.dayStart===Seat.dayStart&&p.dayEnd===Seat.dayEnd
          &&JSON.stringify(p.originalSlots)===JSON.stringify(message.slots)){
        await save(s);
        await remindSchedule(s);
        return {armed:true};
      }
      const pre=Seat.preflightTime(today,minutes);
      s.plan={planVersion:3,runDay:today,day,startAt,cancelled:false,
        dayStart:Seat.dayStart,dayEnd:Seat.dayEnd,selectionUrl:Seat.url(day),
        preflightMinutes:minutes,preflightAt:pre.at,preflightClamped:pre.clamped,
        originalSlots:message.slots.map(slot=>[...slot]),jobs:normalized.map((item,index)=>({
          slot:item.slot,sourceSlots:item.sourceSlots,timeCells:Seat.timeCells(item.slot),token:crypto.randomUUID(),status:'queued',
          message:`第${index+1}/${normalized.length}个时段：已确认，等待${Seat.fireTime(today)}开抢`}))};
      await save(s);
      audit('plan_confirmed',{runDay:today,bookingDay:s.plan.day,originalSlots:s.plan.originalSlots,
        slots:normalized.map(item=>item.slot),scheduledAt:startAt,
        dayStart:Seat.dayStart,dayEnd:Seat.dayEnd,preflightMinutes:minutes,preflightAt:pre.at});
      await chrome.alarms.clear('prepare');
      await chrome.alarms.create('fire',{when:startAt});
      // 预检闹钟跟随开抢时刻：即使确认时已过预检点，也会立刻补跑一次。
      await chrome.alarms.create('preflight',{when:Math.max(Date.now()+100,pre.at)});
      await remindSchedule(s);
      return {armed:true};
    }
    // 清理扩展自己写在官网页面 localStorage 里的预约标记（key 形如 seat-extension:日期:时段）。
    case 'clear-local':{
      // 只清理扩展自己的预约标记；不触碰官网预约、Cookie、登录态或其他站点数据。
      s.records=(s.records||[]).filter(r=>r.status==='成功');
      let tabs=await chrome.tabs.query({url:'https://office.chaoxing.com/front/third/apps/seatengine/select*'});
      let created=null;
      if(!tabs.length){
        created=await chrome.tabs.create({url:Seat.url(Seat.day()),active:false});
        const deadline=Date.now()+20000;
        while(Date.now()<deadline){
          const tab=await chrome.tabs.get(created.id).catch(()=>null);
          if(tab?.status==='complete'){tabs=[tab];break;}
          await new Promise(r=>setTimeout(r,100));
        }
      }
      let removed=0;
      for(const tab of tabs){
        const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:()=>{
          let count=0;
          for(let i=localStorage.length-1;i>=0;i--){
            const key=localStorage.key(i);
            // 只匹配生产记录键的固定格式：seat-extension:YYYY-MM-DD:HH:MM-HH:MM。
            if(!/^seat-extension:\d{4}-\d{2}-\d{2}:\d{2}:\d{2}-\d{2}:\d{2}$/.test(key||''))continue;
            let record=null;try{record=JSON.parse(localStorage.getItem(key));}catch{}
            if(record?.status==='成功')continue;
            localStorage.removeItem(key);count++;
          }
          return count;
        }});
        removed+=Number(result?.result||0);
      }
      if(created)await chrome.tabs.remove(created.id).catch(()=>{});
      await save(s);audit('local_markers_cleared',{removed});
      return {removed};
    }
    // 开关每日预约提醒。
    case 'daily':s.daily=!!message.enabled;await save(s);await remindSchedule(s);return;
    // 取消当天计划：未开始的时段标为已取消，通知已打开页面停止，最后清掉 fire 闹钟。
    case 'cancel':{
      if(!p)return;
      p.cancelled=true;
      for(const j of p.jobs||[]){
        if(['queued','prepared','retry_queued','navigating'].includes(j.status)){j.status='cancelled';j.message='已取消，未提交';}
        if(j.tabId)await chrome.tabs.sendMessage(j.tabId,{type:'cancel-page'}).catch(()=>{});
      }
      await save(s);audit('cancel_requested',{runDay:p.runDay});
      if(p===s.quickPlan)return;
      await chrome.alarms.clear('fire');await chrome.alarms.clear('preflight');return;
    }
    // 手动帮选：打开当天的选座页并登记为手动标签页，页面就绪后注入手动模式脚本。
    case 'manual':{
      const tab=await chrome.tabs.create({url:Seat.url(Seat.day())});
      void showReservationTab(tab);
      s.manualTabs=[...(s.manualTabs||[]),tab.id];await save(s);return;
    }
    // 可用性扫描：后台开一个页面读取官网座位状态，结果写入 lastAvailabilityScan 供面板展示。
    case 'scan':{
      const day=Seat.day(), startedAt=Date.now();
      const scan={day,startedAt,status:'running'};
      const saveScan=details=>chrome.storage.local.set({lastAvailabilityScan:{...scan,...details}});
      await saveScan({});
      let tab;
      try{
        await Seat.loadConfig();
        const [open,end]=Seat.bounds();
        const start=Math.max(open,Math.ceil((startedAt-Seat.at(day,'00:00'))/900000)*15);
        if(start+60>end){await saveScan({status:'done',slots:[]});return;}
        tab=await chrome.tabs.create({url:'about:blank',active:false});
        const url=Seat.url(day);
        await chrome.tabs.update(tab.id,{url});
        const deadline=Date.now()+20000;
        while(Date.now()<deadline){
          const current=await chrome.tabs.get(tab.id).catch(()=>null);
          if(!current)throw Error('查询页已关闭');
          if(current.status==='complete'&&current.url!=='about:blank')break;
          await new Promise(r=>setTimeout(r,100));
        }
        const [out]=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:async args=>{
          const pause=ms=>new Promise(r=>setTimeout(r,ms));
          const wait=async(fn,ms=12000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=fn();if(v)return v;await pause(100);}throw Error('官网页面未就绪，请确认登录状态');};
          const clock=n=>`${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`;
          const vm=await wait(()=>document.querySelector('.order')?.__vue__?.dynamicTimes?.length&&document.querySelector('.order').__vue__);
          if(vm.chosedDay!==args.day)throw Error('官网显示的日期与查询日期不一致');
          let start=args.start,found=[];
          while(start+60<=args.end&&found.length<3){
            if(!vm.timesShow&&typeof vm.openTimes==='function')vm.openTimes();
            await wait(()=>vm.timesShow&&vm.getUseTimeStatus&&vm.dynamicTimes?.length);
            const names=Array.from({length:4},(_,i)=>`${clock(start+i*15)}-${clock(start+(i+1)*15)}`);
            const indices=names.map(name=>vm.dynamicTimes.findIndex(t=>t.time===name));
            if(indices.every(i=>i>=0&&vm.dynamicTimes[i].cls!=='noSelect')){
              vm.choseTime(vm.dynamicTimes[indices[0]],indices[0]);
              vm.choseTime(vm.dynamicTimes[indices[3]],indices[3]);
              const chosen=vm.dynamicChosedTimeInfo;
              if(chosen?.startTime!==clock(start)||chosen?.endTime!==clock(start+60))
                throw Error('官网未选中完整的一小时时段');
              vm.confirmTime(1);await vm.$nextTick();
              await wait(()=>!vm.timesShow&&vm.getUsedSeatNumStatus&&
                vm.chosedTimeInfo?.startTime===clock(start)&&vm.chosedTimeInfo?.endTime===clock(start+60));
              // 官网在座位图模式下单独更新占用状态，普通列表不能作为依据。
              const mapSeats=vm.drawSeatMode===1?vm.drawSeatList:vm.drawSeatMode===2?vm.seatGridList:null;
              const usesMap=vm.drawSeatMode===1||vm.drawSeatMode===2;
              const seats=usesMap?mapSeats:vm.dynamicSeatNums;
              if(!Array.isArray(seats))throw Error('官网没有返回座位列表');
              const free=[...new Set(seats
                .filter(seat=>usesMap?[0,1].includes(Number(seat.reserveStatus)):
                  seat.cls!=='noSelect'&&seat.cls!=='orange')
                .map(seat=>parseInt(seat.seatNum,10)).filter(Number.isFinite))];
              if(free.length){
                found.push({slot:[clock(start),clock(start+60)],freeSeats:free.length,
                  preferredSeats:args.seats.filter(n=>free.includes(n)).slice(0,5)});
                start+=60;continue;
              }
            }
            start+=15;
          }
          return found;
        },args:[{day,start,end,seats:Seat.seatPool()}]});
        if(!Array.isArray(out?.result))throw Error('未能读取官网座位状态，请检查登录后重试');
        await saveScan({status:'done',slots:out.result});
      }catch(e){
        await saveScan({status:'failed',error:e.message});
      }finally{if(tab)await chrome.tabs.remove(tab.id).catch(()=>{});}
    }
    // 接管当前已打开且正好是选座页的标签页，注入手动模式，不新建页面。
    case 'attach':{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      const target=new URL(Seat.base);
      const current=tab?.url?new URL(tab.url):null;
      if(current?.origin!==target.origin||current.pathname!==target.pathname||
          current.searchParams.get('id')!==target.searchParams.get('id')){
        return {attached:false};
      }
      await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:seatPageTask,args:[{mode:'manual',seats:seatPriority}]});
      return {attached:true};
    }
    // 页面就绪上报：这是自动/生产流程注入 seatPageTask 的唯一入口。
    // runner.js 由 background 顶部的 importScripts 加载，seatPageTask 随 executeScript 以函数体形式注入页面 MAIN world。
    case 'ready':{
      const id=sender.tab?.id;
      if(!id)return;
      const j=p?.jobs?.find(x=>x.tabId===id);
      // 手动帮选的页面不是计划任务，命中 manualTabs 时只需注入手动模式。
      if(s?.manualTabs?.includes(id)&&sender.url===Seat.url(Seat.day())){
        await chrome.scripting.executeScript({target:{tabId:id},world:'MAIN',func:seatPageTask,args:[{mode:'manual',seats:seatPriority}]});
        return;
      }
      // 只有“导航中”的计划任务才接受注入；重复 ready、已取消或 URL 不符的一律忽略。
      if(!j||j.status!=='navigating'||p.cancelled||sender.url!==(p.selectionUrl??Seat.url(p.day)))return;
      audit('page_ready',{...jobInfo(p,j),status:j.status});
      j.status='executing';j.message=`${progress(p,j)}：正在选择时间和座位`;
      audit('injection_started',jobInfo(p,j));
      try{
        // job 各字段含义：mode 区分自动/手动；token 让页面事件能对回本时段；
        // timeCells/slot/day 是已准备的时间格、时段和预约日期。
        // captchaTimeoutMs 控制验证码等待上限。
        const inject=chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:'MAIN',injectImmediately:true,
          func:seatPageTask,args:[{
            mode:'auto',token:j.token,slot:j.slot,timeCells:j.timeCells??Seat.timeCells(j.slot),day:p.day,
            seats:seatPriority.slice(seatPriority.indexOf(j.conflictSeats?.at(-1))+1),
            captchaTimeoutMs:j.captchaTimeoutMs,conflictSeats:j.conflictSeats}]});
        await Promise.all([inject,save(s).catch(console.error)]);
      }catch(e){
        await finishSlot(s,p,j,'failed','未能启动选座助手，未提交。');
      }
      return;
    }
    // 页面阶段追踪：同样按 tabId + token 定位，token 不匹配的迟到事件直接丢弃。
    // 只接受白名单内的阶段；details 仅保留数值、布尔和截断后的短文本，避免页面数据污染日志。
    case 'trace':{
      const j=p?.jobs?.find(x=>x.tabId===sender.tab?.id&&x.token===message.token);
      if(!j || !['page_initialized','time_selected','seat_selected','submit_call','submit_page_handler','submit_direct','submit_direct_failed','submit_button_click','submit_button_event','submit_confirm_click','submit_error','captcha_detected','captcha_reminder','captcha_timeout','captcha_cleared','request_sent','http_request','http_response'].includes(message.phase))return;
      const d=message.details||{},safe={};
      for(const k of ['pageAt','elapsedMs','durationMs','remainingMs','httpStatus','seat','attempt','round'])if(Number.isFinite(d[k]))safe[k]=d[k];
      if(typeof d.success==='boolean')safe.success=d.success;
      if(message.phase==='submit_button_event'&&typeof d.trusted==='boolean')safe.trusted=d.trusted;
      if(typeof d.message==='string')safe.message=d.message.slice(0,200);
      if(typeof d.stack==='string')safe.stack=d.stack.slice(0,300);
      if(typeof d.text==='string')safe.text=d.text.slice(0,20);
      // 只把 http_request 记为提交证据；官网明确返回“已被预约/已被占用”时撤销该证据。
      const evidence=j.submissionEvidence;
      if(message.phase==='http_request')j.submissionEvidence=true;
      if(message.phase==='http_response'&&safe.success===false&&/已被预约|已被占用/.test(safe.message||''))
        j.submissionEvidence=false;
      if(j.submissionEvidence!==evidence)await save(s);
      if(message.phase==='captcha_detected')await alertCaptcha(j);
      else if(['captcha_timeout','captcha_cleared','request_sent','http_request','http_response'].includes(message.phase))
        await stopCaptchaAlert(j);
      audit(message.phase,{...jobInfo(p,j),...safe});return;
    }
    // 页面最终结果上报：终态交给 finishSlot 收尾，中间态只更新状态与面向用户的进度文案。
    // 文案统一为“第几个时段：正在做什么”；已有成功记录或可能已提交导致的跳过属于正常跳过，不应说成失败。
    case 'result':{
      const j=p?.jobs?.find(x=>x.tabId===sender.tab?.id&&x.token===message.token);
      if(!j||terminal(j)||j.status==='retry_queued')return;
      if(message.status==='seat_conflict'){
        const conflicts=j.conflictSeats??=[];
        const index=seatPriority.indexOf(message.seat);
        if(index<0||conflicts.includes(message.seat))return;
        if(index===seatPriority.length-1){
          await finishSlot(s,p,j,'failed','优先级列表已用完，未能预约该时段。');
          return;
        }
        conflicts.push(message.seat);
        await finishSlot(s,p,j,'retry_queued',`${message.seat}号已被占用，首轮结束后查询下一候选座位。`);
        return;
      }
      if(!['submitted','challenge_pending','request_sent','success','failed','unknown'].includes(message.status))return;
      audit('page_result',{...jobInfo(p,j),status:message.status,message:String(message.message||'').slice(0,300),
        pageAt:Number.isFinite(message.pageAt)?message.pageAt:null});
      const text=String(message.message||'').slice(0,300);
      // 保留官网给出的拒绝原因（如“已被预约”），供面板展示，不要被后续文案覆盖。
      if(['failed','unknown'].includes(message.status))j.failure=text;
      if(['success','failed','unknown','cancelled'].includes(message.status)){
        // 串行流水线：结果确定后关闭本时段页面并推进到下一个时段。
        await finishSlot(s,p,j,message.status,
          ['failed','unknown'].includes(message.status)?text:`${progress(p,j)}：${text}`);
        return;
      }
      j.status=message.status;
      j.message=message.status==='challenge_pending'||message.status==='captcha'
        ?`${progress(p,j)}：等待你完成验证码（${text}）`:`${progress(p,j)}：${text}`;
      await save(s);
      return;
    }
  }
}
// 所有消息统一进串行队列处理，保证状态不会被并发读改写；异步结果通过 reply 回传。
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  enqueue(()=>handle(message,sender)).then(data=>reply({ok:true,data}),async e=>{
    audit('handler_error',{operation:String(message.type||'').slice(0,40),message:e.message});
    reply({ok:false,error:e.message});
  });return true;
});
// 闹钟统一入口：remind 弹提醒、fire 开抢、check 做单时段超时的兜底。
chrome.alarms.onAlarm.addListener(alarm=>enqueue(async()=>{
  const s=await state();
  audit('alarm_fired',{name:alarm.name,scheduledAt:alarm.scheduledTime,lateMs:Date.now()-alarm.scheduledTime});
  if(alarm.name==='remind'){
    if(s.daily){await chrome.windows.create({url:chrome.runtime.getURL('popup.html'),type:'popup',width:560,height:780});await remindSchedule(s);}
  }else if(alarm.name==='fire')await fire(s);
  else if(alarm.name==='preflight')await preflight(s);
  else if(alarm.name==='check'){
    for(const p of [s.plan,s.quickPlan].filter(Boolean)){
      const j=p.jobs?.find(waiting);
      if(j&&Date.now()>=(j.deadline||p.startAt+SLOT_TIMEOUT)){
        // 单时段整体超时：只有正式请求证据才待核实；验证码本身不算提交证据。
        audit('result_timeout',jobInfo(p,j));
        const uncertain=hasSubmissionEvidence(j);
        await finishSlot(s,p,j,uncertain?'unknown':'failed',uncertain
          ?'该时段可能已提交，请先在官网核实'
          :(j.status==='challenge_pending'||j.status==='captcha'
            ?'验证码未完成，未提交；已继续下一时段'
            :'该时段没有提交成功，可重新尝试'));
      }
    }
    await save(s);await scheduleCheck(s);
  }
}));
// 标签页被用户关闭：清掉手动标签页记录，并把该时段按“有无提交证据”正常收尾。
chrome.tabs.onRemoved.addListener(id=>enqueue(async()=>{
  const s=await state(),p=planForTab(s,id);
  s.manualTabs=(s.manualTabs||[]).filter(tabId=>tabId!==id);
  const j=p?.jobs.find(x=>x.tabId===id);
  if(j&&!['success','failed','unknown','cancelled'].includes(j.status)){
    audit('tab_closed',{...jobInfo(p,j),previousStatus:j.status});
    delete j.tabId;
    const uncertain=hasSubmissionEvidence(j);
    await finishSlot(s,p,j,uncertain?'unknown':'failed',uncertain
      ?'该时段可能已提交，请先在官网核实'
      :(j.status==='challenge_pending'||j.status==='captcha'
        ?'验证码未完成，未提交；已继续下一时段'
        :'该时段没有提交成功，可重新尝试'));
    return;
  }
  await save(s);
}));
// 安装/更新与浏览器启动都触发一次自检，恢复闹钟并接续当天计划。
chrome.runtime.onInstalled.addListener(()=>enqueue(boot));
chrome.runtime.onStartup.addListener(()=>enqueue(boot));
