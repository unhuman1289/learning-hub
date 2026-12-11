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

/** The exercise's one deep link to Hồ sơ → Cài đặt cá nhân → Bài Nói; returns the open dialog. */
export async function openSpeakingSettings(page) {
  await page.getByRole('button',{name:'Mở Cài đặt Bài Nói'}).click();
  const dialog=page.getByRole('dialog',{name:'Hồ sơ'});
  await expect(dialog.getByRole('heading',{name:'Bài Nói',exact:true})).toBeFocused();
  return dialog;
}

/** Signs this browser in with the e-mailed code inside Settings; `remember` ticks "Ghi nhớ thiết bị này". */
export async function signInInSettings(page,dialog,{remember=false}={}) {
  await dialog.getByRole('button',{name:'Gửi mã tới email'}).click();
  const code=dialog.getByLabel('Mã trong email',{exact:true});
  await expect(code).toBeVisible();
  await code.fill((await mailbox(page.request)).code);
  const box=dialog.getByRole('checkbox',{name:/Ghi nhớ thiết bị này/});
  await expect(box).not.toBeChecked();
  await expect(dialog.getByText(/Chỉ máy riêng, không chọn trên máy dùng chung/)).toBeVisible();
  if (remember) await box.check();
  await dialog.getByRole('button',{name:'Xác minh'}).click();
}

/** Reads the notice, ticks the one agreement box and switches Speaking on; resolves once the server confirmed it. */
export async function switchOn(dialog) {
  await dialog.getByRole('checkbox',{name:'Tôi đã đọc và đồng ý với các điều trên.'}).check();
  await dialog.getByRole('button',{name:'Bật Bài Nói'}).click();
  await expect(dialog.getByText('Đã bật Bài Nói.',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Tắt Bài Nói'})).toBeVisible();
}

/**
 * Chooses a profile through the API the way the picker does, including the browser's own record of it. Without that
 * record the first hub load announces the profile on its BroadcastChannel and reloads itself once (the picker sets it
 * before its own reload), which would close any dialog a test just opened.
 */
export async function chooseProfile(page,baseURL,id) {
  const reply=await page.request.post('/api/profiles',{data:{action:'select',id},headers:{Origin:baseURL}});
  await page.evaluate(id=>localStorage.setItem('lh-offline-profile',id),id);
  return reply;
}
