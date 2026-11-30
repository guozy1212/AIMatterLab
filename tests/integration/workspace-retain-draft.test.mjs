import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {TaskRecords} from '../../backend/main/workspace/task-records.mjs';
import {workspaceController} from '../../backend/main/workspace/workspaces.mjs';
import {probeWslAccess} from '../../desktop/platform/wsl-access.mjs';
import {linuxPath} from '../../contracts/transport-policy.mjs';

const windows=process.platform==='win32';

async function startWorker(t){
 const script=fileURLToPath(new URL('../fixtures/workflow-input-worker.py',import.meta.url));
 const child=spawn(windows?'wsl.exe':'python3',windows?['-d',process.env.STUDIO_WSL_DISTRO||'Ubuntu','--','python3','-B',linuxPath(script)]:['-B',script],{windowsHide:true,stdio:['pipe','pipe','inherit']});
 t.after(()=>{child.stdin.end();});
 const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 const read=async()=>{const row=await lines.next();if(row.done)throw Error('Fixture worker stopped');return JSON.parse(row.value);};
 const facts=await read();
 return {...facts,async request(method,route,data,admin){child.stdin.write(JSON.stringify({method,route,data,admin})+'\n');const reply=await read();if(reply.error)throw Error(reply.error);return reply.result;}};
}

function workflow(service, request, ssh=false){
 const identity=ssh?{kind:'ssh',version:2,profileId:'fixture',profileVersion:1,hostIdentity:{hostname:'fixture',uid:1000,machineId:'fixture'},root:service.root,runtime:'/fixture/runtime',runtimeId:'a'.repeat(20)}:{distribution:'fixture',root:service.root};
 const worker={connection:{health:{root:service.root,...ssh?{ssh_service:true,hostIdentity:identity.hostIdentity,runtime:identity.runtime}:{}}},identity,connectionTarget:{port:8767},connectionEpoch:1,request:service.request};
 const rows=new Map(),catalog={list:kind=>[...rows].filter(([key])=>key.startsWith(kind+':')).map(([,row])=>structuredClone(row)),get:(kind,id)=>structuredClone(rows.get(kind+':'+id)),put:(kind,id,row)=>rows.set(kind+':'+id,structuredClone(row))};
 const records=new TaskRecords(catalog,()=>{});
 const task=records.create({provider:'codex',threadId:'fixture-chat',planningMode:true,workflowVersion:2,request}), projectId=service.project.id;
 task.authoring={projectId,environmentId:service.environment,inputRoot:service.inputRoot,workerBinding:ssh?identity:{...identity,port:8767}};
 task.projectId=projectId;
 records.save(task);
 records.prepareTurnState('codex',{threadId:task.threadId,input:[{type:'text',text:request}],planningMode:true});
 return {records,task,worker,projectId,current:()=>records.read(task.id)};
}

test('creating or selecting a workspace retains authorized inputs and leaves external draft paths ungranted',async t=>{
 if(windows&&probeWslAccess().status!=='allowed'){t.skip('Run from a Windows account with WSL access');return;}
 const service=await startWorker(t),owned=service.inputRoot+'/train.yaml';
 await service.request('POST','/api/workspace/write',{project_id:service.project.id,name:'train.yaml',content:'cutoff: 8'});
 const otherProject=await service.request('POST','/api/studio-workspace/create',{id:'workspace-other',name:'Other',asset_mode:'copy'});
 const controller=f=>workspaceController({records:f.records,worker:f.worker,assertIdle(){},refreshContext:async()=>{}});
 for(const [operation,files] of [['create',[service.remote]],['select',[owned,service.remote]]]){
  const f=workflow(service,'HotPP workspace',true);
  f.records.save({...f.task,parameters:{engine:'hotpp.train',files}});
  const saved=operation==='create'
   ?await controller(f).create({taskId:f.task.id,name:'Named',directory:'named',mode:'copy'})
   :await controller(f).select({taskId:f.task.id,workspaceId:otherProject.id});
  assert.equal(saved.workspace.id,operation==='create'?'workspace-named':otherProject.id);
  assert.deepEqual(saved.parameters.files,files);
  assert.match(saved.review.summary,/原项目授权目录外/);
  const project=(await service.request('GET','/api/projects')).find(row=>row.id===saved.projectId);
  assert.deepEqual(project.policy.input_roots,files.includes(owned)?[saved.workspace.root,owned]:[saved.workspace.root]);
  assert.deepEqual(saved.workspace.assets,[]);
 }
 const missing=workflow(service,'Unavailable owned input',true);
 missing.records.save({...missing.task,parameters:{files:[service.remote,service.inputRoot+'/missing.yaml']}});
 await assert.rejects(controller(missing).select({taskId:missing.task.id,workspaceId:otherProject.id}),/Current workflow input is unavailable/);
 assert.equal(missing.current().projectId,service.project.id);
});
