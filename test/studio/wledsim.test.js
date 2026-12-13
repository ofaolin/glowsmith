// The studio's wasm-backed WledSim (www/engine/wledsim-wasm.js): fork() gives a preview its own engine.
// Run: node --test test/studio/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWledSim } from "../../www/engine/wledsim-wasm.js";

const seg = (fx, start, stop) => ({ on: true, start, stop, fx, sx: 128, ix: 128, pal: 0, col: [[255, 0, 0], [0, 0, 255], [0, 0, 0]] });

test("fork(): its own engine, same effect names, kept in step", async () => {
  const sim = createWledSim();
  await sim.ready;
  assert.ok(sim.engine, "the wasm engine loads in Node");
  const names = sim.engine.effects.slice();
  sim.setEffects(names);
  const f = sim.fork();
  await f.ready;
  assert.ok(f.engine && f.engine !== sim.engine, "a separate engine");
  const blink = names.indexOf("Blink");
  assert.ok(f.supported(blink), "the fork got the effect names");
  sim.setEffects(names.slice(0, 1));                  // later changes reach the fork too
  assert.equal(f.supported(blink), false);
  sim.setEffects(names);
  assert.equal(f.supported(blink), true);
});

test("fork(): a preview of other layers doesn't disturb the build's engine", async () => {
  const sim = createWledSim(); await sim.ready;
  const names = sim.engine.effects.slice(); sim.setEffects(names);
  const fx = names.indexOf("Colorloop") >= 0 ? names.indexOf("Colorloop") : 8;
  const build = [seg(fx, 0, 30)], other = [seg(names.indexOf("Blink"), 0, 10)];
  // reference: the build alone
  const ref = createWledSim(); await ref.ready; ref.setEffects(names);
  const want = [100, 200, 300].map(t => ref.render(build, 30, t / 1000));
  // the build interleaved with a preview on a fork renders exactly the same frames
  const pv = sim.fork(); await pv.ready;
  const got = [100, 200, 300].map(t => { pv.render(other, 30, t / 1000); return sim.render(build, 30, t / 1000); });
  assert.deepEqual(got, want);
});
