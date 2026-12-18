import {randomUUID} from 'node:crypto';
import {mkdirSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {resolveBindingPaths,relayTokenCandidates} from '../src/bindings.mjs';
import {readLocalCredentialFile,readNonSecretEnvFile,writeFileAtomic} from '../src/fs-utils.mjs';
import {readRelayResponseJson} from '../src/http-body.mjs';
import {hasConfirmedHttpMessageId} from '../src/delivery-receipt.mjs';
import {relayOwnerId} from '../src/relay-identity.mjs';

const usage='npm run reminder -- add <ISO time with offset> <text> --owner-requested [--verbatim] | list [--details] | cancel <id> [--owner-requested] | run [--once]';
const ttl=300000, scopePart=/^[a-f0-9]{64}$/, idPattern=/^[a-f0-9-]{36}$/;
const [command,...args]=process.argv.slice(2);
const emit=value=>console.log(JSON.stringify(value));
function json(path) { return JSON.parse(readFileSync(path,'utf8')); }

function deliveryText(record) {
  if (record.verbatim === true) return record.text;
  const text = record.text.trim();
  const plain = text.replace(/[。.!！?？]+$/u, '');
  if (/提醒|记得|别忘|時間到了|时间到了|到.{1,18}时间|^(?:该|該)|\b(?:reminder|remember|time to|don't forget)\b/iu.test(text)) return text;
  if (/[。.!！?？]$/u.test(text) && (plain.length >= 10 || plain.trim().split(/\s+/u).length >= 4)) return text;
  const chinese = /\p{Script=Han}/u.test(text);
  return chinese ? '时间到啦，记得'+plain+'。' : 'Reminder: '+plain+'.';
}

async function main() {
  if(command==='--help'&&!args.length){console.log(usage);return;}
  if(!((command==='add'&&args[2]==='--owner-requested'&&(args.length===3||args.length===4&&args[3]==='--verbatim'))||
     (command==='list'&&(!args.length||args.length===1&&args[0]==='--details'))||
     (command==='cancel'&&idPattern.test(args[0])&&(args.length===1||args.length===2&&args[1]==='--owner-requested'))||
     (command==='run'&&(!args.length||args.length===1&&args[0]==='--once'))))throw Error('invalid_arguments: '+usage);
  const paths=resolveBindingPaths({repoDir:process.cwd(),binding:process.env.BINDING||'default'});
  const root=join(paths.runDir,'reminders');
  const record=id=>join(root,id);
  const read=id=>{
    const r=json(join(record(id),'reminder.json'));
    if(r.id!==id||!Number.isSafeInteger(r.at)||typeof r.text!=='string'||!r.text.trim()||Buffer.byteLength(r.text)>512||
      (r.verbatim!==undefined&&typeof r.verbatim!=='boolean')||
      (r.delivery!==undefined&&(typeof r.delivery!=='string'||!r.delivery.trim()||Buffer.byteLength(r.delivery)>550))||!relayOwnerId(r.owner)||!scopePart.test(r.scope?.binding||'')||!scopePart.test(r.scope?.conversation||'')) throw Error('invalid_reminder_record');
    return r;
  };
  function decision(id) {
    try{return json(join(record(id),'claim','result.json'));}catch(e){
      if(e.code!=='ENOENT')throw e;
      try { readdirSync(join(record(id),'claim'));return {status:'unknown'}; }
      catch(err){if(err.code!=='ENOENT')throw err;return {status:'pending'};}
    }
  }
  function claim(id) {
    try{mkdirSync(join(record(id),'claim'),{mode:0o700});return true;}
    catch(e){if(e.code==='EEXIST')return false;throw e;}
  }
  const finish=(id,status)=>writeFileAtomic(join(record(id),'claim','result.json'),JSON.stringify({status}));
  function records() {
    try{return readdirSync(root).filter(id=>idPattern.test(id)).flatMap(id=>{
      try{return [read(id)];}catch(e){if(e.code==='ENOENT')return [];throw e;}
    });}catch(e){if(e.code==='ENOENT')return [];throw e;}
  }
  const describe=(r,details=false)=>({id:r.id,at:new Date(r.at).toISOString(),...decision(r.id),...(details?{text:r.text}:{})});
  if(command==='list'&&!args.length){
    emit(records().sort((a,b)=>a.at-b.at).map(r=>describe(r)));return;
  }
  function cancel(id){
    if(!claim(id))throw Error('reminder_no_longer_pending');
    finish(id,'canceled');emit({id,status:'canceled'});
  }
  if(command==='cancel'&&args.length===1){
    read(args[0]);
    cancel(args[0]);return;
  }

  const cfg=readNonSecretEnvFile(paths.envFile);
  const origin=new URL(process.env.RELAY_URL||cfg.RELAY_URL||'http://127.0.0.1:'+(process.env.PORT||cfg.PORT||paths.defaultPort));
  if(origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('local_loopback_relay_required');
  const token=process.env.RELAY_TOKEN?.trim()||readLocalCredentialFile(relayTokenCandidates(paths,process.cwd(),process.cwd()));
  if(!token)throw Error('relay_credential_unavailable');
  async function call(path,body){
    const response=await fetch(new URL(path,origin),{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    return {status:response.status,data:await readRelayResponseJson(response,path)};
  }
  async function identity(){
    const result=await call('/whoami?reminder_scope=1');
    const d=result.data,s=d?.owner_private_scope;
    if(result.status!==200||d?.ok!==true||d.logged_in!==true||!relayOwnerId(d.owner_user_id)||
       !scopePart.test(s?.binding||'')||!scopePart.test(s?.conversation||'')||s.binding!==d.file_push_binding)throw Error('owner_private_context_unverified');
    return {owner:d.owner_user_id,scope:{binding:s.binding,conversation:s.conversation}};
  }
  const matches=(record,current)=>record.owner===current.owner && record.scope.binding===current.scope.binding &&
    record.scope.conversation===current.scope.conversation;
  if(command==='list'){
    const current=await identity();
    emit(records().filter(row=>matches(row,current)).sort((a,b)=>a.at-b.at).map(row=>describe(row,true)));return;
  }
  if(command==='cancel'){
    const current=await identity();
    const row=read(args[0]);
    if(!matches(row,current))throw Error('reminder_scope_changed');
    cancel(row.id);return;
  }
  if(command==='add'){
    const [when,text]=args;
    const at=Date.parse(when);
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/.test(when)||!Number.isFinite(at)||at<=Date.now())throw Error('future_absolute_time_with_offset_required');
    // Date.parse can normalize an impossible civil date. Round-trip in the supplied offset.
    const z=when.endsWith('Z')?0:(when.at(-6)==='-'?-1:1)*(Number(when.slice(-5,-3))*60+Number(when.slice(-2)));
    const wall=new Date(at+z*60000).toISOString();
    if(wall.slice(0,when.length-(when.endsWith('Z')?1:6))!==when.slice(0,when.endsWith('Z')?-1:-6))throw Error('invalid_calendar_time');
    if(!text.trim()||Buffer.byteLength(text)>512)throw Error('short_text_required');
    const scope=await identity();
    if(at<=Date.now())throw Error('reminder_time_already_passed');
    const id=randomUUID();
    mkdirSync(record(id),{recursive:true,mode:0o700});
    const reminder={id,at,text,...scope,...(args[3]==='--verbatim'?{verbatim:true}:{})};
    reminder.delivery=deliveryText(reminder);
    writeFileAtomic(join(record(id),'reminder.json'),JSON.stringify(reminder));
    emit({id,at:new Date(at).toISOString(),status:'pending',delivery_text:reminder.delivery,next_action:'reply_once_to_original_request'});return;
  }
  do {
    for(const r of records()){
      if(Date.now()<r.at||!claim(r.id))continue;
      if(Date.now()-r.at>ttl){finish(r.id,'expired');continue;}
      let current;
      try{current=await identity();}catch{finish(r.id,'failed');continue;}
      if(!matches(r,current)){
        finish(r.id,'failed');continue;
      }
      if(Date.now()-r.at>ttl){finish(r.id,'expired');continue;}
      let status='unknown';
      try {
        const result=await call('/push',{to_user_id:r.owner,reply_binding:r.scope.binding,file_push_scope:r.scope,text:r.delivery??deliveryText(r)});
        if(hasConfirmedHttpMessageId(result))status='confirmed';
        else if(result.status===409&&['binding_scope_changed','file_context_unverified','not_logged_in'].includes(result.data?.error))status='failed';
      }catch{/* The request may have reached the relay. Never retry. */}
      finish(r.id,status);
    }
    if(args[0]==='--once')return;
    await sleep(1000);
  }while(true);
}
main().catch(e=>{console.error('Reminder failed: '+(e.message.startsWith('invalid_arguments:')?e.message:/^[a-z_]+$/.test(e.message)?e.message:'unavailable'));process.exitCode=1;});
