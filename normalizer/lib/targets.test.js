const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { resolveTarget, fitToTarget } = require('./targets');
const { buildVideoFields } = require('./transform');
const { parseArgs, validateArgs, sweepChannel } = require('../apify-harvest');

const item = [].concat(
  JSON.parse(fs.readFileSync(path.join(__dirname, '__fixtures__', 'channel-item.json'), 'utf8'))
)[0];
const LOREMASTER_BASE = 'appekAzw6I0yzpZBh';
const AIHS_BASE = 'appWSbpJAxjCyLfrZ';

// Every field in the Loremaster base, read from Airtable 2027-01-01. One unknown
// field 422s the whole record (invariant 8), and a dry run cannot catch it.
const LOREMASTER_VIDEOS = ['Video Title', 'Video URL', 'Video ID', 'Platform', 'Transcript (Full)',
  'Transcript (Timestamped)', 'Triage Status', 'Intake Source', 'Treatment', 'Published At',
  'View Count', 'Duration', 'Description', 'Triaged At', 'Notes', 'Channel', 'Ideas'];
const LOREMASTER_CHANNELS = ['Channel Name', 'Channel URL', 'Platform', 'Channel Handle', 'Track',
  'Harvest?', 'Source URL', 'Subscribers', 'Last harvested', 'Notes', 'Videos'];

test('the default target is AIHS, using AIRTABLE_BASE_ID from the environment', () => {
  assert.equal(parseArgs([]).target, 'aihs');
  assert.equal(resolveTarget('aihs', { AIRTABLE_BASE_ID: AIHS_BASE }).baseId, AIHS_BASE);
  assert.throws(() => resolveTarget('aihs', {}), /AIRTABLE_BASE_ID/);
});

test('--target wow is pinned to the Loremaster base whatever .env says', () => {
  assert.equal(parseArgs(['--target', 'wow']).target, 'wow');
  assert.equal(resolveTarget('wow', { AIRTABLE_BASE_ID: AIHS_BASE }).baseId, LOREMASTER_BASE);
});

test('an unknown or missing target is refused, never defaulted to AIHS', () => {
  const rest = ['--video-urls', 'u', '--max-results', '1', '--oldest-post-date', '2026-01-01'];
  assert.throws(() => validateArgs(parseArgs([...rest, '--target', 'wwo'])), /--target must be one of: aihs, wow/);
  assert.throws(() => validateArgs(parseArgs([...rest, '--target'])), /--target must be one of/);
  assert.throws(() => resolveTarget('constructor', {}), /--target must be one of/);
});

test('AIHS payloads pass through unchanged', () => {
  const built = buildVideoFields(item, { capturedAt: '2027-01-01T00:00:00.000Z' });
  const target = resolveTarget('aihs', { AIRTABLE_BASE_ID: AIHS_BASE });
  assert.deepEqual(fitToTarget(built, target), built);
});

test('WoW payloads hold only fields the Loremaster base has', () => {
  const built = buildVideoFields(item, { capturedAt: '2027-01-01T00:00:00.000Z' });
  const fitted = fitToTarget(built, resolveTarget('wow', {}));
  const sent = [...Object.keys(fitted.createOnlyFields), ...Object.keys(fitted.updateFields)];
  assert.deepEqual(sent.filter((f) => !LOREMASTER_VIDEOS.includes(f)), []);
  assert.deepEqual(Object.keys(fitted.channel.stats).filter((f) => !LOREMASTER_CHANNELS.includes(f)), []);
  // What the handoff needs must survive, and human-owned fields stay off updates.
  for (const f of ['Transcript (Full)', 'Transcript (Timestamped)']) assert.ok(fitted.updateFields[f], f);
  assert.equal(fitted.createOnlyFields['Triage Status'], 'Queued');
  for (const f of ['Triage Status', 'Triaged At', 'Treatment', 'Notes']) assert.ok(!(f in fitted.updateFields), f);
});

test('a WoW sweep sends every Airtable request to the Loremaster base, with fitting fields', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = decodeURIComponent(String(url));
    let body;
    if (u.includes('api.apify.com')) body = [item];
    else {
      assert.ok(u.startsWith(`https://api.airtable.com/v0/${LOREMASTER_BASE}/`), u);
      if (options.method === 'POST') {
        writes.push({ u, fields: JSON.parse(options.body).fields });
        body = { id: `rec${writes.length}` };
      } else body = { records: [] };
    }
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };

  const target = resolveTarget('wow', { AIRTABLE_BASE_ID: AIHS_BASE });
  const summary = await sweepChannel({
    apifyToken: 't', airtableKey: 'k', baseId: target.baseId, target,
    channel: { channelName: 'videos', sourceUrls: ['https://www.youtube.com/watch?v=x'] },
    args: { maxResults: 1, oldestPostDate: '2015-01-01', dryRun: false },
    capturedAt: '2027-01-01T00:00:00.000Z',
  });

  assert.equal(summary.errors, 0);
  assert.equal(summary.created, 1);
  const allowed = { Channels: LOREMASTER_CHANNELS, Videos: LOREMASTER_VIDEOS };
  assert.deepEqual(writes.map((w) => w.u.split('/').pop()), ['Channels', 'Videos']);
  for (const w of writes) {
    assert.deepEqual(Object.keys(w.fields).filter((f) => !allowed[w.u.split('/').pop()].includes(f)), []);
  }
});
