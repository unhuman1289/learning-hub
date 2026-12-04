import type { Metadata, Viewport } from 'next';
import './globals.css';
import { OfflineClient } from './hub/offline-client';
export const metadata:Metadata={title:'Learning Hub',description:'Học có hướng. Nghiên cứu có dấu vết. Một không gian cho cả nhà.',referrer:'strict-origin',manifest:'/manifest.webmanifest',icons:{icon:[{url:'/favicon.svg',type:'image/svg+xml'},{url:'/icon-192.png',sizes:'192x192',type:'image/png'}],apple:[{url:'/apple-touch-icon.png',sizes:'180x180',type:'image/png'}]}};
export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f1ede6' },
    { media: '(prefers-color-scheme: dark)', color: '#25211c' },
  ],
};
export default function Layout({children}:{children:React.ReactNode}){return <html lang="vi"><body>{children}<OfflineClient /></body></html>}
