import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { env: { LOCAL_AI_USAGE: "off" }, include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"] },
});
