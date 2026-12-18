// MINI PHASE 00E1: customer profile image (pure core; no Nest/Prisma imports so it is unit-tested with plain node:test).
// The target user is ALWAYS the authenticated user id handed in by the controller (taken from the JWT) - there is no
// "other user" parameter anywhere in this flow, so one customer can never change another customer's image.

export const PROFILE_IMAGE_FOLDER = 'customer-profiles';

export interface UploadedProfileImage {
  url: string;
  publicId: string;
}

export interface ProfileImageDeps<TProfile = unknown> {
  /** Existing upload rules (size limit + real-bytes format check). Must throw a 400 for a bad file. */
  validate(file: unknown): void;
  upload(file: unknown, folder: string): Promise<UploadedProfileImage>;
  deleteUploaded(publicIds: string[]): Promise<void>;
  findImage(userId: string): Promise<{ image: string | null } | null>;
  saveImage(userId: string, url: string | null): Promise<TProfile>;
  /** Cloudinary base folder, used to recognise assets this feature created. */
  baseFolder: string;
  /** Throws the framework's errors; injected so the core stays framework-free. */
  errors: { badRequest(msg: string): Error; notFound(msg: string): Error };
}

/**
 * Cloudinary public_id of an asset THIS feature uploaded, or null for anything else (Google picture URLs, other folders,
 * look-alike hosts). Only such assets are ever removed when a customer replaces their image.
 */
export function ownProfileImagePublicId(
  url: string | null | undefined,
  baseFolder: string,
): string | null {
  if (!url || typeof url !== 'string') return null;
  const m =
    /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?:v\d+\/)?(.+)$/.exec(
      url,
    );
  if (!m) return null;
  const withoutExt = m[1].replace(/\.[A-Za-z0-9]+$/, '');
  const prefix = `${baseFolder}/${PROFILE_IMAGE_FOLDER}/`.replace(
    /\/{2,}/g,
    '/',
  );
  if (!withoutExt.startsWith(prefix) || withoutExt.length === prefix.length)
    return null;
  if (withoutExt.includes('..') || withoutExt.includes('//')) return null;
  return withoutExt;
}

export async function setOwnProfileImage<TProfile>(
  deps: ProfileImageDeps<TProfile>,
  userId: string | undefined | null,
  file: unknown,
): Promise<TProfile> {
  if (!userId) throw deps.errors.notFound('User not found');
  if (!file) throw deps.errors.badRequest('No image uploaded');
  deps.validate(file); // nothing is sent to storage for a bad file

  const current = await deps.findImage(userId);
  if (!current) throw deps.errors.notFound('User not found');

  const previousImage = current.image; // captured before the write
  const up = await deps.upload(file, PROFILE_IMAGE_FOLDER);
  let profile: TProfile;
  try {
    profile = await deps.saveImage(userId, up.url);
  } catch (err) {
    await deps.deleteUploaded([up.publicId]).catch(() => undefined); // remove only what this request created
    throw err;
  }

  // Replacing: best-effort removal of the previous asset, only if this feature created it. Never affects the response.
  const oldId = ownProfileImagePublicId(previousImage, deps.baseFolder);
  if (oldId && oldId !== up.publicId)
    await deps.deleteUploaded([oldId]).catch(() => undefined);
  return profile;
}

/** Clears the profile reference first, then best-effort deletes only an asset owned by this feature. */
export async function removeOwnProfileImage<TProfile>(
  deps: ProfileImageDeps<TProfile>,
  userId: string | undefined | null,
): Promise<TProfile> {
  if (!userId) throw deps.errors.notFound('User not found');
  const current = await deps.findImage(userId);
  if (!current) throw deps.errors.notFound('User not found');

  const profile = await deps.saveImage(userId, null);
  const publicId = ownProfileImagePublicId(current.image, deps.baseFolder);
  if (publicId) await deps.deleteUploaded([publicId]).catch(() => undefined);
  return profile;
}
