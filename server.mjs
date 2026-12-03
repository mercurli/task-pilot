import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, renameSync, realpathSync, statSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { validateConfig, executeTask, gitea, command, authConfigured, gitAuthEnvironment, codexProjects, projectRepository, taskTitle, fileReferencePath, validateFeatureParent, resolveCodexPath } from './core.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(root, 'data');
mkdirSync(dataDir, { recursive: true });
const lockFile = path.join(dataDir, 'server.lock');
if (existsSync(lockFile)) {
  const owner = Number(readFileSync(lockFile,'utf8'));
  let alive = true;
  try { process.kill(owner, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
  if (alive && process.platform === 'win32' && Number.isSafeInteger(owner) && owner > 0) {
    const identity = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ProcessId=${owner}" | Select-Object Name,CommandLine | ConvertTo-Json -Compress`], {encoding:'utf8', windowsHide:true}).trim();
    const previous = identity ? JSON.parse(identity) : null;
    alive = previous?.Name === 'node.exe' && /(^|[\\/\s"'])server\.mjs([\s"']|$)/.test(previous.CommandLine || '');
  }
  if (alive) throw Error('此数据目录已有运行中的服务，请先停止原服务');
  unlinkSync(lockFile);
}
writeFileSync(lockFile, String(process.pid), {flag:'wx'});
process.on('exit',()=>{try{unlinkSync(lockFile);}catch{}});
const db = new DatabaseSync(path.join(dataDir, 'tasks.sqlite'));
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS project_data (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
const projectData = id => { const row=db.prepare('SELECT payload FROM project_data WHERE id=?').get(id); return row ? JSON.parse(row.payload) : null; };
const saveProjectData = (id, value) => db.prepare('INSERT OR REPLACE INTO project_data VALUES (?, ?)').run(id, JSON.stringify(value));
const all = () => db.prepare('SELECT payload FROM tasks ORDER BY rowid DESC').all().map(r => JSON.parse(r.payload));
function taskLogInfo(t) {
  const file = path.join(dataDir, `${t.id}.log`);
  if (!existsSync(file)) return {sessions:[], usage:null};
  const ids = [];
  let usage = null;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.includes('thread.started') && !line.includes('turn.completed')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'turn.completed' && Number.isFinite(event.usage?.input_tokens) && Number.isFinite(event.usage?.output_tokens)) {
        usage ||= {input:0, output:0};
        usage.input += event.usage.input_tokens; usage.output += event.usage.output_tokens;
      }
      if (event.type === 'thread.started' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(event.thread_id) && !ids.includes(event.thread_id)) ids.push(event.thread_id);
    } catch {}
  }
  return {sessions:ids, usage};
}
function failureReport(t) {
  if (t.error !== 'Codex 报告任务未完成，请查看日志。') return '';
  if (t.failureReport) return t.failureReport;
  const file = path.join(dataDir, `${t.id}.log`);
  if (!existsSync(file)) return '';
  const lastRun = readFileSync(file,'utf8').split('\n--- coding ---\n').at(-1);
  let result;
  for (const line of lastRun.split(/\r?\n/)) {
    try { const event=JSON.parse(line); if(event.type==='item.completed' && event.item?.type==='agent_message') result=event.item.text; } catch {}
  }
  return /(?:^|\n)TASK_RESULT: INCOMPLETE\s*$/.test(result || '') ? result.replace(/(?:^|\n)TASK_RESULT: INCOMPLETE\s*$/, '').trim().slice(0,2000) : '';
}
const snapshotRun = t => ({startedAt:t.startedAt || t.createdAt, finishedAt:t.finishedAt || new Date().toISOString(), status:t.status, result:t.result || '', error:t.error || '', verification:t.verification || null, followup:t.followup || '', logFile:`${t.id}.log`});
const save = t => db.prepare('INSERT OR REPLACE INTO tasks VALUES (?, ?)').run(t.id, JSON.stringify(t));
const get = id => { const row = db.prepare('SELECT payload FROM tasks WHERE id=?').get(id); if (!row) throw Error('任务不存在'); return JSON.parse(row.payload); };
function codexModels() {
  try { return JSON.parse(readFileSync(path.join(process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME, '.codex'), 'models_cache.json'), 'utf8')).models.filter(m=>m.visibility === 'list').map(m=>({id:m.slug, name:m.display_name || m.slug})); } catch { return []; }
}
const modelValue = value => { if (value === undefined || value === '') return ''; if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) throw Error('模型名称不合法'); return value; };
const configFile = path.join(root, 'config.local.json');
let config = {maxConcurrentTasks:3, ...JSON.parse(readFileSync(existsSync(configFile) ? configFile : path.join(root, 'config.example.json'), 'utf8'))};
const authFile = path.join(dataDir, 'auth.json');
function clearAuth() {
  delete process.env.GITEA_USERNAME; delete process.env.GITEA_PASSWORD; delete process.env.GITEA_TOKEN; delete process.env.TASK_PILOT_GITEA_ORIGIN;
  if (existsSync(authFile)) unlinkSync(authFile);
}
if (!authConfigured() && existsSync(authFile)) {
  const saved = JSON.parse(readFileSync(authFile, 'utf8'));
  if (saved.origin === new URL(config.giteaUrl).origin) {
    if (saved.mode === 'password') { process.env.GITEA_USERNAME = saved.username; process.env.GITEA_PASSWORD = saved.secret; }
    if (saved.mode === 'token') process.env.GITEA_TOKEN = saved.secret;
  }
}
if (authConfigured()) process.env.TASK_PILOT_GITEA_ORIGIN = new URL(config.giteaUrl).origin;
const active = new Map();
let shuttingDown = false;
for (const t of all()) if (['preparing','coding','verifying','publishing'].includes(t.status)) save({ ...t, finishedAt: t.finishedAt || t.updatedAt, status: 'interrupted', error: '平台上次异常退出。确认没有遗留执行进程后再重试；工作区已保留。' });
for (const t of all()) if (t.status === 'completed' && !t.reviewedAt) save({ ...t, status:'review', error:'历史任务尚未人工核验，请查看日志。' });
function update(id, patch) { save({ ...get(id), ...patch, updatedAt: new Date().toISOString() }); }
async function pump() {
  if (active.size >= config.maxConcurrentTasks) return;
  const task = all().reverse().find(t => t.status === 'queued' && !active.has(t.id));
  if (!task) return;
  const controller = new AbortController();
  active.set(task.id, controller);
  setImmediate(pump);
  update(task.id, { elapsedMs: (task.elapsedMs || 0) + (task.startedAt && task.finishedAt ? Math.max(0, Date.parse(task.finishedAt) - Date.parse(task.startedAt)) : 0), startedAt: new Date().toISOString(), finishedAt: null });
  try {
    await executeTask(task, task.config, dataDir, { update: p => update(task.id, p), signal: controller.signal });
    if (get(task.id).status === 'review' && task.config.verifyCommand?.trim()) {
      for (let attempt=0; attempt<3; attempt++) {
        update(task.id,{status:'verifying'});
        let verification;
        const log = text => { appendFileSync(path.join(dataDir,`${task.id}.log`),text); };
        try { await command('powershell.exe',['-NoProfile','-NonInteractive','-Command',task.config.verifyCommand],{cwd:task.project.path,signal:controller.signal,timeout:task.config.timeoutMinutes*60000,log}); verification={status:'passed',command:task.config.verifyCommand,attempts:attempt+1}; }
        catch(e) { if (controller.signal.aborted) throw e; verification={status:'failed',command:task.config.verifyCommand,attempts:attempt+1,error:e.message}; }
        update(task.id,{verification});
        if (verification.status==='passed') { update(task.id,{status:'review',error:''}); break; }
        if (attempt===2) { update(task.id,{status:'review',error:'验证失败，已停止自动修复。'}); break; }
        const current=get(task.id), session=taskLogInfo(current).sessions.at(-1);
        if (!session) { update(task.id,{status:'review',error:'验证失败，未找到可继续的会话。'}); break; }
        await executeTask({...current,followup:`验证命令失败：${task.config.verifyCommand}\n${verification.error}\n请修复问题并补充能阻止同类问题复发的检查。`,resumeSession:session},task.config,dataDir,{update:p=>update(task.id,p),signal:controller.signal});
        if (get(task.id).status!=='review') break;
      }
    }
  }
  catch (e) { update(task.id, { status: controller.signal.aborted ? 'stopped' : 'failed', error: e.message }); }
  finally { const current=get(task.id); update(task.id, { finishedAt: new Date().toISOString(), runs:[...(current.runs || []),snapshotRun(current)] }); active.delete(task.id); setImmediate(pump); }
}
const port = Number(process.env.TASK_PILOT_PORT || 4317);
const listenAddress = process.env.TASK_PILOT_LOCAL_ONLY === '1' ? '127.0.0.1' : '0.0.0.0';
function saveAttachments(input, id) {
const files = input.attachments ?? [];
if (!Array.isArray(files) || files.length > 20) throw Error('附件最多 20 个');
let total = 0;
const decoded = files.map(f => {
  if (!f || typeof f.name !== 'string' || !f.name || f.name.length > 255 || /[\x00-\x1f\/\\]/.test(f.name) || typeof f.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.data)) throw Error('附件格式不合法');
  const bytes=Buffer.from(f.data,'base64'); total+=bytes.length;
  if (total > 10*1024*1024) throw Error('附件总大小不能超过 10 MB');
  return {name:f.name, bytes};
});
const attachments = decoded.map((f,i)=>{const dir=path.join(dataDir,'attachments',id,randomUUID());mkdirSync(dir,{recursive:true});const file=path.join(dir,`${i}-${f.name.replace(/[<>:"|?*]/g,'_').replace(/[. ]+$/,'_')}`);writeFileSync(file,f.bytes,{flag:'wx'});return {name:f.name,path:file};});
  return attachments;
}
async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 14500000) throw Error('请求过大'); }
  return JSON.parse(raw || '{}');
}
const text = (s, max, name) => { if (typeof s !== 'string' || !s.trim() || s.length > max || s.includes('\0')) throw Error(`${name}不能为空且不能超过 ${max} 字符`); return s.trim(); };
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const json = (value, status=200) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
  try {
    const endpoint = `${req.socket.localAddress}:${req.socket.localPort}`;
    const requestOrigin = new URL(`http://${endpoint}`);
    if (req.headers.host !== endpoint && req.headers.host !== requestOrigin.host) return json({ error:'请使用服务的 IPv4 地址访问' }, 403);
    const origin = requestOrigin.origin;
    if (req.headers.origin && req.headers.origin !== origin) return json({ error:'跨站请求已拒绝' }, 403);
    if (!['GET','HEAD'].includes(req.method) && (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json')) return json({ error:'请求来源或类型不合法' },403);
    const url = new URL(req.url, origin);
    const attachmentMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/attachment$/);
    if (req.method === 'GET' && attachmentMatch) {
      const id = attachmentMatch[1], file = url.searchParams.get('path');
      const base = path.resolve(dataDir, 'attachments', id);
      if (!/^[0-9a-f-]{36}$/i.test(id) || !file || !path.resolve(file).startsWith(base + path.sep) || !existsSync(file) || !/\.(png|jpe?g|gif|webp)$/i.test(file)) return json({error:'附件不存在'},404);
      const type = /\.png$/i.test(file) ? 'image/png' : /\.gif$/i.test(file) ? 'image/gif' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg';
      res.setHeader('Content-Type',type); return res.end(readFileSync(file));
    }
    if (shuttingDown) return json({error:'服务正在关闭'},503);
    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      if (req.socket.remoteAddress !== '127.0.0.1') return json({error:'只能在服务所在机器上重启'},403);
      if (active.size || all().some(t=>['queued','preparing','coding','verifying','publishing'].includes(t.status))) throw Error('存在运行或排队的任务，无法重启');
      shuttingDown = true;
      json({ok:true});
      server.close();
      return;
    }
    if (req.method === 'GET' && ['/','/app.js','/style.css','/sample-task.json'].includes(url.pathname)) {
      const filename = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      res.setHeader('Content-Type', filename.endsWith('.html') ? 'text/html; charset=utf-8' : filename.endsWith('.css') ? 'text/css' : filename.endsWith('.json') ? 'application/json' : 'text/javascript');
      return res.end(readFileSync(path.join(root, 'public', filename)));
    }
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      const projects=codexProjects(), order=projectData('order') || [];
      projects.sort((a,b)=>(order.indexOf(a.id)<0 ? Infinity : order.indexOf(a.id))-(order.indexOf(b.id)<0 ? Infinity : order.indexOf(b.id)));
      return json(projects.map(p=>({...p, features:projectData(`features:${p.id}`) || []})));
    }
    if (req.method === 'POST' && url.pathname === '/api/projects/order') {
      const input=await body(req), ids=codexProjects().map(p=>p.id);
      if (!Array.isArray(input.ids) || input.ids.length!==ids.length || new Set(input.ids).size!==ids.length || input.ids.some(id=>!ids.includes(id))) throw Error('项目顺序不合法，请刷新后重试');
      saveProjectData('order',input.ids); return json({ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/projects/features') {
      const input=await body(req);
      if (!codexProjects().some(p=>p.id===input.projectId)) throw Error('项目不存在');
      const name=text(input.name,500,'功能');
      const key=`features:${input.projectId}`, features=projectData(key) || [];
      validateFeatureParent(features,input.parentId);
      features.push({id:randomUUID(),name,...(input.parentId == null ? {} : {parentId:input.parentId})}); saveProjectData(key,features); return json({ok:true},201);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json({ config, authConfigured: authConfigured(), authMode: process.env.GITEA_USERNAME && process.env.GITEA_PASSWORD ? '账号密码' : '令牌', models: codexModels(), tasks: all().sort((a,b)=>(a.status==='completed')-(b.status==='completed')).map(({config, ...t})=>({...t, status:t.status==='failed' && t.error==='Codex 报告任务未完成，请查看日志。' ? 'incomplete' : t.status, failureReport:['failed','incomplete'].includes(t.status) ? failureReport(t) : '', ...taskLogInfo(t)})), activeIds: [...active.keys()] });
    if (req.method === 'POST' && url.pathname === '/api/config') {
      const input = await body(req);
      const next = Object.fromEntries(Object.keys(config).map(k => [k, input[k]]));
      if ((active.size || all().some(t => t.status === 'queued')) && Object.keys(config).some(k => k !== 'maxConcurrentTasks' && next[k] !== config[k])) throw Error('任务执行或排队期间只能修改并发任务数');
      validateConfig(next);
      for (const key of ['codexPath','gitName','gitEmail']) text(next[key], 1000, key);
      writeFileSync(configFile, JSON.stringify(next, null, 2));
      if (new URL(next.giteaUrl).origin !== new URL(config.giteaUrl).origin) {
        clearAuth();
      }
      config = next;
      setImmediate(pump);
      return json({ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/auth') {
      if (active.size || all().some(t => t.status === 'queued')) throw Error('任务执行或排队期间不能修改认证');
      const input = await body(req);
      if (!['password','token','clear'].includes(input.mode)) throw Error('认证方式不合法');
      if (input.mode !== 'clear') {
        const endpoint = new URL(config.giteaUrl);
        if (endpoint.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)) throw Error('非本机 Gitea 必须使用 HTTPS 才能设置认证');
        if (typeof input.secret !== 'string' || !input.secret || input.secret.length > 4096 || /[\r\n\0]/.test(input.secret)) throw Error('密码或令牌不合法');
        if (input.mode === 'password' && (typeof input.username !== 'string' || !input.username.trim() || input.username.length > 200 || /[:\r\n\0]/.test(input.username))) throw Error('账号不合法');
      }
      if (input.mode === 'clear') clearAuth();
      else {
        const saved = { mode: input.mode, origin: new URL(config.giteaUrl).origin, secret: input.secret, ...(input.mode === 'password' ? {username: input.username.trim()} : {}) };
        const temp = `${authFile}.tmp`;
        writeFileSync(temp, JSON.stringify(saved), {mode: 0o600});
        renameSync(temp, authFile);
      }
      delete process.env.GITEA_USERNAME; delete process.env.GITEA_PASSWORD; delete process.env.GITEA_TOKEN;
      if (input.mode === 'password') { process.env.GITEA_USERNAME = input.username.trim(); process.env.GITEA_PASSWORD = input.secret; }
      if (input.mode === 'token') process.env.GITEA_TOKEN = input.secret;
      if (input.mode === 'clear') delete process.env.TASK_PILOT_GITEA_ORIGIN;
      else process.env.TASK_PILOT_GITEA_ORIGIN = new URL(config.giteaUrl).origin;
      return json({ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/check') {
      const repo = await gitea(config, `/repos/${config.repository}`);
      const version = await command(resolveCodexPath(config.codexPath), ['--version'], { timeout: 15000 });
      await command('git', ['ls-remote', '--exit-code', `${config.giteaUrl.replace(/\/$/,'')}/${config.repository}.git`, `refs/heads/${config.baseBranch}`], {timeout:30000, env:gitAuthEnvironment(config)});
      return json({ message:`API 与 Git 读取连接成功 · 默认分支 ${repo.default_branch} · 写权限 ${repo.permissions?.push ? '有' : '无'} · ${version}。实际推送与验证仍需任务执行确认。` });
    }
    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      validateConfig(config);
      const input = await body(req);
      const project = codexProjects().find(p => p.id === input.projectId);
      if (!project) throw Error('请选择有效的 Codex 项目');
      const description = text(input.description,12000,'任务需求');
      if (input.acceptance !== undefined && (typeof input.acceptance !== 'string' || input.acceptance.length > 6000 || input.acceptance.includes('\0'))) throw Error('验收标准不能超过 6000 字符');
      const acceptance = (input.acceptance || '').trim();
      const id = randomUUID();
      const attachments = saveAttachments(input, id);
      const model = modelValue(input.model);
      const t = { id, model, attachments, project: {id:project.id, name:project.name, path:project.path}, title:taskTitle(description), description, acceptance, config:structuredClone(config), status:'queued', createdAt:new Date().toISOString(), error:'' };
      save(t); setImmediate(pump); return json({id},201);
    }
    const match = url.pathname.match(/^\/api\/tasks\/([a-f0-9-]+)\/(log|retry|stop|approve|reject|continue|delete|open-file)$/);
    if (match) {
      const t = get(match[1]);
      if (req.method === 'POST' && match[2] === 'open-file') {
        if (process.platform !== 'win32') throw Error('当前系统暂不支持打开文件');
        const input = await body(req), reference = fileReferencePath(text(input.path, 4096, '文件路径'));
        const project = realpathSync(t.project.path);
        const file = realpathSync(path.resolve(project, reference));
        const relative = path.relative(project, file);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !statSync(file).isFile()) throw Error('只能打开项目目录中的文件');
        const script = "Start-Process -FilePath $env:TASK_PILOT_OPEN_FILE -ErrorAction Stop";
        await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {env:{...process.env, TASK_PILOT_OPEN_FILE:file}});
        return json({ok:true});
      }
      if (req.method === 'POST' && match[2] === 'delete') {
        if (active.has(t.id) || ['preparing','coding','verifying','publishing'].includes(t.status)) throw Error('请先停止任务并等待执行结束');
        db.prepare('DELETE FROM tasks WHERE id=?').run(t.id);
        return json({ok:true});
      }
      if (req.method === 'GET' && match[2] === 'log') {
        const f = path.join(dataDir, `${t.id}.log`);
        return json({log: existsSync(f) ? readFileSync(f,'utf8').slice(-120000) : ''});
      }
      if (req.method === 'POST' && match[2] === 'continue') {
        const input = await body(req);
        const current = get(t.id);
        if (!['review','completed','failed','incomplete','stopped','interrupted'].includes(current.status) || active.has(t.id)) throw Error('请等待当前执行结束');
        const session = taskLogInfo(current).sessions.at(-1);
        if (!session) throw Error('未找到可继续的 Codex 会话');
        const followup = text(input.message,12000,'消息');
        const model = modelValue(input.model);
        const followupAttachments = saveAttachments(input, t.id);
        update(t.id, {status:'queued', error:'', failureReport:'', config:{...t.config, codexPath:config.codexPath}, model, followup, followupAttachments, resumeSession:session, reviewedAt:null, result:'', verification:null});
        setImmediate(pump); return json({ok:true});
      }
      if (req.method === 'POST' && match[2] === 'stop') {
        if (active.has(t.id)) active.get(t.id).abort();
        else if (t.status === 'queued') update(t.id, {status:'stopped'});
        else throw Error('任务不在运行或排队中');
        return json({ok:true});
      }
      if (req.method === 'POST' && ['approve','reject'].includes(match[2])) {
        const canApprove = ['incomplete','failed'].includes(t.status) && t.error === 'Codex 报告任务未完成，请查看日志。';
        if (active.has(t.id) || (t.status !== 'review' && !(match[2] === 'approve' && canApprove))) throw Error('当前任务不能核验');
        if (match[2] === 'approve') update(t.id, {status:'completed', error:'', reviewedAt:new Date().toISOString()});
        else update(t.id, {status:'failed', error:'人工核验未通过，请查看日志后重试。'});
        return json({ok:true});
      }
      if (req.method === 'POST' && match[2] === 'retry') {
        if (!['failed','incomplete','stopped','interrupted'].includes(t.status)) throw Error('当前状态不能重试');
        if (active.has(t.id)) throw Error('请等待旧进程退出');
        update(t.id, {status:'queued', error:'', failureReport:'', config:{...t.config, codexPath:config.codexPath}, result:'', verification:null}); setImmediate(pump); return json({ok:true});
      }
    }
    json({error:'未找到'},404);
  } catch (e) { json({error:e.message},400); }
});
server.listen(port,listenAddress,()=> { console.log(`Task Pilot: ${listenAddress}:${server.address().port}`); pump(); });
for (const sig of ['SIGINT','SIGTERM']) process.on(sig,()=> { for (const controller of active.values()) controller.abort(); server.close(); setTimeout(()=>process.exit(),2000).unref(); });
