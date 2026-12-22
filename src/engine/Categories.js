import fs from 'fs';
import path from 'path';
import os from 'os';

import types from '../../native_host/file-types.cjs';

export const CATEGORIES = Object.fromEntries(Object.entries(types).map(([name, list]) =>
  [name, list.toLowerCase().split(' ').map(ext => `.${ext}`)]));

export function detectCategory(filename) {
  if (!filename) return 'General';
  const ext = path.extname(filename).toLowerCase();
  for (const [category, extensions] of Object.entries(CATEGORIES)) {
    if (extensions.includes(ext)) {
      return category;
    }
  }
  return 'General';
}

export function getDefaultDownloadDir() {
  const userHome = os.homedir();
  const defaultDir = path.join(userHome, 'Downloads', 'FetchX');
  try {
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    return defaultDir;
  } catch (e) {
    const fallback = path.join(process.cwd(), 'downloads');
    try {
      if (!fs.existsSync(fallback)) fs.mkdirSync(fallback, { recursive: true });
    } catch (e2) {}
    return fallback;
  }
}

export function getCategoryDir(category, baseDir = null) {
  const base = baseDir || getDefaultDownloadDir();
  const catDir = path.join(base, category);
  try {
    if (!fs.existsSync(catDir)) {
      fs.mkdirSync(catDir, { recursive: true });
    }
  } catch (e) {}
  return catDir;
}
