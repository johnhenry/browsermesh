/**
 * bucket-key-error.mjs -- the error text `CloudStorageBackend` answers with
 * when a `get` or `put` needs the bucket key and it is not here (yet). Its own
 * file so `cloud-storage.mjs` can recognise it without it becoming a public
 * export (`index.mjs` re-exports everything `cloud-storage-backend.mjs` does).
 */
export const KEY_NOT_AVAILABLE = 'bucket key not available'
