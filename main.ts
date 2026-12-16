// Entrypoint: run the scout-pyramid-harvest strategy on the replay protocol.
// hello opens the run, each batch is one slot of events, orders answer the batch.
import { runBot } from './vendor/makefun-bot.ts';
import { createBot, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createBot(DEFAULT_PARAMS));
