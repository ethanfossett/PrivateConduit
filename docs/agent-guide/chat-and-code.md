# Chat and Code roadmap

Conduit has a projectless conversation inbox for general Chat and a separate workspace for Code. Code uses OpenCode sessions and streaming. Chat uses tool-free generation. The dedicated OpenCode runtime provides stateless replies, and an optional NodeCode stream adapter delivers incremental text.

## NodeCode onboarding

- **Settings → Integrations → NodeCode** connects a regular key through OpenCode, reports the connected server version, and distinguishes a saved credential from an available model and a successful response.
- The NodeCode card uses the project-scoped integration catalog. A live server can list a custom integration while the single-integration endpoint returns 404, so the card uses the catalog for discovery.
- **Test connection** sends a single short generation request that can use account credit. **New chat with Cyber v1** uses OpenCode's session creation model field. The model belongs to the new session.
- Read [architecture](architecture.md) and [testing](testing.md) before changing the relay. Start with `src/lib/handlers/nodecode.ts`, `src/lib/nodecode.ts`, and `src/lib/frontend/components/overlays/NodecodeCard.svelte`. The other provider and session controls continue to use the shared client in `src/lib/instance/opencode-client.ts`.


## Model selection in Code

Use the model name in the Code composer to choose the provider and model for that session's next prompt. The relay saves the selection with that session ID and restores it when you reopen the chat. Changing the picker leaves running replies alone. The star sets the project default separately.

Code sessions can run in parallel in the same project. To verify, start a reply with NodeCode Cyber and choose **New session** from the same tab while it is running. Select DeepSeek V4.1 Flash in the new session and send a prompt. Switch between the sessions in the sidebar and confirm that both replies finish and each picker retains its selection after reload. A session's **Queue** action waits for that session's current turn.

## Milestones and release checks

| Work item | Implementation | Verification |
| --- | --- | --- |
| NodeCode preview | Provider Setup and Code session model selection | Existing account inference and restored session in the local browser preview. Physical iPhone PWA check pending. |
| Chat isolation | Dedicated model runtime, private home, separate network namespace with a fixed TLS bridge, authenticated relay routes | Relay routing and storage tests, plus live tool-free NodeCode generation in the isolated runtime. |
| Chat inbox and temporary mode | Projectless routes, conversation history, text drafts and attachments, memory-only temporary chats | Desktop and mobile browser workflows and relay storage tests. |
| Private search | Explicit query review, isolated Mullvad worker, reviewed snippets and page excerpts, citations | Worker and relay regressions, browser replay, and live fail-closed preview with the VPN disconnected. Keyless SearXNG search and live page reading were verified through a dedicated Mullvad tunnel. |
| Code handoff | Review and edit one message, select a Code project, and create an unsent Code draft | Desktop and mobile browser replay creates a Code session, verifies the edited draft survives reload and detects any automatic send. |

## Privacy and release boundaries

- Tailscale is the route from the phone to Conduit. Mullvad is the route from the search worker to the web.
- A hosted model receives the prompt and any excerpts supplied for the answer. A search provider can see the query and any search account identifier. Keep those distinctions visible in the product.
- Keep search disabled until the worker can prove its restricted egress. Use an existing Brave Search credential or the bundled keyless SearXNG profile.
- Keep machine-specific configs, account keys, saved conversations, and private preview addresses outside this public repository. Keep each milestone independently reviewable.

## Verification

Run `pnpm check`, `pnpm lint`, `pnpm test:unit`, and `pnpm build` from this checkout. The NodeCode card has desktop and mobile browser coverage in `test/e2e/specs/client-recovery.spec.ts`. That test simulates provider responses. A physical device and actual inference need separate checks.

### Preview results

- OpenCode 2.4.4 passed the live API contract suite. On the preview host, the connected Cyber v1 account passed both the tool-free OpenCode generation request and the direct NodeCode stream. OpenCode loads provider plugins in the background, so a successful server health check can precede model availability.
- Live loopback preview against OpenCode 2.3.2. The NodeCode card found an existing connection and the short inference test succeeded.
- A mobile-sized Chromium session created a new Cyber v1 chat, received a real streamed response, and restored the conversation after reload. Physical iPhone acceptance is still outstanding.
- The isolated Chat runtime replied through the existing NodeCode account in a mobile-sized Chromium preview. The same preview verified search failed closed with Mullvad disconnected and a temporary transcript was absent after reload and on disk. A locally built worker container also returned HTTP 503 with its network disconnected. The desktop and mobile Chromium regression run passed all 56 Chat, recovery, and terminal cases.

## Running the projectless Chat preview

The **Chat** link opens `/chat`. Conversations have their own authenticated HTTP routes and inbox. A dedicated OpenCode 2.x runtime performs a single stateless, tool-free text generation per turn. It uses the NodeCode Cyber v1 model and receives the recent transcript plus any explicitly attached plain text. The isolated OpenCode endpoint returns a complete reply. To enable incremental Chat replies, set `CONDUIT_CHAT_NODECODE_API_KEY` in a protected relay environment file. The relay makes a fixed HTTPS streaming request to NodeCode with the same model and no tool definitions. The dedicated OpenCode endpoint remains the configuration for installations without the stream key. A failed stream is never retried automatically or sent to a different provider. Code sessions continue to use OpenCode streaming.

1. On Linux, install Bubblewrap and socat, then use the OpenCode 2.x binary already available to the relay. Give the Chat runtime its own server password. Store the password and the regular NodeCode key in a protected environment file outside the checkout.
2. Run `deploy/chat/run-opencode.sh` with `NODECODE_API_KEY` and `CONDUIT_CHAT_OPENCODE_PASSWORD` loaded into its environment. By default, the launcher binds port 4197, starts in an empty workspace, mounts a fresh home in memory, and passes only its dedicated provider and server credentials. Pin the OpenCode binary with `CONDUIT_CHAT_OPENCODE_BINARY` if needed.
3. Set `CONDUIT_CHAT_OPENCODE_URL=http://127.0.0.1:4197` and the matching `CONDUIT_CHAT_OPENCODE_PASSWORD` in the Conduit process environment, then start the relay. Keep the Chat runtime's port out of the Code registry, public proxy, and Tailscale Serve configuration.

The launcher uses an isolated Linux network namespace. Its only egress bridge forwards TLS connections to `api.nodecode.ai:443`. The runtime verifies the provider certificate. The only ingress is the dedicated loopback port via a private socket. The sandbox mounts system executables and certificate trust, plus an in-memory home and an empty workspace. Keep Code authenticated with separate credentials. The relay accepts no project, command, permission, or tool fields on Chat routes and refuses generation if a Code instance claims its port.

Ordinary conversations persist under the relay's `chat/` state directory and their unsent text drafts persist in the browser. Temporary chats stay in relay memory until restart, explicit deletion, or expiration after an hour without a completed turn. They have no inbox entry, shareable URL, or stored draft. The hosted model still sees temporary prompts. Chat keeps unsent attachments in the current tab until the page reloads.

The HTTP boundary regression is in `test/unit/server/http-router.test.ts`. The core files are `src/lib/chat/{http,service,types}.ts` and `src/lib/frontend/pages/ConversationPage.svelte`. The tool-free generation contract is documented in [OpenCode's HTTP API](https://opencode.ai/docs/api).

## Optional Mullvad search worker

Chat shows **Web search** only when Conduit has a worker URL and token. Type and review a query, then choose **Run search**. Search results and optional page excerpts stay in memory for up to ten minutes of usable access. To send them to NodeCode, review them and select the checkbox before sending a chat message. A regular chat stores the included source context with that turn. Temporary chat keeps it in memory.

1. Use a dedicated Mullvad WireGuard configuration and an existing Brave Search API credential. Keep both outside the repository with file mode `0600`. Make a protected worker env file with `BRAVE_SEARCH_API_KEY` and `CONDUIT_CHAT_SEARCH_TOKEN`. Generate the token with `openssl rand -hex 32`.
2. Set `CONDUIT_MULLVAD_WIREGUARD_FILE` and `CONDUIT_SEARCH_ENV_FILE` to the absolute paths of those two files. Run `docker compose -f deploy/search/compose.yaml up -d --build` on a host with Compose and a working WireGuard/TUN device. Gluetun owns the VPN network namespace and firewall. The worker shares that namespace, with a read-only filesystem and no added capabilities. Host publishing is loopback only. Never expose the worker through Tailscale Serve or a public proxy.
3. Set `CONDUIT_CHAT_SEARCH_URL=http://127.0.0.1:8754` and the same `CONDUIT_CHAT_SEARCH_TOKEN` on the relay. The default worker port is 8754. An authenticated JSON POST with body `{}` to the worker's `/status` path verifies Mullvad egress without sending a query. Pass the bearer header from a protected config file or stdin when checking it.
4. Verify a search and a page excerpt through the UI. Take the dedicated VPN service down, then verify that search and page reading return unavailable, ordinary Chat can still answer, and Tailscale still serves the relay. Bring the dedicated VPN instance back up and repeat the exit check.

Every request uses Mullvad's in-tunnel SOCKS5 address with remote DNS. The worker verifies the Mullvad exit before transmitting a query or page hostname and has no alternate transport. Brave can associate the reviewed query with its API account. Page reading starts only from a current search result, resolves public IPv4 through Cloudflare DoH over the tunnel, pins the validated destination with TLS hostname verification, and rejects redirects, non-public IPs, non-text media and oversized responses. Pages available only over IPv6 may still appear as indexed snippets. External source links in the transcript open in the browser when clicked and use the browser's own connection.

### Keyless SearXNG setup

Use the same dedicated Mullvad configuration and worker token. Put `CONDUIT_CHAT_SEARCH_PROVIDER=searxng` in the worker environment. Set `CONDUIT_SEARXNG_SECRET` to a separate random value via a protected Compose environment file. Run Compose with `-f deploy/search/compose.yaml -f deploy/search/compose.searxng.yaml up -d --build`. Keep the order of the files so relative paths resolve against the search deployment directory.

SearXNG listens on loopback inside the VPN namespace. Its engine connections use Mullvad's SOCKS5 proxy with remote DNS. The worker verifies exit before each search, sends only the reviewed query, and does not try another provider if the selected backend fails. Public search engines can throttle requests, and particular sites may reject excerpt fetching. The approved indexed results can still be used. The SearXNG container uses a disabled log driver because upstream errors may include query URLs.

Run `python3 -B -m unittest discover -s deploy/search -v` for worker regressions. The worker has no Chat history or model credential mounts and deliberately omits request details from its logs.

- [Mullvad SOCKS5 configuration](https://mullvad.net/en/help/socks5-proxy)
- [Gluetun WireGuard configuration](https://github.com/qdm12/gluetun-wiki/blob/main/setup/options/wireguard.md)
- [Brave Web Search API](https://api-dashboard.search.brave.com/documentation/services/web-search)

## Continuing a Chat message in Code

Choose **Continue in Code** on a message, edit the excerpt, and choose a ready project. In Code, choose **Create session with draft**. The browser stages only the selected text in memory for up to ten minutes, then saves it in the new session's regular Code composer after verifying the matching creation acknowledgment. A draft created from temporary Chat can persist in Code after this explicit transfer. The user controls when it is sent.

The handoff store is `src/lib/frontend/stores/chat-handoff.svelte.ts`. The desktop and mobile round-trip lives in `test/e2e/specs/conversation.spec.ts`.

## Chat turns and inbox

The browser starts a turn with `POST /api/chat/:id/turns` and a UUID. The relay saves the accepted prompt and receipt before generation. The browser reads the conversation while the turn is active and reconciles it when returning to the foreground. Retrying the same accepted request ID does not call the provider again. Regular chats recover after browser reconnect or reload. A relay restart marks an unfinished reply as interrupted and offers an explicit retry. Temporary turns remain memory-only.

**Stop** cancels the active request. Regenerate and edit target the latest prompt and preserve the previous completed turn until its replacement succeeds. Editing reuses previous attachments and sources unless the submitted edit supplies replacements. A reply can be branched into a separate saved conversation. Rename, pin, archive, restore, and JSON export are available under **Manage chat**. Inbox search matches saved conversation titles and message text on the relay.

The turn logic is in `src/lib/chat/service.ts`, the fixed provider stream in `src/lib/chat/nodecode-stream.ts`, and the browser recovery test in `test/e2e/specs/conversation.spec.ts`. Temporary Chat and Code continue to use their existing separate state and routes.

## Voice in Chat

**Dictate** records after a user gesture and stops on a second tap, after one minute, or when the app leaves the foreground. Chat sends the audio to the authenticated `/api/stt` route and displays an editable transcript in the current draft. The route requires the configured Whisper endpoint to be loopback for Chat requests and rejects upstream redirects. A failed upload can be retried while the conversation is open. Temporary chats keep their drafts in memory, and saved chats persist completed transcripts like typed drafts.

The default server endpoint is `http://127.0.0.1:8178/inference`. Run an existing whisper.cpp server bound to loopback with `--convert` for browser audio and a private runtime directory for `--tmp-dir`. Use `--no-gpu` if no GPU memory is available. The Whisper provider receives the recording. NodeCode receives the text only when the user sends the draft.

**Read aloud** uses a voice reported as local by the browser. It has pause, resume, and stop controls and releases playback when leaving the chat. Devices without an available on-device voice show a message when the user tries to play a reply.

The browser controls live in `ChatDictation.svelte` and `chat-speech.svelte.ts`. The replay tests cover microphone release on visibility change, retry without sending, draft reload, and speech controls. To test on an actual iPhone, accept microphone permission, record a phrase, switch apps while recording, then reopen Chat and check the editable transcript and the iOS microphone indicator.

## PDF files in Chat

**+ PDF** opens the file picker and current chat's files. Uploading stores the original on the relay. Attachments recover in the same browser after reload. **Review PDF excerpts** shows the actual page text before sending. Remove pages, trim excerpts, or replace selected text with `[redacted]`. The relay validates the edit against a short-lived review bound to the conversation and draft message. Leave the page field blank to choose up to four relevant pages, or select up to eight pages per PDF using numbers or ranges. The model receives the approved excerpts with neutral document labels and page numbers. Conduit keeps filenames and original file bytes local. Browser reloads retain the attachment selection and require a new review. **Files** searches PDFs by name and extracted text, opens page previews, and provides rename, download, library removal and original deletion. **Show all uploads** exposes regular chat uploads for file management. **Save to library** lets another saved chat reuse the same original.

The Linux relay uses Bubblewrap, prlimit and system Poppler tools (`pdfinfo`, `pdftotext`, `pdftoppm`). PDF parsing and page rendering run with no network, bounded memory, time and output, and a limited read-only filesystem. The initial limits are 10 MiB and 200 pages per file, four PDFs per turn, and 256 MiB of saved originals. A scanned PDF can be viewed, downloaded and managed. Choose **Read text from this page** in the viewer to run English OCR locally for an image-only page. The preview renders the cited page as a PNG inside the app.

Regular PDF files live in the relay's `chat/files/` state directory. Temporary PDF bytes, OCR output and excerpt reviews stay in relay memory. A temporary file cannot enter the library or be attached to a different chat. Deleting a file removes the original and searchable library text. By default the dialog also removes its excerpts and citations from saved turns and affected branches. Earlier messages remain visible and are excluded from future provider context in those conversations. They may still contain quotes, which can be removed by deleting the conversation. Clear the checkbox to retain earlier excerpts. A citation to a deleted original reports that the PDF is unavailable. New prompts only include excerpts from the approved review.

Before release, verify on a real iPhone that a PDF can be picked from Files, recovered after reopening the PWA, reviewed and sent, opened at a cited page, and selected from the library in a second chat. The parser, store, HTTP endpoints and UI live in `src/lib/chat/{pdf,files,file-http}.ts` and `ChatFilesPanel.svelte`.

The PDF privacy regression test captures the provider payload to verify that redacted text, filenames and file IDs stay out. It also checks that approval cannot be used for a different draft or chat, and that quotes in earlier replies are left out of future provider requests after scrubbing. Retries and regenerations reuse the approved excerpt snapshot. Older PDF turns require a fresh review before their excerpts can be sent again.

### Local scanned-page OCR

The viewer reads one page on demand. Selectable text is reused when available. Otherwise Bubblewrap renders the page and runs Tesseract with English trained data. Both processes have no network access, bounded execution and a private in-memory working directory. OCR runs with a single CPU thread. The existing PDF preview and upload stay available when OCR is unavailable.

The browser displays extracted text beside the original and offers **Use this page in draft**. The user still reviews and approves the exact excerpts before sending. OCR adds searchable text to the PDF record for saved chats. Temporary text expires with its original. An OCR failure leaves the original untouched. There is no remote OCR fallback.

To test the complete flow, upload a synthetic scanned receipt in Temporary Chat, extract the total locally, redact the receipt reference, send and open the citation, then delete the conversation. Check that the temporary file and OCR results are gone.

## Conversation context and reasoning

Open **Context** to preview which earlier messages the current draft would recall, see the sources sent with the last completed reply, and pin or exclude eligible messages. A per-chat working brief derives its latest goal, decision, constraint and open question from the user's own words. Explicit lines such as `Decision: Use SQLite` also work. Recent dialogue, pinned messages and locally matched older exchanges fit within a conservative serialized byte budget. The history preview uses the draft text alone, so approved attachments can reduce the final history budget. No provider request, embedding call or cross-chat search happens while arranging context.

Excluding a prompt also omits its immediate reply. Older turns with attachments, PDF excerpts or web sources and their immediate answers stay out of automatic context. A replacement turn drops pins and exclusions from the replaced part of the conversation. PDF scrub clears context references and advances the history boundary. The brief is derived on demand and the last-reply receipt stores source indices, so neither keeps another copy of the conversation text. Temporary chats keep context settings in memory.

When the direct NodeCode stream key is set, the composer offers **Default**, **Fast** and **Think deeper**. Fast and Think deeper send the verified `low` and `high` capabilities on Chat Completions. Retry and regenerate reuse the original effort. Work-in-progress and the existing Stop button apply to all three choices. The stream only displays final-answer text.

## Experimental local duplex voice

The optional relay bridge connects to a vLLM-Omni PersonaPlex worker listening on desktop loopback. Install and benchmark the [quantized 16 GB recipe](https://github.com/vllm-project/vllm-omni/blob/main/recipes/NVIDIA/PersonaPlex-RTX5080-Laptop-16GB.md) separately and use the model id `nvidia/personaplex-7b-v1`. PersonaPlex checkpoint access requires accepting the model terms on Hugging Face. Run the upstream realtime probe with a synthetic recording and verify health, GPU memory, audio continuity and interruptions before setting `CONDUIT_CHAT_DUPLEX_PORT` to the worker's port in the Conduit relay environment. Restart the relay and use **Local voice** from a Chat conversation over authenticated HTTPS. Confirm the status in the installed iPhone PWA, including when the app goes into the background.

The relay allows one voice session at a time and caps sessions at 230 seconds for the recipe's 240-second limit. WebSocket upgrade requires the same origin and an authenticated relay with a PIN. The browser and model stream audio concurrently. At setup, the local model receives a short set of eligible user context from that chat. Conduit does not send voice audio to NodeCode or retain a recording or transcript. The pilot does not save spoken turns to the chat. If the worker is absent, the settings remain disabled by default and text Chat continues to work. Keep the worker on loopback and avoid request logging for private audio.

### CUDA 12 worker for 16 GiB desktop GPUs

The relay can also use the loopback worker in `scripts/chat-personaplex-worker.mjs`. It runs the public [PersonaPlex Q4_K conversion](https://huggingface.co/Codes4Fun/personaplex-7b-v1-q4_k-GGUF) with the pinned [moshi.cpp v0.8.0-beta Linux release](https://github.com/Codes4Fun/moshi.cpp/releases/tag/v0.8.0-beta). Install the runtime in `CONDUIT_PERSONAPLEX_ROOT/moshi-bin-linux-x64-v0.8.0-beta` and preserve the `models/Codes4Fun/<repository>/<file>` layout. Use the pinned URLs and checksums in the release's model manifest. Only the Q4_K weights, config, NATF2 voice, Mimi codec and tokenizer are needed. Supply compatible NVIDIA CUDA 12 user-space libraries `libcudart.so.12`, `libcublas.so.12` and `libcublasLt.so.12` under `CONDUIT_PERSONAPLEX_ROOT/cuda12`. Build the audio adapter on Linux x86-64 with the SDL2 headers.

```sh
cc -std=gnu11 -O2 -Wall -Wextra -Werror -shared -fPIC -pthread \
  $(pkg-config --cflags sdl2) scripts/chat-personaplex-audio.c \
  -o "$CONDUIT_PERSONAPLEX_ROOT/pipe-audio.so" -ldl
```

Start the worker from the repo with `CONDUIT_PERSONAPLEX_ROOT`, `CONDUIT_PERSONAPLEX_PORT` and a private mode-0700 `RUNTIME_DIRECTORY` set. For systemd, use `RuntimeDirectory=conduit-local-duplex`, `RuntimeDirectoryMode=0700` and `LimitCORE=0`. The worker binds only to IPv4 loopback. It starts the model on demand inside a Bubblewrap network and filesystem sandbox. The prompt and mic travel over stdin. Playback uses a private Unix socket, and the worker discards the model's text stream and releases the native model process when the call ends. The native CUDA benchmark on the desktop 4070 Ti SUPER measured 17.6 frames/s, with 12.5 frames/s needed for continuous 80 ms audio. Its reported memory increase was 7,264 MiB. Use the existing relay port setting to connect Conduit after testing the worker.

## Talk to Chat over WebRTC

**Talk to Chat** is a second voice control in the normal Chat composer. The model picker belongs to Chat and applies to typed and spoken turns. With both configured, **Cyber v1** uses NodeCode and **Qwen3 4B · Local** uses the desktop model. The selection is captured when a turn starts and written to the reply. Ordinary retry and regenerate keep that model. A provider failure stays with the selected model.

The browser negotiates a peer connection via the authenticated Chat offer route. The Python worker publishes one Tailnet ICE address and uses no public STUN or TURN. Pipecat receives the microphone track and runs Silero VAD and Smart Turn locally. The worker passes utterance audio only to the desktop Whisper endpoint and delivers finalized text to the browser. The browser uses the normal Chat turn endpoint with a spoken style flag and sends reply phrases to the worker for Pocket TTS. Synthesized chunks and phrase markers travel over the same WebRTC connection's ordered data channel. Browser playback acknowledgements track completed phrases, so an interruption preserves only the acknowledged prefix. Speaker mode pauses the microphone and clears buffered speech during playback, then waits for the speaker echo to decay before listening again. Use **Interrupt** for a manual barge-in. Headphones mode permits speaking over playback, filters transcripts matching the current spoken reply, and lets a short acknowledgement resume playback. A voice disconnect leaves the Chat turn running, with its full text available when the model finishes. The **Let me finish** control holds the automatic turn boundary.

Speech audio, work in progress, and synthesis stay ephemeral. Conduit stores finalized text in a saved Chat and keeps Temporary Chat in memory. Selecting a hosted model sends the finalized transcript and normal approved context; voice does not approve files or initiate searches. The local model receives the same eligible context as structured message roles via a dedicated loopback endpoint, with the latest user utterance as the final message. The current push streams audio as phrases; Whisper transcribes finalized utterances and does not emit live word-by-word captions. Sessions are capped at 15 minutes. The browser releases the microphone when the session ends or the app backgrounds.

### Deploy the Chat voice worker

Use Python 3.12 and install `deploy/chat/voice/requirements.txt` in an isolated environment with CPU PyTorch. Load Pocket TTS and the desired built-in voice once to populate the cache. Keep Whisper on loopback. Set `CONDUIT_CHAT_STT_PORT` for a dedicated speech worker or use the default port 8178. The preview uses CUDA large-v3-turbo on port 8970 and measured 244 ms for a 3.4-second synthetic clip. Run `worker.py` with `CONDUIT_CHAT_VOICE_PORT` set to its loopback HTTP port and `CONDUIT_VOICE_MEDIA_IP` set to the desktop's Tailnet address. Set `HF_HUB_OFFLINE=1` once model files are cached. Prefer outbound firewall rules allowing only loopback and Tailnet peers. Bind signaling to loopback and expose it via the authenticated relay route. Set `CONDUIT_CHAT_VOICE_PORT` on the relay after checking the worker's `/health`. This feature does not require an account with a media service.

To add the optional local model, run an OpenAI-compatible streaming worker such as llama.cpp on its own loopback port, with request/prompt logging disabled. Configure `CONDUIT_CHAT_LOCAL_MODEL_PORT`, `CONDUIT_CHAT_LOCAL_MODEL_ID`, and optionally `CONDUIT_CHAT_LOCAL_MODEL_LABEL` on the relay. The preview uses official Qwen3 4B Q4_K_M with a 32K context and disables its thinking template for quick replies. Separate its port from Code and the dedicated NodeCode OpenCode runtime.

Validate on a physical iPhone over Wi-Fi and cellular with Tailscale connected. Use the speaker, interrupt a spoken answer, try a backchannel, then change the model and type a follow-up into the same thread. Check microphone release and a subsequent reconnect. In an automated browser, verify the selected model and stored prefix from synthetic utterances before interpreting audio transport metrics as an intelligibility result.

The Chat completion adapter measures header and first answer text latency for failed or slow NodeCode requests. Timing records contain no prompt, audio, credentials, or reply text. It accepts terminal completion frames even when the stream closes without a `[DONE]` sentinel, preserves visible partial text on a genuine disconnect, and reports rate limiting, authentication errors, and stalls separately. A stalled request does not silently change providers or repeat the request.

Live voice uses an 18 KB context budget with shorter history excerpts to limit hosted model prefill. It still prioritizes recent turns, pinned messages and recalled decisions. Explicit current-turn content is preserved, and typed Chat outside a call retains its larger history budget.

## iPhone push notifications

On iOS 16.4 or later, open the HTTPS preview in Safari, add Conduit to the Home Screen, and launch it from its icon. Sign in, open **Settings → Alerts**, enable push, and allow notifications when iOS prompts. Use **Send test notification** to check your subscription, then start a Code task, close Conduit, and check Notification Center for the completion. Tap the alert to reopen its session.

The relay sends Web Push for Code events and saved text Chat replies, including when the app is closed. System alerts hide project names and session titles by default. The bell in Chat, Code, and the project list opens full alert history. Its device-level setting enables detailed system previews. Code completions from different sessions have distinct notification tags.

The **Recent alerts** panel retains the latest 100 notifications on the relay, including when push is unavailable. Notification links preserve the destination through PIN sign-in. Saved Chat checkpoints streamed replies so a restart can show the last saved partial response and offer a manual retry. A retry starts a new generation. Temporary Chat stays in memory.

The Alerts panel can clear recent alert history for the whole relay. Use **Cover workspace now** to hide the current workspace without closing it, or enable **Cover workspace when switching apps** on this device. The cover is a visual privacy layer. It leaves sessions and drafts open and does not require another PIN.

### Review a Code run

Open **Review run** from the Code toolbar to see the latest local Git commit, its last-fetched upstream comparison, working-tree changes, pending interactions, and recognized test or check commands from loaded session messages. A completed tool call is evidence that the command ran. Inspect its output before treating it as a passing test.

Use **Start in a new worktree** to make an isolated branch from the project’s current commit. Review its branch and directory before opening it. The relay registers the worktree as a separate project and keeps it after the task. Review run shows changes against the saved worktree base. In a shared checkout, working-tree changes can belong to other sessions.

Open **Private research** to check the Mullvad exit and run a reviewed search. Close the panel to clear the pending query and excerpts from the composer. Links in saved Chat replies open in your regular browser.

On the Ubuntu desktop, **Mullvad Research Browser** opens Firefox with a temporary profile inside Bubblewrap. The browser sees a Wayland display and an in-tunnel SOCKS proxy. Closing it discards the profile. Use the usual browser or desktop controls for regular activity. The launcher works with the existing Mullvad research worker and refuses to open if the Mullvad exit cannot be verified. Run `deploy/search/private-browser --check` to verify the proxy, direct-network block, and headless browser rendering.
