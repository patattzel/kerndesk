<script setup lang="ts">
import { onMounted, onUnmounted, ref, nextTick, watch } from "vue";
import { useRoute } from "vitepress";

const dialog = ref<HTMLDialogElement>();
const src = ref("");
const caption = ref("");
let origin: HTMLImageElement | null = null;

function prepareImages() {
  document.querySelectorAll<HTMLImageElement>(".vp-doc img:not(a img)").forEach(img => {
    img.tabIndex = 0;
    img.setAttribute("role", "button");
    img.setAttribute("aria-haspopup", "dialog");
    img.setAttribute("aria-label", "Enlarge " + img.alt);
  });
}
function open(event: MouseEvent | KeyboardEvent) {
  if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)) return;
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.matches(".vp-doc img[aria-haspopup=dialog]")) return;
  event.preventDefault();
  origin = image;
  src.value = image.currentSrc || image.src;
  caption.value = image.alt;
  dialog.value?.showModal();
}
function restoreFocus() {
  origin?.focus({ preventScroll: true });
  origin = null;
  src.value = "";
}
const route = useRoute();
watch(() => route.path, async () => {
  dialog.value?.close();
  await nextTick();
  prepareImages();
});
onMounted(() => {
  prepareImages();
  document.addEventListener("click", open);
  document.addEventListener("keydown", open);
});
onUnmounted(() => {
  document.removeEventListener("click", open);
  document.removeEventListener("keydown", open);
});
</script>

<template>
  <dialog ref="dialog" aria-label="Enlarged screenshot" @close="restoreFocus" @click.self="dialog?.close()">
    <button type="button" aria-label="Close image" @click="dialog?.close()">Close ×</button>
    <img v-if="src" :src="src" :alt="caption" />
    <p>{{ caption }}</p>
  </dialog>
</template>

<style scoped>
dialog { margin: auto; width: fit-content; max-width: 98vw; max-height: 98dvh; padding: 12px; background: #101622; border: 0; border-radius: 12px; color: #fff; }
dialog::backdrop { background: #05080fe6; }
button { display: block; margin: 0 0 8px auto; padding: 4px 10px; font-weight: 600; }
img { max-width: 92vw; max-height: 75dvh; border-radius: 6px; }
p { margin: 10px 0 0; font-size: 14px; text-align: center; color: #cbd5e1; }
</style>
