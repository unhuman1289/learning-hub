import { renderListeningPage, type ListeningPageProps } from '../listening-page';

export const dynamic = 'force-dynamic';

export default function QaListeningPage(props: ListeningPageProps) {
  return renderListeningPage(props);
}
