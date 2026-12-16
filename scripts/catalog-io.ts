import * as fs from "fs";
import * as path from "path";

// Cloudflare Workers static assets must stay below 25 MiB per file.
// Catalogs larger than this limit are split into numbered shard files.
const DEFAULT_MAX_CATALOG_BYTES = 16 * 1024 * 1024;

function shardPattern(key: string): RegExp {
  return new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-part(\\d+)\\.json$`);
}

export function listCatalogShards(dir: string, key: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const pattern = shardPattern(key);
  return fs
    .readdirSync(dir)
    .map((name) => ({ name, match: name.match(pattern) }))
    .filter((entry) => entry.match !== null)
    .sort((a, b) => Number(a.match![1]) - Number(b.match![1]))
    .map((entry) => path.join(dir, entry.name));
}

export function catalogFileExists(dir: string, key: string): boolean {
  return fs.existsSync(path.join(dir, `${key}.json`)) || listCatalogShards(dir, key).length > 0;
}

export function readCategoryCatalog(dir: string, key: string): any | null {
  const singlePath = path.join(dir, `${key}.json`);
  if (fs.existsSync(singlePath)) {
    return JSON.parse(fs.readFileSync(singlePath, "utf-8"));
  }

  const shards = listCatalogShards(dir, key);
  if (shards.length === 0) return null;

  let base: any = null;
  const items: any[] = [];
  for (const shardPath of shards) {
    const part = JSON.parse(fs.readFileSync(shardPath, "utf-8"));
    if (!base) base = part;
    if (Array.isArray(part.items)) items.push(...part.items);
  }

  return { ...base, items, total: items.length };
}

export function writeCategoryCatalog(
  dir: string,
  key: string,
  data: any,
  maxBytes = DEFAULT_MAX_CATALOG_BYTES
): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const singlePath = path.join(dir, `${key}.json`);
  const items: any[] = Array.isArray(data?.items) ? data.items : [];
  const singleContent = JSON.stringify(data);
  const existingShards = listCatalogShards(dir, key);

  if (Buffer.byteLength(singleContent) <= maxBytes) {
    for (const shardPath of existingShards) fs.rmSync(shardPath, { force: true });
    fs.writeFileSync(singlePath, singleContent, "utf-8");
    return;
  }

  const base: Record<string, any> = { ...data };
  delete base.items;
  delete base.part;
  delete base.parts;
  const baseSize = Buffer.byteLength(JSON.stringify(base));
  const shards: any[][] = [];
  let current: any[] = [];
  let currentSize = baseSize + 32;

  for (const item of items) {
    const itemSize = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (current.length > 0 && currentSize + itemSize > maxBytes) {
      shards.push(current);
      current = [];
      currentSize = baseSize + 32;
    }
    current.push(item);
    currentSize += itemSize;
  }
  if (current.length > 0 || shards.length === 0) shards.push(current);

  shards.forEach((shardItems, index) => {
    const payload = { ...base, part: index + 1, parts: shards.length, items: shardItems };
    fs.writeFileSync(path.join(dir, `${key}-part${index + 1}.json`), JSON.stringify(payload), "utf-8");
  });

  fs.rmSync(singlePath, { force: true });
  const pattern = shardPattern(key);
  for (const shardPath of existingShards) {
    const match = path.basename(shardPath).match(pattern);
    if (match && Number(match[1]) > shards.length) fs.rmSync(shardPath, { force: true });
  }
}
