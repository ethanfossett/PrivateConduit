<script lang="ts">
	import { onMount } from "svelte";
	import ChatComposer from "../components/chat/ChatComposer.svelte";
	import ChatContextPanel from "../components/chat/ChatContextPanel.svelte";
	import ChatFilesPanel from "../components/chat/ChatFilesPanel.svelte";
	import ChatHandoffPanel from "../components/chat/ChatHandoffPanel.svelte";
	import ChatHeaderBar from "../components/chat/ChatHeaderBar.svelte";
	import ChatInboxDrawer from "../components/chat/ChatInboxDrawer.svelte";
	import ChatMessageList from "../components/chat/ChatMessageList.svelte";
	import ChatResearchPanel from "../components/chat/ChatResearchPanel.svelte";
	import SecretReviewModal from "../components/input/SecretReviewModal.svelte";
	import PrivacySheet from "../components/privacy/PrivacySheet.svelte";
	import { createConversationController } from "../stores/conversation.svelte.js";
	import { observeVisualViewportHeight } from "../utils/viewport-keyboard.svelte.js";

	const conversation = createConversationController();
	const { state: convState, speech } = conversation;

	let privacySheetOpen = $state(false);
	let vvHeight = $state<number | null>(null);

	onMount(() => {
		const unmountConv = conversation.mount();
		const unmountViewport = observeVisualViewportHeight((next) => {
			vvHeight = next;
		});
		return () => {
			unmountViewport();
			unmountConv();
		};
	});
</script>

<div
	class="glass-canvas flex min-h-0 flex-col bg-bg text-text"
	class:h-dvh={!vvHeight}
	style={vvHeight ? `height: ${vvHeight}px;` : ""}
>
	<ChatHeaderBar
		enabled={convState.enabled}
		chat={convState.chat}
		modelChoice={conversation.modelChoice}
		busy={convState.busy}
		sending={conversation.sending}
		drawerOpen={convState.drawerOpen}
		contextEnabled={convState.contextEnabled}
		showContext={convState.showContext}
		filesEnabled={convState.filesEnabled}
		onOpenPrivacy={() => (privacySheetOpen = true)}
		onToggleDrawer={() => (convState.drawerOpen = !convState.drawerOpen)}
		onToggleContext={() => (convState.showContext = !convState.showContext)}
		onOpenFiles={() => conversation.openFiles()}
		onUpdateMetadata={conversation.updateMetadata}
		onExport={conversation.exportChat}
		onDelete={conversation.deleteCurrentChat}
	/>

	{#if convState.loading}
		<p class="m-6 text-text-muted">Opening Chat…</p>
	{:else if !convState.enabled}
		<main class="m-6 max-w-xl">
			<h1 class="mb-2 text-xl font-semibold">Chat</h1>
			<p class="text-text-muted">
				{convState.error ||
					"Chat is not configured. Configure a Chat model backend in the server environment."}
			</p>
		</main>
	{:else}
		<div class="flex min-h-0 flex-1 overflow-hidden">
			<ChatInboxDrawer
				open={convState.drawerOpen}
				busy={convState.busy}
				activeId={convState.chat?.id}
				conversations={conversation.visibleInbox}
				bind:inboxQuery={convState.inboxQuery}
				appliedInboxQuery={convState.appliedInboxQuery}
				showArchived={convState.showArchived}
				onClose={() => (convState.drawerOpen = false)}
				onCreate={conversation.create}
				onSelect={conversation.select}
				onSearch={conversation.searchInbox}
				onClearSearch={conversation.clearInboxSearch}
				onToggleArchived={() => (convState.showArchived = !convState.showArchived)}
			/>

			<main class="flex min-h-0 min-w-0 flex-1 flex-col">
				{#if convState.chat}
					{#if convState.showContext && convState.contextEnabled}
						<ChatContextPanel
							chat={convState.chat}
							draftText={convState.text}
							contextPreview={convState.contextPreview}
							modelChoice={conversation.modelChoice}
							attachments={convState.attachments}
							pdfDraft={convState.pdfDraft}
							pdfReview={convState.pdfReview}
							searchResult={convState.searchResult}
							includeSources={convState.includeSources}
							busy={convState.busy}
							sending={conversation.sending}
							onPreview={conversation.previewContext}
							onJumpToMessage={conversation.jumpToMessage}
							onChangeContext={conversation.changeContext}
							onResetContext={conversation.resetContext}
							onRestoreContext={conversation.restoreContextReset}
							onPinDocument={conversation.pinDocument}
							onUnpinDocument={conversation.unpinDocument}
						/>
					{/if}

					<ChatMessageList
						chat={convState.chat}
						visibleMessages={conversation.visibleMessages}
						models={convState.models}
						filesEnabled={convState.filesEnabled}
						contextEnabled={convState.contextEnabled}
						showContext={convState.showContext}
						lastPrompt={conversation.lastPrompt}
						editFrom={convState.editFrom}
						busy={convState.busy}
						sending={conversation.sending}
						offline={convState.offline}
						dictationActive={convState.dictationActive}
						liveActive={convState.liveActive}
						speechState={speech.state}
						bind:scrollEl={conversation.scrollEl}
						onCopy={conversation.copy}
						onChangeContext={conversation.changeContext}
						onPrepareHandoff={conversation.prepareHandoff}
						onBeginEdit={conversation.beginEdit}
						onOpenFiles={conversation.openFiles}
						onSpeechPlay={speech.play}
						onSpeechTogglePause={speech.togglePause}
						onSpeechStop={speech.stop}
						onRegenerate={() => conversation.runTurn({ regenerate: true })}
						onContinue={conversation.continueTruncated}
						onBranch={conversation.branch}
						onStop={conversation.stop}
						onRetry={() => conversation.runTurn({ retry: true })}
					/>

					{#if convState.showHandoff}
						<ChatHandoffPanel
							bind:text={convState.handoffText}
							bind:project={convState.handoffProject}
							projects={convState.handoffProjects}
							onSubmit={conversation.openCode}
							onCancel={conversation.closeHandoff}
						/>
					{:else if convState.showSearch}
						<ChatResearchPanel
							researchExit={convState.researchExit}
							bind:query={convState.searchQuery}
							result={convState.searchResult}
							bind:includeSources={convState.includeSources}
							busy={convState.busy || convState.searching}
							readingIndex={convState.readingSourceIndex}
							error={convState.searchError}
							providerLabel={conversation.modelChoice?.label ?? "your active model"}
							onQueryInput={() => {
								convState.searchResult = null;
								convState.searchError = "";
								convState.includeSources = false;
							}}
							onSearch={conversation.search}
							onReadSource={conversation.readSource}
							onSecretDetected={conversation.handleSearchSecretDetected}
							onClose={conversation.closeSearch}
						/>
					{/if}

					<ChatComposer
						chat={convState.chat}
						bind:text={convState.text}
						attachments={convState.attachments}
						pdfDraft={convState.pdfDraft}
						pdfReview={convState.pdfReview}
						deleteFilesOnEnd={convState.deleteFilesOnEnd}
						models={convState.models}
						bind:selectedModel={convState.selectedModel}
						modelChoice={conversation.modelChoice}
						supportsReasoning={conversation.supportsReasoning}
						bind:reasoning={convState.reasoning}
						filesEnabled={convState.filesEnabled}
						searchEnabled={convState.searchEnabled}
						showSearch={convState.showSearch}
						liveEnabled={convState.liveEnabled}
						bind:liveActive={convState.liveActive}
						liveRequest={convState.liveRequest}
						bind:liveVoice={conversation.liveVoice}
						bind:dictationActive={convState.dictationActive}
						keyboardOpen={vvHeight !== null}
						editFrom={convState.editFrom}
						busy={convState.busy}
						sending={conversation.sending}
						showHandoff={convState.showHandoff}
						filesBusy={convState.filesBusy}
						onInputChange={conversation.handleInputChange}
						onSend={conversation.send}
						onStop={conversation.stop}
						onEndEdit={conversation.endEdit}
						onAttach={conversation.attach}
						onRemoveAttachment={conversation.removeAttachment}
						onOpenFiles={conversation.openFiles}
						onUpdatePdfDraft={conversation.setPdfDraft}
						onReviewPdfs={conversation.reviewPdfs}
						onClosePdfReview={() => (convState.pdfReview = null)}
						onToggleDeleteFilesOnEnd={(next) => (convState.deleteFilesOnEnd = next)}
						onRedactSelection={conversation.redactSelection}
						onRemoveReviewedPage={conversation.removeReviewedPage}
						onToggleSearch={conversation.toggleSearch}
						onSpeechStop={speech.stop}
						onDictationTranscript={conversation.appendDictation}
						onSpokenTranscript={conversation.sendSpoken}
						onSpokenInterrupt={conversation.interruptSpoken}
					/>
				{:else}
					<div class="grid flex-1 place-content-center p-6 text-center">
						<h1 class="text-xl font-semibold">What can I help with?</h1>
						<p class="mt-2 text-sm text-text-muted">
							Start a conversation or pick one from your inbox.
						</p>
						<div class="mt-5 flex flex-col gap-2.5 md:hidden">
							<button
								type="button"
								class="min-h-[44px] rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-bg disabled:opacity-50"
								disabled={convState.busy}
								onclick={() => conversation.create(false)}
							>
								New chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl border border-border bg-bg-surface px-4 py-2.5 text-sm text-text disabled:opacity-50"
								disabled={convState.busy}
								onclick={() => conversation.create(true)}
							>
								Temporary chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl px-4 py-2.5 text-sm text-text-muted underline"
								onclick={() => (convState.drawerOpen = true)}
							>
								Browse conversations
							</button>
						</div>
					</div>
				{/if}

				<span class="sr-only" role="status">{convState.feedback}</span>
				{#if speech.state.error}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{speech.state.error}
					</p>
				{/if}
				{#if convState.error || convState.refreshError}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{convState.error || convState.refreshError}
					</p>
				{/if}
			</main>
		</div>
	{/if}
</div>

{#if convState.filesOpen}
	<ChatFilesPanel
		chatId={convState.chat?.id}
		temporary={convState.chat?.temporary ?? false}
		ocrEnabled={convState.ocrEnabled}
		selected={convState.pdfDraft}
		initialPage={convState.pdfPreview}
		onChange={conversation.setPdfDraft}
		onClose={() => (convState.filesOpen = false)}
		onBusy={(active) => (convState.filesBusy = active)}
		onDeleted={() => {
			if (convState.chat) void conversation.reconcile(convState.chat.id);
		}}
	/>
{/if}

<PrivacySheet
	open={privacySheetOpen}
	surface="chat"
	locality={conversation.modelChoice?.local ? "local" : "hosted"}
	providerName={conversation.modelChoice?.label ?? "Cloud"}
	modelLabel={conversation.modelChoice?.label}
	temporary={convState.chat?.temporary ?? false}
	filesEnabled={convState.filesEnabled}
	hasPdfs={convState.pdfDraft.length > 0 || Boolean(convState.pdfReview)}
	liveEnabled={convState.liveEnabled}
	deleteFilesOnEnd={convState.deleteFilesOnEnd}
	onToggleDeleteFilesOnEnd={(next) => (convState.deleteFilesOnEnd = next)}
	onDraftsCleared={() => conversation.clearLocalDraftState()}
	onClose={() => (privacySheetOpen = false)}
/>

<SecretReviewModal
	open={convState.secretReview !== null}
	providerLabel={convState.secretReview?.providerLabel ?? ""}
	localityLabel={convState.secretReview?.localityLabel ?? "Cloud"}
	matches={convState.secretReview?.matches ?? []}
	localModelHint={convState.secretReview?.localModelHint}
	onSwitchToLocal={convState.secretReview?.localModelHint ? conversation.switchToLocalModel : undefined}
	onRedactAndSend={() => conversation.resolveSecretReview("redact")}
	onSendAnyway={() => conversation.resolveSecretReview("send_anyway")}
	onCancel={() => conversation.resolveSecretReview("cancel")}
/>
