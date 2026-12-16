# Regenerate the README tour

Run these commands from the repository root with Node.js 22.13 or newer.
Install the dashboard and tour dependencies once and repeat after lockfile
changes.

```sh
npm ci --prefix web
npm ci --prefix scripts/tour
npm run browser --prefix scripts/tour
```

After a UI change, run this command.

```sh
npm run generate --prefix scripts/tour
```

It builds the dashboard, captures it in headless Chromium, and writes
[the animation](../../docs/demo.webp) and [its reduced-motion cover](../../docs/demo-poster.webp).
Open the animation in a browser to check the framing and cursor positions.
Run `npm test --prefix scripts/tour` to check the encoder, loop, duration and cover.
Commit both WebPs if they changed.

## Editing the tour

- [capture.mjs](capture.mjs) visits the real dashboard and measures controls
  for the pointer. Update the locators here if a control moves or gets renamed.
- [timeline.mjs](timeline.mjs) sequences the named shots. Crops and pointer
  positions use CSS pixels. Holds use milliseconds and motion uses 40 ms steps.
- [art.mjs](art.mjs) draws the cover, header, titles and progress track.
  [film.mjs](film.mjs) draws the pointer, transitions and terminal examples.
- [encode.mjs](encode.mjs) writes a looping lossless WebP using only the changed
  pixels in each frame.

## Updating the demo data

[api.json.gz](api.json.gz) contains responses from local databases populated
with `outcrop traffic`, plus the `slatedb_up` lines used in the final scene.
Chromium loads the freshly built UI with these responses, local fonts and fixed
clocks. You can regenerate the tour offline after setup, without a running
Outcrop server or a copy of the databases.

If the UI starts requesting a new endpoint, the capture fails with the missing
request path. To edit the responses, run the following from `scripts/tour`
with gzip and jq installed.

```sh
gzip -dc api.json.gz | jq . > api.json
# Edit api.json, then repack it.
jq -e 'type == "object"' api.json && gzip -n -9c api.json > api.json.gz
```

Keys include the decoded URL path and the exact query string, for example
`/api/dbs/us-east:sessions/wal?limit=2000`. Keep IDs and timestamps consistent
across related responses. Use synthetic data only. The fixture is public.
