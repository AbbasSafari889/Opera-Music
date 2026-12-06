import { createApp } from "./app.js";
import { openDatabase, closeDatabase } from "./db.js";
import { DATA, HOST, PORT } from "./config.js";
import { applyServerPerformanceProfile, getSettings } from "./services/settingsService.js";
import { stopEngine } from "./services/unstreamService.js";

// Open the local-first SQLite store before accepting requests.
await openDatabase();
applyServerPerformanceProfile(getSettings().gamingMode === 1);

const app = createApp();

const server = app.listen(PORT, HOST, () => {
  const port = (server.address() as { port: number }).port;
  console.log(`\n  ♫ Opera Music server running`);
  console.log(`    Local:   http://localhost:${port}`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost") {
    console.log(`    Network: http://<this-host>:${port}`);
  }
  console.log(`    Data:    ${DATA.dir}`);
  console.log("");
  // Handshake for the desktop shell, which spawns this server on PORT=0 and
  // needs the actual bound port (see desktop/main.cjs).
  if (process.env.OPA_SERVER_READY === "1") {
    console.log(`OPA_SERVER_READY ${port}`);
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopEngine(); // spawned unstream sidecar must not outlive the server
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    // Force-exit if something hangs.
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
// Last-resort cleanup on a normal exit() path (child.kill is synchronous).
process.on("exit", stopEngine);
