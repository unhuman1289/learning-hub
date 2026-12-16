/** Fixed publisher sources; no remote URL, topic label or profile can choose a
 * request. A tag proves the release index saw a version, not that rendered docs
 * are accessible yet or contain any particular licensed material. */
export const versionedPublisherFeeds = [
  {id:'cpython-release-tags',topic:'python',family:'python-control-flow',publisher:'Python Software Foundation',
    endpoint:'https://api.github.com/repos/python/cpython/tags?per_page=30',mode:'tags',floor:[3,14,11]},
  {id:'rust-release-tags',topic:'rust',family:'rust-control-flow',publisher:'The Rust Project',
    endpoint:'https://api.github.com/repos/rust-lang/rust/tags?per_page=30',mode:'tags',floor:[1,98,0]},
  {id:'openai-sdk-release-cache',topic:'ai',family:'ai-openai-agents-sdk-basics',publisher:'OpenAI',
    endpoint:null,mode:'approved-sdk-cache',floor:[0,0,0]},
] as const;
export type PublisherFeed = typeof versionedPublisherFeeds[number];
export const versionedFeedPolicy = {version:'v1',rightsClass:'public-link-metadata-only'} as const;
export type VersionedSourceProposal={
  adapterId:PublisherFeed['id'];topic:PublisherFeed['topic'];family:PublisherFeed['family'];publisher:string;
  version:string;url:string; retrievedAt:string; immutableTagCommit?:string; publishedAt?:string;
  rights:'awaiting-reuse-review'; disposition:'metadata-proposal';
};
const syntax=/^(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})\.(?:0|[1-9]\d{0,6})$/;
const sha=/^[a-f0-9]{40}$/;
const day=86_400_000;
const maxBytes=256*1024;
const compare=(a:readonly number[],b:readonly number[])=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2];
const numbers=(input:string)=>input.split('.').map(Number);
const date=(x:unknown)=>typeof x==='string' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x ? x : null;
function candidateUrl(feed:PublisherFeed,version:string){
  if(!syntax.test(version))return;
  const semver=numbers(version);
  if(compare(semver,feed.floor)<=0)return;
  switch(feed.id){
    case 'cpython-release-tags':
      // This feed updates the already reviewed 3.14 teaching track only.
      return semver[0]===3&&semver[1]===14 ? 'https://docs.python.org/release/'+version+'/tutorial/controlflow.html' : undefined;
    case 'rust-release-tags':
      return semver[0]===1 ? 'https://doc.rust-lang.org/'+version+'/book/ch03-05-control-flow.html' : undefined;
    case 'openai-sdk-release-cache':
      return 'https://github.com/openai/openai-agents-python/releases/tag/v'+version;
  }
}
function makeProposal(feed:PublisherFeed,version:string,retrievedAt:string) {
  const url=candidateUrl(feed,version);
  return url ? {adapterId:feed.id,topic:feed.topic,family:feed.family,publisher:feed.publisher,version,url,retrievedAt,
    rights:'awaiting-reuse-review',disposition:'metadata-proposal'} as const : undefined;
}

function newest(feed:PublisherFeed,proposals:VersionedSourceProposal[],knownUrls:ReadonlySet<string>){
  let newestKnown:readonly number[]=feed.floor;
  for(const url of knownUrls){
    const version=url.match(/\/(?:v)?(\d+\.\d+\.\d+)(?:\/|$)/)?.[1];
    if(version&&candidateUrl(feed,version)===url&&compare(numbers(version),newestKnown)>0)newestKnown=numbers(version);
  }
  const first=new Map<string,VersionedSourceProposal>(), conflicted=new Set<string>();
  for(const item of proposals){
    if(compare(numbers(item.version),newestKnown)<=0||knownUrls.has(item.url)||conflicted.has(item.url))continue;
    const old=first.get(item.url);
    if(old && (old.immutableTagCommit!==item.immutableTagCommit||old.publishedAt!==item.publishedAt)){
      first.delete(item.url);conflicted.add(item.url);continue;
    }
    if(!old)first.set(item.url,item);
  }
  return [...first.values()].sort((a,b)=>compare(numbers(b.version),numbers(a.version))).slice(0,3);
}

export async function collectPublisherTagProposals(feed:PublisherFeed,fetcher:typeof fetch,time:Date,knownUrls:ReadonlySet<string>){
  if(feed.mode!=='tags'||!Number.isFinite(+time))return [];
  const response=await fetcher(feed.endpoint,{
    method:'GET',credentials:'omit',redirect:'manual',referrerPolicy:'no-referrer',
    headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},
    signal:AbortSignal.timeout(5_000),
  });
  const mime=response.headers.get('content-type')?.split(';')[0]?.trim();
  if(response.status!==200||!response.body||response.redirected||response.headers.has('location')||
    (response.url&&response.url!==feed.endpoint)||(mime!=='application/json'&&mime!=='application/vnd.github+json')){
    await response.body?.cancel();throw new Error('Public metadata feed unavailable');
  }
  const bytes=new Uint8Array(maxBytes);
  const reader=response.body.getReader();
  let length=0;
  try {
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      if(length+item.value.length>maxBytes){
        await reader.cancel();throw new Error('Public metadata feed exceeds bound');
      }
      bytes.set(item.value,length);length+=item.value.length;
    }
  }finally{reader.releaseLock();}
  const raw:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));
  if(!Array.isArray(raw)||raw.length>30)throw new Error('Unexpected public metadata envelope');
  const found:VersionedSourceProposal[]=[];
  for(const row of raw){
    if(typeof row?.name!=='string'||typeof row?.commit?.sha!=='string'||!sha.test(row.commit.sha))continue;
    if(feed.id==='cpython-release-tags'&&!row.name.startsWith('v'))continue;
    const proposal=makeProposal(feed,feed.id==='cpython-release-tags'?row.name.slice(1):row.name,time.toISOString());
    if(proposal)found.push({...proposal,immutableTagCommit:row.commit.sha});
  }
  return newest(feed,found,knownUrls);
}

/** Only the existing fixed official SDK release index and its old pilot do
 * network collection. This adapter may re-read verified public link metadata
 * after its own gate; it cannot start the pilot or reuse scoped learner state. */
export function sdkCacheProposals(feed:PublisherFeed,rows:readonly Record<string,unknown>[],time:Date,knownUrls:ReadonlySet<string>){
  if(feed.mode!=='approved-sdk-cache'||!Number.isFinite(+time)||rows.length>30)return [];
  const found:VersionedSourceProposal[]=[];
  for(const row of rows){
    if(typeof row.tag!=='string'||!row.tag.startsWith('v'))continue;
    const publishedAt=date(row.published_at),retrievedAt=date(row.retrieved_at);
    if(!publishedAt||!retrievedAt||publishedAt>retrievedAt||Date.parse(retrievedAt)>+time||+time-Date.parse(publishedAt)>90*day)continue;
    const proposal=makeProposal(feed,row.tag.slice(1),retrievedAt);
    if(proposal&&proposal.url===row.url)found.push({...proposal,publishedAt});
  }
  return newest(feed,found,knownUrls);
}

/** Recheck stored proposals; only our exact canonical links and public fields
 * survive backup/restoration or cached handoff. No external data is trusted. */
export function normalizeVersionedProposals(feed:PublisherFeed,raw:unknown,knownUrls:ReadonlySet<string>){
  try{
    if(typeof raw!=='string')return [];
    const object=JSON.parse(raw);
    if(object?.version!==1||!Array.isArray(object.proposals)||object.proposals.length>3)return [];
    const found:VersionedSourceProposal[]=[];
    for(const row of object.proposals){
      const at=date(row?.retrievedAt);
      if(!at||typeof row?.version!=='string')return [];
      const proposal=makeProposal(feed,row.version,at);
      if(!proposal||['adapterId','topic','family','publisher','url','rights','disposition'].some(k=>row[k]!==proposal[k as keyof typeof proposal]))return [];
      if(feed.mode==='tags'){
        if(typeof row.immutableTagCommit!=='string'||!sha.test(row.immutableTagCommit))return [];
        found.push({...proposal,immutableTagCommit:row.immutableTagCommit});
      }else{
        const publishedAt=date(row.publishedAt);
        if(!publishedAt||publishedAt>at)return [];
        found.push({...proposal,publishedAt});
      }
    }
    return newest(feed,found,knownUrls);
  }catch{return [];}
}
