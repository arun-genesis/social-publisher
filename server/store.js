import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The plugin's private folder: sign-ins and the queue. It is outside the app, so the timer can read it too. */
export const HOME = process.env.SOCIAL_PUBLISHER_HOME ?? join(homedir(), '.social-publisher');

export function readJson(file, fallback = null) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
  return JSON.parse(text);
}

/** Writes to a temporary file first, so a crash never leaves half a file behind. */
export function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(value, null, 1), { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, file);
}
