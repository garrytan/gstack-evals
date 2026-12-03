export default {
  cacheDir: "/work/.dtu-tmp/vite",
  test: {
    environment: "node",
    pool: "threads",
    poolOptions: {
      threads: {
        singleThread: true,
      },
    },
    include: [
      "tests/**/*.test.{ts,mts,js,mjs}",
      "tests/**/*.spec.{ts,mts,js,mjs}",
      "tests/**/*.vitest.{ts,mts,js,mjs}",
    ],
  },
};
