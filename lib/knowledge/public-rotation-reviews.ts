import { licensedRotationReviews } from './public-licensed-rotation-catalogue.ts';

/** Rotation-specific, reviewed additions.
 * A catalog addition here is never globally installed. A review names concrete
 * rights evidence and grants only public links and original summaries.
 * Proposal/search output cannot populate this immutable server inventory. */
export type PublicRotationReview = {
  reviewedAt: string;
  evidenceUrl: string;
  publisherHost: string;
  permission: 'link-and-original-summary';
  decision: 'approved';
};
export const publicRotationReviews: Readonly<Record<string, PublicRotationReview>> = licensedRotationReviews;
/** Explicit pins live with catalog review and remain in the denominator. */
export const publicRotationPinnedEditionIds:readonly string[]=[];
/** Maintainer-owned input allowlist. It is not expanded by a notebook or output.
 * Adapters may only propose URLs from these fixed hosts, never activate them. */
export const rotationDiscoveryHosts: Readonly<Record<string, readonly string[]>> = {
  'de-cefr': ['www.goethe.de'],
  'zh-hsk': ['www.chinesetest.cn'],
  'en-cefr': ['learnenglish.britishcouncil.org'],
  python: ['docs.python.org'],
  rust: ['doc.rust-lang.org'],
};
