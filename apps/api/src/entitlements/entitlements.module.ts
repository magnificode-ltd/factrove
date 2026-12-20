import { Global, Module, type DynamicModule, type Type } from "@nestjs/common";
import { ENTITLEMENTS, type Entitlements } from "./entitlements.js";
import { UnlimitedEntitlements } from "./unlimited-entitlements.js";

@Global()
@Module({})
export class EntitlementsModule {
  // Binds UnlimitedEntitlements unless the caller passes another class.
  static register(implementation?: Type<Entitlements>): DynamicModule {
    const useClass = implementation ?? UnlimitedEntitlements;
    return {
      module: EntitlementsModule,
      global: true,
      providers: [
        useClass,
        { provide: ENTITLEMENTS, useExisting: useClass },
      ],
      exports: [ENTITLEMENTS],
    };
  }
}
