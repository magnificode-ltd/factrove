import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type ModuleMetadata,
  type NestModule,
  type OnModuleInit,
  type Type,
} from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { BetterAuthMiddleware, RAW_BODY_PATHS } from "./auth/auth.middleware.js";
import { ApiModule } from "./controllers/api.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { EntitlementsModule } from "./entitlements/entitlements.module.js";
import type { Entitlements } from "./entitlements/entitlements.js";
import { ConfigModule } from "./services/config.module.js";
import { assertSharePasswordSupport } from "./sharing/share-password.js";

export type AppModuleOptions = {
  imports?: ModuleMetadata["imports"];
  entitlements?: Type<Entitlements>;
  rawBodyPaths?: readonly string[];
};

@Module({})
export class AppModule implements NestModule, OnModuleInit {
  static register(options: AppModuleOptions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule,
        DatabaseModule,
        AuthModule,
        ApiModule,
        EntitlementsModule.register(options.entitlements),
        ...(options.imports ?? []),
      ],
      providers: [
        {
          provide: RAW_BODY_PATHS,
          useValue: normalizeRawBodyPaths(options.rawBodyPaths),
        },
      ],
    };
  }

  onModuleInit(): void {
    assertSharePasswordSupport();
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(BetterAuthMiddleware).forRoutes("{*path}");
  }
}

function normalizeRawBodyPaths(paths: readonly string[] | undefined): readonly string[] {
  const values = paths ?? [];
  for (const path of values) {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("?") || path.includes("#")) {
      throw new Error("rawBodyPaths entries must be absolute request paths without a query.");
    }
  }
  return Object.freeze([...values]);
}
