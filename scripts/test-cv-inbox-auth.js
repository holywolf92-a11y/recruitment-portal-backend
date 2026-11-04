// Proves every /api/cv-inbox route rejects anonymous callers, and that
// process/retry (which start paid OpenAI + Google Vision parses) never queue
// a job without a valid staff token.
//
// Loads the real src/routes/inbox.ts, src/middleware/auth.ts and
// src/middleware/rbac.ts through ts-node (transpile-only), so it tests the
// source, not a possibly stale dist/ build. Only the database, queue and
// service layers are stubbed.
//
// Run: node --test scripts/test-cv-inbox-auth.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const http = require('node:http');

require('ts-node').register({
  transpileOnly: true,
  project: path.resolve(__dirname, '../tsconfig.json'),
});

const express = require('express');

const ATTACHMENT_ID = '11111111-2222-4333-8444-555555555555';
const MESSAGE_ID = '66666666-7777-4888-8999-000000000000';

// token -> Supabase user + resolved portal role
const USERS = {
  'jwt-recruiter': { user: { id: 'u-recruiter', email: 'r@example.test' }, role: 'worker' },
  'jwt-admin': { user: { id: 'u-admin', email: 'a@example.test' }, role: 'admin' },
  'jwt-partner': { user: { id: 'u-partner', email: 'p@example.test' }, role: 'partner' },
  'jwt-candidate': { user: { id: 'u-candidate', email: 'c@example.test' }, role: 'candidate' },
};
const EXT_TOKEN = 'fal_ext_script-token';
const EXT_TOKEN_USER = 'u-recruiter';

const calls = { enqueue: [], queueAdd: [], createJob: [], deleteAttachment: [], createMessage: [], createAttachment: [] };
function resetCalls() {
  for (const k of Object.keys(calls)) calls[k] = [];
}

// Chainable query stub for supabaseAdminClient().from(...)
function queryStub() {
  const result = { data: [], error: null, count: 0 };
  const q = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') return (resolve) => resolve(result);
        return () => q;
      },
    }
  );
  return q;
}

const dbStub = {
  supabaseAdminClient: () => ({
    from: () => queryStub(),
    auth: {
      async getUser(token) {
        const entry = USERS[token];
        if (!entry) return { data: { user: null }, error: { message: 'invalid JWT' } };
        return { data: { user: entry.user }, error: null };
      },
      admin: {
        async getUserById(id) {
          const entry = Object.values(USERS).find((u) => u.user.id === id);
          return entry ? { data: { user: entry.user }, error: null } : { data: { user: null }, error: { message: 'nope' } };
        },
      },
    },
    storage: {
      from: () => ({
        createSignedUrl: async () => ({ data: { signedUrl: 'https://storage.example.test/signed/cv.pdf' }, error: null }),
      }),
    },
  }),
};

const stubs = {
  '../config/database': dbStub,
  '../config/queue': {
    cvParsingQueue: {
      add: async (...args) => {
        calls.queueAdd.push(args);
        return { id: 'bull-1' };
      },
    },
  },
  '../services/parsingJobsService': {
    ParsingJobsService: class {
      async findLatestExtractedForAttachment() {
        return null;
      }
      async createJob(args) {
        calls.createJob.push(args);
        return { id: 'job-1' };
      }
      async setStatus() {}
    },
  },
  '../services/inboxService': {
    createInboxMessage: async (args) => {
      calls.createMessage.push(args);
      return { id: MESSAGE_ID };
    },
    deleteInboxMessage: async (id) => ({ id }),
    getInboxMessageById: async (id) => ({ id }),
    listInboxMessages: async () => ({ messages: [], total: 0 }),
    updateInboxMessage: async (id) => ({ id }),
  },
  '../services/inboxAttachmentService': {
    createAttachment: async (args) => {
      calls.createAttachment.push(args);
      return { id: ATTACHMENT_ID, attachment_kind: 'other' };
    },
    deleteAttachment: async (id) => {
      calls.deleteAttachment.push(id);
      return { id };
    },
    listAttachmentsForMessage: async () => [],
    getAttachmentById: async (id) => ({ id, sha256: 'abc', storage_path: 'inbox/cv.pdf', storage_bucket: 'documents' }),
    enqueueCvParsingJobForAttachment: async (id, opts) => {
      calls.enqueue.push([id, opts]);
      return { jobId: 'job-2', status: 'queued' };
    },
  },
  '../services/userService': {
    resolveAuthenticatedUserProfile: async (user) => {
      const entry = Object.values(USERS).find((u) => u.user.id === user.id);
      return { role: entry?.role ?? 'candidate', isActive: true, linkedCandidateId: null };
    },
  },
  '../services/apiTokenService': {
    hashToken: (t) => `hash:${t}`,
    findActiveTokenByHash: async (h) => (h === `hash:${EXT_TOKEN}` ? { id: 'tok-1', user_id: EXT_TOKEN_USER } : null),
    touchLastUsed: () => {},
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return originalLoad.call(this, request, parent, isMain);
};

const inboxRouter = require('../src/routes/inbox.ts').default;
const { errorHandler } = require('../src/utils/errorHandling.ts');

let server;
let baseUrl;

test.before(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/cv-inbox', inboxRouter);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/cv-inbox`;
});

test.after(async () => {
  Module._load = originalLoad;
  await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => resetCalls());

async function call(method, routePath, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

function assertNothingSideEffected() {
  assert.equal(calls.enqueue.length, 0, 'enqueueCvParsingJobForAttachment must not run');
  assert.equal(calls.queueAdd.length, 0, 'cvParsingQueue.add must not run');
  assert.equal(calls.createJob.length, 0, 'no parsing job row may be created');
  assert.equal(calls.deleteAttachment.length, 0, 'nothing may be deleted');
  assert.equal(calls.createMessage.length, 0, 'no inbox message may be created');
  assert.equal(calls.createAttachment.length, 0, 'no attachment may be created');
}

// Every route in src/routes/inbox.ts.
const ALL_ROUTES = [
  ['GET', '/stats'],
  ['GET', '/items'],
  ['GET', '/'],
  ['GET', `/${MESSAGE_ID}`],
  ['POST', '/', { source: 'web' }],
  ['PATCH', `/${MESSAGE_ID}`, { status: 'processed' }],
  ['DELETE', `/${MESSAGE_ID}`],
  ['GET', `/${MESSAGE_ID}/attachments`],
  ['POST', `/${MESSAGE_ID}/attachments`, { file_base64: Buffer.from('%PDF-1.4').toString('base64'), file_name: 'cv.pdf' }],
  ['DELETE', `/attachments/${ATTACHMENT_ID}`],
  ['GET', `/${MESSAGE_ID}/attachments/${ATTACHMENT_ID}/download`],
  ['POST', `/attachments/${ATTACHMENT_ID}/process?force=true`],
  ['POST', `/attachments/${ATTACHMENT_ID}/retry`, {}],
];

test('unauthenticated POST /attachments/:id/retry gets 401 and queues nothing', async () => {
  const res = await call('POST', `/attachments/${ATTACHMENT_ID}/retry`, { body: {} });
  assert.equal(res.status, 401);
  assertNothingSideEffected();
});

test('unauthenticated POST /attachments/:id/process gets 401 and queues nothing', async () => {
  const res = await call('POST', `/attachments/${ATTACHMENT_ID}/process?force=true`);
  assert.equal(res.status, 401);
  assertNothingSideEffected();
});

test('retry/process with an invalid bearer token get 401', async () => {
  for (const p of [`/attachments/${ATTACHMENT_ID}/retry`, `/attachments/${ATTACHMENT_ID}/process`]) {
    const res = await call('POST', p, { token: 'not-a-real-jwt', body: {} });
    assert.equal(res.status, 401, `${p} with a bad token`);
    const ext = await call('POST', p, { token: 'fal_ext_revoked', body: {} });
    assert.equal(ext.status, 401, `${p} with a revoked API token`);
  }
  assertNothingSideEffected();
});

test('every /api/cv-inbox route rejects anonymous callers with 401', async () => {
  for (const [method, p, body] of ALL_ROUTES) {
    const res = await call(method, p, { body });
    assert.equal(res.status, 401, `${method} ${p} should be 401 without a token, got ${res.status}`);
  }
  assertNothingSideEffected();
});

test('partner and candidate tokens get 403 on every route', async () => {
  for (const token of ['jwt-partner', 'jwt-candidate']) {
    for (const [method, p, body] of ALL_ROUTES) {
      const res = await call(method, p, { token, body });
      assert.equal(res.status, 403, `${method} ${p} as ${token} should be 403, got ${res.status}`);
    }
  }
  assertNothingSideEffected();
});

test('a signed-in recruiter can retry (202, forced re-parse queued)', async () => {
  const res = await call('POST', `/attachments/${ATTACHMENT_ID}/retry`, { token: 'jwt-recruiter', body: {} });
  assert.equal(res.status, 202);
  assert.deepEqual(res.json, { job_id: 'job-2', status: 'queued' });
  assert.deepEqual(calls.enqueue, [[ATTACHMENT_ID, { force: true }]]);
});

test('a signed-in admin can process (202, BullMQ job added)', async () => {
  const res = await call('POST', `/attachments/${ATTACHMENT_ID}/process?force=true`, { token: 'jwt-admin' });
  assert.equal(res.status, 202);
  assert.equal(calls.createJob.length, 1);
  assert.equal(calls.queueAdd.length, 1);
});

test('a fal_ext_ personal API token (scripts/machine callers) is accepted', async () => {
  const res = await call('POST', `/attachments/${ATTACHMENT_ID}/retry`, { token: EXT_TOKEN, body: {} });
  assert.equal(res.status, 202);
  assert.equal(calls.enqueue.length, 1);
});

test('signed-in staff can read items/stats and list messages', async () => {
  for (const p of ['/items', '/stats', '/']) {
    const res = await call('GET', p, { token: 'jwt-recruiter' });
    assert.equal(res.status, 200, `GET ${p} as recruiter`);
  }
});

test('download: 302 by default, JSON signed URL with ?format=json', async () => {
  const p = `/${MESSAGE_ID}/attachments/${ATTACHMENT_ID}/download`;
  const redirect = await call('GET', p, { token: 'jwt-recruiter' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://storage.example.test/signed/cv.pdf');

  const json = await call('GET', `${p}?format=json`, { token: 'jwt-recruiter' });
  assert.equal(json.status, 200);
  assert.equal(json.json.url, 'https://storage.example.test/signed/cv.pdf');
});
