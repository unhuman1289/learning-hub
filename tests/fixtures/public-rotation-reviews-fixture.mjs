import { rotationDiscoveryHosts as baselineHosts } from '../../lib/knowledge/public-rotation-reviews.ts';
export const testRotationDiscoveryHosts={...baselineHosts,'python-testing':['docs.python.org']};
export { testRotationDiscoveryHosts as rotationDiscoveryHosts };
export const publicRotationPinnedEditionIds=['python-control-flow-r1'];
export const publicRotationReviews = {
  'python-testing-r1':{
    reviewedAt:'2026-12-16T12:08:03Z',evidenceUrl:'https://docs.python.org/3/license.html',
    publisherHost:'docs.python.org',permission:'link-and-original-summary',decision:'approved',
  },
  'python-numbers-r2':{
    reviewedAt:'2026-12-16T12:08:03Z',evidenceUrl:'https://docs.python.org/3/license.html',
    publisherHost:'docs.python.org',permission:'link-and-original-summary',decision:'approved',
  },
};
