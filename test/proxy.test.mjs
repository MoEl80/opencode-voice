import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { createVoiceServer, injectScript } from "../server/proxy.mjs";
import { createAuth } from "../server/auth.mjs";

let upstream, voice, base, seen = [];
const PAGE = "<!doctype html><html><head><title>OpenCode</title></head><body><div id=app></div></body></html>";

before(async () => {
	upstream = http.createServer((req, res) => {
		seen.push({ url: req.url, auth: req.headers.authorization, host: req.headers.host, ts: req.headers["tailscale-user-login"] });
		if (req.url === "/") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "br", "content-security-policy": "script-src 'self'" });
			return res.end(zlib.brotliCompressSync(Buffer.from(PAGE)));
		}
		if (req.url === "/redirect") {
			res.writeHead(302, { location: `http://${req.headers.host}/` });
			return res.end();
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, url: req.url }));
	});
	await new Promise(r => upstream.listen(0, "127.0.0.1", r));
	const transcriber = {
		available: () => true,
		async transcribe(audio, type) {
			return `heard ${audio.length} bytes of ${type}`;
		},
	};
	voice = createVoiceServer({
		upstream: `http://127.0.0.1:${upstream.address().port}`,
		password: "s3cret",
		auth: createAuth({ allowedLogins: ["me@example.com"], tailscaleHost: "pc.tail.ts.net" }),
		transcriber,
	});
	await new Promise(r => voice.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${voice.address().port}`;
});
after(() => {
	voice.close();
	upstream.close();
});

test("the page gets the mic script once, decompressed, and keeps OpenCode's CSP", async () => {
	const res = await fetch(base + "/");
	const html = await res.text();
	assert.equal(res.status, 200);
	assert.equal((html.match(/__voice\/mic\.js/g) || []).length, 1);
	assert.ok(html.includes('<script src="/__voice/mic.js" defer></script></head>'));
	assert.equal(res.headers.get("content-security-policy"), "script-src 'self'");
	assert.equal(injectScript(injectScript(PAGE)), injectScript(PAGE));
});

test("OpenCode gets the password from the proxy; the page never sees it", async () => {
	seen = [];
	const res = await fetch(base + "/api/info");
	assert.deepEqual(await res.json(), { ok: true, url: "/api/info" });
	assert.equal(seen[0].auth, "Basic " + Buffer.from("opencode:s3cret").toString("base64"));
	const page = await (await fetch(base + "/")).text();
	assert.ok(!page.includes("s3cret"));
	const js = await (await fetch(base + "/__voice/mic.js")).text();
	assert.ok(!js.includes("s3cret"));
});

test("redirects to OpenCode's own address are rewritten to stay on the proxy", async () => {
	const res = await fetch(base + "/redirect", { redirect: "manual" });
	assert.equal(res.status, 302);
	assert.equal(res.headers.get("location"), "/");
});

test("audio goes to the transcriber and only text comes back", async () => {
	const res = await fetch(base + "/__voice/stt", { method: "POST", headers: { "content-type": "audio/webm" }, body: Buffer.alloc(1234) });
	assert.deepEqual(await res.json(), { text: "heard 1234 bytes of audio/webm" });
	const empty = await fetch(base + "/__voice/stt", { method: "POST", headers: { "content-type": "audio/webm" }, body: Buffer.alloc(0) });
	assert.equal(empty.status, 400);
});

test("other websites cannot drive OpenCode through the proxy (CSRF / DNS rebinding)", async () => {
	seen = [];
	const evil = { origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" };
	assert.equal((await raw(evil, "/api/session", "POST")).status, 403, "cross-site POST refused");
	assert.equal((await raw({ origin: "https://evil.example" }, "/api/session", "POST")).status, 403, "foreign Origin refused even without fetch metadata");
	assert.equal((await raw({ origin: "null" }, "/api/session", "POST")).status, 403, "opaque Origin refused");
	assert.equal((await raw({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }, "/api/info")).status, 403, "cross-site fetch refused");
	assert.equal((await raw({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }, "/__voice/stt", "POST")).status, 403, "same-site (other port) refused");
	assert.equal(seen.length, 0, "nothing reached OpenCode");
	// What the real page does still works:
	assert.equal((await raw({ origin: base, "sec-fetch-site": "same-origin" }, "/api/info", "POST")).status, 200, "same-origin allowed");
	assert.equal((await raw({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, "/")).status, 200, "opening the page from a link allowed");
	assert.equal((await raw({ "sec-fetch-site": "none", "sec-fetch-mode": "navigate" }, "/")).status, 200, "typing the address allowed");
	assert.equal((await raw({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }, "/api/info")).status, 403, "a link straight to the API refused");
});

test("WebSocket from another website is refused", async () => {
	const status = await new Promise(resolve => {
		const req = http.request(base + "/api/ws", { headers: { connection: "upgrade", upgrade: "websocket", origin: "https://evil.example", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
		req.on("response", r => resolve(r.statusCode));
		req.on("upgrade", r => resolve(r.statusCode));
		req.on("error", () => resolve("closed"));
		req.end();
	});
	assert.equal(status, 403);
});

function raw(headers, path = "/api/info", method = "GET") {
	return new Promise((resolve, reject) => {
		const req = http.request(base + path, { headers, method }, res => {
			let b = "";
			res.on("data", c => (b += c));
			res.on("end", () => resolve({ status: res.statusCode, body: b }));
		});
		req.on("error", reject);
		req.end();
	});
}

test("phone access: only the allowed Tailscale login; strangers and other hosts are refused", async () => {
	seen = [];
	assert.equal((await raw({ host: "pc.tail.ts.net:9481", "tailscale-user-login": "me@example.com" })).status, 200);
	assert.equal(seen[0].ts, undefined, "Tailscale identity is not forwarded to OpenCode");
	assert.equal((await raw({ host: "pc.tail.ts.net:9481", "tailscale-user-login": "other@example.com" })).status, 403);
	assert.equal((await raw({ host: "pc.tail.ts.net:9481" })).status, 403);
	assert.equal((await raw({ host: "evil.example.com" })).status, 403);
	assert.equal((await raw({ host: "evil.example.com" }, "/__voice/stt", "POST")).status, 403);
	assert.equal((await raw({ host: "pc.tail.ts.net:9481" }, "/__voice/mic.js")).status, 403);
});
