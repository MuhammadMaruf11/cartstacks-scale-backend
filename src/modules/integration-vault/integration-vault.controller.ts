import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { IntegrationVaultService } from './integration-vault.service';
import { RotateCredentialDto, SetCredentialsDto } from './dto/credentials.dto';

/**
 * Credential management is SUPER ADMIN only. (Task 06 found no `settings.*` permission in the RBAC catalog and the whole
 * settings controller is Admin + Super Admin; credentials need the stricter policy, and adding a catalog permission would need
 * a seed / role-default decision, so the role check is the policy here.) No route returns a credential value - only names.
 */
@Controller('integrations/credentials')
export class IntegrationVaultController {
  constructor(private readonly vault: IntegrationVaultService) {}

  @Roles(Role.SUPER_ADMIN)
  @Get()
  list() {
    return this.vault.statusAll();
  }

  // declared before ':integration' so the literal path is not captured as an integration id
  @Roles(Role.SUPER_ADMIN)
  @Post('rekey')
  rekey(@CurrentUser('id') actorId: string) {
    return this.vault.rekey(actorId ?? null);
  }

  @Roles(Role.SUPER_ADMIN)
  @Get(':integration')
  status(@Param('integration') integration: string) {
    return this.vault.status(integration);
  }

  @Roles(Role.SUPER_ADMIN)
  @Put(':integration')
  set(@Param('integration') integration: string, @Body() dto: SetCredentialsDto, @CurrentUser('id') actorId: string) {
    return this.vault.mutate(integration, dto.fields, actorId ?? null, 'set');
  }

  @Roles(Role.SUPER_ADMIN)
  @Post(':integration/rotate')
  rotate(@Param('integration') integration: string, @Body() dto: RotateCredentialDto, @CurrentUser('id') actorId: string) {
    return this.vault.mutate(integration, { [dto.field]: dto.value }, actorId ?? null, 'rotate');
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete(':integration/:field')
  remove(@Param('integration') integration: string, @Param('field') field: string, @CurrentUser('id') actorId: string) {
    return this.vault.mutate(integration, { [field]: null }, actorId ?? null, 'delete');
  }
}
