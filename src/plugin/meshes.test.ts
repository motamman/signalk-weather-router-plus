/**
 * Managed meshes: the catalogue description, the folder rules, and the
 * whole download path against a local HTTP server serving a tiny mesh
 * (catalogue → child download → marker → ready; an unticked mesh removed;
 * a newer catalogue build re-downloaded).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  catalogEntryProblem,
  describeMesh,
  localMeshes,
  localWins,
  ofFormat,
  MESH_FORMAT_CHOICES,
  meshesInUse,
  type MeshFormatChoice,
  meshArchiveTop,
  meshArchiveUrl,
  meshClusterDirs,
  meshesToOpen,
  MeshManager,
  readMarker,
  readyMeshDirs,
  type CatalogMesh,
  type MeshRow,
} from './meshes';
import { INTERNET_STATE_PATH, InternetState } from './internet';
import { downloadWorkDir } from './mesharchive';
import { tarOf, zstd } from './tarfixture';

const ENTRY: CatalogMesh = {
  name: '01CGD',
  dir: 'mesh/01CGD/',
  archive: '01CGD_mesh.tar.zst',
  sidecar: '01CGD_mesh.json',
  build_date: '2026-10-08T15:55:27Z',
  chart_build_date: '2026-09-07T04:10:00Z',
  format: { magic: 'WRPMESH1', index_version: 1, tile_deg: 0.25, multi_cluster: false },
  triangles: 35520554,
  bytes: 2841659040,
  clusters: [{ dir: '.', box: [-74.749875, 40.000125, -65.749875, 45.750125] }],
};

test('describeMesh, meshArchiveUrl and meshArchiveTop', () => {
  assert.equal(describeMesh(ENTRY), '40.0°N–45.8°N, 74.7°W–65.7°W · chart 2026-09-07 · mesh 2026-10-08 · 2.8 GB · 35.5 M triangles');
  // The archive is published in charts/, beside the catalogue's charts/mesh/ (as R2 has it, 2026-10-18).
  assert.equal(
    meshArchiveUrl('https://pub-x.r2.dev/US-ENC/charts/mesh/index.json', ENTRY),
    'https://pub-x.r2.dev/US-ENC/charts/01CGD_mesh.tar.zst'
  );
  assert.equal(meshArchiveTop(ENTRY), '01CGD_mesh');
  const two = {
    ...ENTRY,
    clusters: [ENTRY.clusters[0], { dir: 'w158n20', box: [-158, 20, -154, 22] as [number, number, number, number] }],
  };
  assert.match(describeMesh(two), /20\.0°N–45\.8°N, 158\.0°W–65\.7°W in 2 parts/);
});

test('readyMeshDirs: a complete marker makes a mesh ready; clusters are listed from meshes.json; .new folders are ignored', () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  const one = path.join(store, '01CGD');
  fs.mkdirSync(one);
  fs.writeFileSync(path.join(one, 'index.json'), '{}');
  assert.deepEqual(readyMeshDirs(store), [], 'no marker: not ready');
  fs.writeFileSync(path.join(one, '.wrp-mesh.json'), JSON.stringify({ name: '01CGD', build_date: 'x' }));
  const multi = path.join(store, '14CGD');
  fs.mkdirSync(path.join(multi, 'w158n20'), { recursive: true });
  fs.mkdirSync(path.join(multi, 'w145n13'), { recursive: true });
  fs.writeFileSync(
    path.join(multi, 'meshes.json'),
    JSON.stringify({ version: 1, name: '14CGD', meshes: [{ dir: 'w158n20' }, { dir: 'w145n13' }] })
  );
  fs.writeFileSync(path.join(multi, '.wrp-mesh.json'), JSON.stringify({ name: '14CGD', build_date: 'y' }));
  fs.mkdirSync(path.join(store, '07CGD.new'));
  // A copy a swap replaced, not yet cleaned up: not a mesh of its own.
  fs.mkdirSync(path.join(store, '01CGD.old'));
  fs.writeFileSync(path.join(store, '01CGD.old', '.wrp-mesh.json'), JSON.stringify({ name: '01CGD', build_date: 'w' }));
  assert.deepEqual(readyMeshDirs(store), [
    { name: '01CGD', dirs: [one], build_date: 'x' },
    { name: '14CGD', dirs: [path.join(multi, 'w158n20'), path.join(multi, 'w145n13')], build_date: 'y' },
  ]);
  assert.deepEqual(meshClusterDirs(one), [one]);
  fs.rmSync(store, { recursive: true, force: true });
});

/**
 * A tiny published layout served over HTTP: the catalogue charts/mesh/index.json and each mesh's archive
 * charts/<D>_mesh.tar.zst, with Range requests answered as R2 answers them (206, content-range). `hold`: a promise an
 * archive's answer waits for before its body is sent (a stalled download). `holdCatalog`: the same for the catalogue
 * (a slow read); `hits` counts the catalogue requests.
 */
function serve(
  root: string,
  hold?: () => Promise<void>,
  holdCatalog?: () => Promise<void>,
  hits: { catalog: number } = { catalog: 0 }
): Promise<{ url: string; close: () => void }> {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const p = path.join(root, decodeURIComponent((req.url ?? '/').split('?')[0]));
      if (p.endsWith(path.join('charts', 'mesh', 'index.json'))) hits.catalog++;
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        res.writeHead(404).end();
        return;
      }
      const m = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''));
      const from = m && req.method !== 'HEAD' ? Number(m[1]) : 0;
      if (from > 0) res.writeHead(206, { 'content-length': st.size - from, 'content-range': `bytes ${from}-${st.size - 1}/${st.size}` });
      else res.writeHead(200, { 'content-length': st.size, 'accept-ranges': 'bytes' });
      const body = (): void => void fs.createReadStream(p, { start: from }).pipe(res);
      if (req.method === 'HEAD') res.end();
      else if (hold && p.endsWith('.tar.zst')) void hold().then(body);
      else if (holdCatalog && p.endsWith(path.join('charts', 'mesh', 'index.json'))) void holdCatalog().then(body);
      else body();
    });
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${a.port}/`, close: () => srv.close() });
    });
  });
}

/**
 * Where each mesh format is published under a server's root, as R2 has it: the catalogue, and the folder its archives
 * lie in (the catalogue's parent folder).
 */
const PUBLISHED = {
  v1: { catalog: 'charts/mesh/index.json', archives: 'charts' },
  v2: { catalog: 'charts/mesh-v2/mesh/index.json', archives: 'charts/mesh-v2' },
} satisfies Record<MeshFormatChoice, { catalog: string; archives: string }>;

/**
 * Publish mesh `name` (default 01CGD) as its archive and list it in the catalogue (beside meshes already listed), in
 * the layout of mesh format `format` (default the version 1 one); `indexVersion` is what the entry and the mesh's
 * index say they are (default that format's).
 */
function publish(
  root: string,
  buildDate: string,
  tileBytes: number,
  fill = 7,
  opts: { name?: string; omit?: string; format?: MeshFormatChoice; indexVersion?: number } = {}
): void {
  const name = opts.name ?? '01CGD';
  const where = PUBLISHED[opts.format ?? 'v1'];
  const version = opts.indexVersion ?? MESH_FORMAT_CHOICES[opts.format ?? 'v1'].indexVersion;
  const tiles = [
    { i: 1, j: 2, file: 'mesh_001_002.bin', first: 0, n: 1, bbox: [0, 0, 1, 1] },
    { i: 2, j: 2, file: 'mesh_002_002.bin', first: 1, n: 1, bbox: [1, 0, 2, 1] },
  ];
  const top = `${name}_mesh`;
  const index = JSON.stringify({ version, west: 0, south: 0, east: 2, north: 1, tileDeg: 1, xScale: 1, triangles: 2, tiles });
  const tar = tarOf([
    { name: top },
    ...tiles.filter(t => t.file !== opts.omit).map(t => ({ name: `${top}/${t.file}`, data: Buffer.alloc(tileBytes, fill) })),
    { name: `${top}/index.json`, data: Buffer.from(index) },
  ]);
  const catFile = path.join(root, where.catalog);
  fs.mkdirSync(path.dirname(catFile), { recursive: true });
  fs.writeFileSync(path.join(root, where.archives, `${top}.tar.zst`), zstd(tar));
  const entry = {
    ...ENTRY,
    name,
    dir: `mesh/${name}/`,
    archive: `${top}.tar.zst`,
    build_date: buildDate,
    format: { ...ENTRY.format, magic: `WRPMESH${version}`, index_version: version },
    bytes: 2 * tileBytes,
    triangles: 2,
  };
  let meshes: CatalogMesh[] = [];
  try {
    meshes = (JSON.parse(fs.readFileSync(catFile, 'utf8')) as { meshes: CatalogMesh[] }).meshes.filter(m => m.name !== name);
  } catch {
    // first mesh
  }
  fs.writeFileSync(catFile, JSON.stringify({ version: 1, updated: buildDate, meshes: [...meshes, entry] }));
}

test('MeshManager: downloads a ticked mesh, marks it ready, re-downloads a newer build, removes an unticked one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-08T15:55:27Z', 1000);
  const { url, close } = await serve(root);
  const logs: string[] = [];
  const mgr = new MeshManager(m => logs.push(m));
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    await mgr.reconcile();
    const st = mgr.status();
    const row = st.meshes.find(r => r.name === '01CGD')!;
    assert.equal(st.catalog_error, null);
    assert.equal(row.state, 'ready', JSON.stringify(row));
    assert.equal(row.title, 'District 1 — New England (ME, NH, MA, RI, CT, eastern NY)');
    const marker = readMarker(path.join(store, '01CGD'))!;
    assert.equal(marker.build_date, '2026-10-08T15:55:27Z');
    assert.equal(marker.files, 2);
    assert.equal(marker.bytes, 2000);
    assert.equal(fs.statSync(path.join(store, '01CGD', 'mesh_002_002.bin')).size, 1000);
    assert.deepEqual(readyMeshDirs(store), [{ name: '01CGD', dirs: [path.join(store, '01CGD')], build_date: '2026-10-08T15:55:27Z' }]);
    // A newer build in the catalogue: update, then re-download replaces the copy.
    publish(root, '2026-10-09T00:00:00Z', 1200);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-09T00:00:00Z');
    assert.equal(fs.statSync(path.join(store, '01CGD', 'mesh_001_002.bin')).size, 1200);
    assert.ok(!fs.existsSync(path.join(store, '01CGD.new')) && !fs.existsSync(path.join(store, '01CGD.old')));
    assert.ok(!fs.existsSync(downloadWorkDir(store, '01CGD')), 'the archive goes once the mesh is in place');
    // A part started for another build is not resumed: its state names the old build, so the download starts over.
    const work = downloadWorkDir(store, '01CGD');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'state.json'), JSON.stringify({ url: 'x', build: '2026-10-09T00:00:00Z', size: 99, etag: null }));
    fs.writeFileSync(path.join(work, 'archive.part'), Buffer.alloc(40, 1));
    publish(root, '2026-10-10T00:00:00Z', 1300, 9);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-10T00:00:00Z');
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 9, 'the stale part was dropped, not resumed');
    // Unticked: removed, a leftover .old folder and a download's working folder too.
    fs.mkdirSync(path.join(store, '01CGD.old'));
    fs.mkdirSync(work);
    mgr.configure('v1', url + 'charts/mesh/index.json', [], store);
    await mgr.reconcile();
    assert.ok(!fs.existsSync(path.join(store, '01CGD')));
    assert.ok(!fs.existsSync(path.join(store, '01CGD.old')));
    assert.ok(!fs.existsSync(work));
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'absent');
    // A ticked name the catalogue lacks is reported, not fetched.
    mgr.configure('v1', url + 'charts/mesh/index.json', ['99CGD'], store);
    await mgr.reconcile();
    const bad = mgr.status().meshes.find(r => r.name === '99CGD')!;
    assert.equal(bad.state, 'error');
    assert.match(bad.error!, /not in the catalogue/);
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('catalogEntryProblem: every field the plugin reads is checked', () => {
  assert.equal(catalogEntryProblem(ENTRY, 'v1'), null);
  const { archive: _a, ...noArchive } = ENTRY;
  assert.match(catalogEntryProblem(noArchive, 'v1')!, /no archive/);
  assert.match(catalogEntryProblem({ ...ENTRY, archive: '01CGD_mesh.zip' }, 'v1')!, /not a \.tar\.zst/);
  // A bare file name only: no URL to another address, no path out of the catalogue's folder.
  for (const archive of ['http://127.0.0.1:8080/x.tar.zst', '../private/x.tar.zst', 'sub/x.tar.zst', '/etc/x.tar.zst', '.x.tar.zst'])
    assert.match(catalogEntryProblem({ ...ENTRY, archive }, 'v1')!, /no path or URL/, archive);
  assert.equal(catalogEntryProblem({ ...ENTRY, archive: '14CGD_mesh.v2.tar.zst' }, 'v1'), null);
  assert.match(catalogEntryProblem({ ...ENTRY, name: '../x' }, 'v1')!, /not letters, digits/);
  assert.match(catalogEntryProblem({ ...ENTRY, build_date: 'soon' }, 'v1')!, /build_date/);
  assert.match(catalogEntryProblem({ ...ENTRY, bytes: '2 GB' }, 'v1')!, /bytes/);
  assert.match(catalogEntryProblem({ ...ENTRY, clusters: [] }, 'v1')!, /no clusters/);
  assert.match(catalogEntryProblem({ ...ENTRY, clusters: [{ dir: '.', box: [1, 2, 3] }] }, 'v1')!, /valid box/);
  assert.equal(catalogEntryProblem({ ...ENTRY, chart_build_date: null }, 'v1'), null);
  assert.match(catalogEntryProblem(null, 'v1')!, /not an object/);
});

test('MeshManager: an unusable catalogue row is set aside with its reason; the status still answers; the good rows download', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-10T00:00:00Z', 300);
  // Add rows the plugin cannot use: no archive (an older build), no clusters, and one with no name at all.
  const catFile = path.join(root, 'charts', 'mesh', 'index.json');
  const cat = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { meshes: unknown[] };
  const { archive: _a, ...noArchive } = { ...ENTRY, name: '05CGD' };
  cat.meshes.push(noArchive, { ...ENTRY, name: '07CGD', clusters: undefined }, { archive: 'x.tar.zst' });
  fs.writeFileSync(catFile, JSON.stringify(cat));
  const { url, close } = await serve(root);
  const logs: string[] = [];
  const mgr = new MeshManager(m => logs.push(m));
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD', '05CGD'], store);
    await mgr.reconcile();
    const st = mgr.status();
    assert.equal(st.catalog_error, null, 'the catalogue itself was read');
    assert.equal(st.meshes.find(r => r.name === '01CGD')!.state, 'ready');
    const noArch = st.meshes.find(r => r.name === '05CGD')!;
    assert.equal(noArch.state, 'error');
    assert.match(noArch.error!, /the catalogue entry is unusable: no archive/);
    assert.equal(noArch.description, 'the catalogue entry is unusable');
    assert.ok(!fs.existsSync(path.join(store, '05CGD')) && !fs.existsSync(downloadWorkDir(store, '05CGD')), 'not fetched');
    assert.match(st.meshes.find(r => r.name === '07CGD')!.error!, /no clusters/);
    assert.deepEqual(st.catalog_problems, ['row 4: no name']);
    assert.ok(logs.some(l => /05CGD: unusable entry \(no archive/.test(l)));
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

for (const order of ['unusable row first', 'unusable row after'] as const) {
  test(`MeshManager: a usable row serves its name beside an unusable row of the same name (${order})`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
    publish(root, '2026-10-10T00:00:00Z', 300);
    const catFile = path.join(root, 'charts', 'mesh', 'index.json');
    const cat = JSON.parse(fs.readFileSync(catFile, 'utf8')) as { meshes: unknown[] };
    const { archive: _a, ...noArchive } = ENTRY;
    if (order === 'unusable row first') cat.meshes.unshift(noArchive);
    else cat.meshes.push(noArchive);
    fs.writeFileSync(catFile, JSON.stringify(cat));
    const { url, close } = await serve(root);
    const mgr = new MeshManager(() => {});
    try {
      mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
      await mgr.reconcile();
      const row = mgr.status().meshes.find(r => r.name === '01CGD')!;
      assert.equal(row.state, 'ready', JSON.stringify(row));
      assert.equal(row.error, null);
      assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-10T00:00:00Z');
    } finally {
      mgr.stop();
      close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(store, { recursive: true, force: true });
    }
  });
}

test('localMeshes: a mesh folder, or a folder of mesh folders, each described from its index', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-local-'));
  const ix = (w: number, e: number, tri: number): string =>
    JSON.stringify({ version: 1, west: w, south: 40, east: e, north: 45, tileDeg: 0.25, xScale: 0.73, triangles: tri, tiles: [] });
  // One mesh at the folder itself.
  const single = path.join(root, 'mesh-bin');
  fs.mkdirSync(single);
  fs.writeFileSync(path.join(single, 'index.json'), ix(-75, -66, 33_044_145));
  const one = localMeshes(single);
  assert.equal(one.length, 1);
  assert.equal(one[0].name, 'mesh-bin');
  assert.deepEqual(one[0].dirs, [single]);
  assert.match(one[0].description, /40\.0°N–45\.0°N, 75\.0°W–66\.0°W · 33\.0 M triangles/);
  // A folder of meshes, one of them multi-cluster, one with a sidecar beside it.
  const many = path.join(root, 'meshes');
  fs.mkdirSync(path.join(many, '01CGD_mesh'), { recursive: true });
  fs.writeFileSync(path.join(many, '01CGD_mesh', 'index.json'), ix(-75, -66, 35_520_554));
  fs.writeFileSync(
    path.join(many, '01CGD_mesh.json'),
    JSON.stringify({ build_date: '2026-10-08T15:55:27Z', chart_build_date: '2026-09-07T04:10:00Z' })
  );
  fs.mkdirSync(path.join(many, '14CGD', 'w158n20'), { recursive: true });
  fs.mkdirSync(path.join(many, '14CGD', 'w145n13'), { recursive: true });
  fs.writeFileSync(path.join(many, '14CGD', 'w158n20', 'index.json'), ix(-158, -154, 1_000_000));
  fs.writeFileSync(path.join(many, '14CGD', 'w145n13', 'index.json'), ix(-145, -144, 500_000));
  fs.writeFileSync(
    path.join(many, '14CGD', 'meshes.json'),
    JSON.stringify({ version: 1, name: '14CGD', meshes: [{ dir: 'w158n20' }, { dir: 'w145n13' }] })
  );
  fs.mkdirSync(path.join(many, 'notes'));
  const rows = localMeshes(many);
  assert.deepEqual(
    rows.map(r => [r.name, r.dirs.length, r.error]),
    [
      ['01CGD', 1, null],
      ['14CGD', 2, null],
    ]
  );
  assert.match(rows[0].description, /chart 2026-09-07 · mesh 2026-10-08/);
  assert.match(rows[1].description, /in 2 parts · 1\.5 M triangles/);
  assert.deepEqual(localMeshes(null), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('MeshManager.refresh: a catalogue that appears after start is listed on refresh, and the pass downloads what is ticked', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  const { url, close } = await serve(root);
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    await mgr.reconcile();
    assert.equal(mgr.status().catalog_error, 'HTTP 404');
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'absent'); // ticked, no catalogue to fetch it from
    publish(root, '2026-10-09T06:43:40Z', 500);
    await mgr.refresh();
    const st = mgr.status();
    assert.equal(st.catalog_error, null);
    assert.equal(st.catalog_updated, '2026-10-09T06:43:40Z');
    const row = st.meshes.find(r => r.name === '01CGD')!;
    assert.ok(row.catalog_build_date === '2026-10-09T06:43:40Z', JSON.stringify(row));
    // The pass started by refresh runs on; wait for it through reconcile (shared, not doubled).
    await mgr.reconcile();
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager.refresh: during a pass that is downloading, answers after the catalogue read, not after the download', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  let release: () => void = () => {};
  const held = new Promise<void>(r => (release = r));
  const { url, close } = await serve(root, () => held);
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    const pass = mgr.reconcile(); // reads the catalogue, then stalls on the first tile
    while (mgr.status().meshes.find(r => r.name === '01CGD')?.state !== 'downloading') await new Promise(r => setTimeout(r, 20));
    const timeout = new Promise<'timeout'>(r => setTimeout(() => r('timeout'), 5000));
    const refreshed = await Promise.race([mgr.refresh().then(() => 'read' as const), timeout]);
    assert.equal(refreshed, 'read', 'refresh waited for the running download');
    assert.equal(mgr.status().catalog_updated, '2026-10-09T06:43:40Z');
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'downloading');
    release();
    await pass;
    await mgr.reconcile(); // the pass refresh queued after it: nothing left to download
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager.refresh: during a pass whose catalogue read is still in flight, joins that read instead of starting a second', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  let release: () => void = () => {};
  const held = new Promise<void>(r => (release = r));
  const hits = { catalog: 0 };
  const { url, close } = await serve(root, undefined, () => held, hits);
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    const pass = mgr.reconcile(); // its catalogue read stalls on the server
    while (hits.catalog < 1) await new Promise(r => setTimeout(r, 20));
    let refreshed = false;
    const refresh = mgr.refresh().then(() => (refreshed = true));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(hits.catalog, 1, 'refresh joined the read in flight; no second request');
    assert.equal(refreshed, false, 'refresh waits for that read');
    assert.equal(mgr.status().catalog_updated, null);
    release();
    await refresh;
    const st = mgr.status();
    assert.equal(st.catalog_error, null);
    assert.equal(st.catalog_updated, '2026-10-09T06:43:40Z');
    await pass;
    await mgr.reconcile(); // the pass refresh queued after it (before `run`, on its own signal), then this one
    assert.equal(hits.catalog, 3, 'one read per pass; the refresh added none');
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('localWins: a local mesh is used over a published copy of the same name only when built at the same time or later', () => {
  assert.equal(localWins('2026-10-09T10:10:54Z', '2026-10-09T00:27:16Z'), true, 'local newer');
  assert.equal(localWins('2026-10-09T00:27:16Z', '2026-10-09T00:27:16Z'), true, 'same build');
  assert.equal(localWins('2026-10-08T00:00:00Z', '2026-10-09T00:27:16Z'), false, 'published newer');
  assert.equal(localWins(null, '2026-10-09T00:27:16Z'), false, 'local without a date loses');
  assert.equal(localWins(null, null), false);
  assert.equal(localWins('2026-10-08T00:00:00Z', null), true, 'a dated local beats an undated copy');
});

test('meshesToOpen: downloads first; where a download and a local mesh share a name, only the newer; Use off drops both', () => {
  const dl = (name: string, build_date: string | null) => ({ name, dirs: [`/store/${name}`], build_date });
  const loc = (name: string, build_date: string | null) => ({ name, dirs: [`/mine/${name}`], build_date });
  const names = (r: ReturnType<typeof meshesToOpen>) => r.map(m => `${m.source}:${m.name}`);
  // Different names: both, downloads first.
  assert.deepEqual(names(meshesToOpen([dl('01CGD', '2026-10-09T00:27:16Z')], [loc('mesh-bin', null)], [])), [
    'download:01CGD',
    'local:mesh-bin',
  ]);
  // Same name, download newer: the download only.
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-10T00:00:00Z')], [loc('09CGD', '2026-10-09T10:10:54Z')], [])), [
    'download:09CGD',
  ]);
  // Same name, local newer: the local folder only.
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-09T00:00:00Z')], [loc('09CGD', '2026-10-09T10:10:54Z')], [])), ['local:09CGD']);
  // Same name, local without a date: the download.
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-09T00:00:00Z')], [loc('09CGD', null)], [])), ['download:09CGD']);
  // Use switched off: neither copy.
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-09T00:00:00Z')], [loc('09CGD', '2026-10-09T10:10:54Z')], ['09CGD'])), []);
  // The owner's choice: "my folder" wins over a newer download; it says nothing about other names.
  assert.deepEqual(
    names(
      meshesToOpen(
        [dl('09CGD', '2026-10-10T00:00:00Z'), dl('01CGD', '2026-10-10T00:00:00Z')],
        [loc('09CGD', '2026-10-09T10:10:54Z')],
        [],
        ['09CGD']
      )
    ),
    ['download:01CGD', 'local:09CGD']
  );
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-10T00:00:00Z')], [loc('09CGD', '2026-10-09T10:10:54Z')], [], ['01CGD'])), [
    'download:09CGD',
  ]);
  // "downloaded" chosen while the folder's copy is newer: the download.
  assert.deepEqual(names(meshesToOpen([dl('09CGD', '2026-10-09T00:00:00Z')], [loc('09CGD', '2026-10-09T10:10:54Z')], [], [], ['09CGD'])), [
    'download:09CGD',
  ]);
});

test('MeshManager: a local mesh of the same name stops the download only when it is the newer; one panel row says which copy is used', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-mine-'));
  // A local 01CGD in a folder of meshes, with a sidecar giving its build date.
  fs.mkdirSync(path.join(mine, '01CGD_mesh'));
  fs.writeFileSync(
    path.join(mine, '01CGD_mesh', 'index.json'),
    JSON.stringify({ version: 1, west: 0, south: 0, east: 2, north: 1, tileDeg: 1, xScale: 1, triangles: 2, tiles: [] })
  );
  const sidecar = (build_date: string | null): void =>
    build_date === null
      ? fs.rmSync(path.join(mine, '01CGD_mesh.json'), { force: true })
      : fs.writeFileSync(path.join(mine, '01CGD_mesh.json'), JSON.stringify({ build_date }));
  publish(root, '2026-10-09T00:27:16Z', 400);
  const { url, close } = await serve(root);
  const mgr = new MeshManager(() => {});
  const row = () => {
    const rows = mgr.status().meshes.filter(r => r.name === '01CGD');
    assert.equal(rows.length, 1, `one row for the name: ${JSON.stringify(rows)}`);
    return rows[0];
  };
  try {
    // Local newer than the catalogue: no download; the row routes on the local copy.
    sidecar('2026-10-09T10:10:54Z');
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD')), null, 'not downloaded');
    assert.equal(row().using, 'local');
    assert.equal(row().local_dir, path.join(mine, '01CGD_mesh'));
    assert.equal(row().local_build_date, '2026-10-09T10:10:54Z');
    assert.equal(row().error, null);
    // A newer build published: downloaded despite the local folder, and the row routes on the download.
    publish(root, '2026-10-11T00:00:00Z', 400);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-11T00:00:00Z');
    assert.equal(row().state, 'ready');
    assert.deepEqual([row().using, row().using_why, row().copy_choice], ['download', 'newer', 'auto'], 'the download is newer');
    // The owner's choice: the folder's copy, whatever the dates; the row says so.
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine, ['01CGD']);
    assert.deepEqual([row().using, row().using_why, row().copy_choice], ['local', 'choice', 'local']);
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine, [], ['01CGD']);
    assert.deepEqual([row().using, row().using_why, row().copy_choice], ['download', 'choice', 'download']);
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine);
    assert.equal(row().using, 'download');
    // A local folder without a date never stops a download nor wins.
    fs.rmSync(path.join(store, '01CGD'), { recursive: true, force: true });
    sidecar(null);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-11T00:00:00Z');
    assert.equal(row().using, 'download');
    assert.equal(row().local_build_date, null);
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
    fs.rmSync(mine, { recursive: true, force: true });
  }
});

test('MeshManager: redownload fetches the current build afresh; cancel stops a running download; setDownloads changes the list without a restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-10T00:00:00Z', 900, 5);
  const { url, close } = await serve(root);
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    await mgr.reconcile();
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
    // The published files change under the same build (a corrupt or repaired tile, same size): a plain pass keeps the copy...
    publish(root, '2026-10-10T00:00:00Z', 900, 6);
    await mgr.reconcile();
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 5, 'same build: not fetched again');
    // ...and "Download again" fetches every file afresh and swaps the copy in.
    mgr.redownload('01CGD');
    await mgr.reconcile();
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 6, 'fetched afresh');
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-10T00:00:00Z');
    // "Download again" fetches even when the folder's copy is newer than the published build...
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-mine-'));
    fs.mkdirSync(path.join(mine, '01CGD_mesh'));
    fs.writeFileSync(
      path.join(mine, '01CGD_mesh', 'index.json'),
      JSON.stringify({ version: 1, west: 0, south: 0, east: 2, north: 1, tileDeg: 1, xScale: 1, triangles: 2, tiles: [] })
    );
    fs.writeFileSync(path.join(mine, '01CGD_mesh.json'), JSON.stringify({ build_date: '2026-10-11T00:00:00Z' }));
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine);
    publish(root, '2026-10-10T00:00:00Z', 900, 7);
    mgr.redownload('01CGD');
    await mgr.reconcile();
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 7, 'fetched despite the newer folder copy');
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    // ...and a fresh request that fails (a tile the index lists missing from the archive) stands until a pass succeeds.
    publish(root, '2026-10-10T00:00:00Z', 900, 8, { omit: 'mesh_002_002.bin' });
    mgr.redownload('01CGD');
    await mgr.reconcile();
    const failed = mgr.status().meshes.find(r => r.name === '01CGD')!;
    assert.equal(failed.state, 'error', 'the fresh fetch failed');
    assert.match(failed.error!, /mesh_002_002\.bin: listed in the index, missing from the archive/);
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 7, 'the served copy is untouched');
    publish(root, '2026-10-10T00:00:00Z', 900, 8);
    await mgr.reconcile();
    assert.equal(fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0], 8, 'retried at the next pass');
    // cancel: only a download of that mesh is stopped.
    assert.equal(mgr.cancel('01CGD'), false, 'nothing running');
    // setDownloads: the list alone; the next pass removes what is no longer listed.
    mgr.setDownloads([]);
    await mgr.reconcile();
    assert.ok(!fs.existsSync(path.join(store, '01CGD')));
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager: a list change while the loop is downloading is applied by one more pass straight after', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-10T00:00:00Z', 600);
  // Tiles are served only once released, so the loop's first pass sits in its download while the list changes.
  let release: () => void = () => {};
  const gate = new Promise<void>(r => (release = r));
  const { url, close } = await serve(root, () => gate);
  const mgr = new MeshManager(() => {});
  const until = async (ok: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(ok(), what);
  };
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    await until(() => mgr.status().meshes.some(r => r.name === '01CGD' && r.state === 'downloading'), 'the loop is downloading');
    // The panel removes the mesh while that download runs: the list changes, the refresh joins the running pass.
    mgr.setDownloads([]);
    const refreshed = mgr.refresh();
    release();
    await refreshed;
    await until(
      () => !fs.existsSync(path.join(store, '01CGD')) && !fs.existsSync(path.join(store, '01CGD.new')),
      'the follow-up pass removed the copy the first pass had just finished'
    );
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager: Download or Update pressed fetches past a newer copy in the folder; a daily pass does not', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-mine-'));
  fs.mkdirSync(path.join(mine, '01CGD_mesh'));
  fs.writeFileSync(
    path.join(mine, '01CGD_mesh', 'index.json'),
    JSON.stringify({ version: 1, west: 0, south: 0, east: 2, north: 1, tileDeg: 1, xScale: 1, triangles: 2, tiles: [] })
  );
  fs.writeFileSync(path.join(mine, '01CGD_mesh.json'), JSON.stringify({ build_date: '2026-10-12T00:00:00Z' }));
  publish(root, '2026-10-10T00:00:00Z', 500);
  const { url, close } = await serve(root);
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store, [], mine);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD')), null, 'the daily pass leaves a newer folder copy alone');
    mgr.request('01CGD'); // the panel's Download
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-10T00:00:00Z', 'pressed: fetched');
    // The request is spent: a later pass with a newer published build still defers to the newer folder copy.
    publish(root, '2026-10-11T00:00:00Z', 500);
    await mgr.reconcile();
    assert.equal(readMarker(path.join(store, '01CGD'))!.build_date, '2026-10-10T00:00:00Z');
  } finally {
    mgr.stop();
    close();
    for (const d of [root, store, mine]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('MeshManager: two meshes download at the same time, a third waits for one of them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  for (const name of ['01CGD', '05CGD', '07CGD']) publish(root, '2026-10-10T00:00:00Z', 300, 7, { name });
  let release: () => void = () => {};
  const gate = new Promise<void>(r => (release = r));
  const { url, close } = await serve(root, () => gate);
  const mgr = new MeshManager(() => {});
  const downloading = (): string[] =>
    mgr
      .status()
      .meshes.filter(r => r.state === 'downloading')
      .map(r => r.name);
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD', '05CGD', '07CGD'], store);
    const pass = mgr.reconcile();
    for (let i = 0; i < 200 && downloading().length < 2; i++) await new Promise(r => setTimeout(r, 25));
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(downloading(), ['01CGD', '05CGD'], 'two at once, the third waiting');
    release();
    await pass;
    assert.deepEqual(
      mgr.status().meshes.map(r => [r.name, r.state]),
      [
        ['01CGD', 'ready'],
        ['05CGD', 'ready'],
        ['07CGD', 'ready'],
      ]
    );
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager: a Download again pressed while that mesh is downloading is kept for the next pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-10T00:00:00Z', 500, 3);
  let release: () => void = () => {};
  const gate = new Promise<void>(r => (release = r));
  let holds = 0;
  const { url, close } = await serve(root, () => (++holds <= 2 ? gate : Promise.resolve()));
  const mgr = new MeshManager(() => {});
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.redownload('01CGD');
    const pass = mgr.reconcile(); // the fetch sits on the first tiles
    while (holds < 1) await new Promise(r => setTimeout(r, 20));
    publish(root, '2026-10-10T00:00:00Z', 500, 4); // the files change on the server, same build
    mgr.redownload('01CGD'); // pressed again while downloading
    release();
    await pass;
    const got = fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0];
    await mgr.reconcile();
    assert.equal(
      fs.readFileSync(path.join(store, '01CGD', 'mesh_001_002.bin'))[0],
      4,
      `the second request fetched afresh (first pass got ${got})`
    );
    await mgr.reconcile();
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

/** signalk-internet's state as the plugin follows it (internet.ts); `set` delivers a new value. */
function internetState(initial?: string): { state: InternetState; set: (value: unknown) => void } {
  let push: (value: unknown) => void = () => undefined;
  const state = new InternetState({
    subscriptionmanager: {
      subscribe: (_subscription, _unsubscribes, _onError, onDelta) => {
        push = value => onDelta({ updates: [{ values: [{ path: INTERNET_STATE_PATH, value }] }] });
        if (initial !== undefined) push(initial);
      },
    },
  });
  state.start();
  return { state, set: value => push(value) };
}

test('MeshManager.run: while the internet state holds downloads the daily pass waits; the panel refresh still reads the catalogue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  const hits = { catalog: 0 };
  const { url, close } = await serve(root, undefined, undefined, hits);
  const logs: string[] = [];
  const mgr = new MeshManager(
    m => logs.push(m),
    () => undefined,
    internetState('metered').state
  );
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(hits.catalog, 0, 'the catalogue is not read');
    assert.ok(!fs.existsSync(path.join(store, '01CGD')), 'nothing is downloaded');
    assert.ok(logs.some(l => /wait: the internet connection is metered/.test(l)));
    await mgr.refresh();
    assert.equal(hits.catalog, 1, 'Read the catalogue now is the owner asking: it reads');
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager.run: a daily pass stops when the internet state starts holding mid-download; a refresh by the owner still downloads', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  let archives = 0;
  const { url, close } = await serve(root, () => (++archives === 1 ? gate : Promise.resolve()));
  const internet = internetState();
  const mgr = new MeshManager(
    () => undefined,
    () => undefined,
    internet.state
  );
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    while (archives < 1) await new Promise(r => setTimeout(r, 10));
    // Stopped at once, with no look on a timer.
    internet.set('metered');
    await new Promise(r => setTimeout(r, 50));
    release();
    await new Promise(r => setTimeout(r, 200));
    assert.notEqual(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready', 'the held pass did not finish the download');
    // The owner asks: the pass runs whatever the state.
    await mgr.refresh();
    await mgr.reconcile();
    assert.equal(mgr.status().meshes.find(r => r.name === '01CGD')!.state, 'ready');
  } finally {
    release();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager.run: a refresh pressed while the daily pass reads the catalogue keeps that pass running when the state holds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  let releaseArchive!: () => void;
  const archiveGate = new Promise<void>(r => (releaseArchive = r));
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(r => (releaseCatalog = r));
  let archives = 0;
  const { url, close } = await serve(
    root,
    () => (++archives === 1 ? archiveGate : Promise.resolve()),
    () => catalogGate
  );
  const internet = internetState();
  const mgr = new MeshManager(
    () => undefined,
    () => undefined,
    internet.state
  );
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    const asked = mgr.refresh();
    await new Promise(r => setTimeout(r, 50));
    releaseCatalog();
    await asked;
    while (archives < 1) await new Promise(r => setTimeout(r, 10));
    internet.set('metered');
    await new Promise(r => setTimeout(r, 50));
    releaseArchive();
    const ready = (): boolean => mgr.status().meshes.find(r => r.name === '01CGD')!.state === 'ready';
    for (let i = 0; i < 100 && !ready(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(ready(), 'the owner asked: the pass was not stopped');
    // The refresh pressed during the pass runs it once more: let that end before the files go.
    const passes = mgr as unknown as { reconciling: { done: Promise<void> } | null };
    while (passes.reconciling) await passes.reconciling.done.catch(() => undefined);
  } finally {
    releaseArchive();
    releaseCatalog();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager.run: a refresh pressed before the daily loop starts keeps its catalogue read and its pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>(r => (releaseCatalog = r));
  let reads = 0;
  const { url, close } = await serve(root, undefined, () => (++reads === 1 ? catalogGate : Promise.resolve()));
  const mgr = new MeshManager(
    () => undefined,
    () => undefined,
    internetState().state
  );
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    const asked = mgr.refresh();
    for (let i = 0; i < 200 && reads < 1; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(reads, 1, 'the refresh reads the catalogue');
    mgr.run();
    releaseCatalog();
    await asked;
    assert.equal(mgr.status().catalog_error, null, 'the read was not aborted');
    const ready = (): boolean => mgr.status().meshes.find(r => r.name === '01CGD')?.state === 'ready';
    for (let i = 0; i < 200 && !ready(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(ready());
    // The loop's own pass follows the refresh's: let it end before the files go.
    const passes = mgr as unknown as { reconciling: { done: Promise<void> } | null };
    while (passes.reconciling) await passes.reconciling.done.catch(() => undefined);
  } finally {
    releaseCatalog();
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('MeshManager: a refresh still reading the catalogue configured before is not shared with a pass for the new one', async () => {
  const oldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const newRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(oldRoot, '2026-10-01T06:43:40Z', 500);
  publish(newRoot, '2026-10-09T06:43:40Z', 500);
  let releaseOld!: () => void;
  const oldGate = new Promise<void>(r => (releaseOld = r));
  const oldHits = { catalog: 0 };
  const oldSrv = await serve(oldRoot, undefined, () => oldGate, oldHits);
  const newSrv = await serve(newRoot);
  const mgr = new MeshManager(
    () => undefined,
    () => undefined,
    internetState().state
  );
  try {
    mgr.configure('v1', oldSrv.url + 'charts/mesh/index.json', [], store);
    const asked = mgr.refresh();
    for (let i = 0; i < 200 && oldHits.catalog < 1; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(oldHits.catalog, 1, 'the refresh reads the old catalogue');
    mgr.configure('v1', newSrv.url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    const row = (): MeshRow | undefined => mgr.status().meshes.find(r => r.name === '01CGD');
    for (let i = 0; i < 200 && row()?.state !== 'ready'; i++) await new Promise(r => setTimeout(r, 10));
    releaseOld();
    await asked;
    // The row in full: a download error says why (Windows CI, 2026-10-26: 'error' once, after 7 passing runs).
    assert.equal(row()?.state, 'ready', JSON.stringify(row()));
    assert.equal(row()?.catalog_build_date, '2026-10-09T06:43:40Z', 'the new catalogue is the one used');
    const passes = mgr as unknown as { reconciling: { done: Promise<void> } | null };
    while (passes.reconciling) await passes.reconciling.done.catch(() => undefined);
  } finally {
    releaseOld();
    mgr.stop();
    oldSrv.close();
    newSrv.close();
    for (const d of [oldRoot, newRoot, store]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('MeshManager.run: a held pass starts as soon as the internet state clears, with no timer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  publish(root, '2026-10-09T06:43:40Z', 500);
  const hits = { catalog: 0 };
  const { url, close } = await serve(root, undefined, undefined, hits);
  const internet = internetState('metered');
  const mgr = new MeshManager(
    () => undefined,
    () => undefined,
    internet.state
  );
  try {
    mgr.configure('v1', url + 'charts/mesh/index.json', ['01CGD'], store);
    mgr.run();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(hits.catalog, 0, 'held');
    internet.set('offline');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(hits.catalog, 0, 'another holding state: still held');
    internet.set('online');
    const ready = (): boolean => mgr.status().meshes.find(r => r.name === '01CGD')?.state === 'ready';
    for (let i = 0; i < 200 && !ready(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(ready(), 'online again: the pass ran');
  } finally {
    mgr.stop();
    close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('catalogEntryProblem: a row says which mesh format it is, and only a row of the format in use is usable', () => {
  const v2 = { ...ENTRY, format: { ...ENTRY.format, magic: 'WRPMESH2', index_version: 2 } };
  assert.equal(catalogEntryProblem(ENTRY, 'v1'), null);
  assert.equal(catalogEntryProblem(v2, 'v2'), null);
  assert.equal(catalogEntryProblem(v2, 'v1'), 'it is index version 2 (WRPMESH2), and the Mesh format setting is Version 1 (WRPMESH1)');
  assert.equal(catalogEntryProblem(ENTRY, 'v2'), 'it is index version 1 (WRPMESH1), and the Mesh format setting is Version 2 (WRPMESH2)');
  assert.equal(
    catalogEntryProblem({ ...ENTRY, format: { ...ENTRY.format, index_version: 3 } }, 'v1'),
    'it is index version 3, and the Mesh format setting is Version 1 (WRPMESH1)'
  );
  const { format: _f, ...noFormat } = ENTRY;
  for (const row of [
    noFormat,
    { ...ENTRY, format: null },
    { ...ENTRY, format: { magic: 'WRPMESH1' } },
    { ...ENTRY, format: { index_version: '1' } },
  ])
    assert.match(catalogEntryProblem(row, 'v1')!, /no format\.index_version/, JSON.stringify(row));
});

/** A folder of the owner's meshes: each `name` a mesh folder `<name>_mesh` whose parts' index.json carry `versions`, with a sidecar build date. */
function ownFolder(meshes: { name: string; versions: (number | 'unreadable' | 'none')[]; build_date?: string }[]): string {
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-mine-'));
  // 'unreadable': an index.json that is not JSON; 'none': one without a version number.
  const index = (v: number | 'unreadable' | 'none'): string =>
    v === 'unreadable'
      ? '{'
      : JSON.stringify({
          ...(v === 'none' ? {} : { version: v }),
          west: 0,
          south: 0,
          east: 2,
          north: 1,
          tileDeg: 1,
          xScale: 1,
          triangles: 2,
          tiles: [],
        });
  for (const m of meshes) {
    const dir = path.join(mine, `${m.name}_mesh`);
    if (m.versions.length === 1) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.json'), index(m.versions[0]));
    } else {
      m.versions.forEach((v, k) => {
        fs.mkdirSync(path.join(dir, `part${k}`), { recursive: true });
        fs.writeFileSync(path.join(dir, `part${k}`, 'index.json'), index(v));
      });
      fs.writeFileSync(
        path.join(dir, 'meshes.json'),
        JSON.stringify({ version: 1, name: m.name, meshes: m.versions.map((_v, k) => ({ dir: `part${k}` })) })
      );
    }
    if (m.build_date) fs.writeFileSync(path.join(mine, `${m.name}_mesh.json`), JSON.stringify({ build_date: m.build_date }));
  }
  return mine;
}

test('ofFormat: a folder mesh is used when every part is of the format in use; another format, or an index that cannot be read, is left out with the reason', () => {
  const mine = ownFolder([
    { name: 'A1', versions: [1] },
    { name: 'B2', versions: [2] },
    { name: 'C12', versions: [1, 2] },
    { name: 'D3', versions: [3] },
    { name: 'E', versions: ['unreadable'] },
    { name: 'F', versions: ['none'] },
  ]);
  try {
    const local = localMeshes(mine);
    assert.deepEqual(
      local.map(m => [m.name, m.versions]),
      [
        ['A1', [1]],
        ['B2', [2]],
        ['C12', [1, 2]],
        ['D3', [3]],
        ['E', []],
        ['F', []],
      ]
    );
    // A mesh that cannot be read says why where its index was read: what the JSON parser said, or the missing version.
    const [unreadable, noVersion] = [local[4].error, local[5].error];
    assert.match(unreadable!, /JSON/);
    assert.equal(noVersion, `${path.join(mine, 'F_mesh', 'index.json')} has no version number`);
    assert.deepEqual(
      local.slice(0, 4).map(m => m.error),
      [null, null, null, null]
    );
    const broken = [
      { name: 'E', dir: path.join(mine, 'E_mesh'), why: unreadable },
      { name: 'F', dir: path.join(mine, 'F_mesh'), why: noVersion },
    ];
    const v1 = ofFormat(local, 'v1');
    assert.deepEqual(
      v1.used.map(m => m.name),
      ['A1']
    );
    assert.deepEqual(v1.unused.slice(3), broken, 'left out with the reason found on reading, under either format');
    assert.deepEqual(v1.unused.slice(0, 3), [
      {
        name: 'B2',
        dir: path.join(mine, 'B2_mesh'),
        why: 'it is index version 2 (WRPMESH2), and the Mesh format setting is Version 1 (WRPMESH1)',
      },
      {
        name: 'C12',
        dir: path.join(mine, 'C12_mesh'),
        why: 'it is index version 1 (WRPMESH1) and index version 2 (WRPMESH2), and the Mesh format setting is Version 1 (WRPMESH1)',
      },
      { name: 'D3', dir: path.join(mine, 'D3_mesh'), why: 'it is index version 3, and the Mesh format setting is Version 1 (WRPMESH1)' },
    ]);
    const v2 = ofFormat(local, 'v2');
    assert.deepEqual(
      v2.used.map(m => m.name),
      ['B2']
    );
    assert.deepEqual(
      v2.unused.map(m => m.name),
      ['A1', 'C12', 'D3', 'E', 'F']
    );
    assert.deepEqual(v2.unused.slice(3), broken);
    // What a route opens: the folder meshes of the format in use; the others reported, but not one switched off.
    const cfg = { storeDir: '', disabled: [] as string[], preferLocal: [], preferDownload: [] };
    const use = meshesInUse({ ...cfg, format: 'v2' }, mine);
    assert.deepEqual(
      use.open.map(m => `${m.source}:${m.name}`),
      ['local:B2']
    );
    assert.deepEqual(use.unused, v2.unused);
    const off = meshesInUse({ ...cfg, format: 'v2', disabled: ['A1', 'B2', 'E'] }, mine);
    assert.deepEqual([off.open.map(m => m.name), off.unused.map(m => m.name)], [[], ['C12', 'D3', 'F']]);
    // A downloaded copy whose index cannot be read is left out the same way, with the reason found on reading it.
    // (The store is made inside the folder so it is removed with it; it holds no mesh at its own root, so it is no folder mesh.)
    const store = path.join(mine, 'store');
    fs.mkdirSync(path.join(store, '07CGD'), { recursive: true });
    fs.writeFileSync(path.join(store, '07CGD', 'index.json'), '{');
    fs.writeFileSync(path.join(store, '07CGD', '.wrp-mesh.json'), JSON.stringify({ name: '07CGD', build_date: '2026-11-30T00:00:00Z' }));
    const copy = meshesInUse({ ...cfg, storeDir: store, format: 'v1' }, null);
    assert.deepEqual(copy.open, []);
    assert.deepEqual(
      copy.unused.map(m => [m.name, m.dir]),
      [['07CGD', path.join(store, '07CGD')]]
    );
    assert.match(copy.unused[0].why, /index\.json could not be read: .*JSON/);
    // The panel: a folder mesh that cannot be read keeps its own row, which says why; one of another format is listed
    // apart; the copy that cannot be read says why on its row.
    const mgr = new MeshManager(() => {});
    mgr.configure('v1', 'http://127.0.0.1/none', ['07CGD'], store, [], mine);
    const st = mgr.status();
    assert.deepEqual(
      st.meshes.map(r => [r.name, r.source, r.state, r.using]),
      [
        ['07CGD', 'catalog', 'error', null],
        ['A1', 'local', 'ready', 'local'],
        ['E', 'local', 'error', null],
        ['F', 'local', 'error', null],
      ]
    );
    assert.deepEqual(
      st.meshes.slice(2, 4).map(r => r.error),
      [unreadable, noVersion]
    );
    assert.equal(st.meshes[0].error, `the downloaded copy is not used: ${copy.unused[0].why}`);
    assert.deepEqual(
      st.local_unused.map(m => m.name),
      ['B2', 'C12', 'D3']
    );
  } finally {
    fs.rmSync(mine, { recursive: true, force: true });
  }
});

test('MeshManager: with the version 2 format, the version 2 catalogue and archives are used; a row or a folder mesh of the other format is not', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshsrv-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  const store1 = fs.mkdtempSync(path.join(os.tmpdir(), 'wrp-meshstore-'));
  // The owner's folder holds a version 1 01CGD built after the published one: it would stop a version 1 download.
  const mine = ownFolder([{ name: '01CGD', versions: [1], build_date: '2026-12-01T00:00:00Z' }]);
  publish(root, '2026-11-30T00:00:00Z', 300, 7, { format: 'v2' });
  // A row in the version 2 catalogue that says it is a version 1 mesh.
  publish(root, '2026-11-30T00:00:00Z', 300, 7, { format: 'v2', name: '05CGD', indexVersion: 1 });
  const { url, close } = await serve(root);
  const mgr = new MeshManager(() => {});
  const old = new MeshManager(() => {});
  const fresh = new MeshManager(() => {});
  const other = 'it is index version 1 (WRPMESH1), and the Mesh format setting is Version 2 (WRPMESH2)';
  try {
    mgr.configure('v2', url + PUBLISHED.v2.catalog, ['01CGD', '05CGD'], store, [], mine);
    await mgr.reconcile();
    const st = mgr.status();
    assert.equal(st.format, 'v2');
    assert.equal(st.catalog_error, null);
    const row = st.meshes.find(r => r.name === '01CGD')!;
    assert.equal(row.state, 'ready', JSON.stringify(row));
    assert.deepEqual(
      [row.using, row.using_why, row.local_dir],
      ['download', 'only', null],
      "the folder copy of the other format is not this row's"
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(store, '01CGD', 'index.json'), 'utf8')).version, 2, 'fetched from charts/mesh-v2/');
    assert.deepEqual(st.local_unused, [{ name: '01CGD', dir: path.join(mine, '01CGD_mesh'), why: other }]);
    const wrong = st.meshes.find(r => r.name === '05CGD')!;
    assert.equal(wrong.state, 'error');
    assert.equal(wrong.error, `the catalogue entry is unusable: ${other}; not downloaded`);
    assert.ok(!fs.existsSync(path.join(store, '05CGD')) && !fs.existsSync(downloadWorkDir(store, '05CGD')), 'not fetched');
    // What a route opens under each format: the version 2 download; under version 1 (its own, empty store) the folder's copy.
    const cfg = { disabled: [], preferLocal: [], preferDownload: [] };
    const v2 = meshesInUse({ ...cfg, storeDir: store, format: 'v2' }, mine);
    assert.deepEqual([v2.open.map(m => `${m.source}:${m.name}`), v2.unused.map(m => m.name)], [['download:01CGD'], ['01CGD']]);
    const v1 = meshesInUse({ ...cfg, storeDir: store1, format: 'v1' }, mine);
    assert.deepEqual([v1.open.map(m => `${m.source}:${m.name}`), v1.unused], [['local:01CGD'], []]);
    // The version 1 format pointed at the version 2 catalogue downloads none of its meshes.
    old.configure('v1', url + PUBLISHED.v2.catalog, ['01CGD'], store1);
    await old.reconcile();
    const refused = old.status();
    assert.equal(refused.format, 'v1');
    assert.match(
      refused.meshes.find(r => r.name === '01CGD')!.error!,
      /it is index version 2 \(WRPMESH2\), and the Mesh format setting is Version 1/
    );
    assert.equal(readMarker(path.join(store1, '01CGD')), null, 'not downloaded');
    assert.deepEqual(refused.local_unused, []);
    // A downloaded copy is compared with the setting as a folder mesh is: the version 2 copy in `store`, read under
    // the version 1 format, is not opened, and its row says why.
    const copy = 'it is index version 2 (WRPMESH2), and the Mesh format setting is Version 1 (WRPMESH1)';
    const misplaced = meshesInUse({ ...cfg, storeDir: store, format: 'v1' }, null);
    assert.deepEqual(misplaced, { open: [], unused: [{ name: '01CGD', dir: path.join(store, '01CGD'), why: copy }] });
    old.configure('v1', url + PUBLISHED.v2.catalog, ['01CGD'], store);
    const stray = old.status().meshes.find(r => r.name === '01CGD')!;
    assert.deepEqual([stray.state, stray.using, stray.error], ['error', null, `the catalogue entry is unusable: ${copy}; not downloaded`]);
    // With no catalogue row for the name (the version 1 catalogue is not published on this server), the copy's own reason shows.
    fresh.configure('v1', url + PUBLISHED.v1.catalog, ['01CGD'], store);
    await fresh.reconcile();
    const kept = fresh.status().meshes.find(r => r.name === '01CGD')!;
    assert.deepEqual([kept.state, kept.using, kept.error], ['error', null, `the downloaded copy is not used: ${copy}`]);
    assert.ok(readMarker(path.join(store, '01CGD')), 'the copy is left on disk');
  } finally {
    mgr.stop();
    old.stop();
    fresh.stop();
    close();
    for (const d of [root, store, store1, mine]) fs.rmSync(d, { recursive: true, force: true });
  }
});
