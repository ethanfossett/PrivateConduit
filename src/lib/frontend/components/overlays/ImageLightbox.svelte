<!--
  ImageLightbox — Fullscreen image preview overlay on native <dialog>.showModal().
  Driven by uiState.lightboxSrc from the ui store.
  Shows when lightboxSrc is non-null; click backdrop or press Escape to close.
-->
<script lang="ts">
  import { uiState, closeLightbox } from "../../stores/ui.svelte.js";

  let dialogEl: HTMLDialogElement | undefined = $state();
  let previouslyFocused: HTMLElement | null = null;

  $effect(() => {
    const el = dialogEl;
    const open = Boolean(uiState.lightboxSrc);
    if (!el) return;
    if (open) {
      if (!el.open) {
        previouslyFocused =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        if (typeof el.showModal === "function") el.showModal();
        else el.setAttribute("open", "");
      }
    } else if (el.open) {
      if (typeof el.close === "function") el.close();
      else el.removeAttribute("open");
      previouslyFocused?.focus();
      previouslyFocused = null;
    }
  });

  function handleDialogClick(e: MouseEvent): void {
    if (e.target === dialogEl) {
      closeLightbox();
    }
  }

  function handleCancel(e: Event): void {
    e.preventDefault();
    closeLightbox();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeLightbox();
    }
  }
</script>

{#if uiState.lightboxSrc}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <dialog
    bind:this={dialogEl}
    aria-modal="true"
    aria-label="Image preview"
    oncancel={handleCancel}
    onkeydown={handleKeydown}
    onclick={handleDialogClick}
    class="fixed inset-0 m-0 h-dvh w-screen max-h-none max-w-none bg-black/85 p-4 flex items-center justify-center border-none backdrop:bg-black/85"
  >
    <button
      type="button"
      class="fixed bg-white/15 border-none text-white min-w-[44px] min-h-[44px] sm:w-9 sm:h-9 sm:min-w-0 sm:min-h-0 rounded-full text-xl cursor-pointer z-[1] hover:bg-white/25 flex items-center justify-center"
      style="top: calc(env(safe-area-inset-top, 0px) + 1rem); right: calc(env(safe-area-inset-right, 0px) + 1rem);"
      onclick={closeLightbox}
      aria-label="Close lightbox"
    >
      &times;
    </button>
    <img
      class="max-w-[92vw] max-h-[90dvh] object-contain rounded"
      src={uiState.lightboxSrc}
      alt="Preview"
      role="presentation"
      onclick={(e: MouseEvent) => e.stopPropagation()}
    />
  </dialog>
{/if}
