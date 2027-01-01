// Where a harvest is written. One entry per destination base.
//
// A target must be named explicitly (--target wow). Never switch bases by
// editing AIRTABLE_BASE_ID: audit.js, playlist-drain and maintenance read it
// too, and would silently follow the harvest into the wrong base.

const TARGETS = {
  // The AIHS base. `fields: null` means every field transform.js builds exists.
  aihs: {
    name: 'aihs',
    baseId: null,
    fields: null,
    triageHint: 'triage the queue (aihs-refinery: triage.js, then triage-confirm.js --apply)',
  },

  // "Loremaster Content Refinery", read by threads-lab. Its schema is smaller, and
  // one unknown field 422s the whole record (CLAUDE.md invariant 8), so only the
  // fields listed here are sent. Add the field in Airtable before adding it here.
  wow: {
    name: 'wow',
    baseId: 'appekAzw6I0yzpZBh',
    fields: {
      videos: [
        'Video Title', 'Video ID', 'Video URL', 'Platform', 'Triage Status', 'Intake Source',
        'Transcript (Full)', 'Transcript (Timestamped)',
        'Published At', 'View Count', 'Duration', 'Description',
      ],
      channelStats: ['Subscribers'],
    },
    triageHint: 'set Triage Status to Kept or Dropped on the Queued videos in the Loremaster base',
  },
};

const isTarget = (name) => Object.hasOwn(TARGETS, String(name));
const targetError = () => `--target must be one of: ${Object.keys(TARGETS).join(', ')}`;

function resolveTarget(name, env) {
  if (!isTarget(name)) throw new Error(targetError());
  const target = TARGETS[name];
  const baseId = target.baseId || env.AIRTABLE_BASE_ID;
  if (!baseId) throw new Error('AIRTABLE_BASE_ID not set (.env)');
  return { ...target, baseId };
}

function pick(fields, allowed) {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => allowed.includes(name)));
}

// Drop whatever the target base has no field for. No target, or one with no
// field list, leaves the payload untouched.
function fitToTarget(built, target) {
  if (!target?.fields) return built;
  return {
    ...built,
    createOnlyFields: pick(built.createOnlyFields, target.fields.videos),
    updateFields: pick(built.updateFields, target.fields.videos),
    channel: { ...built.channel, stats: pick(built.channel.stats, target.fields.channelStats) },
  };
}

module.exports = { TARGETS, isTarget, targetError, resolveTarget, fitToTarget };
