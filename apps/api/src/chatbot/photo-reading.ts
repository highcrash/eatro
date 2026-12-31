import type { MenuSnapshot } from './menu-context';
import { extractPhone } from './text';

export interface PhotoReading {
  /** One or two sentences on what the photo shows. */
  description: string | null;
  /** Words readable in the photo. */
  text: string | null;
  matches: { ref: string; confidence: number }[];
}

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t && t.toLowerCase() !== 'null' ? t.slice(0, max) : null;
};

/** The AI's reading of a customer photo, keeping only dishes on the menu. Null when unreadable. */
export function parsePhotoReading(raw: string, menu: MenuSnapshot): PhotoReading | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1)) as { description?: unknown; text?: unknown; matches?: { ref?: unknown; confidence?: unknown }[] };
    const description = clean(obj.description, 400);
    if (!Array.isArray(obj.matches) && !description) return null;
    const matches = (Array.isArray(obj.matches) ? obj.matches : [])
      .map((m) => ({ ref: String(m?.ref ?? '').trim(), confidence: Math.max(0, Math.min(1, Number(m?.confidence) || 0)) }))
      .filter((m) => menu.byRef.has(m.ref))
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 3);
    return { description, text: clean(obj.text, 600), matches };
  } catch {
    return null;
  }
}

/** The reading in one line, for the chat AI and for later messages in the same chat. Phone numbers are masked. */
export function photoNote(r: PhotoReading, menu: MenuSnapshot): string {
  const likely = r.matches.filter((m) => m.confidence >= 0.4).map((m) => menu.byRef.get(m.ref)!.name);
  const parts = [
    `It shows: ${r.description ?? 'not clear'}`,
    r.text ? `Words in it: "${r.text.replace(/"/g, "'")}"` : null,
    likely.length > 0 ? `Closest menu items: ${likely.join(', ')}` : 'No menu item clearly matches',
  ].filter(Boolean);
  return extractPhone(parts.join('. ')).masked;
}
