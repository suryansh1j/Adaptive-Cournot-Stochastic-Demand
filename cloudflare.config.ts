import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "cournot-simulator",
    compatibilityDate: "2026-12-30",
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "none",
    },
  },
});
