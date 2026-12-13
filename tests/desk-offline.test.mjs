import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const origin = 'https://desk.test';
const file = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');

function worker() {
  const handlers = new Map(), stores = new Map(), notices = [];
  let activated = false, claimed = false;
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async match(path) { return store.get(path)?.clone(); },
        async addAll(paths) { for (const path of paths) store.set(path, new Response(file(path.slice(1)))); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  runInNewContext(file('sw.js'), {
    URL, Response, caches,
    fetch: async () => { throw new TypeError('Network unavailable'); },
    self: {
      location: { origin },
      addEventListener(name, handler) { handlers.set(name, handler); },
      async skipWaiting() { activated = true; },
      clients: {
        async claim() { claimed = true; },
        async matchAll() { return [{ id: 'tab', postMessage: value => notices.push(value.id) }]; },
      },
    },
  });
  function dispatch(type, data) {
    let task;
    handlers.get(type)({ ...data, waitUntil(promise) { task = promise; } });
    return task;
  }
  function read(path, mode = 'cors') {
    let response;
    dispatch('fetch', {
      request: { url: new URL(path, origin).href, mode, method: 'GET', headers: new Headers({ 'X-LH-Profile': 'demo-a' }) },
      respondWith(value) { response = value; },
    });
    return response;
  }
  return { dispatch, read, stores, notices, active: () => activated && claimed };
}

test('the static worker activates immediately and removes older private caches', async () => {
  const { dispatch, read, stores, active } = worker();
  for (const name of ['lh-today-v1', 'lh-room-v2', 'lh-profile-v1', 'lh-static-old', 'unrelated']) {
    stores.set(name, new Map([['/private-fixture', new Response('Synthetic private progress')]]));
  }
  await dispatch('install');
  await dispatch('activate');
  assert.equal(active(), true);
  assert.deepEqual([...stores.keys()], ['unrelated', 'lh-static-public-__BUILD_ID__']);
  const offline = await (await read('/?trang=tu-sach', 'navigate')).text();
  assert.match(offline, /Kết nối lại/);
  assert.doesNotMatch(offline, /Synthetic private progress|id="items"|id="local-work"/);
  assert.equal(read('/api/today?view=room'), undefined);
  assert.equal(read('/api/today?view=room&learner=demo-b'), undefined);
  assert.equal(read('/api/subjects/sub_fixture?view=book'), undefined);
});

test('the worker relays scope invalidation without a private cache or offline room response', async () => {
  const { dispatch, notices, stores } = worker();
  await dispatch('message', { data: { type: 'room-denied', id: 'demo-a' }, source: { id: 'other-tab' } });
  assert.deepEqual(notices, ['demo-a']);
  for (const type of ['profile', 'today']) {
    assert.equal(dispatch('message', { data: { type, id: 'demo-a' } }), undefined);
  }
  assert.equal(stores.size, 0);
});
