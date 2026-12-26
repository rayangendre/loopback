# Loopback

"I have 90 minutes and a bike. Where do I go?" Pick a start in the San Francisco Bay Area, a ride shape (loop, out and back, or one way) and a time or distance. Loopback finds up to three different routes, shows the climbing and traffic on each, and saves one as a file for Strava or Garmin.

**Open it:** https://rayangendre.github.io/loopback/

Routing runs on the phone. There is no account, server, API key or tracking.

## The access code

The page asks for a code before it loads the app. **This is a courtesy lock, not security.** GitHub Pages can't check a code on a server, and this repo is public, so anyone who looks can read the source and data. Nothing private belongs here.

To change the code, run `node tools/set-code.mjs`, type the new one, then run `npm run stamp`, commit and push. Only a salted hash is stored.

## Run it

```
npm install
node tests/e2e/server.js      # http://127.0.0.1:4173/loopback/
npm test                      # engine and export checks
npm run e2e                   # browser checks
```

There is no build step. After changing any app or data file, run `npm run stamp` so installed copies pick up the update. Push to `main` and GitHub Pages does the rest.

## Refresh the map data

See `pipeline/README.md`. Every data commit stays in Git history, so a few times a year is plenty.

## Known limits

- Turn restrictions are not modeled. Obey the signs.
- Conditions, closures and gate hours are not checked.
- Traffic stress is estimated from road type, lanes and speed limit, not from traffic counts. The app says where a limit isn't mapped.
- Paths with no bike tag in OpenStreetMap are left out, so some legal trails are missing.
- Garmin Connect may drop the turn cues when it imports a TCX file. Copying the file to the device by USB avoids that.

## Licenses

Code is MIT (`LICENSE`). Route data is ODbL 1.0, from OpenStreetMap (`DATA-LICENSE.md`). Everything else is in `THIRD-PARTY.md`.
