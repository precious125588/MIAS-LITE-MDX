// ESM wrapper around lib/crash-shield.cjs so the ESM bots (mias/, new-page/)
// get the exact same protection: `import '../lib/crash-shield.mjs'`.
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// Thread budget, set before any other module of the bot loads (this file is the
// bot's first import). @napi-rs/canvas and @resvg/resvg-js each start one worker
// thread per CPU core and libvips (sharp) does the same, so on a many-core panel
// the idle bot held dozens of threads. Panels cap threads per server, and ffmpeg
// needs about 6 per run, so .sticker, sound stickers and .tomp4 failed with
// "the server is out of free threads". One worker each is plenty for a bot.
// Values the host sets itself are kept.
for (const [name, value] of [
  ['TOKIO_WORKER_THREADS', '1'],
  ['RAYON_NUM_THREADS', '1'],
  ['VIPS_CONCURRENCY', '1'],
  ['UV_THREADPOOL_SIZE', '4'],
]) {
  if (!process.env[name]) process.env[name] = value;
}

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const shield = require(path.join(here, 'crash-shield.cjs'));

export const install = shield.install;
export const onCleanup = shield.onCleanup;
export default shield;
