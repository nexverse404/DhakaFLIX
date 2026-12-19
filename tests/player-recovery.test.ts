import test from "node:test";
import assert from "node:assert/strict";
import { enableSoftwareDecodingAtCurrentPosition } from "../lib/player-recovery";
import type { SoftwareDecodingPlayer } from "../lib/player-recovery";

class FakePlayer implements SoftwareDecodingPlayer {
  currentTime = 42.5;
  paused = false;
  startat = 0;
  playCalls = 0;
  pauseCalls = 0;
  enableCalls = 0;
  enabling: Promise<void> = Promise.resolve();

  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }

  enableSoftwareDecoding(): Promise<void> {
    this.enableCalls += 1;
    // Model Movi destroying the old pipeline and rebuilding at its startat.
    this.currentTime = 0;
    this.paused = true;
    return this.enabling;
  }
}

test("software recovery preserves position and queues play in the original gesture", async () => {
  const player = new FakePlayer();
  let finish!: () => void;
  player.enabling = new Promise<void>((resolve) => { finish = resolve; });
  const recovery = enableSoftwareDecodingAtCurrentPosition(player);
  assert.equal(player.startat, 42.5);
  assert.equal(player.enableCalls, 1);
  assert.equal(player.playCalls, 1);
  finish();
  await recovery;
  assert.equal(player.currentTime, 42.5);
  assert.equal(player.playCalls, 2);
  assert.equal(player.pauseCalls, 0);
  assert.equal(player.paused, false);
});

test("software recovery does not restart a viewer who had paused", async () => {
  const player = new FakePlayer();
  player.paused = true;
  await enableSoftwareDecodingAtCurrentPosition(player);
  assert.equal(player.startat, 42.5);
  assert.equal(player.currentTime, 42.5);
  assert.equal(player.playCalls, 0);
  assert.equal(player.pauseCalls, 2);
  assert.equal(player.paused, true);
});

test("a stale rebuild cannot seek or restart a replaced player", async () => {
  const player = new FakePlayer();
  let current = true;
  const recovery = enableSoftwareDecodingAtCurrentPosition(player, () => current);
  current = false;
  await recovery;
  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 1, "only the pre-rebuild intent call is allowed");
});

test("rebuild failures reach the caller without a final resume seek", async () => {
  const player = new FakePlayer();
  player.enabling = Promise.reject(new Error("decoder unavailable"));
  await assert.rejects(
    enableSoftwareDecodingAtCurrentPosition(player),
    /decoder unavailable/
  );
  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 1);
});
