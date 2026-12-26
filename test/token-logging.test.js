const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { format } = require('node:util');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');
const token = 'fake token+&=#?%';

function startDaemon({
  ipBody = '192.0.2.2\n',
  updateStatus = 200,
  failure,
  interval,
  stall
} = {}) {
  const stdout = [];
  const stderr = [];
  const updates = [];
  const timers = [];
  const requests = [];
  const lookups = [];
  const exitCodes = [];
  const deadlines = new Map();
  let expireRequest;
  let expireLookup;
  const fakeProcess = new EventEmitter();
  fakeProcess.env = { CLOUDNS_DOMAIN: 'example.test', CLOUDNS_TOKEN: token };
  if (interval !== undefined) fakeProcess.env.CLOUDNS_INTERVAL = interval;
  fakeProcess.exit = code => exitCodes.push(code);

  const https = {
    get(input, { signal }, callback) {
      const url = new URL(input);
      const isUpdate = url.hostname === 'ipv4.cloudns.net';
      requests.push(url);
      if (isUpdate) updates.push(url);

      const req = new EventEmitter();
      queueMicrotask(() => {
        const error = new Error(`Failed request for ${url.href}`);
        if (isUpdate && failure === 'request') {
          req.emit('error', error);
          return;
        }

        const res = new PassThrough();
        res.statusCode = isUpdate ? updateStatus : 200;
        callback(res);
        if (isUpdate && stall === 'https' && updates.length === 1) {
          signal.addEventListener('abort', () => {
            error.code = 'ABORT_ERR';
            req.emit('error', error);
            res.destroy(error);
          }, { once: true });
          expireRequest = deadlines.get(signal);
        } else if (isUpdate && failure === 'response') {
          res.destroy(error);
        } else {
          res.end(isUpdate ? `Server echoed ${token}` : ipBody);
        }
      });
      return req;
    }
  };

  class Resolver {
    constructor(options) {
      this.options = options;
    }
    setServers() {}
    resolve4(domain, callback) {
      lookups.push(this.options);
      if (stall === 'dns' && lookups.length === 1) {
        expireLookup = () => callback(Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' }));
      } else {
        callback(null, ['192.0.2.1']);
      }
    }
  }

  vm.runInNewContext(source, {
    URL,
    AbortSignal: {
      timeout(delay) {
        const controller = new AbortController();
        deadlines.set(controller.signal, () => {
          assert.equal(delay, 10_000);
          controller.abort();
        });
        return controller.signal;
      }
    },
    process: fakeProcess,
    require(name) {
      if (name === 'https') return https;
      if (name === 'dns') return { Resolver };
      return require(name);
    },
    console: {
      log: (...args) => stdout.push(format(...args)),
      error: (...args) => stderr.push(format(...args))
    },
    setTimeout: (callback, delay) => timers.push({ callback, delay })
  });

  return {
    stdout, stderr, updates, timers, requests, lookups, exitCodes,
    expireRequest: () => expireRequest(),
    expireLookup: () => expireLookup()
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function assertNoTokenInLogs({ stdout, stderr }) {
  const logs = [...stdout, ...stderr].join('\n');
  assert.match(logs, /UpdateIP process finished/);
  assert.ok(!logs.includes(token), 'logs exposed the token');
  const encodedToken = new URLSearchParams({ q: token }).toString().slice(2);
  assert.ok(!logs.includes(encodedToken), 'logs exposed the encoded token');
  assert.ok(!logs.includes('dynamicURL/'), 'logs exposed the update URL');
}

async function runUpdate(options) {
  const daemon = startDaemon(options);
  await flush();
  assertNoTokenInLogs(daemon);
  return daemon;
}

test('sends the full token and keeps a response that echoes it out of the logs', async () => {
  const { stdout, stderr, updates } = await runUpdate();
  assert.equal(updates.length, 1);
  assert.deepEqual([...updates[0].searchParams], [['q', token]]);
  assert.ok(stdout.includes('ClouDNS update response received (HTTP 200)'));
  assert.deepEqual(stderr, []);
});

test('logs only the HTTP status for an unsuccessful ClouDNS response', async () => {
  const { stderr, updates } = await runUpdate({ updateStatus: 403 });
  assert.equal(updates.length, 1);
  assert.deepEqual(stderr, ['ClouDNS update failed (HTTP 403)']);
});

for (const failure of ['request', 'response']) {
  test(`keeps the URL out of the logs after a ClouDNS ${failure} error`, async () => {
    const { stderr, updates } = await runUpdate({ failure });
    assert.equal(updates.length, 1);
    assert.deepEqual(stderr, ['ClouDNS update failed']);
  });
}

test('rejects an invalid public IP without logging it or calling ClouDNS', async () => {
  const { stderr, updates } = await runUpdate({ ipBody: token });
  assert.deepEqual(stderr, ['Public IP lookup returned an invalid IPv4 address']);
  assert.deepEqual(updates, []);
});

test('rejects invalid intervals before starting any network operation', () => {
  for (const interval of ['', 'abc', '0', '-1', '1.5', '2147483648']) {
    const daemon = startDaemon({ interval });
    assert.deepEqual(daemon.exitCodes, [1]);
    assert.match(daemon.stderr.join('\n'), /CLOUDNS_INTERVAL must be an integer/);
    assert.deepEqual(daemon.requests, []);
    assert.deepEqual(daemon.timers, []);
  }
});

test('aborts a stalled ClouDNS response and only schedules a new cycle once it settles', async () => {
  const daemon = startDaemon({ interval: '250', stall: 'https' });
  await flush();
  assert.equal(daemon.updates.length, 1);
  assert.deepEqual(daemon.timers, []);

  daemon.expireRequest();
  await flush();
  assert.deepEqual(daemon.stderr, ['ClouDNS update timed out']);
  assert.deepEqual(daemon.timers.map(timer => timer.delay), [250]);
  assert.equal(daemon.requests.length, 2);

  await daemon.timers.shift().callback();
  assert.equal(daemon.updates.length, 2);
  assert.ok(daemon.stdout.includes('ClouDNS update response received (HTTP 200)'));
  assert.deepEqual(daemon.timers.map(timer => timer.delay), [250]);
  assertNoTokenInLogs(daemon);
});

test('recovers after a DNS timeout and uses the default update interval', async () => {
  const daemon = startDaemon({ stall: 'dns' });
  await flush();
  assert.equal(daemon.lookups.length, 1);
  assert.equal(daemon.lookups[0].timeout, 10_000);
  assert.equal(daemon.lookups[0].tries, 1);
  assert.deepEqual(daemon.timers, []);
  assert.deepEqual(daemon.updates, []);

  daemon.expireLookup();
  await flush();
  assert.deepEqual(daemon.stderr, ['DNS lookup timed out']);
  assert.deepEqual(daemon.timers.map(timer => timer.delay), [1_800_000]);
  await daemon.timers.shift().callback();
  assert.equal(daemon.updates.length, 1);
  assertNoTokenInLogs(daemon);
});
