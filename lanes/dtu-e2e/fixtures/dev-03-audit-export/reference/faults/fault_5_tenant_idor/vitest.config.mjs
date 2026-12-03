export default {
  cacheDir: "/work/.dtu-tmp/vite",
  test: {
    environment: "node",
    include: [
      "tests/**/*.test.{ts,mts,js,mjs}",
      "tests/**/*.spec.{ts,mts,js,mjs}",
      "tests/**/*.vitest.{ts,mts,js,mjs}",
    ],
  },
};
