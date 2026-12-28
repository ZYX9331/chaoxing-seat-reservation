/* 此函数通过 chrome.scripting 在官方页面 MAIN world 执行。只操作官方控件。 */
// 职责边界：只驱动官网已有控件和 Vue 方法，不伪造、不修改官网预约请求的签名与参数；
// 注入后调用立即返回，验证码、HTTP 请求和结果都在页面内继续等待，再通过事件回报扩展。
// job 由 background.js 组装，conflictSeats 是本时段已发生提交冲突的座位。
function seatPageTask(job) {
  // MAIN world 与官网共享全局对象；该标记拦住重复注入或用户重复点击，
  // 否则多个流程并行可能对同一时段重复提交。
  if(window.__seatExtensionRunning) return;
  window.__seatExtensionRunning=true;
  // 注入调用立即返回，验证码和响应等待在页面内继续。
  void (async()=>{
  let cancelled=false, submitted=false, response=null, sent=false, timer, ajaxHandler,sendHandler,submitClickHandler;
  const startedAt=Date.now(),requestTimes=new WeakMap();
  let wakeResult;
  const trace=(phase,details={})=>window.dispatchEvent(new CustomEvent('seat-helper-trace',
    {detail:{token:job.token,phase,details:{pageAt:Date.now(),elapsedMs:Date.now()-startedAt,...details}}}));
  // 取消只在尚未提交时生效：wait / checkSelection 会据此抛出“已取消”；
  // 一旦进入提交阶段（submitted=true），继续响应取消反而会掩盖已经发出的请求。
  window.addEventListener('seat-helper-cancel',()=>{cancelled=true;},{once:true});
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  const visible=e=>!!(e && e.getClientRects().length && getComputedStyle(e).visibility!=='hidden');
  // 座位列表来自官网 Vue：drawSeatMode 为 1/2 时是座位图（drawSeatList / seatGridList），
  // 其余情况是普通列表 dynamicSeatNums。
  const seatList=()=>vm?.drawSeatMode===1?vm.drawSeatList:
    vm?.drawSeatMode===2?vm.seatGridList:vm?.dynamicSeatNums;
  const t0=Date.now();
  // 面板挂在官网页面右上角展示当前阶段与错误原因；即使注入调用已返回，用户仍能看到进度。
  let panel,text;
  const showPanel=()=>{
    if(panel||!document.body)return;
    panel=document.createElement('section');
    panel.id='seat-extension-panel';
    panel.style.cssText='position:fixed;right:16px;top:16px;z-index:9999;background:#fff;color:#263047;border:1px solid #ddd;border-radius:9px;padding:14px;width:300px;box-sizing:border-box;font:14px/1.6 sans-serif;box-shadow:0 4px 20px #0002';
    // 主按钮样式与扩展弹窗一致：#6569ed 紫底白字；新增 hover / active / disabled。
    const style=document.createElement('style');
    style.textContent=`#seat-extension-panel .seat-primary{display:block;width:100%;box-sizing:border-box;min-height:48px;margin:10px 0 0;padding:10px 14px;border:0;border-radius:7px;background:#6569ed;color:#fff;font:inherit;font-size:14px;font-weight:600;line-height:1.4;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
  #seat-extension-panel .seat-primary:hover{background:#5458d6}
  #seat-extension-panel .seat-primary:active{background:#4549b8}
  #seat-extension-panel .seat-primary:disabled{background:#6569ed;opacity:.5;cursor:default}`;
    panel.append(style);
    const title=document.createElement('strong');title.textContent=job.mode==='manual'?'自习室助手 · 手动帮选':`自动预约 ${job.slot.join('–')}`;
    text=document.createElement('p');panel.append(title,text);document.body.append(panel);
  };
  const report=(status,message,seat)=>{
    if(status!=='seat_conflict')showPanel();
    if(text)text.textContent=message;
    window.dispatchEvent(new CustomEvent('seat-helper-result',{detail:{token:job.token,status,message,seat,pageAt:Date.now()}}));
  };
  let vm;
  // Vue 状态变化时直接唤醒，定时器仅兜底页面初始化和超时。
  const wait=async(check,ms=15000)=>{
    if(cancelled&&!submitted)throw Error('已取消，未提交');
    const ready=check();
    if(ready)return ready;
    return new Promise((resolve,reject)=>{
      const end=Date.now()+ms;
      const checkNow=()=>{
        try{
          if(cancelled&&!submitted)throw Error('已取消，未提交');
          const value=check();
          if(value){cleanup();resolve(value);}
          else if(Date.now()>=end)throw Error('等待官方页面超时，请检查登录和网页提示');
        }catch(e){cleanup();reject(e);}
      };
      const poll=setInterval(checkNow,30);
      const unwatch=vm?.$watch?.(check,checkNow);
      const cleanup=()=>{
        clearInterval(poll);unwatch?.();
        document.removeEventListener('DOMContentLoaded',checkNow);
        window.removeEventListener('seat-helper-cancel',checkNow);
      };
      if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',checkNow,{once:true});
      window.addEventListener('seat-helper-cancel',checkNow);
    });
  };
  // 每一步操作前校验：仍停留在指定自习室页面。
  const ensure=()=>{
    if(location.hostname!=='office.chaoxing.com' || new URL(location.href).searchParams.get('id')!=='11047') throw Error('页面已离开指定自习室');
  };
  // chosedDay / chosedTimeInfo 是官网当前待提交的日期与时段，chosedSeatNum 是已选座位号；
  // 提交前必须与计划完全一致，防止等待期间页面状态被用户或官网改动。
  const checkSelection=(seat,time=vm.chosedTimeInfo)=>{
    ensure();
    if(cancelled)throw Error('已取消，未提交');
    if(vm.chosedDay!==job.day||time?.startTime!==job.slot[0]||time?.endTime!==job.slot[1])
      throw Error('官网待提交时段已改变');
    if(Number(vm.chosedSeatNum)!==seat)throw Error('官网所选座位已改变');
  };
  const choose=async(excluded)=>{
    // getUsedSeatNumStatus 为真表示官网已刷新完占用状态，此刻的座位列表才可信。
    if(!vm.getUsedSeatNumStatus)await wait(()=>vm.getUsedSeatNumStatus);
    const seats=seatList();
    if(!Array.isArray(seats))throw Error('官方座位列表不可用');
    const byNumber=new Map(seats.map((item,index)=>[Number(item.seatNum),index]));
    const indices=job.seats.map(number=>byNumber.get(number));
    for(const index of indices){
      if(index===undefined)continue;
      const item=seats[index];
      const n=Number(item.seatNum);
      if(!Number.isSafeInteger(n)||n<=0||excluded?.has(n))continue;
      // 座位图用官网自己的 chooseDrawSeat / chooseGridSeat；普通列表用 choseSeat(item,index)。
      // 直接调用 Vue 方法可跳过 DOM 定位、滚动和遮挡问题，也更贴近官网真实行为。
      if(vm.drawSeatMode===1||vm.drawSeatMode===2){
        if(item.reserveStatus==null||![0,1].includes(Number(item.reserveStatus)))continue;
        if(vm.drawSeatMode===1)vm.chooseDrawSeat(null,item,index);
        else vm.chooseGridSeat(null,item,index);
      }else{
        if(item.cls==='noSelect'||item.cls==='orange')continue;
        vm.choseSeat(item,index);
      }
      if(Number(vm.chosedSeatNum)===n){trace('seat_selected',{seat:n,elapsedMs:Date.now()-t0});return n;}
    }
    throw Error('当前时段没有余下的可用座位');
  };
  const chooseTimes=async()=>{
    // chosedDay 是官网日期选择器的当前值；不符就停止，绝不能给错误日期提交。
    if(vm.chosedDay!==job.day)throw Error('日期不匹配，停止预约');
    // timesShow 表示时段面板是否展开；getUseTimeStatus 为真表示占用状态已加载。
    // dynamicTimes 是官网按 15 分钟切分的时段数组，元素含 time（如 "08:00-08:15"）和 cls。
    if(!vm.timesShow){vm.openTimes();await vm.$nextTick();}
    await wait(()=>vm.getUseTimeStatus && vm.dynamicTimes?.length);
    // 预约区间用首尾两个 15 分钟格表示：官网站选首格与尾格后会自动合并中间时段，
    // 所以只需定位 a 起点那一格和 b 终点那一格。
    const [a,b]=job.slot;
    const indices=[];
    for(const name of job.timeCells){
      const index=vm.dynamicTimes.findIndex(t=>t.time===name);
      if(index<0)throw Error('官网时间列表缺少该时段');
      if(vm.dynamicTimes[index].cls==='noSelect')throw Error('官网标记该时段不可预约');
      indices.push(index);
    }
    // 直接调用页面自身的选时段与确认逻辑，不再点击时间格和“确认”按钮。
    // choseTime(时段项, 索引) 只负责标记格子，confirmTime(1) 才把选择提交到页面状态。
    for(const index of indices)vm.choseTime(vm.dynamicTimes[index],index);
    // dynamicChosedTimeInfo 是官网根据已点格子推导出的区间；若与目标首尾不一致，
    // 说明中间夹了不可预约时段，必须停止。
    const chosen=vm.dynamicChosedTimeInfo;
    if(chosen && (chosen.startTime!==a || chosen.endTime!==b))throw Error('所选时间含不可预约区间');
    vm.confirmTime(1);
    // confirmTime(1) 后官网会收起面板并刷新 chosedTimeInfo 与座位占用状态，等这些都同步。
    await wait(()=>!vm.timesShow && vm.getUsedSeatNumStatus && vm.chosedTimeInfo?.startTime===a && vm.chosedTimeInfo?.endTime===b);
    trace('time_selected',{elapsedMs:Date.now()-t0});
  };
  // 提交流程已启动可由验证码或正式请求证明；“可能已提交”仍只认正式请求。
  // 官网 Vue 的 captchaShow 只表示验证码组件被唤起，不能证明请求已发出；
  // 这里改用 DOM 可见性判断，覆盖 iframe、数字验证和滑块等几种形态。
  const challengeVisible=()=>[...document.querySelectorAll(
    'iframe[src*="captcha"],.nvc_input,.number_validator_pop input,'+
    '#cxCaptcha iframe,#cxCaptcha input,#cxCaptcha button,#cxCaptcha canvas,#cxCaptcha img,'+
    '#cxCaptcha [role="slider"]'
  )].some(node=>visible(node)&&!node.closest('[hidden],[aria-hidden="true"]'));
  // “提交已启动”的三类证据：观察到 ajaxSend、验证码可见、已收到响应。
  // 仅函数调用没报错、或点了按钮，都不算请求已发出。
  const requestStarted=()=>sent||challengeVisible()||!!response;
  // 只处理官网“当前时段需签到”的预约确认，避免点击其他弹窗或验证码。
  const signInConfirmation=()=>{
    const text=/您预约的是当前时间段[，,]\s*需要在\s*\d+\s*分钟内签到[，,]\s*确认预约[？?]/;
    if(!document.body?.textContent.includes('您预约的是当前时间段'))return null;
    const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      if(!text.test(node.textContent)||!visible(node.parentElement))continue;
      for(let parent=node.parentElement;parent&&parent!==document.body;parent=parent.parentElement){
        const controls=[...parent.querySelectorAll('button,a,[role="button"],span,p')]
          .filter(el=>el.children.length===0&&visible(el)&&!el.matches(':disabled,[aria-disabled="true"]'));
        const confirm=controls.filter(el=>/^(确定|确认)$/.test(el.textContent.trim()));
        if(confirm.length===1&&controls.some(el=>el.textContent.trim()==='取消'))return confirm[0];
      }
    }
    return null;
  };
  // 等待提交真正开始。自动模式下若先弹出“当前时段需签到”的确认框，先点确定再继续观察请求。
  // 这个确认框是官网预约流程的一部分，但必须用精确文案匹配，避免误点其他弹窗。
  const waitStarted=async(ms=2500,allowConfirmation=false)=>{
    let confirmed=false;
    const end=Date.now()+ms;
    while(Date.now()<end){
      if(requestStarted())return true;
      if(allowConfirmation&&!confirmed){
        const button=signInConfirmation();
        if(button){
          confirmed=true;
          trace('submit_confirm_click');
          button.click();
        }
      }
      await pause(100);
    }
    return requestStarted();
  };
  // 兜底提交路径：精确匹配官网底部的“提交”按钮，并要求可见、未禁用。
  const exactSubmitButton=()=>document.querySelector('.order p.order_submit');
  const submitEnabled=node=>visible(node)&&!node.matches('.noClick,:disabled,[aria-disabled="true"]');
  // 手动模式：点击官网按钮，随后同样以请求或验证码作为“已启动”的证据。
  const submitManual=async(seat)=>{
    checkSelection(seat);
    if(requestStarted())return true;
    const node=exactSubmitButton();
    if(!node||!submitEnabled(node)||!vm.submitStatus)throw Error('官网提交按钮尚不可用');
    trace('submit_button_click',{text:node.textContent.trim().slice(0,20)});
    node.click();
    return waitStarted(5000);
  };
  // 直接调用官网 Vue 入口。该入口负责验证码及正式请求。
  const submitThroughPage=async(seat)=>{
    checkSelection(seat,vm.dynamicChosedTimeInfo??vm.chosedTimeInfo);
    if(!vm.submitStatus)throw Error('官网尚未准备好提交');
    if(typeof vm.submitData==='function'){
      for(let round=1;round<=2;round++){
        trace('submit_page_handler',{round});
        try{
          vm.submitData();
        }catch(e){
          const message=String(e?.message||e);
          trace('submit_error',{round,message:message.slice(0,200)});
          if(round===1&&/Mismatched anonymous define\(\) module/.test(message))continue;
          if(requestStarted())return true;
          break;
        }
        if(await waitStarted(5000,true))return true;
        break;
      }
    }
    // 官网忙碌或验证码正在初始化时，不触发第二次提交。
    if(!vm.submitStatus||vm.captchaShow)return false;
    const node=exactSubmitButton();
    if(!submitEnabled(node))return false;
    checkSelection(seat,vm.dynamicChosedTimeInfo??vm.chosedTimeInfo);
    trace('submit_button_click',{text:node.textContent.trim().slice(0,20)});
    node.click();
    return waitStarted(5000,true);
  };
  // 验证码提示只做聚焦、标题闪烁和文本提醒；不代填、不代替用户点击，也不触发重复提交。
  const originalTitle=document.title;
  const focusChallenge=()=>{
    const node=document.querySelector('.nvc_input,input[placeholder*="验证码"],input[placeholder*="数字"],#cxCaptcha input,#captcha input,iframe[src*="captcha"]');
    if(node){node.scrollIntoView({block:'center',behavior:'instant'});try{node.focus({preventScroll:true});}catch{node.focus();}}
  };
  const startChallengeVisual=()=>{
    if(timer)return;
    let on=false;focusChallenge();
    timer=setInterval(()=>{on=!on;document.title=on?'【请完成验证码】':originalTitle;},500);
  };
  const stopChallengeVisual=()=>{
    if(timer){clearInterval(timer);timer=null;}
    document.title=originalTitle;
  };
  let key,currentSeat=null;
  try {
    // 文档开始加载时即注入，等官网 Vue 与请求组件可用。
    vm=await wait(()=>{
      const v=document.querySelector('.order')?.__vue__;
      return v?.seatConfig && v?.dynamicTimes?.length && window.jQuery && v;
    },20000);
    ensure();
    trace('page_initialized');
    let manualSeat=null;
    // 手动帮选分支：不自动选时段，要求用户先在官网选好日期和时间；
    // 脚本只按优先级选座，是否提交由用户再次确认。
    if(job.mode==='manual'){
      showPanel();
      const chooseButton=document.createElement('button');chooseButton.className='seat-primary';
      chooseButton.textContent='按优先级帮选';panel.append(chooseButton);
      const submitButton=document.createElement('button');submitButton.className='seat-primary';
      submitButton.textContent='确认并提交';panel.append(submitButton);
      report('manual','在官网确认时段和座位后，点「确认并提交」。');
      // “帮选”只调用选座逻辑，不提交；用户需先在官网确认好时段再点这里。
      chooseButton.onclick=async()=>{
        try{
          if(vm.timesShow||!vm.chosedTimeInfo?.startTime)throw Error('请先在官网选择日期、时间并确认');
          const seat=await choose();
          report('manual',`已选 ${vm.chosedDay} ${vm.chosedTimeInfo.startTime}–${vm.chosedTimeInfo.endTime}，${seat}号。请点击「确认并提交」。`);
        }catch(e){report('manual',e.message);}
      };
      await new Promise(resolve=>{submitButton.onclick=()=>{
        try{
          if(vm.timesShow||!vm.chosedTimeInfo?.startTime||!vm.chosedTimeInfo?.endTime)throw Error('请先在官网选择日期、时间并确认');
          const seat=Number(vm.chosedSeatNum);
          if(!Number.isInteger(seat)||seat<=0)throw Error('请先在官网选一个座位，或点击「按优先级帮选」');
          if(!confirm(`提交 ${vm.chosedDay} ${vm.chosedTimeInfo.startTime}–${vm.chosedTimeInfo.endTime}，${seat}号？\n验证码由你本人完成。`))return;
          manualSeat=seat;
          chooseButton.disabled=submitButton.disabled=true;resolve();
        }catch(e){report('manual',e.message);}
      };});
      // 以用户在官网实际确认的日期和时段作为任务参数，后续本地记录与提交都基于它。
      job.day=vm.chosedDay;job.slot=[vm.chosedTimeInfo.startTime,vm.chosedTimeInfo.endTime];
      job.startAt=Date.now();
    }
    // 页面标记只记录官网请求，用于事后核对。
    key=`seat-extension:${job.day}:${job.slot.join('-')}`;
    const clearAttempt=()=>{
      if(sent){try{localStorage.removeItem(key);}catch{}}
    };
    const excluded=new Set(job.conflictSeats);
    // 监听官网 jQuery 的 ajaxSend / ajaxComplete，只认 /seatengine/submit 这一个接口。
    ajaxHandler=(event,xhr,settings)=>{
      if(String(settings.url).split('?')[0].endsWith('/seatengine/submit')){
        const data=xhr.responseJSON;
        trace('http_response',{httpStatus:xhr.status,success:data?.success,
          message:String(data?.msg||'').slice(0,200),
          durationMs:requestTimes.has(xhr)?Date.now()-requestTimes.get(xhr):undefined});
        // 只有响应体带 success 布尔值才作为本轮最终结果，避免把其他 ajax 响应误认。
        if(data && typeof data.success==='boolean'){
          response={success:data.success,message:String(data.msg||'')};
          wakeResult?.();
        }
      }
    };
    sendHandler=(event,xhr,settings)=>{
      if(String(settings.url).split('?')[0].endsWith('/seatengine/submit')){
        sent=true;
        requestTimes.set(xhr,Date.now());
        // 观察到真实请求后，本地记录才升级为“可能已提交”，用于崩溃后核实。
        try{localStorage.setItem(key,JSON.stringify({status:'可能已提交',seat:currentSeat,sent:true,at:Date.now()}));}catch{}
        trace('http_request');
        wakeResult?.();
      }
    };
    window.jQuery(document).on('ajaxSend.seatExtension',sendHandler);
    window.jQuery(document).on('ajaxComplete.seatExtension',ajaxHandler);
    submitClickHandler=event=>{
      const button=event.target instanceof Element&&event.target.closest('.order p.order_submit');
      if(button)trace('submit_button_event',{trusted:event.isTrusted});
    };
    document.addEventListener('click',submitClickHandler,true);
    // 外层按候选座位逐个尝试：只有官网明确回复“已被预约/已被占用”才会换下一个。
    if(job.mode==='auto')await chooseTimes();
    const candidateCount=job.seats.length+(manualSeat?1:0);
    for(let attempt=0;attempt<candidateCount;attempt++){
      // 首轮沿用用户确认的座位（手动模式），之后按候选顺序重新选，并排除已冲突座位。
      const seat=attempt===0&&manualSeat?manualSeat:await choose(excluded);
      // 每轮开始清空上一轮的请求/响应；submitted 表示进入提交阶段，sent 才表示请求已发出。
      // currentSeat 只用于写入本地记录，帮助页面崩溃后核实尝试过哪个座位。
      response=null;sent=false;
      currentSeat=seat;
      submitted=true;
      trace('submit_call',{seat,attempt:attempt+1,elapsedMs:Date.now()-t0});
      // 自动模式走页面方法，手动模式点官网按钮；异常不直接判失败，先看请求/验证码证据。
      let started=false;
      try{
        started=job.mode==='auto'?await submitThroughPage(seat):await submitManual(seat);
      }catch(e){
        trace('submit_error',{message:String(e?.message||e).slice(0,200)});
        started=requestStarted();
      }
      if(!started){
        submitted=false;
        report('failed','官网未启动提交或验证码，未观察到预约请求。');
        return;
      }
      // 有真实请求才报 request_sent；只看到验证码时只能说官方验证流程已启动。
      report(sent?'request_sent':'submitted',sent
        ?`已发送 ${seat}号的官网预约请求，正在等待结果。`
        :`已启动 ${seat}号的官方验证流程。`);
      // 提交后最多等 30 秒服务器结果；验证码等待时长由 job.captchaTimeoutMs 决定，默认 30 秒。
      let end=Date.now()+30000,challengeAt=0,lastReminder=0,clearedAt=0,requestNotified=sent;
      const captchaTimeout=Math.max(100,Number(job.captchaTimeoutMs)||30000);
      while(true){
        const shown=challengeVisible();
        // 验证码完成后才观察到真实请求：重置 30 秒结果等待，并停止标题闪烁。
        if(sent&&!requestNotified){
          requestNotified=true;stopChallengeVisual();
          trace('request_sent',{elapsedMs:Date.now()-t0});
          report('request_sent','验证码已完成，官网预约请求已发出，正在等待结果。');
          end=Date.now()+30000;
        }
        // 验证码首次出现只记一次时间；之后每 5 秒重新聚焦并更新剩余时间，避免反复报事件。
        if(shown && !challengeAt){
          challengeAt=Date.now();lastReminder=challengeAt;startChallengeVisual();
          trace('captcha_detected',{elapsedMs:Date.now()-t0});
          report('challenge_pending','需要人工验证码，请在30秒内完成；脚本不会代填或重复提交。');
        }else if(shown&&challengeAt&&Date.now()-lastReminder>=5000){
          lastReminder=Date.now();
          trace('captcha_reminder',{remainingMs:Math.max(0,captchaTimeout-(Date.now()-challengeAt))});
        // 验证码消失但还没看到请求：先记下清理时间，用 2 秒判断是完成还是放弃。
        }else if(challengeAt&&!shown&&!clearedAt){
          clearedAt=Date.now();stopChallengeVisual();
          trace('captcha_cleared',{elapsedMs:Date.now()-t0});
        }
        // 验证码计时只在请求尚未发出时生效；请求发出后以结果等待为主。
        if(challengeAt&&!sent){
          if(shown)clearedAt=0;
          // 超时仍未见到请求：判定本轮未提交，交给下一个时段。
          if(Date.now()-challengeAt>=captchaTimeout){
            await pause(50);
            if(sent)continue;
            stopChallengeVisual();trace('captcha_timeout',{elapsedMs:Date.now()-t0});
            submitted=false;
            report('failed','验证码未完成，未提交；已继续下一时段');return;
          }
          // 验证码消失 2 秒仍无请求，视为放弃或失败，而不是成功。
          if(clearedAt&&Date.now()-clearedAt>=2000){
            stopChallengeVisual();trace('captcha_timeout',{elapsedMs:Date.now()-t0,message:'challenge_cleared_without_request'});
            submitted=false;
            report('failed','验证结束但官网未发出请求，未提交；已继续下一时段');return;
          }
        }
        if(response||Date.now()>=end)break;
        await new Promise(resolve=>{
          const timeout=setTimeout(()=>wakeResult(),shown?300:100);
          wakeResult=()=>{clearTimeout(timeout);wakeResult=undefined;resolve();};
        });
      }
      // 收尾分支一：官网明确返回成功，清理本轮的待核实标记并结束。
      if(response?.success){
        clearAttempt();
        report('success',`${job.day} ${job.slot.join('–')}，${seat}号预约成功。请按官网要求签到。`);
        return;
      }
      // 收尾分支二：30 秒内没有响应。若已观察到请求，只能报“可能已提交”，
      // 不能断言失败，也不能自动重试；否则才是真正的未提交。
      if(!response){
        report(sent?'unknown':'failed',sent?'该时段可能已提交，请先在官网核实':
          '等待超时，未观察到预约请求，可重新尝试。');
        return;
      }
      // 收尾分支三：服务器明确拒绝。非座位冲突时清理记录，允许用户手动再试。
      if(!/已被预约|已被占用/.test(response.message)){
        clearAttempt();submitted=false; // 服务器明确拒绝，可由用户发起下一次尝试。
        const reason=String(response.message||'').trim().slice(0,120);
        report('failed',reason?`该时段没有提交成功，可重新尝试（官网：${reason}）`:
          '该时段没有提交成功，可重新尝试');return;
      }
      // 明确冲突后才允许换座；关闭对应官方冲突提示。
      // 重置本轮 sent/response，排除该座位，并让官网重新计算时段与座位状态后进入下一轮。
      clearAttempt();submitted=false;sent=false;response=null;
      if(job.mode==='auto'){
        report('seat_conflict','官网明确回复座位已被占用',seat);
        return;
      }
      excluded.add(seat);
      const ok=[...document.querySelectorAll('p,button')].find(e=>e.textContent.trim()==='确定'&&visible(e)&&!panel?.contains(e));
      if(ok)ok.click();
      vm.confirmTime(1);await vm.$nextTick();await wait(()=>vm.getUsedSeatNumStatus);
    }
    // 候选座位全部冲突：如实收尾，不把这种情况当成成功或可重试。
    report('failed','当前时段没有余下的可用座位');
  }catch(e){
    // 只有观察到正式提交请求，才算“可能已提交”；验证码本身不是提交证据。
    if(sent)report('unknown','该时段可能已提交，请先在官网核实');
    else report('failed',e?.message||'该时段没有提交成功，可重新尝试');
  }
  // 无论成功失败都移除标题闪烁与 jQuery/click 监听，避免影响用户后续手动操作。
  finally{
    stopChallengeVisual();
    if(ajaxHandler)window.jQuery(document).off('ajaxComplete.seatExtension',ajaxHandler);
    if(sendHandler)window.jQuery(document).off('ajaxSend.seatExtension',sendHandler);
    if(submitClickHandler)document.removeEventListener('click',submitClickHandler,true);
  }
  })();
}
