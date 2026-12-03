import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScribeKey, createTranscriber } from "../server/stt.mjs";

const dir = mkdtempSync(join(tmpdir(), "ocv-key-"));
const KEY = "sk_0123456789abcdef0123456789abcdef";

test("key from ELEVENLABS_API_KEY wins", () => {
	assert.equal(loadScribeKey({ ELEVENLABS_API_KEY: ` ${KEY} ` }, "nope"), KEY);
});

test("key from a plain key file or a markdown table row", () => {
	const plain = join(dir, "key.txt");
	writeFileSync(plain, KEY + "\n");
	assert.equal(loadScribeKey({}, plain), KEY);
	const md = join(dir, "keys.md");
	writeFileSync(md, "| Service | Key |\n|---|---|\n| Other | `x` |\n| ElevenLabs | `" + KEY + "` |\n");
	assert.equal(loadScribeKey({}, md), KEY);
	assert.equal(loadScribeKey({ OPENCODE_VOICE_KEY_FILE: plain }, "missing"), KEY);
});

test("no key: the mic stays hidden and a call explains what to set", async () => {
	assert.equal(loadScribeKey({}, join(dir, "missing.txt")), undefined);
	const junk = join(dir, "junk.md");
	writeFileSync(junk, "# notes\nnothing here\n");
	assert.equal(loadScribeKey({}, junk), undefined);
	const t = createTranscriber({ env: {}, keyFile: undefined });
	assert.equal(t.available(), false);
	await assert.rejects(t.transcribe(Buffer.from("x"), "audio/webm"), /ELEVENLABS_API_KEY/);
});

test("Scribe errors are reported in plain words; the key is sent only as a header", async () => {
	const http = await import("node:http");
	let seenKey;
	const fake = http.createServer((req, res) => {
		seenKey = req.headers["xi-api-key"];
		res.writeHead(401, { "content-type": "application/json" });
		res.end("{}");
	});
	await new Promise(r => fake.listen(0, "127.0.0.1", r));
	const t = createTranscriber({ env: { ELEVENLABS_API_KEY: KEY, OPENCODE_VOICE_SCRIBE_URL: `http://127.0.0.1:${fake.address().port}/` } });
	await assert.rejects(t.transcribe(Buffer.from("abc"), "audio/webm;codecs=opus"), /ElevenLabs key rejected/);
	assert.equal(seenKey, KEY);
	fake.close();
});

// A fake OpenAI-compatible service that records what it was sent.
async function fakeOpenAI(reply = { text: " hello there " }, status = 200) {
	const http = await import("node:http");
	const got = [];
	const server = http.createServer(async (req, res) => {
		const body = Buffer.concat(await req.toArray()).toString("latin1");
		got.push({ path: req.url, auth: req.headers.authorization, body });
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(reply));
	});
	await new Promise(r => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${server.address().port}/v1`, got, close: () => server.close() };
}
const field = (body, name) => body.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`))?.[1];

test("OpenAI-compatible: right path, Bearer key, model and language fields", async () => {
	const fake = await fakeOpenAI();
	const t = createTranscriber({ env: { OPENAI_API_KEY: "sk-test-openai" }, stt: { provider: "openai", baseUrl: fake.url + "/", model: "gpt-4o-mini-transcribe", language: "ar" } });
	assert.equal(t.available(), true);
	assert.equal(await t.transcribe(Buffer.from("abc"), "audio/mp4"), "hello there");
	const g = fake.got[0];
	assert.equal(g.path, "/v1/audio/transcriptions");
	assert.equal(g.auth, "Bearer sk-test-openai");
	assert.equal(field(g.body, "model"), "gpt-4o-mini-transcribe");
	assert.equal(field(g.body, "language"), "ar");
	assert.match(g.body, /filename="voice\.m4a"/);
	fake.close();
});

test("Groq: own key variable and name in errors", async () => {
	const fake = await fakeOpenAI({ error: { message: "bad key" } }, 401);
	const t = createTranscriber({ env: { GROQ_API_KEY: "gsk_test" }, stt: { provider: "openai", baseUrl: fake.url.replace("127.0.0.1", "127.0.0.1"), name: "Groq", model: "whisper-large-v3-turbo", keyEnv: "GROQ_API_KEY" } });
	await assert.rejects(t.transcribe(Buffer.from("abc"), "audio/webm"), /Groq key rejected/);
	assert.equal(fake.got[0].auth, "Bearer gsk_test");
	assert.equal(field(fake.got[0].body, "model"), "whisper-large-v3-turbo");
	fake.close();
});

test("local Whisper server: no key needed, no Authorization header sent", async () => {
	const fake = await fakeOpenAI({ text: "local words" });
	const t = createTranscriber({ env: {}, stt: { provider: "openai", baseUrl: fake.url, model: "Systran/faster-whisper-small", key: "none" } });
	assert.equal(t.available(), true);
	assert.equal(t.settings.name, "Local Whisper");
	assert.equal(await t.transcribe(Buffer.from("abc"), "audio/webm"), "local words");
	assert.equal(fake.got[0].auth, undefined);
	fake.close();
});

test("defaults, older configs and mistakes", () => {
	assert.equal(createTranscriber({ env: {} }).settings.name, "ElevenLabs");
	assert.equal(createTranscriber({ env: {} }).settings.model, "scribe_v2");
	const md = join(dir, "keys2.md");
	writeFileSync(md, "| OpenAI | `sk-proj-abcdefghijklmnopqrstuvwxyz` |\n| ElevenLabs | `" + KEY + "` |\n");
	assert.equal(createTranscriber({ env: {}, keyFile: md }).available(), true, "old top-level keyFile still works");
	assert.equal(loadScribeKey({}, md), KEY, "picks the ElevenLabs row");
	const oa = createTranscriber({ env: {}, stt: { provider: "openai", keyFile: md } });
	assert.equal(oa.settings.name, "OpenAI");
	assert.equal(oa.available(), true, "picks the OpenAI row for provider openai");
	assert.throws(() => createTranscriber({ env: {}, stt: { provider: "whisperzzz" } }), /Unknown stt.provider/);
});
