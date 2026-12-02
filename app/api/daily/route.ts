import {readCurrentV2} from '../../../lib/lesson-v2/daily';
import {getHubUser} from '../../../lib/auth/session';
import {readBackupStatus} from '../../../lib/backup-store';
import {storage} from '../../../db/storage';
import {resolveLearner} from '../../../lib/access';
export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store'};
// GET ?learner=<id> lets a guardian or admin read another learner's current lessons; backup status is the admin's own.
export async function GET(req:Request){
 const user=await getHubUser();
 if(!user)return Response.json({error:'Sign in required'},{status:401,headers});
 try{
  const db=storage();
  const learnerId=await resolveLearner(db,user,req,'read_work');
  if(learnerId instanceof Response)return learnerId;
  const admin = user.role === 'admin' && learnerId === user.id;
  const [v2Active, backup] = await Promise.all([
   readCurrentV2(db, learnerId),
   admin ? readBackupStatus(db) : { lastCreatedAt: null, due: false },
  ]);
  return Response.json({ v2Active, backup, active: [], history: [] }, { headers });
 }catch(e){console.error(e);return Response.json({error:'Không tải được bài học. Hãy thử lại.'},{status:503,headers});}
}
