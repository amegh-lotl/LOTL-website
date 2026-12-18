// Dev server for the browser harness: the project config without the HMR websocket, so a laptop
// sleeping mid-run cannot make the Vite client reload the page under test. Use with
//   npx vite --config tools/vite.test.config.js --port 5181
import { mergeConfig } from 'vite';
import base from '../vite.config.js';

export default mergeConfig(base, { server: { ws: false } });
