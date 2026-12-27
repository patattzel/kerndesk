import { h } from "vue";
import DefaultTheme from "vitepress/theme";
import ImageLightbox from "./ImageLightbox.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      "layout-bottom": () => h(ImageLightbox)
    });
  }
};
