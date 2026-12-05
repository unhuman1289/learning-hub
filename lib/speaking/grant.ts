import { cookie, readCookie, signValue, verifyValue } from '../household.ts';
import { sha256Hex } from '../hash.ts';

export const speakingGrantCookie='lh_speaking_grant';
const grantSeconds=8*60;
const admissionWindow=60_000;
type GrantScope={learner:string;subject:string;request:string};

export async function correctAdultCode(expected:string|undefined,provided:string) {
  if (!expected || expected.length<12 || expected.length>128 || provided.length<12 || provided.length>128) return false;
  const [left,right]=await Promise.all([sha256Hex(expected),sha256Hex(provided)]);
  let difference=0;
  for (let index=0;index<left.length;index++) difference|=left.charCodeAt(index)^right.charCodeAt(index);
  return difference===0;
}

export async function issueSpeakingGrant(secret:string|undefined,scope:GrantScope,now:number,secure:boolean) {
  return cookie(speakingGrantCookie,await signValue(secret,JSON.stringify([scope.learner,scope.subject,scope.request,now])),grantSeconds,secure);
}

export async function validSpeakingGrant(secret:string|undefined,header:string|null,scope:GrantScope,now:number,starting=false) {
  const grant=await verifyValue(secret,readCookie(header,speakingGrantCookie));
  if (!grant) return false;
  try {
    const [learner,subject,request,issued]=JSON.parse(grant);
    return learner===scope.learner && subject===scope.subject && request===scope.request &&
      typeof issued==='number' && now>=issued && now-issued<(starting ? admissionWindow : grantSeconds*1000);
  } catch { return false; }
}
