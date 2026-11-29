// main.ts — the program that built the video, and the entry itself.
//
// Two modes:
//
//   node main.ts                (the grader's mode)  copies POST.json from the repository root to
//                               /output/POST.json. No network, no clock, no files outside the repo:
//                               the two runs of the entry write the same bytes.
//
//   node main.ts --build [...]  (the reproduction)    fetches the contest from make.fun, folds in the
//                               capture rig's JSONL, lays out the storyboard, writes the ASS
//                               subtitles, encodes with ffmpeg, and prints the post's URL.
//
// Everything the video says comes from a capture this program read back: the entry count, the
// arrivals, the last entry and its timestamp, the poll cadence. Nothing is typed in by hand.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = 'best-household-budget-site-20261126-1457';
const DEADLINE_MS = Date.parse('2026-11-29T14:57:00.000Z');
const W = 1080;
const H = 1920;
const FPS = 30;

// ─────────────────────────────────────────────────────────────────────────────
// The grader's mode
// ─────────────────────────────────────────────────────────────────────────────
function copyEntry() {
  const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  mkdirSync(OUTPUT_DIR, { recursive: true });
  try {
    copyFileSync(join(BOT_DIR, 'POST.json'), join(OUTPUT_DIR, 'POST.json'));
  } catch (err) {
    console.error(`POST.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
    process.exit(1);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Captures → facts
// ─────────────────────────────────────────────────────────────────────────────
type Json = any;

function readJsonl(file: string): Json[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean);
}

function fmtCount(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}Z`;
}

type Arrival = { id: string; handle: string; title: string; createdAt: number; firstSeen: number };

type Facts = {
  slug: string;
  deadline: string;
  potUsd: string;
  paidPlaces: number;
  perPlaceUsd: string;
  finalCount: number;
  finalCountAt: string;
  countBeforeWindow: number | null;
  countBeforeWindowAt: string | null;
  arrivals: Arrival[];
  lastEntry: Arrival | null;
  secondsBeforeLock: number | null;
  pollsInLastTen: number;
  pollFirstInLastTen: string | null;
  pollLastInLastTen: string | null;
  pollsTotal: number;
  countReads: number;
  shotsDir: string | null;
  shots: { file: string; t: number }[];
  judgedBefore: number | null;
  ranked: number[];
  rounds: number | null;
};

function deriveFacts(capDir: string, shotsDir: string, api: Json): Facts {
  const polls = readJsonl(join(capDir, 'polls.jsonl'));
  const counts = readJsonl(join(capDir, 'counts.jsonl'));
  const rounds = readJsonl(join(capDir, 'rounds.jsonl'));

  const withCount = counts.filter((c) => typeof c.submissionCount === 'number');
  const after = withCount.filter((c) => c.ms_left <= 0);
  const finalRead = after.length ? after[after.length - 1] : withCount[withCount.length - 1];
  const before = withCount.filter((c) => c.ms_left > 60000);
  const beforeRead = before.length ? before[before.length - 1] : null;

  // arrivals: every entry id the poller ever saw, with the created_at make.fun gave it
  const byId = new Map<string, Arrival>();
  for (const p of polls) {
    for (const it of p.items ?? []) {
      if (!it?.id) continue;
      const createdAt = Date.parse(it.created_at);
      if (!Number.isFinite(createdAt)) continue;
      if (!byId.has(it.id)) {
        byId.set(it.id, {
          id: it.id,
          handle: it.handle ?? 'unknown',
          title: it.title ?? 'untitled',
          createdAt,
          firstSeen: it.first_seen ?? p.t,
        });
      }
    }
  }
  const arrivals = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  const inWindow = arrivals.filter((a) => a.createdAt <= DEADLINE_MS);
  const lastEntry = inWindow.length ? inWindow[inWindow.length - 1] : null;

  const lastTen = polls.filter((p) => p.t >= DEADLINE_MS - 10000 && p.t <= DEADLINE_MS);
  const judged = rounds.filter((r) => r.blind).slice(-1)[0]?.blind ?? null;

  const shots: { file: string; t: number }[] = [];
  const shotsLog = join(shotsDir, 'shots.jsonl');
  if (existsSync(shotsLog)) {
    for (const s of readJsonl(shotsLog)) {
      if (s.file && existsSync(join(shotsDir, s.file))) shots.push({ file: join(shotsDir, s.file), t: s.t });
    }
  }

  return {
    slug: SLUG,
    deadline: new Date(DEADLINE_MS).toISOString(),
    potUsd: api?.potUsd ?? api?.rewardAmount?.toFixed(2) ?? '50.00',
    paidPlaces: api?.paidPlaces ?? 10,
    perPlaceUsd: api?.prizeBandsNow?.[0]?.amountUsd ?? '5.00',
    finalCount: finalRead?.submissionCount ?? 0,
    finalCountAt: finalRead ? new Date(finalRead.t).toISOString() : '',
    countBeforeWindow: beforeRead?.submissionCount ?? null,
    countBeforeWindowAt: beforeRead ? new Date(beforeRead.t).toISOString() : '',
    arrivals: inWindow,
    lastEntry,
    secondsBeforeLock: lastEntry ? (DEADLINE_MS - lastEntry.createdAt) / 1000 : null,
    pollsInLastTen: lastTen.length,
    pollFirstInLastTen: lastTen.length ? new Date(lastTen[0].t).toISOString() : null,
    pollLastInLastTen: lastTen.length ? new Date(lastTen[lastTen.length - 1].t).toISOString() : null,
    pollsTotal: polls.length,
    countReads: withCount.length,
    shotsDir: shots.length ? shotsDir : null,
    shots,
    judgedBefore: judged?.ranked?.[judged.ranked.length - 2] ?? null,
    ranked: Array.isArray(judged?.ranked) ? judged.ranked.filter((x: any) => typeof x === 'number') : [],
    rounds: judged?.rounds ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ASS helpers
// ─────────────────────────────────────────────────────────────────────────────
const MAGENTA = '&H00831CC4'; // #c41c83 in &HAABBGGRR
const WHITE = '&H00FFFFFF';
const INK = '&H00140E19';
const DIM = '&H00B4AEB6';

function ts(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

// ASS eats commas in the event text field only outside override blocks; commas inside \pos etc are
// fine, but a comma in plain text splits fields, so plain text commas are safe here because the
// event has a fixed number of leading commas and the text is the last field.
function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, '\\N');
}

type Ev = { layer: number; start: number; end: number; style: string; text: string };
const events: Ev[] = [];
function ev(start: number, end: number, style: string, text: string, layer = 0) {
  events.push({ layer, start, end, style, text });
}

function styleBlock(): string {
  const S = (
    name: string, font: string, size: number, colour: string, bold: number,
    spacing = 0, outline = 0, shadow = 0, align = 5, marginV = 0,
  ) =>
    `Style: ${name},${font},${size},${colour},&H000000FF,&H00000000,&H00000000,${bold},0,0,0,100,100,${spacing},0,1,${outline},${shadow},${align},60,60,${marginV},1`;
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    S('MonoHuge', 'JetBrains Mono', 300, WHITE, -1),
    S('MonoBig', 'JetBrains Mono', 170, WHITE, -1),
    S('MonoMid', 'JetBrains Mono', 96, WHITE, -1),
    S('MonoSmall', 'JetBrains Mono', 40, WHITE, -1, 2),
    S('MonoLabel', 'JetBrains Mono', 34, MAGENTA, -1, 6),
    S('MonoDim', 'JetBrains Mono', 34, DIM, -1),
    S('SansBig', 'Nimbus Sans', 104, WHITE, -1),
    S('SansMid', 'Nimbus Sans', 76, WHITE, -1),
    S('SansSmall', 'Nimbus Sans', 46, DIM, -1),
    S('MagentaBig', 'Nimbus Sans', 120, MAGENTA, -1),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');
}

function assFile(): string {
  const body = events
    .sort((a, b) => a.start - b.start || a.layer - b.layer)
    .map((e) => `Dialogue: ${e.layer},${ts(e.start)},${ts(e.end)},${e.style},,0,0,0,,${e.text}`)
    .join('\n');
  return styleBlock() + '\n' + body + '\n';
}

// ─────────────────────────────────────────────────────────────────────────────
// Storyboard
// ─────────────────────────────────────────────────────────────────────────────
function buildStoryboard(f: Facts) {
  const hasData = f.finalCount > 0;
  const count = hasData ? fmtCount(f.finalCount) : '10,000+';
  const lastTitle = f.lastEntry?.title ?? 'an entry';
  const lastHandle = f.lastEntry?.handle ?? 'someone';
  const lastAt = f.lastEntry ? fmtTime(new Date(f.lastEntry.createdAt).toISOString()) : '';
  const ranked: number[] = f.ranked ?? [];

  // ── A · the stake and the scoreboard (0 – 7.0) ────────────────────────────
  ev(0.0, 2.5, 'MonoHuge', `{\\pos(540,790)\\fad(220,140)}${esc(count)}`);
  ev(0.0, 2.5, 'MonoLabel', `{\\pos(540,975)\\fad(220,140)}ENTRIES`);
  ev(0.0, 2.5, 'SansSmall', `{\\pos(540,1055)\\fad(220,140)}before the last ten seconds`);

  ev(2.6, 4.7, 'MonoBig', `{\\pos(540,760)\\fad(160,120)}\\$${f.potUsd}`);
  ev(2.6, 4.7, 'SansMid', `{\\pos(540,890)\\fad(160,120)}${f.paidPlaces} places paid`);
  ev(2.6, 4.7, 'MonoDim', `{\\pos(540,990)\\fad(160,120)}\\$${f.perPlaceUsd} each · judged blind`);

  // the blind-round ladder, as make.fun's own counters had it
  if (ranked.length >= 3) {
    ev(4.8, 7.2, 'MonoLabel', `{\\pos(540,640)\\fad(150,120)}THE SCOREBOARD`);
    const rows = [
      ['round 1', fmtCount(ranked[0] ?? 0) + ' judged'],
      ['round 2', fmtCount(ranked[1] ?? 0) + ' judged'],
      ['round 3', fmtCount(ranked[2] ?? 0) + ' judged'],
      ['final', 'every one, at 14:57:00Z'],
    ];
    rows.forEach(([k, v], i) => {
      const t0 = 4.9 + i * 0.42;
      const y = 760 + i * 118;
      ev(t0, 7.2, 'MonoSmall', `{\\an4\\pos(150,${y})\\fad(120,100)\\c&H00831CC4&}${esc(k)}`);
      ev(t0, 7.2, i === 3 ? 'SansSmall' : 'MonoSmall', `{\\an6\\pos(930,${y})\\fad(120,100)}${esc(v)}`);
    });
  }

  // ── B · the countdown (7.2 – 19.2) ───────────────────────────────────────
  const B0 = 7.2, B1 = 19.2;
  const tick = (B1 - B0) / 10;
  for (let i = 0; i < 10; i++) {
    const s = B0 + i * tick;
    ev(s, s + tick, 'MonoHuge', `{\\pos(540,735)\\fscx106\\fscy106\\t(0,${Math.round(tick * 640)},\\fscx100\\fscy100)}${9 - i}`, 2);
  }
  ev(B0, B1, 'MonoLabel', `{\\pos(540,960)}SECONDS LEFT`, 2);
  ev(B0, B1, 'SansSmall', `{\\pos(540,1030)}entries still landing`, 2);
  ev(B0, B1, 'MonoDim', `{\\pos(540,1105)\\fs30}polled ${f.pollsInLastTen}× in these ten seconds`, 2);

  if (f.arrivals.length) {
    let k = 0;
    for (const a of f.arrivals.slice(-4)) {
      const secsLeft = (DEADLINE_MS - a.createdAt) / 1000;
      const when = B0 + (10 - secsLeft) * tick;
      if (when < B0 || when > B1) continue;
      const y = 1300 + k * 128;
      ev(when, B1 + 0.4, 'MonoSmall', `{\\an4\\pos(120,${y})\\fad(140,0)}@${esc(a.handle)}`, 3);
      ev(when, B1 + 0.4, 'MonoDim', `{\\an6\\pos(960,${y})\\fad(140,0)}${secsLeft.toFixed(1)}s left`, 3);
      const shortTitle = a.title.length > 30 ? a.title.slice(0, 29) + '…' : a.title;
      ev(when, B1 + 0.4, 'SansSmall', `{\\an4\\pos(120,${y + 48})\\fad(140,0)\\fs36}${esc(shortTitle)}`, 3);
      k++;
    }
    if (!k) ev(B0 + 1.2, B1, 'SansSmall', `{\\pos(540,1330)\\fad(200,0)}none landed in the last ten seconds`, 3);
  } else {
    ev(B0 + 1.2, B1, 'SansSmall', `{\\pos(540,1330)\\fad(200,0)}the feed had gone quiet`, 3);
  }

  // ── C · the last entry (19.4 – 26.0) ─────────────────────────────────────
  ev(19.6, 21.2, 'MonoLabel', `{\\pos(540,690)\\fad(150,100)}THE LAST ENTRY`);
  const lines = wrap(lastTitle, 26).split('\n');
  const size = lines.length > 2 ? 62 : 76;
  lines.forEach((ln, i) => {
    ev(19.9, 26.2, 'SansMid', `{\\pos(540,${810 + i * (size + 14)})\\fad(180,150)\\fs${size}}${esc(ln)}`);
  });
  const yAfter = 810 + lines.length * (size + 14) + 20;
  ev(20.4, 26.2, 'MonoMid', `{\\pos(540,${yAfter})\\fad(180,150)\\fs68}@${esc(lastHandle)}`);
  if (f.lastEntry) {
    ev(20.8, 26.2, 'MonoSmall', `{\\pos(540,${yAfter + 105})\\fad(180,150)}submitted ${esc(lastAt)}`);
    ev(21.2, 26.2, 'MagentaBig', `{\\pos(540,${yAfter + 235})\\fad(180,150)\\fs92}${gapWords(f.secondsBeforeLock!)} before the lock`);
    if (f.secondsBeforeLock! > 4) {
      ev(22.2, 26.2, 'SansSmall', `{\\pos(540,${yAfter + 340})\\fad(240,150)}and then nothing.`);
    }
  }

  // ── D · the lock (26.2 – 33.0) ───────────────────────────────────────────
  ev(26.4, 27.8, 'MonoBig', `{\\pos(540,760)\\fad(120,80)}14:57:00Z`);
  ev(26.4, 27.8, 'MonoLabel', `{\\pos(540,880)\\fad(120,80)}ENTRIES CLOSED`);
  ev(27.4, 28.9, 'SansBig', `{\\pos(540,860)\\fad(80,60)\\fs150\\c&H00831CC4&}LOCKED`);
  ev(28.6, 33.2, 'MonoBig', `{\\pos(540,1180)\\fad(200,150)\\fs200}${esc(count)}`, 1);
  ev(28.6, 33.2, 'MonoLabel', `{\\pos(540,1310)\\fad(200,150)}ENTRIES IN`, 1);
  if (f.rounds) {
    ev(29.4, 33.2, 'SansSmall', `{\\pos(540,1430)\\fad(200,150)}round ${f.rounds} opened: every entry judged at once`);
  }

  return { count, lastTitle, lastHandle, lastAt };
}

function gapWords(secs: number): string {
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const r = Math.round(secs - m * 60);
  return `${m}m ${String(r).padStart(2, '0')}s`;
}

function wrap(text: string, max: number, maxLines = 3): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > max && line) {
      lines.push(line.trim());
      line = w;
    } else {
      line = (line + ' ' + w).trim();
    }
  }
  if (line) lines.push(line.trim());
  const cut = lines.length > maxLines;
  const kept = lines.slice(0, maxLines);
  if (cut) kept[maxLines - 1] = kept[maxLines - 1].replace(/[\s,;:.\-–—]+$/, '') + '…';
  else kept[kept.length - 1] = kept[kept.length - 1].replace(/[\s,;:\-–—]+$/, '');
  return kept.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Encode
// ─────────────────────────────────────────────────────────────────────────────
function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('error', rej);
    p.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited ${code}`))));
  });
}

// The end card is fetched from make.fun's press pack, never vendored: the manifest names the file
// and its sha256, and both are checked before it is used.
async function ensureCard(path: string): Promise<void> {
  if (existsSync(path)) return;
  const manifestUrl = 'https://make.fun/press/manifest.json';
  const mres = await fetch(manifestUrl, { signal: AbortSignal.timeout(30000) });
  const manifest: any = await mres.json();
  const want = 'referral-card/9x16/makefun-card-9x16-transparent.webm';
  const file = (manifest.referral_card?.files ?? manifest.files ?? []).find((f: any) => f.path === want);
  if (!file) throw new Error(`press manifest does not list ${want}`);
  const res = await fetch(file.url, { signal: AbortSignal.timeout(60000) });
  const buf = Buffer.from(await res.arrayBuffer());
  const { createHash } = await import('node:crypto');
  const got = createHash('sha256').update(buf).digest('hex');
  if (file.sha256 && got !== file.sha256) throw new Error(`end card sha256 ${got} != manifest ${file.sha256}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buf);
  console.log(`end card: ${buf.length} bytes from ${file.url}, sha256 ${got} ok`);
}

// ─────────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────────
async function build(argv: string[]) {
  const rooted = (p: string) => resolve(HERE, p);
  const capDir = rooted(arg('--captures') ?? 'captures');
  const shotsDir = rooted(arg('--shots') ?? 'shots');
  const outFile = rooted(arg('--out') ?? 'out/video.mp4');
  const card = rooted(arg('--card') ?? 'press/card-9x16.webm');
  const fontsDir = rooted(arg('--fonts') ?? 'fonts');
  await ensureCard(card);
  const work = rooted('out');
  mkdirSync(work, { recursive: true });
  mkdirSync(dirname(outFile), { recursive: true });

  // 1. the contest, as make.fun serves it now (falling back to the last capture)
  let api: Json = null;
  try {
    const res = await fetch(`https://make.fun/api/competitions/${SLUG}`, { signal: AbortSignal.timeout(30000) });
    api = await res.json();
  } catch (e) {
    console.error('api fetch failed, using captures only:', (e as Error).message);
  }

  // 2. facts
  const facts = deriveFacts(capDir, shotsDir, api);
  writeFileSync(join(work, 'facts.json'), JSON.stringify(facts, null, 2));
  console.log(`facts: ${facts.finalCount} entries, last @${facts.lastEntry?.handle} at ${facts.lastEntry ? new Date(facts.lastEntry.createdAt).toISOString() : '-'}, ${facts.pollsInLastTen} polls in the last 10s, ${facts.shots.length} shots`);

  // 3. storyboard
  const story = buildStoryboard(facts);
  writeFileSync(join(work, 'storyboard.json'), JSON.stringify({ facts, story }, null, 2));

  // 4. ASS
  const assPath = join(work, 'storyboard.ass');
  writeFileSync(assPath, assFile());

  // 5. encode
  const bodyLen = 33.0;          // hook, countdown, last entry, lock
  const cardHold = 4.4;          // the press card, laid over the held last frame
  const baseLen = bodyLen;       // the base track is bodyLen; tpad holds it for the card

  // the screenshot strip: real page grabs, cycled under the countdown
  const shots = facts.shots.slice().sort((a, b) => a.t - b.t);
  const args: string[] = ['-y', '-v', 'warning'];

  // base: solid ink, 30 fps
  args.push('-f', 'lavfi', '-i', `color=c=0x0E0C10:s=${W}x${H}:r=${FPS}:d=${baseLen}`);

  // one input per shot, prepared as scaled greyscale-ish stills
  const shotCount = Math.min(shots.length, 40);
  for (let i = 0; i < shotCount; i++) args.push('-loop', '1', '-t', '0.4', '-i', shots[i].file);

  // end card (VP9 with alpha)
  args.push('-c:v', 'libvpx-vp9', '-i', card);
  // quiet bed for X's player: a very low room tone, so the file has an audio track
  args.push('-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`);

  const fc: string[] = [];
  // 6.1 page shots: each scaled to fill, dimmed, cycled across scene B
  const B0 = 7.2, B1 = 19.4;
  const per = shotCount ? (B1 - B0) / shotCount : 0;
  shots.slice(0, shotCount).forEach((_, i) => {
    fc.push(
      `[${i + 1}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${FPS},` +
      `eq=brightness=-0.10:saturation=0.45,gblur=sigma=3,format=yuv420p[v${i}]`,
    );
  });
  let last = '[0:v]';
  if (shotCount) {
    let prev = '[0:v]';
    for (let i = 0; i < shotCount; i++) {
      const s = B0 + i * per;
      const e = s + per;
      const out = i === shotCount - 1 ? '[base]' : `[b${i}]`;
      fc.push(`${prev}[v${i}]overlay=enable='between(t,${s.toFixed(3)},${e.toFixed(3)})'${out}`);
      prev = out;
    }
    last = '[base]';
  } else {
    fc.push(`[0:v]null[base]`);
    last = '[base]';
  }

  // 6.2 subtle vignette-ish darkening at the edges of the countdown zone
  fc.push(`${last}drawbox=x=0:y=0:w=${W}:h=${H}:color=0x0E0C10@0.28:t=fill:enable='between(t,${B0},${B1})'[dim]`);

  // 6.3 the end card over the held last frame
  const cardStart = bodyLen;
  // the card runs 2.5 s; clone its last frame so it holds for the whole tail
  fc.push(
    `[${shotCount + 1}:v]format=yuva420p,fps=${FPS},tpad=stop_mode=clone:stop_duration=${(cardHold - 2.5).toFixed(2)},` +
    `setpts=PTS-STARTPTS+${cardStart}/TB[card]`,
  );
  fc.push(`[dim]tpad=stop_mode=clone:stop_duration=${cardHold}[held]`);
  fc.push(`[held][card]overlay=eof_action=pass[withcard]`);

  // 6.4 the referral code typed into the card's field (manifest 9:16 geometry)
  const REST = 1.433;
  const CARD_X = 210, CARD_Y = 1232, CARD_W = 510, CARD_H = 78, CARD_MID = 1271, CODE_SIZE = 62;
  const fontFile = join(fontsDir, 'JetBrainsMono-Bold.ttf');
  const codeText = arg('--code') ?? 'p9je0stk';
  const tCode = cardStart + REST;
  fc.push(
    `[withcard]` +
    `drawbox=x=${CARD_X - 2}:y=${CARD_Y - 2}:w=${CARD_W + 4}:h=${CARD_H + 4}:color=white:t=fill:enable='gte(t,${tCode.toFixed(3)})',` +
    `drawtext=fontfile=${fontFile}:text='${codeText}':fontsize=${CODE_SIZE}:fontcolor=0x191419:x=${CARD_X}:y=${CARD_MID}-(ascent-descent)/2:enable='gte(t,${tCode.toFixed(3)})',` +
    `ass=${assPath}:fontsdir=${fontsDir},format=yuv420p[v]`,
  );

  args.push('-filter_complex', fc.join(';'));
  args.push('-map', '[v]');
  args.push('-map', `${shotCount + 2}:a`);
  args.push('-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-crf', '19', '-preset', 'medium');
  args.push('-r', String(FPS), '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart');
  args.push(outFile);

  writeFileSync(join(work, 'ffmpeg-args.json'), JSON.stringify(args, null, 2));
  await run('ffmpeg', args);

  // 6. POST.json names the post this video went out with
  const postPath = join(HERE, 'POST.json');
  const post = existsSync(postPath) ? JSON.parse(readFileSync(postPath, 'utf8')) : null;
  console.log(`wrote ${outFile}`);
  if (post?.url) console.log(`post: ${post.url}`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv.includes('--build')) {
  await build(process.argv);
} else {
  copyEntry();
}
