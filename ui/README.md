# Atlas browser UI

Atlas serves static ES modules from `public/`. A normal install or upgrade uses
the checked-in files. It needs no frontend build, CDN or additional web server.

## Editing a screen

- `public/app.js` owns navigation history, account state and refreshes. It calls
  `pageMotion` from `motion.js` on route changes. Update visible values in place
  where possible. Preserve scroll when a refresh needs a new list.
- `public/nav.js` renders the sidebar and header. New routes belong in the
  page definitions and the appropriate navigation group. Keep permission
  checks in the server and include only allowed routes in navigation.
- `public/health.js` owns the package check queue and session cache.
  `public/updates-ui.js` renders results and filters. Unmount it before
  replacing the report. Keep the existing terminal and file panel elements
  mounted across navigation so their connections survive.
- `public/viewport.css` sizes the workspace. Give long lists their own scroll
  region, add a selector to `public/viewport.js` for history restoration, and
  check wide, short and pinned layouts. Respect reduced motion.
- Add new public modules and stylesheets to the static file list in
  `server.mjs` and its asset test. Run `node --test test/*.mjs` from the repository root.

## Updating the React runtime

Only rebuild `public/react.js` when changing the runtime dependencies or exports.
Use exact versions in this directory and commit the lockfile and generated
bundle with the change. The bundle includes the third-party licenses.

```sh
cd ui
npm ci --ignore-scripts
npm run build
npm run check
npm test
```

The UI tests mount the shipped components in jsdom. For a release check, run
`npm run check` after a clean install in this
directory without rebuilding. It fails if the checked-in bundle differs.
