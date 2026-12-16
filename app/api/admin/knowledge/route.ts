import { env } from 'cloudflare:workers';
import { bundleGrantProfiles, bundleUsePaused, bundleOwnerSetup, requireBundleOwner, setBundleGrant, setBundleUsePaused } from '../../../../lib/knowledge/public-bundle-owner';
import { z } from 'zod';
import { getHubUser } from '../../../../lib/auth/session';
import { storage } from '../../../../db/storage';
import { apiFailure } from '../../../../lib/api-error';
import { countNotebookKnowledgeCoverage, history, inventory, listGaps, recordGap, selectedPublicEditions } from '../../../../lib/knowledge/service';
import { callKnowledgeTool } from '../../../../lib/knowledge/tools';
import { latestKnowledgeWeekly } from '../../../../lib/knowledge/weekly';
import { bundlePrincipal, publicBundles, publicSharedBundleIds } from '../../../../lib/knowledge/public-bundles';
import { identifier, parse, text } from '../../../../lib/knowledge/policy';

const headers = {'Cache-Control':'private, no-store'};
const proof=z.string().regex(/^[a-f0-9]{64}$/);
const commands = z.discriminatedUnion('action', [
  // Reviewed public references are on by default; the owner may only stop or restore them.
  z.strictObject({action:z.literal('restore_reviewed_sources'),learnerId:identifier,proof}),
  z.strictObject({action:z.literal('revoke_reviewed_sources'),learnerId:identifier,proof}),
  z.strictObject({action:z.literal('set_reviewed_sources_pause'),paused:z.boolean(),proof}),
  z.strictObject({action:z.literal('rollback'),toSeq:z.number().int().positive(),reason:text(300)}),
  z.strictObject({action:z.literal('wont_fix'),gapId:identifier,note:text(300),clientChangeId:identifier}),
  z.strictObject({action:z.literal('gap'),subjectId:identifier,question:text(300),why:text(300),priority:z.enum(['normal','high'])}),
]);
export const dynamic = 'force-dynamic';

export async function GET() {
  const user=await getHubUser();
  if(user?.role!=='admin')return Response.json({error:'Cần quyền quản trị.'},{status:403,headers});
  try {
    const db=storage();
    const [summary,log,gaps,coverage,weeklyMaintenance,selected]=await Promise.all([inventory(db),history(db,100),listGaps(db,'open',30),
      countNotebookKnowledgeCoverage(db),latestKnowledgeWeekly(db),selectedPublicEditions(db)]);
    const ownerReady=Boolean(await bundleOwnerSetup(db,user,env.KNOWLEDGE_BUNDLE_OWNER));
    const [bundleProfiles,publicSourcesPaused]=await Promise.all([ownerReady ? bundleGrantProfiles(db) : [],bundleUsePaused(db)]);
    const publicBundleCatalog=publicSharedBundleIds.map(id=>({id,title:publicBundles[id].source.title,url:publicBundles[id].source.url,
      publisher:publicBundles[id].source.publisher,version:publicBundles[id].source.versionLabel,topicKey:publicBundles[id].topicKey,
      selected:selected.has(bundlePrincipal(id))}));
    const since=new Date(Date.now()-7*86400000).toISOString();
    const {results:weekly=[]}=await db.prepare(`SELECT action,count(*) AS count FROM knowledge_changes
      WHERE created_at>=? GROUP BY action`).bind(since).all();
    return Response.json({summary,log,gaps,weekly,coverage,weeklyMaintenance,publicBundleCatalog,ownerReady,bundleProfiles,publicSourcesPaused},{headers});
  } catch(error) {return apiFailure(error,'Chưa mở được mục Tri thức.',headers);}
}

export async function POST(req:Request) {
  const user=await getHubUser();
  if(user?.role!=='admin'||req.headers.get('origin')!==new URL(req.url).origin)
    return Response.json({error:'Cần quyền quản trị.'},{status:403,headers});
  try {
    const input=parse(commands,await req.json());
    const db=storage(), client={clientId:'admin:'+user.id};
    if(input.action==='restore_reviewed_sources'||input.action==='revoke_reviewed_sources'||input.action==='set_reviewed_sources_pause')
      await requireBundleOwner(db,user,env.KNOWLEDGE_BUNDLE_OWNER,input.proof);
    if(input.action==='set_reviewed_sources_pause')
      return Response.json(await setBundleUsePaused(db,user.id,input.paused),{headers});
    if(input.action==='restore_reviewed_sources'||input.action==='revoke_reviewed_sources')
      return Response.json(await setBundleGrant(db,user.id,input.learnerId,input.action==='restore_reviewed_sources'),{headers});
    if(input.action==='gap')return Response.json(await recordGap(db,{...input,origin:'admin'}),{headers});
    if(input.action==='rollback')return Response.json(await callKnowledgeTool(db,client,'rollback',{toSeq:input.toSeq,reason:input.reason}),{headers});
    return Response.json(await callKnowledgeTool(db,client,'resolve_gap',{
      gapId:input.gapId,status:'wont_fix',note:input.note,clientChangeId:input.clientChangeId,
    }),{headers});
  } catch(error) {return apiFailure(error,'Chưa lưu được thay đổi tri thức.',headers);}
}
