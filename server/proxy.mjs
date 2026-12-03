// OpenCode-Voice: the official OpenCode web UI, unchanged, plus a mic button beside Send.
//
// - Listens on 127.0.0.1 only. A phone reaches it through `tailscale serve` (https, which
//   browsers require for the microphone), and only the Tailscale logins listed in
//   config.json `allowedLogins` get in (auth.mjs).
// - Requests that another website makes from your browser are refused (crossSiteReason).
// - Every request is passed to the shared OpenCode background server with its password added
//   here, so the phone needs no pairing link. The password never reaches the page.
// - The HTML page gets one extra <script src="/__voice/mic.js">. Nothing else is changed.
// - /__voice/stt takes the recorded audio and returns text from ElevenLabs Scribe (stt.mjs).
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "./auth.mjs";
import { createTranscriber } from "./stt.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const SCRIPT_TAG = '<script src="/__voice/mic.js" defer></script>';

/** The OpenCode service address, read from `opencode service status` (Windows default 28894). */
export function serviceUrl() {
	try {
		const out = spawnSync("opencode service status", { encoding: "utf8", timeout: 15000, windowsHide: true, shell: true });
		const m = /https?:\/\/[^\s]+/.exec(out.stdout || "");
		if (m) return m[0].replace(/\/$/, "");
	} catch {}
	return "http://127.0.0.1:28894";
}

/** The OpenCode server password from its service config; never logged or sent to the page. */
export function servicePassword() {
	if (process.env.OPENCODE_PASSWORD) return process.env.OPENCODE_PASSWORD;
	const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "service.json");
	try {
		return JSON.parse(readFileSync(file, "utf8")).password;
	} catch {
		return undefined;
	}
}

/** Adds the mic script to an HTML page, once, before </head> (else </body>, else at the end). */
export function injectScript(html) {
	if (html.includes(SCRIPT_TAG)) return html;
	if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${SCRIPT_TAG}</head>`);
	if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${SCRIPT_TAG}</body>`);
	return html + SCRIPT_TAG;
}

function decode(buf, encoding) {
	const e = String(encoding || "").toLowerCase();
	if (e === "br") return zlib.brotliDecompressSync(buf);
	if (e === "gzip" || e === "x-gzip") return zlib.gunzipSync(buf);
	if (e === "deflate") return zlib.inflateSync(buf);
	return buf;
}

/**
 * The proxy adds the OpenCode password itself, so it must refuse requests that another website
 * makes from the user's browser (CSRF, DNS rebinding, cross-site WebSocket). Allowed: requests
 * from the page itself (same origin), and opening the page by link or address bar. Returns a
 * reason string when the request must be refused.
 */
export function crossSiteReason(req) {
	const host = String(req.headers.host || "").toLowerCase();
	const origin = req.headers.origin;
	if (origin !== undefined) {
		if (origin === "null") return "opaque origin";
		let o;
		try {
			o = new URL(origin);
		} catch {
			return "bad origin";
		}
		if (o.host.toLowerCase() !== host) return "request from another website";
	}
	const site = req.headers["sec-fetch-site"];
	if (site && site !== "same-origin" && site !== "none") {
		const path = String(req.url || "/");
		const pageLoad = req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && !/^\/(api|__voice)(\/|$|\?)/.test(path);
		if (!pageLoad) return "request from another website";
	}
	return undefined;
}

function json(res, status, body) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

function readBody(req, limit) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", c => {
			size += c.length;
			if (size > limit) {
				reject(Object.assign(new Error("recording too long"), { status: 413 }));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

export function createVoiceServer({ upstream = serviceUrl(), password = servicePassword(), auth = createAuth(), transcriber = createTranscriber() } = {}) {
	const target = new URL(upstream);
	const basic = password ? "Basic " + Buffer.from(`opencode:${password}`).toString("base64") : undefined;
	const micJs = () => readFileSync(join(ROOT, "public", "mic.js"));

	function upstreamHeaders(req) {
		const headers = { ...req.headers };
		// Tailscale identity and our own host stay here; OpenCode sees a local client.
		delete headers["tailscale-user-login"];
		delete headers["tailscale-user-name"];
		delete headers["tailscale-user-profile-pic"];
		headers.host = target.host;
		if (headers.origin) headers.origin = target.origin;
		if (headers.referer) {
			try {
				const r = new URL(headers.referer);
				headers.referer = target.origin + r.pathname + r.search;
			} catch {
				delete headers.referer;
			}
		}
		if (basic) headers.authorization = basic;
		return headers;
	}

	const server = http.createServer(async (req, res) => {
		const who = auth(req);
		if (!who.ok) return json(res, who.status, { error: who.error });
		const foreign = crossSiteReason(req);
		if (foreign) return json(res, 403, { error: foreign });
		const path = (req.url || "/").split("?")[0];

		if (path === "/__voice/mic.js") {
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
			return res.end(micJs());
		}
		if (path === "/__voice/config") return json(res, 200, { mic: transcriber.available() });
		if (path === "/__voice/stt") {
			if (req.method !== "POST") return json(res, 405, { error: "POST only" });
			try {
				const audio = await readBody(req, MAX_AUDIO_BYTES);
				if (!audio.length) return json(res, 400, { error: "no audio recorded" });
				return json(res, 200, { text: await transcriber.transcribe(audio, req.headers["content-type"]) });
			} catch (error) {
				return json(res, error.status || 502, { error: error.message });
			}
		}

		const up = http.request(
			// agent: false = a fresh local connection per request. A reused keep-alive socket that
			// OpenCode had already closed made single requests fail with 502 (ECONNRESET).
			{ protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: upstreamHeaders(req), agent: false },
			upRes => {
				const type = String(upRes.headers["content-type"] || "");
				const headers = { ...upRes.headers };
				if (headers.location) headers.location = String(headers.location).replace(target.origin, "");
				if (!type.includes("text/html")) {
					res.writeHead(upRes.statusCode || 502, headers);
					upRes.pipe(res);
					return;
				}
				const chunks = [];
				upRes.on("data", c => chunks.push(c));
				upRes.on("end", () => {
					let body;
					try {
						body = Buffer.from(injectScript(decode(Buffer.concat(chunks), headers["content-encoding"]).toString("utf8")), "utf8");
					} catch {
						res.writeHead(upRes.statusCode || 502, headers);
						return res.end(Buffer.concat(chunks));
					}
					delete headers["content-encoding"];
					delete headers["content-length"];
					delete headers.etag;
					headers["cache-control"] = "no-store";
					res.writeHead(upRes.statusCode || 200, headers);
					res.end(body);
				});
			},
		);
		up.on("error", err => {
			console.error(`${new Date().toISOString()} 502 ${req.method} ${path}: ${err.code || ""} ${err.message}`);
			if (!res.headersSent) json(res, 502, { error: `OpenCode server unreachable: ${err.message}` });
			else res.destroy();
		});
		req.on("aborted", () => up.destroy());
		req.pipe(up);
	});

	// WebSocket upgrades (terminal, live updates): pass straight through with the password added.
	server.on("upgrade", (req, socket, head) => {
		const who = auth(req);
		const refused = !who.ok ? who.status : crossSiteReason(req) ? 403 : 0;
		if (refused) {
			socket.end(`HTTP/1.1 ${refused} Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
			return;
		}
		const upSock = net.connect(Number(target.port) || 80, target.hostname, () => {
			const headers = upstreamHeaders(req);
			let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
			for (const [k, v] of Object.entries(headers)) for (const one of [].concat(v)) raw += `${k}: ${one}\r\n`;
			upSock.write(raw + "\r\n");
			if (head?.length) upSock.write(head);
			upSock.pipe(socket);
			socket.pipe(upSock);
		});
		const close = () => {
			upSock.destroy();
			socket.destroy();
		};
		upSock.on("error", close);
		socket.on("error", close);
	});

	server.transcriber = transcriber;
	server.transcriberReady = transcriber.available();
	return server;
}

// Started directly: read config.json and listen.
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
	let config = {};
	try {
		config = JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const port = Number(process.env.OPENCODE_VOICE_PORT || config.port || 7712);
	const server = createVoiceServer({
		upstream: process.env.OPENCODE_URL || config.opencodeUrl || serviceUrl(),
		auth: createAuth({ allowedLogins: config.allowedLogins || [], tailscaleHost: config.tailscaleHost || "" }),
		transcriber: createTranscriber({ keyFile: config.keyFile, stt: config.stt }),
	});
	const engine = server.transcriber.settings;
	server.listen(port, "127.0.0.1", () => {
		const phone = config.tailscaleHost && config.phonePort ? `  (phone: https://${config.tailscaleHost}:${config.phonePort}/)` : "";
		console.log(`OpenCode-Voice on http://127.0.0.1:${port}/${phone}`);
		console.log(`Speech to text: ${engine.name} (${engine.model})`);
		if (!server.transcriberReady) console.log(`Note: no ${engine.name} key found (${engine.keyEnv} or stt.keyFile) - the mic button stays hidden until one is set.`);
	});
}
