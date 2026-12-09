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
	import { createConversationController } from "../stores/conversation.svelte.js";

	const conversation = createConversationController();
	const { state, speech } = conversation;

	onMount(() => conversation.mount());
</script>

<div class="flex h-dvh min-h-0 flex-col bg-bg text-text">
	<ChatHeaderBar
		enabled={state.enabled}
		chat={state.chat}
		busy={state.busy}
		sending={conversation.sending}
		drawerOpen={state.drawerOpen}
		contextEnabled={state.contextEnabled}
		showContext={state.showContext}
		filesEnabled={state.filesEnabled}
		onToggleDrawer={() => (state.drawerOpen = !state.drawerOpen)}
		onToggleContext={() => (state.showContext = !state.showContext)}
		onOpenFiles={() => conversation.openFiles()}
		onUpdateMetadata={conversation.updateMetadata}
		onExport={conversation.exportChat}
		onDelete={conversation.deleteCurrentChat}
	/>

	{#if state.loading}
		<p class="m-6 text-text-muted">Opening Chat…</p>
	{:else if !state.enabled}
		<main class="m-6 max-w-xl">
			<h1 class="mb-2 text-xl font-semibold">Chat</h1>
			<p class="text-text-muted">
				{state.error ||
					"Chat is not configured. Configure a Chat model backend in the server environment."}
			</p>
		</main>
	{:else}
		<div class="flex min-h-0 flex-1 overflow-hidden">
			<ChatInboxDrawer
				open={state.drawerOpen}
				busy={state.busy}
				activeId={state.chat?.id}
				conversations={conversation.visibleInbox}
				bind:inboxQuery={state.inboxQuery}
				appliedInboxQuery={state.appliedInboxQuery}
				showArchived={state.showArchived}
				onClose={() => (state.drawerOpen = false)}
				onCreate={conversation.create}
				onSelect={conversation.select}
				onSearch={conversation.searchInbox}
				onClearSearch={conversation.clearInboxSearch}
				onToggleArchived={() => (state.showArchived = !state.showArchived)}
			/>

			<main class="flex min-h-0 min-w-0 flex-1 flex-col">
				{#if state.chat}
					{#if state.showContext && state.contextEnabled}
						<ChatContextPanel
							chat={state.chat}
							draftText={state.text}
							contextPreview={state.contextPreview}
							busy={state.busy}
							sending={conversation.sending}
							onPreview={conversation.previewContext}
							onJumpToMessage={conversation.jumpToMessage}
							onChangeContext={conversation.changeContext}
						/>
					{/if}

					<ChatMessageList
						chat={state.chat}
						visibleMessages={conversation.visibleMessages}
						models={state.models}
						filesEnabled={state.filesEnabled}
						contextEnabled={state.contextEnabled}
						showContext={state.showContext}
						lastPrompt={conversation.lastPrompt}
						editFrom={state.editFrom}
						busy={state.busy}
						sending={conversation.sending}
						offline={state.offline}
						dictationActive={state.dictationActive}
						liveActive={state.liveActive}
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
						onBranch={conversation.branch}
						onStop={conversation.stop}
						onRetry={() => conversation.runTurn({ retry: true })}
					/>

					{#if state.showHandoff}
						<ChatHandoffPanel
							bind:text={state.handoffText}
							bind:project={state.handoffProject}
							projects={state.handoffProjects}
							onSubmit={conversation.openCode}
							onCancel={conversation.closeHandoff}
						/>
					{:else if state.showSearch}
						<ChatResearchPanel
							researchExit={state.researchExit}
							bind:query={state.searchQuery}
							result={state.searchResult}
							bind:includeSources={state.includeSources}
							busy={state.busy}
							onQueryInput={() => {
								state.searchResult = null;
								state.includeSources = false;
							}}
							onSearch={conversation.search}
							onReadSource={conversation.readSource}
							onClose={conversation.resetSearch}
						/>
					{/if}

					<ChatComposer
						chat={state.chat}
						bind:text={state.text}
						attachments={state.attachments}
						pdfDraft={state.pdfDraft}
						pdfReview={state.pdfReview}
						models={state.models}
						bind:selectedModel={state.selectedModel}
						modelChoice={conversation.modelChoice}
						supportsReasoning={conversation.supportsReasoning}
						bind:reasoning={state.reasoning}
						filesEnabled={state.filesEnabled}
						searchEnabled={state.searchEnabled}
						showSearch={state.showSearch}
						liveEnabled={state.liveEnabled}
						bind:liveActive={state.liveActive}
						liveRequest={state.liveRequest}
						bind:liveVoice={conversation.liveVoice}
						bind:dictationActive={state.dictationActive}
						editFrom={state.editFrom}
						busy={state.busy}
						sending={conversation.sending}
						showHandoff={state.showHandoff}
						filesBusy={state.filesBusy}
						onInputChange={conversation.handleInputChange}
						onSend={conversation.send}
						onStop={conversation.stop}
						onEndEdit={conversation.endEdit}
						onAttach={conversation.attach}
						onRemoveAttachment={conversation.removeAttachment}
						onOpenFiles={conversation.openFiles}
						onUpdatePdfDraft={conversation.setPdfDraft}
						onReviewPdfs={conversation.reviewPdfs}
						onClosePdfReview={() => (state.pdfReview = null)}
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
								disabled={state.busy}
								onclick={() => conversation.create(false)}
							>
								New chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl border border-border bg-bg-surface px-4 py-2.5 text-sm text-text disabled:opacity-50"
								disabled={state.busy}
								onclick={() => conversation.create(true)}
							>
								Temporary chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl px-4 py-2.5 text-sm text-text-muted underline"
								onclick={() => (state.drawerOpen = true)}
							>
								Browse conversations
							</button>
						</div>
					</div>
				{/if}

				<span class="sr-only" role="status">{state.feedback}</span>
				{#if speech.state.error}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{speech.state.error}
					</p>
				{/if}
				{#if state.error || state.refreshError}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{state.error || state.refreshError}
					</p>
				{/if}
			</main>
		</div>
	{/if}
</div>

{#if state.filesOpen}
	<ChatFilesPanel
		chatId={state.chat?.id}
		temporary={state.chat?.temporary ?? false}
		ocrEnabled={state.ocrEnabled}
		selected={state.pdfDraft}
		initialPage={state.pdfPreview}
		onChange={conversation.setPdfDraft}
		onClose={() => (state.filesOpen = false)}
		onBusy={(active) => (state.filesBusy = active)}
		onDeleted={() => {
			if (state.chat) void conversation.reconcile(state.chat.id);
		}}
	/>
{/if}
