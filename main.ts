// A working token-radar-01 entry (Node 22, standard library only).
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>), scores every
// pre-token protocol with the model in lib/model.ts, writes the ranked board to /output/board.json, and
// copies this repository's dashboard/ and screenshots/ to /output. Last, it writes /output/dossier.json,
// the summary the judge reads, with the vendored make.fun library.
//
// Every stage is guarded before the next one runs: validate_snapshot refuses a snapshot the model
// cannot score, validate_board refuses a board the gate would refuse, and validate_dashboard and
// validate_screenshots refuse a page or an image the gate would refuse, so a bad build fails here
// with a named reason instead of shipping a dossier the scorer rejects.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html, dashboard/app.css
// and dashboard/app.js read /output/data.js, which this program writes from the same board. The model
// prices each protocol off its own category's live-token peers, states the model and gives every
// protocol a farm plan.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot, type Snapshot, type BoardRow } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
/** The gate's board and image rules, restated so a bad build fails here first. */
const BOARD_MIN_ROWS = 100;
const BOARD_MAX_ROWS = 4_000;
const IMPLIED_MAX_USD = 100_000_000_000_000;
const SHOT_LONG_MAX = 1440;
const SHOT_SHORT_MIN = 800;
const DASHBOARD_MAX_FILES = 400;
const DASHBOARD_MAX_BYTES = 4_194_304;

/** A build failure with a named reason. */
class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

/**
 * Refuse a snapshot the model cannot score: a bad date, a missing floor, an empty protocol list,
 * a duplicated slug, or a watchlist slug the snapshot does not carry.
 */
export function validate_snapshot(snapshot: Snapshot): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(snapshot.as_of)) throw new ValidationError(`snapshot as_of ${snapshot.as_of} is not a YYYY-MM-DD date`);
  if (!Number.isSafeInteger(snapshot.floor_usd) || snapshot.floor_usd <= 0) throw new ValidationError(`snapshot floor_usd ${snapshot.floor_usd} is not a positive whole number`);
  if (snapshot.protocols.length === 0) throw new ValidationError('snapshot holds no protocols');
  const slugs = new Set<string>();
  for (const p of snapshot.protocols) {
    if (slugs.has(p.slug)) throw new ValidationError(`snapshot lists slug ${p.slug} twice`);
    slugs.add(p.slug);
    if (p.tvl_usd < 0) throw new ValidationError(`snapshot protocol ${p.slug} has a negative TVL`);
  }
  const seenWatch = new Set<string>();
  for (const slug of snapshot.watchlist) {
    if (seenWatch.has(slug)) throw new ValidationError(`watchlist names ${slug} twice`);
    seenWatch.add(slug);
    if (!slugs.has(slug)) throw new ValidationError(`watchlist names ${slug}, which the snapshot does not carry`);
  }
  if (snapshot.watchlist.length === 0) throw new ValidationError('snapshot watchlist is empty');
}

/**
 * Refuse a board the gate would refuse: too few or too many rows, ranks that are not 1..N, an
 * implied value that rises with rank or breaks its cap, or a farm plan outside 3..12 steps of
 * 20..600 characters. boardIssue covers coverage, order and the shared-value refusal.
 */
export function validate_board(board: BoardRow[], snapshot: Snapshot): void {
  if (board.length < BOARD_MIN_ROWS || board.length > BOARD_MAX_ROWS) {
    throw new ValidationError(`board holds ${board.length} rows, outside the gate's ${BOARD_MIN_ROWS}..${BOARD_MAX_ROWS}`);
  }
  const issue = boardIssue(board, snapshot);
  if (issue !== null) throw new ValidationError(`board: ${issue}`);
  const seen = new Set<string>();
  for (const r of board) {
    if (seen.has(r.slug)) throw new ValidationError(`board lists slug ${r.slug} twice`);
    seen.add(r.slug);
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > IMPLIED_MAX_USD) {
      throw new ValidationError(`board row ${r.slug} has implied value ${r.implied_value_usd}`);
    }
    if (typeof r.name !== 'string' || r.name.length === 0) throw new ValidationError(`board row ${r.slug} has no name`);
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) throw new ValidationError(`board row ${r.slug} has ${r.farm_steps.length} farm steps`);
    for (const s of r.farm_steps) {
      if (s.trim().length < 20 || s.trim().length > 600) throw new ValidationError(`board row ${r.slug} has a farm step of ${s.trim().length} characters`);
    }
  }
}

/**
 * Refuse a dashboard the gate would refuse: no index.html, no .css or no .js file, too many files
 * or bytes, a bad file name, or an http:// or https:// address where the scorer refuses one — an
 * HTML attribute value, a CSS file, or a JavaScript import, export-from, require or dynamic-import
 * specifier. Visible text and comments may carry URLs, so only those positions are checked.
 */
export function validate_dashboard(dir: string): void {
  const root = join(dir, 'dashboard');
  if (!existsSync(join(root, 'index.html'))) throw new ValidationError('dashboard/ holds no index.html');
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (name.startsWith('.')) throw new ValidationError(`dashboard/${name} starts with a dot`);
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (statSync(path).isFile()) files.push(path);
      else throw new ValidationError(`dashboard/${name} is neither a file nor a directory`);
    }
  };
  walk(root);
  if (files.length > DASHBOARD_MAX_FILES) throw new ValidationError(`dashboard/ holds ${files.length} files, over the ${DASHBOARD_MAX_FILES} it may`);
  let bytes = 0;
  let css = 0;
  let js = 0;
  const attrUrl = /(?:src|href|action|poster|data)\s*=\s*["']https?:\/\//i;
  const cssUrl = /url\(\s*["']?https?:\/\//i;
  const jsImport = /(?:import\s+[^'"]*?from\s*|export\s+[^'"]*?from\s*|import\s*\(|require\s*\()\s*["']https?:\/\//;
  for (const path of files) {
    const name = path.slice(root.length + 1);
    const base = name.slice(name.lastIndexOf('/') + 1);
    if (!IMAGE_NAME.test(base)) throw new ValidationError(`dashboard/${name}: a file's name is letters, digits and . _ -, 1 to 128 characters`);
    const size = statSync(path).size;
    bytes += size;
    if (bytes > DASHBOARD_MAX_BYTES) throw new ValidationError(`dashboard/'s files come to more than the ${DASHBOARD_MAX_BYTES} bytes they may`);
    if (name.endsWith('.css')) css++;
    if (name.endsWith('.js')) js++;
    const text = readFileSync(path, 'utf8');
    if (name.endsWith('.html') && attrUrl.test(text)) throw new ValidationError(`dashboard/${name} names an http(s) address in an HTML attribute`);
    if (name.endsWith('.css') && (cssUrl.test(text) || /https?:\/\//.test(text))) throw new ValidationError(`dashboard/${name} names an http(s) address in a CSS file`);
    if ((name.endsWith('.js') || name.endsWith('.mjs')) && jsImport.test(text)) throw new ValidationError(`dashboard/${name} imports an http(s) address`);
  }
  if (css === 0) throw new ValidationError('dashboard/ holds no .css file');
  if (js === 0) throw new ValidationError('dashboard/ holds no .js file');
}

/** A PNG's or JPEG's pixel size out of its header, or null when the header does not parse. */
export function image_dimensions(bytes: Buffer): { width: number; height: number } | null {
  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 24 && pngMagic.every((b, i) => bytes[i] === b)) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const len = bytes.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
      }
      at += 2 + len;
    }
  }
  return null;
}

/**
 * Refuse screenshots the gate would refuse: fewer than 3 or more than 4 images, a bad name, a file
 * past 512 KiB, a file that is neither a whole PNG nor a JPEG, or a frame whose long side passes
 * 1440 or whose short side falls below 800 pixels.
 */
export function validate_screenshots(dir: string): void {
  const shotsDir = join(dir, 'screenshots');
  const names = readdirSync(shotsDir).filter((n) => !n.startsWith('.')).sort();
  if (names.length < 3 || names.length > SCREENSHOT_CAPS.max) {
    throw new ValidationError(`screenshots/ holds ${names.length} images, the gate takes 3 to ${SCREENSHOT_CAPS.max}`);
  }
  for (const name of names) {
    if (!IMAGE_NAME.test(name)) throw new ValidationError(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`);
    const path = join(shotsDir, name);
    if (!statSync(path).isFile()) throw new ValidationError(`screenshots/${name} is not a regular file`);
    const bytes = readFileSync(path);
    if (bytes.length > SCREENSHOT_CAPS.max_bytes) throw new ValidationError(`screenshots/${name} is ${bytes.length} bytes, over the ${SCREENSHOT_CAPS.max_bytes} cap`);
    const dims = image_dimensions(bytes);
    if (dims === null) throw new ValidationError(`screenshots/${name} is neither a whole PNG nor a JPEG`);
    const long = Math.max(dims.width, dims.height);
    const short = Math.min(dims.width, dims.height);
    if (long > SHOT_LONG_MAX) throw new ValidationError(`screenshots/${name} is ${dims.width}x${dims.height}, its long side passes ${SHOT_LONG_MAX}`);
    if (short < SHOT_SHORT_MIN) throw new ValidationError(`screenshots/${name} is ${dims.width}x${dims.height}, its short side falls below ${SHOT_SHORT_MIN}`);
  }
}

const inputArg = arg('input', process.env.MAKEFUN_INPUT_DIR ?? '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
validate_snapshot(snapshot);
const { board, radar } = buildRadar(snapshot);
validate_board(board, snapshot);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
validate_dashboard(out);
validate_screenshots(out);

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (3 files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
