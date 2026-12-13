# End-to-end tests

The suite runs headless Chromium against the real stack: the studio server (`server/lib/app.js`), three virtual WLED controllers (`emu/wled-emu.js`, one process each) and a mock Home Assistant (`emu/ha-mock.js`). Ports are random in 14000–14999, and the data lives in a temp `DATA_DIR`. The stack is seeded like `server/dev.js`:

| | LEDs | | outlet |
|---|---|---|---|
| Roofline `c_roof` | 300 | | `switch.roofline_outlet` |
| Matrix `c_mtrx` | 256 | `--matrix 16x16` | `switch.matrix_outlet` |
| Porch `c_prch` | 60 | `--flaky` (503s, latency, 4 sockets) | none |

plus four Home Assistant devices on the mock's demo entities (`DEVICES` in `lib/stack.js`): Porch strip `d_prch` (`light.govee_porch_strip`: rgb, color temperature, Govee scenes as effects), Govee strip `d_segs` (three segment lights of one HA device), Hue lamp `d_lamp` (color temperature only) and Patio plug `d_plug` (`switch.patio_plug`). `stack.haState(entity, state, attributes)` changes an entity as if the device did, and `stack.haWs({ enabled, drop })` refuses or drops the studio's HA WebSocket.

```
cd test/e2e
npm install                  # @playwright/test (Chromium: npx playwright install chromium)
npm test                     # everything, including the 10 min soak
SOAK_MIN=2 npm test          # shorter soak
npm run test:fast            # everything except the soak
npx playwright test specs/studio.spec.js
E2E_KEEP=1 npm test          # keep the temp data dirs
```

- `lib/global-setup.js` starts the shared stack. Specs that kill or restart things (`reliability`, `load`, `soak`) start a private stack with `useStack()`.
- Every page is watched. An uncaught page error fails the test, and so does a `console.error`. The exceptions are the v1 404s for `/glowsmith.json` and `/glowsmith.lock`, and the browser's own network-failure lines in tests that unplug things on purpose (`guard.allowNetwork()`).
- `out/perf.json`, `out/soak.json` and `out/summary.md` hold the performance table and the soak samples (printed at the end of the run). `out/logs/` holds every process's log, and `out/test-results/` holds traces of failed tests.
- The server runs through `lib/server-launcher.js`. That is `createApp()` with a 1 s scheduler tick and a 3 s HA poll, plus a debug port reporting memory, sockets and queues.
- On macOS the run holds `caffeinate -i`. Idle "Maintenance Sleep" freezes every timer for about 90 s, which looks exactly like a hung request.
- The flaky Porch's 503 console lines are allowed (`/c/c_prch/`). The server retries busy reads twice, so they are rare.
