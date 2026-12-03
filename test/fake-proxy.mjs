// Starts the real proxy in front of the real OpenCode server, with a fake transcriber
// (no ElevenLabs call, zero cost). Prints the port, then serves until killed.
import { createVoiceServer } from "../server/proxy.mjs";
import { createAuth } from "../server/auth.mjs";

const phrase = process.argv[2] || "hello from the voice plugin";
const server = createVoiceServer({
	auth: createAuth(),
	transcriber: { available: () => true, transcribe: async audio => (audio.length > 0 ? phrase : "") },
});
server.listen(0, "127.0.0.1", () => console.log(`PORT ${server.address().port}`));
