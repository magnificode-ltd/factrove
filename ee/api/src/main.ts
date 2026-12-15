// Entry for FACTROVE_EE=true. It starts the same API as apps/api/src/main.ts and adds the ee module.
// @factrove/api, @nestjs/common and reflect-metadata are not listed in ee/api/package.json.
// In the image they resolve from the API root, so ee and core share one copy of each (see Dockerfile).
import "reflect-metadata";
import { Module } from "@nestjs/common";
import { startApi } from "@factrove/api/dist/create-app.js";

// Empty for now. ee services and controllers are added here.
@Module({})
class EeModule {}

startApi({ imports: [EeModule] });
