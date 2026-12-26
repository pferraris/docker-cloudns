const https = require('https');
const { Resolver } = require('dns');
const { isIPv4 } = require('net');

const domain = process.env.CLOUDNS_DOMAIN;
const token = process.env.CLOUDNS_TOKEN;
const interval = Number(process.env.CLOUDNS_INTERVAL ?? 30 * 60 * 1000);
const dnsServer = process.env.CLOUDNS_DNS_SERVER || '8.8.8.8';
const operationTimeout = 10_000;
const maxTimerDelay = 2_147_483_647;

const resolver = new Resolver({ timeout: operationTimeout, tries: 1 });

function request(url, readBody = false) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { signal: AbortSignal.timeout(operationTimeout) }, res => {
      let body = '';
      res.on('error', reject);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));

      if (readBody && res.statusCode === 200) {
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
      } else {
        res.resume();
      }
    });
    req.on('error', reject);
  });
}

function callClouDNSUpdate(token) {
  const url = new URL('https://ipv4.cloudns.net/api/dynamicURL/');
  url.searchParams.set('q', token);
  return request(url);
}

function getCurrentIP(domain) {
  return new Promise((resolve, reject) => {
    resolver.resolve4(domain, (err, currentIp) => {
      if (err) {
        reject(err);
      } else {
        resolve(currentIp);
      }
    });
  });
}

async function updateIP() {
  console.log('-'.repeat(50));
  console.log('Starting UpdateIP process...');
  let operation = 'Public IP lookup';
  try {
    const { statusCode, body } = await request('https://api.ipify.org/', true);
    if (statusCode !== 200) {
      console.error(`Public IP lookup failed (HTTP ${statusCode})`);
      return;
    }

    const realIP = body.trim();
    if (!isIPv4(realIP)) {
      console.error('Public IP lookup returned an invalid IPv4 address');
      return;
    }

    console.log(`Real IP is ${realIP}`);
    operation = 'DNS lookup';
    const currentIP = await getCurrentIP(domain);
    console.log(`Current IP for ${domain} is ${currentIP}`);
    if (currentIP != realIP) {
      operation = 'ClouDNS update';
      const { statusCode } = await callClouDNSUpdate(token);
      if (statusCode === 200) {
        console.log(`ClouDNS update response received (HTTP ${statusCode})`);
      } else {
        console.error(`ClouDNS update failed (HTTP ${statusCode})`);
      }
    } else {
      console.log(`Update not needed for ${domain}`);
    }
  } catch (err) {
    if (err?.code === 'ABORT_ERR' || err?.code === 'ETIMEOUT') {
      console.error(`${operation} timed out`);
    } else {
      console.error(`${operation} failed`);
    }
  } finally {
    console.log('UpdateIP process finished');
  }
}

async function runUpdates() {
  await updateIP();
  setTimeout(runUpdates, interval);
}

console.log('Daemon started');
process.on('exit', code => { console.log('Daemon stopped. Exit status: ', code); });

if (!domain) {
  console.error('Missing domain');
  process.exit(1);
} else if (!token) {
  console.error('Missing token');
  process.exit(1);
} else if (!Number.isInteger(interval) || interval < 1 || interval > maxTimerDelay) {
  console.error(`CLOUDNS_INTERVAL must be an integer between 1 and ${maxTimerDelay} milliseconds`);
  process.exit(1);
} else {
  try {
    resolver.setServers([dnsServer]);
  } catch {
    console.error('Invalid DNS server configuration');
    process.exit(1);
  }

  console.log('Domain:', domain);
  console.log('Interval:', interval / 1000, 'seconds');

  runUpdates();
}
