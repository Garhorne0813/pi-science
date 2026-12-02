import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelConfigService } from "./model-config-service.js";
import { ModelRegistryService } from "./model-registry-service.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-provider-error-"));
  vi.stubEnv("PI_SCIENCE_HOME", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("sanitizes a provider error before exposing stream events or the assistant result", async () => {
  const untrusted = {
    message: "Bearer fixture-token https://example.invalid?signature=signed-fixture",
    cause: { refresh_token: "refresh-fixture" },
  };
  const server = createServer((_request, response) => {
    response.writeHead(429, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: untrusted }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const service = new ModelConfigService();
    await service.createProvider(
      service.readSync().revision,
      "lab",
      {
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        models: [{ id: "test" }],
      },
      { source: "managed", secret: "api-key-fixture" },
    );
    const models = new ModelRegistryService(service).compile();
    const model = models.getModel("lab", "test")!;
    const stream = models.streamSimple(model, {
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
    });
    const events = [];
    for await (const event of stream) events.push(event);
    const result = await stream.result();
    expect(result.errorMessage).toBe("HTTP 429: Rate limit exceeded");
    expect(JSON.stringify({ events, result })).not.toMatch(
      /fixture-token|signed-fixture|refresh-fixture|api-key-fixture/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 15_000);
