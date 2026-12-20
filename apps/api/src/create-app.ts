import "reflect-metadata";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule, type AppModuleOptions } from "./app.module.js";
import { configureHttpApp } from "./configure-http-app.js";
import { API_CONFIG, type ApiConfig } from "./services/api-config.js";
import { ARGON2_UNAVAILABLE_MESSAGE, assertSharePasswordSupport } from "./sharing/share-password.js";

export type CreateApiAppOptions = AppModuleOptions;

export async function createApiApp(options: CreateApiAppOptions = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.register(options), { bodyParser: false });
  // InviteMailer drains in-flight sends from onApplicationShutdown.
  app.enableShutdownHooks();
  configureHttpApp(app);
  return app;
}

export function startApi(options: CreateApiAppOptions = {}): void {
  void bootstrap(options).catch((error: unknown) => {
    console.error(startupMessage(error));
    process.exitCode = 1;
  });
}

async function bootstrap(options: CreateApiAppOptions): Promise<void> {
  assertSharePasswordSupport();
  loadLocalEnv();
  const app = await createApiApp(options);
  const config = app.get<ApiConfig>(API_CONFIG);
  await app.listen(config.port, config.host);
}

function loadLocalEnv(): void {
  try {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

function startupMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "API failed to start";
  if (/postgres(ql)?:\/\//i.test(message)) {
    return "API failed to start. Check database configuration.";
  }
  if (/export named 'argon2'|argon2 is not a function/i.test(message)) {
    return ARGON2_UNAVAILABLE_MESSAGE;
  }
  return message;
}
