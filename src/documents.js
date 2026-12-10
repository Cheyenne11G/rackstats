// League documents (migration 0018): private bucket "league-documents",
// owners and organisers only. The database reserves each object name, the
// storage policies allow uploads only to that reservation, and the commit
// re-checks size and type. Files are opened through 60-second signed URLs.
import { sha256Hex } from './imports.js';

export const DOCUMENT_BUCKET = 'league-documents';
export const SIGNED_DOC_SECONDS = 60;
export const DOC_KINDS = {
  players: 'Player list', teams: 'Team list', fixtures: '1v1 fixtures', team_fixtures: 'Team fixtures',
  results: 'Historical results', rules: 'Rules', other: 'Other document'
};
const UNAVAILABLE = new Set(['PGRST202', '42883', '42P01', 'PGRST205']);
export const IMPORTS_UNAVAILABLE = 'Imports are not available on this server yet.';
const msg = (error, fallback) => (UNAVAILABLE.has(String(error?.code || '')) ? IMPORTS_UNAVAILABLE : (error?.message || fallback));

// { ok: true, id, objectName } | { ok: false, error }
export async function uploadDocument(client, { leagueId, bytes, filename, kind, source, replaces = null }) {
  const sha = await sha256Hex(bytes);
  const begin = await client.rpc('begin_document_upload', {
    p_league_id: leagueId, p_filename: filename, p_kind: kind, p_source: source, p_size: bytes.length, p_sha256: sha, p_replaces: replaces
  });
  if (begin.error) return { ok: false, error: msg(begin.error, 'The upload could not be started.') };
  const { id, object_name: objectName } = begin.data || {};
  const contentType = source === 'csv' ? 'text/csv' : 'application/pdf';
  const up = await client.storage.from(DOCUMENT_BUCKET).upload(objectName, new Blob([bytes], { type: contentType }), { contentType, upsert: false });
  if (up.error) {
    await client.rpc('remove_document', { p_document_id: id });
    return { ok: false, error: 'The file could not be uploaded. Please try again.' };
  }
  const commit = await client.rpc('commit_document_upload', { p_document_id: id });
  if (commit.error) {
    const r = await client.rpc('remove_document', { p_document_id: id });
    if (!r.error) await client.storage.from(DOCUMENT_BUCKET).remove([objectName]);
    return { ok: false, error: msg(commit.error, 'The upload could not be completed.') };
  }
  return { ok: true, id, objectName };
}

export async function documentUrl(client, objectName) {
  const { data, error } = await client.storage.from(DOCUMENT_BUCKET).createSignedUrl(objectName, SIGNED_DOC_SECONDS);
  if (error || !data?.signedUrl) return { ok: false, error: 'You cannot open this document.' };
  return { ok: true, url: data.signedUrl };
}

export async function removeDocument(client, id) {
  const r = await client.rpc('remove_document', { p_document_id: id });
  if (r.error) return { ok: false, error: msg(r.error, 'The document could not be removed.') };
  const d = await client.storage.from(DOCUMENT_BUCKET).remove([r.data]);
  return d.error ? { ok: true, warning: 'The document was removed from the list; its file will be deleted later.' } : { ok: true };
}

export async function listDocuments(client, leagueId) {
  const { data, error } = await client.from('league_documents')
    .select('id,kind,source,filename,object_name,size_bytes,status,replaces_id,created_at,removed_at')
    .eq('league_id', leagueId).neq('status', 'uploading').order('created_at', { ascending: false });
  return error ? { ok: false, error: msg(error, 'Documents could not be loaded.') } : { ok: true, documents: data ?? [] };
}

export async function listImports(client, leagueId) {
  const [imports, results] = await Promise.all([
    client.from('league_imports').select('id,kind,source,document_id,summary,created_at').eq('league_id', leagueId).order('created_at', { ascending: false }).limit(100),
    client.from('league_import_results').select('id,import_id,fixture_type,challenge_id,match_id,home_name,away_name,played_on,home_score,away_score,status,created_at')
      .eq('league_id', leagueId).order('created_at', { ascending: false }).limit(500)
  ]);
  if (imports.error) return { ok: false, error: msg(imports.error, 'Import history could not be loaded.') };
  if (results.error) return { ok: false, error: msg(results.error, 'Imported results could not be loaded.') };
  return { ok: true, imports: imports.data ?? [], results: results.data ?? [] };
}

// { ok: true, summary } | { ok: false, error }
export async function applyImport(client, { leagueId, kind, source, documentId, rows, name = null }) {
  const { data, error } = await client.rpc('import_apply', {
    p_league_id: leagueId, p_kind: kind, p_source: source, p_document_id: documentId, p_rows: rows, p_name: name
  });
  return error ? { ok: false, error: msg(error, 'The import failed. Nothing was imported.') } : { ok: true, summary: data };
}

export const formatBytes = n => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
