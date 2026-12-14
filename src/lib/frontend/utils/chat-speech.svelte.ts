const MAX_UTTERANCE = 650;

function speechText(html: string): string {
	const separated = html
		.replace(/<br\s*\/?\s*>/gi, " ")
		.replace(/<\/(?:p|li|div|pre|h[1-6]|blockquote|td|th|tr)>/gi, "$& ");
	return (
		new DOMParser()
			.parseFromString(separated, "text/html")
			.body.textContent?.replace(/\s+/g, " ")
			.trim() ?? ""
	);
}

function selectLocalVoice(
	voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | undefined {
	const local = voices.filter((voice) => voice.localService === true);
	if (local.length === 0) return undefined;
	const locale = (navigator.language || "en").toLowerCase();
	return (
		local.find((item) => item.lang.toLowerCase() === locale) ??
		local.find(
			(item) => item.lang.toLowerCase().split("-")[0] === locale.split("-")[0],
		) ??
		local.find((item) => item.default) ??
		local[0]
	);
}

export function createChatSpeech() {
	const state = $state({
		index: null as number | null,
		paused: false,
		available: false,
		error: "",
	});
	let utterance: SpeechSynthesisUtterance | undefined;
	let playback = 0;
	let cachedVoices: SpeechSynthesisVoice[] = [];
	let pendingPlay: { index: number; html: string; token: number } | null = null;

	function stop() {
		playback++;
		pendingPlay = null;
		state.index = null;
		state.paused = false;
		if (utterance && typeof window !== "undefined" && window.speechSynthesis) {
			window.speechSynthesis.cancel();
		}
		utterance = undefined;
	}

	function refreshVoices() {
		if (typeof window === "undefined" || !window.speechSynthesis) return;
		cachedVoices = window.speechSynthesis.getVoices();
		if (pendingPlay && cachedVoices.length > 0) {
			const queued = pendingPlay;
			pendingPlay = null;
			if (queued.token === playback) {
				startSpeaking(queued.index, queued.html, cachedVoices);
			}
		}
	}

	function startSpeaking(
		index: number,
		html: string,
		voices: SpeechSynthesisVoice[],
	) {
		const synthesis = window.speechSynthesis;
		const voice = selectLocalVoice(voices);
		state.error = "";
		if (!voice) {
			state.error = "No on-device voice is available.";
			return;
		}
		const text = speechText(html);
		if (!text) return;
		const current = playback;
		let offset = 0;
		state.index = index;
		const next = () => {
			if (current !== playback) return;
			if (offset >= text.length) {
				utterance = undefined;
				state.index = null;
				state.paused = false;
				return;
			}
			const end = Math.min(offset + MAX_UTTERANCE, text.length);
			const boundary = end === text.length ? end : text.lastIndexOf(" ", end);
			const cut = boundary > offset ? boundary : end;
			const chunk = text.slice(offset, cut);
			offset = text[cut] === " " ? cut + 1 : cut;
			const currentUtterance = new SpeechSynthesisUtterance(chunk);
			currentUtterance.voice = voice;
			currentUtterance.lang = voice.lang;
			currentUtterance.onend = next;
			currentUtterance.onerror = () => {
				if (current !== playback) return;
				stop();
				state.error = "Read-aloud stopped. Try playing the reply again.";
			};
			utterance = currentUtterance;
			synthesis.speak(currentUtterance);
		};
		next();
	}

	function play(index: number, html: string) {
		if (!state.available) return;
		stop();
		const voices = window.speechSynthesis.getVoices();
		if (voices.length > 0) {
			cachedVoices = voices;
			startSpeaking(index, html, voices);
			return;
		}
		if (cachedVoices.length > 0) {
			startSpeaking(index, html, cachedVoices);
			return;
		}
		// Chrome/Safari often populate voices asynchronously via `voiceschanged`.
		const token = playback;
		pendingPlay = { index, html, token };
		state.error = "";
		setTimeout(() => {
			if (!pendingPlay || pendingPlay.token !== token) return;
			const retryVoices = window.speechSynthesis.getVoices();
			pendingPlay = null;
			if (retryVoices.length > 0) {
				cachedVoices = retryVoices;
				startSpeaking(index, html, retryVoices);
			} else {
				state.error = "No on-device voice is available.";
			}
		}, 400);
	}

	function togglePause() {
		if (state.index === null) return;
		if (state.paused) window.speechSynthesis.resume();
		else window.speechSynthesis.pause();
		state.paused = !state.paused;
	}

	function mount() {
		state.available =
			typeof window.speechSynthesis !== "undefined" &&
			typeof SpeechSynthesisUtterance !== "undefined";
		if (state.available) {
			refreshVoices();
			window.speechSynthesis.addEventListener?.("voiceschanged", refreshVoices);
		}
		window.addEventListener("pagehide", stop);
		return () => {
			if (state.available) {
				window.speechSynthesis.removeEventListener?.(
					"voiceschanged",
					refreshVoices,
				);
			}
			window.removeEventListener("pagehide", stop);
			stop();
		};
	}

	return { state, play, stop, togglePause, mount };
}
