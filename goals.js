/* WBB Trade Goal: pure date/P&L helpers + UI. Goals live in the existing synced state. */
(function(root){
  const periods=['weekly','monthly','quarterly','annual','custom'];
  const dateKey=d=>d.toISOString().slice(0,10);
  const date=d=>new Date(d+'T12:00:00Z');
  const add=(d,n)=>{const v=date(d);v.setUTCDate(v.getUTCDate()+n);return dateKey(v)};
  const today=()=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`};
  const validDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(+date(s))&&dateKey(date(s))===s;
  function range(period,anchor){
    const d=date(anchor),y=d.getUTCFullYear(),m=d.getUTCMonth();
    if(period==='weekly'){const start=add(anchor,-(d.getUTCDay()+6)%7);return [start,add(start,6)]}
    const month=(y,m)=>dateKey(new Date(Date.UTC(y,m,1,12)));
    if(period==='monthly')return [month(y,m),add(month(y,m+1),-1)];
    if(period==='quarterly'){const q=Math.floor(m/3)*3;return [month(y,q),add(month(y,q+3),-1)]}
    if(period==='annual')return [month(y,0),add(month(y+1,0),-1)];
    return [anchor,anchor];
  }
  function daily(entries,start,end){
    const map=new Map();
    for(const e of entries||[]){
      if(!validDate(e.date)||e.date<start||e.date>end||e.amount===null||e.amount===''||!Number.isFinite(Number(e.amount)))continue;
      map.set(e.date,(map.get(e.date)||0)+Number(e.amount));
    }
    return [...map].sort(([a],[b])=>a.localeCompare(b)).map(([date,amount])=>({date,amount}));
  }
  function metrics(days){
    let win=0,loss=0,longWin=0,longLoss=0,wins=0,total=0;
    for(const day of days){total+=day.amount;if(day.amount>0){wins++;win++;loss=0}else if(day.amount<0){loss++;win=0}else{win=loss=0}longWin=Math.max(longWin,win);longLoss=Math.max(longLoss,loss)}
    return {longWin,longLoss,average:days.length?total/days.length:null,winRate:days.length?wins/days.length*100:null};
  }
  function progress(goal,entries,asOf=today()){
    // Calendar records are actual inputs, not forecasts. Match the entire selected goal period.
    const cutoff=goal.end;
    const days=daily(entries,goal.start,cutoff);let amount=0;
    const points=days.map(d=>({date:d.date,amount:amount+=d.amount}));
    return {amount,percent:amount/goal.target*100,remaining:Math.max(0,goal.target-amount),points,cutoff,status:asOf>goal.end?'Period ended':asOf<goal.start?'Upcoming':'Current'};
  }
  function validGoal(g){return g&&typeof g.id==='string'&&typeof g.name==='string'&&g.name.trim()&&periods.includes(g.period)&&validDate(g.start)&&validDate(g.end)&&g.start<=g.end&&Number.isFinite(g.target)&&g.target>0}
  function revise(old,fields,entries,asOf=today()){
    if(!old)return {...fields,id:root.crypto.randomUUID?root.crypto.randomUUID():Array.from(root.crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('-'),revisions:[]};
    if(['name','period','start','end','target'].every(k=>old[k]===fields[k]))return old;
    const {name,period,start,end,target}=old,p=progress(old,entries,asOf);
    return {...old,...fields,revisions:[...(old.revisions||[]),{name,period,start,end,target,changedOn:asOf,amount:p.amount,percent:p.percent}]};
  }
  function checkpoints(goal,points,asOf){
    const span=Math.round((+date(goal.end)- +date(goal.start))/86400000),count=Math.max(1,Math.min(4,span+1));
    const through=points.length&&points.at(-1).date>asOf?points.at(-1).date:asOf;
    return Array.from({length:count},(_,i)=>{
      const end=add(goal.start,Math.ceil((span+1)*(i+1)/count)-1);
      const observed=end<=through,partial=!observed&&add(goal.start,Math.ceil((span+1)*i/count))<=through;
      const cutoff=observed?end:through;
      const point=points.filter(p=>p.date<=cutoff).at(-1);
      return {date:end,amount:observed||partial?(point?.amount??0):null,partial};
    });
  }
  const api={today,range,daily,metrics,progress,validGoal,revise,checkpoints};
  if(typeof module!=='undefined')module.exports=api;
  if(!root.document)return;
  root.WBBGoal=api;
  const $=id=>document.getElementById(id);
  let selectedId=null,editing=null,editVersion=null;
  const goals=()=>Array.isArray(state.goals)?state.goals.filter(validGoal):[];
  const pct=n=>Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:1})+'%':'—';
  const label=d=>date(d).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
  const short=d=>date(d).toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'UTC'});
  const smallMoney=n=>{const a=Math.abs(n);return (n<0?'-':'')+'$'+(a>=1e6?(a/1e6).toFixed(1).replace(/\.0$/,'')+'M':a>=1000?(a/1000).toFixed(1).replace(/\.0$/,'')+'K':a.toLocaleString('en-US',{maximumFractionDigits:2}))};
  function ticks(g){
    const span=Math.round((+date(g.end)- +date(g.start))/86400000),count=Math.max(1,Math.min(4,span));
    return Array.from({length:count+1},(_,i)=>({fraction:i/count,date:add(g.start,Math.round(span*i/count)),amount:g.target*i/count}));
  }
  function drawChart(g,p){
    const canvas=$('goalChart'),ctx=canvas.getContext('2d'),width=Math.max(240,canvas.clientWidth),height=220;
    const pixel=window.devicePixelRatio||1;canvas.width=width*pixel;canvas.height=height*pixel;ctx.scale(pixel,pixel);
    const palette=getComputedStyle($('goalPanel')),muted=palette.getPropertyValue('--goal-muted').trim(),blue=palette.getPropertyValue('--goal-blue').trim(),green=palette.getPropertyValue('--goal-green').trim();
    const top=16,bottom=height-30,left=69,right=width-12;
    const v=[0,g.target,...p.points.map(x=>x.amount)],min=Math.min(...v),max=Math.max(...v),pad=(max-min)*.08;
    const lo=min-pad,hi=max+pad;
    const duration=Math.max(1,+date(g.end)- +date(g.start)),x=d=>left+(right-left)*(+date(d)- +date(g.start))/duration,y=n=>bottom-(bottom-top)*(n-lo)/(hi-lo);
    ctx.font='13.2px system-ui';ctx.textAlign='right';ctx.textBaseline='middle';
    for(let i=0;i<=4;i++){const n=min+(max-min)*i/4,yy=y(n);ctx.fillStyle=muted;ctx.fillText(smallMoney(n),left-7,yy);ctx.strokeStyle=muted;ctx.globalAlpha=.18;ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(right,yy);ctx.stroke();ctx.globalAlpha=1}
    ctx.strokeStyle=green;ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(left,y(g.target));ctx.lineTo(right,y(g.target));ctx.stroke();
    ctx.strokeStyle=blue;ctx.globalAlpha=.55;ctx.lineWidth=1.4;ctx.setLineDash([3,4]);ctx.beginPath();ctx.moveTo(left,y(0));ctx.lineTo(right,y(g.target));ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1;
    ctx.strokeStyle=blue;ctx.lineWidth=2.5;ctx.lineJoin='round';ctx.beginPath();
    if(p.points.length){ctx.moveTo(left,y(0));p.points.forEach(point=>ctx.lineTo(x(point.date),y(point.amount)));ctx.stroke()}
    for(const point of p.points){ctx.fillStyle=blue;ctx.beginPath();ctx.arc(x(point.date),y(point.amount),2.7,0,Math.PI*2);ctx.fill()}
    ctx.fillStyle=muted;ctx.textBaseline='top';ctx.font='11px system-ui';const marks=ticks(g);marks.forEach((m,i)=>{ctx.textAlign=i===0?'left':i===marks.length-1?'right':'center';ctx.fillText(short(m.date),left+(right-left)*m.fraction,bottom+8)})
    canvas.setAttribute('aria-label','Cumulative recorded P&L: '+money(p.amount)+'; target '+money(g.target)+'; '+p.points.length+' recorded days');
  }
  function render(){
    const list=goals().sort((a,b)=>b.start.localeCompare(a.start)||b.end.localeCompare(a.end));
    const now=today();let g=list.find(x=>x.id===selectedId)||list.find(x=>x.start<=now&&x.end>=now)||list[0];
    selectedId=g?.id||null;const picker=$('goalPicker');picker.replaceChildren();
    for(const item of list){const o=document.createElement('option');o.value=item.id;o.textContent=item.name+' · '+label(item.start)+' – '+label(item.end);picker.append(o)}
    if(g)picker.value=g.id;
    picker.hidden=!g;$('goalEdit').hidden=!g;$('goalEmpty').hidden=!!g;$('goalDashboard').hidden=!g;
    if(!g)return;
    const p=progress(g,state.entries,now),fill=Math.min(100,Math.max(0,p.percent));
    $('goalPercent').textContent=pct(p.percent);
    const marks=checkpoints(g,p.points,now),values=marks.filter(m=>m.amount!==null).map(m=>m.amount),lo=Math.min(0,...values),hi=Math.max(g.target,...values),span=hi-lo;
    const plot=$('goalProgressTrack');plot.style.setProperty('--zero',100*hi/span+'%');plot.style.setProperty('--target',100*(hi-g.target)/span+'%');
    plot.replaceChildren(...marks.map(m=>{
      const cell=document.createElement('div');cell.className='goal-checkpoint';
      const bar=document.createElement('div');bar.className='goal-checkpoint-bar'+(m.amount<0?' negative':'')+(m.partial?' partial':'');
      if(m.amount!==null){bar.style.top=100*(hi-Math.max(0,m.amount))/span+'%';bar.style.height=100*Math.abs(m.amount)/span+'%';cell.append(bar)}
      cell.title=short(m.date)+': '+(m.amount===null?'Upcoming':money(m.amount)+(m.partial?' so far':''));
      return cell;
    }));
    for(const [id,format] of [['goalMoneyScale',m=>m.amount===null?'—':smallMoney(m.amount)+(m.partial?'*':'')],['goalTimeScale',m=>short(m.date)]]){
      $(id).replaceChildren(...marks.map(m=>{const span=document.createElement('span');span.textContent=format(m);return span}));
    }
    const targetLabel=document.createElement('span');targetLabel.className='goal-target-marker';targetLabel.textContent='◀ Target '+smallMoney(g.target);targetLabel.title=money(g.target);plot.append(targetLabel);
    plot.setAttribute('aria-label',marks.map(m=>short(m.date)+': '+(m.amount===null?'Upcoming':money(m.amount))).join('; '));
    $('goalCheckpointNote').textContent='Cumulative actual P&L · green line = target'+(marks.some(m=>m.partial)?' · * period to date':'');
    $('goalRing').style.setProperty('--goal-fill',fill+'%');
    $('goalAmount').textContent=money(p.amount);$('goalAmount').classList.toggle('goal-negative',p.amount<0);
    $('goalTarget').textContent=smallMoney(g.target);$('goalTarget').title=money(g.target);
    $('goalRemaining').textContent=p.remaining?money(p.remaining)+' remaining':p.amount>g.target?money(p.amount-g.target)+' above target':'Target reached';
    $('goalChartNote').textContent=p.points.length?('Through '+label(p.points.at(-1).date)):'No trading records in this period';
    const history=$('goalRevisions');history.replaceChildren();
    for(const r of [...(g.revisions||[])].reverse()){const row=document.createElement('div');row.textContent=r.name+' · '+label(r.start)+' – '+label(r.end)+' · '+money(r.target)+' target · '+money(r.amount)+' ('+pct(r.percent)+') when edited '+label(r.changedOn);history.append(row)}
    $('goalRevisionDetails').hidden=!history.children.length;
    if(!$('statsPage').classList.contains('hidden')&&$('statsPage').classList.contains('goal-active'))drawChart(g,p);
  }
  function selectTab(goal){
    $('statsPage').classList.toggle('goal-active',goal);$('goalPanel').hidden=!goal;
    $('goalTab').setAttribute('aria-selected',String(goal));$('statisticsTab').setAttribute('aria-selected',String(!goal));
    if(goal)render();else if(typeof renderStats==='function')renderStats();
  }
  function open(g){
    editing=g?.id||null;editVersion=g?JSON.stringify(g):null;
    const [start,end]=range('monthly',today());
    $('goalName').value=g?.name||'';$('goalPeriod').value=g?.period||'monthly';
    $('goalStart').value=g?.start||start;$('goalEnd').value=g?.end||end;$('goalTargetInput').value=g?.target||'';
    $('goalFormTitle').textContent=g?'Edit goal':'New goal';$('goalError').textContent='';$('goalDialog').showModal();
  }
  function mount(){
    $('goalTab').onclick=()=>selectTab(true);$('statisticsTab').onclick=()=>selectTab(false);
    $('goalPicker').onchange=e=>{selectedId=e.target.value;render()};
    $('goalNew').onclick=()=>open(null);$('goalEdit').onclick=()=>open(goals().find(g=>g.id===selectedId));
    $('goalCancel').onclick=()=>$('goalDialog').close();
    $('goalPeriod').onchange=()=>{const period=$('goalPeriod').value;if(period==='custom')return;const [s,e]=range(period,$('goalStart').value||today());$('goalStart').value=s;$('goalEnd').value=e};
    $('goalStart').onchange=()=>{if($('goalPeriod').value==='custom'||!validDate($('goalStart').value))return;const [s,e]=range($('goalPeriod').value,$('goalStart').value);$('goalStart').value=s;$('goalEnd').value=e};
    $('goalEnd').onchange=()=>{if($('goalPeriod').value!=='custom'&&validDate($('goalStart').value)&&$('goalEnd').value!==range($('goalPeriod').value,$('goalStart').value)[1])$('goalPeriod').value='custom'};
    $('goalForm').onsubmit=e=>{
      e.preventDefault();const fields={name:$('goalName').value.trim(),period:$('goalPeriod').value,start:$('goalStart').value,end:$('goalEnd').value,target:Number($('goalTargetInput').value)};
      if(!validGoal({...fields,id:'validation'})){$('goalError').textContent='Enter a name, positive target and valid date range.';return}
      const old=goals().find(g=>g.id===editing);
      if(editing&&(!old||JSON.stringify(old)!==editVersion)){$('goalError').textContent='This goal changed on another device. Close and reopen to edit.';return}
      const next=revise(old,fields,state.entries);const stored=Array.isArray(state.goals)?state.goals:[];
      state.goals=old?stored.map(g=>g.id===old.id?next:g):[...stored,next];selectedId=next.id;saveState();$('goalDialog').close();render();
    };
    const previous=renderAll;renderAll=function(){previous();render()};
    document.querySelectorAll('[data-page="stats"]').forEach(b=>b.addEventListener('click',()=>selectTab(true)));
    window.addEventListener('resize',()=>render());document.addEventListener('visibilitychange',()=>{if(!document.hidden)render()});
    setInterval(()=>{if(!document.hidden&&selectedId)render()},60000);
    selectTab(true);
  }
  mount();
})(typeof window!=='undefined'?window:globalThis);
