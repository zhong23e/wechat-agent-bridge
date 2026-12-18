import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createMcpHandler } from '../adapters/mcp-server.mjs';

const root=new URL('../',import.meta.url);
const read=name=>readFileSync(new URL(name,root),'utf8');

test('documented private MCP request sequence is schema-correct after placeholders are filled, without any live call',async()=>{
  const recipe=read('examples/mcp-private-workflow.jsonl').trim().split(/\r?\n/).map(x=>JSON.parse(x));
  assert.equal(recipe[0].method,'initialize');
  assert.equal(recipe[1].method,'notifications/initialized');
  assert.equal(recipe[2].method,'tools/list');
  const ids=recipe.filter(x=>x.id!==undefined).map(x=>x.id);
  assert.equal(new Set(ids).size,ids.length);
  assert.ok(recipe.every(x=>x.jsonrpc==='2.0'));
  const receive='wechat_read_retained_inbox',status='wechat_retained_reply_status';
  assert.deepEqual(recipe.slice(3).map(x=>x.params.name),[
    'wechat_inbox_status',receive,'wechat_download_attachment',status,'wechat_reply_retained_text',status,'wechat_ack_inbox',
  ]);
  const handler=createMcpHandler({relayCall:()=>assert.fail('the example check must never contact the relay')});
  const schema=await handler({jsonrpc:'2.0',id:50,method:'tools/list'});
  const names=new Map(schema.result.tools.map(t=>[t.name,t.inputSchema]));
  const binding='a'.repeat(64), id='01234567-89ab-cdef-0123-456789abcdef';
  const fill=value=>Array.isArray(value)?value.map(fill):value==='REPLACE_WITH_SNAPSHOT_BINDING'?binding:value==='REPLACE_WITH_SELECTED_RECEIPT'?id:value;
  function check(rule,value){
    if(rule.type==='array'){assert.ok(Array.isArray(value));for(const element of value)check(rule.items,element);}
    if(rule.type==='integer'){assert.ok(Number.isSafeInteger(value));assert.ok(value>=(rule.minimum??0) && value<=(rule.maximum??1e9));}
    if(rule.type==='string'){assert.equal(typeof value,'string');if(rule.pattern)assert.match(value,new RegExp(rule.pattern));}
    if(rule.enum)assert.ok(rule.enum.includes(value));
  }
  for(const {params} of recipe.slice(3)){
    const spec=names.get(params.name);
    assert.ok(spec,params.name);
    for(const key of spec.required??[])assert.ok(Object.hasOwn(params.arguments,key),params.name+' '+key);
    for(const [key,value] of Object.entries(params.arguments)){
      assert.ok(Object.hasOwn(spec.properties,key),params.name+' '+key);
      check(spec.properties[key],fill(value));
    }
  }
  assert.equal(recipe.find(x=>x.params?.name===receive).params.arguments.projection,'redacted');
  assert.equal(recipe.find(x=>x.params?.name===receive).params.arguments.scope,'owner-private');
  assert.deepEqual(recipe.find(x=>x.params?.name==='wechat_inbox_status').params.arguments,{scope:'owner-private'});
  assert.deepEqual(recipe.at(-1).params.arguments.ids,['REPLACE_WITH_SELECTED_RECEIPT']);
  assert.doesNotMatch(JSON.stringify(recipe),/RELAY_TOKEN|bot_token|context_token|to_user_id/);
});

test('bilingual MCP runbooks link to their executable example references without missing local paths',()=>{
  for(const name of ['docs/mcp-workflow.md','docs/mcp-workflow.zh.md']){
    const contents=read(name);
    assert.match(contents,/mcp-private-workflow\.jsonl/);
    assert.match(contents,/npm run demo -- --mcp/);
    assert.match(contents,/confirmation_unknown/);
    for(const match of contents.matchAll(/\]\(([^\s)]+)\)/g)){
      assert.ok(existsSync(new URL(match[1],new URL(name,root))),name+': '+match[1]);
    }
  }
  assert.match(read('README.md'),/docs\/mcp-workflow\.md/);
  assert.match(read('README.zh.md'),/docs\/mcp-workflow\.zh\.md/);
});
