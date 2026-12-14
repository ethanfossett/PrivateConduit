<script lang="ts">
	import { onDestroy } from "svelte";
	import type { ChatConversation } from "../../../chat/types.js";

	let {
		chat,
		requestId,
		disabled,
		renderIdleTrigger = true,
		onActivity,
		onStatus,
		onTranscript,
		onInterrupt,
	}: {
		chat: ChatConversation;
		requestId: string | null;
		disabled: boolean;
		renderIdleTrigger?: boolean;
		onActivity: (active: boolean) => void;
		onStatus?: (status: "idle" | "connecting" | "listening") => void;
		onTranscript: (text: string) => Promise<void>;
		onInterrupt: (requestId: string, played: number) => Promise<void>;
	} = $props();

	let status = $state<"idle" | "connecting" | "listening">("idle");
	let note = $state("");
	let transcript = $state("");
	let transcribing = $state(false);
	let hold = $state(false);
	let muted = $state(false);
	let headphones = $state(false);
	let speakerPlaying = $state(false);
	let speakerTail: ReturnType<typeof setTimeout> | undefined;
	let peer: RTCPeerConnection | undefined;
	let channel: RTCDataChannel | undefined;
	let mic: MediaStream | undefined;
	let audio: AudioContext | undefined;
	let startup: ReturnType<typeof setTimeout> | undefined;
	let network: ReturnType<typeof setTimeout> | undefined;
	let keepalive: ReturnType<typeof setInterval> | undefined;
	let activity: ReturnType<typeof setInterval> | undefined;
	let duckTimer: ReturnType<typeof setTimeout> | undefined;
	let offerAbort: AbortController | undefined;
	let volume: GainNode | undefined;
	let epoch = 0;
	let rate = 24_000;
	let next = 0;
	let currentId: string | null = null;
	let interruptedId: string | null = null;
	let offset = 0;
	let pendingPhrases = 0;
	let lastReply = "";
	let played = 0;
	let outputFinished = false;
	let missingAudio = false;
	let hearing = false;
	const sources = new Set<AudioBufferSourceNode>();

	function send(data: object) {
		if (channel?.readyState !== "open") return false;
		channel.send(JSON.stringify({ type: "conduit-voice", ...data }));
		return true;
	}

	function syncMicrophone() {
		const enabled = !muted && (headphones || !speakerPlaying);
		for (const track of mic?.getAudioTracks() ?? []) track.enabled = enabled;
		send({ kind: "capture", enabled });
	}

	function setSpeakerPlaying(active: boolean) {
		if (speakerPlaying === active) return;
		speakerPlaying = active;
		syncMicrophone();
	}

	function releaseSpeaker() {
		clearTimeout(speakerTail);
		speakerTail = setTimeout(() => setSpeakerPlaying(false), 320);
	}

	function releaseAfterReply() {
		if (speakerPlaying && outputFinished && pendingPhrases === 0 && sources.size === 0)
			releaseSpeaker();
	}

	function clearAudio() {
		for (const source of sources) {
			source.onended = null;
			try { source.stop(); } catch { /* Already stopped. */ }
			source.disconnect();
		}
		sources.clear();
		next = 0;
		releaseSpeaker();
	}

	export async function interrupt() {
		const id = currentId ?? requestId;
		const heard = played;
		const truncated = lastReply.length > heard || !outputFinished;
		if (id) interruptedId = id;
		clearAudio();
		send({ kind: "flush" });
		hearing = false;
		restoreVolume();
		if (audio?.state === "suspended") void audio.resume().catch(() => {});
		if (id && truncated) await onInterrupt(id, heard);
	}

	function stop(message = "") {
		if (status === "idle") return;
		epoch++;
		offerAbort?.abort();
		offerAbort = undefined;
		clearTimeout(startup);
		clearTimeout(network);
		clearInterval(keepalive);
		keepalive = undefined;
		clearInterval(activity);
		activity = undefined;
		clearTimeout(duckTimer);
		send({ kind: "close" });
		channel?.close();
		peer?.close();
		channel = undefined;
		peer = undefined;
		for (const track of mic?.getTracks() ?? []) track.stop();
		mic = undefined;
		clearAudio();
		clearTimeout(speakerTail);
		speakerPlaying = false;
		if (audio) void audio.close().catch(() => {});
		audio = undefined;
		volume = undefined;
		status = "idle";
		hold = false;
		muted = false;
		transcribing = false;
		transcript = "";
		note = message;
		currentId = null;
		interruptedId = null;
		offset = played = pendingPhrases = 0;
		lastReply = "";
		outputFinished = false;
		hearing = false;
		onActivity(false);
	}

	function restoreVolume() {
		clearTimeout(duckTimer);
		if (audio && volume) volume.gain.setTargetAtTime(1, audio.currentTime, 0.025);
	}

	function monitorMicrophone(ctx: AudioContext, stream: MediaStream) {
		const input = ctx.createMediaStreamSource(stream);
		const meter = ctx.createAnalyser();
		meter.fftSize = 1024;
		const silent = ctx.createGain();
		silent.gain.value = 0;
		input.connect(meter).connect(silent).connect(ctx.destination);
		const samples = new Float32Array(meter.fftSize);
		let loud = 0;
		activity = setInterval(() => {
			if (ctx.state !== "running" || !headphones || muted || !volume || next < ctx.currentTime || hearing) {
				loud = 0;
				return;
			}
			meter.getFloatTimeDomainData(samples);
			let energy = 0;
			for (const sample of samples) energy += sample * sample;
			loud = energy / samples.length > 0.00045 ? loud + 1 : 0;
			if (loud !== 2) return;
			// The speaker reacts first. Only the local speech detector and
			// transcript can actually cancel the turn or submit a correction.
			volume.gain.setTargetAtTime(0.12, ctx.currentTime, 0.012);
			clearTimeout(duckTimer);
			duckTimer = setTimeout(restoreVolume, 360);
		}, 30);
	}

	function play(pcm: string) {
		const ctx = audio;
		if (!ctx || pcm.length > 12_000) return;
		const bytes = Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0));
		if (!bytes.length || bytes.length % 2) return;
		if (next - ctx.currentTime > 6) {
			stop("Voice playback fell behind. The reply is still available in Chat.");
			return;
		}
		clearTimeout(speakerTail);
		setSpeakerPlaying(true);
		const data = new DataView(bytes.buffer);
		const buffer = ctx.createBuffer(1, bytes.length / 2, rate);
		const samples = buffer.getChannelData(0);
		for (let index = 0; index < samples.length; index++) samples[index] = data.getInt16(index * 2, true) / 32768;
		const player = ctx.createBufferSource();
		player.buffer = buffer;
		player.connect(volume ?? ctx.destination);
		if (next < ctx.currentTime) next = ctx.currentTime + 0.04;
		sources.add(player);
		player.onended = () => {
			sources.delete(player);
			player.disconnect();
			releaseAfterReply();
		};
		player.start(next);
		next += buffer.duration;
	}

	function markWhenPlayed(end: number) {
		const ctx = audio;
		if (!ctx) return;
		if (next <= ctx.currentTime) {
			played = Math.max(played, end);
			return;
		}
		const marker = ctx.createBufferSource();
		marker.buffer = ctx.createBuffer(1, 1, rate);
		marker.connect(ctx.destination);
		sources.add(marker);
		marker.onended = () => {
			played = Math.max(played, end);
			sources.delete(marker);
			marker.disconnect();
			releaseAfterReply();
		};
		marker.start(next);
	}

	function spokenText(raw: string) {
		return raw.replace(/\[(?:D\d+:p\d+|\d+)\]/g, "").replace(/[`*_#]/g, "").trim();
	}

	function feed(id: string, reply: string, complete: boolean) {
		if (id === interruptedId) return;
		if (currentId !== id) {
			clearAudio();
			currentId = id;
			offset = played = pendingPhrases = 0;
			lastReply = "";
			outputFinished = false;
			missingAudio = false;
		}
		lastReply = reply;
		while (offset < reply.length && pendingPhrases < 3) {
			const pending = reply.slice(offset);
			const boundary = /[.!?](?=\s)|\n/.exec(pending);
			let end = boundary && boundary.index < 350 ? boundary.index + 1 : 0;
			if (end < 14 && !complete && pending.length < 105) break;
			if (!end && pending.length > 320) {
				const space = pending.lastIndexOf(" ", 320);
				end = space > 0 ? space + 1 : 320;
			}
			if (!end && pending.length >= 105) {
				const comma = /[,;:](?=\s)/.exec(pending);
				if (comma && comma.index >= 45 && comma.index < 320) end = comma.index + 1;
			}
			if (!end && complete) end = pending.length;
			if (!end) break;
			const text = spokenText(pending.slice(0, end));
			if (text) {
				if (!send({ kind: "speak", id, end: offset + end, text })) break;
				pendingPhrases++;
			}
			offset += end;
		}
		outputFinished = complete;
		releaseAfterReply();
	}

	$effect(() => {
		const id = requestId;
		const run = chat.turn;
		const last = chat.messages.at(-1);
		if (!id || status !== "listening") return;
		if (run?.id === id && run.status === "running") feed(id, run.reply ?? "", false);
		if (last?.voiceTurnId === id && !last.interrupted) feed(id, last.text, true);
		if (run?.id === id && run.status === "failed") {
			feed(id, run.reply ?? "", true);
			note = run.error ?? "The selected model could not answer.";
		}
	});

	async function incoming(event: MessageEvent) {
		if (typeof event.data !== "string") return;
		const data = JSON.parse(event.data);
		if (data.kind === "ready" && Number.isInteger(data.rate) && data.rate >= 8000 && data.rate <= 48000) {
			rate = data.rate;
			clearTimeout(startup);
			status = "listening";
			syncMicrophone();
		} else if (data.kind === "speech-start") {
			if (muted || (!headphones && speakerPlaying)) return;
			hearing = !!(currentId && (!outputFinished || pendingPhrases || offset < lastReply.length || sources.size));
			if (hearing) {
				clearTimeout(duckTimer);
				send({ kind: "pause-output", enabled: true });
				if (audio?.state === "running") void audio.suspend().catch(() => {});
			}
		} else if (data.kind === "transcribing") {
			if (!muted && (headphones || !speakerPlaying)) transcribing = true;
		} else if (data.kind === "transcript" && typeof data.text === "string") {
			transcribing = false;
			if (muted || (!headphones && speakerPlaying)) return;
			const said = data.text.trim();
			const backchannel = /^(?:m+h+m+|mm[ -]?hmm|uh[ -]?huh|yeah|okay|ok|right|thanks|thank you)[.!?,]*$/i.test(said);
			const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
			const phrase = normalize(said);
			const echo = hearing && phrase.split(" ").length >= 3 && ` ${normalize(lastReply)} `.includes(` ${phrase} `);
			if (!said || (hearing && backchannel) || echo) {
				hearing = false;
				restoreVolume();
				send({ kind: "pause-output", enabled: false });
				if (audio?.state === "suspended") await audio.resume();
				return;
			}
			transcript = said;
			note = "";
			if (hearing || (currentId && !outputFinished && interruptedId !== currentId)) await interrupt();
			if (!/^(?:stop|wait|hold on|one second)[.!?]?$/i.test(said)) await onTranscript(said);
		} else if (data.kind === "audio" && data.id === currentId && data.id !== interruptedId && typeof data.pcm === "string") {
			play(data.pcm);
		} else if (data.kind === "audio-end" && data.id === currentId && data.id !== interruptedId && Number.isInteger(data.end)) {
			if (!missingAudio) markWhenPlayed(data.end);
			pendingPhrases = Math.max(0, pendingPhrases - 1);
			feed(data.id, lastReply, outputFinished);
		} else if (data.kind === "transcript-error" || data.kind === "synthesis-error") {
			transcribing = false;
			if (data.kind === "synthesis-error" && data.id === currentId) {
				missingAudio = true;
				pendingPhrases = Math.max(0, pendingPhrases - 1);
				feed(data.id, lastReply, outputFinished);
			}
			note = data.kind === "transcript-error" ? "Could not transcribe. Try again." : "A phrase could not be spoken. The full text is available in Chat.";
			restoreVolume();
			send({ kind: "pause-output", enabled: false });
			if (audio?.state === "suspended") void audio.resume().catch(() => {});
		}
	}

	$effect(() => {
		onStatus?.(status);
	});

	export async function start() {
		if (status !== "idle" || disabled) return;
		const run = ++epoch;
		status = "connecting";
		note = "";
		onActivity(true);
		try {
			const ctx = new AudioContext({ latencyHint: "interactive" });
			audio = ctx;
			volume = ctx.createGain();
			volume.connect(ctx.destination);
			await ctx.resume();
			if (run !== epoch) return;
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			});
			if (run !== epoch) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			mic = stream;
			monitorMicrophone(ctx, stream);
			const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
			peer = pc;
			for (const track of stream.getAudioTracks()) pc.addTransceiver(track, { direction: "sendonly" });
			const dc = pc.createDataChannel("data");
			channel = dc;
			dc.onopen = () => {
				if (run !== epoch) return;
				send({ kind: "hello" });
				clearInterval(keepalive);
				keepalive = setInterval(() => {
					if (run !== epoch || dc.readyState !== "open") {
						clearInterval(keepalive);
						keepalive = undefined;
						return;
					}
					dc.send("ping");
				}, 1_000);
			};
			dc.onmessage = (event) => {
				if (run === epoch) void incoming(event).catch(() => {
					note = "Could not continue the voice turn. Try again.";
				});
			};
			pc.onconnectionstatechange = () => {
				if (run !== epoch) return;
				clearTimeout(network);
				if (pc.connectionState === "failed" || pc.connectionState === "closed") stop("Voice disconnected.");
				else if (pc.connectionState === "disconnected")
					network = setTimeout(() => stop("Voice disconnected."), 4_000);
			};
			dc.onclose = () => { if (run === epoch) stop("Voice disconnected."); };
			startup = setTimeout(() => stop("Could not connect to local voice."), 12_000);
			await pc.setLocalDescription(await pc.createOffer());
			await new Promise<void>((resolve) => {
				if (pc.iceGatheringState === "complete") return resolve();
				const ready = () => {
					if (pc.iceGatheringState !== "complete") return;
					clearTimeout(timer);
					pc.removeEventListener("icegatheringstatechange", ready);
					resolve();
				};
				const timer = setTimeout(() => {
					pc.removeEventListener("icegatheringstatechange", ready);
					resolve();
				}, 1_200);
				pc.addEventListener("icegatheringstatechange", ready);
			});
			if (run !== epoch) return;
			const controller = new AbortController();
			offerAbort = controller;
			const response = await fetch(`/api/chat/${chat.id}/voice/offer`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Conduit-Chat": "1" },
				body: JSON.stringify({ sdp: pc.localDescription?.sdp }),
				signal: controller.signal,
			});
			if (offerAbort === controller) offerAbort = undefined;
			if (!response.ok) {
				const error = await response.json().catch(() => null);
				throw new Error(error?.message ?? "Could not connect to local voice.");
			}
			const answer = await response.json();
			if (run === epoch) await pc.setRemoteDescription(answer);
		} catch (error) {
			if (run === epoch) {
				offerAbort = undefined;
				stop(error instanceof Error ? error.message : "Could not start voice.");
			}
		}
	}

	function toggleMute() {
		muted = !muted;
		syncMicrophone();
	}

	function toggleHold() {
		hold = !hold;
		send({ kind: "hold", enabled: hold });
	}

	function hidden() {
		if (document.hidden) stop("Voice paused when Chat went into the background.");
	}

	onDestroy(() => stop());
</script>

<svelte:document onvisibilitychange={hidden} />
<svelte:window onpagehide={() => stop()} />

{#if status === "idle"}
	{#if renderIdleTrigger}
		<button type="button" class="text-text-muted underline" {disabled} onclick={start}>Talk to Chat</button>
	{/if}
	{#if transcript || note}
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-bg-surface px-3 py-2 text-xs text-text-muted">
			{#if transcript}<span class="break-words">Heard you say “{transcript}”</span>{/if}
			{#if note}<span role="status">{note}</span>{/if}
		</div>
	{/if}
{:else}
	<div class="flex flex-wrap items-center gap-2 rounded-2xl border border-accent/40 bg-bg-surface px-3 py-2 text-xs">
		<button type="button" class="min-h-[44px] sm:min-h-[32px] rounded-lg border border-error/40 px-2.5 py-1 font-medium text-error hover:bg-bg-alt" onclick={() => stop()}>End voice</button>
		{#if status === "listening"}
			<button type="button" class="min-h-[44px] sm:min-h-[32px] rounded-lg border border-border px-2.5 py-1 text-text-muted hover:bg-bg-alt hover:text-text" aria-pressed={muted} onclick={toggleMute}>{muted ? "Unmute mic" : "Mute mic"}</button>
			<button type="button" class="min-h-[44px] sm:min-h-[32px] rounded-lg border border-border px-2.5 py-1 text-text-muted hover:bg-bg-alt hover:text-text" aria-pressed={headphones} onclick={() => { headphones = !headphones; syncMicrophone(); }}>{headphones ? "Headphones mode" : "Speaker mode"}</button>
			{#if speakerPlaying || (requestId && chat.turn?.id === requestId && chat.turn.status === "running")}
				<button type="button" class="min-h-[44px] sm:min-h-[32px] rounded-lg border border-accent px-2.5 py-1 font-medium text-accent hover:bg-bg-alt" onclick={() => void interrupt().catch(() => { note = "Could not interrupt the reply."; })}>Interrupt</button>
			{/if}
			<button type="button" class="min-h-[44px] sm:min-h-[32px] rounded-lg border border-border px-2.5 py-1 text-text-muted hover:bg-bg-alt hover:text-text" aria-pressed={hold} onclick={toggleHold}>{hold ? "Let Chat respond" : "Let me finish"}</button>
		{/if}
		<span role="status" class="text-text-muted">{status === "connecting" ? "Connecting to local audio…" : muted ? "Mic muted" : !headphones && speakerPlaying ? "Speaking · mic paused" : transcribing ? "Transcribing…" : hold ? "Listening until you’re ready" : "Mic on"}</span>
		{#if transcript}<span class="basis-full break-words text-text-muted">Heard you say “{transcript}”</span>{/if}
		{#if note}<span role="status" class="basis-full text-text-muted">{note}</span>{/if}
	</div>
{/if}
