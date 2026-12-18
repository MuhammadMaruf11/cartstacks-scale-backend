import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

// Only what the client actually knows about itself. `referrer` and
// `userAgent` are deliberately NOT accepted here — they're read straight off
// the request headers in the controller instead, so a caller can't spoof
// them in the stored event (see PageViewEvent in schema.prisma).
export class TrackPageViewDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  path!: string;

  // Client-generated per-tab/session id (e.g. from sessionStorage) used only
  // to dedupe/relate views — not a user identifier and not tied to auth.
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  sessionId!: string;
}
