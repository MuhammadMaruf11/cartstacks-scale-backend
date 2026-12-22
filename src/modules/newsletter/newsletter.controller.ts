import { BadRequestException, Body, ForbiddenException, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, DefaultValuePipe, ParseIntPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/require-permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { NewsletterService } from './newsletter.service';
import { MarketingConsentService } from './marketing-consent.service';
import { PermissionsService } from '../rbac/permissions.service';
import { QuickImportConsentForbiddenError, assertQuickImportConsentAllowed } from './quick-import-consent.util';
import {
  CustomersQueryDto,
  RecipientsQueryDto,
  AudiencePreviewDto,
  ConfirmLegacySignupsDto,
  ContactInputDto,
  ContactsQueryDto,
  CreateNewsletterCampaignDto,
  ImportRowsDto,
  PreviewContentDto,
  PurchasersQueryDto,
  RecordConsentDto,
  ResolveUnknownOutcomeDto,
  SuppressionsQueryDto,
  WithdrawConsentDto,
} from './dto/create-newsletter-campaign.dto';
import { RequireModule, AlwaysAvailable } from '../platform-features/module-enabled.decorator';

@ApiTags('Newsletter')
@ApiBearerAuth()
@Roles(Role.SUPER_ADMIN, Role.ADMIN)
@RequireModule('newsletter')
@Controller('newsletter')
export class NewsletterController {
  constructor(
    private readonly service: NewsletterService,
    private readonly consent: MarketingConsentService,
    private readonly permissions: PermissionsService,
  ) {}

  // Quick Import: ticking "confirm consent" additionally needs newsletter.manage_consent (checked on preview AND commit).
  private async assertImportConsentAllowed(consent: { confirmed?: unknown } | undefined, userId?: string) {
    try {
      await assertQuickImportConsentAllowed(consent, userId, (u, k) => this.permissions.userHasPermission(u, k));
    } catch (err) {
      if (err instanceof QuickImportConsentForbiddenError) throw new ForbiddenException(err.message);
      throw err;
    }
  }

  // What will really be stored and sent for this body (server-side sanitiser) - the preview uses this so it can
  // never differ from the delivered email.
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('preview')
  @RequirePermissions('newsletter.manage_campaigns')
  preview(@Body() dto: PreviewContentDto) {
    return this.service.previewContent(dto.channel, dto.body);
  }

  // ---- provider readiness (booleans only) ----
  @Get('providers')
  @RequirePermissions('newsletter.view')
  providers() {
    return this.service.providers();
  }

  // Detailed, secret-free diagnostics: state + missing variable names + problems per channel.
  @Get('providers/status')
  @RequirePermissions('newsletter.manage_providers')
  providerStatus() {
    return this.service.providerStatus();
  }

  // Connection test for one channel (SMTP handshake / read-only API lookup). Sends nothing.
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @Post('providers/:channel/test')
  @RequirePermissions('newsletter.manage_providers')
  testProvider(@Param('channel') channel: string) {
    const c = channel.toUpperCase();
    if (c !== 'EMAIL' && c !== 'WHATSAPP' && c !== 'SMS') throw new BadRequestException('Unknown channel');
    return this.service.testProvider(c);
  }

  // Whether marketing email can be sent at all (unsubscribe configured) and which opt-out paths exist. No secrets.
  @Get('compliance/status')
  @RequirePermissions('newsletter.view')
  complianceStatus() {
    return this.consent.complianceStatus();
  }

  // One explicit, audited decision about contacts that signed up through the storefront form before consent
  // evidence was recorded. Nothing is opted in automatically; this is how the owner opts them in, with a note.
  @Post('contacts/legacy/confirm')
  @RequirePermissions('newsletter.manage_consent')
  confirmLegacy(@Body() dto: ConfirmLegacySignupsDto, @CurrentUser('id') adminId?: string) {
    return this.consent.confirmLegacySignups(dto.note, adminId ?? null);
  }

  // Dry run: how many will REALLY be sent to and why others are excluded (no consent / withdrawn / unsubscribed).
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Post('audience/preview')
  @RequirePermissions('newsletter.manage_campaigns')
  previewAudience(@Body() dto: AudiencePreviewDto) {
    return this.service.previewAudience(dto);
  }

  // ---- contacts ----
  @Get('contacts')
  @RequirePermissions('newsletter.manage_contacts')
  listContacts(@Query() q: ContactsQueryDto) {
    return this.service.listContacts(q);
  }

  @Post('contacts')
  @RequirePermissions('newsletter.manage_contacts')
  createContact(@Body() dto: ContactInputDto, @CurrentUser('id') adminId?: string) {
    return this.service.createContact(dto, adminId);
  }

  @Patch('contacts/:id')
  @RequirePermissions('newsletter.manage_contacts')
  updateContact(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ContactInputDto, @CurrentUser('id') adminId?: string) {
    return this.service.updateContact(id, dto, adminId);
  }

  // Explicit consent with evidence. A contact that unsubscribed needs reconsent=true (and a real evidence note).
  @Post('contacts/:id/consent')
  @RequirePermissions('newsletter.manage_consent')
  recordConsent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordConsentDto,
    @CurrentUser('id') adminId?: string,
  ) {
    return this.consent.recordConsent(id, dto, adminId ?? null);
  }

  // Records a withdrawal (e.g. a STOP reply on WhatsApp/SMS, or a request by phone): suppresses every address.
  @Post('contacts/:id/withdraw')
  @AlwaysAvailable() // compliance: consent withdrawal keeps working while the module is disabled
  @RequirePermissions('newsletter.manage_consent')
  withdrawConsent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WithdrawConsentDto,
    @CurrentUser('id') adminId?: string,
  ) {
    return this.consent.withdrawContact(id, adminId ?? null, dto.note);
  }

  @Get('suppressions')
  @RequirePermissions('newsletter.manage_consent')
  suppressions(@Query() q: SuppressionsQueryDto) {
    return this.consent.listSuppressions(q);
  }

  @Delete('contacts/:id')
  @RequirePermissions('newsletter.manage_contacts')
  deleteContact(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.deleteContact(id, adminId);
  }

  // ---- purchasers by SKU ----
  // CUSTOMERS source (User accounts with role CUSTOMER), paged; each row says whether it is emailable for marketing and why not.
  @Get('customers')
  @RequirePermissions('newsletter.manage_campaigns')
  customers(@Query() q: CustomersQueryDto) {
    return this.service.listCustomers(q);
  }

  @Get('purchasers')
  @RequirePermissions('newsletter.manage_campaigns')
  purchasers(@Query() q: PurchasersQueryDto) {
    return this.service.listPurchasers(q);
  }

  // ---- CSV / XLSX import (rows are parsed in the browser; the server only ever sees validated JSON) ----
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('import/preview')
  @RequirePermissions('newsletter.manage_contacts')
  async previewImport(@Body() dto: ImportRowsDto, @CurrentUser('id') adminId?: string) {
    await this.assertImportConsentAllowed(dto.consent, adminId);
    return this.service.previewImport(dto.rows, dto.consent);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('import/commit')
  @RequirePermissions('newsletter.manage_contacts')
  async commitImport(@Body() dto: ImportRowsDto, @CurrentUser('id') adminId?: string) {
    await this.assertImportConsentAllowed(dto.consent, adminId);
    return this.service.commitImport(dto.rows, dto.consent, adminId);
  }

  // ---- campaigns ----
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('campaigns')
  @RequirePermissions('newsletter.send')
  create(@Body() dto: CreateNewsletterCampaignDto, @CurrentUser('id') adminId?: string) {
    return this.service.createCampaign(dto, adminId);
  }

  @Get('campaigns')
  @RequirePermissions('newsletter.view')
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page?: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
  ) {
    return this.service.findAll({ page, limit });
  }

  @Get('campaigns/:id')
  @RequirePermissions('newsletter.view')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.details(id);
  }

  // Server-side pagination / filtering / sorting (see RecipientsQueryDto); `claimToken` is never returned.
  @Get('campaigns/:id/recipients')
  @RequirePermissions('newsletter.view')
  findRecipients(@Param('id', ParseUUIDPipe) id: string, @Query() q: RecipientsQueryDto) {
    return this.service.findRecipients(id, q);
  }

  @Post('campaigns/:id/pause')
  @RequirePermissions('newsletter.send')
  pause(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.pauseCampaign(id, adminId);
  }

  @Post('campaigns/:id/resume')
  @RequirePermissions('newsletter.send')
  resume(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.resumeCampaign(id, adminId);
  }

  // Bulk retry NEVER includes unknown-outcome recipients (they may already have the message): those are resolved one
  // by one through POST campaigns/:id/recipients/:recipientId/resolve-unknown.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('campaigns/:id/retry-failed')
  @RequirePermissions('newsletter.send')
  retryFailed(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') adminId?: string) {
    return this.service.retryFailed(id, false, adminId ?? null);
  }

  // Needs BOTH permissions: view_audit (the evidence) and send (the consequence, a possible re-send).
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('campaigns/:id/recipients/:recipientId/resolve-unknown')
  @RequireAllPermissions('newsletter.view_audit', 'newsletter.send')
  resolveUnknown(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('recipientId', ParseUUIDPipe) recipientId: string,
    @Body() dto: ResolveUnknownOutcomeDto,
    @CurrentUser('id') adminId?: string,
  ) {
    return this.service.resolveUnknownOutcome(id, recipientId, dto, adminId ?? null);
  }
}
