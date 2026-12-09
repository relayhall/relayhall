/** Real PostgreSQL contract: NEVER uses inherited deployment DB settings.
 * This suite is excluded from default Jest; RELAYHALL_TEST_DB_URL is mandatory.
 * It drives the production router/auth stack, writes disposable fixtures, and
 * measures stored effects through independent SQL and ordinary object routes.
 */
import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
const url = process.env.RELAYHALL_TEST_DB_URL;
if (!url) throw new Error('RELAYHALL_TEST_DB_URL is required for the Blueprint live contract');
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (!['127.0.0.1','localhost','[::1]','postgres'].includes(parsed.hostname)
  || ['relayhall','relayhall_dev','relayhall_tst','relayhall_prod','clawboard','clawboard_dev','clawboard_prod'].includes(database)
  || (!/(test|contract|fixture)/i.test(database) && !(parsed.hostname === 'postgres' && database === 'relayhall_ci'))) throw new Error('Blueprint live contract requires an explicitly disposable local test database');
Object.assign(process.env, { DB_HOST:parsed.hostname, DB_PORT:parsed.port || '5432', DB_NAME:database,
  DB_USER:decodeURIComponent(parsed.username), DB_PASSWORD:decodeURIComponent(parsed.password), NODE_ENV:'test',
  RELAYHALL_SESSIONS:'on', JWT_SECRET:'blueprint-live-only-jwt-key-0123456789' });
delete process.env.BOOT_CHECK;
const express = require('express');
const { pool } = require('../db/connection');
const { registerProtectedRoutes } = require('../routeRegistry');
const { authMiddleware } = require('../middleware/auth');
const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization');
const { apiErrorHandler } = require('../utils/apiErrors');
const { jsonBodyOptions } = require('../utils/jsonBodyTypes');
const { loginSessionService, SESSION_COOKIE_NAME } = require('../services/LoginSessionService');
const { principalService } = require('../services/PrincipalService');
const { projectService } = require('../services/ProjectService');
const { phaseService } = require('../services/PhaseService');
const { taskManagerDB } = require('../services/TaskManagerDB');
const { reportManager } = require('../services/ReportManager');
const { taskElementService } = require('../services/TaskElementService');
const { toolByName } = require('../mcp/registry');
const { blueprintDigest, blueprintDigests, stableBlueprintJson, blueprintLimits } = require('../utils/blueprintDocument');
interface Caller { id:string; headers:Record<string,string>; accountId?:string }
interface Answer { status:number; body:any; text:string }
let server:http.Server; let origin:string; let author:Caller; let reviewer:Caller; let user:Caller;
const tag = () => crypto.randomBytes(8).toString('hex');
const writes = () => [jest.spyOn(projectService,'create'),jest.spyOn(phaseService,'create'),jest.spyOn(taskManagerDB,'createTask'),
  jest.spyOn(taskManagerDB,'addDependency'),jest.spyOn(taskManagerDB,'assignTaskRoles'),jest.spyOn(reportManager,'create'),jest.spyOn(taskElementService,'createReference')];
async function account(role='admin'):Promise<Caller> {
  const id = (await pool.query("INSERT INTO principals(kind,handle,display_name,status,role) VALUES('human',$1,$1,'active',$2) RETURNING id",[`blueprint-live-${tag()}`,role])).rows[0].id;
  const { token } = await loginSessionService.mint({principalId:id});
  return {id,headers:{Cookie:`${SESSION_COOKIE_NAME}=${token}`}};
}
async function narrow(scopes:string[],parentRole='user'):Promise<Caller> {
  const accountId=(await pool.query("INSERT INTO principals(kind,handle,display_name,status,role,purpose) VALUES('service',$1,$1,'active',$2,'Blueprint live fixture') RETURNING id",[`blueprint-account-${tag()}`,parentRole])).rows[0].id;
  const id=(await pool.query("INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression,role) VALUES('service',$1,$1,'active',$2,'Blueprint connector fixture',$3::jsonb,'user') RETURNING id",[`blueprint-connector-${tag()}`,accountId,JSON.stringify({scopes:'parent',objects:'parent'})])).rows[0].id;
  const key=await principalService.issueCredential({principalId:id,scopes,transport:'any'},{principalId:author.id,handle:'blueprint-live',authMethod:'system'});
  return {id,accountId,headers:{Authorization:`Bearer ${key.fullKey}`}};
}
async function grant(who:Caller,kind:string,id:string|null,verbs:string[]) {
  for (const principal of [who.id,...(who.accountId?[who.accountId]:[])]) for(const verb of verbs) await pool.query('INSERT INTO grants(grantee_type,grantee_id,resource_type,resource_id,verb,granted_by_principal_id) VALUES(\'principal\',$1,$2,$3,$4,$5)',[principal,kind,id,verb,author.id]);
}
async function call(who:Caller,method:string,path:string,body?:unknown,key?:string):Promise<Answer> {
  const response=await fetch(origin+path,{method,headers:{'Content-Type':'application/json',...who.headers,...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text(); let value:any;try{value=JSON.parse(text)}catch{value=text}
  return {status:response.status,body:value,text};
}
async function cli(who:Caller,args:string[]):Promise<{code:number;body:any;stdout:string;stderr:string}> {
 const token=who.headers.Authorization?.replace(/^Bearer /,'');if(!token)throw new Error('CLI fixture requires an ordinary bearer credential');
 return new Promise((resolve,reject)=>{const child=spawn('python3',[path.resolve(__dirname,'../../../cli/relayhall'),'--api',origin,'blueprint',...args],{env:{...process.env,RELAYHALL_TOKEN:token},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.once('error',reject);child.once('close',code=>{let body;try{body=JSON.parse(stdout)}catch{body=undefined}resolve({code:code??-1,body,stdout,stderr})})});
}
async function mcp(who:Caller,verb:string,args:any={}) {
 const name='relayhall_blueprint_'+verb;
 return JSON.parse(await toolByName(name).handler({...args,response_format:'detailed'},{authorization:who.headers.Authorization,toolName:name}));
}
function ok(answer:Answer,status=200) { expect({status:answer.status,...(answer.status===status?{}:{body:answer.body})}).toEqual({status}); return answer.body; }
function document(existing=false):any {
 return {schemaVersion:'rh.blueprint/1.0',blueprint:{key:`live-${tag()}`,name:'Live contract',version:1,summary:'',description:'',tags:[],provenance:'human-authored'},
 parameters:[{key:'name',label:'Name',promptText:'Which name?',type:'string',required:false,default:`Project ${tag()}`},
  {key:'unused',label:'Unused',promptText:'Optional note?',type:'string',required:false},
  ...(existing?[{key:'project',label:'Project',promptText:'Which existing Project?',type:'project-ref',required:true}]:[])],
 target:existing?{mode:'existing-project',project:'{{project}}'}:{mode:'new-project',project:{name:'{{name}}'}},
 phases:[{key:'prepare',name:'Prepare',position:0}],tasks:[{key:'first',title:'First {{name}}',phase:'prepare',subtasks:[{text:'Check'}]},{key:'second',title:'Second',phase:'prepare'}],
 dependencies:[{task:'second',dependsOn:'first'}],references:[],humanGates:[],reports:[{key:'record',title:'Record',content:'Ordinary record',tasks:['first','second']}]};
}
async function prerequisiteSkill(name:string) {
 const id=(await pool.query('INSERT INTO skills(name) VALUES($1) RETURNING id',[name])).rows[0].id;
 const version=(await pool.query("INSERT INTO skill_versions(skill_id,version,skill_md,description,provenance,created_by_principal_id) VALUES($1,1,$2,'Synthetic typed reference fixture','human-authored',$3) RETURNING id",[id,'# '+name,author.id])).rows[0].id;
 for(const status of ['draft','review','published'])await pool.query('INSERT INTO skill_version_events(skill_version_id,status,actor_principal_id) VALUES($1,$2,$3)',[version,status,status==='published'?reviewer.id:author.id]);return id;
}
async function draft(doc:any) { return ok(await call(author,'POST','/blueprints',doc),201).blueprint.id as string; }
async function publish(doc:any) { const id=await draft(doc);ok(await call(author,'POST',`/blueprints/${id}/versions/1/submit`,{}));ok(await call(reviewer,'POST',`/blueprints/${id}/versions/1/publish`,{}));return id; }
async function target(ownerId: string = author.id) { return (await pool.query("INSERT INTO projects(name,status,visibility,owner_principal_id) VALUES($1,'active','private',$2) RETURNING id",[`Existing ${tag()}`, ownerId])).rows[0].id as string; }
async function population() {
 const tables=['projects','phases','tasks','subtasks','task_dependencies','reports','blueprint_instantiations','blueprint_instantiation_requests','grants'];
 return Object.fromEntries(await Promise.all(tables.map(async table=>[table,Number((await pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n)])));
}
const request=(project?:string,parameterValues:any={})=>({target:project?{mode:'existing-project',project}:{mode:'new-project'},parameterValues:{...parameterValues,...(project?{project}:{})}});
beforeAll(async()=> { const app=express();app.use(express.json(jsonBodyOptions));registerProtectedRoutes((mount:string,...handlers:any[])=>app.use(mount,authMiddleware,sharedAuthorizationMiddleware,...handlers));app.use(apiErrorHandler);await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',resolve)});origin=`http://127.0.0.1:${(server.address() as any).port}`;author=await account();reviewer=await account();user=await account(); });
afterEach(()=>jest.restoreAllMocks());
afterAll(async()=>{if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));await pool.end()});
jest.setTimeout(90000);

describe('Blueprint live creation, visibility and retry boundaries',()=>{
 test('D-1 identity: every actual canonical writer carries the caller on the same client; all objects have detached stamps',async()=>{
  const doc=document();const skillName='proof-skill-'+tag();const skillId=await prerequisiteSkill(skillName);doc.references=[{kind:'skill',name:skillName,minVersion:1,requirement:'required',usedBy:['first']}];doc.tasks[0].references=[skillName];doc.parameters.push({key:'verifier',label:'Verifier',promptText:'Who verifies?',type:'principal-ref',required:true});doc.tasks=[doc.tasks[0]];doc.dependencies=[];doc.humanGates=[{key:'second',title:'Second',phase:'prepare',decider:'{{verifier}}',decisionPrompt:'Verify work',arms:[{key:'go',label:'Go',tasks:['first']}]}];const id=await publish(doc);const auditBefore=new Set((await pool.query('SELECT id FROM audit_events')).rows.map((row:any)=>row.id));const spies=writes();const response=await call(user,'POST',`/blueprints/${id}/instantiations`,request(undefined,{verifier:reviewer.id}),tag());for(const args of spies[2].mock.calls as any[][])expect(args[1].principalId).toBe(user.id);const result=ok(response,201);
  expect(spies.slice(0,4).map(spy=>spy.mock.calls.length)).toEqual([1,1,2,1]);expect(spies[5]).toHaveBeenCalledTimes(1);expect(spies[4]).toHaveBeenCalledTimes(1);expect(spies[6]).toHaveBeenCalledTimes(1);
  // Card f3322b25 (E767, design section 2.1 W7): the Blueprint Report on this Task now has its live report row (I2), written by the caller.
  const firstRefs=(await pool.query('SELECT target_id,created_by_principal_id FROM task_references WHERE task_id=$1',[result.tasks.first])).rows;
  expect(firstRefs).toHaveLength(2);expect(firstRefs).toEqual(expect.arrayContaining([{target_id:skillId,created_by_principal_id:user.id},{target_id:result.reports.record,created_by_principal_id:user.id}]));
  expect((await pool.query('SELECT reference_outcomes FROM blueprint_instantiations WHERE id=$1',[result.instantiationId])).rows[0].reference_outcomes).toEqual([expect.objectContaining({name:skillName,outcome:'resolved'})]);
  const client=(spies[0].mock.calls[0] as any[])[2].client;
  for(const [index,txIndex] of [[0,2],[1,1],[2,3],[3,3],[4,3],[5,1],[6,3]]) for(const args of spies[index].mock.calls as any[][]){expect(args[txIndex].actor.principalId).toBe(user.id);expect(args[txIndex].client).toBe(client)}
  expect((spies[0].mock.calls[0] as any[])[1].principalId).toBe(user.id);for(const args of spies[2].mock.calls as any[][])expect(args[1].principalId).toBe(user.id);
  const project=(await pool.query('SELECT instantiated_by_principal_id,instantiation_id,owner_principal_id FROM projects WHERE id=$1',[result.projectId])).rows[0];expect(project.instantiated_by_principal_id).toBe(user.id);expect(project.owner_principal_id).toBe(user.id);
  const task=ok(await call(user,'GET',`/tasks/${result.tasks.first}`)).task;expect(task.instantiationId).toBe(result.instantiationId);expect(task.subtasks[0].instantiationId).toBe(result.instantiationId);
  const row=(await pool.query('SELECT actor_principal_id FROM blueprint_instantiations WHERE id=$1',[result.instantiationId])).rows[0];expect(row.actor_principal_id).toBe(user.id);
  const auditRows=(await pool.query('SELECT id,actor_principal_id,action FROM audit_events')).rows.filter((row:any)=>!auditBefore.has(row.id));expect(auditRows.length).toBeGreaterThan(0);for(const audit of auditRows)expect(audit.actor_principal_id).toBe(user.id);
  const feed=(await pool.query('SELECT name,actor_principal_id FROM feed_events WHERE object_id=ANY($1::uuid[])',[[...Object.values(result.tasks),...Object.values(result.phases),...Object.values(result.reports)]])).rows;expect(feed.length).toBeGreaterThanOrEqual(5);for(const event of feed)expect(event.actor_principal_id).toBe(user.id);
  const history=(await pool.query('SELECT actor_principal_id FROM task_history WHERE task_id=ANY($1::uuid[])',[Object.values(result.tasks)])).rows;expect(history.length).toBeGreaterThanOrEqual(2);for(const change of history)expect(change.actor_principal_id).toBe(user.id);
 });
 test('D-3 supplied nested placeholder is stored literally in an ordinary Task title',async()=>{
  const doc=document(true);doc.parameters.push({key:'other_param',label:'Other',promptText:'Other text?',type:'string',required:false,default:'Must not replace'});
  const id=await publish(doc);const project=await target();const result=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(project,{name:'{{other_param}}'}),tag()),201);
  expect((await pool.query('SELECT title FROM tasks WHERE id=$1',[result.tasks.first])).rows[0].title).toBe('First {{other_param}}');
 });
 test('D-10 required key, default-equivalent reordered retry, changed input; a plain creator holds exactly the pair and a replay adds no Grant',async()=>{
  const doc=document();const id=await publish(doc);const route=`/blueprints/${id}/instantiations`;const creator=await account('user');await grant(creator,'blueprint',id,['use']);const before=await population();
  for(const key of [undefined,'x'.repeat(15),'x'.repeat(129)])expect(await call(creator,'POST',route,request(),key)).toMatchObject({status:400,body:{code:'IDEMPOTENCY_KEY_REQUIRED'}});
  expect(await population()).toEqual(before);const key=tag();const first=ok(await call(creator,'POST',route,request(),key),201);const after=await population();
  // Owner ruling E679: the creator's pair, and on this Project nothing else.
  expect((await pool.query("SELECT grantee_type,grantee_id,verb,provenance FROM grants WHERE resource_type='project' AND resource_id=$1 ORDER BY verb",[first.projectId])).rows).toEqual(['read','write'].map(verb=>({grantee_type:'principal',grantee_id:creator.id,verb,provenance:null})));
  const equivalent={parameterValues:{name:doc.parameters[0].default},target:{mode:'new-project'}};
  const replay=await call(creator,'POST',route,equivalent,key);expect(replay.status).toBe(201);expect(replay.body).toEqual(first);expect(await population()).toEqual(after);
  expect(await call(creator,'POST',route,request(undefined,{name:'Changed'}),key)).toMatchObject({status:409,body:{code:'IDEMPOTENCY_KEY_REUSED'}});expect(await population()).toEqual(after);
 });
 test('D-16 preview has zero work writes and matches actual object and edge counts',async()=>{
  const doc=document();doc.phases=Array.from({length:3},(_,i)=>({key:'phase-'+i,name:'Phase '+i,position:i}));
  doc.tasks=Array.from({length:14},(_,i)=>({key:'work-'+String(i).padStart(2,'0'),title:'Work '+i,phase:'phase-'+i%3,...(i===0?{subtasks:[{text:'Check'}]}:{})}));
  doc.dependencies=doc.tasks.slice(1).map((task:any,i:number)=>({task:task.key,dependsOn:doc.tasks[i].key}));doc.reports[0].tasks=doc.tasks.map((task:any)=>task.key);
  const id=await publish(doc);const before=await population();const auditBefore=(await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n;const spies=writes();
  const preview=ok(await call(user,'POST',`/blueprints/${id}/instantiations/preview`,request()));
  expect(preview.plan.counts).toMatchObject({projects:1,phases:3,tasks:14});expect(await population()).toEqual(before);for(const spy of spies)expect(spy).not.toHaveBeenCalled();
  expect((await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n).toBe(auditBefore);
  const created=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),tag()),201);
  expect(Object.keys(created.tasks)).toEqual(preview.plan.tasks.map((task:any)=>task.key));expect(Object.keys(created.phases).length).toBe(preview.plan.counts.phases);
  const actual=(await pool.query('SELECT id,title,status,priority,auto_start,phase_id FROM tasks WHERE id=ANY($1::uuid[])',[Object.values(created.tasks)])).rows;
  expect(preview.plan.tasks.map((task:any)=>actual.find((row:any)=>row.id===created.tasks[task.key]))).toEqual(preview.plan.tasks.map((task:any)=>({id:created.tasks[task.key],title:task.title,status:task.status??'todo',priority:task.priority??'normal',auto_start:false,phase_id:created.phases[task.phaseKey]})));
  const edges=(await pool.query('SELECT task_id,depends_on_task_id FROM task_dependencies WHERE task_id=ANY($1::uuid[])',[Object.values(created.tasks)])).rows;
  expect(edges).toHaveLength(preview.plan.dependencies.length);expect(edges).toEqual(expect.arrayContaining(preview.plan.dependencies.map((edge:any)=>({task_id:created.tasks[edge.task],depends_on_task_id:created.tasks[edge.dependsOn]}))));
 });
 test('D-19 review is immutable, independent publication required, retirement blocks new work but permits committed replay',async()=>{
  const doc=document();const id=await draft(doc);const route=`/blueprints/${id}/versions/1`;
  expect(await call(reviewer,'POST',route+'/publish',{})).toMatchObject({status:409,body:{code:'BLUEPRINT_VERSION_STATE',error:'Required version state: review'}});
  expect(await call(reviewer,'POST',route+'/retire',{})).toMatchObject({status:409,body:{error:'Required version state: published'}});
  ok(await call(author,'POST',route+'/submit',{}));expect((await call(reviewer,'POST',route+'/retire',{})).status).toBe(409);
  const changed={...doc,tasks:doc.tasks.map((task:any,i:number)=>i===0?{...task,title:'Unreviewed changed title'}:task)};
  const refusedEdit=await call(author,'PATCH',route,changed);
  expect((await pool.query('SELECT document FROM blueprint_versions WHERE blueprint_id=$1 AND version=1',[id])).rows[0].document).toEqual(doc);
  expect(refusedEdit.status).toBe(409);
  expect((await call(author,'POST',route+'/publish',{})).status).toBe(403);ok(await call(author,'POST',route+'/withdraw',{}));ok(await call(author,'PATCH',route,doc));ok(await call(author,'POST',route+'/submit',{}));
  expect((await call(reviewer,'POST',route+'/reject',{})).status).toBe(422);ok(await call(reviewer,'POST',route+'/reject',{note:'Review changes required'}));
  expect(ok(await call(author,'GET',`/blueprints/${id}/versions`)).versions).toEqual([expect.objectContaining({version:1,status:'draft',status_note:'Review changes required'})]);
  ok(await call(author,'PATCH',route,doc));ok(await call(author,'POST',route+'/submit',{}));ok(await call(reviewer,'POST',route+'/publish',{}));
  const key=tag();const created=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key),201);ok(await call(reviewer,'POST',route+'/retire',{}));
  expect((await call(reviewer,'POST',route+'/retire',{})).status).toBe(409);
  expect(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key)).toEqual({status:201,body:created,text:expect.any(String)});expect(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),tag())).toMatchObject({status:409,body:{code:'BLUEPRINT_NOT_PUBLISHED'}});
 });
 test('D-4 fifth of ten lacks authority and no canonical create is invoked',async()=>{
  const doc=document(true);doc.phases=[];doc.dependencies=[];doc.reports=[];
  doc.parameters.push({key:'steward',label:'Steward',promptText:'Who stewards the fifth task?',type:'principal-ref',required:true});
  doc.tasks=Array.from({length:10},(_,i)=>({key:'t'+String(i+1).padStart(2,'0'),title:'Task '+(i+1),...(i===4?{roles:{shepherd:'{{steward}}'}}:{})}));
  const id=await publish(doc);const project=await target();const limited=await narrow(['blueprints:use','projects:write','tasks:write','principals:read']);const steward=await narrow(['tasks:read']);
  await grant(limited,'blueprint',id,['use']);await grant(limited,'project',project,['read','write']);const body=request(project,{steward:steward.id});
  const preview=ok(await call(limited,'POST',`/blueprints/${id}/instantiations/preview`,body));
  expect(preview.plan.tasks.map((task:any)=>task.key)).toEqual(Array.from({length:10},(_,i)=>'t'+String(i+1).padStart(2,'0')));
  expect(preview.plan.authority.filter((item:any)=>!item.allowed)).toEqual([expect.objectContaining({operation:'task.roles',localKey:'t05'})]);
  const before=await population();const spies=writes();const refusal=await call(limited,'POST',`/blueprints/${id}/instantiations`,body,tag());
  expect(refusal).toMatchObject({status:403,body:{code:'BLUEPRINT_AUTHORITY_REQUIRED',field:'t05'}});expect(await population()).toEqual(before);
  expect((await pool.query("SELECT outcome,metadata FROM audit_events WHERE resource_id=$1 AND action='blueprint.instantiate_refused' ORDER BY occurred_at DESC LIMIT 1",[id])).rows[0]).toEqual({outcome:'denied',metadata:{reason:'missing-authority',createdIds:[]}});
  // Deliberately last: a per-object authority mutant rolls rows back, but
  // reaches four canonical creates before the fifth Task is refused.
  for(const spy of spies)expect(spy).not.toHaveBeenCalled();
 });
 test('D-4/D-20 use-only preview diagnoses missing authority and refused creation invokes no writer',async()=>{
  const doc=document(true);const id=await publish(doc);const project=await target();const limited=await narrow(['blueprints:use','projects:write']);await grant(limited,'blueprint',id,['use']);await grant(limited,'project',project,['read','write']);
  const spies=writes();const before=await population();const preview=ok(await call(limited,'POST',`/blueprints/${id}/instantiations/preview`,request(project)));
  expect(preview.plan.authority).toEqual(expect.arrayContaining([expect.objectContaining({operation:'task.create',scope:'tasks:write',allowed:false})]));
  const denied=await call(limited,'POST',`/blueprints/${id}/instantiations`,request(project),tag());expect(denied.status).toBe(403);const audit=(await pool.query("SELECT actor_principal_id,outcome,metadata FROM audit_events WHERE resource_id=$1 AND action='blueprint.instantiate_refused' ORDER BY occurred_at DESC LIMIT 1",[id])).rows[0];expect(audit).toEqual({actor_principal_id:limited.id,outcome:'denied',metadata:{reason:'missing-authority',createdIds:[]}});for(const spy of spies)expect(spy).not.toHaveBeenCalled();expect(await population()).toEqual(before);
  const list=ok(await call(limited,'GET','/blueprints'));expect(list.blueprints.some((row:any)=>row.id===id)).toBe(true);ok(await call(limited,'GET',`/blueprints/${id}`));
  expect((await call(limited,'GET',`/blueprints/${id}/versions`)).status).toBe(403);expect((await call(limited,'GET',`/blueprints/${id}/instantiations`)).status).toBe(403);
 });
 test('D-11 existing target archive precedes retry; D-17 nonroot committed replay survives lost Task scope but not target concealment',async()=>{
  const doc=document(true);const id=await publish(doc);const project=await target();const limited=await narrow(['blueprints:use','projects:write','phases:write','tasks:write','reports:write']);await grant(limited,'blueprint',id,['use']);await grant(limited,'project',project,['read','write']);
  const key=tag();const body=request(project);const created=ok(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key),201);
  // Revocation in the parent expression constrains the existing credential,
  // without minting another caller or changing the key's identity.
  await pool.query("UPDATE principals SET own_expression=$2::jsonb WHERE id=$1",[limited.id,JSON.stringify({scopes:['blueprints:use','projects:write','phases:write','reports:write'],objects:'parent'})]);
  expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toEqual({status:201,body:created,text:expect.any(String)});
  const freshDenied=await call(limited,'POST',`/blueprints/${id}/instantiations`,body,tag());expect(freshDenied.status).toBe(403);expect(freshDenied.body.error).toContain('tasks:write');
  await pool.query("DELETE FROM grants WHERE resource_type='project' AND resource_id=$1 AND grantee_id=ANY($2::uuid[])",[project,[limited.id,limited.accountId]]);
  expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toMatchObject({status:404,body:{code:'PROJECT_NOT_FOUND'}});await grant(limited,'project',project,['read']);
  expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toEqual({status:201,body:created,text:expect.any(String)});
  await pool.query("UPDATE projects SET status='archived' WHERE id=$1",[project]);expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toMatchObject({status:409,body:{code:'PROJECT_ARCHIVED'}});
 });
 test('D-22 runtime secret rejection is identical on preview/create and leaves every work/ledger population unchanged',async()=>{
  const doc=document();const id=await publish(doc);const before=await population();const secret='rh_live_abcdefghijklmnopqrstuvwxyz';
  const preview=await call(user,'POST',`/blueprints/${id}/instantiations/preview`,request(undefined,{name:secret}));const create=await call(user,'POST',`/blueprints/${id}/instantiations`,request(undefined,{name:secret}),tag());
  expect(preview.status).toBe(422);expect(create.status).toBe(422);expect(preview.body).toEqual(create.body);expect(preview.text).not.toContain(secret);expect(create.text).not.toContain(secret);expect(await population()).toEqual(before);
 });
 test('D-23 raw unused value is available only to original caller/root; unrelated visible reader gets type and digest',async()=>{
  const doc=document(true);const id=await publish(doc);const project=await target();const raw='unused-personal-'+tag();const body=request(project,{unused:raw});const created=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,body,tag()),201);
  const outsider=await narrow(['blueprints:read']);await grant(outsider,'blueprint',id,['read']);await grant(outsider,'project',project,['read']);
  const owner=ok(await call(user,'GET',`/instantiations/${created.instantiationId}`)).instantiation;expect(owner.parameter_values.unused).toBe(raw);
  const answer=await call(outsider,'GET',`/instantiations/${created.instantiationId}`);const redacted=ok(answer).instantiation;expect(redacted.parameter_values).toBeNull();expect(answer.text).not.toContain(raw);expect(redacted.parameter_projection.unused).toEqual({type:'string',sha256:blueprintDigest(raw)});
  expect(JSON.stringify({...redacted,positiveControl:raw})).toContain(raw);
 });
 test('atomic rollback includes canonical objects, history and audit when a later Report writer fails',async()=>{
  const doc=document();const id=await publish(doc);const before=await population();
  const auditBefore=Number((await pool.query('SELECT count(*) AS n FROM audit_events')).rows[0].n);
  const historyBefore=Number((await pool.query('SELECT count(*) AS n FROM task_history')).rows[0].n);
  const logs=jest.spyOn(console,'log').mockImplementation(()=>undefined);
  const feedBefore=Number((await pool.query('SELECT count(*) AS n FROM feed_events')).rows[0].n);
  const original=reportManager.create.bind(reportManager);jest.spyOn(reportManager,'create').mockImplementation(async(...args:any[])=>{await original(...args);throw new Error('Injected late canonical failure')});
  const result=await call(user,'POST',`/blueprints/${id}/instantiations`,request(),tag());expect(result.status).toBe(503);expect(await population()).toEqual(before);
  expect(Number((await pool.query('SELECT count(*) AS n FROM audit_events')).rows[0].n)).toBe(auditBefore);
  expect(Number((await pool.query('SELECT count(*) AS n FROM task_history')).rows[0].n)).toBe(historyBefore);
  expect(Number((await pool.query('SELECT count(*) AS n FROM feed_events')).rows[0].n)).toBe(feedBefore);
  expect(logs.mock.calls.some(args=>/Created report|Added dependency|Created task/.test(String(args[0])))).toBe(false);
 });
 test('D-12 import preserves an exported v3 snapshot, changes only explicit key rename, stays draft and next authored version is4',async()=>{
  const doc=document();const id=await publish(doc);const originalKey=tag();
  const original=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),originalKey),201);
  const originalTasks=(await pool.query('SELECT * FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id',[Object.values(original.tasks)])).rows;
  for(const version of [2,3]){const next=JSON.parse(JSON.stringify(doc));next.blueprint.version=version;next.tasks[0].title='Revised version '+version;next.tasks.push({key:'additional',title:'Additional work'});ok(await call(author,'POST',`/blueprints/${id}/versions`,next),201)}
  ok(await call(author,'POST',`/blueprints/${id}/versions/3/submit`,{}));ok(await call(reviewer,'POST',`/blueprints/${id}/versions/3/publish`,{}));
  const exported=ok(await call(author,'GET',`/blueprints/${id}/versions/3/export`));expect(exported.blueprint.version).toBe(3);
  const versions=ok(await call(author,'GET',`/blueprints/${id}/versions`)).versions;expect(versions.find((row:any)=>row.version===1)).toEqual(expect.objectContaining({status:'retired',status_note:'superseded by version 3',status_changed_at:expect.any(String)}));
  expect((await pool.query('SELECT * FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id',[Object.values(original.tasks)])).rows).toEqual(originalTasks);
  expect((await pool.query('SELECT count(*)::int AS n FROM tasks WHERE project_id=$1',[original.projectId])).rows[0].n).toBe(2);
  expect(ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),originalKey),201)).toEqual(original);
  const fresh=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(undefined,{name:'Fresh '+tag()}),tag()),201);expect(fresh.blueprint.version).toBe(3);expect(Object.keys(fresh.tasks)).toHaveLength(3);
  expect(ok(await call(user,'GET',`/tasks/${fresh.tasks.first}`)).task.title).toBe('Revised version 3');
  const publishAudit=(await pool.query("SELECT metadata FROM audit_events WHERE resource_id=$1 AND action='blueprint.publish' ORDER BY occurred_at DESC LIMIT 1",[id])).rows[0].metadata;expect(publishAudit.superseded_version).toBe(1);
  expect((await call(author,'POST','/blueprints/import',{document:exported})).body.code).toBe('BLUEPRINT_KEY_IN_USE');
  const importedRows:any[]=[];
  for(const rename of [`import-b-${tag()}`,`import-c-${tag()}`]){
   const imported=ok(await call(author,'POST','/blueprints/import',{document:exported,rename}),201).blueprint;expect(imported.version).toBe(3);expect(imported.status).toBe('draft');
   const read=ok(await call(author,'GET',`/blueprints/${imported.id}?version=3`)).blueprint;
   const stampedExpected={...exported,blueprint:{...exported.blueprint,key:rename,provenance:'imported'}};
   expect(stableBlueprintJson(read.document)).toBe(stableBlueprintJson(stampedExpected));
   expect(read.identitySha256).toBe(blueprintDigests(stampedExpected).identitySha256);expect(read.contentSha256).toBe(blueprintDigests(stampedExpected).contentSha256);expect(read.contentSha256).not.toBe(blueprintDigests(exported).contentSha256);
   expect((await call(user,'POST',`/blueprints/${imported.id}/instantiations`,request(),tag())).body.code).toBe('BLUEPRINT_NOT_PUBLISHED');
   const fourth={...read.document,blueprint:{...read.document.blueprint,version:4}};ok(await call(author,'POST',`/blueprints/${imported.id}/versions`,fourth),201);
   expect(ok(await call(author,'GET',`/blueprints/${imported.id}/versions`)).versions.map((version:any)=>version.version)).toEqual([4,3]);importedRows.push(read);
  }
  expect(importedRows[0].contentSha256).not.toBe(importedRows[1].contentSha256);
  const ordinary={...exported,blueprint:{...exported.blueprint,key:`ordinary-${tag()}`}};expect((await call(author,'POST','/blueprints',ordinary)).status).toBe(422);
 });
 test('D-19 supersession retires v1 atomically and only v2 accepts fresh work',async()=>{
  const doc=document();const id=await publish(doc);const key=tag();const old=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key),201);
  const second={...doc,blueprint:{...doc.blueprint,version:2},tasks:doc.tasks.map((task:any,i:number)=>i===0?{...task,title:'Version two only'}:task)};
  ok(await call(author,'POST',`/blueprints/${id}/versions`,second),201);ok(await call(author,'POST',`/blueprints/${id}/versions/2/submit`,{}));ok(await call(reviewer,'POST',`/blueprints/${id}/versions/2/publish`,{}));
  const state=(await pool.query('SELECT b.published_version_id,v.id,v.version,v.status,v.status_note,v.status_changed_at FROM blueprints b JOIN blueprint_versions v ON v.blueprint_id=b.id WHERE b.id=$1 ORDER BY v.version',[id])).rows;
  expect(state.map((row:any)=>({version:row.version,status:row.status,status_note:row.status_note}))).toEqual([{version:1,status:'retired',status_note:'superseded by version 2'},{version:2,status:'published',status_note:null}]);
  expect(state[0].status_changed_at).toBeInstanceOf(Date);expect(state.map((row:any)=>row.published_version_id)).toEqual([state[1].id,state[1].id]);
  expect((await pool.query("SELECT metadata FROM audit_events WHERE resource_id=$1 AND action='blueprint.publish' ORDER BY occurred_at DESC LIMIT 1",[id])).rows[0].metadata).toMatchObject({version:2,superseded_version:1,status:'published'});
  const fresh=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(undefined,{name:'Fresh '+tag()}),tag()),201);
  expect(fresh.blueprint.version).toBe(2);expect((await pool.query('SELECT blueprint_version,title FROM tasks WHERE id=$1',[fresh.tasks.first])).rows[0]).toEqual({blueprint_version:2,title:'Version two only'});
  expect((await pool.query('SELECT blueprint_version FROM projects WHERE id=$1',[fresh.projectId])).rows[0].blueprint_version).toBe(2);
  const {BlueprintInstantiationService}=require('../services/BlueprintInstantiationService');const seam=new BlueprintInstantiationService({bodyConfiguration:jsonBodyOptions},()=>({}));
  try{seam.requirePublished(state[0]);throw new Error('Retired row was accepted at the creation service seam')}catch(error){expect(error).toMatchObject({status:409,code:'BLUEPRINT_NOT_PUBLISHED'})}
  expect(ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key),201)).toEqual(old);
 });
 test('D-19 supersession rolls back the pointer and both statuses when predecessor retirement fails',async()=>{
  const doc=document();const id=await publish(doc);const second={...doc,blueprint:{...doc.blueprint,version:2}};
  ok(await call(author,'POST',`/blueprints/${id}/versions`,second),201);ok(await call(author,'POST',`/blueprints/${id}/versions/2/submit`,{}));
  const before=(await pool.query('SELECT published_version_id FROM blueprints WHERE id=$1',[id])).rows[0].published_version_id;
  const connect=pool.connect.bind(pool);
  jest.spyOn(pool,'connect').mockImplementation((...args:any[])=>{
   if(args.length)return connect(...args);
   return connect().then((client:any)=>{const query=client.query;const release=client.release;
    client.query=function(...queryArgs:any[]){if(typeof queryArgs[0]==='string'&&queryArgs[0].includes("UPDATE blueprint_versions SET status='retired'"))return Promise.reject(new Error('Injected predecessor retirement failure'));return query.apply(client,queryArgs)};
    client.release=function(...releaseArgs:any[]){client.query=query;client.release=release;return release.apply(client,releaseArgs)};return client;
   });
  });
  expect((await call(reviewer,'POST',`/blueprints/${id}/versions/2/publish`,{})).status).toBe(503);
  expect((await pool.query('SELECT published_version_id FROM blueprints WHERE id=$1',[id])).rows[0].published_version_id).toBe(before);
  expect((await pool.query('SELECT version,status FROM blueprint_versions WHERE blueprint_id=$1 ORDER BY version',[id])).rows).toEqual([{version:1,status:'published'},{version:2,status:'review'}]);
 });
 test('D-13 a published cap-sized plan refuses after live limits tighten, while its committed retry still converges',async()=>{
  const doc=document();doc.tasks=Array.from({length:100},(_,index)=>({key:'work-'+index,title:'Work '+index}));doc.dependencies=[];doc.reports=[];
  const id=await publish(doc);const key=tag();const created=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key),201);expect(Object.keys(created.tasks)).toHaveLength(100);
  const previous=blueprintLimits.tasks;blueprintLimits.tasks=99;
  try{const spies=writes();const before=await population();const refused=await call(user,'POST',`/blueprints/${id}/instantiations`,request(undefined,{name:'Tightened '+tag()}),tag());expect(refused.status).toBe(422);expect(refused.body.field).toBe('tasks');for(const spy of spies)expect(spy).not.toHaveBeenCalled();expect(await population()).toEqual(before);expect(ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),key),201)).toEqual(created)}finally{blueprintLimits.tasks=previous}
 });
 test('D-17 new-root replay loses concealment even though its caller can still read their created Task, then restores without Task write',async()=>{
  const doc=document();const id=await publish(doc);const sponsor=await account('user');
  const cid=(await pool.query("INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression,role) VALUES('service',$1,$1,'active',$2,'Blueprint connector fixture',$3::jsonb,'user') RETURNING id",[`blueprint-connector-${tag()}`,sponsor.id,JSON.stringify({scopes:'parent',objects:'parent'})])).rows[0].id;
  const ckey=await principalService.issueCredential({principalId:cid,scopes:['blueprints:use','projects:write','phases:write','tasks:write','tasks:read','reports:write'],transport:'any'},{principalId:author.id,handle:'blueprint-live',authMethod:'system'});
  const limited:Caller={id:cid,accountId:sponsor.id,headers:{Authorization:`Bearer ${ckey.fullKey}`}};
  await grant(limited,'blueprint',id,['use']);await grant(limited,'project',null,['read']);
  const key=tag();const body=request();const created=ok(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key),201);
  await pool.query("DELETE FROM grants WHERE resource_type='project' AND grantee_id=ANY($1::uuid[])",[[limited.id,limited.accountId]]);await pool.query('UPDATE projects SET owner_principal_id=$2 WHERE id=$1',[created.projectId,author.id]);
  expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toMatchObject({status:404,body:{code:'PROJECT_NOT_FOUND'}});ok(await call(limited,'GET',`/tasks/${created.tasks.first}`));
  // Owner ruling E679 / E744: the sponsor Account's creator row went with the revocation, and neither the read nor the replay wrote it back.
  expect((await pool.query("SELECT id FROM grants WHERE resource_type='project' AND resource_id=$1",[created.projectId])).rows).toEqual([]);
  expect((await pool.query("SELECT metadata->>'verb' AS verb,metadata->>'grantId' AS grant FROM audit_events WHERE resource_type='project' AND resource_id=$1 AND action='project.creator_access' ORDER BY 1",[created.projectId])).rows.map((row:any)=>[row.verb,row.grant===null])).toEqual([['read',true],['write',false]]);
  await grant(limited,'project',created.projectId,['read']);await pool.query('UPDATE principals SET own_expression=$2::jsonb WHERE id=$1',[limited.id,JSON.stringify({scopes:['blueprints:use'],objects:'parent'})]);
  expect(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key)).toEqual({status:201,body:created,text:expect.any(String)});
 });
 test('D-23 nonroot author and a separate root read raw unused/bound values; another visible reader receives neither literal',async()=>{
  const doc=document(true);doc.parameters.push({key:'verifier',label:'Verifier',promptText:'Who verifies?',type:'principal-ref',required:true});doc.tasks[1].roles={verifier:'{{verifier}}'};
  const id=await publish(doc);const project=await target();await pool.query('UPDATE projects SET default_verifier_principal_id=$2 WHERE id=$1',[project,reviewer.id]);const limited=await narrow(['blueprints:use','blueprints:read','projects:write','phases:write','tasks:write','reports:write','principals:read']);await grant(limited,'blueprint',id,['use','read']);await grant(limited,'project',project,['read','write']);
  const raw='Unused '+tag();const created=ok(await call(limited,'POST',`/blueprints/${id}/instantiations`,request(project,{unused:raw,verifier:reviewer.id}),tag()),201);
  const read=async(who:Caller)=>ok(await call(who,'GET',`/instantiations/${created.instantiationId}`)).instantiation;
  for(const who of [limited,author]){const ledger=await read(who);expect(ledger.parameter_values.unused).toBe(raw);expect(ledger.parameter_values.verifier).toBe(reviewer.id)}
  const other=await narrow(['blueprints:read']);await grant(other,'blueprint',id,['read']);await grant(other,'project',project,['read']);const hidden=await read(other);
  expect(JSON.stringify(hidden)).not.toContain(raw);expect(JSON.stringify(hidden)).not.toContain(reviewer.id);expect(hidden.parameter_projection.verifier).toEqual({type:'principal-ref',sha256:blueprintDigest(reviewer.id)});
  expect(JSON.stringify({...hidden,positiveControl:[raw,reviewer.id]})).toContain(raw);expect(JSON.stringify({...hidden,positiveControl:[raw,reviewer.id]})).toContain(reviewer.id);
 });
 test('D-15/D-20 real REST, executable CLI and registered MCP share use-only plans, complete receipts and refusal behavior',async()=>{
  const doc=document(true);const id=await publish(doc);const project=await target();
  const limited=await narrow(['blueprints:use','projects:write','phases:write','tasks:write','reports:write']);await grant(limited,'blueprint',id,['use']);await grant(limited,'project',project,['read','write']);
  // A second use-granted Blueprint, so the MCP page boundary below cuts a real two-row list.
  const sibling=await publish(document());await grant(limited,'blueprint',sibling,['use']);
  const body=request(project);const before=await population();
  const restGet=ok(await call(limited,'GET',`/blueprints/${id}`));const cliGet=await cli(limited,['get',id]);expect(cliGet.code).toBe(0);expect(cliGet.body).toEqual(restGet);expect(await mcp(limited,'get',{blueprintId:id})).toEqual(restGet);
  // List parity (docs/api.md "Listing Blueprints", docs/mcp.md "Conventions"): REST and the CLI answer the caller's whole
  // visible list, byte-for-byte the same. MCP pages THAT list like every other MCP list: the REST envelope with `blueprints`
  // cut to the requested page of the REST rows, in REST order, plus an additive `pagination` (default limit 20).
  const restList=ok(await call(limited,'GET','/blueprints'));expect((await cli(limited,['list'])).body).toEqual(restList);
  expect(restList.blueprints.map((row:any)=>row.id).sort()).toEqual([id,sibling].sort());const [first,second]=restList.blueprints;
  const restPaged=await call(limited,'GET','/blueprints?limit=1');expect({status:restPaged.status,code:restPaged.body.code}).toEqual({status:422,code:'BLUEPRINT_INPUT_INVALID'});
  expect(await mcp(limited,'list')).toEqual({...restList,blueprints:[first,second],pagination:{limit:20,offset:0,total:2,returned:2,hasMore:false}});
  expect(await mcp(limited,'list',{limit:1})).toEqual({...restList,blueprints:[first],pagination:{limit:1,offset:0,total:2,returned:1,hasMore:true}});
  expect(await mcp(limited,'list',{limit:1,offset:1})).toEqual({...restList,blueprints:[second],pagination:{limit:1,offset:1,total:2,returned:1,hasMore:false}});
  expect(await mcp(limited,'list',{offset:2})).toEqual({...restList,blueprints:[],pagination:{limit:20,offset:2,total:2,returned:0,hasMore:false}});
  const preview=ok(await call(limited,'POST',`/blueprints/${id}/instantiations/preview`,body));const cliPreview=await cli(limited,['preview',id,'--project',project]);expect(cliPreview.code).toBe(0);expect(cliPreview.body).toEqual(preview);expect(await mcp(limited,'preview',{blueprintId:id,...body})).toEqual(preview);expect(await population()).toEqual(before);
  const key=tag();const receipt=ok(await call(limited,'POST',`/blueprints/${id}/instantiations`,body,key),201);const after=await population();
  const cliReplay=await cli(limited,['instantiate',id,'--project',project,'--idempotency-key',key]);expect(cliReplay.code).toBe(0);expect(cliReplay.body).toEqual(receipt);expect(cliReplay.stderr).toContain('Idempotency-Key: '+key);expect(await mcp(limited,'instantiate',{blueprintId:id,...body,idempotencyKey:key})).toEqual(receipt);expect(await population()).toEqual(after);
  const cliFresh=await cli(limited,['instantiate',id,'--project',project,'--idempotency-key',tag()]);expect(cliFresh.code).toBe(0);const afterCli=await population();
  const mcpFresh=await mcp(limited,'instantiate',{blueprintId:id,...body,idempotencyKey:tag()});const afterMcp=await population();
  const difference=(next:Record<string,any>,prior:Record<string,any>)=>Object.fromEntries(Object.keys(next).map(name=>[name,next[name]-prior[name]]));
  // AZ-A10 clause 1(d): the creating Connector is stamped shepherd of each created Task in the create transaction and holds
  // exactly one shepherd role row (read on that Task). Card f3322b25 (E767, W7): each Blueprint Report now has its live
  // report rows, and the link's access-vehicle recompute gives the Task role holder read on it (one role row per Report,
  // the class R read of section 3). Those rows are the whole Grant delta: no creator or Project Grant.
  // Task Role Model v1.4 (E977): creator is NOT stamped Shepherd and Project creator grants none -> 0 task role grants created.
  const expectedDelta={projects:0,phases:preview.plan.counts.phases,tasks:preview.plan.counts.tasks,subtasks:preview.plan.counts.subtasks,task_dependencies:preview.plan.counts.dependencies,reports:preview.plan.counts.reports,blueprint_instantiations:1,blueprint_instantiation_requests:1,grants:0};
  expect([difference(after,before),difference(afterCli,after),difference(afterMcp,afterCli)]).toEqual([expectedDelta,expectedDelta,expectedDelta]);
  const shepherdRows=async(value:any)=>(await pool.query("SELECT g.resource_id FROM grants g WHERE g.grantee_type='principal' AND g.grantee_id=$1 AND g.resource_type='task' AND g.verb='read' AND g.provenance='assignment:grant' AND g.resource_id=ANY($2::uuid[]) AND EXISTS(SELECT 1 FROM access_vehicle_links l WHERE l.target_kind='grant' AND l.target_id=g.id AND l.vehicle_kind='role' AND l.role='shepherd' AND l.task_id=g.resource_id) ORDER BY g.resource_id",[limited.id,Object.values(value.tasks)])).rows.map((row:any)=>row.resource_id);
  for(const value of [receipt,cliFresh.body,mcpFresh])expect(await shepherdRows(value)).toEqual([]);
  expect(new Set([receipt,cliFresh.body,mcpFresh].map(value=>value.instantiationId)).size).toBe(3);
  for(const value of [receipt,cliFresh.body,mcpFresh]){expect(Object.keys(value.tasks)).toEqual(preview.plan.tasks.map((task:any)=>task.key));expect(value.blueprint).toEqual(receipt.blueprint)}
  expect(new Set([receipt,cliFresh.body,mcpFresh].flatMap(value=>Object.values(value.tasks))).size).toBe(3*preview.plan.counts.tasks);

  await pool.query('UPDATE principals SET own_expression=$2::jsonb WHERE id=$1',[limited.id,JSON.stringify({scopes:['blueprints:use','projects:write'],objects:'parent'})]);
  const denied=await call(limited,'POST',`/blueprints/${id}/instantiations`,body,tag());expect(denied.status).toBe(403);const cliDenied=await cli(limited,['instantiate',id,'--project',project,'--idempotency-key',tag()]);expect(cliDenied.code).toBe(1);expect(cliDenied.stderr).toContain(denied.body.code);await expect(mcp(limited,'instantiate',{blueprintId:id,...body,idempotencyKey:tag()})).rejects.toThrow(denied.body.code);expect(await population()).toEqual(afterMcp);
  const draftDoc=document();const draftId=await draft(draftDoc);await grant(limited,'blueprint',draftId,['use']);expect((await call(limited,'GET',`/blueprints/${draftId}?version=1`)).status).toBe(404);expect((await cli(limited,['get',draftId,'--version','1'])).code).toBe(1);await expect(mcp(limited,'get',{blueprintId:draftId,version:1})).rejects.toThrow();
  expect((await call(limited,'GET',`/blueprints/${id}/versions/1/export`)).status).toBe(403);expect((await cli(limited,['export',id,'--version','1'])).code).toBe(1);
 });
 test('D-26 executable CLI lifecycle registration drives actual draft/review/publication/retirement rows and immutable review',async()=>{
  const writer=await narrow(['blueprints:read','blueprints:write','blueprints:admin'],'operator');const independent=await narrow(['blueprints:read','blueprints:write','blueprints:admin'],'operator');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'blueprint-cli-live-'));const file=path.join(directory,'document.json');const doc=document();fs.writeFileSync(file,JSON.stringify(doc));
  try{
   const created=await cli(writer,['create','--file',file]);expect(created.code).toBe(0);const id=created.body.blueprint.id;await grant(writer,'blueprint',id,['read','write','admin']);await grant(independent,'blueprint',id,['read','write','admin']);
   const status=async()=> (await pool.query('SELECT status FROM blueprint_versions WHERE blueprint_id=$1 AND version=1',[id])).rows[0].status;
   const draftPublish=await cli(independent,['publish',id,'--version','1']);expect(draftPublish.code).toBe(1);expect(draftPublish.stderr).toContain('BLUEPRINT_VERSION_STATE');
   expect((await cli(writer,['submit',id,'--version','1'])).code).toBe(0);expect(await status()).toBe('review');
   expect((await call(writer,'PATCH',`/blueprints/${id}/versions/1`,doc)).status).toBe(409);
   expect((await cli(writer,['withdraw',id,'--version','1'])).code).toBe(0);expect(await status()).toBe('draft');
   const withdrawnEdit={...doc,blueprint:{...doc.blueprint,summary:'Edited after CLI withdrawal'}};expect((await call(writer,'PATCH',`/blueprints/${id}/versions/1`,withdrawnEdit)).status).toBe(200);
   expect((await cli(writer,['submit',id,'--version','1'])).code).toBe(0);const missingNote=await cli(independent,['reject',id,'--version','1']);expect(missingNote.code).toBe(2);expect(missingNote.stderr).toContain('--note');expect(await status()).toBe('review');const rejected=await cli(independent,['reject',id,'--version','1','--note','Please revise']);expect({code:rejected.code,...(rejected.code===0?{}:{stderr:rejected.stderr})}).toEqual({code:0});expect(await status()).toBe('draft');
   const history=await cli(writer,['get',id,'--version','1']);expect(history.code).toBe(0);expect(history.body.blueprint.statusNote).toBe('Please revise');
   const rejectedEdit={...doc,blueprint:{...doc.blueprint,summary:'Edited after CLI rejection'}};expect((await call(writer,'PATCH',`/blueprints/${id}/versions/1`,rejectedEdit)).status).toBe(200);
   expect((await cli(writer,['submit',id,'--version','1'])).code).toBe(0);expect((await cli(writer,['publish',id,'--version','1'])).code).toBe(1);expect((await cli(independent,['publish',id,'--version','1'])).code).toBe(0);expect(await status()).toBe('published');
   expect((await cli(independent,['retire',id,'--version','1'])).code).toBe(0);expect(await status()).toBe('retired');
  }finally{fs.rmSync(directory,{recursive:true,force:true})}
 });

 test('D-21 bound Principal is written only to its typed slot, absent from every created user-text column',async()=>{
  const disallowedDoc=document();disallowedDoc.parameters.push({key:'verifier',label:'Verifier',promptText:'Who verifies?',type:'principal-ref',required:true});disallowedDoc.tasks[1].roles={verifier:'{{verifier}}'};
  const disallowedId=await publish(disallowedDoc);const refused=await call(user,'POST',`/blueprints/${disallowedId}/instantiations`,request(undefined,{verifier:reviewer.id}),tag());
  expect(refused).toMatchObject({status:422,body:{code:'VERIFIER_NOT_ALLOWED'}});
  const existingId=await target();await pool.query('UPDATE projects SET default_verifier_principal_id=$2 WHERE id=$1',[existingId,reviewer.id]);
  const doc=document(true);doc.parameters.push({key:'verifier',label:'Verifier',promptText:'Who verifies?',type:'principal-ref',required:true});doc.tasks[1].roles={verifier:'{{verifier}}'};
  const id=await publish(doc);const created=ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(existingId,{verifier:reviewer.id}),tag()),201);
  expect((await pool.query('SELECT verifier_principal_id FROM tasks WHERE id=$1',[created.tasks.second])).rows[0].verifier_principal_id).toBe(reviewer.id);
  const textRows=[
   ...(await pool.query('SELECT name,description,goal FROM projects WHERE id=$1',[created.projectId])).rows,
   ...(await pool.query('SELECT name,goal FROM phases WHERE id=ANY($1::uuid[])',[Object.values(created.phases)])).rows,
   ...(await pool.query('SELECT title,description,definition_of_done,constraints,notes,tags FROM tasks WHERE id=ANY($1::uuid[])',[Object.values(created.tasks)])).rows,
   ...(await pool.query('SELECT title,note FROM subtasks WHERE task_id=ANY($1::uuid[])',[Object.values(created.tasks)])).rows,
   ...(await pool.query('SELECT title,summary,content,tags FROM reports WHERE id=ANY($1::uuid[])',[Object.values(created.reports)])).rows,
  ];expect(textRows).toHaveLength(6);expect(JSON.stringify(textRows)).not.toContain(reviewer.id);
  const before=textRows[2].title;expect(before).toBeDefined();textRows[2].title=reviewer.id;expect(JSON.stringify(textRows)).toContain(reviewer.id);
 });
 test('D-22 refused runtime value reaches no hash, substitution, writer, ledger, audit or log sink; actual regex screen precedes all',async()=>{
  const doc=document();const id=await publish(doc);const secret='rh_live_'+tag()+tag();const documentModule=require('../utils/blueprintDocument');const planModule=require('../services/BlueprintPlanService');
  const order:string[]=[];const realTest=RegExp.prototype.test;const screen=jest.spyOn(RegExp.prototype,'test').mockImplementation(function(this:RegExp,value:string){const result=realTest.call(this,value);if(value===secret&&this.source.includes('PRIVATE KEY')&&this.source.includes('AKIA'))order.push('screen');return result});
  const hash=jest.spyOn(planModule,'blueprintRequestHash');const substitution=jest.spyOn(documentModule,'substituteBlueprint');const canonical=writes();const logs=[jest.spyOn(console,'log').mockImplementation(()=>undefined),jest.spyOn(console,'error').mockImplementation(()=>undefined),jest.spyOn(console,'warn').mockImplementation(()=>undefined)];
  const before=await population();
  for(const suffix of ['/preview','']){const answer=await call(user,'POST',`/blueprints/${id}/instantiations${suffix}`,request(undefined,{name:secret}),suffix?undefined:tag());expect(answer.status).toBe(422);expect(answer.text).not.toContain(secret)}
  expect(order).toEqual(['screen','screen']);expect(hash).not.toHaveBeenCalled();expect(substitution).not.toHaveBeenCalled();for(const writer of canonical)expect(writer).not.toHaveBeenCalled();expect(await population()).toEqual(before);
  for(const logger of logs)expect(JSON.stringify(logger.mock.calls)).not.toContain(secret);
  // Enumerate actual persisted sinks independently of the refusal response.
  for(const table of ['projects','phases','tasks','subtasks','task_references','reports','audit_events','task_history','feed_events','blueprint_instantiations','blueprint_instantiation_requests']){
   const rows=(await pool.query(`SELECT count(*)::int AS n FROM ${table} sink WHERE strpos(to_jsonb(sink)::text,$1)>0`,[secret])).rows;expect({table,n:rows[0].n}).toEqual({table,n:0});
  }
  const control=(await pool.query("SELECT strpos(jsonb_build_object('text',$1::text)::text,$1)>0 AS found",[secret])).rows[0];expect(control.found).toBe(true);screen.mockRestore();
 });

 test('canonical Project name conflict keeps its typed409 refusal and rolls back the entire attempted instantiation',async()=>{
  const doc=document();const id=await publish(doc);ok(await call(user,'POST',`/blueprints/${id}/instantiations`,request(),tag()),201);const before=await population();
  const refused=await call(user,'POST',`/blueprints/${id}/instantiations`,request(),tag());expect(refused.status).toBe(409);expect(refused.body).toMatchObject({code:'PROJECT_NAME_CONFLICT',field:'name'});expect(await population()).toEqual(before);
 });

});

describe('Phase capture owner contract', () => {
 async function source() {
   const projectId = await target();
   const phaseId = ok(await call(author,'POST','/phases',{projectId,name:'Delivery',goal:'A reusable outcome'}),201).phase.id;
   const task = ok(await call(author,'POST','/tasks',{project:projectId,phaseId,title:'Prepare work',description:'Describe the work',
     definitionOfDone:['Reviewed','Recorded'],constraints:['Use fixtures'],
     priority:'high',subtasks:[{text:'Inspect',status:'empty',completed:false}]}),201).task;
   ok(await call(author,'PATCH',`/tasks/${task.id}/success-criteria`,{successCriteria:['Proof passes']}));
   return {projectId,phaseId,task};
 }
 test('CAPTURE-1 preserves the plan through independent publication, export and renamed import', async () => {
   const sourceWork=await source();
   const receipt=ok(await call(author,'POST','/blueprints/capture',{phaseId:sourceWork.phaseId}),201).blueprint;
   expect(receipt).toMatchObject({version:1,status:'draft'});
   const doc=ok(await call(author,'GET',`/blueprints/${receipt.id}?version=1`)).blueprint.document;
   expect(doc.tasks[0]).toMatchObject({title:'Prepare work',priority:'high',definitionOfDone:['Reviewed','Recorded'],successCriteria:['Proof passes'],constraints:['Use fixtures'],subtasks:[{text:'Inspect'}]});
   expect(JSON.stringify(doc)).not.toContain(sourceWork.task.id);
   expect(JSON.stringify(doc)).not.toContain(sourceWork.phaseId);
   expect(doc.target.mode).toBe('new-project');
   const listed=ok(await call(author,'GET','/blueprints')).blueprints.find((row:any)=>row.id===receipt.id);
   expect(listed.target).toEqual({mode:'new-project',allowExisting:true});
   ok(await call(author,'POST',`/blueprints/${receipt.id}/versions/1/submit`,{}));
   expect((await call(author,'POST',`/blueprints/${receipt.id}/versions/1/publish`,{})).body.code).toBe('BLUEPRINT_SELF_REVIEW_REFUSED');
   ok(await call(reviewer,'POST',`/blueprints/${receipt.id}/versions/1/publish`,{}));
   const exported=ok(await call(author,'GET',`/blueprints/${receipt.id}/versions/1/export`));
   const imported=ok(await call(author,'POST','/blueprints/import',{document:exported,rename:'capture-import-'+tag()}),201).blueprint;
   const roundTrip=ok(await call(author,'GET',`/blueprints/${imported.id}?version=1`)).blueprint.document;
   expect(exported.blueprint.provenance).toBe('human-authored');
   expect(roundTrip.blueprint.provenance).toBe('imported');
   expect({...roundTrip,blueprint:{...roundTrip.blueprint,key:exported.blueprint.key,provenance:exported.blueprint.provenance}}).toEqual(exported);
   expect(imported.identitySha256).toBe(blueprintDigests(roundTrip).identitySha256);
 });
 test('CAPTURE-2 captured text placeholders resolve in ordinary parked Tasks', async () => {
   const sourceWork=await source();
   const receipt=ok(await call(author,'POST','/blueprints/capture',{phaseId:sourceWork.phaseId}),201).blueprint;
   const doc=ok(await call(author,'GET',`/blueprints/${receipt.id}?version=1`)).blueprint.document;
   doc.parameters.push({key:'outcome',type:'text',required:true,label:'Outcome',promptText:'What outcome?'});
   doc.tasks[0].successCriteria=['{{outcome}}'];
   ok(await call(author,'PATCH',`/blueprints/${receipt.id}/versions/1`,doc));
   ok(await call(author,'POST',`/blueprints/${receipt.id}/versions/1/submit`,{}));
   ok(await call(reviewer,'POST',`/blueprints/${receipt.id}/versions/1/publish`,{}));
   const created=ok(await call(author,'POST',`/blueprints/${receipt.id}/instantiations`,request(undefined,{outcome:'All checks pass',project_name:'Captured '+tag()}),tag()),201);
   const task=ok(await call(author,'GET',`/tasks/${created.tasks['task-1']}`)).task;
   expect(task.successCriteria).toEqual(['All checks pass']);expect(task.autoStart).toBe(false);expect(task.ownerPrincipalId).toBeFalsy();
 });
 test('CAPTURE-3 empty plans remain drafts and cannot enter review',async()=>{
   const doc=document();doc.tasks=[];doc.phases=[];doc.dependencies=[];doc.reports=[];
   const id=await draft(doc);
   expect(await call(author,'POST',`/blueprints/${id}/versions/1/submit`,{})).toMatchObject({status:422,body:{code:'BLUEPRINT_EMPTY_PLAN',field:'tasks'}});
   expect(ok(await call(author,'GET',`/blueprints/${id}?version=1`)).blueprint.status).toBe('draft');
 });
 test('CAPTURE-4 write scope cannot bypass the Project-read boundary',async()=>{
   const sourceWork=await source();const caller=await narrow(['blueprints:write','projects:read','phases:read','tasks:read']);
   const result=await call(caller,'POST','/blueprints/capture',{phaseId:sourceWork.phaseId});
   expect(result.status).toBe(404);
   expect(result.text).not.toContain('Prepare work');
 });
 test('CAPTURE-5 missing Blueprint write scope refuses capture',async()=>{
   const sourceWork=await source();const caller=await narrow(['projects:read','phases:read','tasks:read']);
   expect((await call(caller,'POST','/blueprints/capture',{phaseId:sourceWork.phaseId})).status).toBe(403);
 });
 test('CAPTURE-6 invalid input and missing principalId refuse cleanly without leaking internal errors',async()=>{
   const sourceWork=await source();
   const badPhase=await call(author,'POST','/blueprints/capture',{phaseId:['not-a-uuid'] as unknown as string});
   expect(badPhase).toMatchObject({status:422,body:{success:false,code:'BLUEPRINT_CAPTURE_INPUT_INVALID'}});
   const captureService = new (require('../services/BlueprintCaptureService').BlueprintCaptureService)(require('../routes/blueprints').blueprintRegistry);
   await expect(captureService.capture(
     { actor: { authenticated: true, principalId: null, role: 'user', scopes: ['blueprints:write'] }, audit: { principalId: null, handle: 'anon', authMethod: 'session' }, rootSession: false },
     { phaseId: sourceWork.phaseId },
   )).rejects.toMatchObject({ status: 403, code: 'PRINCIPAL_REQUIRED' });
 });
});


describe('BP-FIX server-stamped provenance, delegated ownership, and publish lineage', () => {
  async function delegatedTree() {
    const humanOwner = await account('admin');
    const otherHuman = await account('admin');
    const conn1Id = (await pool.query(
      "INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression,role) VALUES('service',$1,$1,'active',$2,'BP-FIX connector 1',$3::jsonb,'user') RETURNING id",
      [`bp-fix-c1-${tag()}`, humanOwner.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id;
    const conn2Id = (await pool.query(
      "INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,purpose,own_expression,role) VALUES('service',$1,$1,'active',$2,'BP-FIX connector 2',$3::jsonb,'user') RETURNING id",
      [`bp-fix-c2-${tag()}`, humanOwner.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id;
    const boundTaskId = (await pool.query("INSERT INTO tasks(title,status) VALUES('BP-FIX agent bound task','todo') RETURNING id")).rows[0].id;
    const agentId = (await pool.query(
      "INSERT INTO principals(kind,handle,display_name,status,parent_principal_id,bound_task_id,purpose,own_expression,role) VALUES('agent',$1,$1,'active',$2,$3,'BP-FIX agent',$4::jsonb,'user') RETURNING id",
      [`bp-fix-agent-${tag()}`, conn1Id, boundTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id;
    const legacyHumanId = (await pool.query(
      "INSERT INTO principals(kind,handle,display_name,status,role,legacy_identity) VALUES('human',$1,$1,'active','admin',true) RETURNING id",
      [`bp-fix-legacy-${tag()}`],
    )).rows[0].id;

    const c1Key = await principalService.issueCredential({ principalId: conn1Id, scopes: ['blueprints:read', 'blueprints:write', 'blueprints:admin'], transport: 'any' }, { principalId: humanOwner.id, handle: 'bp-fix', authMethod: 'system' });
    const c2Key = await principalService.issueCredential({ principalId: conn2Id, scopes: ['blueprints:read', 'blueprints:write', 'blueprints:admin'], transport: 'any' }, { principalId: humanOwner.id, handle: 'bp-fix', authMethod: 'system' });
    const agentKey = await principalService.issueCredential({ principalId: agentId, scopes: ['blueprints:read', 'blueprints:write'], transport: 'any' }, { principalId: humanOwner.id, handle: 'bp-fix', authMethod: 'system' });
    const legacySession = await loginSessionService.mint({ principalId: legacyHumanId });

    return {
      humanOwner,
      otherHuman,
      conn1: { id: conn1Id, accountId: humanOwner.id, headers: { Authorization: `Bearer ${c1Key.fullKey}` } } as Caller,
      conn2: { id: conn2Id, accountId: humanOwner.id, headers: { Authorization: `Bearer ${c2Key.fullKey}` } } as Caller,
      agent: { id: agentId, accountId: humanOwner.id, headers: { Authorization: `Bearer ${agentKey.fullKey}` } } as Caller,
      legacyHuman: { id: legacyHumanId, headers: { Cookie: `${SESSION_COOKIE_NAME}=${legacySession.token}` } } as Caller,
    };
  }

  test('server stamps provenance before computing digests and ignores caller-supplied provenance across human, agent, service connector, legacy, and import', async () => {
    const t = await delegatedTree();

    // Parentless non-legacy human claiming 'agent-drafted' -> stamped 'human-authored'
    const humanDoc = { ...document(), blueprint: { ...document().blueprint, provenance: 'agent-drafted' } };
    const humanCreate = ok(await call(t.humanOwner, 'POST', '/blueprints', humanDoc), 201).blueprint;
    const humanRead = ok(await call(t.humanOwner, 'GET', `/blueprints/${humanCreate.id}?version=1`)).blueprint;
    expect(humanRead.document.blueprint.provenance).toBe('human-authored');
    expect(humanCreate.contentSha256).toBe(blueprintDigests(humanRead.document).contentSha256);
    expect(humanCreate.identitySha256).toBe(blueprintDigests(humanRead.document).identitySha256);

    // Human PATCH claiming 'imported' -> still stamped 'human-authored'
    const patchedDoc = { ...humanRead.document, blueprint: { ...humanRead.document.blueprint, summary: 'Edited', provenance: 'imported' } };
    const humanPatch = ok(await call(t.humanOwner, 'PATCH', `/blueprints/${humanCreate.id}/versions/1`, patchedDoc)).blueprint;
    const humanPatchedRead = ok(await call(t.humanOwner, 'GET', `/blueprints/${humanCreate.id}?version=1`)).blueprint;
    expect(humanPatchedRead.document.blueprint.provenance).toBe('human-authored');
    expect(humanPatch.contentSha256).toBe(blueprintDigests(humanPatchedRead.document).contentSha256);

    // Service Connector claiming 'human-authored' -> stamped 'agent-drafted'
    const connDoc = { ...document(), blueprint: { ...document().blueprint, provenance: 'human-authored' } };
    const connCreate = ok(await call(t.conn1, 'POST', '/blueprints', connDoc), 201).blueprint;
    const connRead = ok(await call(t.conn1, 'GET', `/blueprints/${connCreate.id}?version=1`)).blueprint;
    expect(connRead.document.blueprint.provenance).toBe('agent-drafted');
    expect(connCreate.contentSha256).toBe(blueprintDigests(connRead.document).contentSha256);
    expect(connCreate.identitySha256).toBe(blueprintDigests(connRead.document).identitySha256);

    // Agent claiming 'human-authored' -> stamped 'agent-drafted'
    const agentDoc = { ...document(), blueprint: { ...document().blueprint, provenance: 'human-authored' } };
    const agentCreate = ok(await call(t.agent, 'POST', '/blueprints', agentDoc), 201).blueprint;
    const agentRead = ok(await call(t.agent, 'GET', `/blueprints/${agentCreate.id}?version=1`)).blueprint;
    expect(agentRead.document.blueprint.provenance).toBe('agent-drafted');
    expect(agentCreate.contentSha256).toBe(blueprintDigests(agentRead.document).contentSha256);

    // Legacy human claiming 'human-authored' -> stamped 'agent-drafted'
    const legacyDoc = { ...document(), blueprint: { ...document().blueprint, provenance: 'human-authored' } };
    const legacyCreate = ok(await call(t.legacyHuman, 'POST', '/blueprints', legacyDoc), 201).blueprint;
    const legacyRead = ok(await call(t.legacyHuman, 'GET', `/blueprints/${legacyCreate.id}?version=1`)).blueprint;
    expect(legacyRead.document.blueprint.provenance).toBe('agent-drafted');

    // Import of published human-authored document -> stamped 'imported' before digests
    ok(await call(t.humanOwner, 'POST', `/blueprints/${humanCreate.id}/versions/1/submit`, {}));
    ok(await call(t.otherHuman, 'POST', `/blueprints/${humanCreate.id}/versions/1/publish`, {}));
    const exported = ok(await call(t.humanOwner, 'GET', `/blueprints/${humanCreate.id}/versions/1/export`));
    expect(exported.blueprint.provenance).toBe('human-authored');
    const imported = ok(await call(t.humanOwner, 'POST', '/blueprints/import', { document: exported, rename: `bp-fix-imp-${tag()}` }), 201).blueprint;
    const importedRead = ok(await call(t.humanOwner, 'GET', `/blueprints/${imported.id}?version=1`)).blueprint;
    expect(importedRead.document.blueprint.provenance).toBe('imported');
    expect(imported.contentSha256).toBe(blueprintDigests(importedRead.document).contentSha256);
    expect(imported.identitySha256).toBe(blueprintDigests(importedRead.document).identitySha256);
    expect(imported.identitySha256).not.toBe(humanPatch.identitySha256);
  });

  test('delegated-created Blueprint sets owner_principal_id to root human Account, enforces publish lineage in transition & availableActions, and keeps withdraw author-exact', async () => {
    const t = await delegatedTree();

    // Service Connector creates Blueprint -> owner is root human Account, created_by is Connector
    const connCreate = ok(await call(t.conn1, 'POST', '/blueprints', document()), 201).blueprint;
    expect(connCreate.ownerPrincipalId).toBe(t.humanOwner.id);
    const connParentRow = (await pool.query('SELECT created_by_principal_id, owner_principal_id FROM blueprints WHERE id=$1', [connCreate.id])).rows[0];
    expect(connParentRow).toEqual({ created_by_principal_id: t.conn1.id, owner_principal_id: t.humanOwner.id });

    // Agent creates Blueprint -> owner is root human Account, created_by is Agent
    const agentCreate = ok(await call(t.agent, 'POST', '/blueprints', document()), 201).blueprint;
    expect(agentCreate.ownerPrincipalId).toBe(t.humanOwner.id);
    const agentParentRow = (await pool.query('SELECT created_by_principal_id, owner_principal_id FROM blueprints WHERE id=$1', [agentCreate.id])).rows[0];
    expect(agentParentRow).toEqual({ created_by_principal_id: t.agent.id, owner_principal_id: t.humanOwner.id });

    // Connector submits -> parent humanOwner & sibling Connector conn2 share root lineage:
    // both availableActions and publish refuse; withdraw stays strictly author-exact (BP-WITHDRAW = A)
    ok(await call(t.conn1, 'POST', `/blueprints/${connCreate.id}/versions/1/submit`, {}));

    const ownerView = ok(await call(t.humanOwner, 'GET', `/blueprints/${connCreate.id}?version=1`)).blueprint;
    expect(ownerView.availableActions).not.toContain('publish');
    expect(ownerView.availableActions).not.toContain('withdraw');
    expect(ownerView.availableActions).toContain('reject');
    expect(await call(t.humanOwner, 'POST', `/blueprints/${connCreate.id}/versions/1/publish`, {})).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_SELF_REVIEW_REFUSED' } });
    expect(await call(t.humanOwner, 'POST', `/blueprints/${connCreate.id}/versions/1/withdraw`, {})).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_AUTHOR_REQUIRED' } });

    const siblingView = ok(await call(t.conn2, 'GET', `/blueprints/${connCreate.id}?version=1`)).blueprint;
    expect(siblingView.availableActions).not.toContain('publish');
    expect(await call(t.conn2, 'POST', `/blueprints/${connCreate.id}/versions/1/publish`, {})).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_SELF_REVIEW_REFUSED' } });

    // Author conn1 CAN withdraw; re-submit -> independent otherHuman sees publish and succeeds
    const connView = ok(await call(t.conn1, 'GET', `/blueprints/${connCreate.id}?version=1`)).blueprint;
    expect(connView.availableActions).toContain('withdraw');
    expect(connView.availableActions).not.toContain('publish');
    ok(await call(t.conn1, 'POST', `/blueprints/${connCreate.id}/versions/1/withdraw`, {}));
    ok(await call(t.conn1, 'POST', `/blueprints/${connCreate.id}/versions/1/submit`, {}));

    const reviewerView = ok(await call(t.otherHuman, 'GET', `/blueprints/${connCreate.id}?version=1`)).blueprint;
    expect(reviewerView.availableActions).toContain('publish');
    ok(await call(t.otherHuman, 'POST', `/blueprints/${connCreate.id}/versions/1/publish`, {}));

    // Human creates draft, Agent PATCHes and submits -> parent humanOwner still cannot self-publish
    const hId = ok(await call(t.humanOwner, 'POST', '/blueprints', document()), 201).blueprint.id;
    const hDoc = ok(await call(t.humanOwner, 'GET', `/blueprints/${hId}?version=1`)).blueprint.document;
    ok(await call(t.agent, 'PATCH', `/blueprints/${hId}/versions/1`, { ...hDoc, blueprint: { ...hDoc.blueprint, summary: 'Agent edited' } }));
    ok(await call(t.agent, 'POST', `/blueprints/${hId}/versions/1/submit`, {}));

    const ownerAfterAgentPatch = ok(await call(t.humanOwner, 'GET', `/blueprints/${hId}?version=1`)).blueprint;
    expect(ownerAfterAgentPatch.availableActions).not.toContain('publish');
    expect(ownerAfterAgentPatch.availableActions).not.toContain('withdraw');
    expect(await call(t.humanOwner, 'POST', `/blueprints/${hId}/versions/1/publish`, {})).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_SELF_REVIEW_REFUSED' } });
    expect(await call(t.humanOwner, 'POST', `/blueprints/${hId}/versions/1/withdraw`, {})).toMatchObject({ status: 403, body: { code: 'BLUEPRINT_AUTHOR_REQUIRED' } });
    ok(await call(t.otherHuman, 'POST', `/blueprints/${hId}/versions/1/publish`, {}));
  });
});

describe('BP-VALIDATE live POST /blueprints/validate, CLI and MCP authoring/ledger parity', () => {
  test('POST /blueprints/validate returns HTTP 200 valid/invalid with indexed field, zero handler DB reads/writes, and save/submit 422 parity', async () => {
    const before = await population();
    const querySpy = jest.spyOn(pool, 'query');
    const connectSpy = jest.spyOn(pool, 'connect');
    try {
      const okDoc = document();
      const validRes = await call(author, 'POST', '/blueprints/validate', { document: okDoc });
      expect(validRes.status).toBe(200);
      expect(validRes.body).toEqual({ success: true, valid: true });

      const badDoc = document();
      badDoc.tasks.push(
        { key: 'task-three', title: 'Third' },
        { key: 'task-four', title: '' },
      );
      const invalidRes = await call(author, 'POST', '/blueprints/validate', { document: badDoc });
      expect(invalidRes.status).toBe(200);
      expect(invalidRes.body).toEqual({
        success: true,
        valid: false,
        error: {
          code: 'BLUEPRINT_DOCUMENT_REFUSED',
          field: 'tasks.3.title',
          message: expect.any(String),
        },
      });

      const overCapDoc = document();
      overCapDoc.tasks = Array.from({ length: 101 }, (_, i) => ({ key: `t-${i}`, title: `Task ${i}` }));
      overCapDoc.humanGates = [];
      overCapDoc.dependencies = [];
      const capRes = await call(author, 'POST', '/blueprints/validate', { document: overCapDoc });
      expect(capRes.status).toBe(200);
      expect(capRes.body).toMatchObject({
        success: true,
        valid: false,
        error: { code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'tasks' },
      });

      // Only authMiddleware session lookup hits pool.query; handler performs zero DB reads or writes
      const handlerQueries = querySpy.mock.calls.filter(([sql]: any[]) => !/FROM auth_sessions\b/i.test(String(sql)));
      expect(handlerQueries).toEqual([]);
      expect(connectSpy.mock.calls.every((args: any[]) => typeof args[0] === 'function')).toBe(true);
    } finally {
      querySpy.mockRestore();
      connectSpy.mockRestore();
    }

    // save/submit continue returning 422 with the identical indexed field
    const badDoc = document();
    badDoc.tasks.push({ key: 'task-three', title: 'Third' }, { key: 'task-four', title: '' });
    const saveRes = await call(author, 'POST', '/blueprints', badDoc);
    expect(saveRes.status).toBe(422);
    expect(saveRes.body).toMatchObject({ success: false, code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'tasks.3.title' });

    // unexpected request field is refused 422 BLUEPRINT_INPUT_INVALID
    const extraFieldRes = await call(author, 'POST', '/blueprints/validate', { document: document(), extra: true });
    expect(extraFieldRes.status).toBe(422);
    expect(extraFieldRes.body.code).toBe('BLUEPRINT_INPUT_INVALID');

    // scope ceiling blueprints:write is enforced (use/read-only caller gets 403)
    const readOnlyCaller = await narrow(['blueprints:read', 'blueprints:use']);
    const denied = await call(readOnlyCaller, 'POST', '/blueprints/validate', { document: document() });
    expect(denied.status).toBe(403);
    expect(await population()).toEqual(before);
  });

  test('MCP and CLI authoring, validate, edit, submit, withdraw, export and ledger work end-to-end against live PG16', async () => {
    const writer = await narrow(['blueprints:write', 'blueprints:read', 'blueprints:use']);
    const doc = document();
    const valOut = await mcp(writer, 'validate', { document: doc });
    expect(valOut).toEqual({ success: true, valid: true });

    const created = await mcp(writer, 'create', { document: doc });
    expect(created.blueprint).toMatchObject({ key: doc.blueprint.key, version: 1, status: 'draft' });
    const bpId = created.blueprint.id;
    await grant(writer, 'blueprint', bpId, ['write', 'read', 'use']);

    const editedDoc = { ...doc, blueprint: { ...doc.blueprint, summary: 'Edited via MCP' } };
    const edited = await mcp(writer, 'draft_edit', { blueprintId: bpId, version: 1, document: editedDoc });
    expect(edited.blueprint).toMatchObject({ id: bpId, version: 1, status: 'draft' });

    const submitted = await mcp(writer, 'submit', { blueprintId: bpId, version: 1 });
    expect(submitted.blueprint.status).toBe('review');

    const withdrawn = await mcp(writer, 'withdraw', { blueprintId: bpId, version: 1 });
    expect(withdrawn.blueprint.status).toBe('draft');

    // CLI validate & edit against live server
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-validate-cli-'));
    try {
      const cliDoc = { ...editedDoc, blueprint: { ...editedDoc.blueprint, summary: 'Edited via CLI' } };
      const goodFile = path.join(tmpDir, 'good.json');
      fs.writeFileSync(goodFile, JSON.stringify(cliDoc), 'utf8');
      const cliVal = await cli(writer, ['validate', '--file', goodFile]);
      expect(cliVal.code).toBe(0);
      expect(cliVal.body).toEqual({ success: true, valid: true });

      const badDoc = { ...cliDoc, tasks: [...cliDoc.tasks, { key: 'task-three', title: 'Three' }, { key: 'task-four', title: '' }] };
      const badFile = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badFile, JSON.stringify(badDoc), 'utf8');
      const cliBad = await cli(writer, ['validate', '--file', badFile]);
      expect(cliBad.code).toBe(1);
      expect(cliBad.body).toMatchObject({ success: true, valid: false, error: { code: 'BLUEPRINT_DOCUMENT_REFUSED', field: 'tasks.3.title' } });

      const cliEdit = await cli(writer, ['edit', bpId, '1', '--file', goodFile]);
      expect(cliEdit.code).toBe(0);
      expect(cliEdit.body.blueprint).toMatchObject({ id: bpId, version: 1, status: 'draft' });

      const cliLedger = await cli(writer, ['ledger', bpId]);
      expect(cliLedger.code).toBe(0);
      expect(cliLedger.body).toEqual({ success: true, instantiations: [] });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    await mcp(writer, 'submit', { blueprintId: bpId, version: 1 });
    ok(await call(reviewer, 'POST', `/blueprints/${bpId}/versions/1/publish`, {}));

    const exported = await mcp(writer, 'export', { blueprintId: bpId, version: 1 });
    expect(exported.blueprint.summary).toBe('Edited via CLI');

    const ledgerEmpty = await mcp(writer, 'ledger', { blueprintId: bpId });
    expect(ledgerEmpty.instantiations).toEqual([]);
  });
});


describe('BP-DELETE live DELETE /blueprints/:id safety, atomicity, audit, and authz boundaries', () => {
  test('deletes an unused draft Blueprint atomically for owner with blueprints:write, removes versions and grants, records blueprint.delete audit, and returns 404 on follow-up GET', async () => {
    const owner = await account('user');
    const collaborator = await account('user');
    const doc = document();
    const created = ok(await call(owner, 'POST', '/blueprints', doc), 201).blueprint;
    expect(created.ownerPrincipalId).toBe(owner.id);

    const v2Doc = { ...doc, blueprint: { ...doc.blueprint, version: 2, summary: 'Draft v2' } };
    ok(await call(owner, 'POST', `/blueprints/${created.id}/versions`, v2Doc), 201);
    ok(await call(owner, 'POST', `/blueprints/${created.id}/versions/1/submit`, {}));
    ok(await call(owner, 'POST', `/blueprints/${created.id}/versions/1/withdraw`, {}));

    await pool.query(
      "INSERT INTO grants(grantee_type, grantee_id, resource_type, resource_id, verb, granted_by_principal_id) VALUES('principal', $1, 'blueprint', $2, 'read', $3)",
      [collaborator.id, created.id, owner.id],
    );
    await pool.query(
      "INSERT INTO object_role_grants(object_type, object_id, subject_type, subject_id, role, granted_by_principal_id) VALUES('blueprint', $1, 'account', $2, 'user', $3)",
      [created.id, collaborator.id, owner.id],
    );

    const listed = ok(await call(owner, 'GET', '/blueprints')).blueprints.find((row: any) => row.id === created.id);
    expect(listed).toMatchObject({ id: created.id, instantiationCount: 0, canDelete: true, deleteBlockedReason: null });

    const detailV2 = ok(await call(owner, 'GET', `/blueprints/${created.id}?version=2`)).blueprint;
    expect(detailV2.canDelete).toBe(true);
    expect(detailV2.availableActions).toContain('delete');

    const auditBefore = new Set((await pool.query('SELECT id FROM audit_events')).rows.map((r: any) => r.id));
    const deleted = ok(await call(owner, 'DELETE', `/blueprints/${created.id}`), 200);
    expect(deleted).toEqual({ success: true, deleted: { id: created.id, key: doc.blueprint.key } });

    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprints WHERE id = $1', [created.id])).rows[0].c)).toBe(0);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprint_versions WHERE blueprint_id = $1', [created.id])).rows[0].c)).toBe(0);
    expect(Number((await pool.query("SELECT COUNT(*)::int AS c FROM grants WHERE resource_type = 'blueprint' AND resource_id = $1", [created.id])).rows[0].c)).toBe(0);
    expect(Number((await pool.query("SELECT COUNT(*)::int AS c FROM object_role_grants WHERE object_type = 'blueprint' AND object_id = $1", [created.id])).rows[0].c)).toBe(0);

    const newAudits = (await pool.query('SELECT id, action, actor_principal_id, resource_type, resource_id, metadata FROM audit_events')).rows
      .filter((r: any) => !auditBefore.has(r.id));
    expect(newAudits).toEqual([expect.objectContaining({
      action: 'blueprint.delete',
      actor_principal_id: owner.id,
      resource_type: 'blueprint',
      resource_id: created.id,
      metadata: expect.objectContaining({ key: doc.blueprint.key, deletedVersionCount: 2 }),
    })]);

    expect((await call(owner, 'GET', `/blueprints/${created.id}`)).status).toBe(404);
    expect((await call(owner, 'GET', `/blueprints/${created.id}?version=1`)).status).toBe(404);
  });

  test('deletes a retired unused Blueprint for owner or admin, and ownerless Blueprint for admin', async () => {
    const owner = await account('user');
    const op = await account('operator');

    // Retired unused Blueprint deleted by owner (blueprints:write)
    const idOwner = ok(await call(owner, 'POST', '/blueprints', document()), 201).blueprint.id;
    ok(await call(owner, 'POST', `/blueprints/${idOwner}/versions/1/submit`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${idOwner}/versions/1/publish`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${idOwner}/versions/1/retire`, {}));
    expect(ok(await call(owner, 'GET', `/blueprints/${idOwner}?version=1`)).blueprint.availableActions).toContain('delete');
    ok(await call(owner, 'DELETE', `/blueprints/${idOwner}`), 200);
    expect((await call(owner, 'GET', `/blueprints/${idOwner}?version=1`)).status).toBe(404);

    // Retired unused Blueprint deleted by operator/admin (blueprints:admin)
    const idAdmin = ok(await call(owner, 'POST', '/blueprints', document()), 201).blueprint.id;
    ok(await call(owner, 'POST', `/blueprints/${idAdmin}/versions/1/submit`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${idAdmin}/versions/1/publish`, {}));
    ok(await call(op, 'POST', `/blueprints/${idAdmin}/versions/1/retire`, {}));
    ok(await call(op, 'DELETE', `/blueprints/${idAdmin}`), 200);
    expect((await call(op, 'GET', `/blueprints/${idAdmin}?version=1`)).status).toBe(404);

    // Connector with blueprints:admin + admin grant deletes an ownerless Blueprint
    const adminConn = await narrow(['blueprints:read', 'blueprints:admin'], 'operator');
    const idOwnerless = ok(await call(owner, 'POST', '/blueprints', document()), 201).blueprint.id;
    await pool.query('UPDATE blueprints SET owner_principal_id = NULL WHERE id = $1', [idOwnerless]);
    await grant(adminConn, 'blueprint', idOwnerless, ['read', 'admin']);
    ok(await call(adminConn, 'DELETE', `/blueprints/${idOwnerless}`), 200);
    expect((await call(owner, 'GET', `/blueprints/${idOwnerless}?version=1`)).status).toBe(404);
  });

  test('refuses 409 BLUEPRINT_HAS_INSTANTIATIONS when instantiations exist (even after retire) and preserves all rows', async () => {
    const owner = await account('user');
    const op = await account('operator');
    const doc = document();
    const id = ok(await call(owner, 'POST', '/blueprints', doc), 201).blueprint.id;
    ok(await call(owner, 'POST', `/blueprints/${id}/versions/1/submit`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${id}/versions/1/publish`, {}));
    const inst = ok(await call(user, 'POST', `/blueprints/${id}/instantiations`, request(), tag()), 201);
    ok(await call(reviewer, 'POST', `/blueprints/${id}/versions/1/retire`, {}));

    // Card 1528ae7b: the instantiation's root Project belongs to `user`, and the
    // owner cannot read it, so for the OWNER it is absent from the detail read:
    // no count, no 'instantiated' reason, and `delete` is offered. The delete
    // below is still refused. An operator, who reads every Project, still sees it.
    const detail = ok(await call(owner, 'GET', `/blueprints/${id}?version=1`)).blueprint;
    expect(detail).toMatchObject({ canDelete: true, deleteBlockedReason: null, instantiationCount: 0 });
    expect(detail.availableActions).toContain('delete');
    const operatorDetail = ok(await call(op, 'GET', `/blueprints/${id}?version=1`)).blueprint;
    expect(operatorDetail).toMatchObject({ canDelete: false, deleteBlockedReason: 'instantiated', instantiationCount: 1 });
    expect(operatorDetail.availableActions).not.toContain('delete');

    const ownerRefusal = await call(owner, 'DELETE', `/blueprints/${id}`);
    expect(ownerRefusal.status).toBe(409);
    expect(ownerRefusal.body.code).toBe('BLUEPRINT_HAS_INSTANTIATIONS');

    const adminRefusal = await call(op, 'DELETE', `/blueprints/${id}`);
    expect(adminRefusal.status).toBe(409);
    expect(adminRefusal.body.code).toBe('BLUEPRINT_HAS_INSTANTIATIONS');

    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprints WHERE id = $1', [id])).rows[0].c)).toBe(1);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprint_versions WHERE blueprint_id = $1', [id])).rows[0].c)).toBe(1);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprint_instantiations WHERE id = $1', [inst.instantiationId])).rows[0].c)).toBe(1);
  });

  test('refuses 409 BLUEPRINT_PUBLISHED_DELETE_REFUSED when a published version exists and preserves all rows', async () => {
    const owner = await account('user');
    const doc = document();
    const id = ok(await call(owner, 'POST', '/blueprints', doc), 201).blueprint.id;
    ok(await call(owner, 'POST', `/blueprints/${id}/versions/1/submit`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${id}/versions/1/publish`, {}));
    ok(await call(owner, 'POST', `/blueprints/${id}/versions`, { ...doc, blueprint: { ...doc.blueprint, version: 2, summary: 'v2 draft' } }), 201);

    const detailV2 = ok(await call(owner, 'GET', `/blueprints/${id}?version=2`)).blueprint;
    expect(detailV2).toMatchObject({ canDelete: false, hasPublishedVersion: true, deleteBlockedReason: 'published' });
    expect(detailV2.availableActions).not.toContain('delete');

    const ownerRefusal = await call(owner, 'DELETE', `/blueprints/${id}`);
    expect(ownerRefusal.status).toBe(409);
    expect(ownerRefusal.body.code).toBe('BLUEPRINT_PUBLISHED_DELETE_REFUSED');

    const adminRefusal = await call(reviewer, 'DELETE', `/blueprints/${id}`);
    expect(adminRefusal.status).toBe(409);
    expect(adminRefusal.body.code).toBe('BLUEPRINT_PUBLISHED_DELETE_REFUSED');

    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprints WHERE id = $1', [id])).rows[0].c)).toBe(1);
    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprint_versions WHERE blueprint_id = $1', [id])).rows[0].c)).toBe(2);
  });

  test('enforces 404 for absent/unreadable Blueprints without leaking existence and 403 when readable without delete authority', async () => {
    const owner = await account('user');
    const outsider = await account('user');
    const collab = await account('user');
    const viewer = await account('viewer');

    // Absent UUID and absent key -> 404 for every caller
    const missingId = '00000000-0000-4000-8000-000000000099';
    for (const who of [owner, outsider, viewer, reviewer]) {
      expect((await call(who, 'DELETE', `/blueprints/${missingId}`)).status).toBe(404);
      expect((await call(who, 'DELETE', '/blueprints/no-such-blueprint-key')).status).toBe(404);
    }

    // Unpublished draft-only Blueprint: unreadable callers receive 404; readable non-owners receive 403
    const draftDoc = document();
    const draftId = ok(await call(owner, 'POST', '/blueprints', draftDoc), 201).blueprint.id;

    const hiddenConn = await narrow(['blueprints:read', 'blueprints:write', 'blueprints:admin'], 'operator');
    await pool.query('UPDATE principals SET own_expression = $2::jsonb WHERE id = $1', [
      hiddenConn.id,
      JSON.stringify({ scopes: 'parent', objects: [{ resourceType: 'blueprint', selectorForm: 'exact', selectorIds: [missingId], verbs: ['read', 'write', 'admin'] }] }),
    ]);

    expect((await call(outsider, 'DELETE', `/blueprints/${draftId}`)).status).toBe(404);
    expect((await call(viewer, 'DELETE', `/blueprints/${draftId}`)).status).toBe(404);
    expect((await call(hiddenConn, 'DELETE', `/blueprints/${draftId}`)).status).toBe(404);

    // Collaborator granted write on the draft CAN read ?version=1 (200), but CANNOT delete (403)
    await grant(collab, 'blueprint', draftId, ['read', 'write']);
    ok(await call(collab, 'GET', `/blueprints/${draftId}?version=1`), 200);
    expect((await call(collab, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);

    // Connector under owner with blueprints:write only (no blueprints:admin) -> 403
    const ownerConnId = (await pool.query(
      "INSERT INTO principals(kind, handle, display_name, status, parent_principal_id, purpose, own_expression, role) VALUES('service', $1, $1, 'active', $2, 'BP delete boundary conn', $3::jsonb, 'user') RETURNING id",
      [`bp-conn-${tag()}`, owner.id, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id;
    const ownerConnKey = await principalService.issueCredential(
      { principalId: ownerConnId, scopes: ['blueprints:read', 'blueprints:write'], transport: 'any' },
      { principalId: owner.id, handle: 'bp-delete-test', authMethod: 'system' },
    );
    const ownerConn: Caller = { id: ownerConnId, accountId: owner.id, headers: { Authorization: `Bearer ${ownerConnKey.fullKey}` } };
    expect((await call(ownerConn, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);

    // Agent under owner with blueprints:write -> 403
    const boundTaskId = (await pool.query(
      "INSERT INTO tasks(title, status, owner_principal_id, creator_principal_id) VALUES('BP delete agent task', 'ideas', $1, $1) RETURNING id",
      [owner.id],
    )).rows[0].id;
    const agentId = (await pool.query(
      "INSERT INTO principals(kind, handle, display_name, status, parent_principal_id, bound_task_id, purpose, own_expression, role) VALUES('agent', $1, $1, 'active', $2, $3, 'BP delete boundary agent', $4::jsonb, 'user') RETURNING id",
      [`bp-agent-${tag()}`, ownerConnId, boundTaskId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
    )).rows[0].id;
    const agentKey = await principalService.issueCredential(
      { principalId: agentId, scopes: ['blueprints:read', 'blueprints:write'], transport: 'any' },
      { principalId: owner.id, handle: 'bp-delete-test', authMethod: 'system' },
    );
    const agentCaller: Caller = { id: agentId, accountId: owner.id, headers: { Authorization: `Bearer ${agentKey.fullKey}` } };
    expect((await call(agentCaller, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);

    // Operator connector with blueprints:read only (lacks blueprints:write and blueprints:admin)
    // cannot read an unpublished draft (GET -> 404) so DELETE -> 404, then 403 once retired/readable
    const readOnlyAdminConn = await narrow(['blueprints:read'], 'operator');
    await grant(readOnlyAdminConn, 'blueprint', draftId, ['read', 'admin']);
    expect((await call(readOnlyAdminConn, 'GET', `/blueprints/${draftId}?version=1`)).status).toBe(404);
    expect((await call(readOnlyAdminConn, 'DELETE', `/blueprints/${draftId}`)).status).toBe(404);

    // Retired Blueprint is readable to outsider, viewer, and readOnlyAdminConn -> 403 (not 404)
    ok(await call(owner, 'POST', `/blueprints/${draftId}/versions/1/submit`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${draftId}/versions/1/publish`, {}));
    ok(await call(reviewer, 'POST', `/blueprints/${draftId}/versions/1/retire`, {}));
    expect((await call(outsider, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);
    expect((await call(viewer, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);
    expect((await call(readOnlyAdminConn, 'DELETE', `/blueprints/${draftId}`)).status).toBe(403);
    expect((await call(hiddenConn, 'DELETE', `/blueprints/${draftId}`)).status).toBe(404);

    expect(Number((await pool.query('SELECT COUNT(*)::int AS c FROM blueprints WHERE id = $1', [draftId])).rows[0].c)).toBe(1);
  });
});
