// Shared helpers for cooperation DB repositories (extracted from db.js).

export function parseDbJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeDbTags(tags) {
  const arr = Array.isArray(tags) ? tags : [];
  return [...new Set(arr.map((t) => String(t || "").trim()).filter(Boolean))];
}
