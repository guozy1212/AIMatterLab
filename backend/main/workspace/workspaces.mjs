import {isDeepStrictEqual} from 'node:util';
import {assertDeploymentWorker,deploymentWorker} from './deployment-state.mjs';
import {ensureTaskAuthoring} from './task-authoring.mjs';
import {linuxPath} from "../../../contracts/transport-policy.mjs";
export function workspaceController({records,worker,chooseFile,refreshContext,assertIdle,selection,authorization,onBound=()=>{}}){
 let ticket=selection?.();const connection=worker.connection,epoch=worker.connectionEpoch,identity=deploymentWorker(worker),guard=()=>{const now=selection?.();if(selection&&(!ticket||!now||['serial','provider','threadId','taskId'].some(key=>ticket[key]!==now[key]))||worker.connection!==connection||epoch!==worker.connectionEpoch||!isDeepStrictEqual(identity,deploymentWorker(worker)))throw Error('工作区连接已变化，请恢复原连接并核对结果');};
 const request=async(...args)=>{guard();const result=await worker.request(...args);guard();return result;};
 const refresh=async task=>{guard();await refreshContext(task);if(selection){const now=selection();if(now?.taskId!==task.id||now.provider!==task.provider||now.threadId!==task.threadId)throw Error('流程选择已变化，请重新读取原流程');ticket=now;}guard();};
 const owner=(value,mutating=false)=>{guard();if(!value||typeof value.taskId!=='string')throw Error('Invalid workspace request');const task=records.read(value.taskId);if(selection&&(ticket.taskId!==task.id||ticket.provider!==task.provider||ticket.threadId!==task.threadId))throw Error('请先选择此流程的原会话');if(task.workflowVersion!==2)throw Error('This workflow uses the legacy workspace page');if(task.workspace?.workerBinding&&!isDeepStrictEqual(task.workspace.workerBinding,deploymentWorker(worker)))throw Error('请恢复此工作区原来的作业服务连接');assertDeploymentWorker(task,worker);return task;};
 const check=(value,keys)=>{if(!value||Object.keys(value).sort().join(',')!==keys.sort().join(','))throw Error('Invalid typed workspace request');};
 async function retainDraftInputs(task,workspace){
  const previous=task.authoring?.projectId,files=task.parameters.files||[];
  if(!previous||!files.length)return {workspace,hasExternal:false};
  const retain=sources=>request('POST','/api/studio-workspace/retain',{project_id:workspace.id,previous_project_id:previous,sources});
  try{return {workspace:await retain(files),hasExternal:false};}
  catch(error){
   // Draft paths can refer to external files. Only the previous project's worker
   // may authorize retaining an input; other failures must still stop the bind.
   if(error.message!=='Path is outside the authorized roots')throw error;
   const projects=await request('GET','/api/projects');
   const project=projects.find(row=>row.id===previous);
   if(!Array.isArray(project?.policy?.input_roots))throw error;
   const roots=[...project.policy.input_roots,task.authoring.inputRoot].filter(root=>typeof root==='string'&&root.startsWith('/'));
   const candidates=files.filter(file=>typeof file==='string'&&roots.some(root=>file===root||file.startsWith(root.replace(/\/+$/,'')+'/')));
   if(candidates.length===files.length)throw error;
   // The worker checks resolved targets again, including links, before retaining.
   if(candidates.length)workspace=await retain(candidates);
   return {workspace,hasExternal:true};
  }
 }
 async function bind(task,workspace){
  const authorizationTicket=authorization?.begin?.(task);
  try{
   const retained=await retainDraftInputs(task,workspace);
   workspace=retained.workspace;
   guard();const fresh=records.read(task.id);if(fresh.parameterRevision!==task.parameterRevision)throw Error('当前流程已更新，工作区保留，请重新选择');fresh.workspaceChoice='workspace';fresh.projectId=workspace.id;fresh.workspace={...workspace,assets:(workspace.assets||[]).filter(a=>(task.parameters.files||[]).includes(a.path)),workerBinding:deploymentWorker(worker)};fresh.authoring={...fresh.authoring,projectId:workspace.id,inputRoot:workspace.root};fresh.parameterRevision++;fresh.review={status:'not_run',summary:retained.hasExternal?'工作区已关联。草稿含原项目授权目录外的文件，请在准备作业前核对并按需导入。':'已选择工作区，请复核当前输入。'};if(fresh.deployment?.prepared)delete fresh.deployment.prepared;guard();records.save(fresh);guard();records.bindProject(fresh.provider,fresh.threadId,workspace.id);await ensureTaskAuthoring(records,worker,{provider:fresh.provider,threadId:fresh.threadId,taskId:fresh.id,assertCurrent:guard});guard();authorization?.commit?.(authorizationTicket,records.read(fresh.id));onBound(fresh.workspace);await refresh(fresh);return records.read(fresh.id);
  }catch(error){authorization?.abort?.(authorizationTicket);throw error;}
 }
 return {
 async list(value){
  check(value,['taskId']);const task=owner(value); // Real ownership/source errors remain pre-dispatch failures.
  const workspaces=await worker.request('POST','/api/studio-workspace/read',{}); // Transport/server errors remain visible.
  let reason;try{if(worker.connection!==connection||worker.connectionEpoch!==epoch||!isDeepStrictEqual(identity,deploymentWorker(worker)))reason='worker_changed';}catch{reason='worker_changed';}
  const now=selection?.();if(!reason&&selection&&(!ticket||!now||['serial','provider','threadId','taskId'].some(key=>ticket[key]!==now[key])))reason='selection_changed';
  if(reason)return {status:'superseded',taskId:task.id,reason};
  return {status:'ready',taskId:task.id,workspaces};
 },
 async create(value){check(value,['taskId','name','directory','mode']);assertIdle();const task=owner(value,true);if(typeof value.directory!=='string'||!/^[a-zA-Z0-9_-]{1,60}$/.test(value.directory)||typeof value.name!=='string'||!value.name.trim()||value.name.length>80||!['copy','link'].includes(value.mode))throw Error('请填写工作区名称及目录名');const workspace=await request('POST','/api/studio-workspace/create',{id:'workspace-'+value.directory,name:value.name.trim(),asset_mode:value.mode});return bind(task,workspace);},
 async select(value){check(value,['taskId','workspaceId']);assertIdle();const task=owner(value,true);if(typeof value.workspaceId!=='string')throw Error('Invalid workspace');const workspace=await request('POST','/api/studio-workspace/read',{project_id:value.workspaceId});return bind(task,workspace);},
 async keepDraft(value){check(value,['taskId']);assertIdle();const task=owner(value,true);task.workspaceChoice='draft';guard();records.save(task);await ensureTaskAuthoring(records,worker,{provider:task.provider,threadId:task.threadId,taskId:task.id,assertCurrent:guard,authorization});guard();await refresh(task);return records.read(task.id);},
 async importAsset(value){
  check(value,['taskId','mode','role','source']);assertIdle();const task=owner(value,true);
  if(!task.workspace||!['copy','link'].includes(value.mode)||!['structure','model','dataset','bias','input'].includes(value.role)||typeof value.source!=='string')throw Error('请先选择工作区');
  const remote=worker.identity?.kind==='ssh';
  if(remote&&(!value.source.startsWith('/')&&!value.source.startsWith('~/')||value.source.startsWith('//')||/[\\\x00-\x1f]/.test(value.source)))throw Error('请输入当前 SSH 服务器上的绝对路径或 ~/ 路径');
  const source=value.source||await chooseFile();guard();if(!source)return task;
  const asset=await request('POST','/api/studio-workspace/import',{project_id:task.workspace.id,source:remote||source.startsWith('~/')?source:linuxPath(source),mode:value.mode,role:value.role,engine:task.parameters.engine});
  const fresh=records.read(task.id);guard();if(fresh.workspace?.id!==task.workspace.id)throw Error('工作区已切换，导入结果保留，请重新读取');
  fresh.workspace={...fresh.workspace,assets:[...(fresh.workspace.assets||[]).filter(a=>a.id!==asset.id),asset]};guard();records.save(fresh);return fresh;
 },
 async attach(value){check(value,['taskId','assetId']);assertIdle();const task=owner(value,true),workspace=await request('POST','/api/studio-workspace/read',{project_id:task.workspace?.id}),asset=workspace.assets.find(a=>a.id===value.assetId);if(!asset)throw Error('请选择此工作区已登记的文件');guard();records.edit({id:task.id,changes:{files:[...new Set([...(task.parameters.files||[]),asset.path])]}});return records.read(task.id);}
 };
}
