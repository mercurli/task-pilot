import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executeTask, validateConfig, command, childEnvironment, authHeader, gitAuthEnvironment, codexProjects, projectRepository, taskTitle, fileReferencePath, validateFeatureParent, resolveCodexPath } from '../core.mjs';

const projectRoot = new URL('../', import.meta.url);
test('resolves replaced desktop Codex executable and preserves custom paths',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'codex-path-'));
  try {
    const bin=path.join(dir,'OpenAI','Codex','bin');
    const current=path.join(bin,'abcdef0123456789','codex.exe');
    mkdirSync(path.dirname(current),{recursive:true}); writeFileSync(current,'');
    assert.equal(resolveCodexPath('codex',dir,''),current);
    if (process.platform === 'win32') {
      const pathExecutable=path.join(dir,'codex.exe');
      writeFileSync(pathExecutable,'');
      assert.equal(resolveCodexPath('codex',dir,`"${dir}"`),pathExecutable);
    }
    assert.equal(resolveCodexPath(path.join(bin,'1234567890abcdef','codex.exe'),dir),current);
    assert.equal(resolveCodexPath('custom-codex',dir),'custom-codex');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
test('feature parents must exist and cannot exceed three levels',()=>{
  const features=[{id:'a'},{id:'b',parentId:'a'},{id:'c',parentId:'b'}];
  assert.doesNotThrow(()=>validateFeatureParent(features,null));
  assert.doesNotThrow(()=>validateFeatureParent(features,'b'));
  assert.throws(()=>validateFeatureParent(features,'c'),/最多支持三级/);
  assert.throws(()=>validateFeatureParent(features,'missing'),/父功能不存在/);
});
const config = {giteaUrl:'https://gitea.example',repository:'team/repo',baseBranch:'master',verifyCommand:'mvn test',codexPath:'codex',gitName:'Bot',gitEmail:'bot@localhost',timeoutMinutes:1};
test('file references normalize Windows links and line numbers',()=>{
  assert.equal(fileReferencePath('/D:/项目/文档.md:12:3'),'D:/项目/文档.md');
  assert.equal(fileReferencePath('docs/file.md:4'),'docs/file.md');
  assert.equal(fileReferencePath('/tmp/file.md'),'/tmp/file.md');
});
test('shutdown refuses unfinished tasks and exits when idle', async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-pilot-shutdown-'));
  for(const file of ['server.mjs','core.mjs','config.example.json']) copyFileSync(new URL(file,projectRoot),path.join(dir,file));
  const sock=createServer(); await new Promise(resolve=>sock.listen(0,'127.0.0.1',resolve)); const port=sock.address().port; await new Promise(resolve=>sock.close(resolve));
  const origin=`http://127.0.0.1:${port}`, server=spawn(process.execPath,['server.mjs'],{cwd:dir,env:{...childEnvironment(),TASK_PILOT_PORT:String(port)},stdio:'ignore'});
  const post=()=>fetch(origin+'/api/shutdown',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
  try {
    let ready=false; for(let i=0;i<100;i++){try{await fetch(origin+'/api/state');ready=true;break}catch{await new Promise(resolve=>setTimeout(resolve,50));}} assert.ok(ready);
    const db=new DatabaseSync(path.join(dir,'data','tasks.sqlite'));
    for (const status of ['queued','coding']) {
      db.prepare('INSERT INTO tasks VALUES (?, ?)').run('a',JSON.stringify({id:'a',status}));
      assert.equal((await post()).status,400);
      db.prepare('DELETE FROM tasks WHERE id=?').run('a');
    }
    db.close();
    const exited=new Promise(resolve=>server.once('exit',resolve));
    assert.equal((await post()).status,200); await exited;
    assert.equal(server.exitCode,0);
  } finally {if(server.exitCode===null) {server.kill();await new Promise(resolve=>server.once('exit',resolve));} rmSync(dir,{recursive:true,force:true});}
});
test('changes concurrency while tasks run and respects a lowered limit', async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-pilot-parallel-'));
  for(const file of ['server.mjs','config.example.json']) copyFileSync(new URL(file,projectRoot),path.join(dir,file));
  const core=readFileSync(new URL('core.mjs',projectRoot),'utf8').split('export async function executeTask(')[0];
  writeFileSync(path.join(dir,'core.mjs'),core+`export async function executeTask(task,c,dataDir,{update,signal}) { update({status:'coding'}); await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})); throw Error('stopped'); }`);
  const {mkdirSync}=await import('node:fs'); mkdirSync(path.join(dir,'data'));
  const db=new DatabaseSync(path.join(dir,'data','tasks.sqlite')); db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  for(const id of ['a','b','c','d','e']) db.prepare('INSERT INTO tasks VALUES (?, ?)').run(id,JSON.stringify({id,status:'queued',config:{},project:{path:dir}})); db.close();
  const sock=createServer(); await new Promise(resolve=>sock.listen(0,'127.0.0.1',resolve)); const port=sock.address().port; await new Promise(resolve=>sock.close(resolve));
  const origin=`http://127.0.0.1:${port}`, server=spawn(process.execPath,['server.mjs'],{cwd:dir,env:{...childEnvironment(),TASK_PILOT_PORT:String(port)},stdio:'ignore'});
  try {
    let state; for(let i=0;i<100;i++){try{state=await (await fetch(origin+'/api/state')).json();if(state.activeIds.length===3)break}catch{} await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(state.activeIds,['a','b','c']); assert.equal(state.tasks.find(t=>t.id==='d').status,'queued');
    const post=(url,data={})=>fetch(origin+url,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(data)});
    assert.equal((await post('/api/config',{...state.config,maxConcurrentTasks:4})).status,200);
    for(let i=0;i<100;i++){state=await (await fetch(origin+'/api/state')).json();if(state.activeIds.length===4)break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(state.activeIds,['a','b','c','d']);
    assert.equal((await post('/api/config',{...state.config,maxConcurrentTasks:0})).status,400);
    assert.equal((await post('/api/config',{...state.config,maxConcurrentTasks:1})).status,200);
    assert.equal((await post('/api/tasks/b/stop')).status,200);
    for(let i=0;i<100;i++){state=await (await fetch(origin+'/api/state')).json();if(!state.activeIds.includes('b'))break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(state.activeIds,['a','c','d']); assert.equal(state.tasks.find(t=>t.id==='e').status,'queued');
    assert.equal((await post('/api/config',{...state.config,maxConcurrentTasks:4})).status,200);
    for(let i=0;i<100;i++){state=await (await fetch(origin+'/api/state')).json();if(state.activeIds.includes('e'))break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.deepEqual(state.activeIds,['a','c','d','e']);
    assert.equal((await post('/api/config',{...state.config,codexPath:'different'})).status,400);
  } finally {server.kill();await new Promise(resolve=>server.once('exit',resolve));rmSync(dir,{recursive:true,force:true});}
});
test('rejects malformed repositories and branches',()=>{assert.throws(()=>validateConfig({...config,repository:'../../x'}));assert.throws(()=>validateConfig({...config,baseBranch:'--upload-pack=x'}));assert.throws(()=>validateConfig({...config,giteaUrl:'https://secret@example.com'}));});
test('Gitea token is absent from child processes',()=>{process.env.GITEA_TOKEN='test-only';assert.equal(childEnvironment().GITEA_TOKEN,undefined);delete process.env.GITEA_TOKEN;});
test('real subprocess errors propagate',async()=>{await assert.rejects(command(process.execPath,['-e','process.exit(7)']),/退出码 7/);});
test('password auth encodes credentials and preserves token fallback',()=>{assert.equal(authHeader({GITEA_USERNAME:'user',GITEA_PASSWORD:'p:@ /中文'}),`Basic ${Buffer.from('user:p:@ /中文').toString('base64')}`);assert.equal(authHeader({GITEA_TOKEN:'test'}),'token test');assert.throws(()=>authHeader({}));assert.throws(()=>authHeader({GITEA_USERNAME:'bad:name',GITEA_PASSWORD:'x'}));});
test('password only enters scoped Git authentication environment',async()=>{
  process.env.GITEA_USERNAME='test-user';process.env.GITEA_PASSWORD='fake-test-password';
  try {
    const env=gitAuthEnvironment(config);
    assert.equal(env.GIT_CONFIG_KEY_0,'http.https://gitea.example/.extraHeader');
    assert.equal(env.GIT_CONFIG_VALUE_1,'false');
    assert.equal(childEnvironment().GITEA_PASSWORD,undefined);
    assert.equal(childEnvironment().GITEA_USERNAME,undefined);
    const result=await command(process.execPath,['-e','console.log(process.env.GITEA_PASSWORD || "absent")']);
    assert.equal(result,'absent');
    const header=await command('git',['config','--get-urlmatch','http.extraHeader','https://gitea.example/team/repo.git'],{env});
    assert.equal(header,`Authorization: ${authHeader()}`);
    await assert.rejects(command('git',['config','--get-urlmatch','http.extraHeader','https://other.example/repo.git'],{env}));
  } finally {delete process.env.GITEA_USERNAME;delete process.env.GITEA_PASSWORD;}
});
test('credentials stay private, are bound to a host, and config changes retain other settings', async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-pilot-server-'));
  for(const file of ['server.mjs','core.mjs','config.example.json']) copyFileSync(new URL(file,projectRoot),path.join(dir,file));
  const sock=createServer(); await new Promise(resolve=>sock.listen(0,'127.0.0.1',resolve)); const port=sock.address().port; await new Promise(resolve=>sock.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  const start=()=>spawn(process.execPath,['server.mjs'],{cwd:dir,env:{...childEnvironment(),TASK_PILOT_PORT:String(port)},stdio:'ignore'});
  let server=start();
  const post=(url,data,site=origin)=>fetch(origin+url,{method:'POST',headers:{'content-type':'application/json',origin:site},body:JSON.stringify(data)});
  try{
    let state;
    for(let i=0;i<100;i++){try{state=await (await fetch(origin+'/api/state')).json();break}catch{await new Promise(resolve=>setTimeout(resolve,100));}}
    assert.ok(state);
    const policy=(await fetch(origin+'/')).headers.get('content-security-policy');
    assert.match(policy,/img-src 'self' blob:/);
    assert.equal((await post('/api/auth',{mode:'password',username:'tester',secret:'secret-test'})).status,200);
    server.kill(); await new Promise(resolve=>server.once('exit',resolve));
    server=start();
    for(let i=0;i<100;i++){try{await fetch(origin+'/api/state');break}catch{await new Promise(resolve=>setTimeout(resolve,100));}}
    assert.equal((await (await fetch(origin+'/api/state')).json()).authConfigured,true);
    const stateText=await (await fetch(origin+'/api/state')).text();
    assert.ok(!stateText.includes('secret-test'));assert.ok(!stateText.includes('tester'));
    assert.equal((await post('/api/auth',{mode:'clear'},'https://bad.example')).status,403);
    const next={...state.config,gitName:'Updated Name',codexPath:process.execPath};
    assert.equal((await post('/api/config',next)).status,200);
    assert.equal(JSON.parse(readFileSync(path.join(dir,'config.local.json'),'utf8')).verifyCommand,state.config.verifyCommand);
    assert.equal((await post('/api/config',{...next,giteaUrl:'https://other.example'})).status,200);
    assert.equal((await (await fetch(origin+'/api/state')).json()).authConfigured,false);
    assert.throws(()=>readFileSync(path.join(dir,'data','auth.json')));
    assert.ok(!readFileSync(path.join(dir,'config.local.json'),'utf8').includes('secret-test'));
    assert.equal((await post('/api/auth',{mode:'password',username:'bad:name',secret:'x'})).status,400);
    const db=new DatabaseSync(path.join(dir,'data','tasks.sqlite'));
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run('1234',JSON.stringify({id:'1234',status:'failed',project:{path:dir},description:'test',config:{...config,codexPath:process.execPath}}));
    for(const [id,status] of [['done-old','completed'],['review','review'],['done-new','completed']]) db.prepare('INSERT INTO tasks VALUES (?, ?)').run(id,JSON.stringify({id,status}));
    db.close();
    assert.deepEqual((await (await fetch(origin+'/api/state')).json()).tasks.map(t=>t.id),['review','1234','done-new','done-old']);
    assert.equal((await post('/api/tasks/1234/delete',{})).status,200);
    assert.ok(!(await (await fetch(origin+'/api/state')).json()).tasks.some(t=>t.id==='1234'));
    const db2=new DatabaseSync(path.join(dir,'data','tasks.sqlite'));
    for(const [id,status,error] of [['a1','incomplete','Codex 报告任务未完成，请查看日志。'],['a2','failed','Codex 报告任务未完成，请查看日志。'],['a3','failed','进程失败']]) db2.prepare('INSERT INTO tasks VALUES (?, ?)').run(id,JSON.stringify({id,status,error}));
    db2.prepare('INSERT INTO tasks VALUES (?, ?)').run('1234',JSON.stringify({id:'1234',status:'failed',project:{path:dir},description:'test',config:{...config,codexPath:'missing-old-codex'}}));
    db2.prepare('INSERT INTO tasks VALUES (?, ?)').run('abcd',JSON.stringify({id:'abcd',status:'coding'})); db2.close();
    assert.equal((await post('/api/tasks/a1/reject',{})).status,400);
    assert.equal((await post('/api/tasks/a3/approve',{})).status,400);
    for(const id of ['a1','a2']) {
      assert.equal((await post(`/api/tasks/${id}/approve`,{})).status,200);
      const approved=(await (await fetch(origin+'/api/state')).json()).tasks.find(t=>t.id===id);
      assert.equal(approved.status,'completed'); assert.ok(approved.reviewedAt); assert.equal(approved.error,'');
    }
    assert.equal((await post('/api/tasks/abcd/delete',{})).status,400);
    assert.equal((await post('/api/tasks/1234/retry',{})).status,200);
    let timed;
    for(let i=0;i<100;i++){timed=(await (await fetch(origin+'/api/state')).json()).tasks.find(t=>t.id==='1234');if(timed.finishedAt)break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.equal(timed.status,'failed');
    const savedRetryDb=new DatabaseSync(path.join(dir,'data','tasks.sqlite'));
    assert.equal(JSON.parse(savedRetryDb.prepare('SELECT payload FROM tasks WHERE id=?').get('1234').payload).config.codexPath,process.execPath); savedRetryDb.close();
    assert.ok(Date.parse(timed.startedAt) <= Date.parse(timed.finishedAt));
    assert.equal((await post('/api/tasks/1234/continue',{message:'继续'})).status,400);
    writeFileSync(path.join(dir,'data','1234.log'),[JSON.stringify({type:'thread.started',thread_id:'11111111-1111-1111-1111-111111111111'}),JSON.stringify({type:'turn.completed',usage:{input_tokens:100,output_tokens:20}}),JSON.stringify({type:'turn.completed',usage:{input_tokens:40,output_tokens:5}}),JSON.stringify({type:'turn.completed'})].join('\n')+'\n');
    assert.deepEqual((await (await fetch(origin+'/api/state')).json()).tasks.find(t=>t.id==='1234').usage,{input:140,output:25});
    assert.equal((await post('/api/tasks/1234/continue',{message:'继续',attachments:[{name:'../bad',data:'YQ=='}]})).status,400);
    const firstDuration=Date.parse(timed.finishedAt)-Date.parse(timed.startedAt);
    assert.equal((await post('/api/tasks/1234/continue',{message:'继续',model:'--bad'})).status,400);
    assert.equal((await post('/api/tasks/1234/continue',{message:'继续',model:'gpt-6.1-terra',attachments:[{name:'note.txt',data:'aGVsbG8='}]})).status,200);
    for(let i=0;i<100;i++){timed=(await (await fetch(origin+'/api/state')).json()).tasks.find(t=>t.id==='1234');if(timed.finishedAt)break;await new Promise(resolve=>setTimeout(resolve,50));}
    assert.equal(timed.elapsedMs,firstDuration);
    const savedContinueDb=new DatabaseSync(path.join(dir,'data','tasks.sqlite'));
    assert.equal(JSON.parse(savedContinueDb.prepare('SELECT payload FROM tasks WHERE id=?').get('1234').payload).config.codexPath,process.execPath); savedContinueDb.close();
    assert.equal(timed.followup,'继续');
    assert.equal(timed.model,'gpt-6.1-terra');
    assert.equal(readFileSync(timed.followupAttachments[0].path,'utf8'),'hello');
    assert.equal(timed.resumeSession,'11111111-1111-1111-1111-111111111111');
  } finally {server.kill();await new Promise(resolve=>server.once('exit',resolve));rmSync(dir,{recursive:true,force:true});}
});

test('Codex projects and repository selection use the selected local project',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-pilot-projects-'));
  try {
    const file=path.join(dir,'state.json');
    writeFileSync(file,JSON.stringify({'local-projects':{one:{id:'one',name:'Project',rootPaths:['D:/project']},bad:{id:'bad',name:'Missing path'}}}));
    assert.deepEqual(codexProjects(file),[{id:'one',name:'Project',path:'D:/project'}]);
    assert.equal(projectRepository('https://gitea.example/team/other.git',config.giteaUrl),'team/other');
    assert.equal(projectRepository('git@gitea.example:team/other.git',config.giteaUrl),'team/other');
    assert.throws(()=>projectRepository('https://other.example/team/other.git',config.giteaUrl));
    assert.throws(()=>projectRepository('https://gitea.example/team/other/extra',config.giteaUrl));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('task title comes from the first line and is limited to 160 characters',()=>{
  assert.equal(taskTitle('修复筛选\n补充详细要求'),'修复筛选');
  assert.equal(taskTitle('😀'.repeat(161)), '😀'.repeat(160));
});

test('tasks run only Codex in the selected project without inherited verification commands',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-pilot-local-'));
  const calls=[], updates=[];
  const task={id:'local',project:{path:dir},title:'Local task',description:'Make a change',acceptance:''};
  try {
    await executeTask(task,{...config,verifyCommand:'git add .'},dir,{update:p=>updates.push(p),run:async(exe,args,opts)=>{if(opts.input.startsWith('根据任务概括标题')) return JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'修复 | 修复筛选问题'}}); calls.push({exe,args,...opts});return JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'完成\nTASK_RESULT: COMPLETED'}})+'\n'+JSON.stringify({type:'turn.completed'});}});
    assert.equal(updates.at(-1).status,'review');
    assert.ok(updates.some(u=>u.title==='修复 | 修复筛选问题'));
    assert.equal(calls.length,1);
    assert.equal(calls[0].exe,resolveCodexPath(config.codexPath));
    assert.equal(calls[0].cwd,dir);
    assert.ok(calls[0].args.includes('--skip-git-repo-check'));
    assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox')+1],'danger-full-access');
    assert.doesNotMatch(calls[0].input,/git|验证命令|PR/i);
    await executeTask({...task,model:'gpt-6.1-terra',followup:'继续修改',followupAttachments:[{name:'note.txt',path:'C:/note.txt'}],resumeSession:'11111111-1111-1111-1111-111111111111'},config,dir,{update:()=>{},run:async(exe,args,opts)=>{assert.ok(args.includes('--model'));assert.equal(args[args.indexOf('--model')+1],'gpt-6.1-terra');assert.deepEqual(args.slice(-3),['resume','11111111-1111-1111-1111-111111111111','-']);assert.match(opts.input,/继续修改/);assert.match(opts.input,/C:\/note.txt/);assert.match(opts.input,/Make a change/);return '';}});
    for (const output of ['', JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'无法完成\nTASK_RESULT: INCOMPLETE'}})+'\n'+JSON.stringify({type:'turn.completed'}), JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'TASK_RESULT: COMPLETED'}})]) {
      await executeTask(task,config,dir,{update:p=>updates.push(p),run:async()=>output});
      assert.equal(updates.at(-1).status,output.includes('INCOMPLETE') ? 'incomplete' : 'failed');
      if (output.includes('INCOMPLETE')) assert.equal(updates.at(-1).failureReport,'无法完成');
    }
    await assert.rejects(executeTask({...task,project:undefined},config,dir,{update:()=>{}}),/没有项目目录/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('title generation runs alongside task execution and records failure',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-title-')), updates=[]; let rejectTitle, codingStarted=false;
  try {
    const run=async(exe,args,opts)=>{
      if(opts.input.startsWith('根据任务概括标题')) return new Promise((resolve,reject)=>{rejectTitle=reject;});
      codingStarted=true; return JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'TASK_RESULT: COMPLETED'}})+'\n'+JSON.stringify({type:'turn.completed'});
    };
    await executeTask({id:'a',project:{path:dir},description:'测试'},config,dir,{update:p=>updates.push(p),run});
    assert.ok(codingStarted); assert.equal(updates.at(-1).status,'review');
    rejectTitle(Error('执行超时')); await new Promise(resolve=>setImmediate(resolve));
    assert.ok(updates.some(p=>p.titleError==='执行超时'));
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('unfinished work resumes automatically while questions stop',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'task-continue-'));
  try {
    for (const marker of ['INCOMPLETE','NEEDS_INPUT']) {
      let calls=0; const updates=[];
      await executeTask({id:'auto',project:{path:dir},description:'Full scope',followup:'Confirmed'},config,dir,{update:p=>updates.push(p),run:async(exe,args,opts)=>{
        calls++; assert.match(opts.input,/Full scope/);
        if(calls===2) assert.ok(args.includes('resume'));
        return [JSON.stringify({type:'thread.started',thread_id:'session'}),JSON.stringify({type:'item.completed',item:{type:'agent_message',text:`result\nTASK_RESULT: ${calls===1 ? marker : 'COMPLETED'}`}}),JSON.stringify({type:'turn.completed'})].join('\n');
      }});
      assert.equal(calls,marker==='INCOMPLETE' ? 2 : 1);
      assert.equal(updates.at(-1).status,marker==='INCOMPLETE' ? 'review' : 'incomplete');
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});
