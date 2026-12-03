// OpenCode-Voice mic button, added to the official OpenCode web UI by server/proxy.mjs.
// Tap to record, tap again to stop. The recording goes to
// /__voice/stt (ElevenLabs Scribe on this PC), and the text is typed into the prompt box
// at the cursor. Nothing is ever sent by itself.
(() => {
	if (window.__opencodeVoice) return;
	window.__opencodeVoice = true;

	const EDITOR = '[data-component="composer-editor"]';
	const ACTIONS = '[data-slot="composer-actions"]';
	const TOUCH_BAR = '[data-slot="composer-touch-bar"]';
	const MIC_SVG =
		'<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5" stroke="currentColor"/><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2M5.5 14.5h5" stroke="currentColor" stroke-linecap="round"/></svg>';
	const STOP_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
	const WAIT_SVG =
		'<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity=".3" stroke-width="2"/><path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round"><animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.8s" repeatCount="indefinite"/></path></svg>';

	const style = document.createElement("style");
	style.textContent = `
		#ocv-mic { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; margin-inline-end:4px;
			border:0; border-radius:6px; background:transparent; color:inherit; opacity:.75; cursor:pointer; -webkit-tap-highlight-color:transparent; }
		#ocv-mic[data-place="touch"] { width:44px; height:44px; border-radius:10px; margin-inline-end:2px; }
		#ocv-mic[data-place="touch"] svg { width:20px; height:20px; }
		#ocv-mic:hover { opacity:1; background:rgba(127,127,127,.15); }
		#ocv-mic[data-state="recording"] { opacity:1; color:#fff; background:#d92d20; animation:ocv-pulse 1.2s ease-in-out infinite; }
		#ocv-mic[data-state="busy"] { opacity:1; cursor:wait; }
		@keyframes ocv-pulse { 0%,100% { box-shadow:0 0 0 0 rgba(217,45,32,.5); } 50% { box-shadow:0 0 0 6px rgba(217,45,32,0); } }
		#ocv-status { position:fixed; left:50%; transform:translateX(-50%); bottom:calc(env(safe-area-inset-bottom, 0px) + 120px); z-index:2147483647;
			max-width:min(92vw, 520px); padding:6px 12px; border-radius:8px; font:13px/1.4 system-ui, sans-serif; color:#fff; background:rgba(20,20,20,.88);
			pointer-events:none; opacity:0; transition:opacity .15s; }
		#ocv-status[data-show="1"] { opacity:1; }
		#ocv-status[data-error="1"] { background:#b42318; }
	`;
	document.head.appendChild(style);

	const status = document.createElement("div");
	status.id = "ocv-status";
	status.setAttribute("role", "status");
	status.setAttribute("aria-live", "polite");
	document.documentElement.appendChild(status);
	let statusTimer;
	function say(text, { error = false, ms = 0 } = {}) {
		clearTimeout(statusTimer);
		status.textContent = text || "";
		status.dataset.show = text ? "1" : "0";
		status.dataset.error = error ? "1" : "0";
		if (text && ms) statusTimer = setTimeout(() => say(""), ms);
	}

	// Remember where the cursor was in the prompt, so the text lands there after the tap.
	let savedRange = null;
	document.addEventListener("selectionchange", () => {
		const sel = document.getSelection();
		if (!sel || !sel.rangeCount) return;
		const node = sel.anchorNode;
		const el = node && (node.nodeType === 1 ? node : node.parentElement);
		if (el && el.closest(EDITOR)) savedRange = sel.getRangeAt(0).cloneRange();
	});

	function insertIntoPrompt(text) {
		const editor = document.querySelector(EDITOR);
		if (!editor) return false;
		editor.focus();
		const sel = document.getSelection();
		sel.removeAllRanges();
		if (savedRange && editor.contains(savedRange.startContainer)) {
			sel.addRange(savedRange);
		} else {
			const r = document.createRange();
			r.selectNodeContents(editor);
			r.collapse(false);
			sel.addRange(r);
		}
		const before = (editor.innerText || "").replace(/\n$/, "");
		const sep = before && !/\s$/.test(before) ? " " : "";
		// execCommand fires the same beforeinput/input events as typing, so OpenCode's editor
		// updates its own draft state exactly as if the words had been typed.
		const ok = document.execCommand("insertText", false, sep + text);
		return ok && (editor.innerText || "").includes(text);
	}

	// ---------- recording ----------
	let recorder = null;
	let starting = false;
	let busy = false;
	let micPage = "";

	function setState(state) {
		const b = document.getElementById("ocv-mic");
		if (!b) return;
		b.dataset.state = state;
		b.innerHTML = state === "recording" ? STOP_SVG : state === "busy" ? WAIT_SVG : MIC_SVG;
		const label = state === "recording" ? "Stop recording" : state === "busy" ? "Transcribing" : "Speak into the prompt";
		b.setAttribute("aria-label", label);
		b.title = label;
	}

	async function toggle() {
		if (busy) return;
		if (recorder) {
			recorder.stop();
			return;
		}
		if (starting) return;
		if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
			say("The microphone needs the https link (Tailscale) or this PC.", { error: true, ms: 6000 });
			return;
		}
		starting = true;
		let stream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		} catch (error) {
			say(`Microphone blocked: ${error.message}`, { error: true, ms: 6000 });
			return;
		} finally {
			starting = false;
		}
		const type = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find(t => window.MediaRecorder?.isTypeSupported?.(t)) ?? "";
		const chunks = [];
		micPage = location.pathname;
		recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
		recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
		recorder.onstop = async () => {
			stream.getTracks().forEach(t => t.stop());
			const mime = recorder.mimeType || type || "audio/webm";
			recorder = null;
			busy = true;
			setState("busy");
			say("Transcribing…");
			try {
				const res = await fetch("/__voice/stt", {
					method: "POST",
					headers: { "content-type": mime.split(";")[0] },
					body: new Blob(chunks, { type: mime }),
					signal: AbortSignal.timeout(70000),
				});
				const data = await res.json().catch(() => ({}));
				if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
				const text = String(data.text || "").trim();
				if (!text) say("Heard nothing - try again.", { ms: 4000 });
				else if (location.pathname !== micPage) {
					await navigator.clipboard?.writeText(text).catch(() => {});
					say("You switched chats, so the text was copied - paste it.", { ms: 6000 });
				} else if (!insertIntoPrompt(text)) {
					await navigator.clipboard?.writeText(text).catch(() => {});
					say("Could not type into the prompt, so the text was copied - paste it.", { ms: 6000 });
				} else say("");
			} catch (error) {
				say(error.name === "TimeoutError" ? "Transcription timed out - try again." : error.message, { error: true, ms: 7000 });
			} finally {
				busy = false;
				setState("idle");
			}
		};
		recorder.start();
		setState("recording");
		say("Listening… tap again to stop");
	}

	// A page put away while recording must stop, or the recorder stays hot for hours.
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden" && recorder) recorder.stop();
	});

	// ---------- the button: kept beside Send, whatever OpenCode re-renders ----------
	// Phone layout: a bottom touch bar (+ / @ ! ... Send). Desktop: the action row inside the prompt.
	function mount() {
		const bar = document.querySelector(TOUCH_BAR);
		const actions = bar || document.querySelector(ACTIONS);
		if (!actions || actions.querySelector("#ocv-mic")) return;
		document.getElementById("ocv-mic")?.remove();
		const b = document.createElement("button");
		b.id = "ocv-mic";
		b.type = "button";
		b.dataset.place = bar ? "touch" : "desk";
		// Keep the prompt's cursor and keyboard where they are when the mic is tapped.
		b.addEventListener("pointerdown", e => e.preventDefault());
		b.addEventListener("mousedown", e => e.preventDefault());
		b.addEventListener("click", e => {
			e.preventDefault();
			e.stopPropagation();
			toggle();
		});
		const send = actions.querySelector('[data-action="composer-submit"]');
		actions.insertBefore(b, send && send.parentElement === actions ? send : actions.firstChild);
		setState(recorder ? "recording" : busy ? "busy" : "idle");
	}

	fetch("/__voice/config")
		.then(r => r.json())
		.then(cfg => {
			if (!cfg.mic) return;
			new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
			mount();
		})
		.catch(() => {});
})();
