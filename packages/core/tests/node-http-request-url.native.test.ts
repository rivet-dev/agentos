import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { AgentOs } from "../src/index.js";

const tlsFixture = (name: string) =>
	readFileSync(
		new URL(
			`../../benchmarks/fixtures/tls-loopback-${name}.pem`,
			import.meta.url,
		),
		"utf8",
	);

// Every request reaches the local echo server. The default agents only record
// where each request wanted to go, so [::1] and default ports need no listener.
const program = `
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { URL: NodeUrl } = require('node:url');
const identity = { key: ${JSON.stringify(tlsFixture("key"))}, cert: ${JSON.stringify(tlsFixture("cert"))} };
const echo = (request, response) => response.end(JSON.stringify({
  method: request.method, url: request.url, host: request.headers.host,
  authorization: request.headers.authorization, extra: request.headers['x-extra'],
}));
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const rows = [];
// A pooled socket would skip createConnection and leave no target.
http.globalAgent.keepAlive = https.globalAgent.keepAlive = false;

async function send(name, port, make) {
  let target;
  const record = options => { target = [options.host, Number(options.port)]; };
  http.globalAgent.createConnection = options => {
    record(options);
    return net.connect(port, '127.0.0.1');
  };
  https.globalAgent.createConnection = options => {
    record(options);
    return tls.connect({ host: '127.0.0.1', port, servername: 'localhost', rejectUnauthorized: false });
  };
  const result = await new Promise(resolve => {
    try {
      const request = make(response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve(JSON.parse(body)));
      });
      const deadline = setTimeout(() => request.destroy(new Error('no response')), 2000);
      request.on('error', error => resolve({ error: error.code ?? error.message }));
      request.on('close', () => clearTimeout(deadline));
      request.end();
    } catch (error) {
      resolve({ thrown: error.name, code: error.code, message: error.message });
    }
  });
  rows.push(JSON.parse(JSON.stringify({ name, target, ...result }).replaceAll(':' + port, ':PORT').replaceAll(',' + port + ']', ',"PORT"]')));
}

async function forms(name, port, base, call) {
  const url = base + '/a%20b?c=1#hash';
  const withAuth = url.replace('//', '//us%40er:p%3Aw@');
  const extra = { headers: { 'x-extra': 'yes' } };
  for (const [kind, input] of [['string', url], ['global URL', new URL(url)], ['node:url URL', new NodeUrl(url)]]) {
    await send(name + ' ' + kind, port, done => call(input, done));
    await send(name + ' ' + kind + ' + options', port, done => call(input, { method: 'POST', path: '/override', ...extra }, done));
  }
  // Node's https.request loses the callback after an undefined options argument.
  if (!name.startsWith('https')) await send(name + ' undefined options', port, done => call(url, undefined, done));
  await send(name + ' url auth', port, done => call(withAuth, done));
  await send(name + ' options auth wins', port, done => call(withAuth, { auth: 'other:secret' }, done));
  await send(name + ' authorization header wins', port, done => call(withAuth, { headers: { Authorization: 'Bearer token' } }, done));
  const { protocol, hostname } = new URL(url);
  await send(name + ' options only', port, done => call({ protocol, hostname, port, path: '/options', auth: 'us:pw', ...extra }, done));
}

(async () => {
  const plain = http.createServer(echo);
  const secure = https.createServer(identity, echo);
  const [plainPort, securePort] = [await listen(plain), await listen(secure)];
  for (const [module, name, port] of [[http, 'http', plainPort], [https, 'https', securePort]]) {
    const base = name + '://127.0.0.1:' + port;
    await forms(name + '.request', port, base, module.request);
    await forms(name + '.get', port, base, module.get);
    for (const authority of ['[::1]:81', '[::1]', 'example.test', 'example.test:80', 'example.test:443'])
      await send(name + ' ' + authority, port, done => module.get(name + '://' + authority + '/', done));
    await send(name + ' bare IPv6 option', port, done => module.get({ host: '::1', port: 81 }, done));
    await send(name + ' host option keeps the URL hostname', port, done => module.get(name + '://example.test/', { host: 'other.test', port: 81 }, done));
    const other = name === 'http' ? 'https' : 'http';
    await send(name + ' rejects ' + other + ' URL', port, done => module.get(other + '://example.test/', done));
    await send(name + ' rejects ' + other + ' option', port, done => module.request({ protocol: other + ':' }, done));
    await send(name + ' rejects ' + other + ' agent', port, done => module.get(base, { agent: new { http, https }[other].Agent() }, done));
    await send(name + ' own agent', port, done => module.get(base, { agent: new module.Agent(), rejectUnauthorized: false }, done));
  }
  await send('http.request https agent', securePort, done => http.request('https://127.0.0.1:' + securePort, { agent: new https.Agent(), rejectUnauthorized: false }, done));
  // Constructed directly, a request connects by itself: nothing is recorded.
  const constructed = (...args) => new http.ClientRequest(...args);
  const start = rows.length;
  await forms('ClientRequest', plainPort, 'http://127.0.0.1:' + plainPort, constructed);
  await send('ClientRequest rejects https URL', plainPort, done => constructed('https://example.test/', done));
  for (const row of rows.slice(start)) delete row.target;
  plain.close();
  secure.close();
  console.log(JSON.stringify(rows));
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
`;

test("http and https requests accept Node's URL and options arguments", async () => {
	const native = spawnSync(process.execPath, ["-e", program], {
		encoding: "utf8",
		timeout: 10_000,
	});
	expect(native.status, native.error?.message ?? native.stderr).toBe(0);
	const expected = JSON.parse(native.stdout);
	expect(expected).toContainEqual({
		name: "https.request node:url URL",
		target: ["127.0.0.1", "PORT"],
		method: "GET",
		url: "/a%20b?c=1",
		host: "127.0.0.1:PORT",
	});
	const vm = await AgentOs.create({
		defaultSoftware: false,
		permissions: { fs: "allow", childProcess: "allow", network: "allow" },
	});
	try {
		const actual = await vm.process.execFile("node", ["-e", program], {
			timeoutMs: 20_000,
			output: { capture: "all" },
		});
		expect(actual.exitCode, actual.stderr).toBe(0);
		expect(JSON.parse(actual.stdout ?? "")).toEqual(expected);
	} finally {
		await vm.dispose();
	}
}, 40_000);
