const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, resolvePlaylistId, runWowCapture } = require('./wow-capture');
const { appendEvent, writeIntent, writeResult } = require('./ledger');

const transcript = { fields: { 'Transcript (Full)': 'words' } };

function setup(t, { videoIds, saved = {}, untriaged = 0, sweep } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wow-capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = { ...saved };
  const calls = [];
  const sweepChannelFn = async (options) => {
    calls.push(options);
    const ids = options.channel.sourceUrls.map((url) => url.split('v=')[1]);
    if (sweep) return sweep(ids, base);
    for (const id of ids) base[id] = transcript;
    return { returnedVideoIds: ids, processedVideoIds: ids, errors: 0 };
  };
  const options = {
    playlistId: 'PLwow',
    ledgerPath: path.join(dir, 'ledger.jsonl'),
    lockPath: path.join(dir, 'run.lock'),
    listPlaylistItemsFn: async (_client, playlistId) => {
      assert.equal(playlistId, 'PLwow');
      return {
        items: videoIds.map((videoId, position) => ({ videoId, position, addedAt: `2027-01-0${position + 1}T00:00:00Z` })),
        unavailable: [],
      };
    },
    findVideo: async (id) => base[id] || null,
    listSavedFn: async () => new Set(Object.keys(base).filter((id) => base[id].fields['Transcript (Full)'])),
    countUntriagedFn: async () => untriaged,
    sweepChannelFn,
  };
  return { options, calls };
}

test('the playlist is a setting: config ID, or --playlist as a link or ID', () => {
  assert.equal(resolvePlaylistId(undefined, { playlistId: 'PLabc_12-3' }), 'PLabc_12-3');
  assert.equal(resolvePlaylistId('https://www.youtube.com/playlist?list=PLabc&si=x', { playlistId: 'PLother' }), 'PLabc');
  assert.equal(resolvePlaylistId('PLabc', { playlistId: null }), 'PLabc');
  assert.throws(() => resolvePlaylistId(undefined, { playlistId: null }), /No WoW playlist is set/);
  assert.throws(() => resolvePlaylistId('https://www.youtube.com/watch?v=abc', {}), /not a playlist/);
  assert.throws(() => resolvePlaylistId('WL', {}), /not a playlist/);
});

test('--apply is refused without the approved list of videos', () => {
  assert.throws(() => parseArgs(['--apply']), /--expect-harvest/);
  assert.deepEqual(parseArgs(['--apply', '--expect-harvest', 'a,b']).expectHarvest, ['a', 'b']);
  assert.equal(parseArgs([]).apply, false);
  assert.throws(() => parseArgs(['--cost-cap', 'x']), /--cost-cap/);
});

test('a preview lists only unsaved videos and never calls the paid step', async (t) => {
  const { options, calls } = setup(t, { videoIds: ['a', 'b', 'a', 'c'], saved: { b: transcript } });
  const report = await runWowCapture(options);
  assert.deepEqual(report.needsHarvest, ['a', 'c']);
  assert.equal(report.alreadySaved, 1);
  assert.equal(calls.length, 0);
});

test('apply captures into the Loremaster base with the WoW field list', async (t) => {
  const { options, calls } = setup(t, { videoIds: ['a', 'b'], saved: { a: transcript } });
  const report = await runWowCapture({ ...options, apply: true, expectHarvest: ['b'] });
  assert.deepEqual(report.captured, ['b']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].baseId, 'appekAzw6I0yzpZBh');
  assert.equal(calls[0].target.name, 'wow');
  assert.deepEqual(calls[0].channel.sourceUrls, ['https://www.youtube.com/watch?v=b']);
  assert.equal(calls[0].args.maxResults, 1);
});

test('a playlist that changed since approval stops before any paid call', async (t) => {
  const { options, calls } = setup(t, { videoIds: ['a', 'b'] });
  await assert.rejects(runWowCapture({ ...options, apply: true, expectHarvest: ['a'] }), /changed since it was approved/);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(options.lockPath), false);
});

test('a full review queue stops capture before any paid call', async (t) => {
  const { options, calls } = setup(t, { videoIds: ['a'], untriaged: 30 });
  const report = await runWowCapture({ ...options, apply: true, expectHarvest: ['a'] });
  assert.match(report.harvest.stoppedReason, /queue ceiling/);
  assert.equal(calls.length, 0);
});

test('a video that came back without a transcript is not paid for again, unless asked', async (t) => {
  const { options, calls } = setup(t, {
    videoIds: ['a', 'b'],
    sweep: (ids, base) => {
      for (const id of ids) base[id] = id === 'a' ? { fields: {} } : transcript;
      return { returnedVideoIds: ids, processedVideoIds: ids, errors: 0 };
    },
  });
  await runWowCapture({ ...options, apply: true, expectHarvest: ['a', 'b'] });
  assert.equal(calls.length, 1);
  const again = await runWowCapture(options);
  assert.deepEqual(again.needsHarvest, []);
  assert.deepEqual(again.failedBefore, ['a']);
  assert.deepEqual((await runWowCapture({ ...options, retryFailed: true })).needsHarvest, ['a']);
});

test('a run that crashed or errored as a whole does not mark its videos as failed', async (t) => {
  const { options } = setup(t, { videoIds: ['a', 'b'] });
  const id = writeIntent(options.ledgerPath, { step: 'harvest-batch', videoIds: ['a'] });
  writeResult(options.ledgerPath, id, { status: 'error', requested: ['a'], error: 'network' });
  appendEvent(options.ledgerPath, { type: 'intent', id: 'x', step: 'harvest-batch', videoIds: ['b'] });
  const report = await runWowCapture(options);
  assert.deepEqual(report.needsHarvest, ['a', 'b']);
  assert.deepEqual(report.failedBefore, []);
});
