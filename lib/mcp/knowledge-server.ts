import {McpServer} from '@modelcontextprotocol/server';
import {knowledgeTools,callKnowledgeTool} from '../knowledge/tools.ts';
import {ApiError} from '../api-error.ts';

export function knowledgeServer(db:Parameters<typeof callKnowledgeTool>[0], principal:Parameters<typeof callKnowledgeTool>[1]) {
  const server=new McpServer({name:'Learning Hub — Cloudflare',version:'1.1.0'});
  for(const name of Object.keys(knowledgeTools) as (keyof typeof knowledgeTools)[]){
    const {schema,description,read}=knowledgeTools[name];
    server.registerTool('hub2_kb_'+name,{description,inputSchema:schema,annotations:{readOnlyHint:read,destructiveHint:!read,idempotentHint:read,openWorldHint:false}},async(args:unknown)=>{
      try {
        const result=await callKnowledgeTool(db,principal,name,args);
        return {content:[{type:'text' as const,text:JSON.stringify(result)}],structuredContent:result};
      } catch(error) {
        const result={status:error instanceof ApiError?error.status:500,error:error instanceof ApiError?error.message:'Đọc lại lịch sử trước khi thử lại.'};
        return {content:[{type:'text' as const,text:JSON.stringify(result)}],structuredContent:result,isError:true};
      }
    });
  }
  return server;
}
