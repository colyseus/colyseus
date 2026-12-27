import { defineConfig } from "vitest/config";

// run workspace packages from src, so no build is needed before testing
const conditions = ["@source"];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // @pm2/io's process.send() collides with the forks pool's IPC. Keep a single test
    // file: uWebSockets.js can segfault when its worker exits, skipping any file left to run.
    pool: "threads",
  },
});
