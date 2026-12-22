import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "travel-map-api",
    entrypoint,
    compatibilityDate: "2026-12-22",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true },
    },
    env: {
      PHOTOS: bindings.r2({ name: "travel-map-photos" }),
      UPLOAD_PASSCODE: bindings.secret(),
    },
  },
});
