<!--
  ConfirmModal — Promise-based confirmation dialog on native <dialog>.showModal().
  Top-layer rendering guarantees ConfirmModal always appears above FuzzyFileFinder,
  SecretReviewModal, and mobile Sidebar (fixing H16 z-index inversion).
  Driven by uiState.confirmDialog from the ui store.
-->
<script lang="ts">
  import { uiState, resolveConfirm } from "../../stores/ui.svelte.js";

  let dialogEl: HTMLDialogElement | undefined = $state();
  let previouslyFocused: HTMLElement | null = null;

  $effect(() => {
    const el = dialogEl;
    const active = Boolean(uiState.confirmDialog);
    if (!el) return;
    if (active) {
      if (!el.open) {
        previouslyFocused =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        if (typeof el.showModal === "function") {
          el.showModal();
        } else {
          el.setAttribute("open", "");
        }
      }
    } else if (el.open) {
      if (typeof el.close === "function") {
        el.close();
      } else {
        el.removeAttribute("open");
      }
      previouslyFocused?.focus();
      previouslyFocused = null;
    }
  });

  function handleCancel(): void {
    resolveConfirm(false);
  }

  function handleAction(): void {
    resolveConfirm(true);
  }

  function handleDialogCancel(e: Event): void {
    e.preventDefault();
    resolveConfirm(false);
  }

  function handleDialogClick(e: MouseEvent): void {
    if (e.target === dialogEl) {
      resolveConfirm(false);
    }
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      resolveConfirm(false);
    }
  }
</script>

{#if uiState.confirmDialog}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <dialog
    bind:this={dialogEl}
    id="confirm-modal"
    aria-modal="true"
    aria-labelledby="confirm-modal-message"
    oncancel={handleDialogCancel}
    onkeydown={handleKeydown}
    onclick={handleDialogClick}
    class="fixed m-auto max-h-[90dvh] w-[90%] max-w-80 overflow-hidden rounded-xl border border-border bg-bg-alt p-0 text-text shadow-[0_8px_32px_rgba(var(--shadow-rgb),0.4)] backdrop:bg-[rgba(var(--overlay-rgb),0.5)] backdrop:backdrop-blur-[2px]"
  >
    <div class="modal-dialog py-5 px-6 max-h-[90dvh] overflow-y-auto">
      <p id="confirm-modal-message" class="text-sm text-text leading-normal mb-4">
        {uiState.confirmDialog.text}
      </p>
      <div class="flex gap-2 justify-end">
        <button
          type="button"
          class="min-h-[44px] sm:min-h-[36px] bg-transparent border border-border text-text-muted rounded-lg py-1.5 px-4 text-base cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.05)]"
          onclick={handleCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          class="min-h-[44px] sm:min-h-[36px] bg-accent border-none text-bg rounded-lg py-1.5 px-4 text-base font-medium cursor-pointer hover:bg-accent-hover"
          onclick={handleAction}
        >
          {uiState.confirmDialog.actionLabel}
        </button>
      </div>
    </div>
  </dialog>
{/if}
