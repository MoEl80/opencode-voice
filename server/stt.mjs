// Speech to text. The key stays on this computer and never reaches the page. Transcription
// runs only when the mic is tapped; the text goes into the prompt box and is never sent by itself.
//
// Pick the service with "stt" in config.json (default: ElevenLabs Scribe v2):
//
//   { "provider": "elevenlabs" }                                    ELEVENLABS_API_KEY
//   { "provider": "openai", "model": "gpt-4o-mini-transcribe" }     OPENAI_API_KEY
//   { "provider": "openai", "baseUrl": "https://api.groq.com/openai/v1",
//     "model": "whisper-large-v3-turbo", "keyEnv": "GROQ_API_KEY" }
//   { "provider": "openai", "baseUrl": "http://127.0.0.1:8000/v1",   a local Whisper server,
//     "model": "Systran/faster-whisper-small", "key": "none" }      no key needed
//
// "openai" means any service with an OpenAI-compatible POST {baseUrl}/audio/transcriptions.
// Optional fields: "language" (e.g. "ar", "en"; empty = auto), "keyEnv", "keyFile", "key"
// ("none" for servers that need no key).
// Key lookup, first match wins: the env var named by keyEnv (or the provider's default
// ELEVENLABS_API_KEY / OPENAI_API_KEY) -> OPENCODE_VOICE_KEY_FILE -> stt.keyFile. A key file
// holds either just the key, or a markdown table row  | ElevenLabs | `the-key` |  (the row
// name is the provider: ElevenLabs, OpenAI, Groq, ...).
import { readFileSync } from "node:fs";

const TIMEOUT_MS = 60000;
const DEFAULTS = {
	elevenlabs: { name: "ElevenLabs", baseUrl: "https://api.elevenlabs.io/v1", model: "scribe_v2", keyEnv: "ELEVENLABS_API_KEY" },
	openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-transcribe", keyEnv: "OPENAI_API_KEY" },
};

/** The settings for one speech service, with defaults filled in. */
export function sttSettings(stt = {}) {
	const provider = String(stt.provider || "elevenlabs").toLowerCase();
	const base = DEFAULTS[provider];
	if (!base) throw new Error(`Unknown stt.provider "${stt.provider}" - use "elevenlabs" or "openai" (any OpenAI-compatible service)`);
	const baseUrl = String(stt.baseUrl || base.baseUrl).replace(/\/+$/, "");
	let name = base.name;
	if (provider === "openai" && stt.baseUrl) {
		try {
			name = /groq/i.test(baseUrl) ? "Groq" : new URL(baseUrl).hostname.match(/^(127\.|localhost|\[::1\])/) ? "Local Whisper" : new URL(baseUrl).hostname;
		} catch {}
	}
	return { provider, name: stt.name || name, baseUrl, model: stt.model || base.model, keyEnv: stt.keyEnv || base.keyEnv, keyFile: stt.keyFile, key: stt.key, language: stt.language || "" };
}

function keyFromFile(file, rowName) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (const name of [rowName, "ElevenLabs", "OpenAI", "Groq"].filter(Boolean)) {
		const row = text.match(new RegExp(`\\|\\s*${esc(name)}\\s*\\|\\s*\`([^\`]+)\`\\s*\\|`, "i"))?.[1];
		if (row) return row.trim();
	}
	const bare = text.trim();
	return /^[A-Za-z0-9_\-]{20,200}$/.test(bare) ? bare : undefined;
}

/** The API key for a speech service, or undefined. "none" means the service needs no key. */
export function loadKey(settings, env = process.env) {
	if (settings.key) return settings.key;
	const fromEnv = env[settings.keyEnv]?.trim();
	if (fromEnv) return fromEnv;
	const file = env.OPENCODE_VOICE_KEY_FILE || settings.keyFile;
	return file ? keyFromFile(file, settings.name) : undefined;
}

/** Kept for older callers: the ElevenLabs key. */
export function loadScribeKey(env = process.env, keyFile) {
	return loadKey(sttSettings({ provider: "elevenlabs", keyFile }), env);
}

function fileNameFor(mimeType) {
	if (/mp4|m4a|aac/.test(mimeType)) return "voice.m4a";
	if (mimeType.includes("webm")) return "voice.webm";
	if (mimeType.includes("ogg")) return "voice.ogg";
	if (mimeType.includes("wav")) return "voice.wav";
	if (/mpeg|mp3/.test(mimeType)) return "voice.mp3";
	return "voice.bin";
}

function reasonFor(name, status, body) {
	const text = String(body ?? "").toLowerCase();
	if (status === 401 || status === 403) return `${name} key rejected`;
	if (status === 402 || text.includes("quota") || text.includes("insufficient")) return `${name} quota or credit used up`;
	if (status === 429) return `${name} busy or rate-limited - try again`;
	let detail = "";
	try {
		const parsed = JSON.parse(body);
		detail = parsed.detail?.message ?? parsed.detail ?? parsed.error?.message ?? parsed.message ?? "";
	} catch {}
	return `${name} error ${status}${detail ? `: ${String(detail).replace(/<[^>]*>/g, "").slice(0, 160)}` : ""}`;
}

export function createTranscriber({ env = process.env, keyFile, stt } = {}) {
	// Older configs had only a top-level keyFile (ElevenLabs).
	const settings = sttSettings({ ...(stt || {}), keyFile: stt?.keyFile ?? keyFile });
	// Test hook kept from the first version.
	if (settings.provider === "elevenlabs" && env.OPENCODE_VOICE_SCRIBE_URL) settings.endpoint = env.OPENCODE_VOICE_SCRIBE_URL;
	let key;
	return {
		settings,
		available() {
			key ??= loadKey(settings, env);
			return !!key;
		},
		/** @returns {Promise<string>} the transcript */
		async transcribe(audio, mimeType) {
			key ??= loadKey(settings, env);
			if (!key) throw new Error(`${settings.name} key not set (${settings.keyEnv}, or stt.keyFile in config.json)`);
			const type = String(mimeType || "audio/webm").split(";")[0];
			const form = new FormData();
			form.append("file", new File([audio], fileNameFor(type), { type }));
			let url, headers;
			if (settings.provider === "elevenlabs") {
				url = settings.endpoint || `${settings.baseUrl}/speech-to-text`;
				headers = { "xi-api-key": key };
				form.append("model_id", settings.model);
				form.append("tag_audio_events", "false");
				if (settings.language) form.append("language_code", settings.language);
			} else {
				url = `${settings.baseUrl}/audio/transcriptions`;
				headers = key === "none" ? {} : { authorization: `Bearer ${key}` };
				form.append("model", settings.model);
				form.append("response_format", "json");
				if (settings.language) form.append("language", settings.language);
			}
			const res = await fetch(url, { method: "POST", headers, body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
			if (!res.ok) throw new Error(reasonFor(settings.name, res.status, await res.text().catch(() => "")));
			const data = await res.json();
			return String(data.text ?? "").trim();
		},
	};
}
