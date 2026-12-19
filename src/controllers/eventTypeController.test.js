const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const resolve = (rel) => require.resolve(path.join(__dirname, rel));
const stub = (rel, exports) => {
  require.cache[resolve(rel)] = { id: resolve(rel), filename: resolve(rel), loaded: true, exports };
};

// In-memory EventType store
let store;
const makeDoc = (data) => ({
  ...data,
  async save() {
    store[this._id] = this;
    return this;
  }
});
const EventType = {
  async findById(id) {
    return store[id] || null;
  },
  async findByIdAndUpdate(id, update) {
    if (!store[id]) return null;
    Object.assign(store[id], update);
    return store[id];
  },
  async create(data) {
    const doc = makeDoc({ _id: 'new1', iconUrl: '', pendingIconUrl: '', iconStatus: 'none', ...data });
    store[doc._id] = doc;
    return doc;
  }
};

let generator;
stub('../models/EventType.js', EventType);
stub('../utils/apiFeatures.js', class {});
stub('../utils/eventTypeIcon.js', { generateEventTypeIcon: (...args) => generator(...args) });

const controller = require('./eventTypeController');

const call = async (handler, { params = {}, body = {} } = {}) => {
  const res = {
    locals: {},
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  let error = null;
  await new Promise((resolveCall) => {
    const next = (err) => {
      error = err;
      resolveCall();
    };
    const origJson = res.json.bind(res);
    res.json = (payload) => {
      origJson(payload);
      resolveCall();
      return res;
    };
    handler({ params, body, query: {} }, res, next);
  });
  return { res, error };
};

test.beforeEach(() => {
  store = {};
  generator = async () => 'https://bucket/event-type-icons/x.png';
});

test('approve moves the pending icon to iconUrl', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Wedding', iconUrl: '', pendingIconUrl: 'https://p/new.png', iconStatus: 'pending' });
  const { res } = await call(controller.approveEventTypeIcon, { params: { id: 'a' } });
  assert.equal(res.statusCode, 200);
  assert.equal(store.a.iconUrl, 'https://p/new.png');
  assert.equal(store.a.pendingIconUrl, '');
  assert.equal(store.a.iconStatus, 'approved');
});

test('approve without a pending icon is a 400, unknown id is a 404', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Wedding', iconUrl: 'https://p/old.png', pendingIconUrl: '', iconStatus: 'approved' });
  assert.equal((await call(controller.approveEventTypeIcon, { params: { id: 'a' } })).error.statusCode, 400);
  assert.equal((await call(controller.approveEventTypeIcon, { params: { id: 'zzz' } })).error.statusCode, 404);
});

test('reject falls back to none when no approved icon exists', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Eid', iconUrl: '', pendingIconUrl: 'https://p/new.png', iconStatus: 'pending' });
  await call(controller.rejectEventTypeIcon, { params: { id: 'a' } });
  assert.equal(store.a.pendingIconUrl, '');
  assert.equal(store.a.iconStatus, 'none');
});

test('reject keeps the approved icon when one exists', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Eid', iconUrl: 'https://p/old.png', pendingIconUrl: 'https://p/new.png', iconStatus: 'pending' });
  await call(controller.rejectEventTypeIcon, { params: { id: 'a' } });
  assert.equal(store.a.iconUrl, 'https://p/old.png');
  assert.equal(store.a.pendingIconUrl, '');
  assert.equal(store.a.iconStatus, 'approved');
});

test('regenerate stores a new pending icon without touching the live icon', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Diwali', iconUrl: 'https://p/old.png', pendingIconUrl: '', iconStatus: 'approved' });
  let calledWith;
  generator = async (...args) => {
    calledWith = args;
    return 'https://p/regen.png';
  };
  const { res } = await call(controller.regenerateEventTypeIcon, { params: { id: 'a' } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calledWith, ['Diwali', 'a']);
  assert.equal(store.a.pendingIconUrl, 'https://p/regen.png');
  assert.equal(store.a.iconStatus, 'pending');
  assert.equal(store.a.iconUrl, 'https://p/old.png');
});

test('regenerate reports 503 when generation is unavailable and 502 when it fails', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Diwali', iconUrl: '', pendingIconUrl: '', iconStatus: 'none' });
  generator = async () => null;
  const notConfigured = (await call(controller.regenerateEventTypeIcon, { params: { id: 'a' } })).error;
  assert.equal(notConfigured.statusCode, 503);
  assert.match(notConfigured.message, /IMAGE_GEN_API_KEY/);
  generator = async () => {
    const err = new Error('Request failed with status code 403');
    err.response = { data: { error: { message: 'Your organization must be verified' } } };
    throw err;
  };
  const failed = (await call(controller.regenerateEventTypeIcon, { params: { id: 'a' } })).error;
  assert.equal(failed.statusCode, 502);
  assert.match(failed.message, /must be verified/);
  assert.equal(store.a.iconStatus, 'none');
});

test('manual icon is approved immediately and clears any pending icon', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Prom', iconUrl: '', pendingIconUrl: 'https://p/new.png', iconStatus: 'pending' });
  const { res } = await call(controller.setEventTypeIcon, { params: { id: 'a' }, body: { iconUrl: 'https://cdn/x.png' } });
  assert.equal(res.statusCode, 200);
  assert.equal(store.a.iconUrl, 'https://cdn/x.png');
  assert.equal(store.a.pendingIconUrl, '');
  assert.equal(store.a.iconStatus, 'approved');

  const bad = await call(controller.setEventTypeIcon, { params: { id: 'a' }, body: { iconUrl: 'javascript:alert(1)' } });
  assert.equal(bad.error.statusCode, 400);
});

test('create responds right away and sets the pending icon in the background', async () => {
  let release;
  generator = () => new Promise((r) => (release = () => r('https://p/bg.png')));
  const { res } = await call(controller.createEventType, { body: { name: 'Birthday' } });
  assert.equal(res.statusCode, 201);
  assert.equal(store.new1.iconStatus, 'none');

  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(store.new1.pendingIconUrl, 'https://p/bg.png');
  assert.equal(store.new1.iconStatus, 'pending');
});

test('create still succeeds and stays at none when generation fails', async () => {
  generator = async () => {
    throw new Error('api down');
  };
  const { res } = await call(controller.createEventType, { body: { name: 'Birthday' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(res.statusCode, 201);
  assert.equal(store.new1.iconStatus, 'none');
  assert.equal(store.new1.pendingIconUrl, '');
});

test('PATCH with only a name still validates', async () => {
  store.a = makeDoc({ _id: 'a', name: 'Old', iconUrl: '', pendingIconUrl: '', iconStatus: 'none' });
  const { res, error } = await call(controller.updateEventType, { params: { id: 'a' }, body: { name: 'New name' } });
  assert.equal(error, null);
  assert.equal(res.statusCode, 200);
  assert.equal(store.a.name, 'New name');
  assert.equal(store.a.iconStatus, 'none');
});
