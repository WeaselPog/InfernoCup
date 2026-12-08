# Screenshot inbox

The bracket app uploads end-of-game scoreboard screenshots to `inbox/` on the `bracket-data` branch:

- `inbox/<key>.jpg` – the screenshot
- `inbox/<key>.json` – which match it is for: `{si, id, map, stage, teams:[first team, second team], image}`

A scheduled reader writes `inbox/<key>.result.json`:

```json
{"map":"Ascent","score":[13,9],"teams":[[player x5],[player x5]]}
```

Each player: `{"n","ag","ps","k","d","a","fb","tr","pl","df"}` (integers, "" if missing). `teams[0]`/`score[0]` must be the first team named in the request. On failure: `{"error":"short reason"}`.

The app picks up results, adds the stats, and deletes the three files.

## Direct stats (no screenshot upload)

Any `inbox/<name>.result.json` the app did not upload itself is matched by team names:

```json
{"stage":"Playoffs","match":["Team A","Team B"],"mapNum":1,"map":"Ascent","score":[13,9],"teams":[[...],[...]]}
```

`score` and `teams` follow the order in `match`. `stage` and `mapNum` (1-based) are optional; without `mapNum` it fills the next empty map.
