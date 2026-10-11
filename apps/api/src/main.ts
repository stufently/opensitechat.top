import { buildApp } from "./app.js";
import { loadConfig } from "../../../packages/contracts/src/config.js";
const config = loadConfig();
const app = await buildApp(config);
await app.listen({ port: config.port, host: "0.0.0.0" });
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    app.close().then(() => process.exit(0));
  });
