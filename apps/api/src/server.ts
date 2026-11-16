import { buildApp } from "./app.js";

const port = Number(process.env["API_PORT"] ?? 8080);
const app = await buildApp();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void app.close().finally(() => process.exit(0));
  });
}

try {
  await app.listen({ port, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
