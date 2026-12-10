// Test-only catalog: the reviewed catalog plus a synthetic later revision of one
// family, to exercise a release that ships a newer edition. It is not a
// reviewed source, never ships, and is loaded only through a test resolve hook.
import { publicBundles as reviewed } from '../../lib/knowledge/public-bundle-catalog.ts';

const r1 = reviewed['python-control-flow-r1'];
export const publicBundles = {
  ...reviewed,
  'python-control-flow-r2': {
    ...r1,
    source: { ...r1.source, retrievedAt: '2026-12-11T08:00:00Z', versionLabel: 'Python 3 tutorial (synthetic test revision)' },
    notes: [
      r1.notes[0],
      { heading: 'Python: for, range và break', body: 'Bản thử nghiệm r2. Vòng lặp for đi qua từng phần tử; range dừng trước cận kết thúc. Break dừng vòng lặp gần nhất, continue sang lượt kế tiếp.' },
    ],
  },
};
