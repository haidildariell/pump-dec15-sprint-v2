// Entry point: the grader runs `node /bot/main.ts` and speaks
// agent-fun/replay/v2 over stdin/stdout (hello, then batch/orders per slot).
// All decisions live in strategy.ts; this file only wires it to the shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
