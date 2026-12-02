'use client';
import {useState} from 'react';
import {Download,Database} from 'lucide-react';
import type {BackupStatus} from '../lib/daily-types';
const format=(value:string)=>new Date(value).toLocaleString('vi-VN',{timeZone:'Europe/Berlin'});
export default function RunStatus({backup,onBackup,isAdmin=false}:{backup:BackupStatus,onBackup:(createdAt:string)=>void,isAdmin?:boolean}){
 const [downloading,setDownloading]=useState(false),[downloadingR2,setDownloadingR2]=useState(false),[storing,setStoring]=useState(false),[error,setError]=useState(''),[storedMessage,setStoredMessage]=useState('');
 async function download(){
  setDownloading(true);setError('');
  try{
   const response=await fetch('/api/export',{cache:'no-store'});
   const snapshot=await response.json() as {error?:string,format:number,tables?:Record<string,unknown>,exportedAt:string};
   if(!response.ok)throw Error(snapshot.error||'Không tải được bản sao lưu.');
   if(![2,3].includes(snapshot.format)||!snapshot.tables)throw Error('Máy chủ chưa trả bản sao lưu đầy đủ.');
   const blob=new Blob([JSON.stringify(snapshot,null,2)],{type:'application/json'});
   const url=URL.createObjectURL(blob),a=document.createElement('a');
   a.href=url;a.download=`learning-hub-backup-${snapshot.exportedAt.slice(0,10)}.json`;a.click();
   setTimeout(()=>URL.revokeObjectURL(url),1000);onBackup(snapshot.exportedAt);
  }catch(e){setError((e as Error).message);}finally{setDownloading(false);}
 }
 async function storeInR2(){
  setStoring(true);setError('');setStoredMessage('');
  try{
   const response=await fetch('/api/admin/backup',{method:'POST',cache:'no-store'});
   const result=await response.json() as {error?:string,createdAt?:string,retentionWarning?:boolean};
   if(!response.ok||!result.createdAt)throw Error(result.error||'Chưa xác nhận bản sao được lưu.');
   onBackup(result.createdAt);
   setStoredMessage(result.retentionWarning?'Đã lưu bản sao; cần kiểm tra phần giữ bản cũ.':'Đã lưu bản sao riêng trên Cloudflare R2.');
  }catch(e){setError((e as Error).message);}finally{setStoring(false);}
 }
 async function downloadR2(){
  setDownloadingR2(true);setError('');setStoredMessage('');
  try{
   const response=await fetch('/api/admin/backup',{cache:'no-store'});
   if(!response.ok){const result=await response.json() as {error?:string};throw Error(result.error||'Không tải được bản sao R2.');}
   const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');
   a.href=url;a.download=`learning-hub-r2-${new Date().toISOString().slice(0,10)}.json`;a.click();
   setTimeout(()=>URL.revokeObjectURL(url),1000);setStoredMessage('Đã tải bản sao mới nhất từ Cloudflare R2.');
  }catch(e){setError((e as Error).message);}finally{setDownloadingR2(false);}
 }
 return <div className="run-status">
  <div className="run-overview"><div><p className="muted">{backup.lastCreatedAt?`Bản sao gần nhất được tạo: ${format(backup.lastCreatedAt)}`:'Chưa có bản sao lưu được xác nhận.'}{backup.due?' · Đến lúc sao lưu tuần này.':''}</p></div>{isAdmin&&<div className="backup-actions"><button className="backup-button" onClick={()=>void storeInR2()} disabled={storing}><Database size={16} aria-hidden="true"/>{storing?'Đang lưu lên R2…':'Tạo bản sao trên Cloudflare'}</button><button className="backup-button" onClick={()=>void downloadR2()} disabled={downloadingR2}><Download size={16} aria-hidden="true"/>{downloadingR2?'Đang tải từ R2…':'Tải bản R2 mới nhất'}</button><button className="backup-button" onClick={()=>void download()} disabled={downloading}><Download size={16} aria-hidden="true"/>{downloading?'Đang tạo file…':'Tải file riêng từ D1'}</button></div>}</div>
  {isAdmin&&<p className="backup-help">Bản sao gồm bài, câu trả lời, ghi chú và tiến độ. File tải xuống là dữ liệu riêng tư; hãy giữ ở nơi an toàn.</p>}
  {storedMessage&&<p className="muted" role="status">{storedMessage}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
 </div>;
}
