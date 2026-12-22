import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PlatformFeaturesService } from './platform-features.service';

@Injectable()
export class ModuleEnabledGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly features: PlatformFeaturesService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // string literals (not imported constants) keep this file free of a circular import with the decorator file
    const moduleId = this.reflector.getAllAndOverride<string | undefined>(
      'platformRequiredModule',
      [context.getHandler(), context.getClass()],
    );
    if (!moduleId) return true;
    if (
      this.reflector.getAllAndOverride<boolean | undefined>(
        'platformAlwaysAvailable',
        [context.getHandler()],
      )
    )
      return true;
    await this.features.assertModuleEnabled(moduleId);
    return true;
  }
}
