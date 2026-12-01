/**
 * The plugin's own wiring of the panel's mesh actions (index.ts start and stop, plugin/meshactions.ts), on a started
 * plugin: a mesh button pressed before the services are up acts on this start's mesh settings (its format, catalogue
 * and store folder), and stop waits for the action under way. The plugin is started with a coastline path that does
 * not exist, so start ends before the services (no workers, no downloads); its web folder and data folder are
 * temporary ones, and the catalogue is served on 127.0.0.1.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import plugin from './index';

type Handler = (req: unknown, res: unknown) => unknown;

test('a mesh action on a plugin still starting uses its own mesh settings; stop waits for the action under way', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-index-data-'));
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-index-public-'));
  let catalogReads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/mesh-v2/mesh/index.json') catalogReads++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: 1, updated: '2026-12-01T00:00:00Z', meshes: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const catalogUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/mesh-v2/mesh/index.json`;
  /** Every save of the options, each held until released. */
  const saves: { options: { mesh?: { formats?: { v2?: { downloads?: string[] } } } }; release: () => void }[] = [];
  const errors: string[] = [];
  const app = {
    debug: () => undefined,
    error: (m: string) => void errors.push(m),
    setPluginStatus: () => undefined,
    setPluginError: (m: string) => void errors.push(m),
    getDataDirPath: () => dataDir,
    savePluginOptions: (options: object, cb: (err: Error | null) => void) => void saves.push({ options, release: () => cb(null) }),
  };
  const p = plugin(app as never, { publicDir });
  const routes = new Map<string, Handler>();
  const router = (): Record<string, unknown> => ({
    get: (path_: string, h: Handler) => routes.set(`GET ${path_}`, h),
    post: (path_: string, h: Handler) => routes.set(`POST ${path_}`, h),
    put: (path_: string, h: Handler) => routes.set(`PUT ${path_}`, h),
    delete: (path_: string, h: Handler) => routes.set(`DELETE ${path_}`, h),
    use: () => undefined,
  });
  p.registerWithRouter?.({ ...router(), access: () => router() } as never);
  const press = (name: string, action: string): Promise<{ status: number; body: Record<string, unknown> }> =>
    new Promise(resolve => {
      let status = 200;
      const res = {
        status: (c: number) => {
          status = c;
          return res;
        },
        json: (body: Record<string, unknown>) => {
          resolve({ status, body });
          return res;
        },
        setHeader: () => res,
      };
      void routes.get('POST /api/meshes/:name/:action')!({ params: { name, action }, query: {} }, res);
    });
  const saving = async (count: number): Promise<void> => {
    while (saves.length < count) await new Promise(r => setImmediate(r));
  };
  try {
    await p.start(
      { landShapefiles: path.join(dataDir, 'no-such-coastline.shp'), mesh: { format: 'v2', formats: { v2: { catalogUrl } } } },
      () => undefined
    );
    assert.ok(
      errors.some(e => e.includes('coastline shapefile')),
      'the start ended at the coastline, before the services'
    );
    // Pressed now: saved in the format's own place, and the catalogue read is this configuration's.
    const first = press('05CGD', 'download');
    await saving(1);
    assert.deepEqual(saves[0].options.mesh?.formats?.v2?.downloads, ['05CGD']);
    saves[0].release();
    const answer = await first;
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(
      [answer.body.downloads, answer.body.format, answer.body.catalog_url, answer.body.store_dir],
      [['05CGD'], 'v2', catalogUrl, path.join(dataDir, 'mesh-v2')]
    );
    assert.ok(catalogReads >= 1, 'the configured catalogue was read');
    // A second action is saving when the plugin stops: stop ends only after it, and it answers that the plugin is not started.
    const second = press('07CGD', 'download');
    await saving(2);
    assert.deepEqual(saves[1].options.mesh?.formats?.v2?.downloads, ['05CGD', '07CGD'], 'from the list the first left');
    let stopped = false;
    const stopping = Promise.resolve(p.stop()).then(() => (stopped = true));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(stopped, false, 'stop waits for the save under way');
    saves[1].release();
    await stopping;
    const refused = await second;
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
  } finally {
    await p.stop();
    await new Promise(resolve => server.close(resolve));
    for (const d of [dataDir, publicDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});
