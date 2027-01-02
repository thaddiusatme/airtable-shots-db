#!/usr/bin/env node
// WoW playlist -> Loremaster base, read by threads-lab.
//
// Lists the playlist through the YouTube API (Apify cannot read unlisted
// playlists), skips what is already saved, and hands the remaining watch URLs
// to the same bounded harvest business-sweep.js uses, with `--target wow`.
//
// The default is a preview: free, read-only. --apply costs Apify money, so it
// also needs the exact video list that was approved. Nothing is ever removed
// from the playlist; saved videos are simply skipped next time.

const fs = require('node:fs');
const path = require('node:path');

const { acquireLock, releaseLock } = require('./lock');
const { readLedger } = require('./ledger');
const {
  DEFAULT_COST_CAP,
  DEFAULT_OLDEST_POST_DATE,
  DEFAULT_PER_BATCH_CAP,
  DEFAULT_QUEUE_CEILING,
  assertHarvestMatches,
  boundedHarvest,
  inventoryBusinessPlaylists,
  oldestSavedFirst,
  watchUrl,
} = require('./business-sweep');
const { listPlaylistItems } = require('../playlist-drain/playlist-manager');
const { sweepChannel } = require('../normalizer/apify-harvest');
const { countUntriaged, findVideoByVideoId, listSavedVideoIds } = require('../normalizer/lib/airtable-client');
const { resolveTarget } = require('../normalizer/lib/targets');

const CONFIG_PATH = path.join(__dirname, 'wow-playlist.json');
const LOCK_PATH = path.join(__dirname, 'state', 'wow.lock');
const LEDGER_PATH = path.join(__dirname, 'state', 'wow-ledger.jsonl');
const COST_PER_VIDEO = 0.004; // Apify free tier, USD. See CLAUDE.md.

// --playlist wins over the config file. Accepts a playlist link or a bare ID.
function resolvePlaylistId(override, config) {
  const value = override || config.playlistId;
  if (!value) throw new Error('No WoW playlist is set. Put its ID in maintenance/wow-playlist.json, or pass --playlist <link or ID>.');
  const id = /^https?:/.test(value) ? new URL(value).searchParams.get('list') : value;
  if (!/^PL[\w-]+$/.test(id || '')) throw new Error(`"${value}" is not a playlist link or ID.`);
  return id;
}

// Videos an earlier run paid for that never reached the base with a transcript.
// Without this they would be bought again on every run. A batch that failed as
// a whole (status "error") says nothing about its videos, so it is not counted.
function failedVideoIds(ledger) {
  const failed = new Set();
  for (const event of ledger) {
    if (event.type !== 'result' || event.status === 'error') continue;
    const verified = new Set(event.verified);
    for (const id of event.requested || []) {
      if (verified.has(id)) failed.delete(id);
      else failed.add(id);
    }
  }
  return failed;
}

async function runWowCapture({
  youtube,
  playlistId,
  apifyToken,
  airtableKey,
  apply = false,
  expectHarvest,
  retryFailed = false,
  queueCeiling = DEFAULT_QUEUE_CEILING,
  costCap = DEFAULT_COST_CAP,
  lockPath = LOCK_PATH,
  ledgerPath = LEDGER_PATH,
  now = () => Date.now(),
  target = resolveTarget('wow', {}),
  listPlaylistItemsFn = listPlaylistItems,
  findVideo = (videoId) => findVideoByVideoId(airtableKey, target.baseId, videoId),
  listSavedFn = () => listSavedVideoIds(airtableKey, target.baseId),
  countUntriagedFn = () => countUntriaged(airtableKey, target.baseId),
  sweepChannelFn = sweepChannel,
}) {
  if (apply && !expectHarvest) throw new Error('--apply needs --expect-harvest, the approved list of videos.');
  acquireLock(lockPath, { now: now() });
  try {
    const inventory = await inventoryBusinessPlaylists({
      businessYoutube: youtube,
      config: { playlists: [{ name: 'WoW', destinationPlaylistId: playlistId }] },
      listPlaylistItemsFn,
    });
    const saved = await listSavedFn();
    const unsaved = inventory.uniqueVideoIds.filter((id) => !saved.has(id));
    const failed = retryFailed ? new Set() : failedVideoIds(readLedger(ledgerPath));
    const needsHarvest = oldestSavedFirst(unsaved.filter((id) => !failed.has(id)), inventory.byVideoId);

    const report = {
      playlistId,
      baseId: target.baseId,
      inPlaylist: inventory.uniqueVideoIds.length,
      alreadySaved: inventory.uniqueVideoIds.length - unsaved.length,
      needsHarvest,
      failedBefore: unsaved.filter((id) => failed.has(id)),
      unavailable: inventory.perPlaylist[0].unavailable,
      untriaged: await countUntriagedFn(),
      queueCeiling,
      captured: [],
      harvest: null,
    };
    if (!apply) return report;

    assertHarvestMatches(needsHarvest, expectHarvest);
    report.harvest = await boundedHarvest({
      needsHarvest,
      apifyToken,
      airtableKey,
      baseId: target.baseId,
      queueCeiling,
      perBatchCap: DEFAULT_PER_BATCH_CAP,
      costCap,
      oldestPostDate: DEFAULT_OLDEST_POST_DATE,
      countUntriagedFn,
      sweepChannelFn: (options) => sweepChannelFn({ ...options, target }),
      findVideo,
      ledgerPath,
      now,
    });
    report.captured = report.harvest.batches.flatMap((batch) => batch.verified || []);
    return report;
  } finally {
    releaseLock(lockPath);
  }
}

function printReport(report) {
  console.log(`WoW playlist ${report.playlistId} -> base ${report.baseId}`);
  console.log(`In playlist: ${report.inPlaylist}. Already saved: ${report.alreadySaved}. New: ${report.needsHarvest.length}. Unavailable: ${report.unavailable}.`);
  console.log(`Waiting for triage: ${report.untriaged} (capture stops at ${report.queueCeiling}).`);
  if (report.failedBefore.length) {
    console.log(`Skipped, an earlier run got no transcript (--retry-failed pays again): ${report.failedBefore.join(', ')}`);
  }
  if (report.harvest) {
    console.log(`Captured with a transcript: ${report.captured.length} of ${report.harvest.totalRequested} requested. ${report.captured.join(', ')}`);
    if (report.harvest.stoppedReason) console.log(`Stopped: ${report.harvest.stoppedReason}`);
    return;
  }
  for (const id of report.needsHarvest) console.log(`  ${watchUrl(id)}`);
  console.log('\nPreview only. Nothing was bought or saved.');
  if (report.needsHarvest.length) {
    console.log(`Capturing all ${report.needsHarvest.length} would cost about $${(report.needsHarvest.length * COST_PER_VIDEO).toFixed(3)}. Once approved:`);
    console.log(`  node wow-capture.js --apply --expect-harvest=${report.needsHarvest.join(',')}`);
  }
}

const USAGE = `Usage: node wow-capture.js [--playlist <link or ID>] [--retry-failed]
       node wow-capture.js --apply --expect-harvest=<id,id,...> [--cost-cap N] [--queue-ceiling N]

Without --apply: a free preview of which playlist videos are not in the Loremaster base yet.
With --apply: captures them (Apify, about $${COST_PER_VIDEO} each). --expect-harvest must be exactly the
approved list, or nothing runs. The playlist is set in wow-playlist.json.`;

function parseArgs(argv) {
  const args = { apply: false, retryFailed: false, queueCeiling: DEFAULT_QUEUE_CEILING, costCap: DEFAULT_COST_CAP, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const eq = argv[i].indexOf('=');
    const flag = eq > 0 ? argv[i].slice(0, eq) : argv[i];
    const value = () => {
      const v = eq > 0 ? argv[i].slice(eq + 1) : argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    const count = () => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive whole number`);
      return n;
    };
    if (flag === '--apply') args.apply = true;
    else if (flag === '--retry-failed') args.retryFailed = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--playlist') args.playlist = value();
    else if (flag === '--expect-harvest') args.expectHarvest = value().split(',').map((id) => id.trim()).filter(Boolean);
    else if (flag === '--cost-cap') args.costCap = count();
    else if (flag === '--queue-ceiling') args.queueCeiling = count();
    else throw new Error(`Unknown argument: ${flag}\n\n${USAGE}`);
  }
  if (args.apply && !args.expectHarvest) throw new Error('--apply needs --expect-harvest, the approved list of videos. Run without --apply to see it.');
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) return console.log(USAGE);
  const playlistId = resolvePlaylistId(args.playlist, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));

  const { loadEnvironment, requireEnvironment, createYoutubeClient } = require('../playlist-drain/runtime');
  const env = loadEnvironment();
  requireEnvironment(env, args.apply ? ['AIRTABLE_API_KEY', 'APIFY_TOKEN'] : ['AIRTABLE_API_KEY']);

  const report = await runWowCapture({
    ...args,
    // Only ever used to list items. An unlisted playlist is readable by ID
    // from any signed-in channel, so no Loremaster sign-in is needed.
    youtube: createYoutubeClient(env, 'GOOGLE_REFRESH_TOKEN'),
    playlistId,
    apifyToken: env.APIFY_TOKEN,
    airtableKey: env.AIRTABLE_API_KEY,
  });
  printReport(report);
  if (report.harvest && report.captured.length < report.needsHarvest.length) process.exitCode = 2;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`WoW capture failed: ${error.message || error}`);
    process.exitCode = 1;
  });
}

module.exports = { failedVideoIds, parseArgs, resolvePlaylistId, runWowCapture };
