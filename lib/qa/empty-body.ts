export async function hasEmptyBody(body: Request['body']) {
  if (!body) return true;
  if (body.locked) return false;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000); });
    // Workerd can wrap an empty POST in a stream. Bound both the wait and empty chunks.
    for (let reads = 0; reads < 8; reads++) {
      const part = await Promise.race([reader.read(), timeout]);
      if (!part || part.value?.byteLength) return false;
      if (part.done) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
