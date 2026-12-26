// Tests of how long, and for how many, the gains of a hand-off's own fetch are taken out of what may pay a trade.
import assert from "node:assert/strict";
import test from "node:test";
import { OwnFetches } from "./own-fetches.ts";

const bread = (count: number) => [{ item: "bread", count }];

test("a running fetch takes no more than it went for, over any number of ticks", () => {
  const fetches = new OwnFetches();
  fetches.start(bread(8));
  for (let tick = 0; tick < 5; tick += 1) assert.deepEqual(fetches.take([]), []);
  assert.deepEqual(fetches.take([...bread(3), { item: "coal", count: 2 }]), bread(3));
  assert.deepEqual(fetches.take(bread(7)), bread(5));
  assert.deepEqual(fetches.take(bread(1)), []);
});

test("what a fetch brought less than it went for counts for two ticks after its end, and not at the third", () => {
  const ended = () => {
    const fetches = new OwnFetches();
    fetches.start(bread(8));
    fetches.take(bread(3));
    fetches.over();
    return fetches;
  };
  const second = ended();
  assert.deepEqual([second.take([]), second.take(bread(5))], [[], bread(5)]);
  const third = ended();
  assert.deepEqual([third.take([]), third.take([]), third.take(bread(5))], [[], [], []]);
});

test("a fetch that is over is forgotten when no tick counts gains; a running one is not", () => {
  const fetches = new OwnFetches();
  fetches.start(bread(8));
  fetches.forget();
  assert.deepEqual(fetches.take(bread(2)), bread(2));
  fetches.over();
  fetches.forget();
  assert.deepEqual(fetches.take(bread(6)), []);
});

test("a fetch started before a tick read the last one's goods counts both", () => {
  const fetches = new OwnFetches();
  fetches.start(bread(8));
  fetches.over();
  fetches.start(bread(4));
  assert.deepEqual(fetches.take(bread(13)), bread(12));
});
