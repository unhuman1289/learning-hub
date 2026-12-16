/** Offline; one explicitly selected review file only. Output is a proposed
 * release patch packet, never automatically written into sources. */
import { readFileSync,statSync } from 'node:fs';
import { makeOfflineVersionReview } from '../lib/knowledge/offline-version-review.ts';
try {
  const [path]=process.argv.slice(2);
  if(!path||process.argv.length!==3||!statSync(path).isFile()||statSync(path).size>32*1024)
    throw new Error('Provide exactly one bounded local review JSON file');
  console.log(JSON.stringify(await makeOfflineVersionReview(JSON.parse(readFileSync(path,'utf8')),new Date()),null,2));
} catch (error) {
  // Never reflect a malformed or private payload.
  console.error(error instanceof Error && !['ZodError','SyntaxError','TypeError'].includes(error.name) &&
    !Object.hasOwn(error,'path') ? error.message : 'Invalid reviewed edition file');
  process.exitCode=1;
}
