/* 本地日期统一使用北京时间，不依赖电脑时区。 */
const SEAT_RANGES=[[13,24],[39,43],[108,113],[150,161],[186,192],[199,201],[206,211],
  [220,222],[237,240],[269,272],[281,290],[305,312],[325,327],[352,354],[379,382],[397,399],[421,431],[444,466]];
const SEATS=SEAT_RANGES.flatMap(([a,b])=>Array.from({length:b-a+1},(_,i)=>a+i));
// 通过 globalThis 共享：background.js 用 importScripts、popup.html 用 <script> 引入同一份实现。
globalThis.Seat = {
  // 房间 11047 的固定入口；日期由 url() 拼接，座位在页面内按编号定位。
  base: 'https://office.chaoxing.com/front/third/apps/seatengine/select?id=11047&backLevel=2&seatId=105&fidEnc=0fd2b43990df8985&wfwEngineEnc=',
  // 学校开放时间由 config.json 覆盖；缺省值仅用于配置读取失败时兜底。
  dayStart: '08:00',
  dayEnd: '22:00',
  // 开抢偏移基于当天 19:00:00。
  fireOffsetMs: 1000,
  // 预检提前量（分钟）：预检时刻 = 开抢时刻 - preflightMinutes；默认2分钟即18:58。
  preflightMinutes: 2,
  // 默认时段只在配置缺失时作为面板初始值，config.json 的 slots 会覆盖它。
  slotDefaults: [['08:00','12:00'],['15:00','19:00']],
  // 读取生产配置 config.json；结果缓存在实例上，避免重复请求。
  async loadConfig() {
    if (this._config) return this._config;
    // 读取失败时沿用内置兜底值，保证定时流程仍能继续。
    let cfg = {};
    try {
      cfg = await (await fetch(chrome.runtime.getURL('config.json'), {cache: 'no-store'})).json();
    } catch (e) {}
    // 逐项校验后再采用，避免错误配置把开抢时间或时段范围改坏。
    if (/^(?:[01]\d|2[0-3]):(?:00|15|30|45)$/.test(cfg.dayStart || '')) this.dayStart = cfg.dayStart;
    if (/^(?:[01]\d|2[0-3]):(?:00|15|30|45)$/.test(cfg.dayEnd || '')) this.dayEnd = cfg.dayEnd;
    const offset = Number(cfg.fireOffsetMs);
    if (Number.isFinite(offset) && offset >= 0 && offset <= 60000) this.fireOffsetMs = Math.round(offset);
    // 预检提前量只接受 1–30 的整数分钟，避免算出离谱的预检时刻。
    if (this.validPreflightMinutes(cfg.preflightMinutes)) this.preflightMinutes = cfg.preflightMinutes;
    if (Array.isArray(cfg.slots) && cfg.slots.every(s=>Array.isArray(s) && s.length===2))
      this.slotDefaults = cfg.slots;
    return (this._config = {dayStart: this.dayStart, dayEnd: this.dayEnd,
      fireOffsetMs: this.fireOffsetMs, preflightMinutes: this.preflightMinutes, slots: this.slotDefaults});
  },
  // 把开放时间上下界换算成自零点起的分钟，供时段校验比较。
  bounds() { return [this.minute(this.dayStart), this.minute(this.dayEnd)]; },
  validPreflightMinutes(n) { return Number.isInteger(n) && n >= 1 && n <= 30; },
  async preflightSetting() {
    await this.loadConfig();
    const {preflightMinutes}=await chrome.storage.local.get('preflightMinutes');
    return this.validPreflightMinutes(preflightMinutes)?preflightMinutes:this.preflightMinutes;
  },
  preflightTime(day,minutes,startAt=this.openAt(day)) {
    const at=startAt-minutes*60000;
    return at<this.at(day,'00:00')?{at:startAt-60000,clamped:true}:{at,clamped:false};
  },
  seatPool() { return [...SEATS]; },
  // 用固定 +8 小时偏移换算北京时间，绕开浏览器所在时区。
  day(ms=Date.now()) { return new Date(ms+8*3600000).toISOString().slice(0,10); },
  // 解析北京时间字符串为时间戳，不依赖本地时区解释。
  at(day,time) { return Date.parse(`${day}T${time}:00+08:00`); },
  // 开抢时刻 = 当天19:00:00 + fireOffsetMs。
  openAt(day) { return this.at(day,'19:00')+this.fireOffsetMs; },
  // 把开抢时刻格式化成 HH:MM:SS，用于面板展示和状态文案。
  fireTime(day=this.day()) {
    const full=new Date(this.openAt(day)+8*3600000).toISOString().slice(11,23);
    return full.endsWith('.000')?full.slice(0,8):full;
  },
  // 用 UTC 日期加一天，避免本地时区和夏令时影响跨日计算。
  next(day) { return new Date(Date.parse(`${day}T00:00:00Z`)+86400000).toISOString().slice(0,10); },
  bookingDay(runDay=this.day()) { return this.next(runDay); },
  runNowDateError(day,now=Date.now()) {
    const today=this.day(now);
    if(!day||day<today)return '预约日期已过，请重新保存计划';
    if(day===today)return '';
    if(day===this.bookingDay(today)&&now>=this.at(today,'19:00'))return '';
    return `预约日期 ${day} 尚未开放`;
  },
  // 在固定入口上只替换 day 参数，让官网页面自行加载对应日期。
  url(day) { const u=new URL(this.base); u.searchParams.set('day',day); return u.href; },
  // 仅接受 15 分钟对齐的 HH:MM，并把结果换算成自零点起的分钟。
  minute(t) {
    if (typeof t!=='string'||!/^(?:[01]\d|2[0-3]):(?:00|15|30|45)$/.test(t)) throw Error('时间必须按15分钟选择');
    return +t.slice(0,2)*60 + +t.slice(3);
  },
  timeCells([start,end]) {
    const clock=n=>`${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`;
    const first=`${start}-${clock(this.minute(start)+15)}`;
    const last=`${clock(this.minute(end)-15)}-${end}`;
    return first===last?[first]:[first,last];
  },
  validateBookingJobs(jobs) {
    for(const {slot} of jobs){
      if(this.minute(slot[1])-this.minute(slot[0])<60)
        throw Error(`${slot.join('–')} 少于官网规定的 1 小时，需延长或与相邻时段合并`);
    }
    return jobs;
  },
  // 统一约束：1–5 段、15 分钟步长、落在开放时间内、每段不超过 4 小时且互不重叠。
  validate(slots,dayStart=this.dayStart,dayEnd=this.dayEnd) {
    if (!Array.isArray(slots) || !slots.length || slots.length>5) throw Error('请选择1至5个时段');
    const open=this.minute(dayStart),close=this.minute(dayEnd);
    if(open>=close)throw Error('开放时间的结束必须晚于开始');
    const ranges=slots.map(s=>{
      if (!Array.isArray(s) || s.length!==2) throw Error('时段格式无效');
      const a=this.minute(s[0]),b=this.minute(s[1]);
      const label=s.join('–');
      if(b<=a)throw Error(`${label} 的结束时间必须晚于开始时间`);
      if(a<open||b>close)throw Error(`${label} 超出开放时间（${dayStart}–${dayEnd}）`);
      if(b-a>240)throw Error(`${label} 超过4小时`);
      return [a,b];
    }).sort((a,b)=>a[0]-b[0]);
    // 已按开始时间排序，只需检查相邻区间即可覆盖所有重叠。
    if(ranges.some((r,i)=>i && ranges[i-1][1]>r[0])) throw Error('时段不能重叠');
    return slots;
  },
  // 把首尾相接且合并后仍不超过 4 小时的时段并成一次连续任务。
  normalizeSlots(slots,dayStart,dayEnd) {
    this.validate(slots,dayStart,dayEnd);
    const sorted=slots.map(slot=>[...slot]).sort((a,b)=>this.minute(a[0])-this.minute(b[0]));
    // 每个任务保留 sourceSlots，便于把合并结果还原成用户原始选择的时段。
    const jobs=[];
    for(const source of sorted){
      const last=jobs.at(-1), sourceEnd=this.minute(source[1]);
      if(last&&last.slot[1]===source[0]&&sourceEnd-this.minute(last.slot[0])<=240){
        last.slot[1]=source[1];last.sourceSlots.push(source);
      }else jobs.push({slot:[...source],sourceSlots:[source]});
    }
    return jobs;
  },
  // 按半开区间 [开始, 结束) 判断重叠，首尾相接不算冲突。
  overlaps(a,b) { return a[0]<b[1] && b[0]<a[1]; }
};
