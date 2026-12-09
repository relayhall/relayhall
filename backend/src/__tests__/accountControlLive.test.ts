/** Real PostgreSQL and HTTP authority checks on a disposable local database. */
import crypto from 'crypto';
import http from 'http';
import { standaloneReportTestTarget } from './support/standaloneReportTestTarget';
const parsed=standaloneReportTestTarget(process.env.RELAYHALL_TEST_DB_URL,process.env.CI);
Object.assign(process.env, { DB_HOST: parsed.hostname, DB_PORT: parsed.port,
  DB_NAME: parsed.pathname.slice(1), DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password), NODE_ENV:'test', RELAYHALL_SESSIONS:'on',
  JWT_SECRET: crypto.randomBytes(32).toString('hex') });
const express = require('express');
const {pool} = require('../db/connection');
const {authMiddleware} = require('../middleware/auth');
const {sharedAuthorizationMiddleware} = require('../middleware/sharedAuthorization');
const {loginSessionService,SESSION_COOKIE_NAME} = require('../services/LoginSessionService');
const {stepUpService} = require('../services/StepUpService');
const {principalService} = require('../services/PrincipalService');
const {apiErrorHandler} = require('../utils/apiErrors');
jest.setTimeout(30000);
type Caller = {id:string; headers:Record<string,string>};
let server:http.Server, origin:string;
const name=()=> 'owner-control-'+crypto.randomBytes(7).toString('hex');
async function human():Promise<Caller>{
 const row=(await pool.query("INSERT INTO principals(kind,handle,status,role) VALUES('human',$1,'active','user') RETURNING id",[name()])).rows[0];
 const session=await loginSessionService.mint({principalId:row.id});
 return {id:row.id,headers:{Cookie:`${SESSION_COOKIE_NAME}=${session.token}`}};
}
async function connector(parent:Caller,extraScopes:string[]=[]):Promise<Caller>{
 const row=(await pool.query("INSERT INTO principals(kind,handle,status,parent_principal_id,purpose,own_expression) VALUES('service',$1,'active',$2,'Disposable owner-control proof',$3) RETURNING id",
 [name(),parent.id,JSON.stringify({scopes:'parent',objects:'parent'})])).rows[0];
 const credential=await principalService.issueCredential({principalId:row.id,
 scopes:['tasks:read','tasks:write','projects:read','projects:write','phases:read','phases:write','reports:read','reports:write',...extraScopes],transport:'any'},
 {handle:'disposable-owner-control',authMethod:'system'});
 return {id:row.id,headers:{Authorization:`Bearer ${credential.fullKey}`}};
}
async function call(who:Caller,method:string,path:string,body?:unknown,headers:Record<string,string>={}){
 let payload = body as Record<string, unknown> | undefined;
 const match = method === 'POST' ? /^\/principals\/([0-9a-f-]{36})\/owner-control$/i.exec(path) : null;
 if (match && payload && payload.enabled === true && !('stepUpToken' in payload) && who.headers.Cookie) {
  const minted = await stepUpService.mint(who.id, 'principal.owner_control', match[1].toLowerCase(), 'password');
  payload = { ...payload, stepUpToken: minted.token };
 }
 const res=await fetch(origin+path,{method,headers:{'Content-Type':'application/json',...who.headers,...headers},
 body:payload===undefined?undefined:JSON.stringify(payload)});
 return {status:res.status,body:await res.json() as any};
}
async function fixture(){
 const owner=await human(),main=await connector(owner),foreign=await human();
 const project=(await pool.query("INSERT INTO projects(name,owner_principal_id) VALUES($1,$2) RETURNING id,name",[name(),owner.id])).rows[0];
 const created=await call(main,'POST','/tasks',{title:name(),project:project.name,subtasks:[{text:'first',status:'empty'},{text:'second',status:'empty'}]});
 expect(created).toMatchObject({status:201});
 return {owner,main,foreign,project,task:created.body.task};
}
beforeAll(async()=>{
 const app=express();app.use(express.json());
 for(const [path,file] of [['tasks','tasks'],['reports','reports'],['principals','principals'],['projects','projects'],['phases','phases']]){
  app.use('/'+path,authMiddleware,sharedAuthorizationMiddleware,require('../routes/'+file).default);
 }
 app.use(apiErrorHandler);
 await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',resolve);});
 origin='http://127.0.0.1:'+(server.address() as any).port;
});
afterAll(async()=>{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));await pool.end();});
test('Q3c: a Main Connector alone cannot substitute for the assigned Verifier; the assigned human Verifier completes while other work continues',async()=>{
 const f=await fixture();
 const humanVerifier=await human();
 expect((await call(f.owner,'GET','/tasks/'+f.task.id)).body.task.ownerControl).toBe(true);
 expect((await call(f.main,'GET','/tasks/'+f.task.id)).body.task.ownerControl).toBe(false);
 expect((await pool.query('SELECT account_owner_principal_id FROM tasks WHERE id=$1',[f.task.id])).rows[0].account_owner_principal_id).toBe(f.owner.id);
 expect((await call(f.main,'PATCH','/tasks/'+f.task.id,{status:'completed'})).status).toBe(403);
 expect((await call(f.foreign,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'foreign'})).status).toBe(403);
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'acceptance fixture'})).status).toBe(200);
 expect((await call(f.main,'GET','/tasks/'+f.task.id)).body.task.ownerControl).toBe(true);

 for(const subtask of f.task.subtasks){
  expect(await call(f.main,'PATCH',`/tasks/${f.task.id}/subtasks/by-id/${subtask.id}/status`,{status:'review'})).toMatchObject({status:200});
  expect(await call(f.main,'PATCH',`/tasks/${f.task.id}/subtasks/by-id/${subtask.id}/status`,{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 }
 expect(await call(f.main,'PATCH','/tasks/'+f.task.id,{status:'review'})).toMatchObject({status:200});
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[f.task.id,humanVerifier.id]);

 expect(await call(f.main,'PATCH','/tasks/'+f.task.id,{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});

 const sibling=await call(f.main,'POST','/tasks',{title:name(),project:f.project.name,status:'todo'});
 expect(sibling.status).toBe(201);
 expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.task.id])).rows[0].status).toBe('review');

 for(const subtask of f.task.subtasks){
  expect(await call(humanVerifier,'PATCH',`/tasks/${f.task.id}/subtasks/by-id/${subtask.id}/status`,{status:'completed'})).toMatchObject({status:200});
 }
 expect(await call(humanVerifier,'PATCH','/tasks/'+f.task.id,{status:'completed'})).toMatchObject({status:200,body:{task:{status:'completed'}}});
 expect((await call(f.foreign,'GET','/tasks/'+f.task.id)).status).toBe(404);
});
test('E1417 option C: the human owner completes a subtask and administers archive/unarchive directly; a revoked Main does not complete',async()=>{
 const f=await fixture();
 expect((await call(f.owner,'GET','/tasks/'+f.task.id)).status).toBe(200);
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'})).status).toBe(200);
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:false,reason:'revoke fixture'})).status).toBe(200);
 const subtask=f.task.subtasks[0];
 expect((await call(f.main,'PATCH',`/tasks/${f.task.id}/subtasks/by-id/${subtask.id}/status`,{status:'completed'})).status).toBe(403);
 expect((await call(f.owner,'PATCH',`/tasks/${f.task.id}/subtasks/by-id/${subtask.id}/status`,{status:'completed'})).status).toBe(200);
 expect((await call(f.owner,'POST','/tasks/'+f.task.id+'/archive',{})).status).toBe(200);
 expect((await call(f.owner,'POST','/tasks/'+f.task.id+'/unarchive',{})).status).toBe(200);
});
test('Main cannot appoint itself and private report ownership stays with the creator account',async()=>{
 const f=await fixture();
 expect((await call(f.main,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'self escalation'})).status).toBe(403);
 const report=await call(f.main,'POST','/reports',{title:name(),content:'Private owner proof',visibility:'private'});
 expect(report).toMatchObject({status:201});
 expect((await pool.query('SELECT account_owner_principal_id FROM reports WHERE id=$1',[report.body.report.id])).rows[0].account_owner_principal_id).toBe(f.owner.id);
 expect((await call(f.owner,'PATCH','/reports/'+report.body.report.id,{summary:'owner maintained'})).status).toBe(200);
 expect((await call(f.foreign,'GET','/reports/'+report.body.report.id)).status).toBe(404);
});

test('ordinary owner creates and manages Project, Phase and Report without global admin',async()=>{
 const owner=await human(),foreign=await human();
 const project=await call(owner,'POST','/projects',{name:name()});
 expect(project).toMatchObject({status:201});
 const pid=project.body.project.id;
 expect((await pool.query('SELECT owner_principal_id FROM projects WHERE id=$1',[pid])).rows[0].owner_principal_id).toBe(owner.id);
 const phase=await call(owner,'POST','/phases',{name:'Acceptance phase',projectId:pid});
 expect(phase).toMatchObject({status:201});
 const phid=phase.body.phase.id;
 expect((await call(owner,'PATCH','/phases/'+phid,{goal:'owner edit',revision:phase.body.phase.revision})).status).toBe(200);
 expect((await call(owner,'POST','/phases/'+phid+'/archive',{revision:(await call(owner,'GET','/phases/'+phid)).body.phase.revision})).status).toBe(200);
 expect((await call(owner,'POST','/phases/'+phid+'/unarchive',{revision:(await call(owner,'GET','/phases/'+phid)).body.phase.revision})).status).toBe(200);
 expect((await call(foreign,'DELETE','/phases/'+phid)).status).toBeGreaterThanOrEqual(400);
 expect((await call(owner,'DELETE','/phases/'+phid)).status).toBe(200);
 const report=await call(owner,'POST','/reports',{title:name(),content:'owner deletion proof',visibility:'private'});
 expect(report).toMatchObject({status:201});
 expect((await call(foreign,'DELETE','/reports/'+report.body.report.id+'?hard=true')).status).toBeGreaterThanOrEqual(400);
 expect((await call(owner,'DELETE','/reports/'+report.body.report.id+'?hard=true')).status).toBe(200);
 expect((await call(owner,'POST','/projects/'+pid+'/archive',{}, {'If-Match':(await call(owner,'GET','/projects/'+pid)).body.project.revision})).status).toBe(200);
 expect((await call(owner,'POST','/projects/'+pid+'/unarchive',{}, {'If-Match':(await call(owner,'GET','/projects/'+pid)).body.project.revision})).status).toBe(200);
});


test('appointed write-scoped Main manages owned Phase, Report and Project transfer without global admin',async()=>{
 const f=await fixture();
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'})).status).toBe(200);
 const phase=await call(f.main,'POST','/phases',{name:name(),projectId:f.project.id});
 expect(phase).toMatchObject({status:201});
 expect((await call(f.main,'DELETE','/phases/'+phase.body.phase.id)).status).toBe(200);
 const report=await call(f.main,'POST','/reports',{title:name(),content:'Main hard delete proof',visibility:'private'});
 expect(report).toMatchObject({status:201});
 expect((await call(f.main,'DELETE','/reports/'+report.body.report.id+'?hard=true')).status).toBe(200);
 const audit=(await pool.query("SELECT actor_principal_id,metadata FROM audit_events WHERE resource_id=$1 AND action='report.hard_delete'",[report.body.report.id])).rows;
 expect(audit).toHaveLength(1);expect(audit[0]).toMatchObject({actor_principal_id:f.main.id,metadata:{accountPrincipalId:f.owner.id}});
 const revision=(await call(f.main,'GET','/projects/'+f.project.id)).body.project.revision;
 expect(await call(f.main,'PUT','/projects/'+f.project.id+'/owner',{ownerPrincipalId:f.foreign.id},{'If-Match':revision})).toMatchObject({status:200});
 // Former owner's Main cannot administratively dispose the transferred project.
 expect((await call(f.main,'DELETE','/projects/'+f.project.id)).status).toBeGreaterThanOrEqual(400);
});

test('reparenting and actual credential revocation do not retain appointed Main authority',async()=>{
 const f=await fixture();
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'})).status).toBe(200);
 const path=`/tasks/${f.task.id}/subtasks/by-id/${f.task.subtasks[0].id}/status`;
 await pool.query('UPDATE principals SET parent_principal_id=$2 WHERE id=$1',[f.main.id,f.foreign.id]);
 expect((await call(f.main,'PATCH',path,{status:'completed'})).status).toBeGreaterThanOrEqual(400);
 await pool.query('UPDATE principals SET parent_principal_id=$2 WHERE id=$1',[f.main.id,f.owner.id]);
 await pool.query('UPDATE principal_credentials SET revoked_at=clock_timestamp() WHERE principal_id=$1',[f.main.id]);
 expect((await call(f.main,'PATCH',path,{status:'completed'})).status).toBe(401);
});

test('hard deletion rechecks Main appointment after waiting on the Report lock',async()=>{
 const f=await fixture();
 await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'});
 const report=await call(f.main,'POST','/reports',{title:name(),content:'revocation contention',visibility:'private'});
 expect(report).toMatchObject({status:201});const id=report.body.report.id;
 const blocker=await pool.connect();
 try{
  await blocker.query('BEGIN');await blocker.query('SELECT id FROM reports WHERE id=$1 FOR UPDATE',[id]);
  const blockerPid=(await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const pending=call(f.main,'DELETE','/reports/'+id+'?hard=true');
  let waiting=false;
  // The delete is found by WHAT it waits on, not by one spelling of its lock
  // statement (E767 takes the Report row lock first in the delete's evidence
  // guard): a session blocked by the blocker, which holds only this Report's
  // row lock, while holding the tuple lock on a reports row.
  for(let i=0;i<100;i++){
   const rows=await pool.query(`SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database() AND a.wait_event_type='Lock'
     AND $1::int = ANY(pg_blocking_pids(a.pid))
     AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='tuple' AND l.relation='reports'::regclass)`,[blockerPid]);
   if(rows.rowCount){waiting=true;break;}await new Promise(r=>setTimeout(r,20));
  }
  expect(waiting).toBe(true);
  expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:false,reason:'revoke while blocked'})).status).toBe(200);
  await blocker.query('COMMIT');expect((await pending).status).toBe(403);
  expect((await pool.query('SELECT id FROM reports WHERE id=$1',[id])).rowCount).toBe(1);
 }finally{await blocker.query('ROLLBACK');blocker.release();}
});


test('Main authority is not inherited by nested or task-bound delegated agents',async()=>{
 const f=await fixture();
 await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'});
 await expect(connector(f.main)).rejects.toThrow('Connector');
 const path=`/tasks/${f.task.id}/subtasks/by-id/${f.task.subtasks[0].id}/status`;
 const bound=await connector(f.owner);
 await pool.query("UPDATE principals SET kind='agent',bound_task_id=$2,owner_control_account_id=$3 WHERE id=$1",[bound.id,f.task.id,f.owner.id]);
 expect((await call(bound,'PATCH',path,{status:'completed'})).status).toBeGreaterThanOrEqual(400);
 expect((await call(f.owner,'POST','/principals/'+bound.id+'/owner-control',{enabled:true,reason:'agent escalation'})).status).toBe(403);
});


test('Q3c (E1417 option C): explicit completionMode=owner neither falls back to qa role nor admits an appointed Main; the human owner completes with it',async()=>{
 const f=await fixture();
 await pool.query("UPDATE principals SET role='qa',handle=$2 WHERE id=$1",[f.main.id,'qa-'+crypto.randomBytes(8).toString('hex')]);
 const path=`/tasks/${f.task.id}/subtasks/by-id/${f.task.subtasks[0].id}/status`;
 await pool.query("UPDATE subtasks SET status='review' WHERE task_id=$1",[f.task.id]);
 const body={status:'completed',completionMode:'owner',reviewNote:'administrative disposition'};
 expect((await pool.query('SELECT role FROM principals WHERE id=$1',[f.main.id])).rows[0].role).toBe('qa');
 expect(await call(f.main,'PATCH',path,body)).toMatchObject({status:403,body:{code:'ACCOUNT_CONTROL_REQUIRED'}});
 expect((await pool.query('SELECT status FROM subtasks WHERE id=$1',[f.task.subtasks[0].id])).rows[0].status).toBe('review');
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'fixture'})).status).toBe(200);
 expect(await call(f.main,'PATCH',path,body)).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:false,reason:'fixture revoke'})).status).toBe(200);
 const second=`/tasks/${f.task.id}/subtasks/by-id/${f.task.subtasks[1].id}/status`;
 expect(await call(f.main,'PATCH',second,body)).toMatchObject({status:403,body:{code:'ACCOUNT_CONTROL_REQUIRED'}});
 expect(await call(f.owner,'PATCH',second,body)).toMatchObject({status:200});
 const audit=(await pool.query("SELECT actor_principal_id,metadata FROM audit_events WHERE resource_id=$1 AND action='task.account_disposition'",[f.task.id])).rows;
 expect(audit).toHaveLength(1);
 expect(audit[0]).toMatchObject({actor_principal_id:f.owner.id,metadata:{accountPrincipalId:f.owner.id,disposition:'completed',independentVerification:false}});
});


test('the human owner creates completed tasks and children without inventing verification; an appointed Main, delegates and incomplete children refuse atomically (E1417 option C)',async()=>{
 const f=await fixture();
 const completed={status:'completed',subtasks:[{text:'accepted externally',status:'completed'},{text:'not applicable',status:'skipped'}]};
 const deniedTitle=name();
 expect((await call(f.main,'POST','/tasks',{title:deniedTitle,...completed})).status).toBe(403);
 expect((await pool.query('SELECT id FROM tasks WHERE title=$1',[deniedTitle])).rowCount).toBe(0);
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'completed creation proof'})).status).toBe(200);
 const mainTitle=name();
 expect((await call(f.main,'POST','/tasks',{title:mainTitle,...completed,project:f.project.name})).status).toBe(403);
 expect((await pool.query('SELECT id FROM tasks WHERE title=$1',[mainTitle])).rowCount).toBe(0);
 for(const who of [f.owner]){
  const result=await call(who,'POST','/tasks',{title:name(),...completed,project:f.project.name});
  expect(result).toMatchObject({status:201,body:{task:{status:'completed'}}});
  const id=result.body.task.id;
  const row=(await pool.query('SELECT account_owner_principal_id,verifier_principal_id,review_history FROM tasks WHERE id=$1',[id])).rows[0];
  expect(row.account_owner_principal_id).toBe(f.owner.id);expect(row.verifier_principal_id).toBeNull();
  expect(row.review_history || []).toEqual([]);
  const audit=(await pool.query("SELECT metadata FROM audit_events WHERE resource_id=$1 AND action='task.account_disposition'",[id])).rows;
  expect(audit).toHaveLength(1);expect(audit[0].metadata).toMatchObject({basis:'account-owner-control',independentVerification:false,disposition:'explicit-task-create'});
  const incomplete=name();
  expect((await call(who,'POST','/tasks',{title:incomplete,status:'completed',subtasks:[{text:'unfinished',status:'empty'}]})).status).toBe(409);
  expect((await pool.query('SELECT id FROM tasks WHERE title=$1',[incomplete])).rowCount).toBe(0);
  expect((await call(f.foreign,'GET','/tasks/'+id)).status).toBe(404);
 }
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:false,reason:'revoke completed creation'})).status).toBe(200);
 expect((await call(f.main,'POST','/tasks',{title:name(),...completed})).status).toBe(403);
 expect((await call(f.foreign,'POST','/tasks',{title:name(),...completed,project:f.project.name})).status).toBe(404);
});


test('E705: appointing Main requires a live single-use step-up bound to principal.owner_control and the connector id; revoking Main does not',async()=>{
 const f=await fixture();
 const noToken=await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'no step-up',stepUpToken:''});
 expect(noToken.status).toBe(403);
 expect(noToken.body.code).toBe('STEP_UP_REQUIRED');
 expect(noToken.body.stepUp).toMatchObject({error:'insufficient_user_authentication',action:'principal.owner_control',targetId:f.main.id,max_age:0});

 const wrongAction=await stepUpService.mint(f.owner.id,'warrant.create',f.main.id,'password');
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'wrong action',stepUpToken:wrongAction.token})).status).toBe(403);

 const wrongTarget=await stepUpService.mint(f.owner.id,'principal.owner_control',crypto.randomUUID(),'password');
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'wrong target',stepUpToken:wrongTarget.token})).status).toBe(403);

 const foreignToken=await stepUpService.mint(f.foreign.id,'principal.owner_control',f.main.id,'password');
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'foreign token',stepUpToken:foreignToken.token})).status).toBe(403);

 const valid=await stepUpService.mint(f.owner.id,'principal.owner_control',f.main.id,'password');
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'valid step-up',stepUpToken:valid.token})).status).toBe(200);
 const audit=(await pool.query("SELECT metadata FROM audit_events WHERE resource_id=$1 AND action='principal.owner_control' ORDER BY occurred_at DESC LIMIT 1",[f.main.id])).rows[0];
 expect(audit.metadata).toMatchObject({stepUpTokenId:valid.tokenId,stepUpMethod:'password'});

 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:false,reason:'revoke without step-up',stepUpToken:''})).status).toBe(200);
 expect((await call(f.owner,'POST','/principals/'+f.main.id+'/owner-control',{enabled:true,reason:'replayed token',stepUpToken:valid.token})).status).toBe(403);
});


// Owner ruling E1417 (Q3c option C), card 01703f1f: a Connector or Agent completes a Task or Subtask only as the
// exact assigned Verifier that did not move it to review; the human Account Owner (role user, no admin) completes
// directly, with or without a Verifier and with or without completionMode owner, including what she moved herself.
async function setupOptionC(){
 const f=await fixture();
 const mainV=await connector(f.owner,['tasks:verify']);
 const verifierConn=await connector(f.owner,['tasks:verify']);
 expect((await call(f.owner,'POST','/principals/'+mainV.id+'/owner-control',{enabled:true,reason:'option C fixture'})).status).toBe(200);
 const make=async()=>{
  const created=await call(mainV,'POST','/tasks',{title:name(),project:f.project.name,subtasks:[{text:'one',status:'empty'},{text:'two',status:'empty'}]});
  expect(created.status).toBe(201);
  await pool.query('UPDATE tasks SET verifier_principal_id=NULL WHERE id=$1',[created.body.task.id]);
  return created.body.task;
 };
 return {...f,mainV,verifierConn,make};
}
const subPath=(t:any,i:number)=>`/tasks/${t.id}/subtasks/by-id/${t.subtasks[i].id}/status`;
const dispositions=async(taskId:string)=>(await pool.query("SELECT actor_principal_id,metadata FROM audit_events WHERE resource_id=$1 AND action='task.account_disposition' AND metadata->>'disposition'='completed'",[taskId])).rows;

test('E1417 option C: a Connector that moved the Task to review cannot complete it even as named Verifier; a named Verifier Connector that did not move it completes',async()=>{
 const f=await setupOptionC();
 const t=await f.make();
 for(let i=0;i<2;i++) expect((await call(f.mainV,'PATCH',subPath(t,i),{status:'review'})).status).toBe(200);
 expect((await call(f.mainV,'PATCH','/tasks/'+t.id,{status:'review'})).status).toBe(200);
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,f.mainV.id]);
 // Mover = named Verifier = appointed Main Connector: refused on Task and subtask, with and without owner mode.
 const moverSub=await call(f.mainV,'PATCH',subPath(t,0),{status:'completed'});
 expect(moverSub).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect(JSON.stringify(moverSub.body)).toContain('human Account Owner');
 expect(await call(f.mainV,'PATCH',subPath(t,0),{status:'completed',completionMode:'owner'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 const moverTask=await call(f.mainV,'PATCH','/tasks/'+t.id,{status:'completed'});
 expect(moverTask).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect(JSON.stringify(moverTask.body)).toContain('moved it to review');
 expect((await pool.query("SELECT status FROM subtasks WHERE task_id=$1 ORDER BY index",[t.id])).rows.map((r:any)=>r.status)).toEqual(['review','review']);
 // A different Connector named Verifier, which neither claimed nor moved the Task: completes.
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,f.verifierConn.id]);
 for(let i=0;i<2;i++) expect((await call(f.verifierConn,'PATCH',subPath(t,i),{status:'completed'})).status).toBe(200);
 expect(await call(f.verifierConn,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:200,body:{task:{status:'completed'}}});
 expect(await dispositions(t.id)).toHaveLength(0);
});

test('E1417 option C: the human Account Owner (role user) completes Verifier-less Tasks and subtasks directly, with and without completionMode owner; a Main Connector cannot',async()=>{
 const f=await setupOptionC();
 expect((await pool.query('SELECT role FROM principals WHERE id=$1',[f.owner.id])).rows[0].role).toBe('user');
 const t=await f.make();
 expect((await pool.query('SELECT verifier_principal_id,status FROM tasks WHERE id=$1',[t.id])).rows[0]).toMatchObject({verifier_principal_id:null});
 // Connector (appointed Main) on a Verifier-less Task: refused, also in owner mode and on the whole Task.
 expect(await call(f.mainV,'PATCH',subPath(t,0),{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect(await call(f.mainV,'PATCH',subPath(t,0),{status:'completed',completionMode:'owner'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect(await call(f.mainV,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 // The person: subtask without owner mode, subtask with owner mode, then the Task, none of them in review.
 expect(await call(f.owner,'PATCH',subPath(t,0),{status:'completed'})).toMatchObject({status:200});
 expect(await call(f.owner,'PATCH',subPath(t,1),{status:'completed',completionMode:'owner'})).toMatchObject({status:200});
 expect(await call(f.owner,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:200,body:{task:{status:'completed'}}});
 const audit=await dispositions(t.id);
 expect(audit).toHaveLength(3);
 expect(audit.every((r:any)=>r.actor_principal_id===f.owner.id&&r.metadata.independentVerification===false&&r.metadata.accountPrincipalId===f.owner.id)).toBe(true);
 // A Subtask created completed: the person may, the Main Connector may not.
 const t2=await f.make();
 expect((await call(f.mainV,'POST',`/tasks/${t2.id}/subtasks`,{text:'done elsewhere',status:'completed'})).status).toBe(403);
 expect((await call(f.owner,'POST',`/tasks/${t2.id}/subtasks`,{text:'done elsewhere',status:'completed'})).status).toBe(201);
});

test('E1417 option C: the human Account Owner completes a Task she moved to review herself, and one with another assigned Verifier',async()=>{
 const f=await setupOptionC();
 const otherVerifier=await human();
 const t=await f.make();
 for(let i=0;i<2;i++) expect((await call(f.owner,'PATCH',subPath(t,i),{status:'review'})).status).toBe(200);
 expect((await call(f.owner,'PATCH','/tasks/'+t.id,{status:'review'})).status).toBe(200);
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,otherVerifier.id]);
 expect(await call(f.owner,'PATCH',subPath(t,0),{status:'completed'})).toMatchObject({status:200});
 expect(await call(f.owner,'PATCH',subPath(t,1),{status:'completed',completionMode:'owner'})).toMatchObject({status:200});
 expect(await call(f.owner,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:200,body:{task:{status:'completed'}}});
 // Same Task shape, owner is ALSO the named Verifier and the mover: still the Account Owner's direct act.
 const t2=await f.make();
 for(let i=0;i<2;i++) expect((await call(f.owner,'PATCH',subPath(t2,i),{status:'review'})).status).toBe(200);
 expect((await call(f.owner,'PATCH','/tasks/'+t2.id,{status:'review'})).status).toBe(200);
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t2.id,f.owner.id]);
 for(let i=0;i<2;i++) expect((await call(f.owner,'PATCH',subPath(t2,i),{status:'completed'})).status).toBe(200);
 expect(await call(f.owner,'PATCH','/tasks/'+t2.id,{status:'completed'})).toMatchObject({status:200});
});

test('E1417 option C: an Agent that moved the Task, or is not its Verifier, cannot complete; an administrator who is not the Account Owner completes only as the exact assigned Verifier that did not move it',async()=>{
 const f=await setupOptionC();
 const t=await f.make();
 // Agent: a task-bound delegate of the owner holding tasks:verify (and the owner-control column set, which
 // grants an Agent nothing). It moves the work to review itself.
 const agent=await connector(f.owner,['tasks:verify']);
 await pool.query("UPDATE principals SET kind='agent',bound_task_id=$2,owner_control_account_id=$3 WHERE id=$1",[agent.id,t.id,f.owner.id]);
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,agent.id]);
 for(let i=0;i<2;i++) expect((await call(agent,'PATCH',subPath(t,i),{status:'review'})).status).toBe(200);
 expect((await call(agent,'PATCH','/tasks/'+t.id,{status:'review'})).status).toBe(200);
 // Mover = named Verifier = Agent: refused on subtask (with and without owner mode) and Task.
 expect((await call(agent,'PATCH',subPath(t,0),{status:'completed'})).status).toBe(403);
 expect((await call(agent,'PATCH',subPath(t,0),{status:'completed',completionMode:'owner'})).status).toBe(403);
 expect((await call(agent,'PATCH','/tasks/'+t.id,{status:'completed'})).status).toBe(403);
 // Not the named Verifier: refused too.
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,f.verifierConn.id]);
 expect((await call(agent,'PATCH',subPath(t,0),{status:'completed'})).status).toBe(403);
 expect((await call(agent,'PATCH','/tasks/'+t.id,{status:'completed'})).status).toBe(403);
 expect((await pool.query("SELECT status FROM subtasks WHERE task_id=$1 ORDER BY index",[t.id])).rows.map((r:any)=>r.status)).toEqual(['review','review']);
 // Administrator (role admin, root scopes) who does not own the Task's Account: no owner shortcut.
 const adminRow=(await pool.query("INSERT INTO principals(kind,handle,status,role) VALUES('human',$1,'active','admin') RETURNING id",[name()])).rows[0];
 const admin={id:adminRow.id,headers:{Cookie:`${SESSION_COOKIE_NAME}=${(await loginSessionService.mint({principalId:adminRow.id})).token}`}};
 await pool.query('UPDATE tasks SET verifier_principal_id=NULL WHERE id=$1',[t.id]);
 expect((await call(admin,'GET','/tasks/'+t.id)).body.task.ownerControl).toBe(false);
 expect(await call(admin,'PATCH',subPath(t,0),{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 expect(await call(admin,'PATCH',subPath(t,0),{status:'completed',completionMode:'owner'})).toMatchObject({status:403,body:{code:'ACCOUNT_CONTROL_REQUIRED'}});
 expect(await call(admin,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:403,body:{code:'TASK_COMPLETION_FORBIDDEN'}});
 // Named Verifier and not the mover: completes as Verifier (independent verification, no disposition).
 await pool.query('UPDATE tasks SET verifier_principal_id=$2 WHERE id=$1',[t.id,admin.id]);
 for(let i=0;i<2;i++) expect((await call(admin,'PATCH',subPath(t,i),{status:'completed'})).status).toBe(200);
 expect(await call(admin,'PATCH','/tasks/'+t.id,{status:'completed'})).toMatchObject({status:200,body:{task:{status:'completed'}}});
 expect(await dispositions(t.id)).toHaveLength(0);
});
