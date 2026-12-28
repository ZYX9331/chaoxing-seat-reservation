/* 只桥接本标签页的任务状态；不接收网页的“启动预约”指令。 */
(() => {
  if(window.__seatBridgeLoaded) return;
  window.__seatBridgeLoaded=true;
  // document_start 即预连接并申请任务，页面脚本会等待官网组件可用。
  if(new URL(location.href).searchParams.get('id')==='11047'){
    const hint=document.createElement('link');
    hint.rel='preconnect';
    hint.href='https://captcha.chaoxing.com';
    (document.head||document.documentElement)?.append(hint);
  }
  window.addEventListener('seat-helper-result',event=>{
    const d=event.detail;
    if(typeof d?.token!=='string')return;
    chrome.runtime.sendMessage({type:'result',token:d.token,status:d.status,seat:d.seat,pageAt:d.pageAt,
      message:String(d.message||'').slice(0,300)}).catch(()=>{});
  });
  window.addEventListener('seat-helper-trace',event=>{
    const d=event.detail;
    if(typeof d?.token!=='string')return;
    chrome.runtime.sendMessage({type:'trace',token:d.token,phase:d.phase,details:d.details}).catch(()=>{});
  });
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if(message.type==='cancel-page'){
      window.dispatchEvent(new CustomEvent('seat-helper-cancel'));
      reply({ok:true});
    }
  });
  chrome.runtime.sendMessage({type:'ready'}).catch(()=>{});
})();
