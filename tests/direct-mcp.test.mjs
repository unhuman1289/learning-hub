import {test} from 'node:test';import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
function seed(){const db=memoryDb();
 for(const id of ['owner','other'])db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,created_at,updated_at,status,role) VALUES(?,?,?,1,1,1,'active','learner')").run(id,'QA',id+'@example.test');
 db.sqlite.prepare("INSERT INTO oauthClient(id,clientId,redirectUris,disabled) VALUES('app','chatgpt-qa','[]',0)").run();
 db.sqlite.prepare("INSERT INTO oauthConsent(id,clientId,userId,scopes,createdAt,updatedAt) VALUES('consent','chatgpt-qa','owner','[\"hub:plan\"]',1,1)").run();return db;}
test('OAuth migration is additive and protects persisted consent/token ownership with foreign keys',()=>{const db=seed();assert(db.sqlite.prepare("PRAGMA foreign_key_list('oauthConsent')").all().some(r=>r.table==='user'));assert(db.sqlite.prepare("PRAGMA index_list('oauthClient')").all().some(r=>r.unique));db.sqlite.close();});

import {allowedRegistration,isChatGptCallback} from '../lib/mcp/policy.ts';
test('OAuth callback allowlist rejects off-host, credentials, query, and lookalike addresses',()=>{
 assert(isChatGptCallback('https://chatgpt.com/connector_platform_oauth_redirect'));assert(isChatGptCallback('https://chatgpt.com/connector/oauth/qa-learning-hub'));
 for(const uri of ['https://chatgpt.com.evil.test/connector/oauth/x','http://chatgpt.com/connector/oauth/x','https://chatgpt.com:444/connector/oauth/x','https://foo@chatgpt.com/connector/oauth/x','https://chatgpt.com/connector/oauth/x?next=evil','https://chatgpt.com/connector/oauth/x#frag'])assert.equal(isChatGptCallback(uri),false);
});
test('public registration cannot fetch attacker-controlled JWKS or select arbitrary callbacks',()=>{
 const base={redirect_uris:['https://chatgpt.com/connector/oauth/qa'],token_endpoint_auth_method:'none'};assert(allowedRegistration(base));
 assert(!allowedRegistration({...base,jwks_uri:'http://127.0.0.1/private'}));assert(!allowedRegistration({...base,token_endpoint_auth_method:'private_key_jwt'}));assert(!allowedRegistration({...base,redirect_uris:['https://evil.test/return']}));
});

import {readBoundedText} from '../lib/mcp/body.ts';
test('public request bodies are bounded by bytes even without Content-Length',async()=>{
 const oversized=new Request('https://example.test',{method:'POST',body:'đ'.repeat(5)});
 assert.equal(await readBoundedText(oversized,8),null);
 const allowed=new Request('https://example.test',{method:'POST',body:'đ'.repeat(4)});
 assert.equal(await readBoundedText(allowed,8),'đ'.repeat(4));
});
test('declared oversized request is rejected before reading its body',async()=>{
 const request=new Request('https://example.test',{method:'POST',headers:{'Content-Length':'999'},body:'small'});
 assert.equal(await readBoundedText(request,8),null);assert.equal(request.bodyUsed,false);
});

import {knowledgePrincipal,callKnowledgeTool,knowledgeTools} from '../lib/knowledge/tools.ts';
for (const mode of ['blocked','child','disabled','revoked','other-user']) test('Knowledge OAuth rejects '+mode,async t=>{
 const db=seed();t.after(()=>db.sqlite.close());
 db.sqlite.prepare("UPDATE user SET role='admin' WHERE id='owner'").run();
 db.sqlite.prepare("UPDATE oauthConsent SET scopes=?").run('["hub:knowledge"]');
 if(mode==='blocked')db.sqlite.prepare("UPDATE user SET status='blocked' WHERE id='owner'").run();
 if(mode==='child')db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES('owner','child','t')").run();
 if(mode==='disabled')db.sqlite.prepare("UPDATE oauthClient SET disabled=1").run();
 if(mode==='revoked')db.sqlite.prepare("DELETE FROM oauthConsent").run();
 if(mode==='other-user'){db.sqlite.prepare("UPDATE user SET role='admin' WHERE id='other'").run();}
 await assert.rejects(knowledgePrincipal(db,mode==='other-user'?'other':'owner','chatgpt-qa',['hub:knowledge']),{status:403});
});
test('MCP exposes Knowledge tools and rejects the retired planner',async t=>{
 const db=seed();t.after(()=>db.sqlite.close());
 const {createMcpHandler}=await import('@modelcontextprotocol/server');
 const {knowledgeServer}=await import('../lib/mcp/knowledge-server.ts');
 const handler=createMcpHandler(()=>knowledgeServer(db, {clientId:'fixture'}),{legacy:'stateless'});
 const rpc=async(method,params)=>{
  const res=await handler.fetch(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json','accept':'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}));
  assert.equal(res.status,200); const payload=(await res.text()).split('\n').find(line=>line.startsWith('data: ')); return JSON.parse(payload.slice(6));
 };
 const list=await rpc('tools/list',{});
 assert.deepEqual(list.result.tools.map(tool=>tool.name).sort(),Object.keys(knowledgeTools).map(name=>'hub2_kb_'+name).sort());
 const inventory=await rpc('tools/call',{name:'hub2_kb_inventory',arguments:{}});
 assert.equal(inventory.result.isError,undefined);
 assert(inventory.result.structuredContent);
 const call=await rpc('tools/call',{name:'hub2_lease_plan',arguments:{}});
 assert.equal(call.error.code,-32602); assert.match(call.error.message,/not found/i);
});
test('Knowledge OAuth requires an active adult administrator and current consent',async()=>{
 const db=seed();
 await assert.rejects(knowledgePrincipal(db,'owner','chatgpt-qa',['hub:knowledge']),{status:403});
 db.sqlite.prepare("UPDATE user SET role='admin' WHERE id='owner'").run();
 await assert.rejects(knowledgePrincipal(db,'owner','chatgpt-qa',['hub:knowledge']),{status:403});
 db.sqlite.prepare("UPDATE oauthConsent SET scopes=?").run('["hub:knowledge"]');
 await assert.rejects(knowledgePrincipal(db,'owner','chatgpt-qa',['hub:plan']),{status:403});
 const client=await knowledgePrincipal(db,'owner','chatgpt-qa',['hub:knowledge']);
 assert.deepEqual(Object.keys(client),['clientId']);
 const writes=db.sqlite.prepare('SELECT total_changes() AS n').get().n;
 for(const [name,tool] of Object.entries(knowledgeTools))if(tool.read)
   await callKnowledgeTool(db,client,name,name==='search'?{query:'Deutsch',subjectId:'none'}:{});
 assert.equal(db.sqlite.prepare('SELECT total_changes() AS n').get().n,writes);
 db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES('owner','child','t')").run();
 await assert.rejects(knowledgePrincipal(db,'owner','chatgpt-qa',['hub:knowledge']),{status:403});
 db.sqlite.close();
});

import {authorizationMetadata, mcpScopes} from '../lib/mcp/metadata.ts';
test('production MCP advertises and accepts only the Knowledge OAuth task scope',()=>{
 const scopes=mcpScopes;
 assert.deepEqual(scopes,['openid','offline_access','hub:knowledge']);
 assert.deepEqual(authorizationMetadata('https://learn.unhuman.cc').scopes_supported,scopes);
 assert(!mcpScopes.includes('hub:plan'));
 assert(!mcpScopes.includes('hub:assess'));
});
