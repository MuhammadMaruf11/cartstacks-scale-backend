import { IsInt, IsObject, IsOptional, Min } from 'class-validator';

/** Patch semantics: only the listed ids change. Values are validated against the registry in the service (unknown ids -> 400). */
export class UpdateFeaturesDto {
  /** optional optimistic-concurrency check: rejected with 409 when the stored revision differs */
  @IsOptional() @IsInt() @Min(0) expectedRevision?: number;
  /** { [moduleId]: enabled } */
  @IsOptional() @IsObject() modules?: Record<string, boolean>;
  /** { [flagId]: value } */
  @IsOptional() @IsObject() flags?: Record<string, boolean>;
  /** { [moduleId]: visible } (navigation only; not a security control) */
  @IsOptional() @IsObject() ui?: Record<string, boolean>;
}
