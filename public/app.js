const $ = s => document.querySelector(s);
let selectedLog = null, selectedLogTask = null, initialized = false, savedConfig = null, displayedLog = null, scrollLogOnLoad = false;
$('#attachmentPreview').onclick=event=>{if(event.target===$('#attachmentPreview'))$('#attachmentPreview').close();};
const labels = {queued:'排队中',preparing:'准备工作区',coding:'Codex 执行中',verifying:'验证中',publishing:'发布 PR',review:'待人工核验',completed:'已完成',incomplete:'任务未完成',failed:'执行失败',interrupted:'执行中断',stopped:'已停止'};
async function api(url, data) {
  const r = await fetch(url, data === undefined ? {} : {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const value = await r.json(); if (!r.ok) throw Error(value.error); return value;
}
function resizeTextareas() {
  document.querySelectorAll('textarea').forEach(field=>{
    if (!field.getClientRects().length) return;
    field.style.height='auto';
    field.style.height=`${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  });
}
document.addEventListener('input',event=>{if(event.target.matches('textarea')) resizeTextareas();});
window.addEventListener('resize',resizeTextareas);
let taskSubmitting=false, continueSubmitting=false, featureSubmitting=false;
let availableModels=[];
function setModels(selected=localStorage.getItem('taskPilotModel') || '') {
  document.querySelectorAll('select[name=model]').forEach(select=>{
    select.replaceChildren(new Option('Codex 默认模型',''), ...availableModels.map(m=>new Option(m.name,m.id)));
    if(selected && !availableModels.some(m=>m.id===selected)) select.add(new Option(selected,selected));
    select.value=selected;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  });
}
function rememberModel(model) { localStorage.setItem('taskPilotModel',model); setModels(model); }
setModels();
function enhanceSelect(select,index) {
  const original=select.parentElement, labelText=select.getAttribute('aria-label') || original.firstChild.textContent.trim();
  const field=document.createElement('div');field.className=`select-field custom-select ${original.classList.contains('continue-model')?'continue-model':''}`;
  const label=document.createElement('span');label.id=`customSelectLabel${index}`;label.textContent=labelText;
  const trigger=document.createElement('button');trigger.type='button';trigger.className='select-trigger';trigger.setAttribute('role','combobox');trigger.setAttribute('aria-haspopup','listbox');trigger.setAttribute('aria-expanded','false');
  const value=document.createElement('span');value.id=`customSelectValue${index}`;const arrow=document.createElement('span');arrow.className='select-chevron';arrow.setAttribute('aria-hidden','true');trigger.append(value,arrow);trigger.setAttribute('aria-labelledby',`${label.id} ${value.id}`);
  const menu=document.createElement('div');menu.id=`customSelectOptions${index}`;menu.className='select-options custom-select-options';menu.setAttribute('role','listbox');menu.setAttribute('aria-labelledby',label.id);menu.hidden=true;trigger.setAttribute('aria-controls',menu.id);
  original.replaceWith(field);select.hidden=true;field.append(label,select,trigger,menu);
  let active=0;
  function sync(){
    menu.replaceChildren();[...select.options].forEach((option,i)=>{
      const item=document.createElement('div');item.id=`customSelect${index}Option${i}`;item.setAttribute('role','option');item.setAttribute('aria-selected',String(option.selected));item.textContent=option.text;
      if(option.disabled)item.setAttribute('aria-disabled','true');
      const tick=document.createElement('span');tick.textContent='✓';tick.setAttribute('aria-hidden','true');item.append(tick);item.classList.toggle('is-active',i===active);
      item.addEventListener('click',()=>choose(i));menu.append(item);
    });
    value.textContent=select.selectedOptions[0]?.text || labelText;
    if(!menu.hidden && menu.children[active])trigger.setAttribute('aria-activedescendant',menu.children[active].id);else trigger.removeAttribute('aria-activedescendant');
  }
  function close(){menu.hidden=true;trigger.setAttribute('aria-expanded','false');trigger.removeAttribute('aria-activedescendant');}
  function open(){if(!select.options.length)return;active=Math.max(0,select.selectedIndex);menu.hidden=false;trigger.setAttribute('aria-expanded','true');sync();menu.children[active]?.scrollIntoView({block:'nearest'});}
  function choose(i){if(select.options[i]?.disabled)return;select.selectedIndex=i;select.dispatchEvent(new Event('change',{bubbles:true}));close();trigger.focus();}
  trigger.addEventListener('click',()=>menu.hidden?open():close());
  trigger.addEventListener('keydown',event=>{
    if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();if(menu.hidden){open();return;}
      const enabled=[...select.options].map((option,i)=>option.disabled?-1:i).filter(i=>i>=0);if(!enabled.length)return;
      const at=enabled.indexOf(active);active=event.key==='Home'?enabled[0]:event.key==='End'?enabled.at(-1):enabled[(at+(event.key==='ArrowDown'?1:-1)+enabled.length)%enabled.length];sync();menu.children[active].scrollIntoView({block:'nearest'});
    }else if(event.key==='Escape'&&!menu.hidden){event.preventDefault();event.stopPropagation();close();}
    else if((event.key==='Enter'||event.key===' ')&&!menu.hidden){event.preventDefault();choose(active);}
  });
  menu.addEventListener('mousedown',event=>event.preventDefault());trigger.addEventListener('blur',close);
  document.addEventListener('pointerdown',event=>{if(!field.contains(event.target))close();});
  select.addEventListener('change',sync);select.form?.addEventListener('reset',()=>queueMicrotask(sync));sync();
}
document.querySelectorAll('select[name="agent"],select[name="model"]').forEach(enhanceSelect);
function updateSubmitButtons() {
  for(const form of document.querySelectorAll('form')) {
    const button=form.querySelector('button:not([type]),button[type=submit]');
    if(!button) continue;
    const missing=[...form.querySelectorAll('[required]')].some(field=>!field.disabled && !field.value.trim());
    button.disabled=missing || (form.id==='taskForm' && (taskSubmitting || !form.elements.projectId.value)) || (form.id==='continueForm' && continueSubmitting) || (form.id==='featureForm' && featureSubmitting);
  }
}
document.addEventListener('input',updateSubmitButtons);
document.addEventListener('change',updateSubmitButtons);
const noticeTimers=new WeakMap();
function notice(s) {
  const target=$('#newTask').open ? $('#taskNotice') : $('#notice');
  clearTimeout(noticeTimers.get(target));
  target.textContent=s;
  noticeTimers.set(target,setTimeout(()=>{target.textContent='';noticeTimers.delete(target);},10000));
}
function el(tag, text, cls) { const e=document.createElement(tag); if(text)e.textContent=text; if(cls)e.className=cls; return e; }
function updateDurations() {
  document.querySelectorAll('[data-started-at]').forEach(node=>{
    const seconds=Math.max(0,Math.floor((Number(node.dataset.elapsedMs || 0) + (node.dataset.finishedAt ? Date.parse(node.dataset.finishedAt) : Date.now())-Date.parse(node.dataset.startedAt))/1000));
    const hours=Math.floor(seconds/3600), minutes=Math.floor(seconds%3600/60), rest=seconds%60;
    node.textContent=`耗时 ${hours ? `${hours}小时` : ''}${hours || minutes ? `${minutes}分` : ''}${rest}秒`;
  });
}
setInterval(updateDurations,1000);
const actionIcons={detail:'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12 M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',approve:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M8 12l3 3 5-6',reject:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18 M9 9l6 6 M15 9l-6 6',log:'M4 4h16v16H4z M8 8h8 M8 12h8 M8 16h5',retry:'M20 7v5h-5 M19 12a7 7 0 1 1-2-5l3 5',stop:'M6 6h12v12H6z',up:'M12 19V5 M6 11l6-6 6 6',down:'M12 5v14 M6 13l6 6 6-6',check:'M4 12l5 5L20 6 M16 4h4v4',clear:'M4 7h16 M9 7V4h6v3 M7 7l1 13h8l1-13 M10 11v5 M14 11v5',raw:'M8 4H5v16h3 M16 4h3v16h-3 M10 15l4-6',back:'M19 12H5 M11 6l-6 6 6 6'};
function setActionIcon(button,label,icon){
  button.classList.add('icon-action');button.setAttribute('aria-label',label);button.title=label;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',actionIcons[icon]);svg.append(path);button.replaceChildren(svg);return button;
}
function actionButton(label,icon){return setActionIcon(el('button',null,'secondary'),label,icon);}
for(const [id,label,icon] of [['openRawLog','查看原始日志','raw'],['closeLog','返回任务队列','back']]) setActionIcon($(`#${id}`),label,icon);
async function act(fn) { try { await fn(); } catch(e) { notice(e.message); } }
function errorSummary(error) {
  if (!error) return '';
  if (/thread-store conflict|already has an active writer/i.test(error)) return '会话冲突';
  if (/timed? ?out|timeout|超时/i.test(error)) return '请求超时';
  if (error.includes('Codex 报告任务未完成')) return '任务未完成';
  return '执行失败，查看详情';
}
function openLog(t) {
  $('#taskDetail').close(); location.hash=`log/${encodeURIComponent(t.id)}`;
}
function showLog(t) {
  selectedLog=t.id; selectedLogTask=t; displayedLog=null; scrollLogOnLoad=true; $('#logPanel').hidden=false;
  $('#viewTitle').textContent='执行记录'; $('#rawLogContent').textContent='';
  $('#log').replaceChildren(el('p','正在加载执行记录…','muted')); $('.content').scrollTop=0; return loadLog();
}
function showTaskDetail(t) {
  const body=$('#taskDetailBody'); body.replaceChildren();
  body.append(el('h3',t.title),el('span',labels[t.status]||t.status,`badge status-${t.status}`));
  if(t.project) body.append(el('p',t.project.name,'muted'));
  body.append(el('p',`创建时间：${new Date(t.createdAt).toLocaleString('zh-CN')}`,'muted'));
  if(t.titleError) body.append(el('h4','标题生成失败'),el('p',t.titleError,'drawer-text error'));
  if(t.error) { body.append(el('h4','异常信息'),el('p',t.error,'drawer-text error')); }
  if(t.result) body.append(el('h4','交付结果'),renderMessage(t.result,t.id));
  if(t.verification) body.append(el('h4','验证结果'),el('p',`${t.verification.status==='passed'?'通过':'失败'} · ${t.verification.command} · ${t.verification.attempts} 次`,'drawer-text'),...(t.verification.error?[el('p',t.verification.error,'drawer-text error')]:[]));
  if(t.runs?.length) { const history=el('details');history.append(el('summary',`执行历史 · ${t.runs.length} 次`));for(const [i,run] of t.runs.entries()){history.append(el('h4',`第 ${i+1} 次 · ${labels[run.status]||run.status}`));if(run.followup)history.append(el('p',run.followup,'drawer-text'));if(run.result)history.append(renderMessage(run.result,t.id));if(run.verification)history.append(el('p',`${run.verification.status==='passed'?'验证通过':'验证失败'} · ${run.verification.command}`,'drawer-text'));if(run.error)history.append(el('p',run.error,'drawer-text error'));}body.append(history);}
  if(t.failureReport) { body.append(el('h4','Codex 报告'),renderMessage(t.failureReport,t.id)); }
  if(['failed','incomplete','interrupted'].includes(t.status)) { const advice=t.status==='incomplete' && t.failureReport ? '根据报告中的阻碍处理后，在执行记录中继续对话，或重试任务。' : t.status==='interrupted' ? '确认上次执行进程已退出，查看执行记录，再继续对话或重试。' : '查看异常信息和执行记录，解决报错后重试；如有 Codex 会话，也可继续对话。'; body.append(el('h4','接下来怎么做'),el('p',advice,'drawer-text')); }
  if(t.sessions?.length) {
    body.append(el('h4','Codex 会话'));
    const sessions=el('div',null,'drawer-sessions');
    t.sessions.forEach((id,i)=>{const link=el('a',`第 ${i+1} 次执行`);link.href=`codex://threads/${id}`;sessions.append(link);}); body.append(sessions);
  }
  const logs=el('button','查看执行记录','secondary'); logs.type='button'; logs.onclick=()=>act(()=>openLog(t)); body.append(logs);
  $('#taskDetail').showModal();
}
$('#closeTaskDetail').onclick=()=>$('#taskDetail').close();
let drawerPointerOutside=false;
function outsideTaskDetail(event){const rect=$('#taskDetail').getBoundingClientRect();return event.clientX<rect.left || event.clientX>=rect.right || event.clientY<rect.top || event.clientY>=rect.bottom;}
$('#taskDetail').addEventListener('pointerdown',event=>{drawerPointerOutside=event.target===$('#taskDetail') && outsideTaskDetail(event);});
$('#taskDetail').addEventListener('click',event=>{if(drawerPointerOutside && event.target===$('#taskDetail') && outsideTaskDetail(event)) $('#taskDetail').close();drawerPointerOutside=false;});
function formatTokens(value) { return value < 1000 ? String(value) : new Intl.NumberFormat('en', {notation:'compact', maximumFractionDigits:1}).format(value); }
let queueGroup='unfinished', queuePeriod='all';
document.querySelectorAll('[data-queue-group]').forEach(button=>button.addEventListener('click',()=>{queueGroup=button.dataset.queueGroup;document.querySelectorAll('[data-queue-group]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));refresh();}));
document.querySelectorAll('[data-queue-period]').forEach(button=>button.addEventListener('click',()=>{queuePeriod=button.dataset.queuePeriod;document.querySelectorAll('[data-queue-period]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));refresh();}));
async function refresh() {
  const s = await api('/api/state');
  savedConfig = s.config;
  if(JSON.stringify(availableModels)!==JSON.stringify(s.models || [])) { availableModels=s.models || []; setModels(); }
  if (!initialized) { for(const [k,v] of Object.entries(s.config)) if($('#configForm').elements[k]) $('#configForm').elements[k].value=v; initialized=true; resizeTextareas(); updateSubmitButtons(); }
  $('#tokenState').textContent=s.authConfigured?`${s.authMode}已配置`:'尚未配置账号密码或令牌';
  $('#allCount').textContent=s.tasks.length;
  $('#unfinishedCount').textContent=s.tasks.filter(t=>t.status!=='completed').length;
  const weekStart=new Date();weekStart.setHours(0,0,0,0);weekStart.setDate(weekStart.getDate()-(weekStart.getDay()+6)%7);
  const monthStart=new Date();monthStart.setHours(0,0,0,0);monthStart.setDate(1);
  $('#monthCount').textContent=s.tasks.filter(t=>new Date(t.createdAt)>=monthStart).length;
  $('#weekCount').textContent=s.tasks.filter(t=>new Date(t.createdAt)>=weekStart).length;
  $('#periodAllCount').textContent=s.tasks.length;
  renderDashboard(s.tasks,s.activeIds);
  $('#tasks').replaceChildren();
  const visibleTasks=s.tasks.filter(t=>(queueGroup==='all'||t.status!=='completed')&&(queuePeriod==='all'||new Date(t.createdAt)>=(queuePeriod==='month'?monthStart:weekStart)));
  if(!visibleTasks.length) $('#tasks').append(el('div',queueGroup==='unfinished'?'暂无未完成任务':'暂无任务','empty'));
  for(const t of visibleTasks) {
    const card=el('article',null,'task');
    if(['preparing','coding','verifying','publishing'].includes(t.status)) card.classList.add('task-running');
    const status=el('span',labels[t.status]||t.status,`badge status-${t.status}`);
    const details=el('div',null,'task-details'), heading=el('h3'), title=el('button',t.title,'task-title'); title.type='button'; title.onclick=()=>act(()=>openLog(t)); heading.append(title); details.append(heading);
    const meta=el('div',null,'task-meta');
    if(t.project) meta.append(el('span',t.project.name));
    if(t.startedAt && (t.finishedAt || s.activeIds.includes(t.id))) {const duration=el('span');duration.dataset.startedAt=t.startedAt;duration.dataset.elapsedMs=t.elapsedMs || 0;if(t.finishedAt)duration.dataset.finishedAt=t.finishedAt;meta.append(duration);}
    if(t.error) {const error=el('span'), link=el('button',errorSummary(t.error),'task-error-summary');link.type='button';link.onclick=()=>showTaskDetail(t);error.append(link);meta.append(error);}
    details.append(meta);
    const tokens=el('span',t.usage ? `${formatTokens(t.usage.input)} / ${formatTokens(t.usage.output)}` : '—','task-tokens');
    if(t.usage) tokens.title=`输入 ${t.usage.input.toLocaleString()} / 输出 ${t.usage.output.toLocaleString()}`;
    card.append(status,details,tokens,el('time',new Date(t.createdAt).toLocaleString('zh-CN')));
    const buttons=el('div',null,'actions');
    const detail=actionButton('详情','detail'); detail.type='button'; detail.onclick=()=>showTaskDetail(t); buttons.append(detail);
    if(t.status==='review'){for(const [label,action] of [['核验通过','approve'],['核验未通过','reject']]){const button=actionButton(label,action);button.classList.add(action==='approve'?'icon-success':'icon-danger');button.onclick=()=>act(async()=>{if(action==='approve'&&!confirm('确认已完成人工核验，将此任务标记为已完成？'))return;await api(`/api/tasks/${t.id}/${action}`,{});await refresh();});buttons.append(button);}}
    if(['incomplete','failed'].includes(t.status) && t.error==='Codex 报告任务未完成，请查看日志。' && !s.activeIds.includes(t.id)){const button=actionButton('核验通过','approve');button.classList.add('icon-success');button.onclick=()=>act(async()=>{if(!confirm('确认已完成人工核验，将此任务标记为已完成？'))return;await api(`/api/tasks/${t.id}/approve`,{});await refresh();});buttons.append(button);}
    if(['failed','incomplete','stopped','interrupted'].includes(t.status)){const retry=actionButton('重试','retry');retry.onclick=()=>act(async()=>{if(t.status==='interrupted'&&!confirm('请确认上次 Codex 和测试进程已经退出，再重试。'))return;await api(`/api/tasks/${t.id}/retry`,{});await refresh();});buttons.append(retry);}
    if(['queued','preparing','coding','verifying','publishing'].includes(t.status)){const stop=actionButton('停止','stop');stop.classList.add('icon-danger');stop.onclick=()=>act(async()=>{await api(`/api/tasks/${t.id}/stop`,{});notice('停止请求已发出。');});buttons.append(stop);}
    if(!s.activeIds.includes(t.id) && !['preparing','coding','verifying','publishing'].includes(t.status)){const remove=actionButton('删除','clear');remove.classList.add('icon-danger');remove.onclick=()=>act(async()=>{if(!confirm('确定删除此任务记录？本地工作区、附件和日志将保留。'))return;await api(`/api/tasks/${t.id}/delete`,{});await refresh();});buttons.append(remove);}
    if(t.prUrl){const u=new URL(t.prUrl);if(['http:','https:'].includes(u.protocol)){const a=el('a','打开 Gitea PR ↗');a.href=u.href;a.target='_blank';a.rel='noopener noreferrer';buttons.append(a);}}
    card.append(buttons);$('#tasks').append(card);

  }
  updateDurations();
  if(selectedLog) {const task=s.tasks.find(t=>t.id===selectedLog);$('#continueForm').hidden=!task?.sessions?.length || !['review','completed','failed','incomplete','stopped','interrupted'].includes(task.status) || s.activeIds.includes(task.id);}
  if(selectedLog) await loadLog();
}
let dashboardRange='today', dashboardState=null;
document.querySelectorAll('[data-range]').forEach(button=>button.addEventListener('click',()=>{
  dashboardRange=button.dataset.range;
  document.querySelectorAll('[data-range]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));
  if(dashboardState) renderDashboard(...dashboardState);
}));
function renderDashboard(tasks,activeIds){
  dashboardState=[tasks,activeIds];
  const now=new Date(), start=new Date(now.getFullYear(),now.getMonth(),now.getDate());
  if(dashboardRange==='week') start.setDate(start.getDate()-(start.getDay()+6)%7);
  if(dashboardRange==='month') start.setDate(1);
  const end=new Date(start);if(dashboardRange==='month') end.setMonth(end.getMonth()+1);else end.setDate(end.getDate()+(dashboardRange==='week'?7:1));
  const periodTasks=tasks.filter(task=>{const date=new Date(task.createdAt);return date>=start && date<end;});
  const stats=[['待人工核验',['review'],'review'],['执行中',['preparing','coding','verifying','publishing'],'running'],['异常与未完成',['incomplete','failed','interrupted'],'attention'],['已完成',['completed'],'complete']];
  const container=$('#dashboardStats');container.replaceChildren();
  for(const [label,statuses,kind] of stats){
    const count=periodTasks.filter(task=>statuses.includes(task.status)).length;
    const topbar=$(`#topbar-${kind}`);if(topbar) topbar.textContent=tasks.filter(task=>statuses.includes(task.status)).length;
    const card=el('div',null,`dashboard-stat dashboard-stat-${kind}`);card.append(el('span',label,'dashboard-stat-label'),el('strong',String(count),'dashboard-stat-number'));container.append(card);
  }
  const totalTokens=periodTasks.reduce((sum,task)=>sum+(task.usage?.input || 0)+(task.usage?.output || 0),0);
  const totalMs=periodTasks.reduce((sum,task)=>sum+(task.elapsedMs || 0)+(task.startedAt && (task.finishedAt || activeIds.includes(task.id)) ? Math.max(0,(task.finishedAt ? Date.parse(task.finishedAt) : Date.now())-Date.parse(task.startedAt)) : 0),0);
  const seconds=Math.floor(totalMs/1000), minutes=Math.floor(seconds/60), hours=Math.floor(minutes/60);
  const tokenValue=totalTokens>100000000 ? `${(totalTokens/100000000).toFixed(2).replace(/\.?0+$/,'')} 亿` : totalTokens>10000 ? `${(totalTokens/1000).toFixed(1).replace(/\.0$/,'')} k` : totalTokens.toLocaleString();
  const totals=$('#dashboardTotals');totals.replaceChildren();
  for(const [label,value] of [['消耗 Token',tokenValue],['任务总耗时',hours ? `${hours}小时 ${minutes%60}分` : minutes ? `${minutes}分 ${seconds%60}秒` : `${seconds}秒`]]){
    const card=el('div',null,'dashboard-stat');card.append(el('span',label,'dashboard-stat-label'),el('strong',value,'dashboard-stat-number'));totals.append(card);
  }
  const heatmap=$('#dashboardHeatmap');heatmap.replaceChildren(el('div','Token 消耗热力图','dashboard-heatmap-title'));
  const cells=el('div',null,'heatmap-cells'), size=dashboardRange==='today'?24:dashboardRange==='month'?end.getDate()===1?new Date(end.getTime()-86400000).getDate():31:7;
  const counts=Array(size).fill(0);
  for(const task of periodTasks){const date=new Date(task.createdAt);counts[dashboardRange==='today'?date.getHours():dashboardRange==='month'?date.getDate()-1:(date.getDay()+6)%7]+=(task.usage?.input || 0)+(task.usage?.output || 0);}
  const max=Math.max(...counts,1);
  counts.forEach((count,i)=>{const item=el('div',null,'heatmap-item'), cell=el('div',null,`heatmap-cell heatmap-level-${count ? Math.ceil(count/max*4) : 0}`), label=dashboardRange==='today'?`${String(i).padStart(2,'0')}:00`:dashboardRange==='month'?`${i+1}日`:`周${'一二三四五六日'[i]}`;cell.title=`${label}：${count.toLocaleString()} Token`;cell.setAttribute('aria-label',cell.title);item.append(cell,el('span',dashboardRange==='today'?(i%3===0?String(i).padStart(2,'0'):''):dashboardRange==='month'?(i%5===0?String(i+1):''):label));cells.append(item);});
  heatmap.append(cells);
  const recent=$('#dashboardRecent');recent.replaceChildren();
  const ordered=tasks.filter(task=>task.status!=='completed').sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
  if(!ordered.length){recent.append(el('div','暂无未完成任务','dashboard-empty'));return;}
  for(const task of ordered.slice(0,5)){
    const row=el('div',null,'dashboard-task'), details=el('div',null,'dashboard-task-main'), title=el('button',task.title,'task-title');title.type='button';title.onclick=()=>act(()=>openLog(task));
    details.append(title);if(task.project)details.append(el('div',task.project.name,'dashboard-task-project'));
    row.append(details,el('span',labels[task.status]||task.status,`badge status-${task.status}`));recent.append(row);
  }
}
function renderMessage(text, taskId) {
  const container=el('div',null,'log-text');
  function inline(parent, value) {
    const pattern=/`([^`\n]+)`|\[([^\]\n]+)\]\((<[^>\n]+>|[^)\s]+)\)|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*/g;
    let last=0, match;
    while((match=pattern.exec(value))){
      parent.append(document.createTextNode(value.slice(last,match.index)));
      if(match[1]!==undefined) parent.append(el('code',match[1]));
      else if(match[4]!==undefined || match[5]!==undefined) {const strong=el('strong');inline(strong,match[4] ?? match[5]);parent.append(strong);}
      else {
        const target=match[3].replace(/^<|>$/g,'');
        if(/^https?:\/\//i.test(target)){
          const link=el('a',match[2]);link.href=target;link.target='_blank';link.rel='noopener noreferrer';parent.append(link);
        } else {
          const wrapper=el('span',null,'file-reference-wrap'), reference=el('button',match[2],'file-reference');reference.type='button';reference.title=target;
          const line=target.match(/:(\d+)(?::\d+)?$/);if(line)reference.append(document.createTextNode(` (line ${line[1]})`));
          const menu=el('span',null,'file-reference-menu'), open=el('button','默认程序打开','secondary');menu.hidden=true;open.type='button';
          reference.onclick=()=>{menu.hidden=!menu.hidden;};
          const errorText=el('span',null,'error');errorText.setAttribute('role','status');
          open.onclick=async()=>{errorText.textContent='';try{await api(`/api/tasks/${taskId}/open-file`,{path:target});menu.hidden=true;}catch(error){errorText.textContent=error.message;}};
          menu.append(open,errorText);wrapper.append(reference,menu);parent.append(wrapper);
        }
      }
      last=pattern.lastIndex;
    }
    parent.append(document.createTextNode(value.slice(last)));
  }
  const lines=text.split(/\r?\n/);let paragraph=[],list=null,code=null;
  function flush(){if(paragraph.length){const p=el('p');inline(p,paragraph.join('\n'));container.append(p);paragraph=[];}list=null;}
  for(const line of lines){
    if(/^\s*```/.test(line)){
      if(code){container.append(code);code=null;}else{flush();code=el('pre',null,'message-code');}
      continue;
    }
    if(code){code.textContent+=(code.textContent?'\n':'')+line;continue;}
    if(!line.trim()){flush();continue;}
    const bullet=line.match(/^\s*[-*]\s+(.+)$/);
    if(bullet){if(!list){flush();list=el('ul');container.append(list);}const li=el('li');inline(li,bullet[1]);list.append(li);}
    else {list=null;paragraph.push(line);}
  }
  flush();if(code)container.append(code);return container;
}
function renderLog(raw) {
  const feed=$('#log');
  const states=new Map([...feed.querySelectorAll('details')].map(detail=>[detail.dataset.key,detail.open]));
  const entries=[], items=new Map(); let plain=[];
  if(selectedLogTask?.description) entries.push({kind:'user',text:selectedLogTask.description+(selectedLogTask.acceptance ? '\n\n验收标准：'+selectedLogTask.acceptance : ''),attachments:selectedLogTask.attachments});
  function flushPlain(){if(plain.length){entries.push({kind:'plain',text:plain.join('\n')});plain=[];}}
  for(const line of raw.split(/\r?\n/)) {
    let event; try {event=JSON.parse(line);} catch {plain.push(line);continue;}
    if(!event || typeof event!=='object' || !event.type){plain.push(line);continue;}
    flushPlain();
    if(event.type==='task.started' && !Number.isNaN(Date.parse(event.timestamp))) entries.push({kind:'time',text:new Date(event.timestamp).toLocaleString('zh-CN',{hour12:false})});
    else if(event.type==='thread.started'){items.clear();entries.push({kind:'marker',text:'会话开始'});}
    else if(event.type==='turn.started') {items.clear();entries.push({kind:'marker',text:'开始执行'});}
    else if(event.type==='task.user_message') entries.push({kind:'user',text:event.text,attachments:event.attachments});
    else if(event.type==='turn.completed') entries.push({kind:'marker',text:'执行完成'});
    else if(event.type==='turn.failed') entries.push({kind:'plain',text:`执行失败：${event.error?.message || JSON.stringify(event.error || event)}`});
    else if(event.type.startsWith('item.') && event.item){
      const item=event.item, key=item.id;
      if(key && items.has(key)) Object.assign(items.get(key),{item});
      else {const entry={kind:'item',item};entries.push(entry);if(key)items.set(key,entry);}
    } else entries.push({kind:'unknown',text:line});
  }
  flushPlain();feed.replaceChildren();
  let commandGroup=null, commandList=null;
  entries.forEach((entry,index)=>{
    const item=entry.item;
    if(entry.kind==='plain' && !entry.text.trim())return;
    if(entry.kind==='time'){commandGroup=null;commandList=null;feed.append(el('div',entry.text,'log-time'));return;}
    if(entry.kind==='marker'){
      commandGroup=null;commandList=null;feed.append(el('div',entry.text,'log-marker'));return;
    }
    if(entry.kind==='user'){commandGroup=null;commandList=null;const article=el('article',null,'log-message log-user');article.setAttribute('aria-label','你的消息');article.append(renderMessage(entry.text || '',selectedLog));if(entry.attachments?.length){const list=el('div',null,'attachment-list');for(const attachment of entry.attachments){const name=typeof attachment==='string'?attachment:attachment.name;const image=/\.(png|jpe?g|gif|webp)$/i.test(name);const card=el('div',null,`attachment ${image?'attachment-image':'attachment-file'}`);if(image&&attachment.path){const preview=el('button');preview.type='button';preview.className='attachment-preview-button';preview.setAttribute('aria-label',`预览 ${name}`);const src=`/api/tasks/${encodeURIComponent(selectedLog)}/attachment?path=${encodeURIComponent(attachment.path)}`;preview.onclick=()=>{const dialog=$('#attachmentPreview');$('#attachmentPreviewImage').src=src;$('#attachmentPreviewImage').alt=name;dialog.showModal();};const img=el('img');img.src=src;img.alt='';preview.append(img);card.append(preview);}else card.append(el('span',name,'attachment-name'));card.title=name;list.append(card);}article.append(list);}feed.append(article);return;}
    if(item?.type==='agent_message' || item?.type==='reasoning'){
      commandGroup=null;commandList=null;
      const article=el('article',null,'log-message');article.append(el('div',item.type==='agent_message'?'Codex':'思考','log-label'),renderMessage(item.text || '',selectedLog));feed.append(article);return;
    }
    if(!commandGroup){
      commandGroup=el('details',null,'command-group');commandGroup.dataset.key=`commands:${index}`;commandGroup.open=states.get(commandGroup.dataset.key) ?? false;
      commandGroup.append(el('summary','执行过程','command-group-title'));commandList=el('div',null,'command-list');commandGroup.append(commandList);feed.append(commandGroup);
    }
    const detail=el('details',null,'command-item');detail.dataset.key=`event:${index}:${item?.id || entry.kind}`;detail.open=states.get(detail.dataset.key) || false;
    let title='其他事件',body=entry.text || '';
    if(item?.type==='command_execution'){title=item.command || '命令';body=[item.command,item.aggregated_output,item.exit_code!=null?`退出码：${item.exit_code}`:''].filter(Boolean).join('\n\n');}
    else if(item?.type==='file_change'){title='文件变更';body=(item.changes || []).map(change=>`${change.kind || '修改'}  ${change.path || ''}`).join('\n') || JSON.stringify(item,null,2);}
    else if(item?.type==='mcp_tool_call'){title=`工具调用 · ${item.tool || item.server || '工具'}`;body=JSON.stringify(item,null,2);}
    else if(item){title=`执行记录 · ${item.type || '事件'}`;body=JSON.stringify(item,null,2);}
    else if(entry.kind==='plain')title='运行输出';
    const summary=el('summary'),label=el('span',title,'command-label');label.title=title;summary.append(label);
    if(item?.status==='in_progress')summary.append(el('span','运行中','command-status'));else if(item?.exit_code!=null && item.exit_code!==0)summary.append(el('span',`退出码 ${item.exit_code}`,'command-error'));
    detail.append(summary,el('pre',body,'log-output'));commandList.append(detail);
  });
  $('#rawLogContent').textContent=raw;
}
async function loadLog(){const id=selectedLog;const r=await api(`/api/tasks/${id}/log`);if(id!==selectedLog)return;const raw=r.log||'';if(raw===displayedLog)return;displayedLog=raw;if(raw)renderLog(raw);else $('#log').replaceChildren(el('p','等待执行输出…','muted'));if(scrollLogOnLoad){scrollLogOnLoad=false;const content=$('.content');content.scrollTop=content.scrollHeight;}}

const views = {overview:['dashboard','工作台'],queue:['queue','任务队列'],projects:['projects','项目列表'],settings:['settings','基础配置'],executionSettings:['settings','基础配置']};
const projectTrigger=$('#projectTrigger'), projectMenu=$('#projectMenu'), projectOptions=$('#projectOptions'), projectInput=$('#taskForm').elements.projectId;
let projectItems=[], activeProject=0;
function updateProjects() {
  const selected=projectItems.find(item=>item.dataset.value===projectInput.value);
  $('#projectValue').textContent=selected ? selected.dataset.name : '请选择项目';
  projectItems.forEach((item,i)=>{item.setAttribute('aria-selected',String(item===selected));item.classList.toggle('is-active',i===activeProject);});
  updateSubmitButtons();
  if(!projectMenu.hidden && projectItems.length) projectTrigger.setAttribute('aria-activedescendant',projectItems[activeProject].id);
  else projectTrigger.removeAttribute('aria-activedescendant');
}
function updateProjectScrollHints(){
  projectMenu.classList.toggle('can-scroll-up',projectOptions.scrollTop>1);
  projectMenu.classList.toggle('can-scroll-down',projectOptions.scrollTop+projectOptions.clientHeight<projectOptions.scrollHeight-1);
}
projectOptions.addEventListener('scroll',updateProjectScrollHints);
function closeProjects(){projectMenu.hidden=true;projectTrigger.setAttribute('aria-expanded','false');projectTrigger.removeAttribute('aria-activedescendant');}
function openProjects(){if(!projectItems.length){notice('暂无可选项目。');return;} activeProject=Math.max(0,projectItems.findIndex(item=>item.dataset.value===projectInput.value));projectMenu.hidden=false;projectTrigger.setAttribute('aria-expanded','true');updateProjects();projectMenu.classList.remove('is-scrollable');projectMenu.classList.toggle('is-scrollable',projectOptions.scrollHeight>projectOptions.clientHeight);projectItems[activeProject].scrollIntoView({block:'nearest'});updateProjectScrollHints();}
function chooseProject(index){projectInput.value=projectItems[index].dataset.value;localStorage.setItem('taskPilotLastProject',projectInput.value);projectTrigger.removeAttribute('aria-invalid');updateProjects();closeProjects();projectTrigger.focus();}
async function loadProjects() {
  const selected=projectInput.value || localStorage.getItem('taskPilotLastProject') || '';
  projectTrigger.disabled=true;
  try {
    const projects=await api('/api/projects');
    projectOptions.replaceChildren();
    projectItems=projects.map((project,i)=>{
      const item=el('div');item.id=`projectOption${i}`;item.dataset.value=project.id;item.dataset.name=project.name;item.setAttribute('role','option');
      const text=el('div',null,'project-option-text');text.append(el('div',project.name,'project-name'),el('div',project.path,'project-path'));
      const check=el('span','✓');check.setAttribute('aria-hidden','true');item.append(text,check);
      item.addEventListener('click',()=>chooseProject(i));projectOptions.append(item);return item;
    });
    projectInput.value=projects.some(project=>project.id===selected)?selected:'';
    updateProjects();
  } catch(error) {projectInput.value='';projectItems=[];projectOptions.replaceChildren();updateProjects();throw error;}
  finally {projectTrigger.disabled=false;}
}
projectTrigger.addEventListener('click',()=>projectMenu.hidden?openProjects():closeProjects());
projectTrigger.addEventListener('keydown',event=>{
  if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
    event.preventDefault();if(projectMenu.hidden) openProjects();
    else {activeProject=event.key==='Home'?0:event.key==='End'?projectItems.length-1:(activeProject+(event.key==='ArrowDown'?1:-1)+projectItems.length)%projectItems.length;updateProjects();projectItems[activeProject].scrollIntoView({block:'nearest'});}
  } else if(event.key==='Escape'&&!projectMenu.hidden){event.preventDefault();event.stopPropagation();closeProjects();}
  else if(event.key==='Enter'&&!projectMenu.hidden){event.preventDefault();chooseProject(activeProject);}
});
projectOptions.addEventListener('mousedown',event=>event.preventDefault());
projectTrigger.addEventListener('blur',closeProjects);
document.addEventListener('pointerdown',event=>{if(!event.target.closest('#projectMenu')&&!event.target.closest('#projectTrigger'))closeProjects();});
$('#newTask').addEventListener('close',closeProjects);
let projectListData=[], draggedProject=null;
function showView() {
  const name = location.hash.slice(1) || 'overview';
  const logId=name.startsWith('log/') ? decodeURIComponent(name.slice(4)) : null;
  const [panel,title] = logId ? ['logPanel','执行记录'] : (views[name] || views.overview);
  for (const id of ['queue','settings','projects','dashboard']) $(`#${id}`).hidden = id !== panel;
  $('.columns').hidden = panel !== 'queue';
  $('#logPanel').hidden = true; $('#continueForm').hidden = true; selectedLog = null;
  $('#viewTitle').textContent = title;
  for (const link of document.querySelectorAll('.sidebar a[href^="#"]')) {
    const active = !logId && link.getAttribute('href') === `#${views[name] ? name : 'overview'}`;
    link.classList.toggle('nav-active', active);
    if (active) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  }
  for (const [id,view] of [['settingsToggle','settings']]) {
    const button=$(`#${id}`), active=panel===view;
    button.classList.toggle('nav-active',active);
    if(active) button.setAttribute('aria-current','page'); else button.removeAttribute('aria-current');
  }
  $('.content').scrollTop=0;
  if(logId) act(async()=>{const state=await api('/api/state');if(location.hash!==`#log/${encodeURIComponent(logId)}`) return;const task=state.tasks.find(t=>t.id===logId);if(!task) throw Error('任务不存在');await showLog(task);await refresh();});
  if(panel==='projects') act(renderProjectList);
  resizeTextareas();
}
$('#openTask').onclick=()=>{ $('#taskNotice').textContent=''; $('#newTask').showModal(); resizeTextareas(); act(loadProjects); };
$('#closeTask').onclick=$('#cancelTask').onclick=()=>$('#newTask').close();
$('#settingsToggle').onclick=()=>{location.hash='settings';};
window.addEventListener('hashchange',showView);
document.querySelectorAll('a[href="#queue"],a[href="#overview"]').forEach(link=>link.addEventListener('click',()=>{if(selectedLog && link.hash===location.hash)showView();}));
showView();
$('#openRawLog').onclick=()=>$('#rawLogDialog').showModal();
$('#closeRawLog').onclick=()=>$('#rawLogDialog').close();
$('#closeLog').onclick=()=>{if(location.hash==='#queue')showView();else location.hash='queue';};
$('#continueMessage').addEventListener('keydown',event=>{
  if(event.key!=='Enter' || event.isComposing || event.keyCode===229 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  const form=$('#continueForm'), button=form.querySelector('button[type=submit]');
  if(!event.repeat && !button.disabled && !form.hidden) form.requestSubmit(button);
});
$('#continueForm').onsubmit=e=>{e.preventDefault();act(async()=>{const id=selectedLog, field=$('#continueMessage'), button=e.target.querySelector('button');continueSubmitting=true;updateSubmitButtons();$('#continueNotice').textContent='';try{await api(`/api/tasks/${id}/continue`,{message:field.value,model:e.target.elements.model.value,attachments:await encodeAttachments(continueFiles)});rememberModel(e.target.elements.model.value);field.value='';clearFiles(continueFiles,'#continueAttachmentList');$('#continueForm').hidden=true;await refresh();requestAnimationFrame(()=>{if(selectedLog!==id)return;const messages=document.querySelectorAll('#log .log-user');messages[messages.length-1]?.scrollIntoView({block:'start',behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});});}catch(error){$('#continueNotice').textContent=error.message;}finally{continueSubmitting=false;updateSubmitButtons();}});};
async function saveConfig(form) { const values=Object.fromEntries(new FormData(form)); for (const key of ['timeoutMinutes','maxConcurrentTasks']) if (key in values) values[key]=Number(values[key]); const next={...savedConfig,...values}; await api('/api/config',next); savedConfig=next; await refresh(); }
$('#configForm').onsubmit=e=>{e.preventDefault();act(async()=>{await saveConfig(e.target);notice('基础配置已保存。');});};
const authTrigger=$('#authModeTrigger'), authOptions=$('#authModeOptions');
const authItems=[...authOptions.querySelectorAll('[role=option]')];
let activeAuth=0;
function updateAuthOptions() {
  const value=$('#authMode').value;
  $('#authModeValue').textContent=authItems.find(item=>item.dataset.value===value).firstChild.textContent;
  authItems.forEach((item,i)=>{item.setAttribute('aria-selected',String(item.dataset.value===value));item.classList.toggle('is-active',i===activeAuth);});
  authTrigger.setAttribute('aria-activedescendant',authItems[activeAuth].id);
}
function closeAuthOptions() {authOptions.hidden=true;authTrigger.setAttribute('aria-expanded','false');authTrigger.removeAttribute('aria-activedescendant');}
function openAuthOptions() {activeAuth=authItems.findIndex(item=>item.dataset.value===$('#authMode').value);updateAuthOptions();authOptions.hidden=false;authTrigger.setAttribute('aria-expanded','true');}
function chooseAuthOption(index) {$('#authMode').value=authItems[index].dataset.value;$('#authMode').onchange();closeAuthOptions();authTrigger.focus();}
authTrigger.addEventListener('click',()=>authOptions.hidden?openAuthOptions():closeAuthOptions());
authTrigger.addEventListener('keydown',event=>{
  if (['ArrowDown','ArrowUp','Home','End'].includes(event.key)) {
    event.preventDefault();
    if(authOptions.hidden) openAuthOptions();
    else {activeAuth=event.key==='Home'?0:event.key==='End'?authItems.length-1:(activeAuth+(event.key==='ArrowDown'?1:-1)+authItems.length)%authItems.length;updateAuthOptions();}
  } else if(event.key==='Escape'&&!authOptions.hidden){event.preventDefault();closeAuthOptions();}
  else if(event.key==='Enter'&&!authOptions.hidden){event.preventDefault();chooseAuthOption(activeAuth);}
});
authOptions.addEventListener('mousedown',event=>event.preventDefault());
authItems.forEach((item,i)=>item.addEventListener('click',()=>chooseAuthOption(i)));
document.addEventListener('pointerdown',event=>{if(!event.target.closest('.select-field'))closeAuthOptions();});
authTrigger.addEventListener('blur',closeAuthOptions);
$('#authMode').onchange=()=>{activeAuth=authItems.findIndex(item=>item.dataset.value===$('#authMode').value);updateAuthOptions();const token=$('#authMode').value==='token';$('#usernameField').hidden=token;$('#authForm').elements.username.required=!token;$('#secretLabel').firstChild.textContent=token?'访问令牌':'密码';$('#authForm').elements.secret.autocomplete=token?'off':'current-password';updateSubmitButtons();};
$('#authMode').onchange();
$('#authForm').onsubmit=e=>{e.preventDefault();act(async()=>{const input=Object.fromEntries(new FormData(e.target));await api('/api/auth',input);e.target.elements.secret.value='';updateSubmitButtons();await refresh();notice('认证已保存。');});};
$('#clearAuth').onclick=()=>act(async()=>{await api('/api/auth',{mode:'clear'});$('#authForm').reset();$('#authMode').onchange();await refresh();notice('认证已清除。');});
$('#check').onclick=()=>act(async()=>{notice('正在检查…');notice((await api('/api/check',{})).message);});
let attachments=[], continueFiles=[];
function renderAttachments(files, selector){
  const list=$(selector);list.replaceChildren();
  files.forEach((entry,index)=>{
    const card=el('div',null,entry.url?'attachment attachment-image':'attachment attachment-file');
    if(entry.url){const image=el('img');image.src=entry.url;image.alt=entry.file.name;card.append(image);}
    else {const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('class','attachment-icon');icon.setAttribute('aria-hidden','true');const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d','M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.7 3.7 0 0 1 5.2 5.2l-9.2 9.2a1.8 1.8 0 0 1-2.6-2.6l8.5-8.5');icon.append(path);card.append(icon,el('span',entry.file.name,'attachment-name'));}
    card.title=entry.file.name;
    const remove=el('button','×','attachment-remove');remove.type='button';remove.setAttribute('aria-label',`移除附件 ${entry.file.name}`);
    remove.onclick=()=>{if(entry.url)URL.revokeObjectURL(entry.url);files.splice(index,1);renderAttachments(files,selector);};
    card.append(remove);list.append(card);
  });
}
function addFiles(files, incoming, selector){
  for(const file of incoming) files.push({file,url:/^image\/(png|jpeg|gif|webp)$/.test(file.type)?URL.createObjectURL(file):null});
  renderAttachments(files,selector);
}
function clearFiles(files, selector){files.forEach(entry=>{if(entry.url)URL.revokeObjectURL(entry.url);});files.length=0;renderAttachments(files,selector);}
function setupFiles(input, target, files, selector){
  $(input).addEventListener('change',event=>{addFiles(files,event.target.files,selector);event.target.value='';});
  const area=$(target);
  area.addEventListener('paste',event=>{
    const clipboard=event.clipboardData;
    const incoming=Array.from(clipboard?.files || []);
    if(!incoming.length) incoming.push(...Array.from(clipboard?.items || []).filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean));
    if(!incoming.length) return;
    event.preventDefault();
    addFiles(files,incoming,selector);
  });
  area.addEventListener('dragover',event=>{if(event.dataTransfer.types.includes('Files')){event.preventDefault();area.classList.add('drag-over');}});
  area.addEventListener('dragleave',event=>{if(!area.contains(event.relatedTarget))area.classList.remove('drag-over');});
  area.addEventListener('drop',event=>{if(event.dataTransfer.types.includes('Files')){event.preventDefault();area.classList.remove('drag-over');addFiles(files,event.dataTransfer.files,selector);}});
}
setupFiles('#attachments','#newTask',attachments,'#attachmentList');
setupFiles('#continueAttachments','#continueForm',continueFiles,'#continueAttachmentList');
async function encodeAttachments(entries){
  const files=entries.map(entry=>entry.file);
  if(files.length>20) throw Error('附件最多 20 个');
  if(files.reduce((n,f)=>n+f.size,0)>10*1024*1024) throw Error('附件总大小不能超过 10 MB');
  return Promise.all(files.map(file=>new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve({name:file.name,data:reader.result.split(',')[1]});reader.onerror=()=>reject(Error('附件读取失败'));reader.readAsDataURL(file);})));
}
$('#taskForm textarea[name=description]').addEventListener('keydown',event=>{
  if(event.key!=='Enter' || event.isComposing || event.keyCode===229 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  const form=$('#taskForm'), button=form.querySelector('button:not([type]),button[type=submit]');
  if(!event.repeat && !button.disabled) form.requestSubmit(button);
});
$('#taskForm').onsubmit=e=>{e.preventDefault();if(!projectInput.value){projectTrigger.setAttribute('aria-invalid','true');notice('请选择所属项目。');projectTrigger.focus();return;}act(async()=>{taskSubmitting=true;updateSubmitButtons();try{const values=Object.fromEntries(new FormData(e.target)); values.attachments=await encodeAttachments(attachments); await api('/api/tasks',values);rememberModel(values.model);e.target.reset();setModels();clearFiles(attachments,'#attachmentList');updateProjects();$('#newTask').close();notice('任务已提交。');await refresh();}finally{taskSubmitting=false;updateSubmitButtons();}});};
async function poll(){try{await refresh();}catch(e){notice(`连接中断：${e.message}。正在尝试重新连接。`);}setTimeout(poll,2000);}poll();

async function renderProjectList() {
  projectListData=await api('/api/projects');
  const list=$('#projectList'); list.replaceChildren();
  if(!projectListData.length) list.append(el('div','暂无项目','empty'));
  projectListData.forEach((project,index)=>{
    const card=el('article',null,'project-card'); card.draggable=true;
    card.ondragstart=event=>{draggedProject=project.id;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',project.id);};
    card.ondragover=event=>{event.preventDefault();event.dataTransfer.dropEffect='move';};
    card.ondrop=event=>{event.preventDefault();const from=projectListData.findIndex(p=>p.id===draggedProject);if(from>=0 && from!==index) act(()=>moveProject(from,index));draggedProject=null;};
    card.ondragend=()=>{draggedProject=null;};
    const header=el('div',null,'project-card-header'), heading=el('div',null,'project-heading');
    heading.append(el('h3',project.name),el('div',project.path,'project-path'));
    const controls=el('div',null,'actions');
    actionIcons.top='M5 4h14 M12 20V8 M6 14l6-6 6 6';
    const top=actionButton(`置顶 ${project.name}`,'top'); top.type='button'; top.disabled=index===0;
    top.onclick=()=>act(()=>moveProject(index,0)); controls.append(top);
    for(const [label,offset] of [['上移',-1],['下移',1]]) {const button=actionButton(`${label} ${project.name}`,offset<0?'up':'down');button.type='button';button.disabled=index+offset<0 || index+offset>=projectListData.length;button.setAttribute('aria-label',`${label} ${project.name}`);button.onclick=()=>act(()=>moveProject(index,index+offset));controls.append(button);}
    header.append(heading,controls);card.append(header);
    function renderFeatures(parentId=null, depth=1) {
      const features=el('ul',null,'feature-list');
      for(const feature of project.features.filter(item=>(item.parentId ?? null)===parentId)) {
        const item=el('li'), row=el('div',null,'feature-row');
        row.append(el('span',feature.name));
        if(depth<3) {
          const addChild=el('button','＋','feature-child-add'); addChild.type='button';
          addChild.setAttribute('aria-label',`为 ${feature.name} 新增子功能`); addChild.title='新增子功能';
          addChild.onclick=()=>openFeature(project.id,feature.id);
          row.append(addChild);
        }
        item.append(row);
        const children=renderFeatures(feature.id,depth+1);
        if(children.childElementCount) item.append(children);
        features.append(item);
      }
      return features;
    }
    const features=renderFeatures();
    if(project.features.length) card.append(features);
    const add=el('button','＋ 新增功能','secondary project-add');add.type='button';
    add.onclick=()=>openFeature(project.id);
    card.append(add);list.append(card);
  });
  updateSubmitButtons();
}
async function moveProject(from,to) {
  const ids=projectListData.map(p=>p.id);ids.splice(to,0,ids.splice(from,1)[0]);
  await api('/api/projects/order',{ids});await renderProjectList();
}

let featureProjectId=null, featureParentId=null;
function openFeature(projectId,parentId=null) {
  featureProjectId=projectId; featureParentId=parentId;
  $('#featureDialogTitle').textContent=parentId ? '新增子功能' : '新增功能';
  $('#featureForm').reset(); $('#featureNotice').textContent=''; updateSubmitButtons();
  $('#featureDialog').showModal(); $('#featureForm').elements.name.focus();
}
$('#closeFeature').onclick=$('#cancelFeature').onclick=()=>$('#featureDialog').close();
$('#featureForm').onsubmit=async event=>{
  event.preventDefault();
  if(featureSubmitting) return;
  featureSubmitting=true;
  const submit=event.target.querySelector('[type=submit]');submit.disabled=true;
  try {
    await api('/api/projects/features',{projectId:featureProjectId,parentId:featureParentId,name:event.target.elements.name.value});
    $('#featureDialog').close();
    await renderProjectList();
  } catch(error) { $('#featureNotice').textContent=error.message; }
  finally {featureSubmitting=false;updateSubmitButtons();}
};
