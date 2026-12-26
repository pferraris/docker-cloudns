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

async function runUpdate({ ipBody = '192.0.2.2\n', updateStatus = 200, failure } = {}) {
  const stdout = [];
  const stderr = [];
  const updates = [];
  const fakeProcess = new EventEmitter();
  fakeProcess.env = { CLOUDNS_DOMAIN: 'example.test', CLOUDNS_TOKEN: token };

  const https = {
    get(input, callback) {
      const url = new URL(input);
      const isUpdate = url.hostname === 'ipv4.cloudns.net';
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
        if (isUpdate && failure === 'response') {
          res.destroy(error);
        } else {
          res.end(isUpdate ? `Server echoed ${token}` : ipBody);
        }
      });
      return req;
    }
  };

  class Resolver {
    setServers() {}
    resolve4(domain, callback) {
      callback(null, ['192.0.2.1']);
    }
  }

  vm.runInNewContext(source, {
    URL,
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
    setInterval: () => 1,
    clearInterval: () => {}
  });

  await new Promise(resolve => setImmediate(resolve));
  const logs = [...stdout, ...stderr].join('\n');
  assert.match(logs, /UpdateIP process finished/);
  assert.ok(!logs.includes(token), 'logs exposed the token');
  const encodedToken = new URLSearchParams({ q: token }).toString().slice(2);
  assert.ok(!logs.includes(encodedToken), 'logs exposed the encoded token');
  assert.ok(!logs.includes('dynamicURL/'), 'logs exposed the update URL');
  return { stdout, stderr, updates };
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
