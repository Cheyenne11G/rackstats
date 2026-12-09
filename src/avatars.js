// Profile pictures (migration 0016): one per account, in the PRIVATE storage
// bucket "avatars". The database decides everything: begin_avatar_upload
// reserves a random object name for the caller, the storage policies only let
// the caller upload to that name, commit_avatar_upload checks the stored file,
// and only the owner and members of a league where the owner plays can view
// it (through short-lived signed URLs). Nothing here grants access.
import { UNAVAILABLE_CODES } from './myGame.js';

export const AVATAR_BUCKET = 'avatars';
export const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;   // per uploaded file (bucket limit)
export const MAX_SOURCE_BYTES = 15 * 1024 * 1024;  // chosen file, before resizing
export const AVATAR_SIZE = 512;
export const SIGNED_URL_SECONDS = 3600;
export const AVATAR_UNAVAILABLE = 'Profile pictures are not available on this server yet.';

const NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREFIX = 'storage:avatars/';

// players.avatar / my_avatar value → object name, or null.
export function storedAvatarName(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return null;
  const name = value.slice(PREFIX.length);
  return NAME.test(name) ? name : null;
}

// The file the user picked: type and size checked before anything is read.
export function sourceFileError(file) {
  if (!file) return 'Choose a picture.';
  if (!AVATAR_TYPES.includes(file.type)) return 'Choose a JPEG, PNG or WebP picture.';
  if (file.size > MAX_SOURCE_BYTES) return 'That picture is too large. Choose one under 15 MB.';
  return '';
}

// Square crop around the centre, scaled to AVATAR_SIZE.
export function coverCrop(width, height, size = AVATAR_SIZE) {
  const side = Math.min(width, height);
  return { sx: Math.round((width - side) / 2), sy: Math.round((height - side) / 2), side, size: Math.min(size, side) };
}

// Browser only: decodes, crops and resizes to at most 512×512, re-encoded as
// WebP (JPEG where the browser cannot encode WebP). Re-encoding also drops
// embedded metadata such as the photo's location.
export async function resizeImage(file, { doc = globalThis.document, size = AVATAR_SIZE } = {}) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('That file could not be read as a picture.'));
      i.src = url;
    });
    const c = coverCrop(img.naturalWidth, img.naturalHeight, size);
    const canvas = doc.createElement('canvas');
    canvas.width = c.size;
    canvas.height = c.size;
    canvas.getContext('2d').drawImage(img, c.sx, c.sy, c.side, c.side, 0, 0, c.size, c.size);
    const encode = (type, q) => new Promise(resolve => canvas.toBlob(resolve, type, q));
    let blob = await encode('image/webp', 0.86);
    if (!blob || blob.type !== 'image/webp') blob = await encode('image/jpeg', 0.86);
    if (!blob) throw new Error('That picture could not be prepared.');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function uploadBlobError(blob) {
  if (!blob || !AVATAR_TYPES.includes(blob.type)) return 'That picture could not be prepared.';
  if (blob.size > MAX_UPLOAD_BYTES) return 'The picture must be 2 MB or smaller.';
  return '';
}

const rpcError = (error, fallback) => (UNAVAILABLE_CODES.has(String(error?.code || '')) ? AVATAR_UNAVAILABLE : (error?.message || fallback));

// Deletes retired pictures (the caller's own; the policy refuses anything
// else), then forgets those that are gone. Best effort: never throws.
export async function cleanupAvatars(client, names) {
  const list = (names || []).filter(n => NAME.test(n));
  if (!list.length) return;
  try {
    await client.storage.from(AVATAR_BUCKET).remove(list);
    await client.rpc('forget_avatar_names', { p_names: list });
  } catch { /* retried on the next load */ }
}

// { ok: true, avatar } | { ok: false, error }
export async function uploadAvatar(client, blob) {
  const bad = uploadBlobError(blob);
  if (bad) return { ok: false, error: bad };
  const begin = await client.rpc('begin_avatar_upload');
  if (begin.error || !NAME.test(String(begin.data))) return { ok: false, error: rpcError(begin.error, 'The upload could not be started.') };
  const up = await client.storage.from(AVATAR_BUCKET).upload(begin.data, blob, { contentType: blob.type, upsert: false, cacheControl: '3600' });
  if (up.error) return { ok: false, error: 'The picture could not be uploaded. Please try again.' };
  const commit = await client.rpc('commit_avatar_upload');
  if (commit.error) {
    await cleanupAvatars(client, [begin.data]);
    return { ok: false, error: rpcError(commit.error, 'The picture could not be saved.') };
  }
  await cleanupAvatars(client, commit.data?.delete);
  return { ok: true, avatar: commit.data?.avatar ?? null };
}

// { ok: true } | { ok: false, error }
export async function removeAvatar(client) {
  const r = await client.rpc('clear_my_avatar');
  if (r.error) return { ok: false, error: rpcError(r.error, 'The picture could not be removed.') };
  await cleanupAvatars(client, r.data?.delete);
  return { ok: true };
}

// { status: 'ready', avatar } | { status: 'unavailable' | 'error', error }
export async function loadMyAvatar(client) {
  const r = await client.rpc('my_avatar');
  if (r.error) {
    return UNAVAILABLE_CODES.has(String(r.error.code || ''))
      ? { status: 'unavailable', error: AVATAR_UNAVAILABLE }
      : { status: 'error', error: r.error.message || 'Your picture could not be loaded.' };
  }
  void cleanupAvatars(client, r.data?.delete);
  return { status: 'ready', avatar: r.data?.avatar ?? null };
}

// Signed URLs for pictures the caller may see, cached until shortly before
// they expire. Names the storage policy refuses simply get no URL (initials).
export function createAvatarUrlCache(client, { now = () => Date.now(), seconds = SIGNED_URL_SECONDS } = {}) {
  const cache = new Map();  // name -> { url, expires }
  const pending = new Set();
  const fresh = name => {
    const hit = cache.get(name);
    return hit && hit.expires > now() + 60000 ? hit : null;
  };
  return {
    get: name => fresh(name)?.url ?? null,
    async resolve(names) {
      const wanted = [...new Set(names.filter(n => NAME.test(n) && !fresh(n) && !pending.has(n)))];
      if (!wanted.length) return false;
      wanted.forEach(n => pending.add(n));
      try {
        const { data, error } = await client.storage.from(AVATAR_BUCKET).createSignedUrls(wanted, seconds);
        if (error || !Array.isArray(data)) return false;
        for (const item of data) {
          if (item?.signedUrl && !item.error && wanted.includes(item.path)) cache.set(item.path, { url: item.signedUrl, expires: now() + seconds * 1000 });
        }
        return true;
      } catch {
        return false;
      } finally {
        wanted.forEach(n => pending.delete(n));
      }
    },
    clear: () => cache.clear()
  };
}
