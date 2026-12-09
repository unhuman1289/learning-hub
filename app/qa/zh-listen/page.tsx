import { ZH_LISTEN } from '../../../lib/qa/de-listen';
import { fixture } from '../../../lib/qa/zh-listen-fixture';
import { renderListeningPage, type ListeningPageProps } from '../listening-page';

export const dynamic = 'force-dynamic';

export default function QaMandarinListeningPage(props: ListeningPageProps) {
  return renderListeningPage(props, {
    canary: ZH_LISTEN,
    item: fixture,
    heading: 'Nghe tiếng Trung phổ thông',
    audioPath: '/api/qa/zh-listen/audio/',
    preparePath: '/api/admin/qa/zh-listen/prepare',
    lang: 'zh-CN',
  });
}
