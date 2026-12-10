import {expect} from '@playwright/test';

// Shared by the owner-pilot specs. Synthetic Live provider, fake mic and peer; mail is captured by the local fixture.
export const assigned='la_99999999999999999999';
export const ownerBook='sub_88888888888888888888';
// The fixture Worker captures the one-time code e-mail in memory (scripts/dev-profiles.mjs); no mail leaves the machine.
export const mailbox=async request=>(await (await request.get('/__fixture/owner-mail')).json());
export const resetMail=async(request,extra={})=>expect((await request.post('/__fixture/owner-mail',{data:{reset:true,...extra}})).status()).toBe(200);
export const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
export const consent={microphone:true,retention:'openai-standard-30d'};

export async function fakePeer(page) {
  await page.addInitScript(()=>{
    window.__micRequests=0;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      window.__micRequests++;
      const track={enabled:true,stopped:false,stop(){this.stopped=true;}};
      window.__fakeMic=track;
      return {getTracks:()=>[track],getAudioTracks:()=>[track]};
    }}});
    HTMLMediaElement.prototype.play=async()=>{};
    HTMLMediaElement.prototype.pause=()=>{};
    window.AudioContext=class {
      state='running';
      createAnalyser(){return {fftSize:512,getByteTimeDomainData(samples){samples.fill(128);}};}
      createMediaStreamSource(){return {connect(){}};}
      async resume(){}
      async close(){}
    };
    window.__peers=[];
    window.RTCPeerConnection=class {
      constructor(){window.__peers.push(this);}
      iceGatheringState='complete';
      connectionState='new';
      createDataChannel(){return {};}
      addTrack(){}
      async createOffer(){return {type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}
      async setLocalDescription(description){this.localDescription=description;}
      async setRemoteDescription(){this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});}
      close(){this.closed=true;this.connectionState='closed';}
    };
    window.__link=state=>{const peer=window.__peers.at(-1);peer.connectionState=state;peer.onconnectionstatechange?.();};
  });
}
