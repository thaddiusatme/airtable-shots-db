---
name: apify-harvest
description: Run a bounded YouTube channel sweep into Airtable via the Apify normalizer, and verify the writes actually landed. Use when asked to harvest, sweep, capture, or backfill transcripts for a channel — "harvest @SomeChannel", "sweep the last N videos", "capture new videos from that channel into Airtable", "backfill transcripts". Also use when a harvest run reported errors and needs diagnosing. Replaces the retired harvest-playlist / verify-panel / youtube-panel-triage skills (the browser-automation capture line is dead — see docs/archive/FINDINGS-youtube-automation.md §1).
---

# Harvest a YouTube channel into Airtable

Runs `normalizer/apify-harvest.js` (Apify `streamers/youtube-scraper` → Airtable Videos). Proven end
to end 2026-07-29, extended to metrics + batch sweeps 2026-07-30; verification tables are in
`docs/NORMALIZER-MANIFEST.md`.

**Costs real money** — pay-per-event, roughly $0.004/video, and **a `--dry-run` still runs the actor**,
so it costs the same as a real run. Dry-run is for checking the payload, not for saving money.

## Run it

One channel:

```bash
cd normalizer && npm test && node apify-harvest.js \
  --channel-url https://www.youtube.com/@SomeChannel \
  --max-results 5 --oldest-post-date 2026-07-01 --dry-run
```

Every channel with `Harvest?` ticked in Airtable (uses each row's `Source URL`):

```bash
cd normalizer && node apify-harvest.js --from-airtable --max-results 5 --oldest-post-date "30 days"
```

Specific videos, not a whole channel (e.g. for `harvest-after-sort`, or any time a playlist is
`unlisted` — see below):

```bash
cd normalizer && node apify-harvest.js \
  --video-urls "https://www.youtube.com/watch?v=ID1,https://www.youtube.com/watch?v=ID2" \
  --max-results 2 --oldest-post-date 2026-01-01 --dry-run
```

Drop `--dry-run` only after the printed payload looks right. `--save-raw <path>` dumps the raw
dataset — use it whenever the output shape matters (in batch mode it writes one file per channel).

`--max-results` and `--oldest-post-date` are **mandatory by design** in every mode, dry-run or not.
Do not add a bypass, and be especially wary of loosening them for `--from-airtable` — batch
multiplies the cost by the number of ticked channels. `oldestPostDate` is verified honored
(negative control 2026-07-29) and accepts relative values like `"7 days"`. For `--video-urls`,
`--max-results` must be **at least** the number of URLs given — the CLI refuses a lower value, since
here it would silently drop one of the exact videos named rather than just bound cost.

**There is also `--playlist-url`, but it cannot read `unlisted` playlists** — confirmed live
2026-08-06, `NO_VIDEOS` against real unlisted playlists while an identical call against a public
playlist worked. If the playlist isn't public, use `--video-urls` with the individual video URLs
instead. Full writeup: `docs/NORMALIZER-MANIFEST.md`.

## WoW videos go to the Loremaster base

For World of Warcraft videos, or anything meant for threads-lab / @loremasterofazeroth, add
`--target wow`. Without it the videos land in the AIHS base.

```bash
cd normalizer && node apify-harvest.js --target wow \
  --video-urls "https://www.youtube.com/watch?v=ID1,https://www.youtube.com/watch?v=ID2" \
  --max-results 2 --oldest-post-date 2015-01-01
```

**From the WoW Intake playlist** ("capture the new WoW videos"), use the playlist tool instead of links:

1. `cd maintenance && node wow-capture.js`. This preview is free and changes nothing.
2. Show Thaddius the new videos and the cost, and wait for a yes.
3. Run the `--apply` command the preview printed. It refuses if the playlist changed since; preview again.

For either route:

- Check the `[target]` line says `wow -> base appekAzw6I0yzpZBh`.
- Verify in that base: Videos `tblPuJV5FAC03NdFG`, Channels `tbl1KPCyZBwxK8Bhc`. It has no `Transcript
  Source`, likes, comments, hashtags or capture date, so they are not sent. Don't quote its `View Count`
  as current.
- `Track` options there are `Lore & story`, `Leveling & guides`, `News & patches`, `Humor & community`
  and `Personal`. Still never guess it.
- Triage is by hand: Thaddius sets `Triage Status` to `Kept` or `Dropped`. Never set it for them.
- `npm run audit`, `playlist-drain` and `maintenance` only cover the AIHS base.
- Then, in threads-lab, `carousel-handoff` plans a carousel from the kept videos. Don't use
  `video-digest` or `transcript-teardown` on WoW videos: they are written for AIHS.

**To add a channel to the sweep, tick `Harvest?` and set `Source URL` in Airtable — never edit a
list in the repo.** That is the whole point of the config living in the base.

## Non-negotiables

1. **Never trust the summary — verify by querying.** `created: 2, errors: 0` is not proof. Query
   Videos by `Video ID` and confirm one record each, plus `Triage Status`, `Intake Source`,
   `Transcript Source`, the `Channel` link, and that `Transcript (Timestamped)` parses as JSON.
   Invariant 4 exists because a misread status flag caused a duplicate record on 2026-07-26.
2. **Check Channels didn't fork.** After a run, confirm the channel has exactly **one** row and that
   its `Channel Handle` is `@handle` form. A `UC...`-keyed row means the channel-key logic regressed
   — that bug creates a blank-`Track` orphan and every swept video links to it, invisible in the
   working view. It fails by *succeeding*, so only an explicit check catches it.
3. **A new Channel has blank `Track`.** The CLI warns loudly. Set it by hand — `AIHS`,
   `Tooling-watch`, or `Personal`. **Never guess it**, and never infer it from the channel name.
4. **Never touch `Triage Status` on an existing record.** The CLI already enforces this
   structurally; don't "fix" it by adding the field to `updateFields`. Expect a `Declined` video to
   silently gain a fresh transcript on a re-sweep — that's correct, and worth a human glance.
5. **Adding a new `Transcript Source` value needs an Airtable UI edit.** The API cannot add
   singleSelect choices, and a mismatched value 422s the *entire* record. A dry-run cannot catch it
   — it performs no writes. Same for a brand-new field: it must exist in the base *before* anything
   writes to it. And never put an actor-supplied value (a hashtag, a category) into a select — we
   control our provenance slugs, we do not control what YouTube returns.
6. **Never touch `Track` on an existing Channel.** `upsertChannel` PATCHes stats onto existing rows
   now; `Track` is human-owned routing, the Channels analogue of `Triage Status`. Clobbering it
   drops the channel out of the working view *without erroring*.
7. **Metrics are a snapshot, not history.** A re-sweep overwrites `View Count` and friends in place
   and re-stamps `Metrics Captured At`. Quote a metric with its capture date, or not at all.

## When a run reports errors

Per-item failures are isolated: the run continues and exits non-zero. Read the `[error]` lines.

- **`N records share Video ID '...'`** — a duplicate breaks upsert-by-key. Don't delete anything
  blindly: pull both records and compare, because they may hold *different* data. The 2026-07-29
  case had identical transcripts but disjoint links (25 Shots on one, the Channel link on the
  other), so it was merged and the loser parked as `<id>-DUP`, not deleted.
- **`INVALID_MULTIPLE_CHOICE_OPTIONS`** — a singleSelect value isn't an existing option. Add the
  choice in the UI; do not reach for `typecast`, which silently invents options on a typo.
- **429 / rate limit** — there is no retry/backoff (deliberate, documented non-goal). Airtable caps
  at 5 req/s. Re-run; the upsert is idempotent, so it will update rather than duplicate.
- **Queue ceiling refusal** — working as intended. The bottleneck is the human review gate, not
  capture. The ceiling counts *untriaged* videos (`Queued` with a blank `Triaged At`), so the fix is
  to triage them in `aihs-refinery` (`triage.js` or the Capture page, then `triage-confirm.js
  --apply`), not to raise `--queue-ceiling`. Videos already kept at triage do not count. In `--from-airtable` mode the
  ceiling is re-checked before *each* channel, so a batch can stop partway; it names the unswept
  channels and exits 1. Re-running after triaging picks them up — the upsert is
  idempotent, so already-swept channels just report `updated`.
- **`Harvest? is ticked but Source URL is blank`** — a config mistake, not a failure. The run skips
  that channel and continues. Fill in `Source URL` (the `@handle` page form).

## Don't

- Don't propose direct HTTP `timedtext` fetching or the YouTube Data API. Both are permanently
  closed; `FINDINGS-youtube-automation.md` §1 records this being re-proposed twice already.
- Don't develop the Chrome extension further. It's a frozen fallback for one-off manual captures.
- Don't widen a failing fixture assertion to make it pass. `__fixtures__/channel-item.json` and the
  SRT tests are the early-warning system for actor output drift — re-verify against a fresh
  `--save-raw` capture first.
