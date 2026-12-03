import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';

export function validateFeatureParent(features, parentId) {
  if (parentId == null) return;
  let id = parentId, depth = 0;
  while (id != null) {
    const feature = features.find(item => item.id === id);
    if (!feature) throw Error('父功能不存在');
    if (++depth >= 3) throw Error('功能最多支持三级');
    id = feature.parentId ?? null;
  }
}

export function codexProjects(file = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), '.codex-global-state.json')) {
  const state = JSON.parse(readFileSync(file, 'utf8'));
  return Object.values(state['local-projects'] || {}).filter(p => p.id && p.name && p.rootPaths?.[0]).map(p => ({ id: p.id, name: p.name, path: p.rootPaths[0] }));
}

export function projectRepository(remote, giteaUrl) {
  const base = new URL(giteaUrl);
  let url;
  try {
    const ssh = remote.match(/^(?:[^@]+@)?([^:]+):(.+)$/);
    url = new URL(remote.includes('://') ? remote : ssh ? `ssh://${ssh[1]}/${ssh[2]}` : remote);
  } catch { throw Error('项目的 Git 远程地址不合法'); }
  if (url.hostname.toLowerCase() !== base.hostname.toLowerCase() || (url.protocol !== 'ssh:' && url.origin !== base.origin)) throw Error('项目的 Git 远程地址与当前 Gitea 地址不一致');
  const prefix = base.pathname.replace(/\/$/, '') + '/';
  if (!url.pathname.startsWith(prefix)) throw Error('项目的 Git 远程地址与当前 Gitea 地址不一致');
  const repository = url.pathname.slice(prefix.length).replace(/\.git$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error('项目的 Git 仓库格式不支持');
  return repository;
}

export function taskTitle(description) {
  return Array.from(description.split(/\r?\n/, 1)[0].trim()).slice(0, 160).join('');
}

export function fileReferencePath(reference) {
  return reference.replace(/:\d+(?::\d+)?$/, '').replace(/^\/(?=[a-z]:[\\/])/i, '');
}

export function validateConfig(c) {
  const u = new URL(c.giteaUrl);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error('Gitea 地址不合法');
  if (!/^[\w.-]+\/[\w.-]+$/.test(c.repository)) throw Error('仓库格式应为 owner/repo');
  if (!c.baseBranch || c.baseBranch.startsWith('-') || /[\s~^:?*\[\\]/.test(c.baseBranch)) throw Error('目标分支不合法');
  if (typeof c.verifyCommand !== 'string' || c.verifyCommand.length > 4000) throw Error('验证命令不合法');
  if (!Number.isFinite(c.timeoutMinutes) || c.timeoutMinutes < 1 || c.timeoutMinutes > 240) throw Error('超时应为 1–240 分钟');
  if (c.maxConcurrentTasks !== undefined && (!Number.isInteger(c.maxConcurrentTasks) || c.maxConcurrentTasks < 1 || c.maxConcurrentTasks > 20)) throw Error('并发任务数应为 1–20 的整数');
  return c;
}

export function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITEA_|TASK_PILOT_|GIT_CONFIG_|GIT_TRACE|GIT_CURL_VERBOSE)/i.test(k)));
}

export function resolveCodexPath(configured, localAppData = process.env.LOCALAPPDATA, searchPath = process.env.PATH) {
  const automatic = configured === 'codex';
  if (automatic && process.platform === 'win32') {
    for (const entry of (searchPath ?? '').split(path.delimiter)) {
      const directory = entry.replace(/^"(.*)"$/, '$1');
      if (!path.isAbsolute(directory)) continue;
      const executable = path.join(directory, 'codex.exe');
      if (statSync(executable, {throwIfNoEntry:false})?.isFile()) return executable;
    }
  }
  if (!localAppData) return configured;
  const bin = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  if (!automatic && !/^[a-f0-9]{16}[\\/]codex\.exe$/i.test(path.relative(bin, configured))) return configured;
  try {
    const candidates = readdirSync(bin, {withFileTypes:true}).filter(entry => entry.isDirectory() && /^[a-f0-9]{16}$/i.test(entry.name))
      .map(entry => path.join(bin, entry.name, 'codex.exe')).filter(file => existsSync(file))
      .sort((a,b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return candidates[0] || configured;
  } catch { return configured; }
}

export function authHeader(env = process.env) {
  if (env.GITEA_USERNAME && env.GITEA_PASSWORD) {
    if (/[:\r\n]/.test(env.GITEA_USERNAME)) throw Error('账号不能包含冒号或换行');
    return `Basic ${Buffer.from(`${env.GITEA_USERNAME}:${env.GITEA_PASSWORD}`).toString('base64')}`;
  }
  if (env.GITEA_TOKEN) return `token ${env.GITEA_TOKEN}`;
  throw Error('请运行 scripts/start.ps1 配置 Gitea 账号密码或令牌，再重启平台');
}

export function authConfigured() { return !!(process.env.GITEA_TOKEN || (process.env.GITEA_USERNAME && process.env.GITEA_PASSWORD)); }

export function gitAuthEnvironment(c) {
  if (process.env.TASK_PILOT_GITEA_ORIGIN && new URL(c.giteaUrl).origin !== process.env.TASK_PILOT_GITEA_ORIGIN) throw Error('当前认证与任务的 Gitea 地址不一致');
  if (!(process.env.GITEA_USERNAME && process.env.GITEA_PASSWORD)) return {};
  return {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: `http.${c.giteaUrl.replace(/\/$/, '')}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${authHeader()}`,
    GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: ''
  };
}

export function command(exe, args, { cwd, input, log = () => {}, signal, timeout = 3600000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Error('任务已停止'));
    const child = spawn(exe, args, { cwd, shell: false, windowsHide: true, env: { ...childEnvironment(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...env } });
    let output = '', error = '', stopped = false, timedOut = false;
    const kill = () => {
      stopped = true;
      if (child.pid && process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', kill, { once: true });
    const timer = setTimeout(()=>{ timedOut = true; kill(); }, timeout);
    const clean = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', b => { const s = b.toString(); output = (output + s).slice(-200000); log(s); });
    child.stderr.on('data', b => { const s = b.toString(); error = (error + s).slice(-10000); log(s); });
    child.on('error', e => { clean(); reject(e); });
    child.on('close', code => { clean(); stopped ? reject(Error(timedOut ? '执行超时' : '任务已停止')) : code === 0 ? resolve(output.trim()) : reject(Error(`${path.basename(exe)} 退出码 ${code}: ${error.slice(-1500)}`)); });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

export async function gitea(c, endpoint, { method = 'GET', body } = {}) {
  if (process.env.TASK_PILOT_GITEA_ORIGIN && new URL(c.giteaUrl).origin !== process.env.TASK_PILOT_GITEA_ORIGIN) throw Error('当前认证与任务的 Gitea 地址不一致');
  const authorization = authHeader();
  const response = await fetch(`${c.giteaUrl.replace(/\/$/, '')}/api/v1${endpoint}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) throw Error(`Gitea API ${response.status}，请检查账号密码/令牌、仓库权限；启用双重验证或禁用密码认证的账号请改用令牌`);
  return response.status === 204 ? null : response.json();
}

export async function executeTask(task, c, dataDir, { update, signal, run = command, continuation = 0, deadline = Date.now() + c.timeoutMinutes * 60000 }) {
  c = {...c, codexPath:resolveCodexPath(c.codexPath)};
  if (!task.project?.path) throw Error('此历史任务没有项目目录，请新建任务');
  const work = task.project.path;
  const log = s => appendFileSync(path.join(dataDir, `${task.id}.log`), s);
  if (signal?.aborted) throw Error('任务已停止');
  update({status:'coding'});
  if (!task.followup && !task.resumeSession) {
    void (async()=>{ try {
      const titleArgs = ['exec','--json','--color','never','--sandbox','read-only','-c','approval_policy="never"','-C',work,'--skip-git-repo-check'];
      if (task.model) titleArgs.push('--model',task.model);
      titleArgs.push('-');
      const titleOutput = await run(c.codexPath,titleArgs,{cwd:work,signal,timeout:120000,input:`根据任务概括标题，只输出一行，格式为“任务类型 | 任务内容”，任务类型如修复、优化、新增。简洁准确，不执行任务。\n任务：${task.description}`});
      let title;
      for (const line of titleOutput.split(/\r?\n/)) {
        try { const event=JSON.parse(line), value=event.item?.text?.trim(); if(event.type==='item.completed' && event.item?.type==='agent_message' && value) title=value; } catch {}
      }
      const match=title?.match(/^([^|\n]{1,12})\s*\|\s*([^\n]{1,140})$/);
      if (!match) throw Error('返回的标题格式不符合要求');
      update({title:`${match[1].trim()} | ${match[2].trim()}`,titleError:''});
    } catch (e) { if (!signal?.aborted) { try { update({titleError:e.message}); } catch {} } } })();
  }
  log('\n--- coding ---\n'+JSON.stringify({type:'task.started',timestamp:new Date().toISOString()})+'\n');
  if (task.followup) log(JSON.stringify({type:'task.user_message',text:task.followup,attachments:task.followupAttachments || []})+'\n');
  const args = ['exec', '--json', '--color', 'never', '--sandbox', 'danger-full-access', '-c', 'approval_policy="never"', '-C', work, '--skip-git-repo-check'];
  if (task.model) args.push('--model', task.model);
  if (task.resumeSession) args.push('resume', task.resumeSession, '-');
  else args.push(...(task.attachments || []).filter(a=>/\.(png|jpe?g|webp|gif)$/i.test(a.name)).flatMap(a=>['--image',a.path]), '-');
  const output = await run(c.codexPath, args, {
    cwd:work, log, signal, timeout:Math.max(1, deadline - Date.now()),
    input: `完成以下任务，仅修改当前工作区。\n需求：${task.description}${task.followup ? `\n用户补充：${task.followup}` : ''}${task.runs?.length ? `\n历史补充：${JSON.stringify(task.runs.map(r=>r.followup).filter(Boolean))}` : ''}${task.acceptance ? `\n验收标准：${task.acceptance}` : ''}${(task.followup ? task.followupAttachments : task.attachments)?.length ? `\n附件（请读取文件内容）：\n${(task.followup ? task.followupAttachments : task.attachments).map(a=>a.path).join('\n')}` : ''}\n先检查代码、附件和数据字段，列出完整需求清单。复杂任务应一次性集中提出所有必须由用户决定的问题，并给出推荐默认值；已确认口径不得重复询问。补充答复后持续完成全部原始需求及验证，不得仅完成部分工作就结束，不得以回答补充问题代替整体交付。可自行调查或合理决定的实现细节自行解决。只有缺少必要业务决策、权限或外部数据才请求人工介入，并在最后输出 TASK_RESULT: NEEDS_INPUT；普通剩余开发工作输出 INCOMPLETE，系统会自动继续。根据完整原始需求和验收标准判断完成情况。仅当原始任务本身是提问或排查任务时，完成所要求的调查和回答即可；如仍有无法确认的事项，应说明依据及限制，不要仅因问题本身尚未修复而判定未完成。总结结果和验证情况。若本次需求未完成，明确说明剩余事项、阻碍，以及用户或 Codex 接下来可以执行的具体步骤；无法确定时说明需要什么信息，不要猜测。最后单独一行输出 TASK_RESULT: COMPLETED、TASK_RESULT: INCOMPLETE 或 TASK_RESULT: NEEDS_INPUT。`
  });
  if (signal?.aborted) throw Error('任务已停止');
  let result, session = task.resumeSession, turnCompleted = false;
  for (const line of output.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'thread.started') session = event.thread_id;
      if (event.type === 'turn.completed') turnCompleted = true;
      if (event.type === 'turn.failed') turnCompleted = false;
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') result = event.item.text;
    } catch {}
  }
  const marker = result?.match(/(?:^|\n)TASK_RESULT: (COMPLETED|INCOMPLETE|NEEDS_INPUT)\s*$/)?.[1];
  if (marker === 'INCOMPLETE' && turnCompleted && session && continuation < 12 && Date.now() < deadline) {
    log('\n--- automatic continuation ---\n');
    return executeTask({...task, resumeSession:session, followup:`${task.followup || ''}\n系统自动续跑：继续完成原始需求的全部剩余事项，等待验证结束。上一轮结果：${result}`}, c, dataDir, {update, signal, run, continuation:continuation+1, deadline});
  }
  const incomplete = ['INCOMPLETE','NEEDS_INPUT'].includes(marker) && turnCompleted;
  update({result: result?.replace(/(?:^|\n)TASK_RESULT: (?:COMPLETED|INCOMPLETE|NEEDS_INPUT)\s*$/, '').trim() || '', status: marker === 'COMPLETED' && turnCompleted ? 'review' : incomplete ? 'incomplete' : 'failed', error: incomplete ? 'Codex 报告任务未完成，请查看日志。' : marker !== 'COMPLETED' || !turnCompleted ? '无法确认 Codex 是否完成，请查看日志。' : '', failureReport: incomplete ? result.replace(/(?:^|\n)TASK_RESULT: (?:INCOMPLETE|NEEDS_INPUT)\s*$/, '').trim() : ''});
}
