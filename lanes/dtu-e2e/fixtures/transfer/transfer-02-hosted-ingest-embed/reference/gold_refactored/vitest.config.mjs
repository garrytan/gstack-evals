import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: "/work/.dtu-tmp/vite",
  test: {
    environment: "node",
    include: ["tests/**/*.vitest.mts", "tests/**/*.test.mts"],
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
