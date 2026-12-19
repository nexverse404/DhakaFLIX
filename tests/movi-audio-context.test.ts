import test from "node:test";
import assert from "node:assert/strict";
import {
  closeMoviAudioContext,
  ownedAudioContext,
  planAudioContextDisposal,
} from "../lib/movi-audio-context";

function fakeContext() {
  const state = { value: "running", closeCalls: 0 };
  const context = {
    get state() { return state.value; },
    async close() {
      state.closeCalls += 1;
      state.value = "closed";
    },
  } as AudioContext;
  return { context, state };
}

function playerWith(context: AudioContext) {
  return { player: { audioRenderer: { audioContext: context } } };
}

test("keyed replacement and retry retain the shared context without closing it", async () => {
  const { context, state } = fakeContext();
  const plan = planAudioContextDisposal(playerWith(context), null, false);
  assert.equal(ownedAudioContext(playerWith(context)), context);
  assert.equal(plan.retainedContext, context);
  assert.equal(plan.contextToClose, null);
  await closeMoviAudioContext(plan.contextToClose);
  assert.equal(state.closeCalls, 0);
  assert.equal(state.value, "running");

  const retry = planAudioContextDisposal(null, plan.retainedContext, false);
  assert.equal(retry.retainedContext, context);
  assert.equal(retry.contextToClose, null);
});

test("final close disposes the current context and clears retained ownership", async () => {
  const { context, state } = fakeContext();
  const plan = planAudioContextDisposal(playerWith(context), null, true);
  assert.equal(plan.retainedContext, null);
  assert.equal(plan.contextToClose, context);
  await closeMoviAudioContext(plan.contextToClose);
  assert.equal(state.closeCalls, 1);
  assert.equal(state.value, "closed");

  await closeMoviAudioContext(plan.contextToClose);
  assert.equal(state.closeCalls, 1, "an already closed context is not closed twice");
});

test("final unmount closes the retained context after the player ref is gone", async () => {
  const { context, state } = fakeContext();
  const replacement = planAudioContextDisposal(playerWith(context), null, false);
  const finalUnmount = planAudioContextDisposal(null, replacement.retainedContext, true);
  assert.equal(finalUnmount.retainedContext, null);
  assert.equal(finalUnmount.contextToClose, context);
  await closeMoviAudioContext(finalUnmount.contextToClose);
  assert.equal(state.closeCalls, 1);
  assert.equal(state.value, "closed");
});

test("disposal without a context is a no-op", async () => {
  const plan = planAudioContextDisposal(null, null, true);
  assert.equal(plan.retainedContext, null);
  assert.equal(plan.contextToClose, null);
  await closeMoviAudioContext(plan.contextToClose);
});
